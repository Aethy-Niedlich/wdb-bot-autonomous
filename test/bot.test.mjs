/**
 * Unit tests for the pure parts of the bot: the control encoding, the
 * mirrored feature vector, the expert controller and the policy network.
 *
 * They run in plain Node — no browser, no game — so CI stays fast.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.join(here, '..', 'bot', 'src');

function load(modules) {
  for (const file of modules) {
    const code = fs.readFileSync(path.join(src, file), 'utf8');
    // The modules attach themselves to globalThis.WDB.
    (0, eval)(code);
  }
  return globalThis.WDB;
}

const WDB = load(['00-config.js', '10-physics.js', '20-perception.js', '30-expert.js', '40-policy.js']);

/* ------------------------------------------------------------------ control */

test('control masks round trip', () => {
  const names = ['left', 'up', 'grapple'];
  const mask = WDB.util.namesToMask(names);
  assert.equal(mask, 1 | 4 | 32);
  assert.deepEqual(WDB.util.maskToNames(mask).sort(), names.slice().sort());
});

test('every control has a unique bit', () => {
  const bits = Object.values(WDB.CONTROL);
  assert.equal(new Set(bits).size, bits.length);
  assert.deepEqual(bits.slice().sort((a, b) => a - b), [1, 2, 4, 8, 16, 32]);
});

/* --------------------------------------------------------------- perception */

function makeState(overrides = {}) {
  const arena = { minX: -27.92, maxX: 88.75, minY: 4.17, maxY: 39.58, floorY: 39.58, midX: 30.42 };
  const self = { id: 0, x: 22, y: 38.58, vx: 0, vy: 0, r: 1, team: 2 };
  const ball = { id: 4, x: 30.4, y: 37.05, vx: 0, vy: 0, r: 1.042 };
  return { self, ball, discs: [self], arena, joints: [], ...overrides };
}

test('the state is mirrored for the right hand side', () => {
  const left = WDB.perception.buildState(
    { id: 0, x: 22, y: 38, vx: 0, vy: 0, r: 1 }, { id: 4, x: 10, y: 30, vx: 0, vy: 0, r: 1 },
    [{ id: 0, x: 22, y: 38, vx: 0, vy: 0, r: 1 }],
    { minX: -27.92, maxX: 88.75, minY: 4.17, maxY: 39.58, floorY: 39.58 }, []
  );
  const right = WDB.perception.buildState(
    { id: 0, x: 39, y: 38, vx: 0, vy: 0, r: 1 }, { id: 4, x: 51, y: 30, vx: 0, vy: 0, r: 1 },
    [{ id: 0, x: 39, y: 38, vx: 0, vy: 0, r: 1 }],
    { minX: -27.92, maxX: 88.75, minY: 4.17, maxY: 39.58, floorY: 39.58 }, []
  );
  assert.equal(left.side, 'left');
  assert.equal(right.side, 'right');
  // The ball is to our left in both cases once mirrored.
  assert.ok(Math.sign(left.features[0]) === Math.sign(right.features[0]));
  assert.ok(Math.abs(left.features[0] - right.features[0]) < 1e-6);
});

test('features are finite and bounded', () => {
  const state = WDB.perception.buildState(
    { id: 0, x: 22, y: 38, vx: 3, vy: -2, r: 1 }, { id: 4, x: 30, y: 35, vx: -8, vy: 4, r: 1 },
    [{ id: 0, x: 22, y: 38, vx: 3, vy: -2, r: 1 }],
    { minX: -27.92, maxX: 88.75, minY: 4.17, maxY: 39.58, floorY: 39.58 }, []
  );
  assert.equal(state.features.length, WDB.perception.FEATURE_COUNT);
  for (const value of state.features) {
    assert.ok(Number.isFinite(value));
    assert.ok(value >= -5 && value <= 5);
  }
});

test('holding the ball is detected through a joint', () => {
  const withoutJoint = WDB.perception.buildState(
    { id: 0, x: 22, y: 38, vx: 0, vy: 0, r: 1 }, { id: 4, x: 24, y: 37, vx: 0, vy: 0, r: 1 },
    [{ id: 0, x: 22, y: 38, vx: 0, vy: 0, r: 1 }],
    { minX: -27.92, maxX: 88.75, minY: 4.17, maxY: 39.58, floorY: 39.58 }, []
  );
  assert.equal(withoutJoint.holdingBall, false);

  const withJoint = WDB.perception.buildState(
    { id: 0, x: 22, y: 38, vx: 0, vy: 0, r: 1 }, { id: 4, x: 24, y: 37, vx: 0, vy: 0, r: 1 },
    [{ id: 0, x: 22, y: 38, vx: 0, vy: 0, r: 1 }],
    { minX: -27.92, maxX: 88.75, minY: 4.17, maxY: 39.58, floorY: 39.58 },
    [{ type: 3, aId: 0, bId: 4, length: 2 }]
  );
  assert.equal(withJoint.holdingBall, true);
});

/* ------------------------------------------------------------------ expert */

test('the expert dodges a ball that is heading at it', () => {
  const state = WDB.perception.buildState(
    { id: 0, x: 30, y: 38, vx: 0, vy: 0, r: 1 },
    { id: 4, x: 34, y: 38, vx: -12, vy: 0, r: 1.042 },
    [{ id: 0, x: 30, y: 38, vx: 0, vy: 0, r: 1 }],
    { minX: -27.92, maxX: 88.75, minY: 4.17, maxY: 39.58, floorY: 39.58 }, []
  );
  const decision = WDB.expert.decide(state);
  assert.ok(decision.keys.size > 0, 'the expert should react');
  assert.match(decision.why, /dodge|jump/);
});

test('the expert chases a ball that is far away', () => {
  const state = WDB.perception.buildState(
    { id: 0, x: 22, y: 38.58, vx: 0, vy: 0, r: 1 },
    { id: 4, x: 60, y: 37, vx: 0, vy: 0, r: 1.042 },
    [{ id: 0, x: 22, y: 38.58, vx: 0, vy: 0, r: 1 }],
    { minX: -27.92, maxX: 88.75, minY: 4.17, maxY: 39.58, floorY: 39.58 }, []
  );
  const decision = WDB.expert.decide(state);
  assert.ok(decision.keys.has('right'), 'should move towards the ball');
});

test('the expert grabs the ball when it is close', () => {
  const state = WDB.perception.buildState(
    { id: 0, x: 30, y: 38.58, vx: 0, vy: 0, r: 1 },
    { id: 4, x: 31.5, y: 37.5, vx: 0, vy: 0, r: 1.042 },
    [{ id: 0, x: 30, y: 38.58, vx: 0, vy: 0, r: 1 }],
    { minX: -27.92, maxX: 88.75, minY: 4.17, maxY: 39.58, floorY: 39.58 }, []
  );
  const decision = WDB.expert.decide(state);
  assert.ok(decision.keys.has('grapple'), 'should try to grab the ball');
});

test('the expert hops at a ball that rests on the floor', () => {
  // A standing player is ~1.5 m above a ball on the floor while the floor
  // is only ~1 m away, so the grapple must not be used from the ground:
  // the bot has to jump first.
  const state = WDB.perception.buildState(
    { id: 0, x: 26, y: 38.58, vx: 0, vy: 0, r: 1 },
    { id: 4, x: 30.4, y: 37.05, vx: 0, vy: 0, r: 1.042 },
    [{ id: 0, x: 26, y: 38.58, vx: 0, vy: 0, r: 1 }],
    { minX: -27.92, maxX: 88.75, minY: 4.17, maxY: 39.58, floorY: 39.58 }, []
  );
  const decision = WDB.expert.decide(state);
  assert.match(decision.why, /hop|jump/);
  assert.ok(decision.keys.has('grapple'), 'a jump starts by grappling the ground');
  assert.ok(!decision.keys.has('up'), 'a floor level ball needs a plain hop, not a high jump');
});

test('the expert grabs from the air once the ball is nearer than the floor', () => {
  // Airborne 3 m above the floor with the ball 2.5 m away: the ball is the
  // nearest object, so this is the moment to grapple.
  const state = WDB.perception.buildState(
    { id: 0, x: 30, y: 36.5, vx: 0, vy: 0, r: 1 },
    { id: 4, x: 31.5, y: 37.0, vx: 0, vy: 0, r: 1.042 },
    [{ id: 0, x: 30, y: 36.5, vx: 0, vy: 0, r: 1 }],
    { minX: -27.92, maxX: 88.75, minY: 4.17, maxY: 39.58, floorY: 39.58 }, []
  );
  assert.equal(state.self.onFloor, false);
  const decision = WDB.expert.decide(state);
  assert.match(decision.why, /air/);
  assert.ok(decision.keys.has('grapple'));
});

/* ------------------------------------------------------------------- goals */

const WDB_ARENA = {
  // live metres: goal areas at the extremes, side walls just inside them
  minX: -27.92, maxX: 88.75,
  wallLeft: -15.83, wallRight: 76.67,
  minY: 4.17, maxY: 39.58, floorY: 39.58
};

test('the goal is the end the other team defends', () => {
  // We are on the left (blue): our goal area is the right hand one, because
  // "blue win" sits at the far end of the map.
  const left = WDB.perception.buildState(
    { id: 0, x: 22, y: 38.58, vx: 0, vy: 0, r: 1 },
    { id: 4, x: 30.4, y: 37.05, vx: 0, vy: 0, r: 1.042 },
    [{ id: 0, x: 22, y: 38.58, vx: 0, vy: 0, r: 1 }],
    WDB_ARENA, []
  );
  assert.equal(left.side, 'left');
  assert.equal(left.goal.x, WDB_ARENA.maxX, 'a left side player attacks the right hand goal');
  assert.equal(left.goal.lineX, WDB_ARENA.wallRight);
  assert.equal(left.theirGoalX, WDB_ARENA.minX);

  // And the other way round.
  const right = WDB.perception.buildState(
    { id: 0, x: 39, y: 38.58, vx: 0, vy: 0, r: 1 },
    { id: 4, x: 30.4, y: 37.05, vx: 0, vy: 0, r: 1.042 },
    [{ id: 0, x: 39, y: 38.58, vx: 0, vy: 0, r: 1 }],
    WDB_ARENA, []
  );
  assert.equal(right.side, 'right');
  assert.equal(right.goal.x, WDB_ARENA.minX, 'a right side player attacks the left hand goal');
  assert.equal(right.goal.lineX, WDB_ARENA.wallLeft);
});

test('the expert walks towards the enemy goal while carrying the ball', () => {
  const me = { id: 0, x: 30, y: 38.58, vx: 0, vy: 0, r: 1 };
  const state = WDB.perception.buildState(
    me,
    { id: 4, x: 30.5, y: 37.5, vx: 0, vy: 0, r: 1.042 },
    [me],
    WDB_ARENA,
    [{ type: 3, aId: 0, bId: 4, length: 1 }]
  );
  state.holdingBall = true;
  const decision = WDB.expert.decide(state);
  assert.match(decision.why, /carry|swing/);
  // We are on the left, so the ball has to go to the right.
  assert.ok(decision.keys.has('right'), 'should move towards the enemy goal');
  assert.ok(!decision.keys.has('left'), 'must not carry the ball towards our own net');
});

test('the expert carries the ball the other way when we are on the right', () => {
  const me = { id: 0, x: 40, y: 38.58, vx: 0, vy: 0, r: 1 };
  const state = WDB.perception.buildState(
    me,
    { id: 4, x: 40.5, y: 37.5, vx: 0, vy: 0, r: 1.042 },
    [me],
    WDB_ARENA,
    [{ type: 3, aId: 0, bId: 4, length: 1 }]
  );
  state.holdingBall = true;
  const decision = WDB.expert.decide(state);
  assert.ok(decision.keys.has('left'), 'should move towards the enemy goal on the left');
  assert.ok(!decision.keys.has('right'));
});

test('the expert carries the ball towards the enemy goal', () => {
  const state = WDB.perception.buildState(
    { id: 0, x: 30, y: 38.58, vx: 0, vy: 0, r: 1 },
    { id: 4, x: 30.5, y: 37.5, vx: 0, vy: 0, r: 1.042 },
    [{ id: 0, x: 30, y: 38.58, vx: 0, vy: 0, r: 1 }],
    { minX: -27.92, maxX: 88.75, minY: 4.17, maxY: 39.58, floorY: 39.58 },
    [{ type: 3, aId: 0, bId: 4, length: 1 }]
  );
  state.holdingBall = true;
  const decision = WDB.expert.decide(state);
  assert.match(decision.why, /carry|swing/);
});

/* ------------------------------------------------------------------ policy */

test('the policy evaluates a network that was loaded from JSON', () => {
  // A tiny hand made network: one output that prefers the first action.
  const w = new Float32Array(16);   // one output, 16 inputs
  w[0] = 1;
  const b = new Float32Array([0]);
  const doc = {
    format: 'wdb-policy/1',
    obsSize: 16,
    actions: [0, 1, 2, 3],
    activation: 'tanh',
    layers: [{
      in: 16, out: 1,
      w: Buffer.from(w.buffer).toString('base64'),
      b: Buffer.from(b.buffer).toString('base64')
    }]
  };
  assert.equal(WDB.policy.load(doc), true);
  const features = new Float32Array(16);
  features[0] = 2;
  const scores = WDB.policy.forward(features);
  assert.equal(scores.length, 1);
  assert.ok(scores[0] > 0.9);
  const pick = WDB.policy.choose(features, 0);
  assert.equal(pick.mask, 0);
});

test('a broken policy is rejected', () => {
  assert.equal(WDB.policy.load({ format: 'nope' }), false);
  assert.ok(WDB.policy.state.error);
});

test('a policy with the wrong weight size is rejected', () => {
  const bad = {
    format: 'wdb-policy/1',
    obsSize: 16,
    actions: [0, 1],
    activation: 'tanh',
    layers: [{
      in: 16, out: 1,
      w: Buffer.from(new Float32Array([1, 2]).buffer).toString('base64'),
      b: Buffer.from(new Float32Array([0]).buffer).toString('base64')
    }]
  };
  assert.equal(WDB.policy.load(bad), false);
  assert.match(WDB.policy.state.error, /weight size/);
});

/* ------------------------------------------------------------------ rounds */

test('the round tracker closes a round and reports the outcome', () => {
  // Drive the tracker directly: it only needs the ball and the arena.
  const arena = {
    minX: -27.92, maxX: 88.75, wallLeft: -15.83, wallRight: 76.67,
    minY: 4.17, maxY: 39.58, floorY: 39.58
  };
  const mid = (arena.minX + arena.maxX) / 2;
  const self = { id: 0, x: 22, y: 38.58, vx: 0, vy: 0, r: 1 };   // left side
  const at = (x, vx = 0) => ({ id: 4, x, y: 37.05, vx, vy: 0, r: 1.042 });

  // A fresh round: the ball leaves the kickoff spot.
  WDB.phys.observe(self, at(mid - 20, 5), arena);

  // The ball is pushed past the wall we are attacking -> we score.
  WDB.phys.observe(self, at(arena.wallRight + 1), arena);
  WDB.phys.observe(self, at(arena.wallRight + 2), arena);

  // The ball goes back to the middle: the round ends.
  let finished = null;
  for (let i = 0; i < 8 && !finished; i++) {
    WDB.phys.observe(self, at(mid), arena);
    finished = WDB.phys.consumeRound();
  }
  assert.ok(finished, 'the round should have been closed');
  assert.equal(finished.result, 'win');
  assert.equal(finished.reason, 'goal');

  // A round where the ball goes past our own wall is a loss.
  WDB.phys.observe(self, at(mid - 20, -5), arena);
  WDB.phys.observe(self, at(arena.wallLeft - 1), arena);
  finished = null;
  for (let i = 0; i < 8 && !finished; i++) {
    WDB.phys.observe(self, at(mid), arena);
    finished = WDB.phys.consumeRound();
  }
  assert.ok(finished);
  assert.equal(finished.result, 'loss');
  assert.equal(finished.reason, 'conceded');
});

test('a round that ends without a goal is unknown', () => {
  const arena = {
    minX: -27.92, maxX: 88.75, wallLeft: -15.83, wallRight: 76.67,
    minY: 4.17, maxY: 39.58, floorY: 39.58
  };
  const mid = (arena.minX + arena.maxX) / 2;
  const self = { id: 0, x: 22, y: 38.58, vx: 0, vy: 0, r: 1 };
  const at = (x, vx = 0) => ({ id: 4, x, y: 37.05, vx, vy: 0, r: 1.042 });

  WDB.phys.observe(self, at(mid - 20, 5), arena);
  let finished = null;
  for (let i = 0; i < 8 && !finished; i++) {
    WDB.phys.observe(self, at(mid), arena);
    finished = WDB.phys.consumeRound();
  }
  assert.ok(finished);
  assert.equal(finished.result, 'unknown');
});
