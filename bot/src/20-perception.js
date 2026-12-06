/**
 * 20-perception.js — turn raw physics bodies into a symmetric game state.
 *
 * Two ideas drive this module:
 *
 * 1. Everything is mirrored. The bot always plays "as if" it were on the left
 *    side of the map, so one policy works for both teams.
 * 2. Only relative quantities matter. The feature vector is built from
 *    ball-vs-me, me-vs-goal and me-vs-arena, never from absolute pixels.
 *
 * Units: the physics runs in metres (the map is 730 px wide = 60.83 m), so we
 * work in metres throughout and convert to pixels only for the trace format.
 */
(function (global) {
  'use strict';

  var WDB = global.WDB || (global.WDB = {});
  var util = WDB.util;

  /* Feature layout (mirrored frame). Keep in sync with train/dataset.py. */
  var FEATURES = [
    'ball_dx',        // 0  ball position relative to me, x
    'ball_dy',        // 1  ball position relative to me, y
    'ball_vx',        // 2  ball velocity, x
    'ball_vy',        // 3  ball velocity, y
    'self_vx',        // 4  my velocity, x
    'self_vy',        // 5  my velocity, y
    'on_floor',       // 6  1 when I am standing on the ground
    'holding_ball',   // 7  1 when my grapple holds the ball
    'ball_side',      // 8  +1 ball on my side, -1 on theirs, 0 neutral
    'kickoff',        // 9  1 during the opening scramble
    'ball_height',    // 10 height of the ball above the floor
    'self_height',    // 11 my height above the floor
    'ball_distance',  // 12 distance to the ball
    'grapple_ready',  // 13 1 when the ball is close enough to grapple
    'enemy_dx',       // 14 nearest opponent relative to me, x
    'enemy_dy'        // 15 nearest opponent relative to me, y
  ];
  var FEATURE_COUNT = FEATURES.length;

  /* --------------------------------------------------------------- helpers */

  function mirrorSign(side) {
    return side === 'right' ? -1 : 1;
  }

  /**
   * Build the symmetric state used by both the expert controller and the
   * learned policy.
   *
   * `side` is which half of the map we belong to. It is passed in (the round
   * tracker decides it at the kickoff) because deriving it from our own
   * position would flip the whole mirrored frame every time the disc
   * crossed the middle of the map.
   */
  function buildState(self, ball, discs, arena, joints, side) {
    if (!self || !arena) return null;

    var midX = (arena.minX + arena.maxX) / 2;
    var floorY = arena.floorY;
    if (!side) side = self.x < midX ? 'left' : 'right';
    var sign = mirrorSign(side);

    /* The goal we attack.
     *
     * A team scores by getting the ball into the goal *pocket* at the far
     * end. The pocket is a wide box; the ball has to touch it, so the line
     * the ball's centre crosses is the pocket's inner edge plus one ball
     * radius. The map knows where that is, and the physics module shifts it
     * into the live world (arena.goalLineLeft / arena.goalLineRight).
     *
     * A team always attacks the pocket on the *other* side of the map from
     * the half it owns: the team on the left half attacks the right pocket
     * and vice versa. */
    var attackGoalX = side === 'left' ? arena.goalLineRight : arena.goalLineLeft;
    var ownGoalX = side === 'left' ? arena.goalLineLeft : arena.goalLineRight;
    // Without the map (the origin could not be recovered) fall back to the
    // outer edges of the arena, which is worse but keeps the bot moving.
    if (attackGoalX === null || attackGoalX === undefined) {
      attackGoalX = side === 'left' ? arena.maxX : arena.minX;
    }
    if (ownGoalX === null || ownGoalX === undefined) {
      ownGoalX = side === 'left' ? arena.minX : arena.maxX;
    }
    var goal = {
      x: attackGoalX,
      y: floorY,
      // where the ball has to get to: the line that scores
      lineX: attackGoalX
    };

    var opponents = [];
    for (var i = 0; i < discs.length; i++) {
      var d = discs[i];
      // Compare by id, not by object identity: the caller may hand us a
      // different object for the same disc.
      if (d === self || (self.id !== null && d.id === self.id)) continue;
      opponents.push({
        x: d.x, y: d.y, vx: d.vx, vy: d.vy,
        distance: util.hyp(d.x - self.x, d.y - self.y),
        sameSide: (d.x < midX) === (side === 'left')
      });
    }
    opponents.sort(function (a, b) { return a.distance - b.distance; });
    var enemy = opponents[0] || null;

    // Holding the ball means a joint (the grapple) links our disc and the
    // ball. The joint type varies between game versions, so we look at the
    // bodies instead of the type.
    var holding = false;
    if (ball && joints) {
      for (var j = 0; j < joints.length; j++) {
        var a = joints[j].aId, b = joints[j].bId;
        if ((a === self.id && b === ball.id) || (b === self.id && a === ball.id)) {
          holding = true;
          break;
        }
      }
    }

    // A disc is one metre tall, so its centre rests ~1 m above the floor.
    var onFloor = (floorY - self.y) < 1.8 && (floorY - self.y) > -0.6;

    var state = {
      self: {
        x: self.x, y: self.y, vx: self.vx, vy: self.vy,
        id: self.id, onFloor: onFloor,
        team: self.team === undefined ? null : self.team
      },
      ball: ball ? {
        x: ball.x, y: ball.y, vx: ball.vx, vy: ball.vy, id: ball.id,
        distance: util.hyp(ball.x - self.x, ball.y - self.y)
      } : null,
      opponents: opponents,
      enemy: enemy,
      arena: arena,
      midX: midX,
      floorY: floorY,
      goal: goal,
      ownGoalX: ownGoalX,
      side: side,
      sign: sign,
      holdingBall: holding,
      joints: joints || [],
      kickoff: !!(ball && Math.abs(ball.x - midX) < 3 && Math.abs(ball.vx) < 1 && Math.abs(ball.vy) < 1)
    };
    state.features = features(state);
    return state;
  }

  /* -------------------------------------------------------------- features */

  function features(state) {
    var f = new Float32Array(FEATURE_COUNT);
    var me = state.self;
    var b = state.ball;
    var m = state.sign;
    var floor = state.floorY;

    f[4] = me.vx * m / 8;
    f[5] = me.vy / 8;
    f[6] = me.onFloor ? 1 : 0;
    f[7] = state.holdingBall ? 1 : 0;
    f[9] = state.kickoff ? 1 : 0;

    if (b) {
      var dx = b.x - me.x, dy = b.y - me.y;
      f[0] = dx * m / 12;
      f[1] = dy / 12;
      f[2] = b.vx * m / 12;
      f[3] = b.vy / 12;
      var ours = state.side === 'left' ? b.x < state.midX : b.x > state.midX;
      f[8] = ours ? 1 : -1;
      f[10] = (floor - b.y) / 12;
      f[12] = util.hyp(dx, dy) / 20;
      f[13] = (util.hyp(dx, dy) - (b.r || 1)) <= WDB.CFG.grabRange &&
              (util.hyp(dx, dy) - (b.r || 1)) < (floor - me.y) ? 1 : 0;
    }

    f[11] = (floor - me.y) / 12;

    var e = state.enemy;
    if (e) {
      f[14] = (e.x - me.x) * m / 20;
      f[15] = (e.y - me.y) / 20;
    }

    for (var i = 0; i < FEATURE_COUNT; i++) {
      if (!isFinite(f[i])) f[i] = 0;
      f[i] = util.clamp(f[i], -5, 5);
    }
    return f;
  }

  WDB.perception = {
    FEATURES: FEATURES,
    FEATURE_COUNT: FEATURE_COUNT,
    buildState: buildState
  };
})(typeof window !== 'undefined' ? window : globalThis);
