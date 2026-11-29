#!/usr/bin/env node
/**
 * probe/probe-alpha2s.mjs — look inside the game's own module (alpha2s) for
 * the local player's identity.
 *
 * The bot calibrates itself by holding a key and watching which disc
 * accelerates. With two bots in the room both hold the same key, so each can
 * lock onto the other one's disc. If the game tells us our own player id we
 * do not have to guess.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadMapBlob } from '../runner/map.mjs';

const CHROMIUM = process.env.WDB_CHROMIUM_PATH ||
  '/root/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome';

function log(...a) { console.log('[probe]', ...a); }

async function main() {
  const bonktools = await import('bonktools');
  const { chromium } = await import('playwright');

  const mapInfo = loadMapBlob({});
  const room = await bonktools.createRoom({
    auth: { type: 'guest', guestName: 'WDB Probe' },
    desiredState: {
      roomName: 'WDB Probe', password: '', maxPlayers: 4, mode: 'sp', rounds: 3,
      map: mapInfo.blob, teamsEnabled: true
    },
    hidden: true, timeoutMs: 20000
  });
  log('room:', room.shareLink);

  const browser = await chromium.launch({
    headless: true, executablePath: CHROMIUM,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-gl=swiftshader']
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  await page.goto(room.shareLink, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(8000);
  const frame = page.frames().find((f) => f.url().includes('gameframe'));
  if (!frame) throw new Error('no game frame');
  await frame.getByText('Play as Guest', { exact: false }).first().click();
  await page.waitForTimeout(1800);
  await frame.getByText('Play as Guest', { exact: false }).last().click();
  await page.waitForTimeout(5000);

  const me = [...room.state.players.values()].find((p) => p.id !== room.state.myId);
  if (me) { room.giveHost(me.id); await page.waitForTimeout(1500); }
  await frame.evaluate(() => {
    const btn = document.getElementById('newbonklobby_startbutton');
    if (btn) btn.click();
  });
  await page.waitForTimeout(8000);

  // 1. What does the alpha2s module hold?
  const alpha = await frame.evaluate(() => {
    const req = window.requirejs;
    const mod = req.s.contexts._.defined['alpha2s'];
    const keys = Object.keys(mod || {});
    const preview = {};
    for (const k of keys) {
      const v = mod[k];
      preview[k] = (v && typeof v === 'object')
        ? `[${Array.isArray(v) ? 'array' : 'object'}]`
        : (typeof v === 'function' ? `fn(${v.length})` : String(v).slice(0, 80));
    }
    return { keys, preview };
  });
  console.log('=== alpha2s ===');
  console.log(JSON.stringify(alpha, null, 2));

  // 2. Walk the module for anything that looks like the player list.
  const found = await frame.evaluate(() => {
    const req = window.requirejs;
    const mod = req.s.contexts._.defined['alpha2s'];
    const hits = [];
    const seen = new WeakSet();

    function describe(value, depth) {
      if (value === null || typeof value !== 'object' || depth > 3) return null;
      const keys = Object.keys(value);
      const interesting = keys.filter((k) =>
        /player|arrayID|team|index|id\b|disc|body|input|control/i.test(k));
      return { keys: keys.slice(0, 30), interesting };
    }

    function walk(value, path, depth) {
      if (hits.length > 60) return;
      if (value === null || typeof value !== 'object' || depth > 4) return;
      if (seen.has(value)) return;
      seen.add(value);
      let d = null;
      try { d = describe(value, depth); } catch (e) { return; }
      if (d && d.interesting.length) {
        hits.push({ path, interesting: d.interesting, sample: d.keys.slice(0, 12) });
      }
      let children = [];
      try { children = Object.keys(value); } catch (e) { return; }
      for (const k of children.slice(0, 40)) {
        let child;
        try { child = value[k]; } catch (e) { continue; }
        if (child && typeof child === 'object') walk(child, path + '.' + k, depth + 1);
      }
    }

    for (const k of Object.keys(mod || {})) {
      let v;
      try { v = mod[k]; } catch (e) { continue; }
      if (v && typeof v === 'object') walk(v, 'alpha2s.' + k, 0);
    }
    return hits;
  });
  console.log('=== candidate player state ===');
  console.log(JSON.stringify(found, null, 2));

  // 3. The socket.io module: our own lobby player id lives there.
  const sock = await frame.evaluate(() => {
    const req = window.requirejs;
    const mod = req.s.contexts._.defined['socketio'];
    const out = { keys: Object.keys(mod || {}) };
    try {
      const socket = mod.socket || mod.io || (mod.default && mod.default.socket);
      if (socket) {
        out.socketKeys = Object.keys(socket).filter((k) => /id|player|room|self/i.test(k)).slice(0, 20);
        out.id = socket.id;
        if (socket.rooms) out.rooms = Object.keys(socket.rooms);
        if (socket.connected) out.connected = socket.connected;
        if (socket.playerId !== undefined) out.playerId = socket.playerId;
      }
    } catch (e) { out.err = e.message; }
    return out;
  });
  console.log('=== socketio ===');
  console.log(JSON.stringify(sock, null, 2));

  await browser.close();
  room.disconnect();
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
