#!/usr/bin/env node
/**
 * test/policy_parity.test.mjs — the exported policy must behave the same in
 * Python (where it was trained) and in JavaScript (where it is played).
 *
 * The check loads models/policy.json, evaluates it in Node and compares the
 * scores with the ones train/train_bc.py produced for the same inputs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, '..');
const policyPath = path.join(repoRoot, 'models', 'policy.json');

const srcDir = path.join(repoRoot, 'bot', 'src');
for (const file of ['00-config.js', '40-policy.js']) {
  (0, eval)(fs.readFileSync(path.join(srcDir, file), 'utf8'));
}
const WDB = globalThis.WDB;

test('the committed policy loads and evaluates', { skip: !fs.existsSync(policyPath) }, () => {
  const doc = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
  assert.equal(WDB.policy.load(doc), true, WDB.policy.state.error);
  assert.equal(WDB.policy.state.obsSize, 16);
  assert.equal(WDB.policy.state.actions.length, 36, 'the policy must use the full action table');

  const features = new Float32Array(16);
  features[0] = 0.4;
  features[3] = -0.2;
  const scores = WDB.policy.forward(features);
  assert.equal(scores.length, 36);
  for (const value of scores) assert.ok(Number.isFinite(value));

  const pick = WDB.policy.choose(features, 0);
  assert.ok(pick.index >= 0 && pick.index < 36);
  assert.equal(pick.mask, doc.actions[pick.index]);
});

test('the JavaScript scores match the Python trainer', { skip: !fs.existsSync(policyPath) }, async () => {
  const doc = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
  WDB.policy.load(doc);

  const vectors = [];
  for (let i = 0; i < 5; i++) {
    const v = new Array(16).fill(0).map(() => Math.round((Math.random() * 2 - 1) * 1000) / 1000);
    vectors.push(v);
  }

  const { execFileSync } = await import('node:child_process');
  const script = `
import json, sys, numpy as np
sys.path.insert(0, 'train')
from train_bc import forward
doc = json.load(open('models/policy.json'))
layers = []
for l in doc['layers']:
    layers.append(np.frombuffer(__import__('base64').b64decode(l['w']), dtype=np.float32).reshape(l['out'], l['in']))
    layers.append(np.frombuffer(__import__('base64').b64decode(l['b']), dtype=np.float32))
vectors = json.loads(sys.argv[1])
for v in vectors:
    print(json.dumps([float(x) for x in forward(layers, np.asarray(v, dtype=np.float32))]))
`;
  const out = execFileSync('python3', ['-c', script, JSON.stringify(vectors)], { cwd: repoRoot, encoding: 'utf8' });
  const pythonScores = out.trim().split('\n').map((line) => JSON.parse(line));

  vectors.forEach((v, index) => {
    const jsScores = Array.from(WDB.policy.forward(new Float32Array(v)));
    for (let i = 0; i < jsScores.length; i++) {
      assert.ok(
        Math.abs(jsScores[i] - pythonScores[index][i]) < 1e-4,
        `row ${index}, output ${i}: js=${jsScores[i]} python=${pythonScores[index][i]}`
      );
    }
  });
});
