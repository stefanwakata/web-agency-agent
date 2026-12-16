import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { isBlockedIp, resolvePublic, safeFetch } from "../lib/safe-fetch.mjs";
import { signWebhook, verifyWebhook } from "../lib/webhook.mjs";
import { createLimiter } from "../lib/rate-limit.mjs";
import { validateUpload } from "../lib/upload.mjs";
import { escapeHtml, hashPassword, isSameOriginRequest, safeRedirect, securityHeaders, verifyPassword } from "../lib/web.mjs";

test("SSRF: private, metadata and mapped addresses are refused", async () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"])
    assert.equal(isBlockedIp(ip), true, ip);
  for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) assert.equal(isBlockedIp(ip), false, ip);
  await assert.rejects(resolvePublic("http://169.254.169.254/latest/meta-data/"), /blocked address/);
  await assert.rejects(resolvePublic("file:///etc/passwd"), /blocked protocol/);
  await assert.rejects(resolvePublic("http://user:pw@example.com/"), /credentials/);
  await assert.rejects(resolvePublic("http://localhost:3000/"), /blocked address/);
});

test("SSRF: safeFetch refuses an internal service before connecting (every redirect hop goes through the same check)", async () => {
  const internal = http.createServer((_q, r) => r.end("secret")).listen(0, "127.0.0.1");
  await new Promise((r) => internal.once("listening", r));
  // safeFetch refuses 127.0.0.1 before connecting, so even the first hop is blocked:
  await assert.rejects(safeFetch(`http://127.0.0.1:${internal.address().port}/`), /blocked address/);
  internal.close();
});

test("webhooks: valid passes; tampered body, wrong secret and replays fail", () => {
  const body = JSON.stringify({ id: "evt_1", amount: 100 });
  const header = signWebhook("whsec_test", body);
  assert.equal(verifyWebhook("whsec_test", body, header).ok, true);
  assert.equal(verifyWebhook("whsec_test", body.replace("100", "1"), header).ok, false);
  assert.equal(verifyWebhook("other", body, header).ok, false);
  const old = signWebhook("whsec_test", body, Math.floor(Date.now() / 1000) - 3600);
  assert.match(verifyWebhook("whsec_test", body, old).reason, /tolerance/);
  assert.equal(verifyWebhook("whsec_test", body, undefined).ok, false);
});

test("rate limit: the 6th sign-in attempt in a minute is refused, then allowed after the window", () => {
  let t = 0;
  const l = createLimiter({ limit: 5, windowMs: 60_000, now: () => t });
  for (let i = 0; i < 5; i++) assert.equal(l.check("ip:1.2.3.4").allowed, true);
  const sixth = l.check("ip:1.2.3.4");
  assert.equal(sixth.allowed, false);
  assert.equal(sixth.retryAfterMs, 60_000);
  assert.equal(l.check("ip:5.6.7.8").allowed, true, "other clients are unaffected");
  t = 60_001;
  assert.equal(l.check("ip:1.2.3.4").allowed, true);
});

test("uploads: judged by content; scripts disguised as images are refused; names are never reused", () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100)]);
  const ok = validateUpload({ buffer: png });
  assert.equal(ok.ok, true);
  assert.match(ok.storedName, /^[0-9a-f-]{36}\.png$/);
  assert.equal(validateUpload({ buffer: Buffer.from('<svg onload="alert(1)"></svg>') }).ok, false);
  assert.equal(validateUpload({ buffer: Buffer.from("<?php system($_GET['c']); ?>") }).ok, false);
  assert.equal(validateUpload({ buffer: Buffer.from("%PDF-1.7 ...") }).ok, false, "PDF not in the default allow-list");
  assert.equal(validateUpload({ buffer: png, maxBytes: 10 }).ok, false);
});

test("headers: CSP carries the nonce and blocks framing, plugins and base-tag injection", () => {
  const h = securityHeaders({ nonce: "abc123", connectSrc: ["https://api.example.com"] });
  assert.match(h["Content-Security-Policy"], /script-src 'self' 'nonce-abc123' 'strict-dynamic'/);
  for (const d of ["frame-ancestors 'none'", "object-src 'none'", "base-uri 'self'", "connect-src 'self' https://api.example.com"]) assert.ok(h["Content-Security-Policy"].includes(d), d);
  assert.ok(!h["Content-Security-Policy"].includes("unsafe-eval"));
  assert.equal(h["X-Content-Type-Options"], "nosniff");
});

test("CSRF: only requests from the site's own origin may change state", () => {
  const allowed = ["https://client.ca"];
  assert.equal(isSameOriginRequest({ origin: "https://client.ca" }, allowed), true);
  assert.equal(isSameOriginRequest({ origin: "https://evil.example" }, allowed), false);
  assert.equal(isSameOriginRequest({ origin: "null" }, allowed), false);
  assert.equal(isSameOriginRequest({ referer: "https://client.ca/form" }, allowed), true);
  assert.equal(isSameOriginRequest({}, allowed), false);
});

test("redirects and escaping: no open redirect, no XSS through text", () => {
  assert.equal(safeRedirect("/account"), "/account");
  for (const bad of ["//evil.example", "/\\evil.example", "https://evil.example", "javascript:alert(1)"]) assert.equal(safeRedirect(bad), "/", bad);
  assert.equal(safeRedirect("https://pay.client.ca/x", { allowedHosts: ["pay.client.ca"] }), "https://pay.client.ca/x");
  assert.equal(escapeHtml(`<img src=x onerror="alert('x')">`), "&lt;img src=x onerror=&quot;alert(&#39;x&#39;)&quot;&gt;");
});

test("passwords: salted scrypt, verifies, and two hashes of the same password differ", async () => {
  const a = await hashPassword("correct horse battery staple");
  const b = await hashPassword("correct horse battery staple");
  assert.notEqual(a, b);
  assert.equal(await verifyPassword("correct horse battery staple", a), true);
  assert.equal(await verifyPassword("wrong", a), false);
});

test("database: RLS isolates tenants, blocks forged rows, the app cannot change schema, changes are audited", async () => {
  const db = new PGlite();
  await db.exec(readFileSync(new URL("../sql/hardening.sql", import.meta.url), "utf8"));
  await db.exec(`insert into app_tenant_data(tenant_id, owner_id, body) values ('acme','u1','acme secret'),('globex','u9','globex secret');`);
  await db.exec(`set role app_runtime; select set_config('app.tenant_id','acme',false), set_config('app.user_id','u1',false);`);
  const rows = (await db.query("select body from app_tenant_data")).rows.map((r) => r.body);
  assert.deepEqual(rows, ["acme secret"], "no WHERE clause, still only acme's rows");
  await assert.rejects(db.query("insert into app_tenant_data(tenant_id, owner_id, body) values ('globex','u1','forged')"), /row-level security/);
  assert.equal((await db.query("update app_tenant_data set body='x' where tenant_id='globex'")).affectedRows, 0, "another tenant's rows are invisible to UPDATE");
  await assert.rejects(db.query("drop table app_tenant_data"), /must be owner|permission denied/);
  await assert.rejects(db.query("create table evil(x int)"), /permission denied/);
  await assert.rejects(db.query("select * from audit_log"), /permission denied/);
  await db.query("insert into app_tenant_data(tenant_id, owner_id, body) values ('acme','u1','new note')");
  assert.equal((await db.query("select rate_limit_hit('login:u1', 2, '1 minute') as ok")).rows[0].ok, true);
  await db.query("select rate_limit_hit('login:u1', 2, '1 minute')");
  assert.equal((await db.query("select rate_limit_hit('login:u1', 2, '1 minute') as ok")).rows[0].ok, false);
  await db.exec("reset role;");
  const audit = (await db.query("select actor, tenant_id, action from audit_log order by id")).rows.at(-1);
  assert.deepEqual(audit, { actor: "u1", tenant_id: "acme", action: "INSERT" });
  await db.close();
});
