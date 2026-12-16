// Network probes: passive requests only (the same requests a browser or a crawler makes).
import dns from "node:dns/promises";
import tls from "node:tls";
import { spawnSync } from "node:child_process";
import { checkCookies, checkCors, checkHeaders, checkHtml, EXPOSED_PATHS } from "./headers.mjs";

const UA = "security-check/1.0 (+passive audit)";
const f = (id, severity, title, evidence, fix, ref) => ({ id, severity, title, evidence, fix, ref });
const lower = (headers) => Object.fromEntries([...headers.entries()].map(([k, v]) => [k.toLowerCase(), v]));

async function get(url, init = {}) {
  return fetch(url, { redirect: "manual", headers: { "user-agent": UA, ...(init.headers ?? {}) }, signal: AbortSignal.timeout(15_000), ...init });
}

export async function probeHttp(target) {
  const out = [];
  const url = new URL(target);
  // 1. Plain HTTP must redirect to HTTPS.
  if (url.protocol === "https:") {
    try {
      const r = await get(`http://${url.host}${url.pathname}`);
      const loc = r.headers.get("location") ?? "";
      if (!(r.status >= 300 && r.status < 400 && loc.startsWith("https://"))) out.push(f("http-no-redirect", "high", "Plain HTTP is served instead of redirecting to HTTPS", `http://${url.host} -> ${r.status} ${loc}`, "Redirect all HTTP to HTTPS (301) and send HSTS", "ASVS 5.0 V12.2.1"));
    } catch { /* port 80 closed is fine */ }
  }
  // 2. The page itself, following redirects, sent with a foreign Origin to test CORS.
  const evil = "https://evil.example";
  const r = await fetch(target, { redirect: "follow", headers: { "user-agent": UA, origin: evil }, signal: AbortSignal.timeout(20_000) });
  const h = lower(r.headers);
  const finalUrl = r.url || target;
  const isHttps = finalUrl.startsWith("https:");
  if (!isHttps) out.push(f("no-https", "critical", "Site is not served over HTTPS", finalUrl, "Serve the site over HTTPS only", "ASVS 5.0 V12.2.1"));
  out.push(...checkHeaders(h));
  out.push(...checkCookies(r.headers.getSetCookie?.() ?? [], isHttps));
  out.push(...checkCors(h, evil));
  const html = (h["content-type"] ?? "").includes("html") ? await r.text() : "";
  const htmlFindings = html ? checkHtml(html, finalUrl) : [];
  out.push(...htmlFindings);
  // 3. Error handling: a missing page must not leak a stack trace or versions.
  try {
    const nf = await get(new URL(`/__security_check_${Date.now()}`, finalUrl).href);
    const body = (await nf.text()).slice(0, 20_000);
    if (/(stack trace|Traceback \(most recent|at [\w$.]+ \(.+:\d+:\d+\)|Exception in|SQLSTATE|Warning: .* on line \d+)/i.test(body)) out.push(f("verbose-errors", "medium", "Error page leaks internal details", body.slice(0, 200), "Show a generic error page in production", "ASVS 5.0 V16.5.1, OWASP WSTG-ERRH-01"));
  } catch {}
  // 4. Files that must never be public.
  for (const e of EXPOSED_PATHS) {
    try {
      const res = await get(new URL(e.path, finalUrl).href);
      if (res.status !== 200) continue;
      const ct = res.headers.get("content-type") ?? "";
      if (e.binary) { if (!ct.includes("html")) out.push(f(`exposed${e.path}`, e.severity, `Public ${e.what}: ${e.path}`, `${res.status} ${ct}`, `Remove ${e.path} from the web root and block it`, "OWASP WSTG-CONF-04")); continue; }
      const body = (await res.text()).slice(0, 5000);
      if (e.confirm.test(body)) out.push(f(`exposed${e.path}`, e.severity, `Public ${e.what}: ${e.path}`, body.slice(0, 80).replace(/=.*/g, "=<redacted>"), `Remove ${e.path} from the web root, block dotfiles, and rotate any secret it held`, "OWASP WSTG-CONF-04"));
    } catch {}
  }
  // 5. security.txt (RFC 9116): how researchers report a problem.
  try {
    const st = await get(new URL("/.well-known/security.txt", finalUrl).href);
    const body = st.status === 200 ? await st.text() : "";
    if (!/^Contact:/mi.test(body)) out.push(f("security-txt", "info", "No /.well-known/security.txt", `status ${st.status}`, "Publish security.txt with Contact and Expires (RFC 9116)", "RFC 9116"));
  } catch {}
  return { findings: out, finalUrl, status: r.status, thirdPartyScripts: htmlFindings.thirdPartyScripts ?? [] };
}

export async function probeTls(host) {
  const out = [];
  const info = await new Promise((resolve) => {
    const s = tls.connect({ host, port: 443, servername: host, timeout: 10_000 }, () => {
      const c = s.getPeerCertificate(); resolve({ protocol: s.getProtocol(), validTo: c.valid_to, issuer: c.issuer?.O, authorized: s.authorized, err: s.authorizationError }); s.end();
    });
    s.on("error", (e) => resolve({ error: e.message }));
    s.on("timeout", () => { s.destroy(); resolve({ error: "timeout" }); });
  });
  if (info.error) return { findings: [f("tls-unreachable", "info", "TLS not tested", info.error, "Check that the site answers on port 443", "")], info };
  if (!info.authorized) out.push(f("tls-cert-invalid", "critical", "Certificate not trusted", String(info.err), "Use a valid certificate for this host", "ASVS 5.0 V12.1"));
  const days = Math.floor((new Date(info.validTo) - Date.now()) / 86_400_000);
  if (days < 14) out.push(f("tls-expiring", days < 0 ? "critical" : "high", `Certificate expires in ${days} days`, info.validTo, "Renew, and turn on automatic renewal", "ASVS 5.0 V12.1"));
  // Old protocols must be refused. Certificate checks stay on: an invalid certificate is already
  // reported above, and switching verification off would make this tool a bad example.
  for (const v of ["TLSv1", "TLSv1.1"]) {
    const accepted = await new Promise((resolve) => {
      const s = tls.connect({ host, port: 443, servername: host, minVersion: v, maxVersion: v, ciphers: "DEFAULT@SECLEVEL=0", timeout: 8000 }, () => { resolve(true); s.end(); });
      s.on("error", () => resolve(false)); s.on("timeout", () => { s.destroy(); resolve(false); });
    });
    if (accepted) out.push(f(`tls-old-${v}`, "high", `${v} still accepted`, `handshake succeeded with ${v}`, "Disable TLS 1.0 and 1.1; keep 1.2 and 1.3", "ASVS 5.0 V12.1.1, Mozilla Server Side TLS"));
  }
  return { findings: out, info: { ...info, daysLeft: days } };
}

export async function probeDns(domain, { sendsEmail = true } = {}) {
  const out = [];
  const txt = async (name) => (await dns.resolveTxt(name).catch(() => [])).map((r) => r.join(""));
  const mx = await dns.resolveMx(domain).catch(() => []);
  const spf = (await txt(domain)).filter((t) => t.startsWith("v=spf1"));
  const dmarc = (await txt(`_dmarc.${domain}`)).filter((t) => t.startsWith("v=DMARC1"));
  const caa = await dns.resolveCaa(domain).catch(() => []);
  if (!spf.length) out.push(f("spf-missing", sendsEmail || mx.length ? "high" : "medium", "No SPF record: anyone can send mail as this domain", `TXT ${domain}`, sendsEmail || mx.length ? "Publish v=spf1 include:<your provider> -all" : "Publish v=spf1 -all (the domain sends no mail)", "M3AAWG, RFC 7208"));
  else {
    if (spf.length > 1) out.push(f("spf-multiple", "high", "Several SPF records (SPF fails)", spf.join(" | "), "Merge into one record", "RFC 7208"));
    if (/[+?]all\b/.test(spf[0])) out.push(f("spf-permissive", "high", "SPF ends with +all or ?all", spf[0], "End with -all (or ~all while testing)", "RFC 7208"));
  }
  if (!dmarc.length) out.push(f("dmarc-missing", "high", "No DMARC record", `TXT _dmarc.${domain}`, "Publish v=DMARC1; p=none; rua=mailto:<reports>, then move to quarantine and reject", "RFC 7489, Google and Yahoo sender rules"));
  else if (/p=none/i.test(dmarc[0])) out.push(f("dmarc-none", "low", "DMARC in monitor mode only (p=none)", dmarc[0], "Move to p=quarantine, then p=reject, once reports are clean", "RFC 7489"));
  if (!caa.length) out.push(f("caa-missing", "low", "No CAA record", `CAA ${domain}`, "Publish CAA records for the certificate authorities you use", "RFC 8659"));
  return { findings: out, records: { mx: mx.map((m) => m.exchange), spf, dmarc, caa } };
}

// Subdomain takeover: a CNAME whose target no longer resolves.
export async function probeDangling(hosts = []) {
  const out = [];
  for (const host of hosts) {
    const cname = await dns.resolveCname(host).catch(() => []);
    if (!cname.length) continue;
    const alive = await dns.resolve(cname[0]).then(() => true).catch((e) => e.code !== "ENOTFOUND" && e.code !== "ENODATA");
    if (!alive) out.push(f(`dangling-${host}`, "critical", `Dangling CNAME ${host}: subdomain takeover possible`, `${host} -> ${cname[0]} (does not resolve)`, "Delete the DNS record, or re-create the resource it points to", "OWASP WSTG-CONF-10"));
  }
  return { findings: out };
}

// Repository scans: run the standard tools when installed; report them as not run otherwise.
export function scanRepo(dir) {
  const out = [], ran = [], notRun = [];
  const tool = (name, args, parse) => {
    const r = spawnSync(name, args, { cwd: dir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, shell: process.platform === "win32" });
    if (r.error || r.status === null || /not recognized|not found/i.test(r.stderr ?? "")) { notRun.push(`${name} (not installed)`); return; }
    ran.push(name);
    try { out.push(...parse(r.stdout, r.status)); } catch (e) { out.push(f(`${name}-parse`, "info", `${name} output not understood`, e.message, "Run it by hand", "")); }
  };
  tool("gitleaks", ["git", "--redact", "--report-format", "json", "--report-path", "-", "--no-banner", "--exit-code", "0"], (s) =>
    JSON.parse(s || "[]").map((l) => f(`secret-${l.RuleID}-${l.File}:${l.StartLine}`, "critical", `Secret in git history: ${l.RuleID}`, `${l.File}:${l.StartLine} commit ${String(l.Commit).slice(0, 8)}`, "Rotate the secret first, then purge it from history", "OWASP Secrets Management Cheat Sheet")));
  tool("semgrep", ["scan", "--config", "p/owasp-top-ten", "--config", "p/secrets", "--json", "--quiet", "--metrics", "off"], (s) =>
    JSON.parse(s).results.map((x) => f(`semgrep-${x.check_id}-${x.path}:${x.start.line}`, { ERROR: "high", WARNING: "medium" }[x.extra.severity] ?? "low", x.extra.message.split("\n")[0], `${x.path}:${x.start.line}`, "See the rule's fix guidance", x.check_id)));
  tool("osv-scanner", ["scan", "source", "-r", "--format", "json", "."], (s) =>
    (JSON.parse(s).results ?? []).flatMap((res) => res.packages.flatMap((p) => p.vulnerabilities.map((v) => f(`osv-${v.id}-${p.package.name}`, "high", `${p.package.name}@${p.package.version}: ${v.summary ?? v.id}`, v.id, "Upgrade to a fixed version", `https://osv.dev/${v.id}`)))));
  tool("zizmor", ["--format", "json", "."], (s) =>
    JSON.parse(s || "[]").map((x) => f(`zizmor-${x.ident}`, { High: "high", Medium: "medium" }[x.determinations?.severity] ?? "low", x.desc ?? x.ident, JSON.stringify(x.locations?.[0]?.symbolic?.key ?? ""), "See zizmor's audit docs", `zizmor ${x.ident}`)));
  return { findings: out, ran, notRun };
}
