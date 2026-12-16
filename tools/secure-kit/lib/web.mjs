// Small defences every site needs: security headers with a CSP nonce, origin check against CSRF,
// safe redirects, HTML escaping, and password hashing when no auth library is available.
import crypto from "node:crypto";
import { promisify } from "node:util";

export function newNonce() { return crypto.randomBytes(16).toString("base64"); }

// ASVS 5.0 V3.4. Pass the same nonce to every <script nonce="..."> the page renders.
export function securityHeaders({ nonce, connectSrc = [], imgSrc = [], frameSrc = [], scriptSrc = [], reportUri } = {}) {
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic' ${scriptSrc.join(" ")}`.trim(),
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data: blob: ${imgSrc.join(" ")}`.trim(),
    "font-src 'self'",
    `connect-src 'self' ${connectSrc.join(" ")}`.trim(),
    `frame-src ${frameSrc.length ? frameSrc.join(" ") : "'none'"}`,
    "frame-ancestors 'none'", "base-uri 'self'", "form-action 'self'", "object-src 'none'", "upgrade-insecure-requests",
    ...(reportUri ? [`report-uri ${reportUri}`] : []),
  ].join("; ");
  return {
    "Content-Security-Policy": csp,
    "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
    "Cross-Origin-Opener-Policy": "same-origin",
  };
}

// CSRF defence for state-changing requests (OWASP CSRF Cheat Sheet): require a same-site Origin,
// or Referer when Origin is absent; pair with SameSite=Lax cookies.
export function isSameOriginRequest(headers, allowedOrigins) {
  const origin = headers.origin ?? (headers.referer ? new URL(headers.referer).origin : null);
  if (!origin || origin === "null") return false;
  return allowedOrigins.includes(origin);
}

// Open redirect defence: only relative paths on this site, or exact allowed hosts.
export function safeRedirect(target, { allowedHosts = [], fallback = "/" } = {}) {
  if (typeof target !== "string" || !target) return fallback;
  if (target.startsWith("/") && !target.startsWith("//") && !target.startsWith("/\\")) return target;
  try { const u = new URL(target); return u.protocol === "https:" && allowedHosts.includes(u.hostname) ? u.href : fallback; } catch { return fallback; }
}

const MAP = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => MAP[c]); }

// Prefer the auth library (Better Auth hashes for you). If you must hash yourself: scrypt with
// OWASP's minimum parameters (N=2^17, r=8, p=1), random salt, constant-time comparison.
const scrypt = promisify(crypto.scrypt);
const P = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
export async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw.normalize("NFKC"), salt, 32, P);
  return `scrypt$${P.N}$${P.r}$${P.p}$${salt.toString("base64")}$${key.toString("base64")}`;
}
export async function verifyPassword(pw, stored) {
  const [alg, N, r, p, salt, key] = stored.split("$");
  if (alg !== "scrypt") return false;
  const expected = Buffer.from(key, "base64");
  const got = await scrypt(pw.normalize("NFKC"), Buffer.from(salt, "base64"), expected.length, { N: +N, r: +r, p: +p, maxmem: P.maxmem });
  return crypto.timingSafeEqual(got, expected);
}
