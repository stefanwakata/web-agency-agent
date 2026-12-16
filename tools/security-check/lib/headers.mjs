// Pure checks on HTTP responses: no network here, so every rule is unit-tested.
// Each finding: { id, severity: critical|high|medium|low|info, title, evidence, fix, ref }

const f = (id, severity, title, evidence, fix, ref) => ({ id, severity, title, evidence, fix, ref });

export function parseCsp(value = "") {
  const out = {};
  for (const part of value.split(";")) {
    const [name, ...vals] = part.trim().split(/\s+/);
    if (name) out[name.toLowerCase()] = vals;
  }
  return out;
}

export function checkHeaders(h) {
  // h: object with lower-case header names
  const out = [];
  const hsts = h["strict-transport-security"];
  if (!hsts) out.push(f("hsts-missing", "high", "No HSTS header", "Strict-Transport-Security absent",
    "Send Strict-Transport-Security: max-age=63072000; includeSubDomains", "ASVS 5.0 V3.4.1, OWASP HSTS Cheat Sheet"));
  else {
    const age = Number(/max-age=(\d+)/i.exec(hsts)?.[1] ?? 0);
    if (age < 31536000) out.push(f("hsts-short", "medium", "HSTS max-age under one year", hsts, "Set max-age to at least 31536000", "ASVS 5.0 V3.4.1"));
    if (!/includesubdomains/i.test(hsts)) out.push(f("hsts-subdomains", "low", "HSTS does not cover subdomains", hsts, "Add includeSubDomains once every subdomain is HTTPS", "OWASP HSTS Cheat Sheet"));
  }

  const cspRaw = h["content-security-policy"];
  if (!cspRaw) out.push(f("csp-missing", "high", "No Content-Security-Policy", h["content-security-policy-report-only"] ? "Only a Report-Only policy is set" : "header absent",
    "Add a CSP with default-src 'self', nonce-based script-src, object-src 'none', base-uri 'self', frame-ancestors 'none'", "ASVS 5.0 V3.4.3, OWASP CSP Cheat Sheet"));
  else {
    const csp = parseCsp(cspRaw);
    const script = csp["script-src"] ?? csp["default-src"] ?? [];
    const nonceOrHash = script.some((v) => /^'(nonce-|sha256-|sha384-|sha512-)/.test(v)) || script.includes("'strict-dynamic'");
    if (script.includes("'unsafe-inline'") && !nonceOrHash) out.push(f("csp-unsafe-inline", "high", "CSP allows inline scripts", `script-src ${script.join(" ")}`,
      "Remove 'unsafe-inline' from script-src; use per-request nonces or hashes", "OWASP CSP Cheat Sheet"));
    if (script.includes("'unsafe-eval'")) out.push(f("csp-unsafe-eval", "medium", "CSP allows eval()", `script-src ${script.join(" ")}`, "Remove 'unsafe-eval'; replace the library that needs it", "OWASP CSP Cheat Sheet"));
    if (script.some((v) => v === "*" || v === "https:" || v === "http:" || v === "data:")) out.push(f("csp-wildcard", "high", "CSP script-src allows any host or data:", `script-src ${script.join(" ")}`, "List exact script origins", "OWASP CSP Cheat Sheet"));
    if (!csp["object-src"] && !(csp["default-src"] ?? []).includes("'none'")) out.push(f("csp-object", "low", "CSP does not set object-src 'none'", cspRaw, "Add object-src 'none'", "OWASP CSP Cheat Sheet"));
    if (!csp["base-uri"]) out.push(f("csp-base-uri", "low", "CSP does not restrict base-uri", cspRaw, "Add base-uri 'self'", "OWASP CSP Cheat Sheet"));
  }

  const frameOk = /frame-ancestors/i.test(cspRaw ?? "") || /^(deny|sameorigin)$/i.test(h["x-frame-options"] ?? "");
  if (!frameOk) out.push(f("clickjacking", "medium", "Page can be framed by any site (clickjacking)", "no frame-ancestors and no X-Frame-Options",
    "Add frame-ancestors 'none' to the CSP (and X-Frame-Options: DENY)", "ASVS 5.0 V3.4.6, PortSwigger Clickjacking"));
  if ((h["x-content-type-options"] ?? "").toLowerCase() !== "nosniff") out.push(f("nosniff", "medium", "MIME sniffing not disabled", h["x-content-type-options"] ?? "absent", "Send X-Content-Type-Options: nosniff", "ASVS 5.0 V3.4.4"));
  const rp = (h["referrer-policy"] ?? "").toLowerCase();
  if (!rp || rp === "unsafe-url" || rp === "no-referrer-when-downgrade") out.push(f("referrer", "low", "Referrer-Policy missing or leaky", rp || "absent", "Send Referrer-Policy: strict-origin-when-cross-origin", "ASVS 5.0 V3.4.5"));
  if (!h["permissions-policy"]) out.push(f("permissions-policy", "low", "No Permissions-Policy", "absent", "Send Permissions-Policy: camera=(), microphone=(), geolocation=()", "MDN Permissions-Policy"));
  for (const k of ["server", "x-powered-by", "x-aspnet-version", "x-generator"]) {
    if (h[k] && /\d/.test(h[k])) out.push(f(`banner-${k}`, "low", `Version disclosed in ${k}`, `${k}: ${h[k]}`, `Remove or genericise the ${k} header`, "OWASP WSTG-INFO-02"));
  }
  return out;
}

export function checkCookies(setCookies = [], isHttps = true) {
  const out = [];
  for (const raw of setCookies) {
    const [pair, ...attrs] = raw.split(";").map((s) => s.trim());
    const name = pair.split("=")[0];
    const a = attrs.map((x) => x.toLowerCase());
    const has = (k) => a.some((x) => x === k || x.startsWith(k + "="));
    const looksSensitive = /sess|auth|token|sid|jwt|login|remember/i.test(name);
    const sev = looksSensitive ? "high" : "low";
    if (isHttps && !has("secure")) out.push(f(`cookie-secure-${name}`, sev, `Cookie ${name} lacks Secure`, raw, "Add Secure", "ASVS 5.0 V3.3.1"));
    if (looksSensitive && !has("httponly")) out.push(f(`cookie-httponly-${name}`, "high", `Session-like cookie ${name} readable by JavaScript`, raw, "Add HttpOnly", "ASVS 5.0 V3.3.4"));
    if (!has("samesite")) out.push(f(`cookie-samesite-${name}`, looksSensitive ? "medium" : "low", `Cookie ${name} has no SameSite`, raw, "Add SameSite=Lax (or Strict)", "ASVS 5.0 V3.3.2, OWASP CSRF Cheat Sheet"));
    else if (a.includes("samesite=none") && !has("secure")) out.push(f(`cookie-samesite-none-${name}`, "medium", `Cookie ${name} is SameSite=None without Secure`, raw, "SameSite=None requires Secure", "MDN Set-Cookie"));
  }
  return out;
}

export function checkCors(h, sentOrigin) {
  const acao = h["access-control-allow-origin"];
  const creds = (h["access-control-allow-credentials"] ?? "").toLowerCase() === "true";
  if (!acao) return [];
  if (acao === sentOrigin && creds) return [f("cors-reflect-creds", "critical", "CORS reflects any origin with credentials", `Origin ${sentOrigin} -> ACAO ${acao}, credentials true`,
    "Allow-list exact origins; never reflect the request Origin when credentials are allowed", "PortSwigger CORS, ASVS 5.0 V3.4.2")];
  if (acao === sentOrigin) return [f("cors-reflect", "medium", "CORS reflects any origin", `Origin ${sentOrigin} -> ACAO ${acao}`, "Allow-list exact origins", "PortSwigger CORS")];
  if (acao === "null") return [f("cors-null", "high", "CORS allows the null origin", "ACAO null", "Never allow the null origin", "PortSwigger CORS")];
  return [];
}

// HTML-level checks: mixed content and third-party scripts without integrity.
export function checkHtml(html, pageUrl) {
  const out = [];
  const origin = new URL(pageUrl).origin;
  if (pageUrl.startsWith("https:")) {
    const mixed = [...html.matchAll(/<(script|img|iframe|link|video|audio|source)\b[^>]*\b(?:src|href)=["'](http:\/\/[^"']+)/gi)].map((m) => m[2]);
    if (mixed.length) out.push(f("mixed-content", "medium", "Resources loaded over plain HTTP on an HTTPS page", mixed.slice(0, 5).join(", "), "Load every resource over HTTPS", "MDN Mixed content"));
  }
  const third = [];
  for (const m of html.matchAll(/<script\b([^>]*)>/gi)) {
    const src = /\bsrc=["']([^"']+)["']/i.exec(m[1])?.[1];
    if (!src) continue;
    let u; try { u = new URL(src, pageUrl); } catch { continue; }
    if (u.origin !== origin) third.push({ src: u.href, integrity: /\bintegrity=/i.test(m[1]) });
  }
  const noSri = third.filter((t) => !t.integrity);
  if (noSri.length) out.push(f("third-party-no-sri", "medium", `${noSri.length} third-party script(s) without Subresource Integrity`, noSri.slice(0, 5).map((t) => t.src).join(", "),
    "Self-host, add integrity= with a pinned version, or restrict with CSP; each third-party script can read the whole page", "ASVS 5.0 V3.6.1, OWASP Third Party JavaScript Management"));
  out.thirdPartyScripts = third.map((t) => t.src);
  return out;
}

// Files that must never be publicly readable. "confirm" filters out soft-404 pages.
export const EXPOSED_PATHS = [
  { path: "/.env", confirm: /^[A-Z0-9_]+\s*=/m, severity: "critical", what: "environment file with secrets" },
  { path: "/.git/config", confirm: /\[core\]/, severity: "critical", what: "git repository (full source and history)" },
  { path: "/.git/HEAD", confirm: /^ref: refs\//, severity: "critical", what: "git repository" },
  { path: "/.env.local", confirm: /^[A-Z0-9_]+\s*=/m, severity: "critical", what: "environment file" },
  { path: "/wp-config.php.bak", confirm: /DB_PASSWORD/, severity: "critical", what: "WordPress config backup" },
  { path: "/.DS_Store", confirm: /Bud1/, severity: "low", what: "macOS folder index (file names)" },
  { path: "/phpinfo.php", confirm: /phpinfo\(\)|PHP Version/i, severity: "high", what: "PHP configuration dump" },
  { path: "/server-status", confirm: /Apache Server Status/i, severity: "medium", what: "Apache status page" },
  { path: "/backup.zip", confirm: null, binary: true, severity: "high", what: "site backup archive" },
  { path: "/db.sql", confirm: /CREATE TABLE|INSERT INTO/i, severity: "critical", what: "database dump" },
];

export function summarize(findings) {
  const order = ["critical", "high", "medium", "low", "info"];
  const counts = Object.fromEntries(order.map((s) => [s, findings.filter((x) => x.severity === s).length]));
  const verdict = counts.critical || counts.high ? "BLOCKED" : counts.medium ? "FIX BEFORE DELIVERY" : "PASS";
  return { counts, verdict, findings: [...findings].sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity)) };
}
