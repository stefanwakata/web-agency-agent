import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from report import findings, load_audit, render, tiles  # noqa: E402

AUDIT = {
    "id": "acme", "url": "https://acme.test/", "auditedAt": "2026-11-18T10:00:00Z", "errors": [],
    "versions": {"lighthouse": "13.6.0", "axe": "4.14.1"},
    "lighthouse": {"mobile": {"performance": 41, "accessibility": 83, "bestPractices": 96, "seo": 92,
                              "metrics": {"lcpMs": 4200, "cls": 0.21, "tbtMs": 600, "fcpMs": 1800},
                              "opportunities": [{"id": "x", "title": "Reduce unused JavaScript", "savingsMs": 1800}],
                              "seoIssues": [{"id": "m", "title": "Document does not have a meta description"}],
                              "bestPracticeIssues": [], "accessibilityIssues": []}},
    "axe": {"violations": 2, "elements": 5, "byImpact": {"critical": 1, "serious": 0, "moderate": 4, "minor": 0},
            "rules": [{"id": "image-alt", "impact": "critical", "help": "Images must have alternative text", "elements": 1},
                      {"id": "region", "impact": "moderate", "help": "All content should be in landmarks", "elements": 4}]},
    "motion": {"verdict": "INVESTIGATE", "cls": 0.08, "longTasksDuringScroll": 3, "worstLongTaskMs": 140,
               "slowestFrameMs": 150, "problems": ["3 long task(s) while scrolling, worst 140 ms"], "consoleErrors": 0},
}
DESIGN = {"model": "anthropic/judge", "runs": 3, "mean": 61.3, "sd": 2.1,
          "criteria": {c: 7.0 for c in ["identity", "typography", "layout", "colour", "imagery",
                                        "clarity", "polish", "mobile", "accessibility", "copy"]},
          "evidence": ["Hero text sits on a busy photo"]}
DESIGN["criteria"]["typography"] = 4.0


def write(tmp, name, data):
    d = tmp / name
    d.mkdir()
    (d / "audit.json").write_text(json.dumps(data))
    return load_audit(d)


def test_findings_put_blocking_issues_first():
    rows = findings({**AUDIT, "_dir": Path(".")}, DESIGN)
    assert rows[0][0] == 1
    first = [text for sev, _, text in rows if sev == 1]
    assert any("alternative text" in t for t in first)          # critical accessibility
    assert any("4.2 s" in t for t in first)                      # slow LCP
    assert any("Typography scored 4.0" in t for sev, _, t in rows)
    assert [s for s, _, _ in rows] == sorted(s for s, _, _ in rows)


def test_tiles_and_report_render(tmp_path):
    a = write(tmp_path, "now", AUDIT)
    t = {x["key"]: x["value"] for x in tiles(a, DESIGN)}
    assert t["performance"] == 41 and t["motion"] == "Janky" and t["design"] == 61
    page = render(a, DESIGN)
    assert "What to fix, in order" in page and "Images must have alternative text" in page
    assert "<script" not in page  # self-contained and static


def test_compare_shows_deltas(tmp_path):
    before = write(tmp_path, "before", {**AUDIT, "auditedAt": "2026-10-01T10:00:00Z"})
    better = json.loads(json.dumps(AUDIT))
    better["lighthouse"]["mobile"]["performance"] = 88
    better["motion"]["verdict"] = "SMOOTH"
    after = write(tmp_path, "after", better)
    page = render(after, None, before, None)
    assert "+47" in page and "was Janky" in page and "2026-10-01" in page


def test_missing_steps_do_not_crash(tmp_path):
    a = write(tmp_path, "bare", {"id": "bare", "url": "https://x.test/", "auditedAt": "2026-11-18T00:00:00Z",
                                  "errors": ["lighthouse: timeout"]})
    page = render(a, None)
    assert "n/a" in page and "Step failed" in page


def test_gpu_warning_only_when_timings_look_gpu_bound():
    slow = json.loads(json.dumps(AUDIT))
    slow["lighthouse"]["mobile"]["metrics"]["tbtMs"] = 85_000
    assert any("--gpu" in t for _, _, t in findings({**slow, "_dir": Path(".")}, None))
    assert not any("--gpu" in t for _, _, t in findings({**slow, "gpu": True, "_dir": Path(".")}, None))
    assert not any("--gpu" in t for _, _, t in findings({**AUDIT, "_dir": Path(".")}, None))


def test_real_visitors_and_pages_sections(tmp_path):
    data = json.loads(json.dumps(AUDIT))
    data["field"] = {"available": True, "scope": "origin", "period": "2026-10-01 to 2026-10-28", "passesCoreWebVitals": False,
                     "metrics": {"LCP": {"p75": 4600, "unit": "ms", "rating": "poor"},
                                 "INP": {"p75": 180, "unit": "ms", "rating": "good"},
                                 "CLS": {"p75": 0.02, "unit": "", "rating": "good"}}}
    data["pages"] = {"count": 2, "average": {}, "routes": [
        {"path": "/blog", "performance": 38, "accessibility": 92, "bestPractices": 100, "seo": 90},
        {"path": "/", "performance": 91, "accessibility": 100, "bestPractices": 100, "seo": 100}]}
    a = write(tmp_path, "full", data)
    t = {x["key"]: x for x in tiles(a, None)}
    assert t["field"]["value"] == "Fail" and "LCP 4.6 s" in t["field"]["note"]
    rows = findings(a, None)
    assert any(area == "Real visitors" and sev == 1 and "4.6 s" in text for sev, area, text in rows)
    assert any(area == "Pages" and "/blog: performance 38" in text for _, area, text in rows)
    page = render(a, None)
    assert "Real visitors" in page and "Every page (2)" in page


def test_no_field_data_is_explained(tmp_path):
    data = {**AUDIT, "field": {"available": False, "reason": "not enough real-user traffic in the Chrome UX Report"}}
    t = {x["key"]: x for x in tiles(write(tmp_path, "nf", data), None)}
    assert t["field"]["value"] is None and "traffic" in t["field"]["note"]
