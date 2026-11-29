/**
 * 70-main.js — wiring: perception, decision, input, recording.
 *
 * The bot exposes a small API on `window.WDB` so the runner (which drives a
 * headless browser) can ask what is happening and pull the training data out:
 *
 *   WDB.status()              -> { installed, self, tick, errors, ... }
 *   WDB.state()               -> the current symmetric state
 *   WDB.startRecording()      -> begin writing NDJSON traces
 *   WDB.drainTrace()          -> pull the recorded lines
 *   WDB.setPolicy(doc)        -> load a learned policy at runtime
 *   WDB.setEnabled(bool)      -> turn the controller on or off
 *   WDB.calibrate()           -> force a re-identification of our own disc
 */
(function (global) {
  'use strict';

  var WDB = global.WDB || (global.WDB = {});
  var CFG = WDB.CFG;

  var state = {
    installed: false,
    enabled: CFG.enabled,
    tick: 0,
    lastState: null,
    lastDecision: null,
    source: 'expert',
    errors: 0,
    lastError: null,
    startedAt: Date.now(),
    calibrating: false
  };

  /* --------------------------------------------------------------- helpers */

  function logError(e) {
    state.errors++;
    state.lastError = String(e && e.stack || e);
    if (state.errors < 5 && global.console) console.warn('[wdb-bot]', state.lastError);
  }

  function now() {
    return (global.performance && global.performance.now) ? global.performance.now() : Date.now();
  }

  /* ----------------------------------------------------------- the decision */

  function tick() {
    if (!WDB.phys.install()) return;           // the game has not loaded yet

    var phys = WDB.phys.state;

    // A round that just finished: tell the recorder how it went so the
    // training data can be filtered by outcome.
    var finished = WDB.phys.consumeRound();
    if (finished) {
      WDB.recorder.endRound(finished.id, finished.result, finished.reason);
      state.lastRound = finished;
    }
    if (!phys.discs.length) return;            // no world yet

    var self = phys.self;
    var stateObj = null;

    if (!self) {
      // We do not know which disc is ours yet: hold our calibration key and
      // watch which disc moves the way we expect. The game only applies
      // thrust to our own player.
      // calibrate() records the baseline *before* the key goes down.
      WDB.phys.calibrate();
      WDB.input.apply(new Set([WDB.CFG.calibrationKey || 'right']));
      WDB.input.refresh(now());
      state.calibrating = true;
      state.tick++;
      return;
    }
    state.calibrating = false;

    stateObj = WDB.perception.buildState(self, phys.ball, phys.discs, phys.arena, phys.joints,
                                         WDB.phys.round().side);
    if (!stateObj) return;
    state.lastState = stateObj;

    var keys = new Set();
    var source = 'expert';
    var why = '';

    // The expert is asked for its answer on *every* recorded step, even when
    // the policy drives. That answer is the label the policy is trained
    // towards (DAgger): it turns the trace into "the states the policy
    // visited, and what the teacher would have done there" instead of
    // "what the policy did", which could only ever teach it to repeat itself.
    var expert = null;
    if (WDB.recorder.stats().enabled) {
      expert = WDB.expert.decide(stateObj);
    }

    if (CFG.policyEnabled && WDB.policy.state.loaded) {
      var pick = WDB.policy.choose(stateObj.features, CFG.epsilon);
      if (pick) {
        keys = WDB.util.maskToNames(pick.mask);
        keys = new Set(keys);
        source = 'policy';
        why = 'policy:' + pick.index;
        // Sometimes the expert takes over, so the states we visit stay
        // inside the distribution the expert was written for.
        if (expert && CFG.expertMix && Math.random() < CFG.expertMix) {
          keys = new Set(expert.keys);
          why = expert.why;
          source = 'expert';
        }
      }
    }

    if (!keys.size && source === 'expert') {
      var decision = expert || WDB.expert.decide(stateObj);
      keys = decision.keys;
      why = decision.why;
    }

    WDB.input.apply(keys);
    WDB.input.refresh(now());

    WDB.recorder.setRound(WDB.phys.round().id);
    if (CFG.logTrace) {
      WDB.recorder.record(
        stateObj,
        WDB.util.namesToMask(Array.from(keys)),
        source,
        why,
        expert ? WDB.util.namesToMask(Array.from(expert.keys)) : null,
        expert ? expert.why : null
      );
    }
    state.lastDecision = { keys: Array.from(keys), why: why, source: source };
    state.source = source;
    state.tick++;
  }

  /* ------------------------------------------------------------- main loop */

  function loop() {
    try {
      if (state.enabled) tick();
    } catch (e) {
      logError(e);
    }
    setTimeout(loop, 1000 / CFG.hz);
  }

  /* ------------------------------------------------------------------- API */

  WDB.status = function () {
    var phys = WDB.phys.state;
    return {
      installed: phys.installed,
      enabled: state.enabled,
      tick: state.tick,
      physicsTick: phys.tick,
      self: phys.self ? { id: phys.self.id, x: phys.self.x, y: phys.self.y, vx: phys.self.vx, vy: phys.self.vy } : null,
      selfId: phys.selfId,
      lobbyId: CFG.lobbyId,
      ball: phys.ball ? { id: phys.ball.id, x: phys.ball.x, y: phys.ball.y, vx: phys.ball.vx, vy: phys.ball.vy } : null,
      arena: phys.arena,
      discs: phys.discs.length,
      joints: phys.joints,
      source: state.source,
      decision: state.lastDecision,
      lastRound: state.lastRound,
      round: WDB.phys.round().id,
      calibrating: state.calibrating,
      errors: state.errors,
      lastError: state.lastError,
      recorder: WDB.recorder.stats(),
      policy: { loaded: WDB.policy.state.loaded, steps: WDB.policy.state.steps, error: WDB.policy.state.error },
      uptimeMs: Date.now() - state.startedAt
    };
  };

  WDB.state = function () {
    var s = state.lastState;
    if (!s) return null;
    return {
      self: s.self, ball: s.ball, side: s.side, goal: s.goal,
      enemy: s.enemy, holdingBall: s.holdingBall, kickoff: s.kickoff,
      arena: s.arena, features: Array.prototype.slice.call(s.features)
    };
  };

  WDB.setEnabled = function (on) {
    state.enabled = !!on;
    if (!state.enabled) WDB.input.releaseAll();
    return state.enabled;
  };

  WDB.calibrate = function () {
    WDB.phys.resetCalibration();
    return true;
  };

  WDB.startRecording = function () { WDB.recorder.start(); return WDB.recorder.stats(); };
  WDB.stopRecording = function () { WDB.recorder.stop(); return WDB.recorder.stats(); };
  WDB.drainTrace = function () { return WDB.recorder.drain(); };

  WDB.setPolicy = function (doc) {
    var ok = WDB.policy.load(doc);
    CFG.policyEnabled = ok;
    return { ok: ok, error: WDB.policy.state.error };
  };

  WDB.setConfig = function (patch) {
    if (!patch) return WDB.CFG;
    for (var k in patch) if (Object.prototype.hasOwnProperty.call(patch, k)) WDB.CFG[k] = patch[k];
    return WDB.CFG;
  };

  WDB.releaseKeys = function () { WDB.input.releaseAll(); };

  WDB.version = '1.0.0';

  if (global.console && global.console.info) {
    global.console.info('[wdb-bot] loaded — waiting for the game world');
  }

  // The physics module appears only after RequireJS has loaded the game, so we
  // keep polling until the hook is installed.
  var installTimer = setInterval(function () {
    if (WDB.phys.install()) {
      clearInterval(installTimer);
      if (global.console) global.console.info('[wdb-bot] physics hook installed');
    }
  }, 250);

  loop();
})(typeof window !== 'undefined' ? window : globalThis);
