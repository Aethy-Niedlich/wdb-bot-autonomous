/**
 * sim/opponents.mjs — the opponents the simulator can play against.
 *
 * Every opponent is a function from the perception state to a control mask,
 * so an opponent sees exactly what our bot sees (the state is built by the
 * same `bot/src/20-perception.js`, mirrored for the other side).
 *
 * They exist to make a win rate mean something:
 *
 *   idle      stands still. If the bot cannot beat this, it cannot play.
 *   chaser    runs at the ball. A naive chaser; useful as a sanity check.
 *   defender  stands between the ball and the goal it defends.
 *   expert    the rule-based teacher from bot/src/30-expert.js. This is the
 *             honest baseline: a policy that cannot beat the teacher is not
 *             learning the game.
 */
import { loadBot, maskOf } from './bot-bridge.mjs';

function horizontal(state, dx) {
  const WDB = loadBot();
  if (Math.abs(dx) <= 0.5) return 0;
  return dx > 0 ? WDB.CONTROL.RIGHT : WDB.CONTROL.LEFT;
}

function vertical(state, dy) {
  const WDB = loadBot();
  if (Math.abs(dy) <= 0.8) return 0;
  return dy > 0 ? WDB.CONTROL.DOWN : WDB.CONTROL.UP;
}

export const OPPONENTS = {
  idle() {
    return 0;
  },

  chaser(state) {
    if (!state.ball) return 0;
    const dx = state.ball.x - state.self.x;
    const dy = state.ball.y - state.self.y;
    return horizontal(state, dx) | vertical(state, dy);
  },

  defender(state) {
    if (!state.ball) return 0;
    // Stand between the ball and the goal we defend.
    const target = (state.ball.x + state.ownGoalX) / 2;
    const dx = target - state.self.x;
    return horizontal(state, dx);
  },

  expert(state, WDB) {
    return maskOf(WDB, WDB.expert.decide(state));
  }
};

export function describeOpponent(key) {
  const text = {
    idle: 'stands still and never touches the ball',
    chaser: 'runs straight at the ball',
    defender: 'covers the goal it defends',
    expert: 'the rule-based teacher (bot/src/30-expert.js)'
  };
  return text[key] || key;
}
