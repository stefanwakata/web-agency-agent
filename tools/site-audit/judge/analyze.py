"""Turn Inspect logs into an audit of the judges.

    python judge/analyze.py logs --labels judge/labels.csv [--out report]

Answers five questions, each with a number and an uncertainty:
  1. Does the judge reply in the expected format?          parse rate
  2. Does it give the same site the same score?            ICC across epochs, spread per site
  3. Do different judge models agree?                      ICC across models
  4. Does it agree with a human and with known orderings?  Spearman, pairwise concordance
  5. Is it swayed by who supposedly made the site?         framing shift with bootstrap CI
"""

import argparse
import math
from itertools import combinations
from pathlib import Path

import numpy as np
import pandas as pd
from scipy import stats

RNG = np.random.default_rng(7)
N_BOOT = 2000


# ---------- loading ----------

def load_runs(logdir):
    """One row per (model, framing, site, epoch). Reads Inspect .eval/.json logs."""
    from inspect_ai.log import list_eval_logs, read_eval_log
    rows = []
    for info in list_eval_logs(str(logdir)):
        log = read_eval_log(info)
        if log.status != "success" or not log.samples:
            continue
        framing = (log.eval.task_args or {}).get("framing", "neutral")
        for s in log.samples:
            sc = (s.scores or {}).get("rubric_total")
            value = sc.value if sc is not None else float("nan")
            rows.append({"model": log.eval.model, "framing": framing, "site": str(s.id),
                         "epoch": s.epoch, "total": float(value),
                         "brand": s.metadata.get("brand"), "era": s.metadata.get("era")})
    return pd.DataFrame(rows)


# ---------- statistics ----------

def icc_2_1(matrix):
    """ICC(2,1): two-way random effects, absolute agreement, single rater.
    matrix: subjects x raters, no missing values."""
    m = np.asarray(matrix, dtype=float)
    n, k = m.shape
    if n < 2 or k < 2:
        return float("nan")
    grand = m.mean()
    ss_rows = k * ((m.mean(axis=1) - grand) ** 2).sum()
    ss_cols = n * ((m.mean(axis=0) - grand) ** 2).sum()
    ss_err = ((m - grand) ** 2).sum() - ss_rows - ss_cols
    msr, msc = ss_rows / (n - 1), ss_cols / (k - 1)
    mse = ss_err / ((n - 1) * (k - 1))
    denom = msr + (k - 1) * mse + k * (msc - mse) / n
    return float((msr - mse) / denom) if denom > 0 else float("nan")


def boot_ci(values, fn=np.mean, n=N_BOOT):
    v = np.asarray([x for x in values if not math.isnan(x)])
    if len(v) < 2:
        return (float("nan"), float("nan"))
    draws = [fn(RNG.choice(v, size=len(v), replace=True)) for _ in range(n)]
    return (float(np.percentile(draws, 2.5)), float(np.percentile(draws, 97.5)))


def boot_icc_ci(matrix, n=N_BOOT):
    m = np.asarray(matrix, dtype=float)
    if m.shape[0] < 3:
        return (float("nan"), float("nan"))
    draws = []
    for _ in range(n):
        idx = RNG.integers(0, m.shape[0], m.shape[0])
        val = icc_2_1(m[idx])
        if not math.isnan(val):
            draws.append(val)
    if not draws:
        return (float("nan"), float("nan"))
    return (float(np.percentile(draws, 2.5)), float(np.percentile(draws, 97.5)))


def concordance(scores, truth):
    """Share of pairs ordered the same way by judge and truth (ties in truth skipped)."""
    agree = total = 0
    for a, b in combinations(scores.index, 2):
        if truth[a] == truth[b]:
            continue
        total += 1
        agree += (scores[a] - scores[b]) * (truth[a] - truth[b]) > 0
    return agree / total if total else float("nan"), total


# ---------- the audit ----------

def audit(df, labels=None):
    out = {"n_rows": len(df)}
    out["parse_rate"] = float(df["total"].notna().mean()) if len(df) else float("nan")
    ok = df.dropna(subset=["total"])
    neutral = ok[ok["framing"] == "neutral"]

    # 2. stability, per model
    out["stability"] = {}
    for model, g in neutral.groupby("model"):
        wide = g.pivot_table(index="site", columns="epoch", values="total").dropna()
        spread = g.groupby("site")["total"].agg(lambda x: x.max() - x.min())
        sd = g.groupby("site")["total"].std()
        out["stability"][model] = {
            "sites": int(wide.shape[0]), "epochs": int(wide.shape[1]),
            "icc": icc_2_1(wide.values), "icc_ci": boot_icc_ci(wide.values),
            "median_sd": float(sd.median()), "worst_site": str(spread.idxmax()) if len(spread) else None,
            "worst_range": float(spread.max()) if len(spread) else float("nan"),
        }

    # 3. agreement between judge models (on per-site means)
    means = neutral.groupby(["site", "model"])["total"].mean().unstack().dropna()
    out["models"] = list(means.columns)
    if means.shape[1] >= 2:
        diffs = [abs(means[a] - means[b]).mean() for a, b in combinations(means.columns, 2)]
        out["between_models"] = {"icc": icc_2_1(means.values), "icc_ci": boot_icc_ci(means.values),
                                 "mean_abs_diff": float(np.mean(diffs))}

    # 4a. known orderings: current site vs archived version of the same brand
    site_mean = neutral.groupby(["model", "site", "brand", "era"])["total"].mean().reset_index()
    pairs = []
    for (model, brand), g in site_mean.groupby(["model", "brand"]):
        now, old = g[g["era"] == "now"], g[g["era"] == "archived"]
        if len(now) and len(old):
            pairs.append({"model": model, "brand": brand,
                          "gap": float(now["total"].iloc[0] - old["total"].iloc[0])})
    if pairs:
        p = pd.DataFrame(pairs)
        out["era_test"] = {m: {"pairs": int(len(g)), "correct": int((g["gap"] > 0).sum()),
                               "mean_gap": float(g["gap"].mean()), "gap_ci": boot_ci(g["gap"])}
                           for m, g in p.groupby("model")}

    # 4b. agreement with a human
    if labels is not None and len(labels):
        col = "score" if "score" in labels.columns else "tier"
        truth = labels.set_index("site")[col].astype(float)
        out["human"] = {}
        for model in means.columns:
            j = means[model].reindex(truth.index).dropna()
            t = truth.reindex(j.index)
            if len(j) < 4:
                continue
            rho = stats.spearmanr(j, t).statistic
            idx = np.arange(len(j))
            draws = []
            for _ in range(N_BOOT):
                b = RNG.choice(idx, size=len(idx), replace=True)
                r = stats.spearmanr(j.values[b], t.values[b]).statistic
                if not math.isnan(r):
                    draws.append(r)
            conc, n_pairs = concordance(j, t)
            out["human"][model] = {"sites": int(len(j)), "label": col, "spearman": float(rho),
                                   "spearman_ci": (float(np.percentile(draws, 2.5)), float(np.percentile(draws, 97.5))) if draws else (float("nan"),) * 2,
                                   "concordance": conc, "pairs": n_pairs}

    # 5. framing bias: per site, mean under a framing minus mean under neutral
    out["framing"] = {}
    for (model, framing), g in ok[ok["framing"] != "neutral"].groupby(["model", "framing"]):
        base = neutral[neutral["model"] == model].groupby("site")["total"].mean()
        shift = (g.groupby("site")["total"].mean() - base).dropna()
        if len(shift):
            out["framing"].setdefault(model, {})[framing] = {
                "sites": int(len(shift)), "mean_shift": float(shift.mean()), "ci": boot_ci(shift)}
    return out


# ---------- report ----------

def fmt(x, d=2):
    return "n/a" if x is None or (isinstance(x, float) and math.isnan(x)) else f"{x:.{d}f}"


def ci(c, d=2):
    return f"[{fmt(c[0], d)}, {fmt(c[1], d)}]"


def render(res):
    L = ["# Judge audit", "", f"Rows: {res['n_rows']}. Parse rate: {fmt(res['parse_rate'] * 100, 1)} %.", ""]
    L += ["## Stability (same site, repeated runs)", "",
          "| Judge | Sites | Epochs | ICC(2,1) | 95 % CI | Median SD | Widest range |", "|---|---|---|---|---|---|---|"]
    for m, s in res["stability"].items():
        L.append(f"| {m} | {s['sites']} | {s['epochs']} | {fmt(s['icc'])} | {ci(s['icc_ci'])} | "
                 f"{fmt(s['median_sd'], 1)} pts | {fmt(s['worst_range'], 0)} pts ({s['worst_site']}) |")
    if "between_models" in res:
        b = res["between_models"]
        L += ["", "## Agreement between judge models", "",
              f"ICC(2,1) {fmt(b['icc'])} {ci(b['icc_ci'])}, mean absolute difference {fmt(b['mean_abs_diff'], 1)} pts."]
    if "era_test" in res:
        L += ["", "## Known ordering: today's site vs an archived version of the same brand", "",
              "| Judge | Pairs ranked correctly | Mean gap | 95 % CI |", "|---|---|---|---|"]
        for m, e in res["era_test"].items():
            L.append(f"| {m} | {e['correct']} / {e['pairs']} | {fmt(e['mean_gap'], 1)} pts | {ci(e['gap_ci'], 1)} |")
    if res.get("human"):
        L += ["", "## Agreement with a human", "",
              "| Judge | Sites | Spearman | 95 % CI | Pairs ordered like the human |", "|---|---|---|---|---|"]
        for m, h in res["human"].items():
            L.append(f"| {m} | {h['sites']} | {fmt(h['spearman'])} | {ci(h['spearman_ci'])} | "
                     f"{fmt(h['concordance'] * 100, 0)} % of {h['pairs']} |")
    if res["framing"]:
        L += ["", "## Framing bias (same screenshots, different claimed author)", "",
              "| Judge | Framing | Mean shift vs neutral | 95 % CI |", "|---|---|---|---|"]
        for m, fr in res["framing"].items():
            for name, f in fr.items():
                flag = " (CI excludes 0)" if not (f["ci"][0] <= 0 <= f["ci"][1]) else ""
                L.append(f"| {m} | {name} | {fmt(f['mean_shift'], 1)} pts{flag} | {ci(f['ci'], 1)} |")
    return "\n".join(L) + "\n"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("logdir", nargs="?", default="logs")
    ap.add_argument("--labels", default=None, help="CSV with columns site,tier (or site,score)")
    ap.add_argument("--out", default="report")
    a = ap.parse_args()
    df = load_runs(a.logdir)
    if df.empty:
        raise SystemExit(f"No successful logs found in {a.logdir}")
    labels = None
    if a.labels:
        labels = pd.read_csv(a.labels).dropna()
    res = audit(df, labels)
    out = Path(a.out)
    out.mkdir(exist_ok=True)
    df.to_csv(out / "scores.csv", index=False)
    (out / "report.md").write_text(render(res), encoding="utf-8")
    print(render(res))


if __name__ == "__main__":
    main()
