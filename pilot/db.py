"""SQLite storage. One file (data/pilot.db by default, or $PILOT_DB)."""

from __future__ import annotations

import json
import os
import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

import pandas as pd

from . import remote, seed

DB_PATH = Path(os.environ.get("PILOT_DB", Path(__file__).resolve().parent.parent / "data" / "pilot.db"))

# table -> {column: sqlite type}; every table also has `id INTEGER PRIMARY KEY`.
SCHEMA: dict[str, dict[str, str]] = {
    "products": {
        "name": "TEXT", "pack": "TEXT", "sale_price": "REAL", "unit_cost_usd": "REAL",
        "freight_per_unit": "REAL", "duty_pct": "REAL", "referral_pct": "REAL", "fba_fee": "REAL",
        "ads_pct": "REAL", "other_per_unit": "REAL", "first_order_qty": "INTEGER",
        "first_order_fixed": "REAL", "asin": "TEXT", "sku": "TEXT", "notes": "TEXT",
    },
    "suppliers": {
        "product_id": "INTEGER", "name": "TEXT", "url": "TEXT", "contact": "TEXT", "status": "TEXT",
        "unit_price_usd": "REAL", "moq": "INTEGER", "lead_time_days": "INTEGER",
        "trade_assurance": "INTEGER", "years_on_alibaba": "INTEGER", "rating": "REAL", "notes": "TEXT",
        "email": "TEXT", "shipping_usd": "REAL", "sample_cost_usd": "REAL", "quote_date": "TEXT",
        "alibaba_product_id": "TEXT",
    },
    "competitors": {
        "product_id": "INTEGER", "asin": "TEXT", "title": "TEXT", "price": "REAL", "rating": "REAL",
        "reviews": "INTEGER", "bsr": "INTEGER", "monthly_sales_est": "INTEGER", "notes": "TEXT",
    },
    "orders": {
        "product_id": "INTEGER", "supplier_id": "INTEGER", "order_date": "TEXT", "qty": "INTEGER",
        "unit_price_usd": "REAL", "shipping_usd": "REAL", "status": "TEXT", "paid_gbp": "REAL",
        "tracking": "TEXT", "eta": "TEXT", "notes": "TEXT",
        "payment_method": "TEXT", "alibaba_trade_id": "TEXT", "payment_link": "TEXT",
        "alibaba_status": "TEXT", "paid_date": "TEXT",
    },
    "listings": {
        "product_id": "INTEGER", "title": "TEXT", "bullets": "TEXT", "description": "TEXT",
        "search_terms": "TEXT", "status": "TEXT",
    },
    "ads": {
        "product_id": "INTEGER", "campaign": "TEXT", "daily_budget": "REAL", "cpc": "REAL",
        "conversion_rate": "REAL", "keywords": "TEXT", "status": "TEXT",
    },
    "checklist": {"phase": "TEXT", "step": "TEXT", "done": "INTEGER", "sort": "INTEGER"},
    "messages": {
        "supplier_id": "INTEGER", "product_id": "INTEGER", "channel": "TEXT", "to_address": "TEXT",
        "subject": "TEXT", "body": "TEXT", "sent_at": "TEXT", "status": "TEXT",
        "direction": "TEXT", "message_id": "TEXT",
    },
}

SUPPLIER_STATUSES = ["To contact", "Message ready", "Sent", "Quote received",
                     "Sample ordered", "Selected", "Rejected"]
ORDER_STATUSES = ["Draft", "Awaiting payment", "Paid", "In production", "Shipped",
                  "At Amazon FC", "Cancelled"]
PAYMENT_METHODS = ["Alibaba Trade Assurance", "PayPal link (Alibaba)", "Bank transfer", "Other"]


@contextmanager
def connect() -> Iterator[sqlite3.Connection]:
    """Open the database, commit on success, roll back on error, always close."""
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(DB_PATH)
    con.row_factory = sqlite3.Row
    try:
        with con:
            yield con
    finally:
        con.close()


def init(force_seed: bool = False) -> None:
    if remote.enabled():
        info = remote.call("init")
        if force_seed or info.get("empty"):
            load_snapshot(seed.snapshot())
        return
    with connect() as con:
        con.execute("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)")
        for table, cols in SCHEMA.items():
            col_sql = ", ".join(f"{c} {t}" for c, t in cols.items())
            con.execute(f"CREATE TABLE IF NOT EXISTS {table} (id INTEGER PRIMARY KEY, {col_sql})")
            existing = {r[1] for r in con.execute(f"PRAGMA table_info({table})")}
            for c, t in cols.items():  # add columns introduced after the table was created
                if c not in existing:
                    con.execute(f"ALTER TABLE {table} ADD COLUMN {c} {t}")
        empty = con.execute("SELECT COUNT(*) FROM products").fetchone()[0] == 0
    if force_seed or empty:
        load_snapshot(seed.snapshot())


def get_settings() -> dict:
    if remote.enabled():
        return {**seed.DEFAULT_SETTINGS, **remote.call("get_settings")}
    with connect() as con:
        rows = con.execute("SELECT key, value FROM settings").fetchall()
    out = dict(seed.DEFAULT_SETTINGS)
    out.update({r["key"]: json.loads(r["value"]) for r in rows})
    return out


def save_settings(values: dict) -> None:
    if remote.enabled():
        remote.call("save_settings", values=values)
        return
    with connect() as con:
        con.executemany(
            "INSERT INTO settings(key, value) VALUES(?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [(k, json.dumps(v)) for k, v in values.items()],
        )


def read(table: str) -> pd.DataFrame:
    if remote.enabled():
        return _frame(table, remote.call("read", table=table))
    cols = ["id", *SCHEMA[table]]
    with connect() as con:
        df = pd.read_sql_query(f"SELECT {', '.join(cols)} FROM {table} ORDER BY id", con)
    return df


def records(table: str) -> list[dict]:
    return read(table).to_dict("records")


def _frame(table: str, rows: list[dict]) -> pd.DataFrame:
    """Rows from the server as a DataFrame shaped like a local read (numbers as numbers)."""
    cols = ["id", *SCHEMA[table]]
    df = pd.DataFrame(rows, columns=cols)
    for c in cols:
        if c == "id" or SCHEMA[table].get(c) in ("REAL", "INTEGER"):
            df[c] = pd.to_numeric(df[c], errors="coerce")
    return df


def read_many(tables: list[str]) -> dict[str, pd.DataFrame]:
    """Several tables at once: one request to the server instead of one per table."""
    if remote.enabled():
        data = remote.call("read_many", tables=list(tables))
        return {t: _frame(t, data.get(t, [])) for t in tables}
    return {t: read(t) for t in tables}


def _clean(value):
    if value is None:
        return None
    try:
        if pd.isna(value):
            return None
    except (TypeError, ValueError):
        pass
    if hasattr(value, "item"):  # numpy scalar -> python
        return value.item()
    return value


def write(table: str, df: pd.DataFrame) -> None:
    """Replace the table's contents with `df` (keeps ids that are present)."""
    if remote.enabled():
        cols = ["id", *SCHEMA[table]]
        rows = [{c: _clean(v) for c, v in zip(cols, row)}
                for row in df.reindex(columns=cols).itertuples(index=False, name=None)]
        remote.call("write", table=table, rows=rows)
        return
    cols = ["id", *SCHEMA[table]]
    df = df.reindex(columns=cols)
    rows = [tuple(_clean(v) for v in row) for row in df.itertuples(index=False, name=None)]
    with connect() as con:
        con.execute(f"DELETE FROM {table}")
        con.executemany(
            f"INSERT INTO {table} ({', '.join(cols)}) VALUES ({', '.join('?' * len(cols))})", rows
        )


def insert(table: str, values: dict) -> int:
    if remote.enabled():
        return int(remote.call("insert", table=table,
                               values={c: _clean(v) for c, v in values.items() if c in SCHEMA[table]}))
    cols = [c for c in values if c in SCHEMA[table]]
    with connect() as con:
        cur = con.execute(
            f"INSERT INTO {table} ({', '.join(cols)}) VALUES ({', '.join('?' * len(cols))})",
            [_clean(values[c]) for c in cols],
        )
        return int(cur.lastrowid)


def update(table: str, row_id: int, values: dict) -> None:
    if remote.enabled():
        remote.call("update", table=table, id=int(row_id),
                    values={c: _clean(v) for c, v in values.items() if c in SCHEMA[table]})
        return
    cols = [c for c in values if c in SCHEMA[table]]
    if not cols:
        return
    with connect() as con:
        con.execute(
            f"UPDATE {table} SET {', '.join(f'{c} = ?' for c in cols)} WHERE id = ?",
            [*(_clean(values[c]) for c in cols), row_id],
        )


def delete(table: str, row_id: int) -> None:
    if remote.enabled():
        remote.call("delete", table=table, id=int(row_id))
        return
    with connect() as con:
        con.execute(f"DELETE FROM {table} WHERE id = ?", (row_id,))
        if table == "products":
            for child in ("suppliers", "competitors", "orders", "listings", "ads"):
                con.execute(f"DELETE FROM {child} WHERE product_id = ?", (row_id,))


def snapshot() -> dict:
    """Everything as plain JSON (for backup / download)."""
    return {"settings": get_settings(), **{t: records(t) for t in SCHEMA}}


def load_snapshot(data: dict) -> None:
    if remote.enabled():
        remote.call("clear_settings")
        save_settings({**seed.DEFAULT_SETTINGS, **data.get("settings", {})})
        for table in SCHEMA:
            write(table, pd.DataFrame(data.get(table, []), columns=["id", *SCHEMA[table]]))
        return
    with connect() as con:
        con.execute("DELETE FROM settings")
    save_settings({**seed.DEFAULT_SETTINGS, **data.get("settings", {})})
    for table in SCHEMA:
        write(table, pd.DataFrame(data.get(table, []), columns=["id", *SCHEMA[table]]))


# ---------------------------------------------------------------- integrations
# Tokens and webhook events live in their own tables, which are never included
# in the downloadable backup.

def _init_private(con: sqlite3.Connection) -> None:
    con.execute("CREATE TABLE IF NOT EXISTS secrets (key TEXT PRIMARY KEY, value TEXT)")
    con.execute("CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, source TEXT, "
                "kind TEXT, dedup_key TEXT UNIQUE, received_at TEXT, payload TEXT, "
                "processed INTEGER DEFAULT 0)")


def get_secret(key: str, default=None):
    if remote.enabled():
        value = remote.call("get_secret", key=key)
        return default if value is None else value
    with connect() as con:
        _init_private(con)
        row = con.execute("SELECT value FROM secrets WHERE key = ?", (key,)).fetchone()
    return json.loads(row["value"]) if row else default


def set_secret(key: str, value) -> None:
    if remote.enabled():
        remote.call("set_secret", key=key, value=value)
        return
    with connect() as con:
        _init_private(con)
        con.execute("INSERT INTO secrets(key, value) VALUES(?, ?) "
                    "ON CONFLICT(key) DO UPDATE SET value = excluded.value", (key, json.dumps(value)))


def add_event(source: str, kind: str, dedup_key: str, payload: str) -> bool:
    """Store a webhook event. Returns False if it was already received (duplicate)."""
    if remote.enabled():
        return bool(remote.call("add_event", values={"source": source, "kind": kind,
                                                     "dedup_key": dedup_key, "payload": payload}))
    from datetime import datetime, timezone
    with connect() as con:
        _init_private(con)
        cur = con.execute(
            "INSERT OR IGNORE INTO events(source, kind, dedup_key, received_at, payload) "
            "VALUES(?, ?, ?, ?, ?)",
            (source, kind, dedup_key, datetime.now(timezone.utc).isoformat(timespec="seconds"), payload))
        return cur.rowcount == 1


def events(limit: int = 50) -> pd.DataFrame:
    if remote.enabled():
        return pd.DataFrame(remote.call("events", limit=limit),
                            columns=["id", "source", "kind", "received_at", "payload"])
    with connect() as con:
        _init_private(con)
        return pd.read_sql_query(
            "SELECT id, source, kind, received_at, payload FROM events ORDER BY id DESC LIMIT ?",
            con, params=(limit,))
