/**
 * 60-recorder.js — training data capture.
 *
 * Every decision is written as one NDJSON line. The format is deliberately
 * boring so that the Python trainer can stream it without loading everything
 * into memory:
 *
 *   {"n":128,"t":4211.5,"f":[...16 floats...],"a":37,"src":"expert","why":"chase the ball",
 *    "s":{"bx":12.4,"by":8.1,"bvx":-3.0,"bvy":0.0,"px":20.2,"py":8.0,"onF":true,"hold":false}}
 *
 * `a` is the control bit mask the bot actually applied, `f` the feature vector
 * it saw, `src` whether the expert or the learned policy produced it.
 */
(function (global) {
  'use strict';

  var WDB = global.WDB || (global.WDB = {});

  var recorder = {
    enabled: false,
    lines: [],
    lineCount: 0,
    maxLines: 200000,      // ~1.8 h at 30 Hz
    startedAt: 0,
    round: 0,              // the round the rows below belong to
    rounds: []             // the finished rounds and how they went
  };

  function start() {
    recorder.enabled = true;
    recorder.startedAt = Date.now();
    recorder.lines = [];
    recorder.lineCount = 0;
    recorder.round = 0;
    recorder.rounds = [];
  }

  function stop() { recorder.enabled = false; }

  /** Called when a round finishes, so the data can be filtered by outcome. */
  function endRound(id, result, reason) {
    if (!recorder.enabled) return;
    var entry = {
      type: 'round',
      round: id,
      result: result || 'unknown',
      reason: reason || ''
    };
    recorder.rounds.push(entry);
    recorder.lines.push(JSON.stringify(entry));
  }

  function record(state, mask, source, why) {
    if (!recorder.enabled) return;
    if (recorder.lineCount >= recorder.maxLines) { recorder.enabled = false; return; }

    var f = state.features;
    var line = {
      n: recorder.lineCount++,
      t: Math.round((Date.now() - recorder.startedAt) * 10) / 10,
      r: recorder.round,
      f: Array.prototype.slice.call(f),
      a: mask | 0,
      src: source,
      why: why || ''
    };

    var b = state.ball, me = state.self;
    line.s = {
      bx: b ? round(b.x) : null,
      by: b ? round(b.y) : null,
      bvx: b ? round(b.vx) : null,
      bvy: b ? round(b.vy) : null,
      px: round(me.x),
      py: round(me.y),
      onF: me.onFloor,
      hold: state.holdingBall,
      side: state.side,
      kickoff: state.kickoff
    };

    recorder.lines.push(JSON.stringify(line));
  }

  function round(v) { return Math.round(v * 100) / 100; }

  /** Hand the captured lines to the runner. */
  function drain() {
    var out = recorder.lines;
    recorder.lines = [];
    return out;
  }

  function stats() {
    var wins = 0, losses = 0, unknown = 0;
    for (var i = 0; i < recorder.rounds.length; i++) {
      var r = recorder.rounds[i].result;
      if (r === 'win') wins++;
      else if (r === 'loss') losses++;
      else unknown++;
    }
    return {
      enabled: recorder.enabled,
      lines: recorder.lineCount,
      maxLines: recorder.maxLines,
      startedAt: recorder.startedAt,
      round: recorder.round,
      rounds: recorder.rounds.length,
      wins: wins,
      losses: losses,
      unknown: unknown
    };
  }

  WDB.recorder = {
    start: start,
    stop: stop,
    record: record,
    endRound: endRound,
    drain: drain,
    stats: stats,
    state: recorder
  };
})(typeof window !== 'undefined' ? window : globalThis);
