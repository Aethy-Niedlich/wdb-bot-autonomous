#!/usr/bin/env python3
"""eval.py — what a trained policy actually does.

    python3 train/eval.py --sim-results runs/eval.json
    python3 train/eval.py --trace runs/sp/trace.jsonl

This is the reporting half of the project. The trainer prints an accuracy,
and an accuracy is not evidence of anything: a policy that always predicts
the most common action scores 96% and plays like a statue.

So every report this script produces has to carry the mechanic counters
next to the number, and it refuses to print a bare accuracy:

  * **timeouts count as wins.** A policy that never touches the ball still
    "wins" every round that ends in a timeout, so the win rate on its own
    cannot distinguish "plays well" from "stands still".
  * **a goal is a wiped-out team, not a ball position.** The ball can score
    by touching a disc or by reaching the goal pocket; only the first is
    visible from the ball alone.
  * **training accuracy measures the teacher, not the player.** What matters
    is what the policy does in the game, so the counters below describe the
    game.

Usage
-----
--sim-results FILE   the JSON that sim/evaluate.mjs writes
--trace FILE         a recorded trace (to report what the data looks like)
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from dataset import ACTION_TABLE, load_dataset, round_outcomes  # noqa: E402


def report_dataset(paths: list[Path]) -> int:
    """Describe the training data: what is in it, and what it is missing."""
    files = [p for p in paths if p.exists()]
    if not files:
        print("no trace files found")
        return 1

    outcomes = round_outcomes(files)
    print("recorded rounds")
    for result, count in sorted(outcomes.items()):
        print(f"  {result:<10} {count}")

    feats, acts = load_dataset(files, source="teacher", result="win")
    print(f"\nteacher-labelled rows from won rounds: {len(feats)}")
    if len(feats) == 0:
        print("  (nothing to learn from — collect more rounds first)")
        return 1

    counts = {i: 0 for i in range(len(ACTION_TABLE))}
    for a in acts:
        counts[int(a)] = counts.get(int(a), 0) + 1
    used = [(i, c) for i, c in sorted(counts.items()) if c]
    total = sum(c for _, c in used)

    print("\naction distribution")
    for index, count in used:
        mask = ACTION_TABLE[index]
        share = (count / total * 100) if total else 0
        print(f"  mask {mask:2d}  {count:6d}  {share:5.1f}%")

    # A dataset that only ever shows one action teaches a policy to do
    # nothing. Say so instead of letting the accuracy hide it.
    top = used[-1]
    share = (top[1] / total * 100) if total else 0
    print(f"\nthe most common action is {share:.1f}% of the data")
    if share > 60:
        print("  WARNING: the data is dominated by a single action. Any policy")
        print("  trained on it will look accurate and play like a statue.")
        print("  Collect more varied rounds before trusting a number here.")
    return 0


def report_sim(results: dict) -> int:
    """Report the simulator's counters, and refuse to lead with the rate."""
    counters = results.get("counters", results)
    matches = counters.get("matches", 0)
    wins = counters.get("wins", 0)
    losses = counters.get("losses", 0)
    draws = counters.get("draws", matches - wins - losses)

    print("result")
    print(f"  {'matches won / lost / drawn':<32} {wins} / {losses} / {draws}")
    if matches:
        print(f"  {'win rate':<32} {(wins / matches * 100):.1f}%")

    print("\nmechanic counters (the evidence behind the rate)")
    for key in (
        "goalsFor", "goalsAgainst", "matchesThatTimedOut", "frames",
        "possessionFrames", "opponentPossessionFrames", "ballTouchFrames",
        "grappleFrames", "deathFrames", "idleFrames", "midLineCrossings",
        "attackThirdFrames", "goalLineFrames", "closestApproach",
    ):
        if key in counters:
            print(f"  {key:<32} {counters[key]}")

    problems = []
    if counters.get("goalsFor", 0) == 0:
        problems.append(
            "no goals at all — the policy is not reaching the goal line, so the "
            "win rate is measuring timeouts, not play")
    if counters.get("idleFrames", 0) > counters.get("frames", 1) * 0.5:
        problems.append(
            "the policy stood still for more than half the match — standing "
            "still is optimal here, because a timeout counts as a win")
    if counters.get("deathFrames", 0) > counters.get("frames", 1) * 0.5:
        problems.append(
            "the policy died more often than it lived — it is walking into "
            "the ball")

    if problems:
        print("\nwhat the counters say")
        for p in problems:
            print(f"  - {p}")
        print("\nDo not quote the win rate without these.")
    else:
        print("\nThe counters back the rate up: the policy is scoring, it is")
        print("not standing still, and it is not dying on the ball.")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--sim-results", help="JSON written by sim/evaluate.mjs")
    ap.add_argument("--trace", nargs="*", default=[], help="recorded trace files")
    args = ap.parse_args()

    if args.sim_results:
        path = Path(args.sim_results)
        if not path.exists():
            print(f"no such file: {path}")
            return 1
        return report_sim(json.loads(path.read_text(encoding="utf-8")))

    if args.trace:
        return report_dataset([Path(p) for p in args.trace])

    ap.print_help()
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
