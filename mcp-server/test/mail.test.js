import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { createApp } from "../server.js";
import { parseMessage } from "../src/mail.js";

const TOKEN = "mail-test-token";

// A real one-page PDF containing a supplier quote.
function quotePdf(text) {
  const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets = [];
  objs.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

function rawEmail({ from, subject, text, pdf, id }) {
  const b = "BOUNDARY42";
  return Buffer.from([
    `From: Alice Chen <${from}>`, "To: achats@example.com", `Subject: ${subject}`, `Message-ID: <${id}@supplier.cn>`,
    "Date: Mon, 30 Nov 2026 08:00:00 +0000", "MIME-Version: 1.0", `Content-Type: multipart/mixed; boundary="${b}"`, "",
    `--${b}`, "Content-Type: text/plain; charset=utf-8", "", text, "",
    `--${b}`, 'Content-Type: application/pdf; name="quote.pdf"', "Content-Transfer-Encoding: base64",
    'Content-Disposition: attachment; filename="quote.pdf"', "", pdf.toString("base64"), `--${b}--`, "",
  ].join("\r\n"));
}

class FakeMailbox {
  address = "achats@example.com";
  sent = [];
  inbox = [];
  async send(m) { this.sent.push(m); return { message_id: `<out-${this.sent.length}@example.com>` }; }
  async fetch() { return Promise.all(this.inbox.map(async (raw, i) => ({ uid: i + 1, ...(await parseMessage(raw)) }))); }
}

let app, server, base, box, c;
const call = async (name, args = {}) => {
  const r = await c.callTool({ name, arguments: args });
  if (r.isError) throw new Error(r.content[0].text);
  return JSON.parse(r.content[0].text);
};
const callErr = async (name, args) => (await c.callTool({ name, arguments: args })).content[0].text;

before(async () => {
  box = new FakeMailbox();
  app = await createApp({ MCP_TOKEN: TOKEN, SQLITE_PATH: ":memory:", MAIL_DAILY_LIMIT: "2",
    MAIL_ALLOW_UNKNOWN_SENDERS: "1" }, { mailbox: box });
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
  c = new Client({ name: "mail-test", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } }));
});
after(async () => { await c.close(); server.close(); app.close(); });

test("e-mail loop: send to the recorded address, read the PDF quote, record it", async () => {
  const p = await call("add_product", { name: "Felt Christmas tree", sale_price_gbp: 12.99, first_order_qty: 200 });
  const noMail = await call("add_supplier", { product_id: p.id, name: "No e-mail Ltd" });
  const s = await call("add_supplier", { product_id: p.id, name: "Tianjin Rongsen Felt", email: "Alice@Rongsen.cn" });

  assert.match(await callErr("send_email", { supplier_id: noMail.id, subject: "Hi", body: "x" }), /no valid e-mail/);

  const draft = await call("draft_supplier_message", { supplier_id: s.id });
  const res = await call("send_email", { supplier_id: s.id, subject: draft.subject + "\nBcc: evil@x.com", body: draft.body });
  assert.equal(res.to, "Alice@Rongsen.cn");
  assert.equal(box.sent[0].to, "Alice@Rongsen.cn");
  assert.ok(!box.sent[0].subject.includes("\n"), "no header injection through the subject");
  assert.equal(res.supplier_status, "Sent");

  // Not replied yet -> listed for follow-up (0 days threshold).
  const pending = await call("list_pending_followups", { days: 0 });
  assert.ok(pending.some((x) => x.supplier_id === s.id && x.can_email));

  // Supplier answers with a PDF quote.
  box.inbox.push(rawEmail({ from: "alice@rongsen.cn", subject: "Re: " + draft.subject, id: "q1",
    text: "Dear buyer, please find our quotation attached.", pdf: quotePdf("Unit price USD 1.55 MOQ 300 pcs lead time 15 days") }));
  box.inbox.push(rawEmail({ from: "spam@unknown.biz", subject: "Win a prize", id: "s1", text: "Click", pdf: quotePdf("spam") }));

  const inbox = await call("read_inbox", {});
  assert.equal(inbox.count, 1, "unknown senders hidden by default");
  const m = inbox.messages[0];
  assert.equal(m.supplier.id, s.id);
  assert.match(m.attachments[0].text, /Unit price USD 1\.55/);
  assert.equal((await call("read_inbox", { include_unknown_senders: true })).count, 2);

  // The reply is logged once, and the supplier no longer needs chasing.
  await call("read_inbox", {});
  const replies = (await call("get_product", { product_id: p.id })).suppliers;
  assert.ok(replies.length === 2);
  assert.ok(!(await call("list_pending_followups", { days: 0 })).some((x) => x.supplier_id === s.id));

  const q = await call("record_quote", { supplier_id: s.id, unit_price_usd: 1.55, moq: 300, lead_time_days: 15 });
  assert.equal(q.supplier.status, "Quote received");

  // Daily limit (2 in this test): one sent already, one more allowed, then refused.
  await call("send_email", { supplier_id: s.id, subject: "Samples", body: "Could you send samples?", reply_to_message_id: m.message_id });
  assert.equal(box.sent[1].inReplyTo, m.message_id);
  assert.match(await callErr("send_email", { supplier_id: s.id, subject: "Again", body: "x" }), /Daily limit/);
});

test("a personal inbox never shows e-mails from unknown senders", async () => {
  const fake = new FakeMailbox();
  fake.inbox.push(rawEmail({ from: "friend@family.fr", subject: "Dinner", id: "p1", text: "Private", pdf: quotePdf("x") }));
  const priv = await createApp({ MCP_TOKEN: TOKEN, SQLITE_PATH: ":memory:" }, { mailbox: fake });
  const srv = await new Promise((r) => { const s = priv.listen(0, () => r(s)); });
  const cl = new Client({ name: "t", version: "1" });
  await cl.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${srv.address().port}/mcp`),
    { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } }));
  const all = JSON.parse((await cl.callTool({ name: "read_inbox", arguments: {} })).content[0].text);
  assert.equal(all.count, 0);
  const r = await cl.callTool({ name: "read_inbox", arguments: { include_unknown_senders: true } });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /personal inbox/);
  await cl.close(); srv.close(); priv.close();
});

test("Gmail does not get a duplicate copy in Sent", async () => {
  const { mailConfig } = await import("../src/mail.js");
  assert.equal(mailConfig({ MAIL_ADDRESS: "a@gmail.com", MAIL_PASSWORD: "x", SMTP_HOST: "smtp.gmail.com" }).saveSent, false);
  assert.equal(mailConfig({ MAIL_ADDRESS: "a@x.com", MAIL_PASSWORD: "x" }).saveSent, true);
  assert.equal(mailConfig({ MAIL_ADDRESS: "a@x.com", MAIL_PASSWORD: "x" }).allowUnknownSenders, false);
});

test("without a mailbox the e-mail tools explain what is missing", async () => {
  const bare = await createApp({ MCP_TOKEN: TOKEN, SQLITE_PATH: ":memory:" });
  const srv = await new Promise((r) => { const s = bare.listen(0, () => r(s)); });
  const cl = new Client({ name: "t", version: "1" });
  await cl.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${srv.address().port}/mcp`),
    { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } }));
  const r = await cl.callTool({ name: "read_inbox", arguments: {} });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /not set up/);
  await cl.close(); srv.close(); bare.close();
});

test("mail server errors are explained", async () => {
  const { describe } = await import("../src/mail.js");
  assert.match(describe({ authenticationFailed: true, responseText: "Invalid credentials (Failure)" }, "IMAP"), /16-letter app password/);
  assert.match(describe({ code: "ECONNREFUSED", message: "connect refused" }, "SMTP"), /SMTP error: ECONNREFUSED/);
});
