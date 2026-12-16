#!/usr/bin/env node
// security-check: a passive security audit of a website (and optionally its repository).
//   node check.mjs https://example.com
//   node check.mjs https://example.com --repo ../my-site --subdomains www.example.com,shop.example.com
//   node check.mjs https://example.com --no-email     (domain never sends mail)
// Output: security/<host>/report.json and report.md. Exit code 1 when the verdict is BLOCKED or INCOMPLETE.
// Passive only: the requests a browser or a search engine would make. No attack payloads.

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { summarize } from "./lib/headers.mjs";
import { probeDangling, probeDns, probeHttp, probeTls, scanRepo } from "./lib/probes.mjs";

function args(argv) {
  const a = { url: null, repo: null, subdomains: [], sendsEmail: true, out: "security", skipDns: false, skipTls: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--repo") a.repo = argv[++i];
    else if (k === "--subdomains") a.subdomains = argv[++i].split(",").filter(Boolean);
    else if (k === "--no-email") a.sendsEmail = false;
    else if (k === "--out") a.out = argv[++i];
    else if (k === "--skip-dns") a.skipDns = true;
    else if (k === "--skip-tls") a.skipTls = true;
    else if (!k.startsWith("--")) a.url = k;
    else throw new Error(`unknown option ${k}`);
  }
  if (!a.url) throw new Error("usage: node check.mjs <https://site> [--repo dir] [--subdomains a,b] [--no-email]");
  return a;
}

export async function audit(opts) {
  const url = new URL(opts.url);
  const domain = url.hostname.replace(/^www\./, "");
  const sections = {}, notRun = [];
  const run = async (name, fn) => { try { sections[name] = await fn(); } catch (e) { notRun.push(`${name}: ${e.message}${e.cause ? ` (${e.cause.code ?? e.cause.message})` : ""}`); } };
  await run("http", () => probeHttp(url.href));
  if (url.protocol === "https:" && !opts.skipTls) await run("tls", () => probeTls(url.hostname));
  if (!opts.skipDns) {
    await run("dns", () => probeDns(domain, { sendsEmail: opts.sendsEmail }));
    await run("dangling", () => probeDangling([domain, `www.${domain}`, ...opts.subdomains]));
  }
  if (opts.repo) { await run("repo", () => scanRepo(path.resolve(opts.repo))); notRun.push(...(sections.repo?.notRun ?? [])); }
  const all = Object.values(sections).flatMap((s) => s.findings ?? []);
  const summary = summarize(all);
  // A page that could not be fetched was not checked: never report that as a pass.
  if (!sections.http && summary.verdict !== "BLOCKED") summary.verdict = "INCOMPLETE";
  return { target: url.href, auditedAt: new Date().toISOString(), ...summary, notRun,
           ran: Object.keys(sections).concat(sections.repo?.ran ?? []), thirdPartyScripts: sections.http?.thirdPartyScripts ?? [],
           tls: sections.tls?.info, dns: sections.dns?.records };
}

export function toMarkdown(r) {
  const row = (x) => `| ${x.severity} | ${x.title} | ${String(x.evidence).replace(/\|/g, "/").slice(0, 160)} | ${x.fix} | ${x.ref} |`;
  return [`# Security check: ${r.target}`, "", `${r.auditedAt}. Passive checks only.`, "",
    `**Verdict: ${r.verdict}**  critical ${r.counts.critical}, high ${r.counts.high}, medium ${r.counts.medium}, low ${r.counts.low}, info ${r.counts.info}`, "",
    `Checks run: ${r.ran.join(", ")}`, `Checks not run: ${r.notRun.length ? r.notRun.join("; ") : "none"}`, "",
    "| Severity | Finding | Evidence | Fix | Reference |", "|---|---|---|---|---|", ...r.findings.map(row), "",
    r.thirdPartyScripts.length ? `Third-party scripts (each can read the whole page): ${r.thirdPartyScripts.join(", ")}` : "No third-party scripts on the page.", "",
    "Not covered by a passive check: access control between users, injection, authentication and session logic, business rules, file uploads. Those need the manual tests in the security playbook, with permission."].join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = args(process.argv.slice(2));
  const r = await audit(a);
  const dir = path.resolve(a.out, new URL(a.url).hostname);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "report.json"), JSON.stringify(r, null, 2));
  writeFileSync(path.join(dir, "report.md"), toMarkdown(r));
  console.log(`${r.verdict}  critical ${r.counts.critical}  high ${r.counts.high}  medium ${r.counts.medium}  low ${r.counts.low}`);
  for (const x of r.findings.filter((x) => ["critical", "high"].includes(x.severity))) console.log(`  ${x.severity.padEnd(8)} ${x.title}`);
  console.log(`Report: ${path.join(dir, "report.md")}`);
  process.exit(r.verdict === "BLOCKED" || r.verdict === "INCOMPLETE" ? 1 : 0);
}
