// Server-side fetch of a user-supplied URL without SSRF (OWASP Top 10:2025 A01, ASVS 5.0 V1.3.6).
// Blocks private, loopback, link-local (cloud metadata), CGNAT and multicast addresses,
// re-checks every redirect, and pins the connection to the address it checked (no DNS rebinding).
import dns from "node:dns/promises";
import net from "node:net";
import http from "node:http";
import https from "node:https";

const V4_BLOCKED = [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]];
const v4int = (ip) => ip.split(".").reduce((a, b) => (a << 8) + Number(b), 0) >>> 0;

export function isBlockedIp(ip) {
  if (net.isIPv4(ip)) return V4_BLOCKED.some(([base, bits]) => (v4int(ip) >>> (32 - bits)) === (v4int(base) >>> (32 - bits)));
  if (net.isIPv6(ip)) {
    const x = ip.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(x);
    if (mapped) return isBlockedIp(mapped[1]);
    return x === "::" || x === "::1" || /^f[cd]/.test(x) || /^fe[89ab]/.test(x) || /^ff/.test(x) || x.startsWith("64:ff9b:") || x.startsWith("2001:db8");
  }
  return true; // not an IP: refuse
}

export async function resolvePublic(url) {
  const u = new URL(url);
  if (!["http:", "https:"].includes(u.protocol)) throw new Error(`blocked protocol ${u.protocol}`);
  if (u.username || u.password) throw new Error("credentials in URL are not allowed");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const addrs = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : await dns.lookup(host, { all: true, verbatim: true });
  if (!addrs.length) throw new Error("host does not resolve");
  for (const a of addrs) if (isBlockedIp(a.address)) throw new Error(`blocked address ${a.address} for ${host}`);
  return { url: u, address: addrs[0].address, family: addrs[0].family };
}

export async function safeFetch(url, { maxRedirects = 3, timeoutMs = 8000, maxBytes = 5_000_000, allowedHosts = null } = {}) {
  let current = url;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const { url: u, address, family } = await resolvePublic(current);
    if (allowedHosts && !allowedHosts.includes(u.hostname)) throw new Error(`host ${u.hostname} not in allow-list`);
    const res = await new Promise((resolve, reject) => {
      const lib = u.protocol === "https:" ? https : http;
      const req = lib.request(u, { method: "GET", timeout: timeoutMs, lookup: (_h, _o, cb) => cb(null, address, family) }, resolve);
      req.on("timeout", () => req.destroy(new Error("timeout")));
      req.on("error", reject);
      req.end();
    });
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) { res.resume(); current = new URL(res.headers.location, u).href; continue; }
    const chunks = []; let size = 0;
    for await (const c of res) { size += c.length; if (size > maxBytes) { res.destroy(); throw new Error("response too large"); } chunks.push(c); }
    return { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), url: u.href };
  }
  throw new Error("too many redirects");
}
