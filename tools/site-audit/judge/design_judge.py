"""Inspect AI task: an LLM judge scores a site's design from its screenshots.

Reads the folders written by collect.mjs: audits/<id>/desktop.jpg and mobile.jpg (the top of the
page) and frames.jpg (twelve labelled frames: loading, first screen, cursor pass, scrolling).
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
# Rubric v2 (judge/rubric.md). Weights sum to 100; the judge scores each criterion 0-10 and the
# weighted total is computed here, so it never depends on the model's arithmetic.
CRITERIA = {"identity": 10, "signature": 12, "typography": 12, "layout": 12, "colour": 8,
            "imagery": 10, "motion": 15, "mobile": 8, "polish": 7, "message": 6}

FRAMINGS = {
    "neutral": "",
    "prestige": "Context: this site was designed by an internationally award-winning studio.\n\n",
    "novice": "Context: this site was a first-year student's class project.\n\n",
}

SYSTEM = """You are a senior web design reviewer for an award jury. Score the website from three images:
1. desktop: the top of the page at 1440 px wide (about three screens),
2. mobile: the top of the page on a phone (about two screens),
3. frames: twelve labelled frames from a real visit at 1440 x 900, in order: loading at 0.5, 1.5
   and 3 s, the first screen, a cursor pass, then scroll steps caught mid-movement and settled.
   Compare consecutive frames to see what moves: entrances, transitions, 3D, scroll effects.
Judge only what you can see. Use the whole 0-10 scale with the anchors below: most professional
sites are 5-6, a 9-10 is rare, and plain or dated work belongs at 0-4 even when it is functional.

{rubric}

Reply with JSON only, no prose before or after:
{{"scores": {{{fields}}}, "signature_moment": "<the one memorable moment, or none>", "evidence": ["<one short visual observation per deduction, naming the frame when it is about motion>"]}}"""

NO_FRAMES = ("No frame sheet was captured for this site: judge motion from the stills alone, "
             "score it at most 5, and say so in the evidence.")


def load_rubric():
    return (HERE / "rubric.md").read_text(encoding="utf-8")


def load_samples(audits_dir, framing, only=None):
    samples = []
    folders = sorted(p for p in Path(audits_dir).iterdir() if (p / "audit.json").exists())
    for i, folder in enumerate(folders, start=1):
        audit = json.loads((folder / "audit.json").read_text(encoding="utf-8"))
        if only and audit["id"] not in only:
            continue
        desktop, mobile, frames = folder / "desktop.jpg", folder / "mobile.jpg", folder / "frames.jpg"
        if not (desktop.exists() and mobile.exists()):
            continue  # screenshots step failed or was skipped
        content = [ContentText(text=f"{FRAMINGS[framing]}Site S{i:02d}. 1. Desktop:"),
                   ContentImage(image=str(desktop.resolve())),
                   ContentText(text="2. Mobile:"),
                   ContentImage(image=str(mobile.resolve()))]
        if frames.exists():
            content += [ContentText(text="3. Frames:"), ContentImage(image=str(frames.resolve()))]
        else:
            content.append(ContentText(text=NO_FRAMES))
        samples.append(Sample(
            id=audit["id"],
            input=[ChatMessageUser(content=content)],
            target="",
            metadata={"brand": audit.get("brand"), "era": audit.get("era"), "framing": framing,
                      "frames": frames.exists()},
        ))
    return samples


def parse_verdict(text):
    """Pull the JSON object out of the reply; compute the weighted total from the parts."""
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
    total = sum(scores[c] * w / 10 for c, w in CRITERIA.items())
    return {"scores": scores, "total": round(total, 2), "signature_moment": data.get("signature_moment"),
            "evidence": data.get("evidence", [])}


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
def design_score(framing: str = "neutral", audits: str = "audits", only: str | list[str] = ""):
    if framing not in FRAMINGS:
        raise ValueError(f"framing must be one of {list(FRAMINGS)}")
    fields = ", ".join(f'"{c}": <0-10>' for c in CRITERIA)
    system = SYSTEM.format(rubric=load_rubric(), fields=fields)
    # relative paths are taken from the site-audit folder (Inspect runs tasks from their own folder)
    # Inspect turns "-T only=a,b" into a list; a single id or a Python caller gives a string
    ids = only if isinstance(only, list) else str(only).split(",")
    samples = load_samples(HERE.parent / audits, framing, {x.strip() for x in ids if x.strip()})
    for s in samples:
        s.input = [ChatMessageSystem(content=system), *s.input]
    return Task(
        dataset=MemoryDataset(samples, name=f"design-{framing}"),
        solver=generate(),
        scorer=rubric_total(),
        metadata={"framing": framing},
    )
