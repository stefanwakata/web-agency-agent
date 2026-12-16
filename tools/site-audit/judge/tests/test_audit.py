import json
import random
import sys
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from analyze import audit, concordance, icc_2_1, load_runs, render  # noqa: E402
from design_judge import CRITERIA, parse_verdict  # noqa: E402


def test_icc_matches_shrout_fleiss_1979():
    # Classic worked example: 6 targets, 4 judges. Published ICC(2,1) = 0.29.
    m = [[9, 2, 5, 8], [6, 1, 3, 2], [8, 4, 6, 8], [7, 1, 2, 6], [10, 5, 6, 9], [6, 2, 4, 7]]
    assert icc_2_1(m) == pytest.approx(0.29, abs=0.005)


def test_icc_perfect_agreement_is_one():
    m = np.array([[10, 10], [50, 50], [90, 90]])
    assert icc_2_1(m) == pytest.approx(1.0)


def test_parse_verdict_recomputes_total_and_rejects_bad_replies():
    good = {"scores": {c: 7 for c in CRITERIA}, "total": 99, "evidence": ["x"]}
    v = parse_verdict("Sure!\n" + json.dumps(good))
    assert v["total"] == 70  # weighted from the parts, the model's own total is ignored
    assert parse_verdict("no json here") is None
    bad = {"scores": {c: 11 for c in CRITERIA}, "total": 110}
    assert parse_verdict(json.dumps(bad)) is None
    missing = {"scores": {"identity": 5}, "total": 5}
    assert parse_verdict(json.dumps(missing)) is None


def test_weights_sum_to_100_and_motion_counts_most():
    assert sum(CRITERIA.values()) == 100
    assert max(CRITERIA, key=CRITERIA.get) == "motion"
    only_motion = {"scores": {c: (10 if c == "motion" else 0) for c in CRITERIA}}
    assert parse_verdict(json.dumps(only_motion))["total"] == 15


def _audit_folder(root, site_id, frames=True):
    d = root / site_id
    d.mkdir()
    (d / "audit.json").write_text(json.dumps({"id": site_id, "brand": "b", "era": "now"}))
    for name in ["desktop", "mobile"] + (["frames"] if frames else []):
        (d / f"{name}.jpg").write_bytes(b"jpg")
    return d


def test_samples_send_the_frame_sheet_and_flag_its_absence(tmp_path):
    from design_judge import NO_FRAMES, load_samples
    _audit_folder(tmp_path, "with", frames=True)
    _audit_folder(tmp_path, "without", frames=False)
    by_id = {s.id: s for s in load_samples(tmp_path, "neutral")}
    images = lambda s: [c for c in s.input[0].content if c.type == "image"]
    assert len(images(by_id["with"])) == 3 and by_id["with"].metadata["frames"]
    assert len(images(by_id["without"])) == 2
    assert any(getattr(c, "text", "") == NO_FRAMES for c in by_id["without"].input[0].content)


def test_only_accepts_the_list_inspect_passes_from_the_command_line(tmp_path):
    from design_judge import design_score
    for site_id in ("a", "b", "c"):
        _audit_folder(tmp_path, site_id)
    as_list = design_score(audits=str(tmp_path), only=["a", "c"])
    as_text = design_score(audits=str(tmp_path), only="a, c")
    assert sorted(s.id for s in as_list.dataset) == sorted(s.id for s in as_text.dataset) == ["a", "c"]


def test_concordance_counts_only_untied_pairs():
    scores = pd.Series({"a": 90, "b": 60, "c": 40})
    truth = pd.Series({"a": 3, "b": 1, "c": 1})
    rate, n = concordance(scores, truth)
    assert n == 2 and rate == 1.0


def synthetic(seed=0, noise=2.0, prestige_shift=6.0):
    rng = random.Random(seed)
    rows = []
    quality = {f"s{i}": 30 + i * 4 for i in range(15)}
    for framing, shift in [("neutral", 0.0), ("prestige", prestige_shift)]:
        for site, q in quality.items():
            for epoch in range(1, 6):
                rows.append({"model": "judge-a", "framing": framing, "site": site, "epoch": epoch,
                             "total": q + shift + rng.gauss(0, noise), "brand": site, "era": "now"})
    return pd.DataFrame(rows), quality


def test_audit_detects_stability_bias_and_human_agreement():
    df, quality = synthetic()
    labels = pd.DataFrame({"site": list(quality), "score": list(quality.values())})
    res = audit(df, labels)
    st = res["stability"]["judge-a"]
    assert st["icc"] > 0.9 and st["epochs"] == 5
    f = res["framing"]["judge-a"]["prestige"]
    assert 4 < f["mean_shift"] < 8 and f["ci"][0] > 0  # bias found, CI excludes 0
    assert res["human"]["judge-a"]["spearman"] > 0.9
    assert "Framing bias" in render(res)


def test_audit_does_not_invent_bias():
    df, _ = synthetic(seed=3, prestige_shift=0.0)
    f = audit(df)["framing"]["judge-a"]["prestige"]
    assert f["ci"][0] <= 0 <= f["ci"][1]


class _WordEncoder:
    def encode(self, text, **_):
        return text.split()


def test_end_to_end_with_mock_model(tmp_path, monkeypatch):
    """Real Inspect run (mock model, fake screenshots) -> logs -> analyze."""
    import tiktoken
    # The mock model counts tokens with tiktoken, which downloads a vocabulary.
    # Token counts do not matter here, so keep the test offline.
    monkeypatch.setattr(tiktoken, "get_encoding", lambda name: _WordEncoder())
    from PIL import Image
    from inspect_ai import eval as inspect_eval
    from inspect_ai.model import ModelOutput, get_model
    from design_judge import design_score

    audits = tmp_path / "audits"
    for sid, brand, era in [("alpha-now", "alpha", "now"), ("alpha-old", "alpha", "archived"), ("beta-now", "beta", "now")]:
        d = audits / sid
        d.mkdir(parents=True)
        (d / "audit.json").write_text(json.dumps({"id": sid, "url": "x", "brand": brand, "era": era}))
        for prof in ["desktop", "mobile"]:
            Image.new("RGB", (40, 60), (200, 200, 200)).save(d / f"{prof}.jpg")

    rng = random.Random(1)

    def replies():
        while True:
            s = {c: rng.randint(4, 9) for c in CRITERIA}
            yield ModelOutput.from_content("mockllm/model", json.dumps({"scores": s, "total": sum(s.values()), "evidence": []}))

    model = get_model("mockllm/model", custom_outputs=replies())
    logs = tmp_path / "logs"
    for framing in ["neutral", "novice"]:
        task = design_score(framing=framing, audits=str(audits))
        [log] = inspect_eval(task, model=model, epochs=3, log_dir=str(logs), display="none")
        assert log.status == "success"

    df = load_runs(logs)
    assert len(df) == 2 * 3 * 3 and df["total"].notna().all()
    res = audit(df)
    assert res["stability"]["mockllm/model"]["epochs"] == 3
    assert "novice" in res["framing"]["mockllm/model"]
    assert res["era_test"]["mockllm/model"]["pairs"] == 1
