/**
 * 10-physics.js — ground-truth state reader.
 *
 * The game keeps its simulation in an Emscripten Box2D build that is loaded
 * through RequireJS as `physics/box2dweb/Box2DModuleGJMod`. We hook
 * `b2World.prototype.Step`, so every frame we get the *exact* positions and
 * velocities of every body instead of estimating them from rendered pixels.
 *
 * Nothing in this file mutates the simulation: the hook calls the original
 * Step first and only reads afterwards.
 *
 * Bodies we care about:
 *   - player discs : dynamic, radius ~1.00 m, mass ~1
 *   - the ball     : dynamic, radius ~1.04 m, mass ~0.17 (named "DeathBall")
 *   - geometry     : static bodies (walls, goal zones) -> used for the arena box
 */
(function (global) {
  'use strict';

  var WDB = global.WDB || (global.WDB = {});

  var PHYSICS_MODULE = 'physics/box2dweb/Box2DModuleGJMod';

  /* ------------------------------------------------------------------ state */

  var phys = {
    installed: false,       // hook is live
    physics: null,          // the Box2D module
    tick: 0,                // physics steps observed
    lastStepAt: 0,
    discs: [],              // players seen in the last frame
    ball: null,             // the ball in the last frame
    arena: null,            // {minX,maxX,minY,maxY,floorY}
    joints: [],             // every joint in the world (grapples included)
    selfId: null,           // arrayID of our own disc (null = not identified yet)
    self: null,             // convenience pointer to our disc
    gravity: 9.8            // m/s^2, refined from observed free fall
  };

  /* ------------------------------------------------------- module discovery */

  function findPhysicsModule() {
    try {
      var req = global.requirejs;
      if (!req || !req.s || !req.s.contexts || !req.s.contexts._) return null;
      return req.s.contexts._.defined[PHYSICS_MODULE] || null;
    } catch (e) {
      return null;
    }
  }

  /* --------------------------------------------------------- body accessors */

  function bodyRadius(body) {
    for (var f = body.GetFixtureList(); f; f = f.GetNext()) {
      var shape = f.GetShape();
      if (shape.GetType() === 0 || shape.GetType() === 1) return shape.m_radius;
    }
    return null;
  }

  /** The team a disc belongs to (2 = red, 3 = blue) when the game exposes it. */
  function bodyTeam(body) {
    try {
      var ud = body.GetUserData();
      if (ud && typeof ud === 'object' && typeof ud.team === 'number') return ud.team;
    } catch (e) { /* ignore */ }
    return null;
  }

  function bodyName(body) {
    try {
      var ud = body.GetUserData();
      if (ud && typeof ud === 'object') {
        if (ud.s && ud.s.n) return String(ud.s.n);
        if (ud.name) return String(ud.name);
      }
    } catch (e) { /* ignore */ }
    return '';
  }

  function bodyId(body) {
    try {
      var ud = body.GetUserData();
      if (ud && typeof ud === 'object' && ud.arrayID !== undefined && ud.arrayID !== null) {
        return ud.arrayID;
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  function readBody(body) {
    var pos = body.GetPosition();
    var vel = body.GetLinearVelocity();
    return {
      id: bodyId(body),
      name: bodyName(body),
      type: body.GetType(),          // 0 static, 1 kinematic, 2 dynamic
      team: bodyTeam(body),
      x: pos.x,
      y: pos.y,
      vx: vel.x,
      vy: vel.y,
      r: bodyRadius(body),
      mass: (function () { try { return body.GetMass(); } catch (e) { return 0; } })()
    };
  }

  /* -------------------------------------------------------------- classify */

  function isDisc(b) {
    if (b.type !== 2) return false;
    if (b.r === null) return false;
    // Player discs are ~1 m across; the ball is ~1.04 m but far lighter.
    return b.r > 0.8 && b.r < 1.2 && b.mass > 0.5;
  }

  function isBall(b) {
    if (b.type !== 2) return false;
    if (/death\s*ball|ball/i.test(b.name)) return true;
    if (b.r === null) return false;
    return b.r > 0.9 && b.r < 1.2 && b.mass > 0 && b.mass < 0.5;
  }

  /* ----------------------------------------------------------- arena bounds */

  /**
   * Work out the shape of the arena from the static bodies.
   *
   * bonk.io's maps are built from a handful of anchor bodies: the two goal
   * zones sit furthest out, the side walls sit a little inside them, and the
   * centre barrier and the map origin sit in the middle.  The extreme static
   * bodies therefore give us the goals, and the floor is where the players
   * stand.
   *
   * @returns {{minX:number,maxX:number,minY:number,maxY:number,floorY:number,
   *             goalLeft:number,goalRight:number,wallLeft:number,wallRight:number,
   *             midX:number,ceilingY:number}}
   */
  function computeArena(bodies, discs) {
    var xs = [];
    var minStaticY = Infinity;
    var maxStaticY = -Infinity;

    for (var i = 0; i < bodies.length; i++) {
      var b = bodies[i];
      if (b.type === 2) continue;             // only static geometry
      if (b.r !== null && b.r > 1.5) continue; // goal-zone markers
      xs.push(b.x);
      if (b.y < minStaticY) minStaticY = b.y;
      if (b.y > maxStaticY) maxStaticY = b.y;
    }
    if (!xs.length) return null;

    xs.sort(function (a, b) { return a - b; });
    // Deduplicate anchors that sit on the same spot.
    var unique = [];
    for (var j = 0; j < xs.length; j++) {
      if (!unique.length || xs[j] - unique[unique.length - 1] > 0.5) unique.push(xs[j]);
    }
    if (unique.length < 2) return null;

    var goalLeft = unique[0];
    var goalRight = unique[unique.length - 1];
    // The side walls are the next anchors inwards.
    var wallLeft = unique.length > 2 ? unique[1] : goalLeft;
    var wallRight = unique.length > 2 ? unique[unique.length - 2] : goalRight;
    var midX = (goalLeft + goalRight) / 2;

    // The floor: the lowest point a player can stand on.
    var floorY = -Infinity;
    for (var k = 0; k < discs.length; k++) {
      var bottom = discs[k].y + (discs[k].r || 1);
      if (bottom > floorY) floorY = bottom;
    }
    if (!isFinite(floorY)) {
      floorY = maxStaticY > -Infinity ? maxStaticY : 0;
    }

    return {
      minX: goalLeft,
      maxX: goalRight,
      minY: minStaticY,
      maxY: maxStaticY,
      floorY: floorY,
      ceilingY: minStaticY,
      goalLeft: goalLeft,
      goalRight: goalRight,
      wallLeft: wallLeft,
      wallRight: wallRight,
      midX: midX
    };
  }

  /* --------------------------------------------------------------- joints */

  /**
   * All joints in the world. A grapple is one of them; when it links our disc
   * to the ball we are holding the ball.
   */
  function readJoints(world) {
    var out = [];
    try {
      for (var j = world.GetJointList(); j; j = j.GetNext()) {
        var a = j.GetBodyA(), b = j.GetBodyB();
        var type = 0;
        try { type = j.GetType(); } catch (e) { /* older builds */ }
        var len = 0;
        try { len = j.GetLength(); } catch (e) { /* not a distance joint */ }
        out.push({ type: type, aId: bodyId(a), bId: bodyId(b), length: len });
      }
    } catch (e) { /* ignore */ }
    return out;
  }

  /* ------------------------------------------------------------- the hook */

  function installHook(module) {
    if (!module || !module.Dynamics) return false;
    var proto = module.Dynamics.b2World.prototype;
    if (proto.__wdbHooked) { phys.physics = module; phys.installed = true; return true; }
    var original = proto.Step;

    proto.Step = function () {
      var result = original.apply(this, arguments);
      try {
        readWorld(this);
      } catch (e) {
        phys.error = String(e && e.message || e);
      }
      return result;
    };
    proto.__wdbHooked = true;
    phys.physics = module;
    phys.installed = true;
    return true;
  }

  function readWorld(world) {
    var bodies = [];
    for (var b = world.GetBodyList(); b; b = b.GetNext()) bodies.push(readBody(b));

    var discs = [], ball = null;
    for (var i = 0; i < bodies.length; i++) {
      if (isDisc(bodies[i])) discs.push(bodies[i]);
      else if (!ball && isBall(bodies[i])) ball = bodies[i];
    }

    phys.tick++;
    phys.lastStepAt = now();
    phys.discs = discs;
    phys.ball = ball;
    phys.arena = computeArena(bodies, discs) || phys.arena;
    phys.joints = readJoints(world);
    phys.self = findSelf(discs);
  }

  /* -------------------------------------------------- who are we? (calibrate) */

  function now() {
    return (global.performance && global.performance.now) ? global.performance.now() : Date.now();
  }

  /** The disc we identified earlier, if it is still around. */
  function findSelf(discs) {
    if (phys.selfId === null) return null;
    for (var i = 0; i < discs.length; i++) {
      if (discs[i].id === phys.selfId) return discs[i];
    }
    phys.selfId = null;   // the round restarted and the slots were renumbered
    return null;
  }

  /**
   * We do not get told which physics body belongs to us, so we find out:
   * hold "right" for a few ticks and see which disc accelerates. The game
   * applies thrust only to the player whose input we send, so the disc that
   * speeds up is us.
   *
   * The state machine has to be called *before* the key is pressed, otherwise
   * the baseline already contains part of our own acceleration.
   */
  function calibrate() {
    if (phys.selfId !== null) return true;

    if (cal.state === 'idle') {
      cal.before = {};
      for (var i = 0; i < phys.discs.length; i++) {
        cal.before[phys.discs[i].id] = phys.discs[i].vx;
      }
      cal.ticks = 0;
      cal.state = 'armed';
      return false;
    }

    if (cal.state === 'armed') {
      cal.ticks++;
      if (cal.ticks < WDB.CFG.selfCalibrationTicks) return false;

      var best = null;
      var bestDelta = WDB.CFG.selfCalibrationDelta;
      for (var j = 0; j < phys.discs.length; j++) {
        var d = phys.discs[j];
        var prev = cal.before[d.id];
        if (prev === undefined) continue;
        var delta = d.vx - prev;
        if (delta > bestDelta) { bestDelta = delta; best = d; }
      }
      cal.state = 'idle';
      if (best) {
        phys.selfId = best.id;
        return true;
      }
      return false;
    }
    return false;
  }

  var cal = { state: 'idle', before: {}, ticks: 0 };

  function resetCalibration() {
    cal.state = 'idle';
    phys.selfId = null;
  }

  /* ------------------------------------------------------------ public API */

  WDB.phys = {
    state: phys,
    install: function () {
      if (phys.installed) return true;
      var module = findPhysicsModule();
      if (!module) return false;
      return installHook(module);
    },
    /** Called on every controller tick: returns true when we know who we are. */
    calibrate: calibrate,
    resetCalibration: resetCalibration,
    isReady: function () { return phys.installed && phys.discs.length > 0; },
    self: function () { return phys.self; },
    discs: function () { return phys.discs; },
    ball: function () { return phys.ball; },
    arena: function () { return phys.arena; },
    joints: function () { return phys.joints; },
    tick: function () { return phys.tick; }
  };
})(typeof window !== 'undefined' ? window : globalThis);
