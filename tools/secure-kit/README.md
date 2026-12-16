# secure-kit

Security building blocks for client sites, each with a test that attacks it. No runtime dependencies.

| Module | Stops | Standard |
|---|---|---|
| `lib/safe-fetch.mjs` | SSRF: a user-supplied URL reaching `localhost`, private networks or cloud metadata (`169.254.169.254`), including through redirects and DNS rebinding | OWASP Top 10:2025 A01, ASVS 5.0 V1.3.6 |
| `lib/webhook.mjs` | Forged and replayed webhooks (HMAC-SHA256 over timestamp and raw body, constant-time compare, 5-minute window) | A08 |
| `lib/rate-limit.mjs` | Brute force, credential stuffing, form spam (sliding window) | ASVS 5.0 V6.3.1 |
| `lib/upload.mjs` | Malicious uploads: type judged by magic bytes, SVG, HTML and PHP refused, size cap, client file names never reused | ASVS 5.0 V5 |
| `lib/web.mjs` | Missing headers (CSP with per-request nonce, HSTS, frame and MIME protection), CSRF (origin check), open redirects, XSS through text, weak password storage (salted scrypt at OWASP parameters) | ASVS 5.0 V3, V6.2 |
| `sql/hardening.sql` | IDOR and cross-tenant leaks (Postgres row-level security, forced), schema changes by the app (least-privilege role), runaway queries (timeouts), silent tampering (append-only audit log), distributed rate limiting | ASVS 5.0 V8, V14, V16 |
| `semgrep/agency-rules.yml` | Ten code patterns we refuse to ship: raw HTML from variables, SQL string building, shell with input, server fetch of request URLs, open redirects, unverified JWTs, secrets in `NEXT_PUBLIC_` variables, `Math.random()` tokens, cookies without flags, CORS that echoes the origin | A01, A02, A04, A05, A07 |
| `examples/next-middleware.ts` | Wires the header baseline into a Next.js app | |

## Proof

```bash
npm install && npm test
semgrep --test --config semgrep/agency-rules.yml semgrep/agency-rules.jsx
```

The database test runs `sql/hardening.sql` in a real Postgres engine (PGlite) and checks that, connected as the app, a query with no `WHERE` clause sees only its own tenant, a forged row for another tenant is rejected, `DROP TABLE` and `CREATE TABLE` are refused, the audit log is unreadable yet records the change, and the 3rd sign-in in a window is refused. The Semgrep rules are tested on a file of vulnerable code (every line must be caught) and the same features written safely (nothing may be reported).

Prefer a maintained library where one exists: the auth library for passwords and sessions, DOMPurify for rich text, the payment provider's hosted fields for cards. These modules cover what those libraries do not.
