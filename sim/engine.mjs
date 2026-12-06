/**
 * sim/engine.mjs — a headless "WeiRd DeAth BalL" arena.
 *
 * This is the DAgger testbed: the *real* bonk.io physics, running in a plain
 * Node process, so a policy can be played against scripted opponents for
 * thousands of matches in seconds instead of waiting for live rooms.
 *
 * The important property is that the simulator speaks the **same language as
 * the live bot**. A simulation frame is turned into the very same state
 * object that `bot/src/20-perception.js` builds from the live physics hook,
 * so the trained policy can be dropped into the simulator unchanged — no
 * second observation format, no translation layer, no way for the two to
 * drift apart.
 *
 * Frames and units
 * ----------------
 * The engine ticks at 30 Hz. Its length unit is one metre and the map is
 * drawn at 12 px per metre, so the Box2D coordinates are already the "live"
 * coordinates the bot sees in the browser: the live physics hook reads the
 * very same Box2D bodies. The map itself is stored with its origin at
 * (365, 250) px, so the map's own coordinates are offset by that much.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadBox2d } from './bonk_init.mjs';
import { computeGeometry } from '../runner/geometry.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');

export const TEAM_RED = 2;
export const TEAM_BLUE = 3;
export const PPM = 12;
export const TICK_HZ = 30;

/** Where the map's origin ends up in the live world, in metres. */
export const LIVE_ORIGIN = { x: 365 / PPM, y: 250 / PPM };

/* The six controls, in the bit order the game uses. */
export const LEFT = 1, RIGHT = 2, UP = 4, DOWN = 8, HEAVY = 16, GRAPPLE = 32;

/** A control mask -> the action object the engine's step() expects. */
export function maskToAct(mask) {
  return {
    left: !!(mask & LEFT),
    right: !!(mask & RIGHT),
    up: !!(mask & UP),
    down: !!(mask & DOWN),
    action: !!(mask & HEAVY),      // heavy
    action2: !!(mask & GRAPPLE)    // grapple
  };
}

function loadMap() {
  const file = path.join(REPO, 'maps', 'wdb.json');
  if (!fs.existsSync(file)) throw new Error(`map file missing: ${file}`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/**
 * The arena as the live bot would see it: the map's geometry, shifted by
 * where the map ended up in the world.
 */
export function buildArena(mapJson) {
  const g = computeGeometry(mapJson);
  // computeGeometry already returns metres; the live world is the map shifted
  // by the origin, so it is metres + metres.
  const arena = {
    minX: LIVE_ORIGIN.x + g.anchors.reduce((m, a) => Math.min(m, a.x), Infinity),
    maxX: LIVE_ORIGIN.x + g.anchors.reduce((m, a) => Math.max(m, a.x), -Infinity),
    minY: LIVE_ORIGIN.y + g.anchors.reduce((m, a) => Math.min(m, a.y), Infinity),
    maxY: LIVE_ORIGIN.y + g.anchors.reduce((m, a) => Math.max(m, a.y), -Infinity),
    floorY: LIVE_ORIGIN.y + g.floorY,
    ceilingY: LIVE_ORIGIN.y + g.floorY,
    goalLeft: LIVE_ORIGIN.x - 700 / PPM,
    goalRight: LIVE_ORIGIN.x + 700 / PPM,
    wallLeft: LIVE_ORIGIN.x + g.wallLeft,
    wallRight: LIVE_ORIGIN.x + g.wallRight,
    goalLineLeft: LIVE_ORIGIN.x + g.goalLineLeft,
    goalLineRight: LIVE_ORIGIN.x + g.goalLineRight,
    goalTeamLeft: g.goalTeamLeft,
    goalTeamRight: g.goalTeamRight,
    midX: LIVE_ORIGIN.x,
    anchors: g.anchors.map((a) => ({ x: LIVE_ORIGIN.x + a.x, y: LIVE_ORIGIN.y + a.y }))
  };
  arena.midX = (arena.minX + arena.maxX) / 2;
  arena.ballRadius = g.ballRadius;
  return arena;
}

/**
 * A headless match.
 *
 *   const sim = await createSim();
 *   sim.reset([{ id: 0, team: TEAM_BLUE }]);
 *   sim.step({ 0: RIGHT | UP });
 *   sim.snapshot(0);   // the same state object the live bot builds
 */
export async function createSim(opts = {}) {
  const box2d = loadBox2d();
  const { createBonkCore } = await import('./vendor/bonk-core.mjs');
  const bonk = createBonkCore(box2d, { thumbScale: 1 });

  const mapJson = loadMap();
  const arena = buildArena(mapJson);
  const settings = {
    map: mapJson,
    gt: 2,
    wl: 9999,
    q: false,
    tl: false,
    tea: true,
    ga: 'b',
    mo: 'sp',
    bal: []
  };

  let state = null;
  let ballIdx = -1;
  let frame = 0;
  let winner = null;
  let lastBits = {};

  function findBall() {
    const bodies = state?.physics?.bodies || [];
    let idx = bodies.findIndex((b) => b && b.s && b.s.n === 'DeathBall');
    if (idx < 0) {
      idx = bodies.findIndex((b) => b && b.s && b.s.type === 'd' &&
        (b.fx || []).some((fi) => (state.physics.fixtures[fi] || {}).d === true));
    }
    return idx;
  }

  function reset(players, seed = 0) {
    frame = 0;
    winner = null;
    lastBits = {};
    const list = (players || []).filter(Boolean).map((p, i) => ({ id: p.id ?? i, team: p.team }));
    state = bonk.Physics.createNewState(list, mapJson, seed | 0, false, null, settings, false);
    ballIdx = findBall();
    return state;
  }

  /** Skip the kickoff countdown so a match starts straight away. */
  function skipCountdown(maxFrames = 120) {
    for (let k = 0; k < maxFrames && state && state.ftu > -1; k++) {
      state = bonk.Physics.prototype.step.call(bonk.Physics, state, [], null, 30, settings, 1);
      frame++;
    }
    ballIdx = findBall();
    return state;
  }

  /**
   * Advance one frame.
   * @param {Record<string|number, number>} actions  slot -> control mask
   */
  function step(actions = {}) {
    if (!state) throw new Error('call reset() first');
    const prevFte = state.fte;
    const prevS2 = state.scores?.[TEAM_RED] ?? 0;
    const prevS3 = state.scores?.[TEAM_BLUE] ?? 0;

    const inp = new Array(state.discs.length);
    for (let slot = 0; slot < state.discs.length; slot++) {
      if (!state.discs[slot]) continue;
      const raw = actions[slot] ?? actions[String(slot)] ?? lastBits[slot] ?? 0;
      const bits = Number(raw) || 0;
      lastBits[slot] = bits;
      inp[slot] = maskToAct(bits);
    }

    state = bonk.Physics.prototype.step.call(bonk.Physics, state, inp, null, 30, settings, 1);
    frame++;
    ballIdx = findBall();

    if (prevFte === -1 && state.fte >= 0 && winner === null) {
      const s2 = state.scores?.[TEAM_RED] ?? 0;
      const s3 = state.scores?.[TEAM_BLUE] ?? 0;
      if (s2 > prevS2) winner = TEAM_RED;
      else if (s3 > prevS3) winner = TEAM_BLUE;
      else {
        const bb = ballIdx >= 0 ? state.physics?.bodies?.[ballIdx] : null;
        if (bb) winner = bb.p[0] < arena.midX ? TEAM_RED : TEAM_BLUE;
      }
    }
    return state;
  }

  /** The live-style state for one disc slot (or null when it is gone). */
  function discView(slot) {
    const d = state?.discs?.[slot];
    if (!d) return null;
    return {
      id: 'd' + slot,
      name: 'disc',
      type: 2,
      team: d.team,
      x: d.x, y: d.y, vx: d.xv, vy: d.yv,
      r: 1.0,
      mass: 1,
      alive: d.ds === 0,
      heavy: !!d.a1,
      stamina: d.a1a ?? 1000
    };
  }

  function ballView() {
    const b = ballIdx >= 0 ? state?.physics?.bodies?.[ballIdx] : null;
    if (!b) return null;
    return {
      id: 'ball',
      name: 'DeathBall',
      type: 2,
      x: b.p[0], y: b.p[1], vx: b.lv[0], vy: b.lv[1],
      r: arena.ballRadius ?? 1.0417,
      mass: 0.17
    };
  }

  /**
   * The joints, in the shape the live bot's perception expects: a list of
   * { aId, bId }. A disc that is holding the ball has a joint to it.
   */
  function jointViews() {
    const out = [];
    for (let slot = 0; slot < (state?.discs?.length || 0); slot++) {
      const d = state?.discs?.[slot];
      if (!d || !d.swing) continue;
      const other = d.swing.b;
      if (other === ballIdx) out.push({ aId: 'd' + slot, bId: 'ball', type: 3 });
    }
    return out;
  }

  /**
   * The state object for one slot, in exactly the format the live
   * perception builds (see bot/src/20-perception.js).
   */
  function snapshot(slot) {
    const self = discView(slot);
    if (!self) return null;
    const discs = [];
    for (let s = 0; s < (state?.discs?.length || 0); s++) {
      const view = discView(s);
      if (view) discs.push(view);
    }
    const side = self.team === TEAM_RED ? 'right' : 'left';
    return {
      self,
      ball: ballView(),
      discs,
      arena,
      joints: jointViews(),
      side
    };
  }

  return {
    bonk,
    arena,
    get state() { return state; },
    get frame() { return frame; },
    get winner() { return winner; },
    get scores() { return state?.scores ? state.scores.slice() : []; },
    get ballIndex() { return ballIdx; },
    reset,
    skipCountdown,
    step,
    snapshot,
    discView,
    ballView,
    /** Every live disc, in slot order. */
    discs() {
      const out = [];
      for (let s = 0; s < (state?.discs?.length || 0); s++) {
        const view = discView(s);
        if (view) out.push(view);
      }
      return out;
    },
    /** The joints, in the format the live perception expects. */
    joints() { return jointViews(); }
  };
}
