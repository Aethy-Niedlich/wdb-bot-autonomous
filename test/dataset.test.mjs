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
