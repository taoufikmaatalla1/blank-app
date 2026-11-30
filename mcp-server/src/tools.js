// MCP tools exposed to the owner's agent. They read and change the same data as the
// Streamlit app. Nothing here pays a supplier, sends a message or publishes on Amazon:
// money and outside communication always stay with the owner.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import {
  MESSAGE_KINDS, STAGES, draftMessage, nextAction, orderTotalGbp, quoteEconomics, researchDefaults, stage,
  unitEconomics,
} from "./calc.js";
import { SCHEMA, UserError } from "./store.js";

const SUPPLIER_STATUSES = SCHEMA.supplier_statuses;
const ORDER_STATUSES = SCHEMA.order_statuses;
const PAYMENT_METHODS = SCHEMA.payment_methods;

const ok = (data) => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
const fail = (message) => ({ content: [{ type: "text", text: message }], isError: true });
const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const today = () => new Date().toISOString().slice(0, 10);
const pick = (obj, keys) => Object.fromEntries(keys.filter((k) => obj[k] !== undefined).map((k) => [k, obj[k]]));

async function context(store) {
  const [settings, products, suppliers, orders, listings] = await Promise.all([
    store.settings(), store.read("products"), store.read("suppliers"), store.read("orders"), store.read("listings"),
  ]);
  return { settings, products, suppliers, orders, listings };
}

function productView(p, ctx) {
  return {
    id: p.id, name: p.name, pack: p.pack, asin: p.asin || null, sku: p.sku || null,
    stage: stage(p.id, ctx.suppliers, ctx.orders, ctx.listings),
    next_action: nextAction(p.id, ctx.suppliers, ctx.orders, ctx.listings),
    inputs: pick(p, ["sale_price", "unit_cost_usd", "freight_per_unit", "duty_pct", "referral_pct", "fba_fee",
      "ads_pct", "other_per_unit", "first_order_qty", "first_order_fixed"]),
    economics: unitEconomics(p, ctx.settings),
    notes: p.notes || "",
  };
}

async function need(store, table, id, label) {
  const row = await store.get(table, id);
  if (!row) throw new UserError(`No ${label} with id ${id}.`);
  return row;
}

function wrap(fn) {
  return async (args) => {
    try {
      return ok(await fn(args));
    } catch (e) {
      if (e instanceof UserError || e?.constructor?.name === "MailError") return fail(e.message);
      console.error(e);
      return fail("Internal error: " + e.message);
    }
  };
}

export function buildMcpServer(store, { mailbox = null, mailDailyLimit = 30, allowUnknownSenders = false } = {}) {
  const server = new McpServer(
    { name: "tasoh-seller", version: "1.0.0" },
    {
      instructions:
        "TASOH Seller: the owner's dashboard to source products on Alibaba and sell them on Amazon UK with FBA. " +
        "Journey per product: " + STAGES.join(" → ") + ". Start with get_dashboard. Money is in GBP (£) unless a " +
        "field ends in _usd. Supplier messages are drafted in English; you cannot send them or pay anything from " +
        "here: the owner sends messages (Alibaba or e-mail) and pays on Alibaba, then you record it " +
        "(mark_message_sent, record_payment). Ask the owner before recording a payment or changing a price. " +
        "When e-mail is set up, send_email writes to a supplier's recorded address and read_inbox reads their " +
        "replies (with PDF quotes); then use record_quote. Never create an order or record a payment without " +
        "the owner's explicit approval.",
    },
  );

  // ------------------------------------------------------------ overview
  server.registerTool("get_dashboard", {
    title: "Dashboard",
    description: "Overview of the business: every product with its journey stage, next action, profit per unit " +
      "and margin, how many products are at each stage, and supplier purchases paid / left to pay.",
    inputSchema: {},
    annotations: READ,
  }, wrap(async () => {
    const ctx = await context(store);
    const products = ctx.products.map((p) => {
      const v = productView(p, ctx);
      return { id: v.id, name: v.name, stage: v.stage, next_action: v.next_action,
        sale_price_gbp: v.economics.price_gbp, profit_per_unit_gbp: v.economics.profit_per_unit_gbp,
        margin_pct: v.economics.margin_pct, verdict: v.economics.verdict };
    });
    const counts = Object.fromEntries(STAGES.map((s) => [s, products.filter((p) => p.stage === s).length]));
    const active = ctx.orders.filter((o) => o.status !== "Cancelled");
    const total = active.reduce((a, o) => a + orderTotalGbp(o, ctx.settings), 0);
    const paid = active.reduce((a, o) => a + (Number(o.paid_gbp) || 0), 0);
    return {
      store: ctx.settings.store_name, marketplace: ctx.settings.marketplace, stage_counts: counts, products,
      money: { supplier_purchases_gbp: Math.round(total * 100) / 100, paid_gbp: Math.round(paid * 100) / 100,
        left_to_pay_gbp: Math.round((total - paid) * 100) / 100, open_orders: active.length },
    };
  }));

  // ------------------------------------------------------------ products
  server.registerTool("list_products", {
    title: "List products",
    description: "All products with their inputs (price, supplier cost in USD, fees) and computed economics.",
    inputSchema: {},
    annotations: READ,
  }, wrap(async () => {
    const ctx = await context(store);
    return ctx.products.map((p) => productView(p, ctx));
  }));

  server.registerTool("get_product", {
    title: "Product details",
    description: "One product with its economics, suppliers (and the margin each quote gives) and purchase orders.",
    inputSchema: { product_id: z.number().int().describe("Product id from list_products") },
    annotations: READ,
  }, wrap(async ({ product_id }) => {
    const ctx = await context(store);
    const p = ctx.products.find((x) => x.id === product_id);
    if (!p) throw new UserError(`No product with id ${product_id}.`);
    return {
      ...productView(p, ctx),
      suppliers: ctx.suppliers.filter((s) => s.product_id === product_id).map((s) => ({
        ...s, quote_economics: s.unit_price_usd ? quoteEconomics(p, s, ctx.settings) : null })),
      orders: ctx.orders.filter((o) => o.product_id === product_id)
        .map((o) => ({ ...o, total_gbp: orderTotalGbp(o, ctx.settings) })),
    };
  }));

  server.registerTool("estimate_margin", {
    title: "Estimate margin",
    description: "Profit and margin for a selling price and a supplier price, without saving anything. Unset " +
      "fees use the owner's default assumptions (FBA fee, 15% referral, freight, duty, ads).",
    inputSchema: {
      sale_price_gbp: z.number().positive().describe("Amazon UK selling price including VAT, in £"),
      unit_cost_usd: z.number().nonnegative().describe("Supplier price per unit in US dollars"),
      fba_fee_gbp: z.number().nonnegative().optional(),
      freight_per_unit_gbp: z.number().nonnegative().optional(),
      first_order_qty: z.number().int().nonnegative().optional(),
    },
    annotations: READ,
  }, wrap(async (a) => {
    const settings = await store.settings();
    const p = { ...researchDefaults(settings), sale_price: a.sale_price_gbp, unit_cost_usd: a.unit_cost_usd,
      first_order_qty: a.first_order_qty || 0 };
    if (a.fba_fee_gbp !== undefined) p.fba_fee = a.fba_fee_gbp;
    if (a.freight_per_unit_gbp !== undefined) p.freight_per_unit = a.freight_per_unit_gbp;
    return { assumptions: p, economics: unitEconomics(p, settings) };
  }));

  server.registerTool("add_product", {
    title: "Add a product",
    description: "Add a new product to follow (stage Researched). Fees not given use the default assumptions.",
    inputSchema: {
      name: z.string().min(1),
      pack: z.string().default("Single").describe("e.g. 'Pack of 12'"),
      sale_price_gbp: z.number().positive().describe("Target Amazon UK price incl. VAT"),
      unit_cost_usd: z.number().nonnegative().default(0),
      first_order_qty: z.number().int().positive().default(100),
      notes: z.string().default(""),
    },
    annotations: WRITE,
  }, wrap(async (a) => {
    const settings = await store.settings();
    const id = await store.insert("products", { ...researchDefaults(settings), name: a.name, pack: a.pack,
      sale_price: a.sale_price_gbp, unit_cost_usd: a.unit_cost_usd, first_order_qty: a.first_order_qty,
      asin: "", sku: "", notes: a.notes });
    await store.insert("listings", { product_id: id, title: "", bullets: "", description: "", search_terms: "",
      status: "Draft" });
    const ctx = await context(store);
    return productView(ctx.products.find((x) => x.id === id), ctx);
  }));

  server.registerTool("update_product", {
    title: "Update a product",
    description: "Change a product's figures or identifiers. Percentages are fractions (0.15 = 15%). Changing the " +
      "price here only changes the dashboard, not Amazon.",
    inputSchema: {
      product_id: z.number().int(),
      name: z.string().optional(), pack: z.string().optional(),
      sale_price: z.number().positive().optional().describe("£ incl. VAT"),
      unit_cost_usd: z.number().nonnegative().optional(),
      freight_per_unit: z.number().nonnegative().optional().describe("£ per unit"),
      fba_fee: z.number().nonnegative().optional().describe("£ per unit"),
      referral_pct: z.number().min(0).max(1).optional(),
      duty_pct: z.number().min(0).max(1).optional(),
      ads_pct: z.number().min(0).max(1).optional(),
      other_per_unit: z.number().nonnegative().optional(),
      first_order_qty: z.number().int().nonnegative().optional(),
      first_order_fixed: z.number().nonnegative().optional(),
      asin: z.string().optional(), sku: z.string().optional(), notes: z.string().optional(),
    },
    annotations: WRITE,
  }, wrap(async ({ product_id, ...fields }) => {
    await need(store, "products", product_id, "product");
    await store.update("products", product_id, fields);
    const ctx = await context(store);
    return productView(ctx.products.find((x) => x.id === product_id), ctx);
  }));

  // ------------------------------------------------------------ suppliers & quotes
  server.registerTool("list_suppliers", {
    title: "List suppliers",
    description: "Suppliers (Alibaba), optionally for one product, with status: " + SUPPLIER_STATUSES.join(", ") + ".",
    inputSchema: { product_id: z.number().int().optional() },
    annotations: READ,
  }, wrap(async ({ product_id }) => store.read("suppliers", product_id ? { product_id } : {})));

  server.registerTool("add_supplier", {
    title: "Add a supplier",
    description: "Add an Alibaba supplier for a product (status 'To contact').",
    inputSchema: {
      product_id: z.number().int(),
      name: z.string().min(1).describe("Supplier or product title on Alibaba"),
      url: z.string().url().optional().describe("Alibaba product page"),
      email: z.string().email().optional(),
      contact: z.string().optional(),
      unit_price_usd: z.number().nonnegative().optional().describe("Listed price, $/unit"),
      moq: z.number().int().positive().optional(),
      years_on_alibaba: z.number().int().nonnegative().optional(),
      rating: z.number().min(0).max(5).optional(),
      notes: z.string().optional(),
    },
    annotations: WRITE,
  }, wrap(async (a) => {
    await need(store, "products", a.product_id, "product");
    const id = await store.insert("suppliers", { ...a, status: "To contact", trade_assurance: 1 });
    return store.get("suppliers", id);
  }));

  server.registerTool("update_supplier", {
    title: "Update a supplier",
    description: "Change a supplier's details or status.",
    inputSchema: {
      supplier_id: z.number().int(),
      status: z.enum(SUPPLIER_STATUSES).optional(),
      name: z.string().optional(), url: z.string().optional(), email: z.string().optional(),
      contact: z.string().optional(), notes: z.string().optional(),
      unit_price_usd: z.number().nonnegative().optional(), moq: z.number().int().positive().optional(),
    },
    annotations: WRITE,
  }, wrap(async ({ supplier_id, ...fields }) => {
    await need(store, "suppliers", supplier_id, "supplier");
    await store.update("suppliers", supplier_id, fields);
    return store.get("suppliers", supplier_id);
  }));

  server.registerTool("draft_supplier_message", {
    title: "Draft a supplier message",
    description: "Ready-to-send English message to a supplier (subject and body). This does not send it: give it " +
      "to the owner, or send it with an e-mail tool only if the owner approves, then call mark_message_sent.",
    inputSchema: {
      supplier_id: z.number().int(),
      kind: z.enum(MESSAGE_KINDS).default("Request for quotation"),
    },
    annotations: READ,
  }, wrap(async ({ supplier_id, kind }) => {
    const s = await need(store, "suppliers", supplier_id, "supplier");
    const p = await need(store, "products", s.product_id, "product");
    const msg = draftMessage(kind, p, s, await store.settings());
    return { to: s.email || null, alibaba_page: s.url || null, ...msg,
      how_to_send: s.email ? "E-mail the supplier." : "Open the Alibaba page, click 'Contact Supplier' and paste the body." };
  }));

  server.registerTool("mark_message_sent", {
    title: "Mark a message as sent",
    description: "Record that a message was sent to a supplier (sets status 'Sent' if it was 'To contact').",
    inputSchema: {
      supplier_id: z.number().int(),
      channel: z.enum(["e-mail", "Alibaba"]),
      subject: z.string().default(""),
      body: z.string().default(""),
    },
    annotations: WRITE,
  }, wrap(async ({ supplier_id, channel, subject, body }) => {
    const s = await need(store, "suppliers", supplier_id, "supplier");
    await store.insert("messages", { supplier_id, product_id: s.product_id, channel, to_address: s.email || "",
      subject, body, status: "sent", sent_at: new Date().toISOString().slice(0, 19) + "+00:00" });
    if (["To contact", "Message ready"].includes(s.status)) await store.update("suppliers", supplier_id, { status: "Sent" });
    return store.get("suppliers", supplier_id);
  }));

  server.registerTool("record_quote", {
    title: "Record a quote",
    description: "Save a supplier's quote (status becomes 'Quote received') and return the margin it gives.",
    inputSchema: {
      supplier_id: z.number().int(),
      unit_price_usd: z.number().positive(),
      moq: z.number().int().positive().optional(),
      shipping_usd: z.number().nonnegative().optional().describe("Total shipping cost to the UK for the MOQ"),
      lead_time_days: z.number().int().nonnegative().optional(),
      sample_cost_usd: z.number().nonnegative().optional(),
      notes: z.string().optional(),
    },
    annotations: WRITE,
  }, wrap(async ({ supplier_id, ...q }) => {
    const s = await need(store, "suppliers", supplier_id, "supplier");
    await store.update("suppliers", supplier_id, { ...q, status: "Quote received", quote_date: today() });
    const p = await need(store, "products", s.product_id, "product");
    const updated = await store.get("suppliers", supplier_id);
    return { supplier: updated, economics: quoteEconomics(p, updated, await store.settings()) };
  }));

  server.registerTool("compare_quotes", {
    title: "Compare quotes",
    description: "All priced suppliers of a product ranked by profit per unit (shipping included).",
    inputSchema: { product_id: z.number().int() },
    annotations: READ,
  }, wrap(async ({ product_id }) => {
    const p = await need(store, "products", product_id, "product");
    const settings = await store.settings();
    const rows = (await store.read("suppliers", { product_id }))
      .filter((s) => s.unit_price_usd && s.status !== "Rejected")
      .map((s) => ({ supplier_id: s.id, name: s.name, status: s.status, unit_price_usd: s.unit_price_usd,
        moq: s.moq, lead_time_days: s.lead_time_days, ...quoteEconomics(p, s, settings) }))
      .sort((a, b) => b.profit_per_unit_gbp - a.profit_per_unit_gbp);
    return { product: p.name, sale_price_gbp: p.sale_price, quotes: rows,
      best: rows[0] ? rows[0].name : null };
  }));

  server.registerTool("choose_quote", {
    title: "Choose a quote",
    description: "Select a supplier for the product (status 'Selected'); the product's cost, MOQ and freight are " +
      "updated from the quote. Next step: create_order.",
    inputSchema: { supplier_id: z.number().int() },
    annotations: WRITE,
  }, wrap(async ({ supplier_id }) => {
    const s = await need(store, "suppliers", supplier_id, "supplier");
    if (!s.unit_price_usd) throw new UserError("This supplier has no price yet: record_quote first.");
    const settings = await store.settings();
    for (const other of await store.read("suppliers", { product_id: s.product_id })) {
      if (other.status === "Selected" && other.id !== supplier_id) {
        await store.update("suppliers", other.id, { status: "Quote received" });
      }
    }
    await store.update("suppliers", supplier_id, { status: "Selected" });
    const vals = { unit_cost_usd: s.unit_price_usd };
    if (s.moq) vals.first_order_qty = s.moq;
    if (s.shipping_usd && s.moq) vals.freight_per_unit = Math.round((s.shipping_usd / s.moq / settings.usd_per_gbp) * 10000) / 10000;
    await store.update("products", s.product_id, vals);
    const ctx = await context(store);
    return productView(ctx.products.find((x) => x.id === s.product_id), ctx);
  }));

  // ------------------------------------------------------------ purchase orders
  server.registerTool("list_orders", {
    title: "List purchase orders",
    description: "Supplier purchase orders with totals in £, amount paid and status (" + ORDER_STATUSES.join(", ") + ").",
    inputSchema: { status: z.enum(ORDER_STATUSES).optional() },
    annotations: READ,
  }, wrap(async ({ status }) => {
    const settings = await store.settings();
    return (await store.read("orders", status ? { status } : {}))
      .map((o) => ({ ...o, total_gbp: orderTotalGbp(o, settings),
        left_to_pay_gbp: Math.round((orderTotalGbp(o, settings) - (Number(o.paid_gbp) || 0)) * 100) / 100 }));
  }));

  server.registerTool("create_order", {
    title: "Create a purchase order",
    description: "Record a purchase order with a supplier (status 'Awaiting payment'). Defaults come from the " +
      "supplier's quote. This does not order or pay on Alibaba: the owner does that.",
    inputSchema: {
      supplier_id: z.number().int(),
      qty: z.number().int().positive().optional(),
      unit_price_usd: z.number().positive().optional(),
      shipping_usd: z.number().nonnegative().optional(),
      payment_method: z.enum(PAYMENT_METHODS).default("Alibaba Trade Assurance"),
      alibaba_trade_id: z.string().optional().describe("Alibaba order number, if the order exists on Alibaba"),
      notes: z.string().optional(),
    },
    annotations: WRITE,
  }, wrap(async (a) => {
    const s = await need(store, "suppliers", a.supplier_id, "supplier");
    const p = await need(store, "products", s.product_id, "product");
    const id = await store.insert("orders", {
      product_id: s.product_id, supplier_id: s.id, order_date: today(),
      qty: a.qty ?? s.moq ?? p.first_order_qty, unit_price_usd: a.unit_price_usd ?? s.unit_price_usd ?? p.unit_cost_usd,
      shipping_usd: a.shipping_usd ?? s.shipping_usd ?? 0, status: "Awaiting payment", paid_gbp: 0,
      payment_method: a.payment_method, alibaba_trade_id: a.alibaba_trade_id || "", notes: a.notes || "",
    });
    const o = await store.get("orders", id);
    return { ...o, total_gbp: orderTotalGbp(o, await store.settings()) };
  }));

  server.registerTool("record_payment", {
    title: "Record a payment",
    description: "Record money the owner has paid for a purchase order (in £). The order becomes 'Paid' when " +
      "fully paid. Only use this after the owner confirms the payment was made.",
    inputSchema: {
      order_id: z.number().int(),
      amount_gbp: z.number().positive(),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("YYYY-MM-DD, default today"),
    },
    annotations: WRITE,
  }, wrap(async ({ order_id, amount_gbp, date }) => {
    const o = await need(store, "orders", order_id, "order");
    const settings = await store.settings();
    const paid = Math.round(((Number(o.paid_gbp) || 0) + amount_gbp) * 100) / 100;
    const vals = { paid_gbp: paid, paid_date: date || today() };
    if (paid >= orderTotalGbp(o, settings) - 0.01 && ["Draft", "Awaiting payment"].includes(o.status)) vals.status = "Paid";
    await store.update("orders", order_id, vals);
    const updated = await store.get("orders", order_id);
    return { ...updated, total_gbp: orderTotalGbp(updated, settings) };
  }));

  server.registerTool("update_order", {
    title: "Update a purchase order",
    description: "Change an order's status, tracking, arrival date, Alibaba order number or notes.",
    inputSchema: {
      order_id: z.number().int(),
      status: z.enum(ORDER_STATUSES).optional(),
      tracking: z.string().optional(),
      eta: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      alibaba_trade_id: z.string().optional(),
      notes: z.string().optional(),
    },
    annotations: WRITE,
  }, wrap(async ({ order_id, ...fields }) => {
    await need(store, "orders", order_id, "order");
    await store.update("orders", order_id, fields);
    return store.get("orders", order_id);
  }));

  // ------------------------------------------------------------ e-mail with suppliers
  const noMail = "E-mail is not set up on the server yet (the owner must add the purchasing mailbox).";
  const stamp = (d = new Date()) => d.toISOString().slice(0, 19) + "+00:00";

  async function syncInbox(sinceDate, limit = 50) {
    const suppliers = (await store.read("suppliers")).filter((s) => s.email);
    const byEmail = new Map(suppliers.map((s) => [s.email.trim().toLowerCase(), s]));
    const msgs = await mailbox.fetch({ since: sinceDate, limit });
    const logged = new Set((await store.read("messages")).map((m) => m.message_id).filter(Boolean));
    const out = [];
    for (const m of msgs) {
      const sup = byEmail.get(m.from);
      if (sup && m.message_id && !logged.has(m.message_id)) {
        await store.insert("messages", { supplier_id: sup.id, product_id: sup.product_id, channel: "e-mail",
          direction: "in", to_address: mailbox.address, subject: m.subject, body: m.text, status: "received",
          sent_at: m.date ? stamp(new Date(m.date)) : stamp(), message_id: m.message_id });
        logged.add(m.message_id);
      }
      out.push({ ...m, supplier: sup ? { id: sup.id, name: sup.name, product_id: sup.product_id, status: sup.status } : null });
    }
    return out;
  }

  server.registerTool("send_email", {
    title: "E-mail a supplier",
    description: "Send an e-mail to a supplier's recorded address (only that address; use update_supplier to set " +
      "it). Logs the message and marks the supplier as contacted. Write in English. Limited per day. Do not use it " +
      "to place an order or agree to pay: that needs the owner.",
    inputSchema: {
      supplier_id: z.number().int(),
      subject: z.string().min(1).max(200),
      body: z.string().min(1).max(20000),
      reply_to_message_id: z.string().optional().describe("message_id of the supplier e-mail you are answering"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, wrap(async ({ supplier_id, subject, body, reply_to_message_id }) => {
    if (!mailbox) throw new UserError(noMail);
    const s = await need(store, "suppliers", supplier_id, "supplier");
    const to = (s.email || "").trim();
    if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(to)) {
      throw new UserError(`${s.name} has no valid e-mail address. Ask for it on Alibaba, then call update_supplier.`);
    }
    const day = today();
    const sentToday = (await store.read("messages"))
      .filter((m) => m.direction === "out" && m.channel === "e-mail" && String(m.sent_at || "").startsWith(day)).length;
    if (sentToday >= mailDailyLimit) {
      throw new UserError(`Daily limit reached (${mailDailyLimit} e-mails). Try again tomorrow.`);
    }
    const cleanSubject = subject.replace(/[\r\n]+/g, " ").trim();
    const { message_id } = await mailbox.send({ to, subject: cleanSubject, text: body, inReplyTo: reply_to_message_id });
    await store.insert("messages", { supplier_id, product_id: s.product_id, channel: "e-mail", direction: "out",
      to_address: to, subject: cleanSubject, body, status: "sent", sent_at: stamp(), message_id });
    if (["To contact", "Message ready"].includes(s.status)) await store.update("suppliers", supplier_id, { status: "Sent" });
    return { sent: true, to, from: mailbox.address, message_id, supplier_status: (await store.get("suppliers", supplier_id)).status,
      emails_left_today: mailDailyLimit - sentToday - 1 };
  }));

  server.registerTool("read_inbox", {
    title: "Read supplier replies",
    description: "Read recent e-mails in the purchasing mailbox from suppliers whose address is recorded, with the " +
      "text of PDF/text attachments (quotes). Replies are logged in the message history. Use record_quote with " +
      "the prices you find.",
    inputSchema: {
      supplier_id: z.number().int().optional().describe("Only this supplier's e-mails"),
      since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("YYYY-MM-DD, default 14 days ago"),
      include_unknown_senders: z.boolean().default(false).describe("Also show e-mails from addresses not recorded on a " +
        "supplier (refused when the owner's mailbox is personal)"),
      limit: z.number().int().min(1).max(50).default(20),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, wrap(async ({ supplier_id, since, include_unknown_senders, limit }) => {
    if (!mailbox) throw new UserError(noMail);
    const sinceDate = since ? new Date(`${since}T00:00:00Z`) : new Date(Date.now() - 14 * 86400000);
    let msgs = await syncInbox(sinceDate, 50);
    if (supplier_id) msgs = msgs.filter((m) => m.supplier?.id === supplier_id);
    else if (include_unknown_senders && !allowUnknownSenders) {
      throw new UserError("This mailbox is the owner's personal inbox: only e-mails from recorded suppliers can be read. " +
        "Ask the owner for the supplier's address and save it with update_supplier.");
    } else if (!include_unknown_senders) msgs = msgs.filter((m) => m.supplier);
    msgs = msgs.slice(-limit).reverse();
    return { mailbox: mailbox.address, count: msgs.length, messages: msgs.map(({ uid, ...m }) => m) };
  }));

  server.registerTool("list_pending_followups", {
    title: "Suppliers to chase",
    description: "Suppliers contacted (status 'Sent') who have not replied for at least `days` days, oldest first. " +
      "Checks the mailbox for new replies first when e-mail is set up.",
    inputSchema: { days: z.number().int().min(0).max(60).default(3) },
    annotations: READ,
  }, wrap(async ({ days }) => {
    if (mailbox) {
      try { await syncInbox(new Date(Date.now() - 30 * 86400000)); } catch (e) { console.warn("Inbox sync failed:", e.message); }
    }
    const msgs = await store.read("messages");
    const nowMs = Date.now();
    const out = [];
    for (const s of await store.read("suppliers", {})) {
      if (s.status !== "Sent") continue;
      const mine = msgs.filter((m) => m.supplier_id === s.id);
      const lastOut = mine.filter((m) => m.direction !== "in").map((m) => m.sent_at).sort().pop() || null;
      const lastIn = mine.filter((m) => m.direction === "in").map((m) => m.sent_at).sort().pop() || null;
      if (lastIn && (!lastOut || lastIn > lastOut)) continue;
      const waited = lastOut ? Math.floor((nowMs - Date.parse(lastOut)) / 86400000) : null;
      if (waited !== null && waited < days) continue;
      out.push({ supplier_id: s.id, name: s.name, product_id: s.product_id, email: s.email || null,
        can_email: Boolean(s.email), last_contact: lastOut, days_waiting: waited,
        follow_up: s.email ? "send_email (Order follow-up or a reminder)" : "Remind on Alibaba (no e-mail recorded)" });
    }
    return out.sort((a, b) => (b.days_waiting ?? 999) - (a.days_waiting ?? 999));
  }));

  // ------------------------------------------------------------ checklist
  server.registerTool("get_checklist", {
    title: "Launch checklist",
    description: "The launch checklist steps and which are done.",
    inputSchema: {},
    annotations: READ,
  }, wrap(async () => {
    const steps = (await store.read("checklist")).sort((a, b) => (a.sort || 0) - (b.sort || 0));
    return { done: steps.filter((s) => s.done).length, total: steps.length,
      steps: steps.map((s) => ({ id: s.id, phase: s.phase, step: s.step, done: Boolean(s.done) })) };
  }));

  server.registerTool("set_checklist_step", {
    title: "Tick a checklist step",
    description: "Mark a launch checklist step as done or not done.",
    inputSchema: { step_id: z.number().int(), done: z.boolean() },
    annotations: WRITE,
  }, wrap(async ({ step_id, done }) => {
    await need(store, "checklist", step_id, "checklist step");
    await store.update("checklist", step_id, { done: done ? 1 : 0 });
    return store.get("checklist", step_id);
  }));

  return server;
}
