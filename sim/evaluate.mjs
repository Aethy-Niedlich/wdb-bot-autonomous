/**
 * sim/evaluate.mjs — play a policy in the simulator and count what happened.
 *
 *   node sim/evaluate.mjs --policy models/policy.json --opponent expert --matches 10
 *
 * Why this exists
 * ---------------
 * A win rate on its own is not evidence. It has lied repeatedly in this
 * project: a policy that never moves wins the rounds that time out, a policy
 * that walks into the ball loses rounds it was winning, and a policy that
 * scores one goal in three hundred frames looks exactly like one that never
 * scores at all once the sample is small.
 *
 * So every run reports the win rate *next to* a set of mechanic counters:
 * goals, timeouts, ball possession, how deep the ball ever got into the
 * attacking half, how many frames the disc spent standing still, and so on.
 * The counters are the evidence; the win rate is the summary.
 *
 * The counters are deliberately defined before the reward, not after: they
 * say what the bot *did*, not whether it won.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSim, TEAM_BLUE, TEAM_RED } from './engine.mjs';
import { loadBot, maskOf } from './bot-bridge.mjs';
import { OPPONENTS, describeOpponent } from './opponents.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  return fallback;
}

/** A fresh set of counters for one match. */
function newCounters() {
  return {
    frames: 0,
    goalsFor: 0,
    goalsAgainst: 0,
    rounds: 0,
    possessionFrames: 0,
    opponentPossessionFrames: 0,
    grappleFrames: 0,
    deathFrames: 0,
    idleFrames: 0,
    midLineCrossings: 0,
    attackThirdFrames: 0,
    goalLineFrames: 0,
    closestApproach: Infinity, // metres the ball ever got to the goal line
    ballTouchFrames: 0,
    firstGoalFrame: null,
    actions: {}              // control mask -> frames we held it
  };
}

/**
 * Play one match and return the counters.
 *
 * @param {object} opts
 * @param {string} opts.opponent   key of OPPONENTS
 * @param {number} opts.maxFrames  how long the match may run
 * @param {Function|null} opts.act  (state) -> control mask for our bot
 */
async function playMatch(opts) {
  const { opponent, maxFrames, act } = opts;
  const sim = await createSim();
  const WDB = loadBot();

  // Our bot plays blue (team 3), which owns the left half of the map.
  const ourTeam = TEAM_BLUE;
  const theirTeam = TEAM_RED;
  // A different seed per match: with a fixed one every match is the same
  // match, and five "different" matches are really one match five times.
  sim.reset([
    { id: 0, team: ourTeam },
    { id: 1, team: theirTeam }
  ], opts.seed || 0);
  sim.skipCountdown();

  const counters = newCounters();
  const arena = sim.arena;
  const ourGoalLine = arena.goalLineRight;     // we attack the right pocket
  let lastBallSide = null;

  for (let frame = 0; frame < maxFrames; frame++) {
    counters.frames++;

    const ourDisc = sim.discView(0);
    const oppDisc = sim.discView(1);
    const ball = sim.ballView();
    const discs = sim.discs();
    const joints = sim.joints();

    let ourMask = 0;
    if (ourDisc && ourDisc.alive) {
      const state = WDB.perception.buildState(ourDisc, ball, discs, arena, joints, 'left');
      if (state) {
        ourMask = act ? act(state) : maskOf(WDB, WDB.expert.decide(state));
        const names = WDB.util.maskToNames(ourMask);
        counters.actions[ourMask] = (counters.actions[ourMask] || 0) + 1;
        if (names.length === 0) counters.idleFrames++;
        if (names.includes('grapple')) counters.grappleFrames++;
        if (state.holdingBall) counters.possessionFrames++;
        if (ball) {
          const d = Math.hypot(ball.x - ourDisc.x, ball.y - ourDisc.y);
          if (d < 2.2) counters.ballTouchFrames++;
        }
      }
    } else {
      counters.deathFrames++;
    }

    let oppMask = 0;
    if (oppDisc && oppDisc.alive) {
      const oppState = WDB.perception.buildState(oppDisc, ball, discs, arena, joints, 'right');
      if (oppState) {
        oppMask = OPPONENTS[opponent](oppState, WDB);
        if (oppState.holdingBall) counters.opponentPossessionFrames++;
      }
    }

    const before = sim.scores;
    sim.step({ 0: ourMask, 1: oppMask });
    const after = sim.scores;

    if ((after[ourTeam] ?? 0) > (before[ourTeam] ?? 0)) {
      counters.goalsFor++;
      counters.rounds++;
      if (counters.firstGoalFrame === null) counters.firstGoalFrame = frame;
    } else if ((after[theirTeam] ?? 0) > (before[theirTeam] ?? 0)) {
      counters.goalsAgainst++;
      counters.rounds++;
      if (counters.firstGoalFrame === null) counters.firstGoalFrame = frame;
    }

    // Where is the ball relative to us?
    const b = sim.ballView();
    if (b) {
      const side = b.x < arena.midX ? 'left' : 'right';
      if (lastBallSide !== null && side !== lastBallSide) counters.midLineCrossings++;
      lastBallSide = side;
      if (side === 'right') counters.attackThirdFrames++;
      const gap = Math.abs(ourGoalLine - b.x);
      if (gap < 3) counters.goalLineFrames++;
      if (gap < counters.closestApproach) counters.closestApproach = gap;
    }
  }

  return counters;
}

/** Merge the counters of several matches into one summary. */
function summarise(matches) {
  const total = newCounters();
  let closest = Infinity;
  for (const m of matches) {
    for (const k of Object.keys(total)) {
      if (k === 'closestApproach' || k === 'firstGoalFrame' || k === 'actions') continue;
      total[k] += m[k] || 0;
    }
    if (m.firstGoalFrame !== null && (total.firstGoalFrame === null || m.firstGoalFrame < total.firstGoalFrame)) {
      total.firstGoalFrame = m.firstGoalFrame;
    }
    closest = Math.min(closest, m.closestApproach);
  }
  total.closestApproach = closest === Infinity ? 0 : closest;
  const actions = {};
  for (const m of matches) {
    for (const [mask, count] of Object.entries(m.actions || {})) {
      actions[mask] = (actions[mask] || 0) + count;
    }
  }
  total.actions = actions;
  return total;
}

/* ------------------------------------------------------------------- main */

const opponentKey = arg('opponent', 'expert');
const matches = Number(arg('matches', 10));
const maxFrames = Number(arg('frames', 3600));
const policyPath = arg('policy', null);
const jsonOut = arg('json', null);

if (!OPPONENTS[opponentKey]) {
  console.error(`unknown opponent "${opponentKey}". Known: ${Object.keys(OPPONENTS).join(', ')}`);
  process.exit(1);
}

const WDB = loadBot();
let act = null;
let policyInfo = 'rule-based expert (no policy loaded)';
if (policyPath) {
  const file = path.isAbsolute(policyPath) ? policyPath : path.join(REPO, policyPath);
  if (!fs.existsSync(file)) {
    console.error(`policy not found: ${file}`);
    process.exit(1);
  }
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  const ok = WDB.policy.load(doc);
  if (!ok) {
    console.error(`policy rejected: ${WDB.policy.state.error}`);
    process.exit(1);
  }
  act = (state) => WDB.policy.choose(state.features, 0).mask;
  policyInfo = `${policyPath} (${doc.actions ? doc.actions.length : '?'} actions)`;
}

console.log(`policy    : ${policyInfo}`);
console.log(`opponent  : ${describeOpponent(opponentKey)}`);
console.log(`matches   : ${matches} x ${maxFrames} frames\n`);

const results = [];
for (let i = 0; i < matches; i++) {
  results.push(await playMatch({ opponent: opponentKey, maxFrames, act, seed: i + 1 }));
  process.stdout.write(`  match ${i + 1}/${matches}\r`);
}
process.stdout.write('\n');

const s = summarise(results);
const wins = results.filter((r) => r.goalsFor > r.goalsAgainst).length;
const losses = results.filter((r) => r.goalsAgainst > r.goalsFor).length;
const draws = results.length - wins - losses;
const timeouts = results.filter((r) => r.goalsFor + r.goalsAgainst === 0).length;

const line = (label, value) => console.log(`  ${label.padEnd(30)} ${value}`);
console.log('\nresult');
line('matches won / lost / drawn', `${wins} / ${losses} / ${draws}`);
line('win rate', `${((wins / results.length) * 100).toFixed(1)}%`);
console.log('\nmechanic counters (the evidence behind the rate)');
line('goals for / against', `${s.goalsFor} / ${s.goalsAgainst}`);
line('rounds with a goal', s.rounds);
line('matches that timed out', timeouts);
line('frames played', s.frames);
line('frames holding the ball', s.possessionFrames);
line('frames the opponent held it', s.opponentPossessionFrames);
line('frames near the ball', s.ballTouchFrames);
line('frames the grapple was held', s.grappleFrames);
line('frames our disc was dead', s.deathFrames);
line('frames doing nothing at all', s.idleFrames);
line('mid-line crossings', s.midLineCrossings);
line('frames the ball was in our half', s.attackThirdFrames);
line('frames the ball was near our goal', s.goalLineFrames);
line('closest the ball got (m short)', s.closestApproach.toFixed(1));
line('first goal at frame', s.firstGoalFrame === null ? 'never' : s.firstGoalFrame);

console.log('\nwhat the bot actually pressed');
const actionRows = Object.entries(s.actions).sort((a, b) => b[1] - a[1]);
const actionTotal = actionRows.reduce((sum, [, c]) => sum + c, 0);
for (const [mask, count] of actionRows) {
  const names = WDB.util.maskToNames(Number(mask));
  const share = actionTotal ? (count / actionTotal * 100) : 0;
  console.log(`  mask ${String(mask).padStart(2)}  ${(names.join('+') || 'nothing').padEnd(16)} ${String(count).padStart(6)}  ${share.toFixed(1)}%`);
}
if (actionRows.length && actionRows[0][1] / (actionTotal || 1) > 0.6) {
  console.log('  One action dominates. That is a policy that learned one thing,');
  console.log('  not one that learned the game.');
}

if (s.goalsFor === 0) {
  console.log('\nNo goals at all. A win rate without a goal is not a win rate:');
  console.log('the bot is not reaching the goal line. Read "closest the ball got".');
}
if (jsonOut) {
  const payload = {
    policy: policyInfo,
    opponent: opponentKey,
    matches: results.length,
    wins, losses, draws,
    winRate: wins / results.length,
    counters: s,
    matchesThatTimedOut: timeouts
  };
  fs.writeFileSync(jsonOut, JSON.stringify(payload, null, 2) + '\n');
  console.log(`\nresults written to ${jsonOut}`);
}

if (s.idleFrames > s.frames * 0.5) {
  console.log('\nThe bot stood still for more than half the match. In this game a');
  console.log('timeout counts as a win, so standing still is optimal and the win');
  console.log('rate alone cannot tell that apart from playing well.');
}
