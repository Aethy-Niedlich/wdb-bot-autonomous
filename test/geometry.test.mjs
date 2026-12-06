/**
 * test/geometry.test.mjs — the arena is read out of the map, not guessed.
 *
 * These tests exist because the goal used to be read off the wrong shape:
 * the thin +-365 px bars, which are the edges of the *visible map*, not the
 * goal pockets. That put the goal 22.7 m out, further than the ball can ever
 * get, so a goal could never be detected.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeGeometry } from '../runner/geometry.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const map = JSON.parse(fs.readFileSync(path.join(REPO, 'maps', 'wdb.json'), 'utf8'));
const g = computeGeometry(map);

test('the goal pockets are the map\'s cap zones', () => {
  // The pockets span map x = -750..-650 and +650..+750.
  assert.equal(g.pocketInnerLeft, -650 / 12);
  assert.equal(g.pocketInnerRight, 650 / 12);
});

test('the goal line is the pocket edge plus one ball radius', () => {
  // The ball has to *touch* the pocket, so its centre stops one radius short.
  assert.equal(g.ballRadius, 12.5 / 12);
  assert.equal(g.goalLineLeft, -637.5 / 12);
  assert.equal(g.goalLineRight, 637.5 / 12);
});

test('the left pocket scores for red and the right one for blue', () => {
  // Team 2 is red, team 3 is blue. Red spawns on the right and attacks left.
  assert.equal(g.goalTeamLeft, 2);
  assert.equal(g.goalTeamRight, 3);
});

test('the side walls are the thick barriers inside the pockets', () => {
  // Not the one-pixel decorative bars at +-365 px.
  assert.equal(g.wallLeft, -355 / 12);
  assert.equal(g.wallRight, 355 / 12);
});

test('the floor is the wide platform near the bottom', () => {
  assert.equal(g.floorY, 225 / 12);
});

test('the static bodies are exported for the origin search', () => {
  // The live world has exactly these bodies, only shifted.
  assert.ok(g.anchors.length >= 5);
  const names = g.anchors.map((a) => a.name);
  assert.ok(names.includes('red win'));
  assert.ok(names.includes('blue win'));
  assert.ok(names.includes('Walls'));
});

test('the live goal lines match the numbers the engine reports', () => {
  // The live world puts the map origin at (365, 250) px, so the goal lines
  // are -22.71 m and +83.54 m in the frame the bot sees in the browser.
  const origin = 365 / 12;
  assert.ok(Math.abs((origin + g.goalLineLeft) - (-22.708333333333332)) < 1e-9);
  assert.ok(Math.abs((origin + g.goalLineRight) - 83.54166666666667) < 1e-9);
});

test('the measured physics agrees with the map', () => {
  // sim/measured-physics.json is produced by sim/measure.mjs against the real
  // engine. If the map ever changes, the two must not drift apart.
  const file = path.join(REPO, 'sim', 'measured-physics.json');
  if (!fs.existsSync(file)) return;      // the simulator has not been set up
  const m = JSON.parse(fs.readFileSync(file, 'utf8'));

  assert.equal(m.goal.lineLeftMapPx, -637.5, 'the measured left goal line');
  assert.equal(m.goal.lineRightMapPx, 637.5, 'the measured right goal line');
  assert.equal(m.goal.teamLeft, g.goalTeamLeft);
  assert.equal(m.goal.teamRight, g.goalTeamRight);
  assert.ok(Math.abs(m.ball.gravityMps2 - 10) < 0.01, 'the ball falls at 10 m/s^2');
});
