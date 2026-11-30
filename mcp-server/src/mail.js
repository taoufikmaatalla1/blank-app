// Supplier e-mail for the agent: send through SMTP, read replies through IMAP.
// Works with any mailbox; defaults are Hostinger's business e-mail servers.
//   MAIL_ADDRESS, MAIL_PASSWORD                 the dedicated purchasing mailbox
//   SMTP_HOST (smtp.hostinger.com), SMTP_PORT (465)
//   IMAP_HOST (imap.hostinger.com), IMAP_PORT (993)
//   MAIL_FROM_NAME (store name), MAIL_DAILY_LIMIT (30 e-mails per day)
//   MAIL_ALLOW_UNKNOWN_SENDERS (0): 1 lets the agent see e-mails from addresses that are not a
//     recorded supplier. Keep 0 for a personal inbox such as a Gmail address.
//   MAIL_SAVE_SENT (1, but 0 for Gmail, which already keeps sent mail): save a copy in "Sent".

const MAX_TEXT = 8000;
const MAX_ATTACHMENT_TEXT = 12000;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export function mailConfig(env = process.env) {
  if (!env.MAIL_ADDRESS || !env.MAIL_PASSWORD) return null;
  return {
    address: env.MAIL_ADDRESS,
    password: env.MAIL_PASSWORD,
    fromName: env.MAIL_FROM_NAME || "",
    smtp: { host: env.SMTP_HOST || "smtp.hostinger.com", port: Number(env.SMTP_PORT || 465) },
    imap: { host: env.IMAP_HOST || "imap.hostinger.com", port: Number(env.IMAP_PORT || 993) },
    dailyLimit: Number(env.MAIL_DAILY_LIMIT || 30),
    allowUnknownSenders: ["1", "true", "yes"].includes(String(env.MAIL_ALLOW_UNKNOWN_SENDERS || "").toLowerCase()),
    saveSent: env.MAIL_SAVE_SENT !== undefined
      ? ["1", "true", "yes"].includes(String(env.MAIL_SAVE_SENT).toLowerCase())
      : !/gmail\.com$/i.test(env.SMTP_HOST || ""),
  };
}

const clip = (s, n) => (s && s.length > n ? `${s.slice(0, n)}\n[... truncated]` : s || "");

async function attachmentText(att) {
  const type = (att.contentType || "").toLowerCase();
  const name = (att.filename || "").toLowerCase();
  if (!att.content || att.size > MAX_ATTACHMENT_BYTES) return null;
  try {
    if (type === "application/pdf" || name.endsWith(".pdf")) {
      const { extractText, getDocumentProxy } = await import("unpdf");
      const pdf = await getDocumentProxy(new Uint8Array(att.content));
      const { text } = await extractText(pdf, { mergePages: true });
      return clip(text, MAX_ATTACHMENT_TEXT);
    }
    if (type.startsWith("text/") || /\.(txt|csv)$/.test(name)) return clip(att.content.toString("utf8"), MAX_ATTACHMENT_TEXT);
  } catch (e) {
    return `[could not read attachment: ${e.message}]`;
  }
  return null; // images, spreadsheets...: listed but not read
}

export async function parseMessage(source) {
  const { simpleParser } = await import("mailparser");
  const m = await simpleParser(source);
  const attachments = [];
  for (const a of m.attachments || []) {
    attachments.push({ filename: a.filename || "(unnamed)", content_type: a.contentType, size: a.size,
      text: await attachmentText(a) });
  }
  return {
    message_id: m.messageId || null,
    in_reply_to: m.inReplyTo || null,
    date: m.date ? m.date.toISOString() : null,
    from: (m.from?.value?.[0]?.address || "").toLowerCase(),
    from_name: m.from?.value?.[0]?.name || "",
    subject: m.subject || "",
    text: clip((m.text || "").trim(), MAX_TEXT),
    attachments,
  };
}

export class MailError extends Error {}

// Turn a mail server error into a message the owner can act on.
export function describe(e, protocol) {
  const detail = [e.responseText, e.response, e.serverResponseCode, e.code].filter(Boolean).join(" | ");
  if (e.authenticationFailed || e.code === "EAUTH" || /auth|credentials|password|login/i.test(detail)) {
    return `The mailbox refused the login (${protocol}). For Gmail, MAIL_PASSWORD must be a 16-letter app password ` +
      `(Google account → Security → App passwords), not the normal password. Server said: ${detail || e.message}`;
  }
  return `${protocol} error: ${detail || e.message}`;
}

// Real mailbox. Tests replace it with a fake that has the same two methods.
export class Mailbox {
  constructor(cfg) {
    this.cfg = cfg;
  }

  get address() {
    return this.cfg.address;
  }

  async send({ to, subject, text, inReplyTo }) {
    const nodemailer = (await import("nodemailer")).default;
    const transport = nodemailer.createTransport({
      host: this.cfg.smtp.host, port: this.cfg.smtp.port, secure: this.cfg.smtp.port === 465,
      auth: { user: this.cfg.address, pass: this.cfg.password },
    });
    const mail = {
      from: this.cfg.fromName ? { name: this.cfg.fromName, address: this.cfg.address } : this.cfg.address,
      to, subject, text, ...(inReplyTo ? { inReplyTo, references: [inReplyTo] } : {}),
    };
    let info;
    try {
      info = await transport.sendMail(mail);
    } catch (e) {
      throw new MailError(describe(e, "SMTP"));
    }
    // Keep a copy in the mailbox's Sent folder (SMTP alone does not), so the owner sees it in webmail.
    if (this.cfg.saveSent) try {
      const MailComposer = (await import("nodemailer/lib/mail-composer")).default;
      const raw = await new MailComposer({ ...mail, messageId: info.messageId }).compile().build();
      await this.#imap(async (client) => {
        const sent = (await client.list()).find((b) => b.specialUse === "\\Sent")?.path || "INBOX.Sent";
        await client.append(sent, raw, ["\\Seen"]);
      });
    } catch (e) {
      console.warn("Could not save a copy in Sent:", e.message);
    }
    return { message_id: info.messageId };
  }

  async fetch({ since, limit = 20 }) {
    return this.#imap(async (client) => {
      const out = [];
      const lock = await client.getMailboxLock("INBOX");
      try {
        const uids = await client.search({ since }, { uid: true });
        for (const uid of (uids || []).slice(-limit)) {
          const msg = await client.fetchOne(uid, { source: true }, { uid: true });
          if (msg?.source) out.push({ uid, ...(await parseMessage(msg.source)) });
        }
      } finally {
        lock.release();
      }
      return out;
    });
  }

  async #imap(fn) {
    const { ImapFlow } = await import("imapflow");
    const client = new ImapFlow({ host: this.cfg.imap.host, port: this.cfg.imap.port, secure: true,
      auth: { user: this.cfg.address, pass: this.cfg.password }, logger: false });
    try {
      await client.connect();
    } catch (e) {
      throw new MailError(describe(e, "IMAP"));
    }
    try {
      return await fn(client);
    } finally {
      await client.logout().catch(() => {});
    }
  }
}
