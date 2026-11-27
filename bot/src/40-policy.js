/**
 * 40-policy.js — the learned policy (inference only).
 *
 * The policy is a small fully connected network, stored as plain JSON so it
 * can live in the repository and be trained by the Python pipeline in train/.
 * Layout:
 *
 *   { "format": "wdb-policy/1",
 *     "obsSize": 16,
 *     "actions": ["", "left", ...],       // action table (control masks)
 *     "layers": [ { "in": 16, "out": 64, "w": "<base64 f32>", "b": "<base64 f32>" }, ... ],
 *     "activation": "tanh" | "relu" | "leaky_relu" }
 *
 * Training lives in train/train_bc.py; this module only evaluates the network.
 */
(function (global) {
  'use strict';

  var WDB = global.WDB || (global.WDB = {});

  var policy = {
    loaded: false,
    format: null,
    obsSize: 0,
    actions: [],
    layers: [],
    activation: 'tanh',
    steps: 0,
    error: null
  };

  function base64ToFloat32(b64) {
    var binary = atob(b64);
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Float32Array(bytes.buffer);
  }

  function activate(x, kind) {
    if (kind === 'relu') return x > 0 ? x : 0;
    if (kind === 'leaky_relu') return x > 0 ? x : 0.01 * x;
    return Math.tanh(x);
  }

  /** Load a policy document (parsed JSON). */
  function load(doc) {
    if (!doc || doc.format !== 'wdb-policy/1') {
      policy.error = 'unsupported policy format';
      return false;
    }
    if (!doc.layers || !doc.layers.length) {
      policy.error = 'policy has no layers';
      return false;
    }
    if (doc.obsSize !== doc.layers[0].in) {
      policy.error = 'obsSize does not match the first layer';
      return false;
    }
    policy.format = doc.format;
    policy.obsSize = doc.obsSize;
    policy.actions = doc.actions || [];
    policy.activation = doc.activation || 'tanh';
    policy.steps = doc.steps || 0;
    try {
    policy.layers = doc.layers.map(function (l, index) {
      var w = base64ToFloat32(l.w);
      var b = base64ToFloat32(l.b);
      if (w.length !== l.in * l.out || b.length !== l.out) {
        throw new Error('layer ' + index + ' has the wrong weight size');
      }
      return { in: l.in, out: l.out, w: w, b: b };
    });
    } catch (err) {
      policy.error = String(err && err.message || err);
      policy.loaded = false;
      return false;
    }
    policy.loaded = true;
    policy.error = null;
    return true;
  }

  /** Forward pass. Returns the action scores. */
  function forward(features) {
    var activation = policy.activation;
    var layer = policy.layers[0];
    var vec = new Float32Array(layer.out);
    var i, j, k, sum;

    for (j = 0; j < layer.out; j++) {
      sum = layer.b[j];
      for (i = 0; i < layer.in; i++) sum += features[i] * layer.w[j * layer.in + i];
      vec[j] = activation === 'none' ? sum : activate(sum, activation);
    }
    // (hidden layers are activated, the single output layer is not)

    for (k = 1; k < policy.layers.length; k++) {
      layer = policy.layers[k];
      var next = new Float32Array(layer.out);
      var last = (k === policy.layers.length - 1);
      for (j = 0; j < layer.out; j++) {
        sum = layer.b[j];
        for (i = 0; i < layer.in; i++) sum += vec[i] * layer.w[j * layer.in + i];
        // The output layer stays linear so the scores are proper logits.
        next[j] = (last || activation === 'none') ? sum : activate(sum, activation);
      }
      vec = next;
    }
    return vec;
  }

  /** Greedy action selection with optional epsilon exploration. */
  function choose(features, epsilon) {
    if (!policy.loaded) return null;
    var scores = forward(features);
    var best = 0;
    for (var i = 1; i < scores.length; i++) if (scores[i] > scores[best]) best = i;
    if (epsilon && Math.random() < epsilon) {
      best = Math.floor(Math.random() * scores.length);
    }
    return {
      index: best,
      mask: policy.actions[best] | 0,
      scores: scores
    };
  }

  WDB.policy = {
    state: policy,
    load: load,
    forward: forward,
    choose: choose
  };
})(typeof window !== 'undefined' ? window : globalThis);
