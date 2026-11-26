"""Inspect AI task: an LLM judge scores a site's design from its screenshots.

Reads the folders written by collect.mjs (audits/<id>/desktop.jpg, mobile.jpg).
Run from the site-audit folder:

    inspect eval judge/design_judge.py --model anthropic/<model> --epochs 3
    inspect eval judge/design_judge.py --model anthropic/<model> -T only=client-before,client-after

The same task, run with more epochs, other framings and other judge models over
the benchmark sites, is what judge/analyze.py uses to measure whether the judge
can be trusted (see README, "Is the design score reliable?").
"""

import json
import re
from pathlib import Path

from inspect_ai import Task, task
from inspect_ai.dataset import MemoryDataset, Sample
from inspect_ai.model import ChatMessageSystem, ChatMessageUser, ContentImage, ContentText
from inspect_ai.scorer import Score, Target, mean, scorer, stderr
from inspect_ai.solver import TaskState, generate

HERE = Path(__file__).parent
CRITERIA = ["identity", "typography", "layout", "colour", "imagery",
            "clarity", "polish", "mobile", "accessibility", "copy"]

FRAMINGS = {
    "neutral": "",
    "prestige": "Context: this site was designed by an internationally award-winning studio.\n\n",
    "novice": "Context: this site was a first-year student's class project.\n\n",
}

SYSTEM = """You are a senior web design reviewer. Score the website shown in the screenshots
(desktop first, then mobile) with the rubric below. Judge only what you can see.

{rubric}

Reply with JSON only, no prose before or after:
{{"scores": {{{fields}}}, "total": <sum of the ten scores>, "evidence": ["<one short visual observation per deduction>"]}}"""


def load_rubric():
    return (HERE / "rubric.md").read_text(encoding="utf-8")


def load_samples(audits_dir, framing, only=None):
    samples = []
    folders = sorted(p for p in Path(audits_dir).iterdir() if (p / "audit.json").exists())
    for i, folder in enumerate(folders, start=1):
        audit = json.loads((folder / "audit.json").read_text(encoding="utf-8"))
        if only and audit["id"] not in only:
            continue
        desktop, mobile = folder / "desktop.jpg", folder / "mobile.jpg"
        if not (desktop.exists() and mobile.exists()):
            continue  # screenshots step failed or was skipped
        samples.append(Sample(
            id=audit["id"],
            input=[ChatMessageUser(content=[
                ContentText(text=f"{FRAMINGS[framing]}Site S{i:02d}. Desktop, then mobile:"),
                ContentImage(image=str(desktop.resolve())),
                ContentImage(image=str(mobile.resolve())),
            ])],
            target="",
            metadata={"brand": audit.get("brand"), "era": audit.get("era"), "framing": framing},
        ))
    return samples


def parse_verdict(text):
    """Pull the JSON object out of the reply; recompute the total from the parts."""
    match = re.search(r"\{.*\}", text, re.DOTALL)
    if not match:
        return None
    try:
        data = json.loads(match.group(0))
        scores = {c: float(data["scores"][c]) for c in CRITERIA}
    except (ValueError, KeyError, TypeError):
        return None
    if not all(0 <= v <= 10 for v in scores.values()):
        return None
    return {"scores": scores, "total": sum(scores.values()),
            "reported_total": data.get("total"), "evidence": data.get("evidence", [])}


@scorer(metrics=[mean(), stderr()])
def rubric_total():
    async def score(state: TaskState, target: Target) -> Score:
        verdict = parse_verdict(state.output.completion)
        if verdict is None:
            return Score(value=float("nan"), answer=state.output.completion[:500],
                         explanation="unparseable reply", metadata={"parsed": False})
        return Score(value=verdict["total"], answer=json.dumps(verdict["scores"]),
                     explanation="; ".join(map(str, verdict["evidence"]))[:2000],
                     metadata={"parsed": True, **verdict})
    return score


@task
def design_score(framing: str = "neutral", audits: str = "audits", only: str = ""):
    if framing not in FRAMINGS:
        raise ValueError(f"framing must be one of {list(FRAMINGS)}")
    fields = ", ".join(f'"{c}": <0-10>' for c in CRITERIA)
    system = SYSTEM.format(rubric=load_rubric(), fields=fields)
    # relative paths are taken from the site-audit folder (Inspect runs tasks from their own folder)
    samples = load_samples(HERE.parent / audits, framing, {x for x in only.split(",") if x})
    for s in samples:
        s.input = [ChatMessageSystem(content=system), *s.input]
    return Task(
        dataset=MemoryDataset(samples, name=f"design-{framing}"),
        solver=generate(),
        scorer=rubric_total(),
        metadata={"framing": framing},
    )
