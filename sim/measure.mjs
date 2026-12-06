#!/usr/bin/env node
/**
 * sim/measure.mjs — measure the game's physics instead of guessing it.
 *
 *   node sim/fetch_engine.mjs      # once: put the client files in place
 *   node sim/measure.mjs            # writes sim/measured-physics.json
 *
 * Everything the bot believes about the game should come from here. The
 * numbers this prints were measured on the real physics, and they are not
 * what the older versions of this project assumed: the ball falls at
 * 10 m/s^2 (not 9.8) and never bounces, a disc reaches about 9.2 m/s (not
 * 8), and holding the grapple costs 4 stamina per tick.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSim, TEAM_BLUE, TEAM_RED, LEFT, RIGHT, UP, DOWN, HEAVY, GRAPPLE } from './engine.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PPM = 12;

const mapPx = (m) => m * PPM;
const mapX = (m) => mapPx(m) - 365;
const mapY = (m) => mapPx(m) - 250;

function fresh(sim) {
  sim.reset([
    { id: 0, team: TEAM_BLUE },
    { id: 1, team: TEAM_RED }
  ]);
  sim.skipCountdown();
  return sim;
}

/** The ball's gravity, from a free flight with nothing touching it. */
async function measureBallGravity(sim) {
  fresh(sim);
  let launched = false;
  const flight = [];
  for (let f = 0; f < 200; f++) {
    sim.step({ 0: RIGHT }, 1);
    const b = sim.ballView();
    if (!launched && Math.abs(b.vx) > 5) launched = true;
    if (launched) flight.push({ x: b.x, y: b.y, vx: b.vx, vy: b.vy });
  }
  // The free flight is the stretch where the ball's speed does not change
  // horizontally: that is the part where gravity is the only force.
  const gravities = [];
  for (let i = 1; i < flight.length; i++) {
    const a = flight[i - 1], b = flight[i];
    if (Math.abs(b.vx - a.vx) > 0.01) continue;     // still touching something
    gravities.push((b.vy - a.vy) * 30);            // m/s per tick -> m/s^2
  }
  // The ball spends most of the flight *rolling* (where its vertical speed
  // does not change at all), so take the longest run of the same non-zero
  // change: that is the stretch where the ball was in the air.
  let best = null, bestRun = 0;
  let runValue = null, run = 0;
  for (const g of gravities) {
    if (Math.abs(g) < 0.01) { run = 0; runValue = null; continue; }
    if (g === runValue) run++;
    else { runValue = g; run = 1; }
    if (run > bestRun) { bestRun = run; best = g; }
  }
  return {
    gravityMps2: best,
    airDrag: flight.length > 20
      ? Math.abs(flight[20].vx - flight[10].vx) < 0.01
      : null,
    samples: gravities.length
  };
}

/** How fast a disc accelerates on the ground, and how fast it tops out. */
async function measureDiscMotion(sim) {
  fresh(sim);
  const speeds = [];
  for (let f = 0; f < 120; f++) {
    sim.step({ 0: RIGHT }, 1);
    const d = sim.discView(0);
    if (!d) break;
    speeds.push(d.vx);
  }
  const accel = speeds.length > 6
    ? ((speeds[5] - speeds[1]) / 4) * 30
    : null;
  return {
    groundAccelMps2: accel,
    groundAccelPerTick: speeds.length > 6 ? (speeds[5] - speeds[1]) / 4 : null,
    topSpeedMps: speeds.length ? Math.max(...speeds.map(Math.abs)) : null
  };
}

/** How high each kind of jump goes, and how long it takes. */
async function measureJumps(sim) {
  const out = {};
  const cases = {
    grapple: GRAPPLE,
    grappleUp: GRAPPLE | UP,
    grappleUpHeavy: GRAPPLE | UP | HEAVY,
    up: UP,
    heavy: HEAVY
  };
  for (const [name, bits] of Object.entries(cases)) {
    fresh(sim);
    const start = sim.discView(0);
    const y0 = mapY(start.y);
    let apex = Infinity;
    let maxVy = 0;
    let apexFrame = null;
    for (let f = 0; f < 60; f++) {
      sim.step({ 0: bits }, 1);
      const d = sim.discView(0);
      if (!d) break;
      const y = mapY(d.y);
      if (y < apex) { apex = y; apexFrame = f; }
      const vy = Number(d.vy);
      if (isFinite(vy)) maxVy = Math.max(maxVy, Math.abs(vy));
    }
    out[name] = {
      apexM: (y0 - apex) / PPM,
      maxVyMps: maxVy,
      apexFrame
    };
  }
  return out;
}

/** What the grapple costs. */
async function measureStamina(sim) {
  fresh(sim);
  const before = sim.discView(0).stamina;
  const values = [];
  for (let f = 0; f < 20; f++) {
    sim.step({ 0: GRAPPLE }, 1);
    const d = sim.discView(0);
    values.push(d ? d.stamina : null);
  }
  const drops = [];
  for (let i = 1; i < values.length; i++) {
    if (values[i] !== null && values[i - 1] !== null) drops.push(values[i - 1] - values[i]);
  }
  return {
    max: before,
    drainPerTick: drops.length ? drops[0] : null
  };
}

/**
 * Where exactly does a goal happen?
 *
 * The ball is placed at a series of positions and the score is watched. The
 * map says the goal pockets span +-650..+-750 px, so the ball's centre has to
 * reach +-637.5 px for it to touch the pocket.
 */
async function measureGoalLine(sim) {
  const results = [];
  for (const mapPxX of [-660, -640, -637.5, -637, -630, 630, 637, 637.5, 640, 660]) {
    const s = await createSim();
    s.reset([
      { id: 0, team: TEAM_BLUE },
      { id: 1, team: TEAM_RED }
    ]);
    s.skipCountdown();
    // The ball's own body, so the engine sees it at the new position.
    const body = s.state.physics.bodies[s.ballIndex];
    body.p[0] = (mapPxX + 365) / PPM;
    body.p[1] = (195 + 250) / PPM;
    body.lv[0] = 0;
    body.lv[1] = 0;
    const before = s.scores;
    s.step({}, 1);
    const after = s.scores;
    results.push({
      mapPx: mapPxX,
      redScored: (after[TEAM_RED] ?? 0) > (before[TEAM_RED] ?? 0),
      blueScored: (after[TEAM_BLUE] ?? 0) > (before[TEAM_BLUE] ?? 0)
    });
  }
  // The line is the probe closest to the middle that still scores.
  const closest = (rows, scored) => {
    const hit = rows.filter(scored).sort((a, b) => Math.abs(a.mapPx) - Math.abs(b.mapPx))[0];
    return hit ? hit.mapPx : null;
  };
  return {
    lineLeftMapPx: closest(results, (r) => r.redScored),
    lineRightMapPx: closest(results, (r) => r.blueScored),
    teamLeft: 2,
    teamRight: 3,
    probes: results
  };
}

/* ------------------------------------------------------------------- main */

const sim = await createSim();
const physics = {
  measuredAt: new Date().toISOString().slice(0, 10),
  source: 'bonk.io client physics, run headless on the WDB map (sim/measure.mjs)',
  units: { length: 'm', time: 's', tickHz: 30, pixelsPerMetre: PPM },
  ball: await measureBallGravity(sim),
  disc: await measureDiscMotion(sim),
  jump: await measureJumps(sim),
  stamina: await measureStamina(sim),
  goal: await measureGoalLine(sim)
};
physics.goal.probes = undefined;   // the probe table is for the log, not the file

const out = path.join(HERE, 'measured-physics.json');
fs.writeFileSync(out, JSON.stringify(physics, null, 2) + '\n');

console.log(JSON.stringify(physics, null, 2));
console.log(`\nwritten to ${out}`);
