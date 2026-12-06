/**
 * test/actions.test.mjs — the action table.
 *
 * The table used to have 27 masks and folded heavy+grapple onto heavy, which
 * made the super jump — the strongest move in the game — impossible to
 * express. It has 36 masks now.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');

/** Load the browser modules the same way the in-page bot does. */
function loadBot() {
  globalThis.window = globalThis;
  for (const file of ['00-config.js', '20-perception.js', '30-expert.js', '40-policy.js']) {
    const source = readFileSync(path.join(REPO, 'bot', 'src', file), 'utf8');
    // eslint-disable-next-line no-new-func
    new Function(source).call(globalThis);
  }
  return globalThis.WDB;
}

const WDB = loadBot();

test('the action table has 36 masks', () => {
  assert.equal(WDB.ACTION_TABLE.length, 36);
  assert.equal(new Set(WDB.ACTION_TABLE).size, 36, 'no duplicates');
});

test('the table contains the super jump (heavy and grapple)', () => {
  const heavyGrapple = WDB.CONTROL.HEAVY | WDB.CONTROL.GRAPPLE;
  assert.ok(WDB.ACTION_TABLE.includes(heavyGrapple));
  // ... in all nine direction combinations.
  const withBoth = WDB.ACTION_TABLE.filter((m) => (m & heavyGrapple) === heavyGrapple);
  assert.equal(withBoth.length, 9);
});

test('every mask is inside the six control bits', () => {
  for (const mask of WDB.ACTION_TABLE) {
    assert.equal(mask & ~0x3F, 0, `mask ${mask} uses undefined bits`);
  }
});

test('a mask folds onto the table', () => {
  for (const mask of WDB.ACTION_TABLE) {
    const index = WDB.util.maskToActionIndex(mask);
    assert.equal(WDB.ACTION_TABLE[index], mask, `mask ${mask} does not round-trip`);
  }
});

test('heavy and grapple together are no longer collapsed', () => {
  const both = WDB.CONTROL.HEAVY | WDB.CONTROL.GRAPPLE;
  const index = WDB.util.maskToActionIndex(both);
  assert.equal(WDB.ACTION_TABLE[index], both);
});

test('left and right cancel, up and down cancel', () => {
  const leftRight = WDB.CONTROL.LEFT | WDB.CONTROL.RIGHT;
  assert.equal(WDB.util.maskToActionIndex(leftRight), WDB.util.maskToActionIndex(0));
  const upDown = WDB.CONTROL.UP | WDB.CONTROL.DOWN;
  assert.equal(WDB.util.maskToActionIndex(upDown), WDB.util.maskToActionIndex(0));
});

test('the python trainer uses the same table', () => {
  const source = readFileSync(path.join(REPO, 'train', 'dataset.py'), 'utf8');
  assert.match(source, /HEAVY \| GRAPPLE/, 'the trainer must keep heavy+grapple');
  assert.doesNotMatch(source, /mask &= ~HEAVY/, 'the trainer must not collapse heavy+grapple');
});
