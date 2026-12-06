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
    mapGeometry: null,      // the map's geometry, in map metres
    liveOrigin: null,       // where the map origin ended up in the live world
    round: null,            // the round we are in and how it went
    selfId: null,           // arrayID of our own disc (null = not identified yet)
    ourTeam: null,          // the team we play for (it never changes)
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

  /* ------------------------------------------------------- map based geometry */

  /**
   * The map's geometry (walls, goal areas, floor) in *map metres*, handed over
   * by the runner. The live world is the map shifted by the position of the
   * map origin, which we recover from the ball: it waits for the kickoff at a
   * known spot in the map.
   *
   * The live bodies are only anchors - the body on each side sits in the
   * middle of the goal pocket, not on the wall - so the anchors alone put
   * the walls 15 m off. The map tells us the truth.
   */
  var mapGeometry = null;
  var liveOrigin = null;

  function setMapGeometry(geometry) {
    mapGeometry = geometry || null;
    liveOrigin = null;          // recompute with the new geometry
  }

  /**
   * Where did the map end up in the live world?
   *
   * The live world has exactly the map's static bodies, only shifted. So we
   * line them up: try every live body against every map body, keep the shift
   * that puts the whole map on top of the live world, and use it to place the
   * walls where the map says they are.
   *
   * (Guessing the shift from the ball's position does not work: the ball is
   * only at the kickoff spot for a moment, and when it is somewhere else the
   * guess puts the walls in the wrong place — which is how the bot decided
   * it had scored when the ball was nowhere near a goal.)
   */
  function recoverOrigin(liveAnchors) {
    if (!mapGeometry || !mapGeometry.anchors || !mapGeometry.anchors.length) return null;
    var mapAnchors = mapGeometry.anchors;
    if (!liveAnchors.length) return null;

    var best = null, bestError = Infinity;
    for (var i = 0; i < liveAnchors.length; i++) {
      for (var j = 0; j < mapAnchors.length; j++) {
        var dx = liveAnchors[i].x - mapAnchors[j].x;
        var dy = liveAnchors[i].y - mapAnchors[j].y;
        var error = 0;
        for (var k = 0; k < mapAnchors.length; k++) {
          var tx = mapAnchors[k].x + dx;
          var ty = mapAnchors[k].y + dy;
          var near = nearestAnchor(liveAnchors, tx, ty);
          error += near * near;
        }
        if (error < bestError) { bestError = error; best = { x: dx, y: dy }; }
      }
    }

    // An average error of more than half a metre means we lined the wrong
    // bodies up; better to wait than to place the walls in the wrong spot.
    if (!best || bestError / mapAnchors.length > 0.25) return null;
    return best;
  }

  function nearestAnchor(liveAnchors, x, y) {
    var best = Infinity;
    for (var i = 0; i < liveAnchors.length; i++) {
      var dx = liveAnchors[i].x - x;
      var dy = liveAnchors[i].y - y;
      var d = dx * dx + dy * dy;
      if (d < best) best = d;
    }
    return Math.sqrt(best);
  }

  /** Find the shift between the map and the live world, once. */
  function updateOrigin(arena) {
    if (!mapGeometry || liveOrigin || !arena) return;
    var origin = recoverOrigin(arena.anchors || []);
    if (origin) liveOrigin = origin;
  }

  /** Replace the anchor based walls with the real ones from the map. */
  /**
   * The live world has the map's static bodies, only shifted. Once the shift
   * is known the walls are placed where the *map* says they are, which is the
   * only way to get them right: the live anchors sit in the middle of the
   * goal pockets, not on the wall.
   *
   * The goal lines matter most. The ball scores when it *touches* the goal
   * pocket, so the line the ball's centre has to cross is the pocket's inner
   * edge plus one ball radius: map x = -637.5 px and +637.5 px for "WeiRd
   * DeAth BalL", i.e. -53.125 m and +53.125 m from the map origin. Reading
   * the goal off the wrong shape (the thin +-365 px bars, which are the
   * edges of the visible map) puts the goal 22.7 m out — further than the
   * ball can ever get, so the goal would never be detected at all.
   */
  function applyMapGeometry(arena) {
    if (!arena || !mapGeometry || !liveOrigin) return arena;
    if (mapGeometry.wallLeft === null || mapGeometry.wallRight === null) return arena;
    arena.wallLeft = liveOrigin.x + mapGeometry.wallLeft;
    arena.wallRight = liveOrigin.x + mapGeometry.wallRight;
    if (mapGeometry.goalLineLeft !== null && mapGeometry.goalLineLeft !== undefined) {
      arena.goalLineLeft = liveOrigin.x + mapGeometry.goalLineLeft;
    }
    if (mapGeometry.goalLineRight !== null && mapGeometry.goalLineRight !== undefined) {
      arena.goalLineRight = liveOrigin.x + mapGeometry.goalLineRight;
    }
    arena.goalTeamLeft = mapGeometry.goalTeamLeft;
    arena.goalTeamRight = mapGeometry.goalTeamRight;
    arena.mapOrigin = liveOrigin;
    return arena;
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
    var anchors = [];
    for (var i = 0; i < bodies.length; i++) {
      var b = bodies[i];
      if (b.type === 2) continue;             // only static geometry
      if (b.r !== null && b.r > 1.5) continue; // goal-zone markers
      anchors.push({ x: b.x, y: b.y });
    }
    return buildArena(anchors, discs);
  }

  function buildArena(anchors, discs) {
    var xs = [];
    var minStaticY = Infinity;
    var maxStaticY = -Infinity;

    for (var i = 0; i < anchors.length; i++) {
      var a = anchors[i];
      xs.push(a.x);
      if (a.y < minStaticY) minStaticY = a.y;
      if (a.y > maxStaticY) maxStaticY = a.y;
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
    // The side walls are the next anchors inwards. This is only a guess: the
    // map knows exactly where the walls are, so the guess is replaced as soon
    // as the origin is known (see applyMapGeometry).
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
      // The lines the ball's centre has to cross to score. They are filled in
      // from the map (see applyMapGeometry); until then we cannot tell a
      // goal from a ball that merely rolled into the corner.
      goalLineLeft: null,
      goalLineRight: null,
      goalTeamLeft: null,
      goalTeamRight: null,
      midX: midX,
      anchors: anchors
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

    var hadSelf = phys.self !== null;
    phys.tick++;
    phys.lastStepAt = now();
    phys.discs = discs;
    phys.ball = ball;
    var arena = computeArena(bodies, discs);
    if (arena) {
      updateOrigin(arena);
      phys.arena = applyMapGeometry(arena);
    }
    phys.joints = readJoints(world);
    phys.self = findSelf(discs);

    // Our disc vanished: the ball got us.
    if (hadSelf && !phys.self) round.died = true;

    // The arena is only reliable once the geometry has been seen.
    if (phys.arena) observeRound(phys.self, phys.ball, phys.arena, phys.discs);
  }

  /* -------------------------------------------------- who are we? (calibrate) */

  function now() {
    return (global.performance && global.performance.now) ? global.performance.now() : Date.now();
  }

  /** The disc we identified earlier, if it is still around. */
  /**
   * Which disc is ours?
   *
   * Three sources of truth, in the order they are trusted:
   *
   *   1. The disc we locked onto before, as long as it is still there.
   *   2. Our **team**. The team never changes during a match, and in a 1v1
   *      the opponent is on the other team — so once we know our team there
   *      is only ever one disc that can be us. This is what makes the
   *      identification survive a respawn, which gives the disc a new id.
   *   3. The player id the lobby knows us by, which works until the first
   *      respawn renumbers the bodies.
   *
   * Only when none of those work does the calibration take over.
   */
  function findSelf(discs) {
    if (phys.selfId !== null) {
      for (var i = 0; i < discs.length; i++) {
        if (discs[i].id === phys.selfId) return discs[i];
      }
      phys.selfId = null;   // we died and the body is gone
    }

    // Our team: in a 1v1 there is exactly one disc on it.
    if (phys.ourTeam !== null && phys.ourTeam !== undefined) {
      for (var t = 0; t < discs.length; t++) {
        if (discs[t].team === phys.ourTeam) {
          phys.selfId = discs[t].id;
          return discs[t];
        }
      }
    }

    // The lobby knows every player by an id. When the physics body carries
    // the same id, that body is us and there is nothing to guess.
    var lobbyId = WDB.CFG.lobbyId;
    if (lobbyId !== null && lobbyId !== undefined) {
      for (var j = 0; j < discs.length; j++) {
        if (discs[j].id === lobbyId) {
          phys.selfId = lobbyId;
          if (discs[j].team !== null && discs[j].team !== undefined) {
            phys.ourTeam = discs[j].team;
          }
          return discs[j];
        }
      }
    }
    return null;
  }

  /**
   * We do not get told which physics body belongs to us, so we find out:
   * hold a key for a few ticks and see which disc moves the way we expect.
   * The game applies thrust only to the player whose input we send, so the
   * disc that moves is us.
   *
   * Which key we hold matters when two bots share the room: if both hold
   * "right", each of them sees the other one's disc speed up as well and
   * cannot tell which is which. Every bot is therefore given its own probe
   * (see CFG.calibrationKey / CFG.calibrationSign).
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

      var sign = WDB.CFG.calibrationSign === -1 ? -1 : 1;
      var best = null;
      var bestDelta = WDB.CFG.selfCalibrationDelta;
      for (var j = 0; j < phys.discs.length; j++) {
        var d = phys.discs[j];
        // Our team never changes, and in a 1v1 the opponent is on the other
        // one, so a disc of the wrong team is never us.
        if (phys.ourTeam !== null && phys.ourTeam !== undefined && d.team !== phys.ourTeam) continue;
        var prev = cal.before[d.id];
        if (prev === undefined) continue;
        var delta = (d.vx - prev) * sign;
        if (delta > bestDelta) { bestDelta = delta; best = d; }
      }
      cal.state = 'idle';
      if (best) {
        phys.selfId = best.id;
        if (best.team !== null && best.team !== undefined) phys.ourTeam = best.team;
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
    // The team survives: it is a property of the player, not of the body.
  }

  /* --------------------------------------------------------- round outcomes */

  /**
   * Tracking of what happens during a round, so that the training data can be
   * filtered by outcome ("only learn from the rounds we won").
   *
   * A round ends when the ball is back at the kickoff spot and standing
   * still. During a round we watch for:
   *
   *   goalForUs    the ball got past the wall we are attacking
   *   goalAgainst  the ball got past the wall behind us
   *   died         our disc disappeared (the ball killed us)
   */
  var round = {
    id: 0,
    phase: 'idle',       // 'idle' | 'playing' | 'finished'
    centerTicks: 0,
    side: null,          // 'left' or 'right', fixed for the whole round
    goalForUs: false,
    goalAgainst: false,
    died: false,
    opponentDied: false,   // the other team's disc was wiped out
    opponentIds: null,     // the ids we knew them by when the round started
    minBallX: Infinity,  // how far the ball travelled this round
    maxBallX: -Infinity,
    result: null,
    reason: '',
    pending: null        // the finished round, waiting to be picked up
  };

  var CENTER_TICKS_TO_END = 5;   // ~150 ms at 30 Hz

  phys.round = round;   // the state object wants the live tracker too

  /**
   * Which half of the map is ours?
   *
   * The obvious answer — "the half our disc is standing in" — is wrong: the
   * disc crosses the middle all the time, and every time it does, the whole
   * mirrored frame flips and the bot starts walking towards the other net.
   *
   * What does not change is the *team*. A team always spawns on its own
   * half, so at the kickoff — the one moment when everybody is still at
   * their spawn — every disc tells us which half its team owns. We learn
   * that map once and then look our own team up in it.
   *
   * Learning it from *all* the discs, rather than only from our own, means
   * a bot that briefly locked onto the wrong disc cannot poison the map.
   */
  var teamSide = {};   // team id -> 'left' | 'right'

  function learnTeamSides(discs, arena) {
    if (!discs || !discs.length) return;
    var midX = (arena.minX + arena.maxX) / 2;
    for (var i = 0; i < discs.length; i++) {
      var d = discs[i];
      if (d.team === null || d.team === undefined) continue;
      // Only learn from a disc that is clearly on its own half. A disc that
      // is still near the middle (the countdown, a respawn) would poison the
      // map, and the next kickoff will do better.
      if (Math.abs(d.x - midX) < 10) continue;
      teamSide[d.team] = d.x < midX ? 'left' : 'right';
    }
  }

  function resolveSide(self, arena) {
    if (!self) return round.side;
    var team = self.team;

    if (team !== null && team !== undefined && teamSide[team]) {
      return teamSide[team];
    }

    // We do not know our team yet (or the game does not tell us): fall back
    // to our position. This is only used at the kickoff, so it is the
    // position we spawned at.
    var midX = (arena.minX + arena.maxX) / 2;
    return self.x < midX ? 'left' : 'right';
  }

  function observeRound(self, ball, arena, discs) {
    if (!arena || !ball) return;

    var midX = (arena.minX + arena.maxX) / 2;
    var mid = midX;
    var atCenter = Math.abs(ball.x - mid) < 3 && Math.abs(ball.vx) < 1;
    round.centerTicks = atCenter ? round.centerTicks + 1 : 0;

    if (round.phase === 'playing') {
      // The side is fixed for the whole round: it is decided at the
      // kickoff, when everybody is still on its own half.
      var onLeft = round.side !== 'right';
      // A goal is the ball *touching* the goal pocket, so the line to cross
      // is the pocket's inner edge (the ball's centre stops one radius
      // short of it). The lines come from the map; without them we cannot
      // tell a goal from a ball that merely rolled into the corner.
      var ourLine = onLeft ? arena.goalLineRight : arena.goalLineLeft;
      var theirLine = onLeft ? arena.goalLineLeft : arena.goalLineRight;

      if (ourLine !== null && ourLine !== undefined) {
        if (onLeft) {
          if (ball.x > ourLine) round.goalForUs = true;
          if (theirLine !== null && theirLine !== undefined && ball.x < theirLine) round.goalAgainst = true;
        } else {
          if (ball.x < ourLine) round.goalForUs = true;
          if (theirLine !== null && theirLine !== undefined && ball.x > theirLine) round.goalAgainst = true;
        }
      }
      if (ball.x < round.minBallX) round.minBallX = ball.x;
      if (ball.x > round.maxBallX) round.maxBallX = ball.x;

      // The opponent is gone: the round is ours.
      if (!round.opponentDied && round.opponentIds && round.opponentIds.length && discs) {
        var present = {};
        for (var q = 0; q < discs.length; q++) {
          if (discs[q]) present[discs[q].id] = true;
        }
        for (var r = 0; r < round.opponentIds.length; r++) {
          if (!present[round.opponentIds[r]]) { round.opponentDied = true; break; }
        }
      }

      // A round is only over once the ball has actually been played: during
      // the countdown it just sits at the kickoff spot.
      if (round.centerTicks >= CENTER_TICKS_TO_END &&
          round.maxBallX - round.minBallX > 2) {
        closeRound();
      }
      return;
    }

    if (round.phase === 'finished') {
      // The result has been picked up and the ball is moving again: the next
      // round has begun.
      if (!round.pending && !atCenter) startRound(ball, self, arena, discs);
      return;
    }

    // idle: the first kickoff of the match.
    if (!atCenter) startRound(ball, self, arena, discs);
  }

  function closeRound() {
    if (round.opponentDied && round.died) {
      // Both discs died: the game calls it a draw, and we do not learn from it.
      round.result = 'unknown';
      round.reason = 'draw';
    } else if (round.opponentDied) {
      // This is the *real* win condition: a point is scored when one team is
      // wiped out. The ball killing the other team's disc is one way to get
      // there; the ball reaching the goal pocket is another.
      round.result = 'win';
      round.reason = 'kill';
    } else if (round.goalForUs) {
      round.result = 'win';
      round.reason = 'goal';
    } else if (round.died) {
      round.result = 'loss';
      round.reason = 'death';
    } else if (round.goalAgainst) {
      round.result = 'loss';
      round.reason = 'conceded';
    } else {
      round.result = 'unknown';
      round.reason = 'timeout';
    }
    round.phase = 'finished';
    round.pending = { id: round.id, result: round.result, reason: round.reason };
  }

  /** Start a fresh round, clearing the outcome flags. */
  function startRound(ball, self, arena, discs) {
    resetRound(ball);
    // Everybody is at their spawn right now, so this is the moment to learn
    // which half belongs to which team.
    learnTeamSides(discs, arena);
    round.side = resolveSide(self, arena);
    round.opponentIds = opponentIds(discs, self);
  }

  /**
   * The ids of the discs that are not ours.
   *
   * A point in this game is scored when one team is wiped out, so the
   * opponent vanishing is the win signal — much more reliable than watching
   * where the ball is, because the ball reaches the goal pocket *and* kills
   * on contact, and only the second one is visible from the ball alone.
   */
  function opponentIds(discs, self) {
    var ids = [];
    if (!discs) return ids;
    var ourTeam = phys.ourTeam;
    for (var i = 0; i < discs.length; i++) {
      var d = discs[i];
      if (!d) continue;
      if (self && d.id !== null && d.id === self.id) continue;
      if (ourTeam !== null && ourTeam !== undefined &&
          d.team !== null && d.team !== undefined && d.team === ourTeam) continue;
      if (d.id !== null && d.id !== undefined) ids.push(d.id);
    }
    return ids;
  }

  function resetRound(ball) {
    round.id++;
    round.phase = 'playing';
    round.centerTicks = 0;
    round.goalForUs = false;
    round.goalAgainst = false;
    round.died = false;
    round.opponentDied = false;
    round.opponentIds = null;
    round.minBallX = ball ? ball.x : Infinity;
    round.maxBallX = ball ? ball.x : -Infinity;
    round.result = null;
    round.reason = '';
  }

  /** Forget everything about the current round (used by the tests). */
  function resetRounds() {
    round.id = 0;
    round.phase = 'idle';
    round.centerTicks = 0;
    round.side = null;
    round.goalForUs = false;
    round.goalAgainst = false;
    round.died = false;
    round.opponentDied = false;
    round.opponentIds = null;
    round.minBallX = Infinity;
    round.maxBallX = -Infinity;
    round.result = null;
    round.reason = '';
    round.pending = null;
    teamSide = {};
    phys.ourTeam = null;
    phys.selfId = null;
  }

  /** Hand the finished round to the caller (the recorder) exactly once. */
  function consumeRound() {
    if (!round.pending) return null;
    var finished = round.pending;
    round.pending = null;
    return finished;
  }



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
    round: function () { return round; },
    consumeRound: consumeRound,
    resetRounds: resetRounds,
    /** Build the arena from a list of live anchors (used by the tests). */
    arenaFrom: function (anchors) {
      var arena = buildArena(anchors || [], phys.discs);
      if (!arena) return null;
      updateOrigin(arena);
      return applyMapGeometry(arena);
    },
    /** Feed one observation into the round tracker (also used by the tests). */
    observe: observeRound,
    setMapGeometry: setMapGeometry,
    tick: function () { return phys.tick; }
  };
})(typeof window !== 'undefined' ? window : globalThis);
