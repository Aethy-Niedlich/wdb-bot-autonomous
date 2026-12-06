#!/usr/bin/env python3
"""dataset.py — turn recorded traces into a training set.

The bot writes one JSON object per decision (see bot/src/60-recorder.js):

    {"n": 12, "t": 511.2, "f": [16 floats], "a": 37, "src": "expert",
     "why": "chase the ball", "s": {...}}

`f` is the mirrored feature vector the bot saw and `a` the control mask it
applied.  We keep the pairs produced by a single source (expert *or* policy)
so that a dataset is never a mixture of two different behaviours.

The action space is the 36 legal combinations of
    [nothing | left | right] x [nothing | up | down] x [nothing | heavy | grapple]
plus the nine [heavy + grapple] combinations.  The last nine matter: heavy is
the super-jump modifier and the super jump needs the grapple as well, so a
table without heavy+grapple cannot express the strongest move in the game.
Any mask outside that set (a human holding left and right at once, say) is
normalised to its closest member.
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Iterable, Iterator

import numpy as np

LEFT, RIGHT, UP, DOWN, HEAVY, GRAPPLE = 1, 2, 4, 8, 16, 32

#: The canonical action table: 36 masks, ordered [h][v][m] then [h][v][both].
ACTION_TABLE: list[int] = [
    h | v | m
    for h in (0, LEFT, RIGHT)
    for v in (0, UP, DOWN)
    for m in (0, HEAVY, GRAPPLE)
] + [
    h | v | HEAVY | GRAPPLE
    for h in (0, LEFT, RIGHT)
    for v in (0, UP, DOWN)
]

#: Masks that are illegal in the game are folded onto their nearest legal one.
_MASK_TO_ACTION: dict[int, int] = {mask: i for i, mask in enumerate(ACTION_TABLE)}


def normalise_mask(mask: int) -> int:
    """Fold a raw control mask onto the canonical action table."""
    mask = int(mask) & 0x3F
    if mask & LEFT and mask & RIGHT:
        mask &= ~LEFT & ~RIGHT
    if mask & UP and mask & DOWN:
        mask &= ~UP & ~DOWN
    # heavy+grapple is *not* collapsed: it is the super jump.
    return _MASK_TO_ACTION.get(mask, _MASK_TO_ACTION[0])


def iter_records(paths: Iterable[Path]) -> Iterator[dict]:
    """Yield the parsed records of every trace file."""
    for path in paths:
        if not path.is_file():
            continue
        with open(path, "r", encoding="utf-8") as handle:
            for line in handle:
                line = line.strip()
                if not line:
                    continue
                try:
                    yield json.loads(line)
                except json.JSONDecodeError:
                    continue


def load_dataset(
    paths: Iterable[Path],
    source: str | list[str] | tuple[str, ...] | None = ("expert", "policy"),
    min_obs: int = 16,
    require_ball: bool = True,
    result: str | list[str] | tuple[str, ...] | None = None,
) -> tuple[np.ndarray, np.ndarray]:
    """Return (features, actions) for the requested behaviour source(s).

    `source` may be a single name, a list of names, or None for "everything".
    The default is both the expert demonstrations *and* the policy's own
    recordings.

    The two sources are kept apart, because they carry different labels:

      * **expert** — the rule-based teacher. The label is the action the
        teacher would take (`x` in the trace). When the teacher was the one
        driving, the trace has no `x` and the applied action is the label.
      * **teacher** — only the rows that carry an explicit teacher label
        (`x`). This is the strict DAgger set: the states the policy visited,
        labelled by the teacher. Legacy traces without `x` are left out.
      * **policy** — the student imitating itself. The label is the action
        the policy applied (`a`).

    A trace written by a policy that was being taught carries both: it has an
    `x` (the teacher's answer) and an `a` (what the policy did). Such a row
    belongs to the *expert* set only — the teacher's answer is the label we
    want to learn, and counting the policy's own action as well would put two
    different labels on the same state.

    `result` filters by how the round ended ("win", "loss", "unknown"), which
    is what makes outcome-filtered self-improvement possible: training only
    on the rounds that were won.

    `require_ball` drops the rows recorded before the round actually started:
    in the lobby the physics world exists but there is no ball, so those rows
    would teach the policy to stand still.
    """
    if source is None:
        wanted = None
    elif isinstance(source, str):
        wanted = {source} if source != "any" else None
    else:
        wanted = set(source)
        # 'any' can also arrive inside a list ("expert,any").
        if "any" in wanted:
            wanted = None

    if result is None:
        wanted_results = None
    elif isinstance(result, str):
        wanted_results = {result} if result != "any" else None
    else:
        wanted_results = set(result)

    features: list[np.ndarray] = []
    actions: list[int] = []

    for path in paths:
        path = Path(path)
        if not path.is_file():
            continue
        records = list(iter_records([path]))

        # The outcome of every round in this file. The round ids restart with
        # every session, so the map is built per file.
        round_results: dict[int, str] = {}
        for rec in records:
            if rec.get("type") == "round":
                round_results[rec.get("round", -1)] = rec.get("result", "unknown")

        for rec in records:
            if rec.get("type") in ("meta", "round"):
                continue

            # Which label does this row belong to?
            teacher = rec.get("x")
            has_teacher_label = teacher is not None
            if teacher is None:
                # No teacher label: the row is either the teacher's own
                # demonstration or the policy imitating itself.
                teacher = rec.get("a")
                label_source = "expert" if rec.get("src") == "expert" else "policy"
            else:
                label_source = "expert"

            if wanted is not None:
                # A row with a teacher label belongs to the 'expert' set and
                # to the stricter 'teacher' set; a row without one only
                # belongs to the set its own behaviour came from.
                belongs = False
                if label_source == "expert":
                    belongs = ("expert" in wanted) or (has_teacher_label and "teacher" in wanted)
                else:
                    belongs = "policy" in wanted
                if not belongs:
                    continue
            if wanted_results is not None:
                outcome = round_results.get(rec.get("r"))
                if outcome not in wanted_results:
                    continue
            feats = rec.get("f")
            if not isinstance(feats, list) or len(feats) < min_obs:
                continue
            vector = np.asarray(feats[:min_obs], dtype=np.float32)
            if not np.all(np.isfinite(vector)):
                continue
            features.append(vector)
            actions.append(normalise_mask(teacher))

    if not features:
        return np.zeros((0, min_obs), dtype=np.float32), np.zeros((0,), dtype=np.int64)
    return np.stack(features), np.asarray(actions, dtype=np.int64)


def round_outcomes(paths: Iterable[Path]) -> dict[str, int]:
    """Count how each round ended across the given files."""
    counts: dict[str, int] = {}
    for path in paths:
        for rec in iter_records([path]):
            if rec.get("type") != "round":
                continue
            result = rec.get("result", "unknown")
            counts[result] = counts.get(result, 0) + 1
    return counts


def balance_report(features: np.ndarray, actions: np.ndarray) -> list[tuple[int, int]]:
    """Count how often each action was used (used to spot a degenerate dataset)."""
    counts = np.bincount(actions, minlength=len(ACTION_TABLE))
    return [(i, int(c)) for i, c in enumerate(counts) if c]


if __name__ == "__main__":
    import sys

    files = [Path(p) for p in sys.argv[1:]] or sorted(Path("runs").rglob("trace.jsonl"))
    feats, acts = load_dataset(files)
    print(f"{len(feats)} samples from {len(files)} file(s)")
    for index, count in balance_report(feats, acts):
        mask = ACTION_TABLE[index]
        print(f"  action {index:2d} mask {mask:2d}: {count}")
