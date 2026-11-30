// Storage for TASOH Seller: MySQL on Hostinger, or SQLite (built into Node 22) for local tests.
// Tables and columns come from schema.json, exported from the Python app (pilot/db.py),
// so the Streamlit app and this server always agree on the data layout.

import { readFileSync } from "node:fs";

export const SCHEMA = JSON.parse(readFileSync(new URL("../schema.json", import.meta.url), "utf8"));
const TABLES = SCHEMA.tables;

const MYSQL_TYPES = { TEXT: "TEXT", REAL: "DOUBLE", INTEGER: "BIGINT" };

export function assertTable(table) {
  if (!Object.hasOwn(TABLES, table)) throw new UserError(`Unknown table: ${table}`);
  return ["id", ...Object.keys(TABLES[table])];
}

export class UserError extends Error {}

function clean(v) {
  if (v === undefined || (typeof v === "number" && !Number.isFinite(v))) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  return v;
}

class Store {
  constructor(driver) {
    this.d = driver; // { kind, all(sql, params), run(sql, params) -> {insertId, changes}, tx(fn) }
  }

  async init() {
    const d = this.d;
    for (const [table, cols] of Object.entries(TABLES)) {
      const colSql = Object.entries(cols)
        .map(([c, t]) => `${c} ${d.kind === "mysql" ? MYSQL_TYPES[t] : t}`).join(", ");
      const idSql = d.kind === "mysql" ? "id BIGINT PRIMARY KEY AUTO_INCREMENT" : "id INTEGER PRIMARY KEY";
      await d.run(`CREATE TABLE IF NOT EXISTS ${table} (${idSql}, ${colSql})`);
      const existing = new Set(await d.columns(table));
      for (const [c, t] of Object.entries(cols)) {
        if (!existing.has(c)) await d.run(`ALTER TABLE ${table} ADD COLUMN ${c} ${d.kind === "mysql" ? MYSQL_TYPES[t] : t}`);
      }
    }
    const keyType = d.kind === "mysql" ? "VARCHAR(191)" : "TEXT";
    await d.run(`CREATE TABLE IF NOT EXISTS settings (\`key\` ${keyType} PRIMARY KEY, value TEXT)`);
    await d.run(`CREATE TABLE IF NOT EXISTS secrets (\`key\` ${keyType} PRIMARY KEY, value TEXT)`);
    const idSql = d.kind === "mysql" ? "id BIGINT PRIMARY KEY AUTO_INCREMENT" : "id INTEGER PRIMARY KEY";
    await d.run(`CREATE TABLE IF NOT EXISTS events (${idSql}, source TEXT, kind TEXT, dedup_key ${keyType} UNIQUE, ` +
      `received_at TEXT, payload TEXT, processed INTEGER DEFAULT 0)`);
    const [{ n }] = await d.all("SELECT COUNT(*) AS n FROM products");
    return { empty: Number(n) === 0 };
  }

  // ---------------------------------------------------------------- generic rows
  async read(table, where = {}) {
    const cols = assertTable(table);
    const keys = Object.keys(where).filter((k) => cols.includes(k));
    const sql = `SELECT ${cols.join(", ")} FROM ${table}` +
      (keys.length ? ` WHERE ${keys.map((k) => `${k} = ?`).join(" AND ")}` : "") + " ORDER BY id";
    return (await this.d.all(sql, keys.map((k) => where[k]))).map((r) => ({ ...r, id: Number(r.id) }));
  }

  async get(table, id) {
    return (await this.read(table, { id }))[0] || null;
  }

  async write(table, rows) {
    const cols = assertTable(table);
    await this.d.tx(async (q) => {
      await q.run(`DELETE FROM ${table}`);
      for (const row of rows) {
        await q.run(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
          cols.map((c) => clean(row[c])));
      }
    });
  }

  async insert(table, values) {
    const cols = assertTable(table).filter((c) => c !== "id" && Object.hasOwn(values, c));
    const res = await this.d.run(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
      cols.map((c) => clean(values[c])));
    return Number(res.insertId);
  }

  async update(table, id, values) {
    const cols = assertTable(table).filter((c) => c !== "id" && Object.hasOwn(values, c));
    if (!cols.length) return;
    await this.d.run(`UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`,
      [...cols.map((c) => clean(values[c])), id]);
  }

  async delete(table, id) {
    assertTable(table);
    await this.d.tx(async (q) => {
      await q.run(`DELETE FROM ${table} WHERE id = ?`, [id]);
      if (table === "products") {
        for (const child of ["suppliers", "competitors", "orders", "listings", "ads"]) {
          await q.run(`DELETE FROM ${child} WHERE product_id = ?`, [id]);
        }
      }
    });
  }

  // ---------------------------------------------------------------- key/value tables
  async kvGet(table, key) {
    const rows = await this.d.all(`SELECT value FROM ${table} WHERE \`key\` = ?`, [key]);
    return rows.length ? JSON.parse(rows[0].value) : null;
  }

  async kvSet(table, key, value) {
    await this.d.tx(async (q) => {
      await q.run(`DELETE FROM ${table} WHERE \`key\` = ?`, [key]);
      await q.run(`INSERT INTO ${table} (\`key\`, value) VALUES (?, ?)`, [key, JSON.stringify(value)]);
    });
  }

  async kvDelete(table, key) {
    await this.d.run(`DELETE FROM ${table} WHERE \`key\` = ?`, [key]);
  }

  async settings() {
    const rows = await this.d.all("SELECT `key`, value FROM settings");
    const out = { ...SCHEMA.default_settings };
    for (const r of rows) out[r.key] = JSON.parse(r.value);
    return out;
  }

  async saveSettings(values) {
    for (const [k, v] of Object.entries(values)) await this.kvSet("settings", k, v);
  }

  async clearSettings() {
    await this.d.run("DELETE FROM settings");
  }

  async addEvent(source, kind, dedupKey, payload) {
    const exists = await this.d.all("SELECT id FROM events WHERE dedup_key = ?", [dedupKey]);
    if (exists.length) return false;
    await this.d.run("INSERT INTO events (source, kind, dedup_key, received_at, payload) VALUES (?, ?, ?, ?, ?)",
      [source, kind, dedupKey, new Date().toISOString().slice(0, 19) + "+00:00", payload]);
    return true;
  }

  async events(limit = 50) {
    return this.d.all(`SELECT id, source, kind, received_at, payload FROM events ORDER BY id DESC LIMIT ${Math.max(1, Math.min(500, Number(limit) || 50))}`);
  }
}

// ---------------------------------------------------------------- drivers
async function mysqlDriver(cfg) {
  const mysql = (await import("mysql2/promise")).default;
  const pool = mysql.createPool({ ...cfg, waitForConnections: true, connectionLimit: 5, dateStrings: true,
    supportBigNumbers: true, bigNumberStrings: false });
  const wrap = (conn) => ({
    all: async (sql, p = []) => (await conn.query(sql, p))[0],
    run: async (sql, p = []) => {
      const [r] = await conn.query(sql, p);
      return { insertId: r.insertId, changes: r.affectedRows };
    },
  });
  const base = wrap(pool);
  return {
    kind: "mysql",
    ...base,
    columns: async (table) => (await base.all(
      "SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?",
      [table])).map((r) => r.name),
    tx: async (fn) => {
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        await fn(wrap(conn));
        await conn.commit();
      } catch (e) {
        await conn.rollback();
        throw e;
      } finally {
        conn.release();
      }
    },
    close: () => pool.end(),
  };
}

async function sqliteDriver(path) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path);
  const q = {
    all: async (sql, p = []) => db.prepare(sql).all(...p),
    run: async (sql, p = []) => {
      const r = db.prepare(sql).run(...p);
      return { insertId: r.lastInsertRowid, changes: r.changes };
    },
  };
  return {
    kind: "sqlite",
    ...q,
    columns: async (table) => db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name),
    tx: async (fn) => {
      db.exec("BEGIN");
      try {
        await fn(q);
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    close: () => db.close(),
  };
}

export async function openStore(env = process.env) {
  const driver = env.DB_HOST || env.DB_NAME
    ? await mysqlDriver({ host: env.DB_HOST || "127.0.0.1", port: Number(env.DB_PORT || 3306),
        user: env.DB_USER, password: env.DB_PASSWORD, database: env.DB_NAME })
    : await sqliteDriver(env.SQLITE_PATH || ":memory:");
  const store = new Store(driver);
  await store.init();
  return store;
}
