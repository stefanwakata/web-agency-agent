// End to end: audit the motion-recorder demo page, clean and broken, with every step.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { collect, slug, summarizeAxe, summarizeCrux, summarizeUnlighthouse } from "../collect.mjs";

const serve = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "motion-recorder", "demo", "serve.mjs");
const server = spawn(process.execPath, [serve], { stdio: "ignore" });
await new Promise((r) => setTimeout(r, 800));
const out = mkdtempSync(path.join(tmpdir(), "site-audit-"));
let failed = 0;
// In GitHub Actions, failures are also written as annotations, readable on the run page without logs.
const annotate = (title, msg) => { if (process.env.GITHUB_ACTIONS) console.log(`::error title=${title} (${process.platform})::${String(msg).replace(/%/g, "%25").replace(/\r?\n/g, "%0A")}`); };
const check = (name, fn) => { try { fn(); console.log(`PASS  ${name}`); } catch (e) { failed++; console.log(`FAIL  ${name}\n      ${e.message}`); annotate(name, e.message); } };

try {
  check("slug is stable and safe", () => assert.equal(slug("https://www.Example.com/a/b?x=1"), "example-com-a-b"));
  check("axe summary sorts by impact", () => {
    const s = summarizeAxe({ violations: [
      { id: "b", impact: "minor", help: "b", nodes: [1] },
      { id: "a", impact: "critical", help: "a", nodes: [1, 2] }] });
    assert.equal(s.rules[0].id, "a");
    assert.deepEqual(s.byImpact, { critical: 2, serious: 0, moderate: 0, minor: 1 });
  });

  check("CrUX: p75 values rated with Google's thresholds", () => {
    const f = summarizeCrux({
      metrics: {
        largest_contentful_paint: { percentiles: { p75: 2900 } },
        interaction_to_next_paint: { percentiles: { p75: 150 } },
        cumulative_layout_shift: { percentiles: { p75: "0.05" } },
        experimental_time_to_first_byte: { percentiles: { p75: 2000 } },
      },
      collectionPeriod: { firstDate: { year: 2026, month: 10, day: 1 }, lastDate: { year: 2026, month: 10, day: 28 } },
    }, "origin");
    assert.equal(f.metrics.LCP.rating, "needs improvement");
    assert.equal(f.metrics.INP.rating, "good");
    assert.equal(f.metrics.CLS.p75, 0.05);
    assert.equal(f.metrics.TTFB.rating, "poor");
    assert.equal(f.passesCoreWebVitals, false);
    assert.equal(f.period, "2026-10-01 to 2026-10-28");
  });
  check("Unlighthouse: weakest page first, scores in percent", () => {
    const p = summarizeUnlighthouse({ routes: [
      { path: "/", categories: { performance: { score: 0.95 }, accessibility: { score: 1 }, "best-practices": { score: 1 }, seo: { score: 1 } }, metrics: {} },
      { path: "/blog", categories: { performance: { score: 0.41 }, accessibility: { score: 0.9 }, "best-practices": { score: 1 }, seo: { score: 0.8 } }, metrics: {} },
    ] });
    assert.equal(p.count, 2);
    assert.equal(p.routes[0].path, "/blog");
    assert.equal(p.routes[0].performance, 41);
    assert.equal(p.average.performance, 68);
  });

  const clean = await collect("http://localhost:4173/", { id: "clean", out });
  const broken = await collect("http://localhost:4173/?jank=1", { id: "broken", out });

  check("every step ran without errors", () => { assert.deepEqual(clean.errors, []); assert.deepEqual(broken.errors, []); });
  check("lighthouse scores are 0-100 on both profiles", () => {
    for (const p of ["mobile", "desktop"])
      for (const k of ["performance", "accessibility", "bestPractices", "seo"])
        assert.ok(clean.lighthouse[p][k] >= 0 && clean.lighthouse[p][k] <= 100, `${p}.${k}=${clean.lighthouse[p][k]}`);
  });
  check("axe ran", () => assert.equal(typeof clean.axe.violations, "number"));
  check("screenshots written", () => {
    assert.ok(existsSync(path.join(out, "clean", "desktop.jpg")));
    assert.ok(existsSync(path.join(out, "clean", "mobile.jpg")));
  });
  check("motion frame sheet written for the design judge", () => {
    assert.ok(existsSync(path.join(out, "clean", "frames.jpg")));
    assert.equal(clean.frames.length, 12);
    assert.equal(clean.frames[0], "load 0.5 s");
  });
  check("motion: clean page is smooth", () => assert.equal(clean.motion.verdict, "SMOOTH"));
  check("motion: broken page is flagged", () => {
    assert.equal(broken.motion.verdict, "INVESTIGATE");
    assert.ok(broken.motion.longTasksDuringScroll >= 1);
  });
  check("lighthouse also sees the late banner's layout shift", () =>
    assert.ok(broken.lighthouse.mobile.metrics.cls > clean.lighthouse.mobile.metrics.cls));
  const pages = await collect("http://localhost:4173/", { id: "pages", out, only: ["pages"] });
  check("Unlighthouse scans the site", () => {
    assert.deepEqual(pages.errors, []);
    assert.ok(pages.pages.count >= 1 && pages.pages.routes[0].performance >= 0);
  });
} catch (e) {
  failed++;
  console.log(`CRASH ${e.stack}`);
  annotate("test crashed", e.stack);
} finally {
  server.kill();
}
process.exit(failed ? 1 : 0);
