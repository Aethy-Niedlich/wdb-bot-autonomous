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
      x: i % 3 === 0 ? 32 : 2,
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
        x: i % 2 === 0 ? 32 : 2,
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
all_f, _ = load_dataset([p], source=['teacher'])
win_f, _ = load_dataset([p], source=['teacher'], result=['win'])
loss_f, _ = load_dataset([p], source=['teacher'], result=['loss'])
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

test('the teacher label is used when the policy drives (DAgger)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wdb-dagger-'));
  const file = path.join(dir, 'trace.jsonl');
  const rows = [];
  // 8 rows where the policy drove: the applied action is the policy's, the
  // teacher label ('x') is what the expert would have done.
  for (let i = 0; i < 8; i++) {
    rows.push(JSON.stringify({
      n: i, t: i * 33, r: 0,
      f: Array.from({ length: 16 }, () => (i % 5) / 5),
      a: 2,            // the policy walked right
      x: 32,           // the expert would have grappled
      xw: 'grab the ball',
      src: 'policy',
      why: 'policy:3',
      s: { bx: 30.4, by: 37.0, bvx: 0, bvy: 0, px: 22.0, py: 38.5, onF: true, hold: false }
    }));
  }
  // 4 rows where the expert drove itself (no 'x' in older traces).
  for (let i = 0; i < 4; i++) {
    rows.push(JSON.stringify({
      n: i, t: i * 33, r: 0,
      f: Array.from({ length: 16 }, () => (i % 5) / 5),
      a: 1,
      src: 'expert',
      why: 'chase the ball',
      s: { bx: 30.4, by: 37.0, bvx: 0, bvy: 0, px: 22.0, py: 38.5, onF: true, hold: false }
    }));
  }
  fs.writeFileSync(file, rows.join('\n') + '\n');

  const out = execFileSync('python3', ['-c', `
import sys
sys.path.insert(0, 'train')
from pathlib import Path
from dataset import load_dataset, normalise_mask, ACTION_TABLE
p = Path(sys.argv[1])
expert_f, expert_a = load_dataset([p], source=['expert'])
teacher_f, teacher_a = load_dataset([p], source=['teacher'])
policy_f, policy_a = load_dataset([p], source=['policy'])
any_f, _ = load_dataset([p], source=['any'])
print('expert', len(expert_f), sorted({ACTION_TABLE[a] for a in expert_a}))
print('teacher', len(teacher_f), sorted({ACTION_TABLE[a] for a in teacher_a}))
print('policy', len(policy_f), sorted({ACTION_TABLE[a] for a in policy_a}))
print('any', len(any_f))
`, file], { encoding: 'utf8' }).trim().split('\n');

  // the expert set takes the teacher's label, not the policy's action
  assert.equal(out[0], 'expert 12 [1, 32]', out[0]);
  // the strict teacher set is only the labelled rows
  assert.equal(out[1], 'teacher 8 [32]', out[1]);
  // a labelled row is not also counted as the policy imitating itself
  assert.equal(out[2], 'policy 0 []', out[2]);
  // 'any' sees every row exactly once
  assert.equal(out[3], 'any 12', out[3]);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('training on the teacher label ignores what the policy actually did', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wdb-dagger-train-'));
  const file = path.join(dir, 'trace.jsonl');
  const rows = [];
  for (let i = 0; i < 40; i++) {
    rows.push(JSON.stringify({
      n: i, t: i * 33, r: 0,
      f: Array.from({ length: 16 }, () => (i % 5) / 5),
      a: 2, x: 32, src: 'policy',
      s: { bx: 30.4, by: 37.0, bvx: 0, bvy: 0, px: 22.0, py: 38.5, onF: true, hold: false }
    }));
  }
  rows.push(JSON.stringify({ type: 'round', round: 0, result: 'win', reason: 'goal' }));
  fs.writeFileSync(file, rows.join('\n') + '\n');

  const out = runTrainer(['--data', file, '--out', path.join(dir, 'policy.json'),
                          '--source', 'teacher', '--epochs', '30', '--min-samples', '10']);
  assert.match(out, /40 samples/);
  // the teacher always wanted to grapple (mask 32), so that is the only
  // action the histogram may contain
  assert.match(out, /action histogram/);
  const doc = JSON.parse(fs.readFileSync(path.join(dir, 'policy.json'), 'utf8'));
  assert.equal(doc.samples, 40);
  assert.equal(doc.accuracy > 0.9, true, `accuracy was ${doc.accuracy}`);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('the default training set ignores traces without a teacher label', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wdb-legacy-'));
  const file = path.join(dir, 'trace.jsonl');
  const rows = [];
  // 30 legacy rows: collected before the bot learned to label its states.
  for (let i = 0; i < 30; i++) {
    rows.push(JSON.stringify({
      n: i, t: i * 33,
      f: Array.from({ length: 16 }, () => (i % 5) / 5),
      a: i % 2 === 0 ? 32 : 2,
      src: 'policy',
      s: { bx: 30.4, by: 37.0, bvx: 0, bvy: 0, px: 22.0, py: 38.5, onF: true, hold: false }
    }));
  }
  fs.writeFileSync(file, rows.join('\n') + '\n');

  const out = execFileSync('python3', ['-c', `
import sys
sys.path.insert(0, 'train')
from pathlib import Path
from dataset import load_dataset
p = Path(sys.argv[1])
print('teacher', len(load_dataset([p], source=['teacher'])[0]))
print('any', len(load_dataset([p], source=['any'])[0]))
`, file], { encoding: 'utf8' }).trim().split('\n');

  assert.equal(out[0], 'teacher 0', 'legacy rows have no teacher label');
  assert.equal(out[1], 'any 30', 'they are still there when you ask for everything');

  // The trainer must not overwrite a good policy with a model trained on
  // nothing: it says so and leaves the policy alone.
  const trained = runTrainer(['--data', file, '--out', path.join(dir, 'policy.json'),
                              '--epochs', '5', '--min-samples', '10', '--allow-small']);
  assert.match(trained, /not enough samples \(0 < 10\)/);
  assert.match(trained, /keeping the existing policy/);
  assert.equal(fs.existsSync(path.join(dir, 'policy.json')), false,
               'no policy may be written from an empty dataset');

  fs.rmSync(dir, { recursive: true, force: true });
});
