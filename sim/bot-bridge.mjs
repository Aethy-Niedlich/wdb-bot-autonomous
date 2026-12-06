/**
 * sim/bot-bridge.mjs — load the bot's own code into a Node process.
 *
 * The modules under bot/src/ are plain scripts that attach themselves to a
 * global `WDB` object (the in-page bot uses `window`, a Node process uses
 * `globalThis`). Importing them here gives the simulator *exactly* the
 * perception, the expert and the policy that run in the live game — no
 * second copy of the rules, and therefore no way for the simulator and the
 * live bot to disagree about what a state means.
 *
 * The physics and input modules are deliberately left out: they need a
 * browser (a Box2D world and DOM key events). In the simulator the physics
 * is real and comes from sim/engine.mjs, and the "input" is a control mask
 * that is handed straight to the engine.
 */
import '../bot/src/00-config.js';
import '../bot/src/20-perception.js';
import '../bot/src/30-expert.js';
import '../bot/src/40-policy.js';

/** The bot's shared namespace (config, perception, expert, policy). */
export function loadBot() {
  const WDB = globalThis.WDB;
  if (!WDB || !WDB.perception || !WDB.expert || !WDB.policy) {
    throw new Error('the bot modules did not load');
  }
  return WDB;
}

/**
 * The expert answers with a set of control names; the engine wants a bit
 * mask. This is the one place that conversion happens.
 */
export function maskOf(WDB, decision) {
  if (!decision) return 0;
  if (typeof decision.mask === 'number') return decision.mask;
  return WDB.util.namesToMask(Array.from(decision.keys || []));
}
