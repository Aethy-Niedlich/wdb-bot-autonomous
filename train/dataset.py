#!/usr/bin/env python3
"""dataset.py — turn recorded traces into a training set.

The bot writes one JSON object per decision (see bot/src/60-recorder.js):

    {"n": 12, "t": 511.2, "f": [16 floats], "a": 37, "src": "expert",
     "why": "chase the ball", "s": {...}}

`f` is the mirrored feature vector the bot saw and `a` the control mask it
applied.  We keep the pairs produced by a single source (expert *or* policy)
so that a dataset is never a mixture of two different behaviours.

The action space is the 27 clean combinations of
    [nothing | left | right] x [nothing | up | down] x [nothing | heavy | grapple]
which is exactly what the game accepts.  Any mask outside that set (a human
holding left and right at once, say) is normalised to its closest member.
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Iterable, Iterator

import numpy as np

LEFT, RIGHT, UP, DOWN, HEAVY, GRAPPLE = 1, 2, 4, 8, 16, 32

#: The canonical action table: 27 masks, ordered [h][v][m].
ACTION_TABLE: list[int] = [
    h | v | m
    for h in (0, LEFT, RIGHT)
    for v in (0, UP, DOWN)
    for m in (0, HEAVY, GRAPPLE)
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
    if mask & HEAVY and mask & GRAPPLE:
        mask &= ~HEAVY
    return _MASK_TO_ACTION.get(mask, _MASK_TO_ACTION[0])


def iter_records(paths: Iterable[Path]) -> Iterator[dict]:
    """Yield the parsed records of every trace file."""
    for path in paths:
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
    source: str | None = "expert",
    min_obs: int = 16,
    require_ball: bool = True,
) -> tuple[np.ndarray, np.ndarray]:
    """Return (features, actions) for the requested behaviour source.

    `require_ball` drops the rows recorded before the round actually started:
    in the lobby the physics world exists but there is no ball, so those rows
    would teach the policy to stand still.
    """
    features: list[np.ndarray] = []
    actions: list[int] = []
    for rec in iter_records(paths):
        if rec.get("type") == "meta":
            continue
        if source is not None and rec.get("src") != source:
            continue
        if require_ball:
            state = rec.get("s") or {}
            if state.get("bx") is None:
                continue
        feats = rec.get("f")
        if not isinstance(feats, list) or len(feats) < min_obs:
            continue
        vector = np.asarray(feats[:min_obs], dtype=np.float32)
        if not np.all(np.isfinite(vector)):
            continue
        features.append(vector)
        actions.append(normalise_mask(rec.get("a", 0)))
    if not features:
        return np.zeros((0, min_obs), dtype=np.float32), np.zeros((0,), dtype=np.int64)
    return np.stack(features), np.asarray(actions, dtype=np.int64)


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
