/**
 * 50-input.js — turn a set of controls into key presses.
 *
 * The game listens for DOM keyboard events on the renderer element, so we
 * dispatch synthetic `keydown` / `keyup` events. Two details matter:
 *
 *   - bonk occasionally ignores a key that was pressed at an inconvenient
 *     moment (for example during the countdown), so every held key is
 *     re-dispatched as an auto-repeat a few times per second.
 *   - the key bindings are the player's own; we prefer the ones the game
 *     stored in localStorage and fall back to the defaults.
 */
(function (global) {
  'use strict';

  var WDB = global.WDB || (global.WDB = {});

  var held = new Set();
  var lastRefresh = 0;
  var bindings = null;

  /* ---------------------------------------------------------- key discovery */

  function findGameBindings() {
    // bonk stores its control layout in localStorage; look for left/right/up/
    // down/heavy/grapple style keys and use them when we find them.
    try {
      var wanted = [
        { re: /^left/i, name: 'left' },
        { re: /^right/i, name: 'right' },
        { re: /^(up|jump)/i, name: 'up' },
        { re: /^down/i, name: 'down' },
        { re: /^heavy/i, name: 'heavy' },
        { re: /^(special|grapple|grab)/i, name: 'grapple' }
      ];
      var found = {};
      for (var i = 0; i < localStorage.length; i++) {
        var key = localStorage.key(i);
        if (key === 'wdbBotKeys' || key === 'wdbBotBrain') continue;
        var raw = localStorage.getItem(key);
        if (!raw) continue;
        var parsed;
        try { parsed = JSON.parse(raw); } catch (e) { continue; }
        scan(parsed, wanted, found, 0);
        if (Object.keys(found).length === 6) break;
      }
      if (Object.keys(found).length === 6) return found;
    } catch (e) { /* storage may be unavailable */ }
    return null;
  }

  function scan(node, wanted, found, depth) {
    if (!node || typeof node !== 'object' || depth > 4) return;
    for (var key in node) {
      if (!Object.prototype.hasOwnProperty.call(node, key)) continue;
      for (var i = 0; i < wanted.length; i++) {
        if (found[wanted[i].name]) continue;
        if (!wanted[i].re.test(key)) continue;
        var code = keyCodeOf(node[key]);
        if (code) found[wanted[i].name] = code;
      }
    }
    for (var k2 in node) {
      if (!Object.prototype.hasOwnProperty.call(node, k2)) continue;
      scan(node[k2], wanted, found, depth + 1);
    }
  }

  function keyCodeOf(value) {
    if (typeof value === 'number' && value > 7) return value;
    if (Array.isArray(value)) {
      for (var i = 0; i < value.length; i++) {
        var c = keyCodeOf(value[i]);
        if (c) return c;
      }
    }
    return 0;
  }

  var CODE_TO_KEY = {
    37: 'ArrowLeft', 38: 'ArrowUp', 39: 'ArrowRight', 40: 'ArrowDown',
    65: 'KeyA', 87: 'KeyW', 68: 'KeyD', 83: 'KeyS',
    88: 'KeyX', 90: 'KeyZ', 32: 'Space', 16: 'ShiftLeft'
  };

  function resolveBindings() {
    if (bindings) return bindings;
    bindings = {};
    var found = findGameBindings();
    var defaults = WDB.DEFAULT_KEYS;
    for (var name in defaults) {
      var code = found && found[name] ? found[name] : defaults[name].keyCode;
      bindings[name] = { code: CODE_TO_KEY[code] || defaults[name].code, keyCode: code };
    }
    return bindings;
  }

  /* ------------------------------------------------------------ dispatching */

  function target() {
    var el = document.getElementById('gamerenderer');
    return el || document;
  }

  function sendKey(name, down) {
    var binding = resolveBindings()[name];
    if (!binding) return;
    var evt;
    try {
      evt = new KeyboardEvent(down ? 'keydown' : 'keyup', {
        key: binding.code.replace('Key', '').replace('Arrow', '').toLowerCase(),
        code: binding.code,
        keyCode: binding.keyCode,
        which: binding.keyCode,
        bubbles: true,
        cancelable: true
      });
    } catch (e) {
      evt = document.createEvent('HTMLEvents');
      evt.initEvent(down ? 'keydown' : 'keyup', true, true);
      evt.keyCode = binding.keyCode;
      evt.which = binding.keyCode;
      evt.key = binding.code;
      evt.code = binding.code;
    }
    // Some builds ignore keyCode passed to the constructor.
    if (evt.keyCode !== binding.keyCode) {
      try {
        Object.defineProperty(evt, 'keyCode', { get: function () { return binding.keyCode; } });
        Object.defineProperty(evt, 'which', { get: function () { return binding.keyCode; } });
      } catch (e) { /* ignore */ }
    }
    try { target().dispatchEvent(evt); } catch (e) { /* ignore */ }
  }

  /** Apply the desired control set: press what is new, release what is gone. */
  function apply(wanted) {
    for (var name in WDB.DEFAULT_KEYS) {
      var want = wanted.has(name);
      var have = held.has(name);
      if (want && !have) { sendKey(name, true); held.add(name); }
      else if (!want && have) { sendKey(name, false); held.delete(name); }
    }
  }

  /** Re-press held keys so bonk does not drop them. */
  function refresh(now) {
    if (now - lastRefresh < WDB.CFG.keyRefreshMs) return;
    lastRefresh = now;
    for (var name of held) sendKey(name, true);
  }

  function releaseAll() {
    for (var name of held) sendKey(name, false);
    held.clear();
  }

  WDB.input = {
    apply: apply,
    refresh: refresh,
    releaseAll: releaseAll,
    bindings: resolveBindings,
    held: function () { return Array.from(held); }
  };
})(typeof window !== 'undefined' ? window : globalThis);
