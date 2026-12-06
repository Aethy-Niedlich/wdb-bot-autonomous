/**
 * 30-expert.js — the rule based "teacher" policy.
 *
 * The expert is the reference player: it is used (a) to bootstrap the bot when
 * no learned policy exists yet and (b) as the demonstrator that produces the
 * training data the neural policy later imitates.
 *
 * Game rules it encodes:
 *   - The ball kills. Touching it ends your life, so the first job of the
 *     controller is to never be where the ball is going.
 *   - The grapple latches onto the *nearest* object in reach, so the ball can
 *     only be grabbed when it is clearly closer than the floor.
 *   - A jump starts by grappling the ground: Z alone is a low jump, Z+Up is a
 *     high jump, Z+Up+X is the super jump.
 *   - Each side defends the gap at the bottom of its own wall.
 */
(function (global) {
  'use strict';

  var WDB = global.WDB || (global.WDB = {});
  var util = WDB.util;

  /* ------------------------------------------------------------- prediction */

  /**
   * Cheap forward simulation of the ball: gravity, floor bounce and wall
   * bounce. Returns the position of the ball `t` seconds from now.
   */
  function predictBall(state, t) {
    var b = state.ball;
    if (!b) return null;
    var cfg = WDB.CFG;
    var g = cfg.gravity;
    var x = b.x, y = b.y, vx = b.vx, vy = b.vy;
    var dt = 1 / 60;
    var steps = Math.min(240, Math.ceil(t / dt));
    var arena = state.arena;
    // The ball cannot leave the arena through the goal pockets: the pocket
    // is where it scores, so the ball stops there.
    var minX = (arena.goalLineLeft !== null && arena.goalLineLeft !== undefined) ? arena.goalLineLeft : arena.minX;
    var maxX = (arena.goalLineRight !== null && arena.goalLineRight !== undefined) ? arena.goalLineRight : arena.maxX;

    for (var i = 0; i < steps; i++) {
      vy -= g * dt;
      x += vx * dt;
      y += vy * dt;

      if (x < minX) { x = minX; vx = Math.abs(vx) * cfg.bounce; }
      else if (x > maxX) { x = maxX; vx = -Math.abs(vx) * cfg.bounce; }

      if (y < arena.minY) { y = arena.minY; vy = Math.abs(vy) * cfg.bounce; }
      else if (y > state.floorY) {
        y = state.floorY;
        if (vy < 0) vy = -vy * cfg.bounce;
        vx *= 1 - cfg.slide;      // the ball loses energy while rolling
      }
    }
    return { x: x, y: y, vx: vx, vy: vy };
  }

  /** Time until the ball reaches the height of the player, if it does. */
  function timeToMyHeight(state) {
    var b = state.ball, me = state.self;
    if (!b) return Infinity;
    var dy = me.y - b.y;
    if (Math.abs(dy) < 0.4) return 0;
    if (b.vy === 0) return Infinity;
    var t = dy / b.vy;
    return t > 0 ? t : Infinity;
  }

  /* --------------------------------------------------------------- helpers */

  function add(keys, name) { keys.add(name); }

  function moveToward(keys, state, tx, ty, speed) {
    var me = state.self;
    var dx = tx - me.x;
    var dy = ty - me.y;

    if (Math.abs(dx) > 0.6) add(keys, dx > 0 ? 'right' : 'left');
    if (Math.abs(dy) > 0.8) add(keys, dy > 0 ? 'down' : 'up');
    return util.hyp(dx, dy);
  }

  /** Move so that we approach a point while keeping a desired speed. */
  function approach(keys, state, tx, ty) {
    var me = state.self;
    var dx = tx - me.x;
    if (Math.abs(dx) > 0.4) {
      // brake when we are already fast and close
      var want = dx > 0 ? 'right' : 'left';
      if (Math.abs(me.vx) > WDB.CFG.approachSpeed && Math.abs(dx) < 2.5) {
        add(keys, dx > 0 ? 'left' : 'right');
      } else {
        add(keys, want);
      }
    }
  }

  /** A jump: grapple the ground, optionally with up / heavy. */
  function jump(keys, type) {
    add(keys, 'grapple');
    if (type === 'high' || type === 'super') add(keys, 'up');
    if (type === 'super') add(keys, 'heavy');
  }

  /* ------------------------------------------------------------------ rules */

  /**
   * Decide which controls to hold this tick.
   * Returns { keys: Set<string>, why: string }.
   */
  function decide(state) {
    var keys = new Set();
    if (!state) return { keys: keys, why: 'no state' };

    var me = state.self;
    var ball = state.ball;
    var why = 'idle';

    if (!ball) {
      // Nothing to chase: hold the middle so we can react to a kickoff.
      approach(keys, state, state.midX, state.floorY - 1.2);
      return { keys: keys, why: 'no ball, hold mid' };
    }

    var toMe = util.hyp(ball.x - me.x, ball.y - me.y);
    var closingX = (ball.x - me.x) * ball.vx < 0;   // moving towards us in x
    var closingY = (ball.y - me.y) * ball.vy < 0;
    var closing = closingX || closingY;

    /* 1. Am I about to be hit? Move out of the way. */
    var impactT = timeToMyHeight(state);
    var danger = closing && impactT < 0.55 && toMe < 7;

    if (danger) {
      why = 'dodge the ball';
      // Move perpendicular to the ball's travel direction, preferring the
      // side that takes us away from it.
      var speed = Math.max(1, util.hyp(ball.vx, ball.vy));
      var perpX = -ball.vy / speed, perpY = ball.vx / speed;
      if (perpX * (me.x - ball.x) < 0) { perpX = -perpX; perpY = -perpY; }

      if (me.onFloor && Math.abs(perpX) < 0.6) {
        // The ball comes straight at us: hop over it.
        jump(keys, 'high');
        why = 'dodge by jumping';
        if (perpY > 0) { perpX = 0; perpY = 0; }   // straight up
      }
      var tx = me.x + perpX * 5;
      var ty = me.y + perpY * 5;
      if (ty > state.floorY - 0.8) ty = state.floorY - 0.8;
      moveToward(keys, state, tx, ty);
      return { keys: keys, why: why };
    }

    /* 2. We already hold the ball: go for the kill. */
    if (state.holdingBall) {
      why = 'carry the ball to their goal';
      var target = state.enemy && state.enemy.distance < 6 ? state.enemy : state.goal;
      approach(keys, state, target.x, target.y - 1.0);
      // Swing the ball overhead when an opponent is close.
      if (state.enemy && state.enemy.distance < 4.5) {
        add(keys, 'up');
        why = 'swing at the opponent';
      }
      return { keys: keys, why: why };
    }

    /* 3. The ball is free: intercept it. */
    var target = predictBall(state, 0.35);
    if (!target) target = ball;

    var dBall = util.hyp(ball.x - me.x, ball.y - me.y);
    var dFloor = state.floorY - me.y;          // ~1.0 m standing, more in the air

    /* 3a. Airborne next to the ball: grab it.
     *
     * The grapple latches onto the *nearest* object. A standing player is
     * about 1.5 m above a ball that rests on the floor while the floor is
     * only 1 m away, so the grapple would always take the ground. Catching
     * the ball therefore means jumping to its height first and grappling
     * again in mid air — but only once the ball is nearer than the ground
     * is, which is what actually decides the grapple target. */
    if (!me.onFloor && dBall < WDB.CFG.grabRange && dBall < dFloor + 0.3) {
      why = 'grab the ball from the air';
      add(keys, 'grapple');
      return { keys: keys, why: why };
    }

    /* 3b. On the ground: jump at the ball to reach its height.
     *
     * A ball resting on the floor sits *below* a standing player, so it
     * needs a plain hop; a ball that is flying needs the high jump.
     *
     * Never hop towards a ball that is already coming at us: the hop takes
     * us straight into it and the ball kills on contact. */
    var ballClosing = (ball.x - me.x) * ball.vx < 0 || (ball.y - me.y) * ball.vy < 0;
    if (me.onFloor && dBall < 8.0 && dFloor < dBall && !(ballClosing && dBall < 4.0)) {
      var ballAbove = (ball.y - me.y) > 0.6;
      why = ballAbove ? 'jump at the ball' : 'hop at the ball';
      jump(keys, ballAbove ? 'high' : 'regular');
      approach(keys, state, ball.x, me.y);
      return { keys: keys, why: why };
    }

    /* 3c. The ball is loose on our side and an opponent is closing in:
     *     stand between the ball and the net we defend.
     *
     *     ownGoalX is the net we defend; state.goal is the one we attack.
     *     This replaces the chase: covering is worth more than chasing, and
     *     mixing the two would press both directions at once. */
    if (state.enemy && state.enemy.sameSide && toMe < 10) {
      var betweenX = (ball.x + state.ownGoalX) / 2;
      if (Math.abs(betweenX - me.x) > 1.5) {
        why = 'cover our goal';
        approach(keys, state, betweenX, me.y);
        return { keys: keys, why: why };
      }
    }

    /* 3d. Too far away: walk to the predicted landing spot. */
    why = 'chase the ball';
    approach(keys, state, target.x, state.floorY - 0.8);
    return { keys: keys, why: why };
  }

  WDB.expert = {
    decide: decide,
    predictBall: predictBall
  };
})(typeof window !== 'undefined' ? window : globalThis);
