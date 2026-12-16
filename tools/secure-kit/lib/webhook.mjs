// Verify signed webhooks (OWASP Top 10:2025 A08). Format: "t=<unix seconds>,v1=<hex hmac>" over "<t>.<raw body>",
// the scheme Stripe uses. Always verify the RAW body, before JSON.parse.
import crypto from "node:crypto";

export function signWebhook(secret, rawBody, t = Math.floor(Date.now() / 1000)) {
  const sig = crypto.createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
  return `t=${t},v1=${sig}`;
}

export function verifyWebhook(secret, rawBody, header, { toleranceSec = 300, now = Date.now() } = {}) {
  if (!header) return { ok: false, reason: "missing signature" };
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=").map((s) => s.trim())));
  const t = Number(parts.t);
  if (!Number.isInteger(t) || !parts.v1) return { ok: false, reason: "malformed signature" };
  if (Math.abs(now / 1000 - t) > toleranceSec) return { ok: false, reason: "timestamp outside tolerance (replay?)" };
  const expected = Buffer.from(crypto.createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex"), "hex");
  const given = Buffer.from(parts.v1, "hex");
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return { ok: false, reason: "bad signature" };
  return { ok: true };
}
