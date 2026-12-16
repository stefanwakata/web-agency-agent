// End to end against two local servers: one with classic mistakes, one hardened.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { audit } from "../check.mjs";
import { checkCookies, checkCors, checkHeaders, checkHtml, parseCsp, summarize } from "../lib/headers.mjs";

const ids = (fs) => fs.map((x) => x.id);

function serve(handler) {
  const s = http.createServer(handler);
  return new Promise((r) => s.listen(0, "127.0.0.1", () => r(s)));
}

const vulnerable = await serve((req, res) => {
  if (req.url === "/.env") { res.writeHead(200, { "content-type": "text/plain" }); return res.end("DATABASE_URL=postgres://u:p@h/db\nSTRIPE_KEY=sk_live_x\n"); }
  if (req.url === "/.git/config") { res.writeHead(200, { "content-type": "text/plain" }); return res.end("[core]\n\trepositoryformatversion = 0\n"); }
  if (req.url.startsWith("/__security_check_")) { res.writeHead(500, { "content-type": "text/html" }); return res.end("Error: boom\n    at handler (/app/server.js:12:9)"); }
  res.writeHead(200, {
    "content-type": "text/html", "server": "Apache/2.4.41 (Ubuntu)", "x-powered-by": "PHP/7.4.3",
    "access-control-allow-origin": req.headers.origin ?? "*", "access-control-allow-credentials": "true",
    "set-cookie": ["sessionid=abc123; Path=/"],
  });
  res.end('<html><script src="https://cdn.example.com/lib.js"></script><img src="http://img.example.com/a.png"></html>');
});

const hardened = await serve((req, res) => {
  if (req.url !== "/") { res.writeHead(404, { "content-type": "text/html" }); return res.end("Not found"); }
  res.writeHead(200, {
    "content-type": "text/html",
    "strict-transport-security": "max-age=63072000; includeSubDomains; preload",
    "content-security-policy": "default-src 'self'; script-src 'self' 'nonce-r4nd0m'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
    "x-content-type-options": "nosniff", "referrer-policy": "strict-origin-when-cross-origin",
    "permissions-policy": "camera=(), microphone=()",
    "set-cookie": ["__Host-session=abc; Path=/; Secure; HttpOnly; SameSite=Lax"],
  });
  res.end('<html><script nonce="r4nd0m" src="/app.js"></script></html>');
});
after(() => { vulnerable.close(); hardened.close(); });
const url = (s) => `http://127.0.0.1:${s.address().port}/`;

test("vulnerable site: every classic mistake is caught, verdict BLOCKED", async () => {
  const r = await audit({ url: url(vulnerable), skipDns: true, skipTls: true, subdomains: [] });
  const found = ids(r.findings);
  for (const id of ["hsts-missing", "csp-missing", "clickjacking", "nosniff", "cors-reflect-creds", "exposed/.env", "exposed/.git/config",
                    "verbose-errors", "banner-server", "banner-x-powered-by", "cookie-httponly-sessionid", "cookie-samesite-sessionid", "third-party-no-sri"])
    assert.ok(found.includes(id), `missing ${id}; got ${found.join(", ")}`);
  assert.equal(r.verdict, "BLOCKED");
  const env = r.findings.find((x) => x.id === "exposed/.env");
  assert.ok(!env.evidence.includes("sk_live"), "secrets are redacted in evidence");
});

test("hardened site: no header, cookie, CORS or exposure findings", async () => {
  const r = await audit({ url: url(hardened), skipDns: true, skipTls: true, subdomains: [] });
  const found = ids(r.findings).filter((id) => id !== "no-https" && id !== "security-txt"); // local test server is plain HTTP
  assert.deepEqual(found, []);
});

test("CSP: inline scripts are flagged unless nonces or hashes are used", () => {
  const bad = checkHeaders({ "content-security-policy": "script-src 'self' 'unsafe-inline'" });
  assert.ok(ids(bad).includes("csp-unsafe-inline"));
  const ok = checkHeaders({ "content-security-policy": "script-src 'self' 'nonce-abc' 'unsafe-inline'" });
  assert.ok(!ids(ok).includes("csp-unsafe-inline"), "unsafe-inline is ignored by browsers when a nonce is present");
  assert.deepEqual(parseCsp("default-src 'self'; img-src *")["img-src"], ["*"]);
});

test("cookies: only session-like cookies are high severity", () => {
  const r = checkCookies(["theme=dark; Path=/", "auth_token=x; Path=/"], true);
  assert.equal(r.find((x) => x.id === "cookie-secure-auth_token").severity, "high");
  assert.equal(r.find((x) => x.id === "cookie-secure-theme").severity, "low");
});

test("CORS: wildcard without credentials is not a finding; null origin is", () => {
  assert.deepEqual(checkCors({ "access-control-allow-origin": "*" }, "https://evil.example"), []);
  assert.equal(checkCors({ "access-control-allow-origin": "null" }, "https://evil.example")[0].id, "cors-null");
});

test("HTML: same-origin scripts are not third-party; SRI clears the finding", () => {
  const page = "https://site.test/";
  assert.deepEqual(ids(checkHtml('<script src="/a.js"></script>', page)), []);
  assert.deepEqual(ids(checkHtml('<script src="https://cdn.x/a.js" integrity="sha384-x" crossorigin></script>', page)), []);
  assert.ok(ids(checkHtml('<img src="http://x/a.png">', page)).includes("mixed-content"));
});

test("summary: verdict follows the worst severity", () => {
  assert.equal(summarize([{ severity: "medium" }]).verdict, "FIX BEFORE DELIVERY");
  assert.equal(summarize([{ severity: "low" }]).verdict, "PASS");
  assert.equal(summarize([{ severity: "high" }, { severity: "low" }]).verdict, "BLOCKED");
});

test("an unreachable site is INCOMPLETE, never PASS", async () => {
  const r = await audit({ url: "http://127.0.0.1:9/", skipDns: true, skipTls: true, subdomains: [] });
  assert.equal(r.verdict, "INCOMPLETE");
  assert.ok(r.notRun.some((x) => x.startsWith("http")));
});
