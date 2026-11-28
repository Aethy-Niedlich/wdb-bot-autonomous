/**
 * The trainer has to cope with a directory of traces: the workflow passes
 * `data/traces`, which is a folder, not a file.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function runTrainer(args) {
  return execFileSync('python3', ['train/train_bc.py', ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

test('the trainer accepts a directory of traces', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wdb-traces-'));
  const file = path.join(dir, 'trace.jsonl');
  const rows = [];
  for (let i = 0; i < 60; i++) {
    rows.push(JSON.stringify({
      n: i, t: i * 33,
      f: Array.from({ length: 16 }, () => (i % 7) / 7),
      a: i % 3 === 0 ? 32 : 2,
      src: i % 2 ? 'expert' : 'policy',
      s: { bx: 30.4, by: 37.0, bvx: 0, bvy: 0, px: 22.0, py: 38.5, onF: true, hold: false }
    }));
  }
  fs.writeFileSync(file, rows.join('\n') + '\n');

  const out = runTrainer(['--data', dir, '--out', path.join(dir, 'policy.json'), '--epochs', '5', '--min-samples', '10']);
  assert.match(out, /using 1 trace file\(s\)/);
  assert.match(out, /samples from 1 trace file/);
  assert.match(out, /behaviour mix/);

  // a file that does not exist must not crash the trainer
  const out2 = runTrainer(['--data', path.join(dir, 'nope.jsonl'), '--out', path.join(dir, 'p2.json')]);
  assert.match(out2, /no trace files/);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('the dataset can be filtered by how the round ended', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wdb-rounds-'));
  const file = path.join(dir, 'trace.jsonl');
  const rows = [];
  // round 0 was won, round 1 was lost
  for (const [round, result] of [[0, 'win'], [1, 'loss']]) {
    for (let i = 0; i < 10; i++) {
      rows.push(JSON.stringify({
        n: i, t: i * 33, r: round,
        f: Array.from({ length: 16 }, () => (i % 5) / 5),
        a: i % 2 === 0 ? 32 : 2,
        src: 'policy',
        s: { bx: 30.4, by: 37.0, bvx: 0, bvy: 0, px: 22.0, py: 38.5, onF: true, hold: false }
      }));
    }
    rows.push(JSON.stringify({ type: 'round', round, result, reason: 'goal' }));
  }
  fs.writeFileSync(file, rows.join('\n') + '\n');

  const out = execFileSync('python3', ['-c', `
import sys
sys.path.insert(0, 'train')
from pathlib import Path
from dataset import load_dataset, round_outcomes
p = Path(sys.argv[1])
all_f, _ = load_dataset([p])
win_f, _ = load_dataset([p], result=['win'])
loss_f, _ = load_dataset([p], result=['loss'])
print(len(all_f), len(win_f), len(loss_f))
print(round_outcomes([p]))
`, file], { encoding: 'utf8' }).trim().split('\n');

  assert.equal(out[0], '20 10 10', 'all / win / loss row counts');
  assert.match(out[1], /win/);
  assert.match(out[1], /loss/);

  // and the trainer itself accepts --result
  const trained = runTrainer(['--data', dir, '--out', path.join(dir, 'policy.json'),
                              '--result', 'win', '--epochs', '5', '--min-samples', '5']);
  assert.match(trained, /result=win/);
  assert.match(trained, /round outcomes/);

  fs.rmSync(dir, { recursive: true, force: true });
});
