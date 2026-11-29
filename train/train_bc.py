#!/usr/bin/env python3
"""train_bc.py — behaviour cloning: learn the expert's play.

The expert controller in bot/src/30-expert.js plays reasonably but rigidly.
This script imitates it: the network sees the same 16 mirrored features the
bot sees and has to predict the control mask the expert used.  Once the
policy matches the expert, self-play data (produced by the policy itself)
can be filtered and used for the next round of training, which is how the
bot keeps improving.

The result is written to models/policy.json, a plain JSON file with base64
float32 weights — small enough to live in the repository and to be loaded by
the in-page bot (bot/src/40-policy.js) without any build step.

Usage:
    python3 train/train_bc.py --data runs/latest/trace.jsonl --out models/policy.json
"""
from __future__ import annotations

import argparse
import base64
import json
import math
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from dataset import (ACTION_TABLE, balance_report, iter_records, load_dataset,  # noqa: E402
                     round_outcomes)

REPO_ROOT = Path(__file__).resolve().parent.parent


def build_mlp(in_dim: int, hidden: int, out_dim: int, seed: int = 7) -> list[np.ndarray]:
    """A small tanh MLP: in -> hidden -> hidden -> out."""
    rng = np.random.default_rng(seed)
    layers = []
    dims = [in_dim, hidden, hidden, out_dim]
    for i in range(len(dims) - 1):
        fan_in, fan_out = dims[i], dims[i + 1]
        scale = math.sqrt(2.0 / fan_in)          # He initialisation for tanh
        w = rng.normal(0.0, scale, size=(fan_out, fan_in)).astype(np.float32)
        b = np.zeros(fan_out, dtype=np.float32)
        layers.append(w)
        layers.append(b)
    return layers


def forward(layers: list[np.ndarray], x: np.ndarray) -> np.ndarray:
    """Forward pass; the output layer is linear (logits)."""
    vec = x
    for i in range(0, len(layers), 2):
        w, b = layers[i], layers[i + 1]
        vec = vec @ w.T + b
        if i + 2 < len(layers):        # hidden layers are tanh
            vec = np.tanh(vec)
    return vec


def class_weights(actions: np.ndarray) -> np.ndarray:
    """Inverse frequency weights.

    Behaviour cloning data is heavily skewed: the expert spends most of its
    time walking (left/right) and only rarely grabs the ball. Without
    weighting, the network learns the majority class and never grapples at
    all - which looks like a 85% accurate model that does nothing useful.
    """
    counts = np.bincount(actions, minlength=len(ACTION_TABLE)).astype(np.float64)
    weights = np.zeros_like(counts)
    present = counts > 0
    weights[present] = counts.sum() / (present.sum() * counts[present])
    return weights


def train(
    features: np.ndarray,
    actions: np.ndarray,
    hidden: int = 64,
    epochs: int = 60,
    lr: float = 3e-3,
    batch: int = 256,
    seed: int = 7,
) -> tuple[list[np.ndarray], float, list[float]]:
    rng = np.random.default_rng(seed)
    layers = build_mlp(features.shape[1], hidden, len(ACTION_TABLE), seed)
    n_layers = len(layers) // 2
    n = len(features)
    history: list[float] = []
    last_loss = 0.0
    weights = class_weights(actions)
    sample_weights = weights[actions]

    for epoch in range(epochs):
        order = rng.permutation(n)
        total = 0.0
        seen = 0
        for start in range(0, n, batch):
            idx = order[start:start + batch]
            x = features[idx]
            y = actions[idx]

            # forward, keeping the activations of every layer
            activations = [x]
            vec = x
            for layer in range(n_layers):
                w, b = layers[layer * 2], layers[layer * 2 + 1]
                vec = vec @ w.T + b
                if layer + 1 < n_layers:
                    vec = np.tanh(vec)
                activations.append(vec)

            logits = activations[-1]
            shifted = logits - logits.max(axis=1, keepdims=True)
            probs = np.exp(shifted)
            probs /= probs.sum(axis=1, keepdims=True)
            onehot = np.zeros_like(probs)
            onehot[np.arange(len(y)), y] = 1.0

            per_sample = -np.log(np.clip(probs[np.arange(len(y)), y], 1e-9, None))
            loss = float((per_sample * sample_weights[idx]).mean())
            total += float(loss) * len(y)
            seen += len(y)

            # backward: grad is dL/d(logits)
            grad = (probs - onehot) * (sample_weights[idx] / len(y))[:, None]
            for layer in range(n_layers - 1, -1, -1):
                w = layers[layer * 2]
                # the weights are stored as (out, in) to match the JS reader
                grad_w = grad.T @ activations[layer]
                grad_b = grad.sum(axis=0)
                if layer > 0:
                    # the input of this layer is the tanh output of the previous one
                    grad = (grad @ w) * (1.0 - activations[layer] ** 2)
                layers[layer * 2] -= lr * grad_w
                layers[layer * 2 + 1] -= lr * grad_b

        last_loss = total / max(1, seen)
        history.append(last_loss)
        if epoch % 10 == 0 or epoch == epochs - 1:
            print(f"epoch {epoch:3d}  loss {last_loss:.4f}")
    return layers, last_loss, history


def export(layers: list[np.ndarray], features: np.ndarray, actions: np.ndarray,
           steps: int, hidden: int) -> dict:
    dims = [features.shape[1]] + [hidden] * (len(layers) // 2 - 1) + [len(ACTION_TABLE)]
    out_layers = []
    for i in range(0, len(layers), 2):
        w, b = layers[i], layers[i + 1]
        out_layers.append({
            "in": dims[i // 2],
            "out": dims[i // 2 + 1],
            "w": base64.b64encode(np.ascontiguousarray(w, dtype=np.float32).tobytes()).decode(),
            "b": base64.b64encode(np.ascontiguousarray(b, dtype=np.float32).tobytes()).decode(),
        })
    return {
        "format": "wdb-policy/1",
        "obsSize": int(features.shape[1]),
        "actions": list(ACTION_TABLE),
        "activation": "tanh",
        "steps": int(steps),
        "samples": int(len(features)),
        "finalLoss": round(float(0.0), 6),
        "layers": out_layers,
    }


def resolve_trace_files(paths: list[str]) -> list[Path]:
    """Turn the --data arguments into a list of trace files.

    An argument may be a directory (the usual case: `data/traces`) or a
    single file. Directories are searched for *.jsonl.
    """
    files: list[Path] = []
    for raw in paths:
        path = Path(raw)
        if path.is_dir():
            files.extend(sorted(path.rglob("*.jsonl")))
        elif path.is_file():
            files.append(path)
    return files


def main() -> int:
    parser = argparse.ArgumentParser(description="Behaviour cloning for the WDB bot")
    parser.add_argument("--data", nargs="*", default=None, help="trace files (default: runs/*/trace.jsonl)")
    parser.add_argument("--out", default=str(REPO_ROOT / "models" / "policy.json"))
    parser.add_argument("--source", default="teacher",
                        help="comma separated behaviour sources to train on "
                             "(expert, teacher, policy, any). The default is "
                             "'teacher': the rows the expert labelled, which is "
                             "what the DAgger loop needs. 'any' also picks up "
                             "the policy imitating itself")
    parser.add_argument("--result", default="auto",
                        help="comma separated round outcomes to train on "
                             "(win, loss, unknown, any). The default 'auto' "
                             "prefers the rounds we won and falls back to every "
                             "round when there are not enough of them")
    parser.add_argument("--hidden", type=int, default=64)
    parser.add_argument("--epochs", type=int, default=120)
    parser.add_argument("--lr", type=float, default=3e-3)
    parser.add_argument("--seed", type=int, default=7)
    parser.add_argument("--min-samples", type=int, default=200)
    parser.add_argument("--allow-small", action="store_true",
                        help="warn instead of failing when there is too little data")
    args = parser.parse_args()

    raw_paths = args.data if args.data else [str(REPO_ROOT / "runs")]
    files = resolve_trace_files(raw_paths)
    if not files:
        # Nothing collected yet is a normal state for a fresh repository, not
        # an error: the play workflow fills data/traces/ over time.
        print(f"no trace files under {', '.join(raw_paths)} yet — nothing to train on")
        return 0
    print(f"using {len(files)} trace file(s)")

    sources = None if args.source == "any" else [s.strip() for s in args.source.split(",") if s.strip()]
    results = None if args.result == "any" else [r.strip() for r in args.result.split(",") if r.strip()]

    # 'auto' is the outcome-filtered DAgger default: learn from the rounds we
    # won, but do not throw the data away when there are not any yet.
    auto_results = args.result == "auto"
    if auto_results:
        results = ["win"]

    features, actions = load_dataset(files, source=sources, result=results)
    if auto_results and len(features) < args.min_samples:
        fallback, actions = load_dataset(files, source=sources, result=None)
        if len(fallback) > len(features):
            print(f"only {len(features)} samples from won rounds — "
                  f"falling back to all {len(fallback)} samples")
            features, actions = fallback, actions
            results = None
    print(f"{len(features)} samples from {len(files)} trace file(s), source={args.source}, "
          f"result={args.result}")

    outcomes = round_outcomes(files)
    if outcomes:
        print("  round outcomes:", outcomes)

    # show how much of the data came from each behaviour
    mix: dict[str, int] = {}
    taught = 0
    for path in files:
        for rec in iter_records([path]):
            if rec.get("type") in ("meta", "round"):
                continue
            mix[rec.get("src", "?")] = mix.get(rec.get("src", "?"), 0) + 1
            if rec.get("x") is not None:
                taught += 1
    print("  behaviour mix:", mix)
    print(f"  teacher labels available: {taught} row(s)")
    if len(features) < args.min_samples:
        message = (f"not enough samples ({len(features)} < {args.min_samples}); "
                   f"collect more play time")
        if args.allow_small:
            print(f"warning: {message} — keeping the existing policy")
            return 0
        print(message, file=sys.stderr)
        return 1

    report = balance_report(features, actions)
    print("action histogram:", report[:8], "..." if len(report) > 8 else "")

    layers, loss, _ = train(
        features, actions, hidden=args.hidden, epochs=args.epochs, lr=args.lr, seed=args.seed
    )

    # accuracy on the training set (a sanity check, not a benchmark)
    preds = forward(layers, features).argmax(axis=1)
    accuracy = float((preds == actions).mean())
    print(f"train accuracy: {accuracy:.3f}  final loss: {loss:.4f}")
    print("per action (index, mask, used, predicted):")
    for index in range(len(ACTION_TABLE)):
        used = int((actions == index).sum())
        if not used:
            continue
        predicted = int((preds == index).sum())
        hit = int(((preds == index) & (actions == index)).sum())
        print(f"   {index:2d}  mask {ACTION_TABLE[index]:2d}   used {used:4d}   predicted {predicted:4d}   correct {hit:4d}")

    doc = export(layers, features, actions, steps=len(features), hidden=args.hidden)
    doc["finalLoss"] = round(loss, 6)
    doc["accuracy"] = round(accuracy, 4)

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(doc, indent=1) + "\n", encoding="utf-8")
    print("wrote", out, f"({out.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
