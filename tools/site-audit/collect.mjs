#!/usr/bin/env node
// Collect everything measurable about a website, without any AI:
//   Lighthouse (mobile and desktop), axe-core WCAG 2.2 AA, motion-recorder,
//   and the screenshots the design judge looks at (desktop, mobile, and a sheet of motion frames).
//
//   node collect.mjs https://example.com
//   node collect.mjs https://example.com --id client-before --out audits
//   node collect.mjs https://example.com --headless (no window; default on Linux/CI, where there is no GPU)
//   On Windows and macOS the default is a visible browser using the real GPU (--gpu): headless
//   Chromium draws WebGL and heavy effects on the CPU, which inflates blocking time and long tasks.
//   node collect.mjs https://example.com --pages    (also scan up to 25 pages with Unlighthouse; --max-pages N)
//   node collect.mjs --sites sites.csv --only screenshots      (batch, judge benchmark)
//
// Real-user data (Chrome UX Report) is added when CRUX_API_KEY is set, in the environment or in .env.
// Output: audits/<id>/audit.json, desktop.jpg, mobile.jpg, frames.jpg, motion/, pages/

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import AxeBuilder from "@axe-core/playwright";
import lighthouse from "lighthouse";
import desktopConfig from "lighthouse/core/config/desktop-config.js";
import { chromium } from "playwright";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const STEPS = ["field", "lighthouse", "axe", "motion", "screenshots", "pages"];
const DEFAULT_STEPS = STEPS.filter((s) => s !== "pages");
try { process.loadEnvFile(path.join(HERE, ".env")); } catch {} // optional: CRUX_API_KEY
const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

// ---------- args ----------
function parseArgs(argv) {
  const a = { out: "audits", only: DEFAULT_STEPS, url: null, id: null, sites: null, gpu: process.platform !== "linux", maxPages: 25 };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--out") a.out = argv[++i];
    else if (k === "--id") a.id = argv[++i];
    else if (k === "--sites") a.sites = argv[++i];
    else if (k === "--only") a.only = argv[++i].split(",");
    else if (k === "--gpu") a.gpu = true;
    else if (k === "--headless") a.gpu = false;
    else if (k === "--pages") a.only = [...a.only, "pages"];
    else if (k === "--max-pages") a.maxPages = Number(argv[++i]);
    else if (!k.startsWith("--")) a.url = k;
    else throw new Error(`unknown option ${k}`);
  }
  if (!a.url && !a.sites) throw new Error("usage: node collect.mjs <url> [--id name] [--out dir] [--pages] [--only field,lighthouse,axe,motion,screenshots,pages]");
  for (const s of a.only) if (!STEPS.includes(s)) throw new Error(`unknown step ${s}`);
  return a;
}

export function slug(url) {
  const u = new URL(url);
  return (u.hostname.replace(/^www\./, "") + u.pathname).replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase();
}

function readSites(file) {
  const [head, ...rows] = readFileSync(file, "utf8").trim().split(/\r?\n/);
  const cols = head.split(",");
  return rows.map((r) => Object.fromEntries(r.split(",").map((v, i) => [cols[i], v])));
}

// ---------- steps ----------
const pick = (lhr, cat) => Math.round((lhr.categories[cat]?.score ?? NaN) * 100);

export function summarizeLighthouse(lhr) {
  const a = lhr.audits;
  const opportunities = Object.values(a)
    .filter((x) => x.details?.type === "opportunity" && (x.details.overallSavingsMs ?? 0) >= 100)
    .sort((x, y) => y.details.overallSavingsMs - x.details.overallSavingsMs)
    .slice(0, 5)
    .map((x) => ({ id: x.id, title: x.title, savingsMs: Math.round(x.details.overallSavingsMs) }));
  const failed = (cat) => (lhr.categories[cat]?.auditRefs ?? [])
    .map((r) => a[r.id])
    .filter((x) => x && x.score !== null && x.score < 0.9 && x.scoreDisplayMode === "binary")
    .map((x) => ({ id: x.id, title: x.title }));
  return {
    performance: pick(lhr, "performance"),
    accessibility: pick(lhr, "accessibility"),
    bestPractices: pick(lhr, "best-practices"),
    seo: pick(lhr, "seo"),
    metrics: {
      lcpMs: Math.round(a["largest-contentful-paint"]?.numericValue ?? NaN),
      cls: Number((a["cumulative-layout-shift"]?.numericValue ?? NaN).toFixed(3)),
      tbtMs: Math.round(a["total-blocking-time"]?.numericValue ?? NaN),
      fcpMs: Math.round(a["first-contentful-paint"]?.numericValue ?? NaN),
    },
    opportunities,
    seoIssues: failed("seo"),
    accessibilityIssues: failed("accessibility"),
    bestPracticeIssues: failed("best-practices"),
  };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    }).on("error", reject);
  });
}

// Lighthouse drives the same Playwright Chromium as the other steps, through its debugging port.
async function runLighthouse(url, gpu) {
  const port = await freePort();
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    headless: !gpu,
    args: [`--remote-debugging-port=${port}`],
  });
  try {
    const out = {};
    for (const [name, config] of [["mobile", undefined], ["desktop", desktopConfig]]) {
      // Heavy pages occasionally time out the DevTools connection; one retry clears most of those.
      for (let attempt = 1; ; attempt++) {
        try {
          const res = await lighthouse(url, { port, output: "json", logLevel: "error" }, config);
          if (!res?.lhr) throw new Error("Lighthouse returned no result");
          if (res.lhr.runtimeError) throw new Error(res.lhr.runtimeError.message);
          out[name] = summarizeLighthouse(res.lhr);
          break;
        } catch (e) {
          if (attempt >= 2) throw new Error(`${name}: ${e.message}`);
          process.stderr.write(`  lighthouse ${name} failed (${e.message.split("\n")[0]}), retrying...\n`);
        }
      }
    }
    return out;
  } finally {
    await browser.close();
  }
}

// ---------- real users: Chrome UX Report ----------
// Google's public thresholds for "good" and "poor" at the 75th percentile.
export const CWV = {
  largest_contentful_paint: { label: "LCP", good: 2500, poor: 4000, unit: "ms" },
  interaction_to_next_paint: { label: "INP", good: 200, poor: 500, unit: "ms" },
  cumulative_layout_shift: { label: "CLS", good: 0.1, poor: 0.25, unit: "" },
  first_contentful_paint: { label: "FCP", good: 1800, poor: 3000, unit: "ms" },
  experimental_time_to_first_byte: { label: "TTFB", good: 800, poor: 1800, unit: "ms" },
};

export function summarizeCrux(record, scope) {
  const metrics = {};
  for (const [key, def] of Object.entries(CWV)) {
    const m = record.metrics?.[key] ?? (key === "experimental_time_to_first_byte" ? record.metrics?.time_to_first_byte : undefined);
    if (!m?.percentiles) continue;
    const p75 = Number(m.percentiles.p75);
    metrics[def.label] = { p75, unit: def.unit, rating: p75 <= def.good ? "good" : p75 <= def.poor ? "needs improvement" : "poor" };
  }
  const core = ["LCP", "INP", "CLS"].filter((k) => metrics[k]);
  const p = record.collectionPeriod;
  return {
    scope, metrics,
    passesCoreWebVitals: core.length === 3 ? core.every((k) => metrics[k].rating === "good") : null,
    period: p ? `${p.firstDate.year}-${String(p.firstDate.month).padStart(2, "0")}-${String(p.firstDate.day).padStart(2, "0")} to ${p.lastDate.year}-${String(p.lastDate.month).padStart(2, "0")}-${String(p.lastDate.day).padStart(2, "0")}` : null,
  };
}

async function runField(url) {
  const key = process.env.CRUX_API_KEY;
  if (!key) return { field: { available: false, reason: "no CRUX_API_KEY set" } };
  const endpoint = `https://chromeuxreport.googleapis.com/v1/records:queryRecord?key=${encodeURIComponent(key)}`;
  // Page-level data first; small sites often only have origin-level data, or none.
  for (const [scope, body] of [["page", { url }], ["origin", { origin: new URL(url).origin }]]) {
    const res = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" },
                                        body: JSON.stringify({ ...body, formFactor: "PHONE" }), signal: AbortSignal.timeout(20_000) });
    if (res.status === 404) continue; // not enough real-user traffic at this level
    if (!res.ok) throw new Error(`CrUX API ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return { field: { available: true, formFactor: "phone", ...summarizeCrux((await res.json()).record, scope) } };
  }
  return { field: { available: false, reason: "not enough real-user traffic in the Chrome UX Report" } };
}

// ---------- every page: Unlighthouse ----------
export function summarizeUnlighthouse(result) {
  const pct = (x) => (x == null ? null : Math.round(x * 100));
  const routes = (result.routes ?? []).map((r) => ({
    path: r.path,
    performance: pct(r.categories?.performance?.score),
    accessibility: pct(r.categories?.accessibility?.score),
    bestPractices: pct(r.categories?.["best-practices"]?.score),
    seo: pct(r.categories?.seo?.score),
    lcpMs: Math.round(r.metrics?.["largest-contentful-paint"]?.numericValue ?? NaN),
    cls: Number((r.metrics?.["cumulative-layout-shift"]?.numericValue ?? NaN).toFixed(3)),
  }));
  const worst = (r) => Math.min(...["performance", "accessibility", "bestPractices", "seo"].map((k) => r[k] ?? 100));
  routes.sort((a, b) => worst(a) - worst(b));
  const avg = (k) => { const v = routes.map((r) => r[k]).filter((x) => x != null); return v.length ? Math.round(v.reduce((s, x) => s + x, 0) / v.length) : null; };
  return { count: routes.length, average: { performance: avg("performance"), accessibility: avg("accessibility"), bestPractices: avg("bestPractices"), seo: avg("seo") }, routes };
}

function runPages(url, dir, maxPages) {
  const outDir = path.join(dir, "pages"); // Unlighthouse owns this folder and clears it on each run
  // Headless on purpose: this step compares pages with each other, and many visible windows at once
  // overload a laptop. Same Playwright Chromium as the other steps (Unlighthouse would otherwise
  // download its own), two pages at a time, a bounded number of pages.
  const config = path.join(dir, "unlighthouse.config.mjs");
  writeFileSync(config, `export default ${JSON.stringify({
    puppeteerOptions: { executablePath: process.env.CHROMIUM_PATH || chromium.executablePath(), headless: true },
    puppeteerClusterOptions: { maxConcurrency: 2, monitor: false, timeout: 180_000, retryLimit: 1 },
    scanner: { maxRoutes: maxPages },
    chrome: { useSystem: false },
  })};\n`);
  const cli = path.join(HERE, "node_modules", "@unlighthouse", "cli", "bin", "unlighthouse-ci.mjs");
  execFileSync(process.execPath, [cli, "--site", url, "--config-file", config, "--output-path", outDir, "--reporter", "jsonExpanded", "--mobile"],
               { stdio: ["ignore", "ignore", "inherit"], cwd: dir });
  const file = path.join(outDir, "ci-result.json");
  if (!existsSync(file)) throw new Error("Unlighthouse produced no result");
  return { pages: summarizeUnlighthouse(JSON.parse(readFileSync(file, "utf8"))) };
}

export function summarizeAxe(results) {
  const byImpact = { critical: 0, serious: 0, moderate: 0, minor: 0 };
  for (const v of results.violations) byImpact[v.impact ?? "minor"] += v.nodes.length;
  const order = { critical: 0, serious: 1, moderate: 2, minor: 3 };
  return {
    violations: results.violations.length,
    elements: Object.values(byImpact).reduce((s, n) => s + n, 0),
    byImpact,
    rules: results.violations
      .sort((x, y) => order[x.impact] - order[y.impact] || y.nodes.length - x.nodes.length)
      .map((v) => ({ id: v.id, impact: v.impact, help: v.help, elements: v.nodes.length })),
  };
}

// Immersive sites show a loader for several seconds after "load": a fixed wait photographed the
// loader instead of the site. Wait until two screenshots 1.5 s apart barely differ (at least 4 s).
// A loader is often still too (a counter stuck at 0 on a black screen), so a nearly empty screen
// (it compresses to almost nothing) keeps waiting until the cap.
const EMPTY_BYTES_PER_PIXEL = 0.009; // about 12 KB for 1440 x 900 at quality 40: a loader on a plain screen is 6 to 9 KB, a sparse real page 14 KB and up

// Two caps: a screen that still looks empty (a slow loader) gets up to 2 minutes; a screen with
// content that keeps moving (a live 3D scene never stops) is taken after 15 s.
async function waitVisuallyStable(page, { min = 4000, maxMoving = 15_000, maxEmpty = 120_000 } = {}) {
  const t0 = Date.now();
  const { width, height } = page.viewportSize() ?? { width: 1440, height: 900 };
  const dpr = await page.evaluate(() => devicePixelRatio).catch(() => 1); // screenshots are in device pixels
  const emptyBytes = EMPTY_BYTES_PER_PIXEL * width * height * dpr * dpr;
  let prev = await page.screenshot({ type: "jpeg", quality: 40 }).catch(() => null);
  while (Date.now() - t0 < maxEmpty) {
    await page.waitForTimeout(1500);
    const cur = await page.screenshot({ type: "jpeg", quality: 40 }).catch(() => null);
    const hasContent = cur && cur.length > emptyBytes;
    const close = prev && cur && Math.abs(cur.length - prev.length) / prev.length < 0.01;
    const elapsed = Date.now() - t0;
    if (hasContent && ((close && elapsed >= min) || elapsed >= maxMoving)) return;
    prev = cur;
  }
}

async function settle(page, url) {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });
  await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
  await waitVisuallyStable(page);
}

// Images further down often load only when a visitor gets near them. A still taken without scrolling shows
// their blurred placeholders, which no visitor sees: go down the page once, wait for the images, come back up.
async function loadLazyImages(page, maxHeight) {
  await page.evaluate(async (max) => {
    const end = Math.min(document.documentElement.scrollHeight, max);
    for (let y = 0; y < end; y += innerHeight / 2) { scrollTo(0, y); await new Promise((r) => setTimeout(r, 200)); }
    const near = [...document.images].filter((i) => i.getBoundingClientRect().top + scrollY < end);
    await Promise.race([Promise.all(near.map((i) => i.decode().catch(() => {}))), new Promise((r) => setTimeout(r, 10_000))]);
    scrollTo(0, 0);
    await new Promise((r) => setTimeout(r, 500));
  }, maxHeight).catch(() => {}); // a page that refuses to scroll keeps its first screen
}

// What a visitor sees in motion, as one image the design judge can read: the loading sequence,
// the first screen, a cursor pass, then each scroll step caught mid-movement and once settled.
// Still screenshots alone made animated and 3D sites look empty (one dark hero, nothing else).
const LOAD_FRAMES_MS = [500, 1500, 3000];

async function captureFrames(browser, url, dir) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "en-US" });
  const page = await ctx.newPage();
  const frames = [];
  const grab = async (label) => frames.push({ label, jpg: (await page.screenshot({ type: "jpeg", quality: 70 })).toString("base64") });
  const t0 = Date.now();
  await page.goto(url, { waitUntil: "commit", timeout: 45_000 });
  for (const at of LOAD_FRAMES_MS) {
    await page.waitForTimeout(Math.max(0, at - (Date.now() - t0)));
    await grab(`load ${at / 1000} s`);
  }
  await page.waitForLoadState("load", { timeout: 20_000 }).catch(() => {});
  await waitVisuallyStable(page);
  await grab("first screen");
  await page.mouse.move(200, 450);
  await page.mouse.move(1100, 380, { steps: 30 });
  await page.waitForTimeout(400);
  await grab("cursor pass");
  for (let i = 1; i <= 4; i++) {
    await page.mouse.wheel(0, 900);
    if (i < 4) { await page.waitForTimeout(250); await grab(`scroll ${i}, moving`); }
    await page.waitForTimeout(1400);
    await grab(`scroll ${i}, settled`);
  }
  await ctx.close();
  // Lay the frames out as one labelled sheet, rendered by the same browser (no image library needed).
  const sheet = await browser.newPage({ viewport: { width: 1920, height: 400 } });
  await sheet.setContent(`<style>body{margin:0;background:#111;font:600 18px system-ui,sans-serif;color:#fff}
    .g{display:grid;grid-template-columns:repeat(4,480px)}figure{margin:0;position:relative}img{display:block;width:480px;height:300px}
    figcaption{position:absolute;left:0;top:0;background:#000c;padding:4px 8px}</style><div class="g">${
    frames.map((f, i) => `<figure><img src="data:image/jpeg;base64,${f.jpg}"><figcaption>${i + 1}. ${f.label}</figcaption></figure>`).join("")}</div>`);
  await sheet.screenshot({ path: path.join(dir, "frames.jpg"), type: "jpeg", quality: 75, fullPage: true });
  await sheet.close();
  return frames.map((f) => f.label);
}

async function runBrowserSteps(url, dir, steps, gpu) {
  // A visible browser uses the real graphics card: WebGL and heavy effects render as visitors see them.
  const browser = await chromium.launch({ headless: !gpu, executablePath: process.env.CHROMIUM_PATH || undefined });
  const out = {};
  try {
    if (steps.includes("axe")) {
      const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
      await settle(page, url);
      out.axe = summarizeAxe(await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze());
      await page.context().close();
    }
    if (steps.includes("screenshots")) {
      // Real screen sizes, then the top of the page (3 desktop screens, 2 mobile): a tall viewport
      // stretched full-height sections into one empty screen. Taller images get too small to read.
      const shots = [
        ["desktop", { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 0.7 }, 2700],
        ["mobile", { viewport: { width: 390, height: 844 }, deviceScaleFactor: 1.5, isMobile: true, hasTouch: true }, 1600],
      ];
      out.screenshots = {};
      const still = async (opts, maxHeight, reducedMotion) => {
        const ctx = await browser.newContext({ ...opts, reducedMotion, locale: "en-US" });
        const page = await ctx.newPage();
        await settle(page, url);
        await loadLazyImages(page, maxHeight);
        const h = await page.evaluate(() => document.documentElement.scrollHeight).catch(() => opts.viewport.height);
        const jpg = await page.screenshot({ type: "jpeg", quality: 72, fullPage: true,
                                            clip: { x: 0, y: 0, width: opts.viewport.width, height: Math.min(Math.max(h, opts.viewport.height), maxHeight) } });
        await ctx.close();
        return jpg;
      };
      for (const [name, opts, maxHeight] of shots) {
        // Reduced motion makes scroll-revealed content visible in a still; the frame sheet shows the motion.
        // Some immersive sites draw nothing at all under reduced motion: then take the still without it.
        let jpg = await still(opts, maxHeight, "reduce");
        if (jpg.length < 10_000) { // a 1008 px wide still of real content is far larger
          const full = await still(opts, maxHeight, "no-preference");
          if (full.length > jpg.length) { jpg = full; (out.notes ??= []).push(`${name}: site shows nothing with reduced motion`); }
        }
        writeFileSync(path.join(dir, `${name}.jpg`), jpg);
        out.screenshots[name] = `${name}.jpg`;
      }
      out.screenshots.frames = "frames.jpg";
      out.frames = await captureFrames(browser, url, dir);
    }
  } finally {
    await browser.close();
  }
  return out;
}

function runMotion(url, dir, gpu) {
  // The sibling tool, run from its own folder so it always uses its current code and dependencies.
  const recorder = path.join(HERE, "..", "motion-recorder", "record.mjs");
  const outDir = path.join(dir, "motion");
  execFileSync(process.execPath, [recorder, url, "--out", outDir, ...(gpu ? ["--headed"] : [])], { stdio: ["ignore", "ignore", "inherit"] });
  const r = JSON.parse(readFileSync(path.join(outDir, "report-desktop.json"), "utf8"));
  return { verdict: r.verdict, cls: r.cls, longTasksDuringScroll: r.longTasks.duringScroll,
           worstLongTaskMs: r.longTasks.worstDuringScroll[0]?.d ?? 0, slowestFrameMs: r.frames.maxMs,
           problems: r.problems, consoleErrors: r.consoleErrors.length };
}

// ---------- main ----------
export async function collect(url, { id = slug(url), out = "audits", only = DEFAULT_STEPS, meta = {}, gpu = false, maxPages = 25 } = {}) {
  const dir = path.resolve(out, id);
  mkdirSync(dir, { recursive: true });
  const audit = { id, url, auditedAt: new Date().toISOString(), gpu, ...meta, errors: [],
                  versions: { lighthouse: require("lighthouse/package.json").version, axe: require("axe-core/package.json").version } };
  try {
    await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(20_000) });
  } catch (e) {
    // Only network failures stop the audit; an HTTP error page is still worth measuring.
    audit.errors.push(`unreachable: ${e.cause?.code ?? e.cause?.message ?? e.message}. Check the address.`);
    writeFileSync(path.join(dir, "audit.json"), JSON.stringify(audit, null, 2));
    return audit;
  }
  const step = async (name, fn) => {
    if (!only.includes(name)) return;
    process.stderr.write(`  ${name}...\n`);
    try { Object.assign(audit, await fn()); } catch (e) { audit.errors.push(`${name}: ${e.message.split("\n")[0]}`); }
  };
  await step("field", async () => runField(url));
  await step("lighthouse", async () => ({ lighthouse: await runLighthouse(url, gpu) }));
  const browserSteps = only.filter((s) => s === "axe" || s === "screenshots");
  if (browserSteps.length) {
    try { Object.assign(audit, await runBrowserSteps(url, dir, browserSteps, gpu)); }
    catch (e) { audit.errors.push(`browser: ${e.message.split("\n")[0]}`); }
  }
  await step("motion", async () => ({ motion: runMotion(url, dir, gpu) }));
  await step("pages", async () => runPages(url, dir, maxPages));
  writeFileSync(path.join(dir, "audit.json"), JSON.stringify(audit, null, 2));
  return audit;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = parseArgs(process.argv.slice(2));
  const targets = a.sites
    ? readSites(a.sites).map((s) => ({ url: s.url, id: s.id, meta: { brand: s.brand, era: s.era } }))
    : [{ url: a.url, id: a.id ?? slug(a.url), meta: {} }];
  let failures = 0;
  for (const t of targets) {
    process.stderr.write(`${t.id}  ${t.url}\n`);
    const audit = await collect(t.url, { id: t.id, out: a.out, only: a.only, meta: t.meta, gpu: a.gpu, maxPages: a.maxPages });
    if (audit.errors.length) { failures++; process.stderr.write(`  errors: ${audit.errors.join("; ")}\n`); }
  }
  process.stderr.write(`\n${targets.length - failures}/${targets.length} collected cleanly into ${path.resolve(a.out)}\n`);
  process.exit(failures && failures === targets.length ? 1 : 0);
}
