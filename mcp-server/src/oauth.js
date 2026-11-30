// OAuth 2.1 for clients that insist on it (Claude Console agents, claude.ai connectors...).
// The owner approves a client once by typing the server's access key (MCP_TOKEN) on the
// authorization page; the client then gets short-lived access tokens and refresh tokens.
// Clients, codes and tokens are stored (hashed) in the database, so they survive restarts.

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import { InvalidGrantError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";

const ACCESS_TTL = 60 * 60; // 1 hour
const REFRESH_TTL = 90 * 24 * 60 * 60; // 90 days
const CODE_TTL = 10 * 60; // 10 minutes

const now = () => Math.floor(Date.now() / 1000);
const hash = (s) => createHash("sha256").update(String(s)).digest("hex");
const secret = () => randomBytes(32).toString("base64url");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export function sameSecret(a, b) {
  const x = Buffer.from(String(a ?? "")), y = Buffer.from(String(b ?? ""));
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y);
}

export class TasohOAuthProvider {
  constructor(store, accessKey) {
    this.store = store;
    this.accessKey = accessKey;
    const kv = (k) => `oauth_client:${k}`;
    this.clientsStore = {
      getClient: async (id) => (await store.kvGet("secrets", kv(id))) || undefined,
      registerClient: async (client) => {
        const full = { ...client, client_id: client.client_id || randomUUID(), client_id_issued_at: client.client_id_issued_at || now() };
        await store.kvSet("secrets", kv(full.client_id), full);
        return full;
      },
    };
  }

  // Page where the owner approves the client by typing the access key.
  async authorize(client, params, res) {
    const hidden = {
      client_id: client.client_id, redirect_uri: params.redirectUri, state: params.state || "",
      code_challenge: params.codeChallenge, scope: (params.scopes || []).join(" "),
      resource: params.resource ? params.resource.href : "",
    };
    res.status(200).type("html").send(authorizePage(client.client_name || client.client_id, hidden));
  }

  // POST /oauth/approve from the page above.
  async approve(body) {
    const client = await this.clientsStore.getClient(body.client_id);
    if (!client) return { error: "Unknown client. Start the connection again from your agent." };
    if (!(client.redirect_uris || []).includes(body.redirect_uri)) return { error: "Invalid redirect address." };
    const target = new URL(body.redirect_uri);
    if (body.state) target.searchParams.set("state", body.state);
    if (body.decision === "deny") {
      target.searchParams.set("error", "access_denied");
      return { redirect: target.href };
    }
    if (!sameSecret(body.key, this.accessKey)) return { error: "Wrong access key. / Clé d'accès incorrecte.", retry: true };
    const code = secret();
    await this.store.kvSet("secrets", `oauth_code:${hash(code)}`, {
      client_id: client.client_id, code_challenge: body.code_challenge, redirect_uri: body.redirect_uri,
      scopes: body.scope ? body.scope.split(" ") : [], resource: body.resource || null, expires_at: now() + CODE_TTL,
    });
    target.searchParams.set("code", code);
    return { redirect: target.href };
  }

  async #code(client, code) {
    const rec = await this.store.kvGet("secrets", `oauth_code:${hash(code)}`);
    if (!rec || rec.client_id !== client.client_id || rec.expires_at < now()) {
      throw new InvalidGrantError("Invalid or expired authorization code");
    }
    return rec;
  }

  async challengeForAuthorizationCode(client, code) {
    return (await this.#code(client, code)).code_challenge;
  }

  async exchangeAuthorizationCode(client, code, codeVerifier, redirectUri) {
    const rec = await this.#code(client, code);
    if (redirectUri && redirectUri !== rec.redirect_uri) throw new InvalidGrantError("redirect_uri does not match");
    await this.store.kvDelete("secrets", `oauth_code:${hash(code)}`);
    return this.#issue(client.client_id, rec.scopes, rec.resource);
  }

  async exchangeRefreshToken(client, refreshToken, scopes) {
    const key = `oauth_refresh:${hash(refreshToken)}`;
    const rec = await this.store.kvGet("secrets", key);
    if (!rec || rec.client_id !== client.client_id || rec.expires_at < now()) {
      throw new InvalidGrantError("Invalid or expired refresh token");
    }
    await this.store.kvDelete("secrets", key); // rotate
    return this.#issue(client.client_id, scopes && scopes.length ? scopes : rec.scopes, rec.resource);
  }

  async #issue(clientId, scopes, resource) {
    const access = secret(), refresh = secret();
    await this.store.kvSet("secrets", `oauth_access:${hash(access)}`,
      { client_id: clientId, scopes, resource, expires_at: now() + ACCESS_TTL });
    await this.store.kvSet("secrets", `oauth_refresh:${hash(refresh)}`,
      { client_id: clientId, scopes, resource, expires_at: now() + REFRESH_TTL });
    return { access_token: access, token_type: "bearer", expires_in: ACCESS_TTL, refresh_token: refresh,
      scope: (scopes || []).join(" ") };
  }

  async verifyAccessToken(token) {
    const rec = await this.store.kvGet("secrets", `oauth_access:${hash(token)}`);
    if (!rec || rec.expires_at < now()) throw new InvalidTokenError("Invalid or expired access token");
    return { token, clientId: rec.client_id, scopes: rec.scopes || [], expiresAt: rec.expires_at,
      ...(rec.resource ? { resource: new URL(rec.resource) } : {}) };
  }

  async revokeToken(client, { token }) {
    await this.store.kvDelete("secrets", `oauth_access:${hash(token)}`);
    await this.store.kvDelete("secrets", `oauth_refresh:${hash(token)}`);
  }
}

export function authorizePage(clientName, hidden, error = "") {
  const fields = Object.entries(hidden).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join("");
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>TASOH Seller · Autoriser</title>
<style>
body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f3f4f6;color:#111827}
main{max-width:440px;margin:40px auto;background:#fff;border-radius:14px;padding:28px 24px;box-shadow:0 4px 24px rgba(0,0,0,.08)}
h1{font-size:22px;margin:0 0 6px;color:#115e59}p{line-height:1.5;color:#374151}
label{display:block;font-weight:600;margin:18px 0 6px}input[type=password]{width:100%;box-sizing:border-box;padding:12px;font-size:16px;border:1px solid #d1d5db;border-radius:8px}
.err{background:#fef2f2;color:#b91c1c;padding:10px 12px;border-radius:8px;margin-top:12px}
.row{display:flex;gap:10px;margin-top:20px}button{flex:1;padding:12px;font-size:16px;border-radius:8px;border:0;cursor:pointer}
.ok{background:#115e59;color:#fff}.no{background:#e5e7eb;color:#111827}small{color:#6b7280}
</style></head><body><main>
<h1>TASOH Seller</h1>
<p><b>${esc(clientName)}</b> demande l'accès à vos données TASOH Seller (produits, fournisseurs, devis, commandes).<br>
<small>${esc(clientName)} is asking to access your TASOH Seller data.</small></p>
<form method="post" action="/oauth/approve">${fields}
<label for="key">Clé d'accès / Access key</label>
<input id="key" name="key" type="password" autocomplete="current-password" required autofocus>
${error ? `<div class="err">${esc(error)}</div>` : ""}
<div class="row"><button class="no" name="decision" value="deny" formnovalidate>Refuser</button>
<button class="ok" name="decision" value="allow">Autoriser</button></div>
</form>
<p><small>L'agent pourra lire et modifier vos données, mais jamais payer, envoyer de message ni publier sur Amazon.</small></p>
</main></body></html>`;
}
