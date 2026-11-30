// TASOH Seller server on Hostinger.
//   POST /mcp            MCP endpoint for the owner's agent (Streamable HTTP, stateless)
//   POST /mcp/<token>    same, for agents that can only be given a URL
//   POST /api/db         data API used by the Streamlit app (same database as the agent)
//   GET  /health         liveness check (no secret needed)
// Every route except /health needs the secret token (env MCP_TOKEN):
//   Authorization: Bearer <token>   or   X-API-Key: <token>   or   /mcp/<token>
// /mcp also accepts OAuth 2.1 access tokens (for clients that require OAuth, such as Claude
// Console agents): when PUBLIC_URL is set, the server is its own authorization server and the
// owner approves a client by typing the access key on /authorize.

import { timingSafeEqual } from "node:crypto";

import express from "express";
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import { Mailbox, mailConfig } from "./src/mail.js";
import { authorizePage, TasohOAuthProvider } from "./src/oauth.js";

import { openStore, UserError } from "./src/store.js";
import { buildMcpServer } from "./src/tools.js";

export async function createApp(env = process.env, { mailbox } = {}) {
  const token = env.MCP_TOKEN || "";
  const store = await openStore(env);
  const mailCfg = mailConfig(env);
  const mail = mailbox ?? (mailCfg ? new Mailbox(mailCfg) : null);
  const mailOpts = { mailbox: mail, mailDailyLimit: mailCfg?.dailyLimit ?? Number(env.MAIL_DAILY_LIMIT || 30),
    allowUnknownSenders: mailCfg ? mailCfg.allowUnknownSenders
      : ["1", "true", "yes"].includes(String(env.MAIL_ALLOW_UNKNOWN_SENDERS || "").toLowerCase()) };
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1); // one proxy (Hostinger) in front: real client IPs for rate limiting
  app.use(express.json({ limit: "5mb" }));

  const same = (a, b) => {
    const x = Buffer.from(String(a)), y = Buffer.from(String(b));
    return x.length === y.length && timingSafeEqual(x, y);
  };
  const authorized = (req) => {
    if (!token) return false; // refuse everything until a token is configured
    const bearer = (req.get("authorization") || "").replace(/^Bearer\s+/i, "");
    return same(bearer, token) || same(req.get("x-api-key") || "", token) ||
      (req.params.token !== undefined && same(req.params.token, token));
  };
  const guard = (req, res, next) => {
    if (!token) return res.status(503).json({ error: "Server not configured: set MCP_TOKEN." });
    if (!authorized(req)) return res.status(401).json({ error: "Missing or invalid token." });
    next();
  };

  // ------------------------------------------------------------ OAuth (optional)
  const publicUrl = (env.PUBLIC_URL || "").replace(/\/+$/, "");
  const oauth = publicUrl && token ? new TasohOAuthProvider(store, token) : null;
  const resourceMetadataUrl = oauth ? getOAuthProtectedResourceMetadataUrl(new URL(`${publicUrl}/mcp`)) : null;
  if (oauth) {
    app.use(mcpAuthRouter({
      provider: oauth, issuerUrl: new URL(publicUrl), resourceServerUrl: new URL(`${publicUrl}/mcp`),
      resourceName: "TASOH Seller", scopesSupported: ["tasoh"],
    }));
    app.post("/oauth/approve", express.urlencoded({ extended: false }), async (req, res) => {
      try {
        const r = await oauth.approve(req.body || {});
        if (r.redirect) return res.redirect(302, r.redirect);
        const client = await oauth.clientsStore.getClient(req.body.client_id);
        const { key, decision, ...hidden } = req.body || {};
        res.status(r.retry ? 401 : 400).type("html")
          .send(authorizePage(client?.client_name || req.body.client_id || "", hidden, r.error));
      } catch (e) {
        console.error("OAuth approve error", e);
        res.status(500).type("text").send("Authorization error");
      }
    });
  }

  // /mcp: the access key, or an OAuth access token issued above.
  const mcpGuard = async (req, res, next) => {
    if (!token) return res.status(503).json({ error: "Server not configured: set MCP_TOKEN." });
    if (authorized(req)) return next();
    const bearer = (req.get("authorization") || "").match(/^Bearer\s+(.+)$/i)?.[1];
    if (oauth && bearer) {
      try {
        req.auth = await oauth.verifyAccessToken(bearer);
        return next();
      } catch { /* fall through to 401 */ }
    }
    if (resourceMetadataUrl) {
      res.set("WWW-Authenticate",
        `Bearer error="invalid_token", error_description="Missing or invalid token", resource_metadata="${resourceMetadataUrl}"`);
    }
    return res.status(401).json({ error: "Missing or invalid token." });
  };

  app.get("/", (req, res) => res.type("text/plain").send("TASOH Seller MCP server. POST /mcp with your token."));
  app.get("/health", async (req, res) => {
    try {
      await store.read("checklist");
      res.json({ ok: true, database: "ok", email: mail ? "configured" : "not configured" });
    } catch (e) {
      res.status(500).json({ ok: false, database: "error" });
    }
  });

  // ------------------------------------------------------------ MCP
  const mcp = async (req, res) => {
    const server = buildMcpServer(store, mailOpts);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      transport.close();
      server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      console.error("MCP error", e);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
      }
    }
  };
  const notAllowed = (req, res) =>
    res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
  app.post("/mcp", mcpGuard, mcp);
  app.post("/mcp/:token", mcpGuard, mcp);
  app.get(["/mcp", "/mcp/:token"], mcpGuard, notAllowed);
  app.delete(["/mcp", "/mcp/:token"], mcpGuard, notAllowed);

  // ------------------------------------------------------------ data API for the Streamlit app
  app.post("/api/db", guard, async (req, res) => {
    const { op, table, id, rows, values, where, key, value, limit } = req.body || {};
    try {
      let result = null;
      switch (op) {
        case "init": result = await store.init(); break;
        case "read": result = await store.read(table, where || {}); break;
        case "read_many": {
          result = {};
          for (const t of req.body.tables || []) result[t] = await store.read(t);
          break;
        }
        case "write": await store.write(table, rows || []); break;
        case "insert": result = await store.insert(table, values || {}); break;
        case "update": await store.update(table, Number(id), values || {}); break;
        case "delete": await store.delete(table, Number(id)); break;
        case "get_settings": result = await store.settings(); break;
        case "save_settings": await store.saveSettings(values || {}); break;
        case "clear_settings": await store.clearSettings(); break;
        case "get_secret": result = await store.kvGet("secrets", String(key)); break;
        case "set_secret": await store.kvSet("secrets", String(key), value); break;
        case "add_event": result = await store.addEvent(values.source, values.kind, values.dedup_key, values.payload); break;
        case "events": result = await store.events(limit); break;
        default: throw new UserError(`Unknown op: ${op}`);
      }
      res.json({ ok: true, result });
    } catch (e) {
      if (e instanceof UserError) return res.status(400).json({ ok: false, error: e.message });
      console.error("DB API error", e);
      res.status(500).json({ ok: false, error: "Database error" });
    }
  });

  app.close = () => store.d.close();
  return app;
}
