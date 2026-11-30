import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { createApp } from "../server.js";

const TOKEN = "test-token-123";
let app, server, base;

before(async () => {
  app = await createApp({ MCP_TOKEN: TOKEN, SQLITE_PATH: ":memory:" });
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server.close(); app.close(); });

const db = (body, token = TOKEN) => fetch(`${base}/api/db`, {
  method: "POST", headers: { "content-type": "application/json", "x-api-key": token }, body: JSON.stringify(body),
}).then(async (r) => ({ status: r.status, json: await r.json() }));

async function mcpClient(url, headers = {}) {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
  return client;
}
const call = async (c, name, args = {}) => {
  const r = await c.callTool({ name, arguments: args });
  if (r.isError) throw new Error(r.content[0].text);
  return JSON.parse(r.content[0].text);
};

test("health needs no token, everything else does", async () => {
  assert.equal((await fetch(`${base}/health`)).status, 200);
  assert.equal((await db({ op: "read", table: "products" }, "wrong")).status, 401);
  const r = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(r.status, 401);
});

test("data API: settings, rows, unknown tables refused", async () => {
  await db({ op: "save_settings", values: { store_name: "TASOH", usd_per_gbp: 1.27 } });
  assert.equal((await db({ op: "get_settings" })).json.result.store_name, "TASOH");
  const id = (await db({ op: "insert", table: "checklist", values: { phase: "A", step: "Do it", done: 0, sort: 1 } })).json.result;
  await db({ op: "update", table: "checklist", id, values: { done: 1 } });
  const rows = (await db({ op: "read", table: "checklist" })).json.result;
  assert.equal(rows[0].done, 1);
  assert.equal((await db({ op: "read", table: "users; DROP TABLE x" })).status, 400);
  const many = (await db({ op: "read_many", tables: ["checklist", "products"] })).json.result;
  assert.equal(many.checklist.length, 1);
  assert.deepEqual(many.products, []);
  await db({ op: "set_secret", key: "k", value: { a: 1 } });
  assert.deepEqual((await db({ op: "get_secret", key: "k" })).json.result, { a: 1 });
  assert.equal((await db({ op: "add_event", values: { source: "s", kind: "1", dedup_key: "d", payload: "{}" } })).json.result, true);
  assert.equal((await db({ op: "add_event", values: { source: "s", kind: "1", dedup_key: "d", payload: "{}" } })).json.result, false);
});

test("MCP: full journey from product to paid order, with bearer token", async () => {
  const c = await mcpClient(`${base}/mcp`, { authorization: `Bearer ${TOKEN}` });
  const tools = (await c.listTools()).tools.map((t) => t.name);
  for (const t of ["get_dashboard", "add_product", "add_supplier", "record_quote", "choose_quote", "create_order",
    "record_payment", "draft_supplier_message"]) assert.ok(tools.includes(t), t);

  const est = await call(c, "estimate_margin", { sale_price_gbp: 12.99, unit_cost_usd: 1.46, fba_fee_gbp: 2.9,
    freight_per_unit_gbp: 0.35 });
  assert.ok(est.economics.profit_per_unit_gbp > 0);

  const p = await call(c, "add_product", { name: "Felt Christmas tree", pack: "Single", sale_price_gbp: 12.99,
    unit_cost_usd: 1.5, first_order_qty: 200 });
  assert.equal(p.stage, "Researched");
  const s1 = await call(c, "add_supplier", { product_id: p.id, name: "Tianjin Rongsen Felt", unit_price_usd: 2.5, moq: 200,
    url: "https://www.alibaba.com/product-detail/x.html" });
  const s2 = await call(c, "add_supplier", { product_id: p.id, name: "Hebei Fuyang", unit_price_usd: 2.4, moq: 200 });

  const msg = await call(c, "draft_supplier_message", { supplier_id: s1.id });
  assert.match(msg.body, /Felt Christmas tree/);
  assert.match(msg.subject, /200 units/);
  await call(c, "mark_message_sent", { supplier_id: s1.id, channel: "Alibaba" });

  await call(c, "record_quote", { supplier_id: s1.id, unit_price_usd: 1.6, moq: 300, shipping_usd: 180 });
  await call(c, "record_quote", { supplier_id: s2.id, unit_price_usd: 2.1, moq: 500, shipping_usd: 260 });
  const cmp = await call(c, "compare_quotes", { product_id: p.id });
  assert.equal(cmp.best, "Tianjin Rongsen Felt");

  const chosen = await call(c, "choose_quote", { supplier_id: s1.id });
  assert.equal(chosen.stage, "Supplier selected");
  assert.equal(chosen.inputs.unit_cost_usd, 1.6);

  const order = await call(c, "create_order", { supplier_id: s1.id });
  assert.equal(order.qty, 300);
  assert.equal(order.total_gbp, Math.round(((300 * 1.6 + 180) / 1.27) * 100) / 100);
  const paid = await call(c, "record_payment", { order_id: order.id, amount_gbp: order.total_gbp });
  assert.equal(paid.status, "Paid");

  const dash = await call(c, "get_dashboard");
  assert.equal(dash.products.find((x) => x.id === p.id).stage, "Paid");
  assert.equal(dash.money.left_to_pay_gbp, 0);
  await c.close();
});

test("MCP works with the token in the URL, and errors are reported, not thrown", async () => {
  const c = await mcpClient(`${base}/mcp/${TOKEN}`);
  const r = await c.callTool({ name: "get_product", arguments: { product_id: 99999 } });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /No product/);
  await c.close();
});

test("Python seed values give the same economics as the Streamlit app", async () => {
  // Phone & tablet stands from the worksheet: £1.64 profit, 13.7 % margin.
  const c = await mcpClient(`${base}/mcp`, { "x-api-key": TOKEN });
  const r = await call(c, "estimate_margin", { sale_price_gbp: 11.99, unit_cost_usd: 2.38, fba_fee_gbp: 2.955,
    freight_per_unit_gbp: 0.35 });
  assert.equal(r.economics.profit_per_unit_gbp, 1.64);
  assert.equal(r.economics.margin_pct, 13.68);
  await c.close();
});
