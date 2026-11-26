"""Build a one-page quality report from an audit folder (and optional design scores).

    python report.py audits/example-com
    python report.py audits/client-after --compare audits/client-before
    python report.py audits/example-com --logs logs --out example.html

The page is self-contained (screenshots embedded) so it can be sent to a client as is.
"""

import argparse
import base64
import html
import json
import statistics
from pathlib import Path

CRITERIA = ["identity", "typography", "layout", "colour", "imagery",
            "clarity", "polish", "mobile", "accessibility", "copy"]


# ---------- data ----------

def load_audit(folder):
    folder = Path(folder)
    audit = json.loads((folder / "audit.json").read_text(encoding="utf-8"))
    audit["_dir"] = folder
    return audit


def design_from_logs(logdir, site_id):
    """Neutral-framing design scores for one site, from Inspect logs. Uses the judge with most runs."""
    logdir = Path(logdir)
    if not logdir.exists():
        return None
    from inspect_ai.log import list_eval_logs, read_eval_log
    runs = {}
    for info in list_eval_logs(str(logdir)):
        log = read_eval_log(info)
        if log.status != "success" or not log.samples:
            continue
        if (log.eval.task_args or {}).get("framing", "neutral") != "neutral":
            continue
        for s in log.samples:
            if str(s.id) != site_id:
                continue
            sc = (s.scores or {}).get("rubric_total")
            if sc is None or not (sc.metadata or {}).get("parsed"):
                continue
            runs.setdefault(log.eval.model, []).append(sc.metadata)
    if not runs:
        return None
    model, items = max(runs.items(), key=lambda kv: len(kv[1]))
    totals = [m["total"] for m in items]
    criteria = {c: statistics.mean(m["scores"][c] for m in items) for c in CRITERIA}
    evidence = []
    for m in items:
        for e in m.get("evidence", []):
            if e not in evidence:
                evidence.append(e)
    return {"model": model, "runs": len(totals), "mean": statistics.mean(totals),
            "sd": statistics.stdev(totals) if len(totals) > 1 else 0.0,
            "criteria": criteria, "evidence": evidence[:8]}


# ---------- findings ----------

def tiles(a, design):
    lh = (a.get("lighthouse") or {}).get("mobile") or {}
    axe = a.get("axe")
    motion = a.get("motion")
    field = a.get("field") or {}
    fm = field.get("metrics", {})
    real = None
    if field.get("available") and field.get("passesCoreWebVitals") is not None:
        real = "Pass" if field["passesCoreWebVitals"] else "Fail"
    t = [
        {"key": "field", "label": "Real visitors", "value": real, "unit": "",
         "note": (" ".join(f"{k} {fmt_metric(fm[k])}" for k in ["LCP", "INP", "CLS"] if k in fm) + f" ({field.get('scope')})"
                  if real else (field.get("reason") or "not measured"))},
        {"key": "performance", "label": "Performance", "value": lh.get("performance"), "unit": "/100",
         "note": f"LCP {lh['metrics']['lcpMs'] / 1000:.1f} s on mobile" if lh.get("metrics") else "not measured"},
        {"key": "accessibility", "label": "Accessibility", "value": lh.get("accessibility"), "unit": "/100",
         "note": (f"{axe['violations']} WCAG 2.2 AA rule(s) failing" if axe else "axe not run")},
        {"key": "bestPractices", "label": "Best practices", "value": lh.get("bestPractices"), "unit": "/100", "note": "security, console errors, modern APIs"},
        {"key": "seo", "label": "SEO", "value": lh.get("seo"), "unit": "/100", "note": f"{len(lh.get('seoIssues', []))} issue(s)" if lh else ""},
        {"key": "motion", "label": "Motion", "value": ({"SMOOTH": "Smooth"}.get(motion["verdict"], "Janky") if motion else None), "unit": "",
         "note": f"layout shift {motion['cls']}, {motion['longTasksDuringScroll']} long task(s) while scrolling" if motion else "not recorded"},
        {"key": "design", "label": "Design", "value": round(design["mean"]) if design else None, "unit": "/100",
         "note": (f"±{design['sd']:.1f} over {design['runs']} runs, {design['model'].split('/')[-1]}" if design else "not scored yet")},
    ]
    return t


def fmt_metric(m):
    return f"{m['p75'] / 1000:.1f} s" if m["unit"] == "ms" and m["p75"] >= 1000 else f"{m['p75']:g}{' ms' if m['unit'] == 'ms' else ''}"


def level(tile):
    v = tile["value"]
    if v is None:
        return "na"
    if isinstance(v, str):
        return "good" if v in ("Smooth", "Pass") else "bad"
    return "good" if v >= 90 else "warn" if v >= 50 else "bad"


def findings(a, design):
    """Prioritised list: what to fix first. Severity 1 is the most urgent."""
    out = []
    axe = a.get("axe") or {}
    for r in axe.get("rules", []):
        sev = {"critical": 1, "serious": 1, "moderate": 2, "minor": 3}.get(r["impact"], 3)
        out.append((sev, "Accessibility", f"{r['help']} ({r['elements']} element{'s' if r['elements'] != 1 else ''}, {r['impact']})"))
    lh = (a.get("lighthouse") or {}).get("mobile") or {}
    for o in lh.get("opportunities", []):
        out.append((1 if o["savingsMs"] >= 1000 else 2, "Performance", f"{o['title']} (about {o['savingsMs'] / 1000:.1f} s on mobile)"))
    m = lh.get("metrics") or {}
    if m.get("lcpMs", 0) > 2500:
        out.append((1, "Performance", f"Main content appears after {m['lcpMs'] / 1000:.1f} s on mobile (target under 2.5 s)"))
    field = a.get("field") or {}
    for k, mm in (field.get("metrics") or {}).items():
        if mm["rating"] != "good" and k in ("LCP", "INP", "CLS"):
            out.append((1 if mm["rating"] == "poor" else 2, "Real visitors",
                        f"1 mobile visitor in 4 gets {k} of {fmt_metric(mm)} or worse ({mm['rating']}, Chrome UX Report)"))
    for r in (a.get("pages") or {}).get("routes", []):
        low = [(k, r[k]) for k in ("performance", "accessibility", "bestPractices", "seo") if r.get(k) is not None and r[k] < 50]
        if low:
            out.append((2, "Pages", f"{r['path']}: " + ", ".join(f"{k} {v}" for k, v in low)))
    for i in lh.get("seoIssues", []):
        out.append((2, "SEO", i["title"]))
    for i in lh.get("bestPracticeIssues", []):
        out.append((3, "Best practices", i["title"]))
    motion = a.get("motion") or {}
    for p in motion.get("problems", []):
        out.append((2, "Motion", p[0].upper() + p[1:]))
    if design:
        weakest = sorted(design["criteria"].items(), key=lambda kv: kv[1])[:3]
        for c, v in weakest:
            if v < 7:
                out.append((2 if v < 5 else 3, "Design", f"{c.capitalize()} scored {v:.1f}/10"))
    if not a.get("gpu") and (m.get("tbtMs", 0) > 10_000 or motion.get("worstLongTaskMs", 0) > 1_000):
        out.append((1, "Audit", "Timings look inflated by GPU-less rendering (WebGL or heavy effects). "
                                "Re-run with --gpu before quoting performance or motion figures."))
    for e in a.get("errors", []):
        out.append((3, "Audit", f"Step failed: {e}"))
    return sorted(out, key=lambda x: x[0])


# ---------- html ----------

CSS = """
:root{--ink:#14171a;--mute:#5b6168;--line:#e3e5e8;--bg:#fff;--card:#f7f7f5;--good:#1d7a46;--warn:#a86200;--bad:#b4371f;--na:#8a8f96}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 -apple-system,"Segoe UI",Helvetica,Arial,sans-serif}
main{max-width:1080px;margin:0 auto;padding:48px 20px 64px}
h1{font-size:28px;margin:0 0 4px;letter-spacing:-.01em}h2{font-size:19px;margin:44px 0 14px}
.sub{color:var(--mute);margin:0}.sub a{color:inherit}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:12px;margin-top:28px}
.tile{background:var(--card);border-radius:10px;padding:16px;border-top:4px solid var(--na)}
.tile.good{border-color:var(--good)}.tile.warn{border-color:var(--warn)}.tile.bad{border-color:var(--bad)}
.tile .l{font-size:13px;color:var(--mute);text-transform:uppercase;letter-spacing:.04em}
.tile .v{font-size:30px;font-weight:700;margin:2px 0;font-variant-numeric:tabular-nums}.tile .v small{font-size:14px;color:var(--mute);font-weight:500}
.tile .v.txt{font-size:24px;line-height:36px}.tile .n{font-size:13px;color:var(--mute)}.delta{font-size:13px;font-weight:600;margin-left:6px;white-space:nowrap}.up{color:var(--good)}.down{color:var(--bad)}
table{width:100%;border-collapse:collapse;font-size:15px}td,th{text-align:left;padding:9px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{font-size:13px;color:var(--mute);font-weight:600}
.sev{display:inline-block;min-width:62px;font-size:12px;font-weight:700;border-radius:4px;padding:2px 6px;color:#fff;text-align:center}
.s1{background:var(--bad)}.s2{background:var(--warn)}.s3{background:var(--na)}
.bars div{display:grid;grid-template-columns:120px 1fr 42px;gap:10px;align-items:center;margin:6px 0;font-size:14px}
.bar{height:8px;background:var(--line);border-radius:4px;overflow:hidden}.bar i{display:block;height:100%;background:var(--ink)}
.shots{display:grid;grid-template-columns:3fr 1fr;gap:16px;align-items:start}.shots img{width:100%;max-height:760px;object-fit:cover;object-position:top;border:1px solid var(--line);border-radius:8px}
.foot{color:var(--mute);font-size:13px;margin-top:48px;border-top:1px solid var(--line);padding-top:16px}
.r{font-size:12px;font-weight:700;border-radius:4px;padding:2px 6px;color:#fff}.r.good{background:var(--good)}.r.needs{background:var(--warn)}.r.poor{background:var(--bad)}
.good-t{color:var(--good);font-weight:600}.warn-t{color:var(--warn);font-weight:600}.bad-t{color:var(--bad);font-weight:600}
ul.ev{margin:8px 0 0;padding-left:20px;color:var(--mute);font-size:14px}
@media (max-width:640px){.shots{grid-template-columns:1fr}}
"""


def img(folder, name):
    p = Path(folder) / name
    if not p.exists():
        return ""
    return f'<img alt="{name.split(".")[0]} screenshot" src="data:image/jpeg;base64,{base64.b64encode(p.read_bytes()).decode()}">'


def delta_html(now, before):
    if before is None or now is None or isinstance(now, str) or isinstance(before, str):
        if isinstance(now, str) and isinstance(before, str) and now != before:
            return f'<span class="delta down">was {html.escape(before)}</span>'
        return ""
    d = now - before
    if d == 0:
        return '<span class="delta">=</span>'
    return f'<span class="delta {"up" if d > 0 else "down"}">{"+" if d > 0 else ""}{d}</span>'


def render(a, design, before=None, before_design=None):
    e = html.escape
    t_now = tiles(a, design)
    t_before = {t["key"]: t["value"] for t in tiles(before, before_design)} if before else {}
    tile_html = "".join(
        f'<div class="tile {level(t)}"><div class="l">{t["label"]}</div>'
        f'<div class="v{" txt" if isinstance(t["value"], str) else ""}">{e(str(t["value"])) if t["value"] is not None else "n/a"}<small>{t["unit"] if t["value"] is not None and t["unit"] else ""}</small>'
        f'{delta_html(t["value"], t_before.get(t["key"])) if before else ""}</div><div class="n">{e(t["note"])}</div></div>'
        for t in t_now)
    rows = findings(a, design)
    sev_name = {1: "Fix first", 2: "Important", 3: "Polish"}
    find_html = ("<table><tr><th>Priority</th><th>Area</th><th>Finding</th></tr>" + "".join(
        f'<tr><td><span class="sev s{s}">{sev_name[s]}</span></td><td>{e(area)}</td><td>{e(text)}</td></tr>' for s, area, text in rows[:20])
        + "</table>") if rows else "<p>No issues found by the automated checks.</p>"
    design_html = ""
    if design:
        bars = "".join(f'<div><span>{c.capitalize()}</span><span class="bar"><i style="width:{v * 10:.0f}%"></i></span><span>{v:.1f}</span></div>'
                       for c, v in design["criteria"].items())
        ev = "".join(f"<li>{e(str(x))}</li>" for x in design["evidence"])
        design_html = f'<h2>Design, criterion by criterion</h2><div class="bars">{bars}</div>' + (f'<ul class="ev">{ev}</ul>' if ev else "")
    field = a.get("field") or {}
    field_html = ""
    if field.get("available"):
        rows_f = "".join(f'<tr><td>{k}</td><td>{fmt_metric(m)}</td><td><span class="r {m["rating"].split()[0]}">{e(m["rating"])}</span></td></tr>'
                         for k, m in field["metrics"].items())
        field_html = (f'<h2>Real visitors</h2><p class="sub">Chrome UX Report, phones, {e(field["scope"])} level, {e(field.get("period") or "")}. '
                      f'Each value is what 3 visitors in 4 experience or better.</p><table><tr><th>Metric</th><th>75th percentile</th><th>Rating</th></tr>{rows_f}</table>')
    pages = a.get("pages") or {}
    pages_html = ""
    if pages.get("routes"):
        rows_p = "".join(f'<tr><td>{e(r["path"])}</td>' + "".join(f'<td class="{level({"value": r[k]})}-t">{r[k] if r[k] is not None else "n/a"}</td>' for k in ("performance", "accessibility", "bestPractices", "seo")) + "</tr>"
                         for r in pages["routes"][:30])
        more = f'<p class="sub">Showing the 30 weakest of {pages["count"]} pages.</p>' if pages["count"] > 30 else ""
        pages_html = (f'<h2>Every page ({pages["count"]})</h2><p class="sub">Unlighthouse scan, weakest pages first. Use it to compare pages with each other; the main scores above remain the reference.</p>'
                      f'<table><tr><th>Page</th><th>Perf.</th><th>Access.</th><th>Best pr.</th><th>SEO</th></tr>{rows_p}</table>{more}')
    compare_line = (f'<p class="sub">Compared with the audit of {e(before["auditedAt"][:10])} (deltas next to each score).</p>' if before else "")
    v = a.get("versions", {})
    return f"""<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Site audit: {e(a['url'])}</title><style>{CSS}</style></head><body><main>
<h1>Site audit</h1><p class="sub"><a href="{e(a['url'])}">{e(a['url'])}</a>, {e(a['auditedAt'][:10])}</p>{compare_line}
<div class="tiles">{tile_html}</div>
<h2>What to fix, in order</h2>{find_html}
{field_html}
{pages_html}
{design_html}
<h2>As a visitor sees it</h2><div class="shots">{img(a['_dir'], 'desktop.jpg')}{img(a['_dir'], 'mobile.jpg')}</div>
<p class="foot">Real visitors: Chrome UX Report (Google), 28-day field data from Chrome users. Every page: Unlighthouse. Performance, accessibility, best practices and SEO: Lighthouse {e(str(v.get('lighthouse', '?')))} (mobile profile).
Accessibility rules: axe-core {e(str(v.get('axe', '?')))}, WCAG 2.2 AA. Motion: page recorded while scrolling, long tasks and layout shifts measured.
Design: an LLM judge scoring the screenshots on a fixed ten-criterion rubric, averaged over repeated runs; its reliability is measured separately against human ratings.</p>
</main></body></html>"""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("audit", help="audit folder written by collect.mjs")
    ap.add_argument("--compare", help="an earlier audit folder of the same site")
    ap.add_argument("--logs", default="logs", help="Inspect logs with design scores")
    ap.add_argument("--out", help="output HTML file (default: <audit>/report.html)")
    a = ap.parse_args()
    audit = load_audit(a.audit)
    design = design_from_logs(a.logs, audit["id"])
    before = before_design = None
    if a.compare:
        before = load_audit(a.compare)
        before_design = design_from_logs(a.logs, before["id"])
    out = Path(a.out) if a.out else Path(a.audit) / "report.html"
    out.write_text(render(audit, design, before, before_design), encoding="utf-8")
    print(f"report: {out.resolve()}")
    for s, area, text in findings(audit, design)[:5]:
        print(f"  [{s}] {area}: {text}")


if __name__ == "__main__":
    main()
