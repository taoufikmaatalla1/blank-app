import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { after, before, test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { createApp } from "../server.js";

const KEY = "owner-access-key-456";
const REDIRECT = "https://claude.example/api/mcp/auth_callback";
let app, server, base;

const freePort = () => new Promise((r) => { const s = createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });

before(async () => {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  app = await createApp({ MCP_TOKEN: KEY, SQLITE_PATH: ":memory:", PUBLIC_URL: base });
  await new Promise((r) => { server = app.listen(port, "127.0.0.1", r); });
});
after(() => { server.close(); app.close(); });

const form = (obj) => new URLSearchParams(obj).toString();

test("an OAuth client can connect after the owner types the access key", async () => {
  // 1. Unauthenticated call tells the client where to find the authorization server.
  const r401 = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(r401.status, 401);
  const www = r401.headers.get("www-authenticate");
  const metaUrl = www.match(/resource_metadata="([^"]+)"/)[1];
  const prm = await (await fetch(metaUrl)).json();
  assert.equal(prm.resource, `${base}/mcp`);
  const asMeta = await (await fetch(`${prm.authorization_servers[0].replace(/\/$/, "")}/.well-known/oauth-authorization-server`)).json();
  assert.ok(asMeta.registration_endpoint && asMeta.authorization_endpoint && asMeta.token_endpoint);

  // 2. Dynamic client registration.
  const reg = await (await fetch(asMeta.registration_endpoint, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }) })).json();
  assert.ok(reg.client_id);

  // 3. Authorization page (PKCE S256).
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authUrl = new URL(asMeta.authorization_endpoint);
  for (const [k, v] of Object.entries({ response_type: "code", client_id: reg.client_id, redirect_uri: REDIRECT,
    code_challenge: challenge, code_challenge_method: "S256", state: "xyz", resource: `${base}/mcp` })) authUrl.searchParams.set(k, v);
  const page = await fetch(authUrl, { redirect: "manual" });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Clé d'accès/);
  const hidden = Object.fromEntries([...html.matchAll(/type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2].replace(/&amp;/g, "&")]));

  // 4. Wrong key is refused, right key redirects with a code.
  const bad = await fetch(`${base}/oauth/approve`, { method: "POST", redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ ...hidden, key: "nope", decision: "allow" }) });
  assert.equal(bad.status, 401);
  const good = await fetch(`${base}/oauth/approve`, { method: "POST", redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ ...hidden, key: KEY, decision: "allow" }) });
  assert.equal(good.status, 302);
  const back = new URL(good.headers.get("location"));
  assert.equal(back.origin + back.pathname, REDIRECT);
  assert.equal(back.searchParams.get("state"), "xyz");
  const code = back.searchParams.get("code");

  // 5. Code + PKCE verifier -> tokens; the code works only once.
  const tok = await (await fetch(asMeta.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: reg.client_id, code_verifier: verifier }) })).json();
  assert.ok(tok.access_token && tok.refresh_token, JSON.stringify(tok));
  const again = await fetch(asMeta.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: reg.client_id, code_verifier: verifier }) });
  assert.equal(again.status, 400);

  // 6. The access token opens the MCP endpoint.
  const c = new Client({ name: "oauth-test", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`),
    { requestInit: { headers: { authorization: `Bearer ${tok.access_token}` } } }));
  assert.ok((await c.listTools()).tools.some((t) => t.name === "get_dashboard"));
  await c.close();

  // 7. Refresh rotates the refresh token.
  const ref = await (await fetch(asMeta.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: reg.client_id }) })).json();
  assert.ok(ref.access_token && ref.refresh_token);
  const reuse = await fetch(asMeta.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: reg.client_id }) });
  assert.equal(reuse.status, 400);
});

test("deny sends the user back with access_denied; the plain key still works", async () => {
  const reg = await (await fetch(`${base}/register`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "X", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }) })).json();
  const r = await fetch(`${base}/oauth/approve`, { method: "POST", redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form({ client_id: reg.client_id, redirect_uri: REDIRECT, state: "s", code_challenge: "c", decision: "deny" }) });
  assert.equal(new URL(r.headers.get("location")).searchParams.get("error"), "access_denied");
  const ok = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json",
    accept: "application/json, text/event-stream", authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  assert.equal(ok.status, 200);
  const fake = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer forged" }, body: "{}" });
  assert.equal(fake.status, 401);
});
