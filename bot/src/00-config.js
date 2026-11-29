/**
 * 00-config.js — tunables, control encoding and shared constants.
 *
 * This project is an independent, clean-room implementation. No third-party
 * bot source was copied; everything here was written from scratch against the
 * observable behaviour of the game (see docs/PROTOCOL.md).
 *
 * The game exposes six independent "controls" to a player:
 *
 *   left / right   horizontal thrust
 *   up / down      vertical thrust
 *   grapple        fire the grapple (shortens towards the nearest object)
 *   heavy          heavy mode (bigger mass, slower handling, enables super jump)
 *
 * On the wire (and in the game's own replay format) those six controls are
 * packed into one byte:
 *
 *   bit 0 (1) left     bit 3 (8) down
 *   bit 1 (2) right    bit 4 (16) heavy
 *   bit 2 (4) up       bit 5 (32) grapple
 *
 * The in-page bot speaks the same encoding so traces recorded in the browser
 * can be replayed against a protocol client without translation.
 */
(function (global) {
  'use strict';

  var WDB = global.WDB || (global.WDB = {});

  /* ---------------------------------------------------------------- controls */

  var CONTROL = {
    LEFT: 1,
    RIGHT: 2,
    UP: 4,
    DOWN: 8,
    HEAVY: 16,
    GRAPPLE: 32
  };

  /** Names used by the log/trace format. Order is stable: it is the action index. */
  var CONTROL_NAMES = ['left', 'right', 'up', 'down', 'heavy', 'grapple'];

  /**
   * The default bonk.io key layout. The real client stores its own layout in
   * localStorage; when we find it we prefer those bindings so the bot drives
   * the same controls a human would.
   */
  var DEFAULT_KEYS = {
    left: { code: 'ArrowLeft', keyCode: 37 },
    right: { code: 'ArrowRight', keyCode: 39 },
    up: { code: 'ArrowUp', keyCode: 38 },
    down: { code: 'ArrowDown', keyCode: 40 },
    heavy: { code: 'KeyX', keyCode: 88 },
    grapple: { code: 'KeyZ', keyCode: 90 }
  };

  /* ------------------------------------------------------------------- units */

  var PPM = 12;          // pixels per physics metre (the map's own value)
  var TICK_HZ = 30;      // the game steps its physics 30 times a second

  /* --------------------------------------------------------------- behaviour */

  var CFG = {
    /* decision loop */
    hz: 30,                 // decisions per second
    enabled: true,

    /* input */
    keyRefreshMs: 300,      // bonk drops keys pressed at the wrong moment, so re-press
    keyTarget: 'gamerenderer',

    /* perception */
    arenaPad: 6,            // metres of slack added around detected geometry
    ballRadius: 1.04,       // fall-back radius of the WDB ball, in metres
    discRadius: 1.0,        // fall-back radius of a player disc, in metres
    selfCalibrationTicks: 8,// ticks of forced input used to find our own disc
    selfCalibrationDelta: 0.25, // m/s of vx change that counts as "that was us"
    // Which key we hold while we look for ourselves, and which way we expect
    // our own disc to move. Two bots in the same room that hold the *same*
    // key cannot tell their own disc apart from the other's, so the runner
    // gives every bot its own probe: the first holds right, the second left.
    calibrationKey: 'right',
    calibrationSign: 1,     // +1 = look for the disc that speeds up, -1 = slows down
    // The player id the lobby knows us by. The runner passes it in; if the
    // physics body with that id is ours, we do not have to guess.
    lobbyId: null,

    /* prediction */
    gravity: 9.8,           // m/s^2, refined at runtime from observed fall
    bounce: 0.45,           // restitution used by the flight model
    slide: 0.06,            // horizontal friction while the ball rolls

    /* safety */
    killMargin: 0.9,        // metres of clearance we keep from the ball
    safetyHorizon: 0.8,     // seconds of the future we check for danger
    grabRange: 8.0,         // metres: the grapple reaches roughly this far

    /* controller */
    maxSpeed: 9.0,          // m/s we try not to exceed horizontally
    approachSpeed: 7.0,
    retreatSpeed: 6.0,
    holdMs: 120,            // how long a single key press is held

    /* learning */
    policyFile: 'wdb-policy.json',
    policyEnabled: false,   // the trained policy only takes over once it exists
    epsilon: 0.0,           // exploration rate when the policy drives
    // How often the expert drives instead of the policy (DAgger). The expert
    // is always asked for a label, but letting it act keeps the visited
    // states inside the distribution it was written for.
    expertMix: 0.0,
    logTrace: true,
    traceEveryTicks: 1
  };

  /* --------------------------------------------------------------- utilities */

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function hyp(x, y) {
    return Math.sqrt(x * x + y * y);
  }

  /** Bit mask -> array of control names. */
  function maskToNames(mask) {
    var out = [];
    for (var i = 0; i < CONTROL_NAMES.length; i++) {
      if (mask & CONTROL[CONTROL_NAMES[i].toUpperCase()]) out.push(CONTROL_NAMES[i]);
    }
    return out;
  }

  /** Array of control names -> bit mask. */
  function namesToMask(names) {
    var mask = 0;
    for (var i = 0; i < names.length; i++) {
      var bit = CONTROL[names[i].toUpperCase()];
      if (bit) mask |= bit;
    }
    return mask;
  }

  WDB.CONTROL = CONTROL;
  WDB.CONTROL_NAMES = CONTROL_NAMES;
  WDB.DEFAULT_KEYS = DEFAULT_KEYS;
  WDB.PPM = PPM;
  WDB.TICK_HZ = TICK_HZ;
  WDB.CFG = CFG;
  WDB.util = { clamp: clamp, hyp: hyp, maskToNames: maskToNames, namesToMask: namesToMask };
})(typeof window !== 'undefined' ? window : globalThis);
