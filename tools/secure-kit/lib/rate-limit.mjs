// Sliding-window rate limiter for forms, sign-in and APIs (ASVS 5.0 V2.4, V6.3.1).
// In memory: fine for one server instance. For several instances use sql/hardening.sql's rate_limit_hit().
export function createLimiter({ limit, windowMs, now = () => Date.now() }) {
  const hits = new Map();
  return {
    check(key) {
      const t = now();
      const list = (hits.get(key) ?? []).filter((x) => x > t - windowMs);
      const allowed = list.length < limit;
      if (allowed) list.push(t);
      hits.set(key, list);
      const retryAfterMs = allowed ? 0 : list[0] + windowMs - t;
      return { allowed, remaining: Math.max(0, limit - list.length), retryAfterMs };
    },
    reset(key) { hits.delete(key); },
  };
}
