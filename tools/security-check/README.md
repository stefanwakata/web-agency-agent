# security-check

A passive security audit of a website in one command: the requests a browser or a search engine makes, no attack payloads, so it is safe to run on a prospect's site.

```bash
node check.mjs https://example.com
node check.mjs https://example.com --repo ../client-site --subdomains shop.example.com
```

| Area | Checks |
|---|---|
| Transport | HTTPS enforced, HTTP redirects to HTTPS, HSTS age and subdomains, certificate validity and expiry, TLS 1.0 and 1.1 refused |
| Headers | CSP present and strict (no `unsafe-inline` without nonces, no wildcard scripts, `object-src`, `base-uri`), clickjacking, MIME sniffing, Referrer-Policy, Permissions-Policy, version banners |
| Cookies | `Secure`, `HttpOnly`, `SameSite` on session-like cookies |
| CORS | Origin reflection with credentials, `null` origin |
| Page | Mixed content, third-party scripts without Subresource Integrity (each one can read the whole page) |
| Exposure | `/.env`, `/.git/`, database dumps, config backups, `phpinfo`, server status, verbose error pages, `security.txt` |
| DNS and email | SPF, DMARC (and its policy), CAA, dangling CNAMEs (subdomain takeover) |
| Repository (`--repo`) | gitleaks (full history), Semgrep, osv-scanner, zizmor, when installed; reported as not run otherwise |

Every finding has a severity, evidence (secrets redacted), the fix, and the OWASP ASVS 5.0 or RFC reference. The verdict is BLOCKED (critical or high), FIX BEFORE DELIVERY (medium), PASS, or INCOMPLETE when the site could not be reached: a check that did not run never counts as passed. The exit code is 1 for BLOCKED and INCOMPLETE, so it can gate a deployment.

What a passive check cannot see: access control between users, injection, authentication logic, business rules, uploads. Those are tested by hand, with the owner's permission, following the OWASP Web Security Testing Guide.

```bash
npm test   # a deliberately vulnerable server and a hardened one; every rule is exercised
```
