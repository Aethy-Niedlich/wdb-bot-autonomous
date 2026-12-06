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
  wallLeft: 0.83, wallRight: 60.0,
  goalLineLeft: -22.71, goalLineRight: 83.54,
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
  assert.equal(left.goal.x, WDB_ARENA.goalLineRight, 'a left side player attacks the right hand goal');
  assert.equal(left.goal.lineX, WDB_ARENA.goalLineRight);
  assert.equal(left.ownGoalX, WDB_ARENA.goalLineLeft, 'the net we defend is on our own side');

  // And the other way round.
  const right = WDB.perception.buildState(
    { id: 0, x: 39, y: 38.58, vx: 0, vy: 0, r: 1 },
    { id: 4, x: 30.4, y: 37.05, vx: 0, vy: 0, r: 1.042 },
    [{ id: 0, x: 39, y: 38.58, vx: 0, vy: 0, r: 1 }],
    WDB_ARENA, []
  );
  assert.equal(right.side, 'right');
  assert.equal(right.goal.x, WDB_ARENA.goalLineLeft, 'a right side player attacks the left hand goal');
  assert.equal(right.goal.lineX, WDB_ARENA.goalLineLeft);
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

test('the expert defends the net it is responsible for', () => {
  // The ball is on our side and an opponent is closing in: the bot has to
  // stand between the ball and the net WE defend, not march down the map
  // towards the net we are attacking.
  const me = { id: 0, x: 22, y: 38.58, vx: 0, vy: 0, r: 1 };
  const opponent = { id: 1, x: 26, y: 38.58, vx: 0, vy: 0, r: 1 };
  const state = WDB.perception.buildState(
    me,
    // far enough that the expert does not try to hop at the ball, close
    // enough that it takes the "cover" branch
    { id: 4, x: 31, y: 37.05, vx: 0, vy: 0, r: 1.042 },
    [me, opponent],
    WDB_ARENA, []
  );
  assert.equal(state.side, 'left');
  assert.equal(state.ownGoalX, WDB_ARENA.goalLineLeft);
  const decision = WDB.expert.decide(state);
  assert.equal(decision.why, 'cover our goal', 'the cover branch should be taken');
  // "cover our goal" means moving towards the net WE defend, i.e. to the left.
  assert.ok(decision.keys.has('left'), 'must cover the net we defend');
  assert.ok(!decision.keys.has('right'), 'must not walk towards the enemy net');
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
    minX: -27.92, maxX: 88.75, wallLeft: 0.83, wallRight: 60.0,
    goalLineLeft: -22.71, goalLineRight: 83.54,
    minY: 4.17, maxY: 39.58, floorY: 39.58
  };
  const mid = (arena.minX + arena.maxX) / 2;
  const self = { id: 0, x: 22, y: 38.58, vx: 0, vy: 0, r: 1 };   // left side
  const at = (x, vx = 0) => ({ id: 4, x, y: 37.05, vx, vy: 0, r: 1.042 });

  // A fresh round: the ball leaves the kickoff spot.
  WDB.phys.observe(self, at(mid - 20, 5), arena);

  // The ball is pushed past the goal line we are attacking -> we score.
  WDB.phys.observe(self, at(arena.goalLineRight + 1), arena);
  WDB.phys.observe(self, at(arena.goalLineRight + 2), arena);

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
  WDB.phys.observe(self, at(arena.goalLineLeft - 1), arena);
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
    minX: -27.92, maxX: 88.75, wallLeft: 0.83, wallRight: 60.0,
    goalLineLeft: -22.71, goalLineRight: 83.54,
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

/* ------------------------------------------------------- the DAgger label */

const RECORDER = load(['60-recorder.js']).recorder;

test('the recorder writes the teacher label next to the applied action', () => {
  RECORDER.start();
  const state = {
    features: new Float32Array(16).fill(0.5),
    ball: { x: 30.4, y: 37.0, vx: 0, vy: 0 },
    self: { x: 22.0, y: 38.5, onFloor: true },
    holdingBall: false,
    side: 'left',
    kickoff: false
  };

  // The policy drove and applied "right" (mask 2), the expert would have
  // grappled (mask 32).
  RECORDER.record(state, 2, 'policy', 'policy:3', 32, 'grab the ball');
  const lines = RECORDER.drain();
  assert.equal(lines.length, 1);
  const row = JSON.parse(lines[0]);
  assert.equal(row.a, 2, 'the applied action is recorded');
  assert.equal(row.x, 32, 'the teacher label is recorded as well');
  assert.equal(row.xw, 'grab the ball');
  assert.equal(row.src, 'policy');
});

test('a row without a teacher label stays compatible with older traces', () => {
  RECORDER.start();
  const state = {
    features: new Float32Array(16).fill(0.5),
    ball: { x: 30.4, y: 37.0, vx: 0, vy: 0 },
    self: { x: 22.0, y: 38.5, onFloor: true },
    holdingBall: false,
    side: 'left',
    kickoff: false
  };
  RECORDER.record(state, 2, 'expert', 'chase the ball');
  const row = JSON.parse(RECORDER.drain()[0]);
  assert.equal(row.a, 2);
  assert.equal('x' in row, false, 'no teacher label is invented');
});

test('the side does not flip when our disc crosses the middle', () => {
  const arena = {
    minX: -27.92, maxX: 88.75, wallLeft: 0.83, wallRight: 60.0,
    goalLineLeft: -22.71, goalLineRight: 83.54,
    minY: 4.17, maxY: 39.58, floorY: 39.58
  };
  const mid = (arena.minX + arena.maxX) / 2;
  const at = (x, vx = 0) => ({ id: 4, x, y: 37.05, vx, vy: 0, r: 1.042 });

  WDB.phys.resetRounds();
  // We start on the left, with our team id (3 = blue, which spawns left).
  const self = { id: 0, x: 22, y: 38.58, vx: 0, vy: 0, r: 1, team: 3 };
  const rival = { id: 1, x: 45, y: 38.58, vx: 0, vy: 0, r: 1, team: 2 };
  WDB.phys.observe(self, at(mid - 20, 5), arena, [self, rival]);
  assert.equal(WDB.phys.round().side, 'left', 'we start on the left');

  // Now we cross the middle. The side must not change: the team is the
  // same, only our position moved.
  const moved = { id: 0, x: 60, y: 38.58, vx: 0, vy: 0, r: 1, team: 3 };
  WDB.phys.observe(moved, at(mid - 10, 5), arena);
  assert.equal(WDB.phys.round().side, 'left', 'the side is fixed for the round');

  // And the goal we attack is still the far one.
  const state = WDB.perception.buildState(moved, at(mid), [moved], arena, [], 'left');
  assert.equal(state.goal.x, arena.goalLineRight, 'a left side player still attacks the right hand goal');
});

test('the team id decides the side once it is known', () => {
  const arena = {
    minX: -27.92, maxX: 88.75, wallLeft: 0.83, wallRight: 60.0,
    goalLineLeft: -22.71, goalLineRight: 83.54,
    minY: 4.17, maxY: 39.58, floorY: 39.58
  };
  const mid = (arena.minX + arena.maxX) / 2;
  const at = (x, vx = 0) => ({ id: 4, x, y: 37.05, vx, vy: 0, r: 1.042 });

  // Team 2 spawns on the right, so at the kickoff we are on the right.
  WDB.phys.resetRounds();
  const self = { id: 0, x: 57, y: 38.58, vx: 0, vy: 0, r: 1, team: 2 };
  const rival = { id: 1, x: 4, y: 38.58, vx: 0, vy: 0, r: 1, team: 3 };
  WDB.phys.observe(self, at(mid + 20, 5), arena, [self, rival]);
  assert.equal(WDB.phys.round().side, 'right');

  // The ball reaching the wall we attack is now a goal for us. We are on the
  // right, so we attack the left hand goal.
  WDB.phys.observe(self, at(arena.goalLineLeft - 1), arena);
  let finished = null;
  for (let i = 0; i < 8 && !finished; i++) {
    WDB.phys.observe(self, at(mid), arena);
    finished = WDB.phys.consumeRound();
  }
  assert.ok(finished);
  assert.equal(finished.result, 'win', 'the right hand side attacks the left hand goal');
  assert.equal(finished.reason, 'goal');

  // The map of team -> half comes from the kickoff, where every player is
  // still on its own half. A bot that briefly locked onto the wrong disc
  // must not be able to poison it: the rival's disc is what teaches us that
  // team 3 is the blue one.
  WDB.phys.resetRounds();
  const us = { id: 0, x: 57, y: 38.58, vx: 0, vy: 0, r: 1, team: 2 };
  const other = { id: 1, x: 4, y: 38.58, vx: 0, vy: 0, r: 1, team: 3 };
  WDB.phys.observe(us, at(mid + 20, 5), arena, [us, other]);
  assert.equal(WDB.phys.round().side, 'right');

  // Now pretend we are the other team. Both players are at their spawn, so
  // the map says team 3 is the blue one and owns the left half — and our
  // side must follow the team, not the position we happen to stand in.
  WDB.phys.resetRounds();
  const blue = { id: 0, x: 4, y: 38.58, vx: 0, vy: 0, r: 1, team: 3 };
  const red = { id: 1, x: 57, y: 38.58, vx: 0, vy: 0, r: 1, team: 2 };
  WDB.phys.observe(blue, at(mid - 20, 5), arena, [blue, red]);
  assert.equal(WDB.phys.round().side, 'left', 'team 3 owns the left half');
});

test('a goal against us is recognised from either side', () => {
  const arena = {
    minX: -27.92, maxX: 88.75, wallLeft: 0.83, wallRight: 60.0,
    goalLineLeft: -22.71, goalLineRight: 83.54,
    minY: 4.17, maxY: 39.58, floorY: 39.58
  };
  const mid = (arena.minX + arena.maxX) / 2;
  const at = (x, vx = 0) => ({ id: 4, x, y: 37.05, vx, vy: 0, r: 1.042 });

  // We are on the right, so we defend the right hand goal.
  WDB.phys.resetRounds();
  const self = { id: 0, x: 45, y: 38.58, vx: 0, vy: 0, r: 1, team: 2 };
  const rival = { id: 1, x: 22, y: 38.58, vx: 0, vy: 0, r: 1, team: 3 };
  WDB.phys.observe(self, at(mid + 20, 5), arena, [self, rival]);
  WDB.phys.observe(self, at(arena.goalLineRight + 1), arena);

  let finished = null;
  for (let i = 0; i < 8 && !finished; i++) {
    WDB.phys.observe(self, at(mid), arena);
    finished = WDB.phys.consumeRound();
  }
  assert.ok(finished);
  assert.equal(finished.result, 'loss');
  assert.equal(finished.reason, 'conceded');
});

test('each bot finds its own disc with its own calibration probe', () => {
  // Two bots in the same room: one holds right, the other left. Each must
  // pick its own disc, not the other one's.
  WDB.phys.resetRounds();
  WDB.CFG.calibrationKey = 'right';
  WDB.CFG.calibrationSign = 1;
  WDB.CFG.selfCalibrationTicks = 2;

  const disc = (id, vx) => ({ id, x: 30, y: 38.5, vx, vy: 0, r: 1, mass: 1, type: 2, team: 2 });
  const state = { discs: [], self: null, ball: null };
  WDB.phys.state.discs = [disc(0, 0), disc(1, 0)];

  // Arm the calibration (this records the baseline), then let the ticks run.
  WDB.phys.calibrate();
  WDB.phys.state.discs = [disc(0, 0), disc(1, 1.5)];  // the right hand one moved
  WDB.phys.calibrate();
  WDB.phys.calibrate();
  assert.equal(WDB.phys.state.selfId, 1, 'the disc that sped up to the right is ours');

  // Now the same room with the mirror probe: the disc that slowed down is ours.
  WDB.phys.resetCalibration();
  WDB.CFG.calibrationSign = -1;
  WDB.phys.state.discs = [disc(0, 0), disc(1, 0)];
  WDB.phys.calibrate();
  WDB.phys.state.discs = [disc(0, -1.5), disc(1, 0)];
  WDB.phys.calibrate();
  WDB.phys.calibrate();
  assert.equal(WDB.phys.state.selfId, 0, 'the disc that slowed down is ours');

  WDB.CFG.calibrationSign = 1;
  WDB.phys.resetCalibration();
});

test('the live world is lined up with the map to place the walls', () => {
  // The map's static bodies, in map metres: the two goal areas, the two
  // walls and the bodies in the middle.
  const mapAnchors = [
    { x: -58.33, y: 20.83 }, { x: -46.25, y: 20.83 }, { x: 0, y: 20.83 },
    { x: 0, y: 4.17 }, { x: 46.25, y: 20.83 }, { x: 58.33, y: 20.83 }
  ];
  WDB.phys.setMapGeometry({
    wallLeft: -46.25, wallRight: 46.25, goalLeft: -58.33, goalRight: 58.33,
    ballSpawn: { x: 0, y: 16.25 }, anchors: mapAnchors
  });

  // The live world is the same bodies, shifted by 30.415 m.
  const shift = 30.415;
  const live = mapAnchors.map((a) => ({ x: a.x + shift, y: a.y }));
  // Only part of the world exists at first: the goal markers are missing.
  const partial = live.filter((a) => Math.abs(a.x - (0 + shift)) > 0.5);

  const arena = WDB.phys.arenaFrom(live);
  assert.equal(arena.wallLeft, -46.25 + shift, 'the wall comes from the map');
  assert.equal(arena.wallRight, 46.25 + shift);
  assert.ok(arena.goalLeft < arena.wallLeft, 'the goal area is behind the wall');
  assert.ok(arena.goalRight > arena.wallRight);
});

test('the team we play for survives a respawn', () => {
  WDB.phys.resetRounds();
  WDB.CFG.lobbyId = null;

  // We are the red team (2). The blue disc (3) is the opponent's.
  const red = { id: 1, x: 45, y: 38.5, vx: 0, vy: 0, r: 1, mass: 1, type: 2, team: 2 };
  const blue = { id: 2, x: 22, y: 38.5, vx: 0, vy: 0, r: 1, mass: 1, type: 2, team: 3 };
  WDB.phys.state.discs = [red, blue];

  // The calibration picks the red disc (it speeds up to the right).
  WDB.CFG.calibrationKey = 'right';
  WDB.CFG.calibrationSign = 1;
  WDB.CFG.selfCalibrationTicks = 2;
  WDB.phys.calibrate();
  WDB.phys.state.discs = [{ ...red, vx: 1.5 }, { ...blue, vx: 0 }];
  WDB.phys.calibrate();
  WDB.phys.calibrate();
  assert.equal(WDB.phys.state.selfId, 1, 'the red disc is ours');
  assert.equal(WDB.phys.state.ourTeam, 2, 'and we know our team');

  // We die: our body is gone and comes back with a new id. The opponent's
  // disc is still there, but it is on the other team, so it can never be
  // mistaken for us.
  WDB.phys.resetCalibration();
  WDB.phys.state.discs = [{ ...blue, vx: 1.5 }];
  WDB.phys.calibrate();
  WDB.phys.calibrate();
  WDB.phys.calibrate();
  assert.equal(WDB.phys.state.selfId, null, 'the opponent is never taken for us');

  // Our new body appears with a different id but the same team.
  const reborn = { id: 18, x: 45, y: 38.5, vx: 0, vy: 0, r: 1, mass: 1, type: 2, team: 2 };
  WDB.phys.state.discs = [{ ...blue, vx: 1.5 }, reborn];
  WDB.phys.calibrate();                                  // records the baseline
  WDB.phys.state.discs = [{ ...blue, vx: 1.5 }, { ...reborn, vx: 1.5 }];
  WDB.phys.calibrate();
  WDB.phys.calibrate();
  assert.equal(WDB.phys.state.selfId, 18, 'the new body of our team is us');

  WDB.phys.resetRounds();
});

test('the round tracker wins when the opponent is wiped out', () => {
  // A point is scored when one team is wiped out. The ball can do that by
  // touching a disc or by reaching the goal pocket, so the opponent's disc
  // disappearing is the win signal — not the ball's position.
  const arena = {
    minX: -27.92, maxX: 88.75, wallLeft: 0.83, wallRight: 60.0,
    goalLineLeft: -22.71, goalLineRight: 83.54,
    minY: 4.17, maxY: 39.58, floorY: 39.58
  };
  const mid = (arena.minX + arena.maxX) / 2;
  const at = (x, vx = 0) => ({ id: 4, x, y: 37.05, vx, vy: 0, r: 1.042 });

  WDB.phys.resetRounds();
  const self = { id: 0, x: 22, y: 38.58, vx: 0, vy: 0, r: 1, team: 3 };
  const rival = { id: 1, x: 45, y: 38.58, vx: 0, vy: 0, r: 1, team: 2 };

  // The round starts when the ball leaves the kickoff spot.
  WDB.phys.observe(self, at(mid - 20, 5), arena, [self, rival]);

  // The rival's disc is gone: the round is ours.
  WDB.phys.observe(self, at(mid - 10, 5), arena, [self]);

  let finished = null;
  for (let i = 0; i < 8 && !finished; i++) {
    WDB.phys.observe(self, at(mid), arena, [self]);
    finished = WDB.phys.consumeRound();
  }
  assert.ok(finished, 'the round should have been closed');
  assert.equal(finished.result, 'win');
  assert.equal(finished.reason, 'kill');
});
