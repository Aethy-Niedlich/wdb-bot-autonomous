#!/usr/bin/env node
/**
 * probe/probe-selfid.mjs — find out how the client can tell which physics
 * disc is "us".
 *
 * The bot calibrates itself by holding a key and watching which disc
 * accelerates. That works when there is only one other player, but in a 1v1
 * both bots hold the same key and each can lock onto the other's disc.
 *
 * This probe opens a real room, starts a match and dumps everything the page
 * knows about the local player: the RequireJS modules, the globals, and the
 * user data of every disc.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadMapBlob, repoRoot } from '../runner/map.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const CHROMIUM = process.env.WDB_CHROMIUM_PATH ||
  '/root/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome';

function log(...a) { console.log('[probe]', ...a); }

async function main() {
  const bonktools = await import('bonktools');
  const { chromium } = await import('playwright');

  const mapInfo = loadMapBlob({});
  log('map:', mapInfo.name);

  const room = await bonktools.createRoom({
    auth: { type: 'guest', guestName: 'WDB Probe' },
    desiredState: {
      roomName: 'WDB Probe',
      password: '',
      maxPlayers: 4,
      mode: 'sp',
      rounds: 3,
      map: mapInfo.blob,
      teamsEnabled: true
    },
    hidden: true,
    timeoutMs: 20000
  });
  log('room:', room.shareLink);

  const browser = await chromium.launch({
    headless: true,
    executablePath: CHROMIUM,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-gl=swiftshader']
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.on('pageerror', (e) => log('page error:', String(e.message || e).slice(0, 200)));

  await page.goto(room.shareLink, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(8000);
  const frame = page.frames().find((f) => f.url().includes('gameframe'));
  if (!frame) throw new Error('no game frame');
  await frame.getByText('Play as Guest', { exact: false }).first().click();
  await page.waitForTimeout(1800);
  await frame.getByText('Play as Guest', { exact: false }).last().click();
  await page.waitForTimeout(5000);

  // Give the host to the browser and start the match.
  const me = [...room.state.players.values()].find((p) => p.id !== room.state.myId);
  if (me) {
    room.giveHost(me.id);
    await page.waitForTimeout(1500);
  }
  await frame.evaluate(() => {
    const btn = document.getElementById('newbonklobby_startbutton');
    if (btn) btn.click();
  });
  await page.waitForTimeout(8000);

  const dump = await frame.evaluate(() => {
    const out = { modules: [], globals: [], userData: [], localStorage: {} };

    // 1. Every RequireJS module the page has defined.
    try {
      const req = window.requirejs;
      const defined = req && req.s && req.s.contexts && req.s.contexts._ && req.s.contexts._.defined;
      if (defined) out.modules = Object.keys(defined);
    } catch (e) { out.modules = ['ERR ' + e.message]; }

    // 2. Globals that look like they hold the game state.
    for (const key of Object.keys(window)) {
      if (!/game|player|bonk|world|state|input|control|local|self|me$|session/i.test(key)) continue;
      const value = window[key];
      if (value === null || typeof value !== 'object') continue;
      const preview = {};
      let n = 0;
      for (const k of Object.keys(value)) {
        if (n >= 40) break;
        const v = value[k];
        preview[k] = (v && typeof v === 'object') ? `[${Array.isArray(v) ? 'array' : 'object'}]`
          : (typeof v === 'function' ? 'fn' : v);
        n++;
      }
      out.globals.push({ key, preview });
    }

    // 3. The user data of every body in the physics world.
    try {
      const req = window.requirejs;
      const mod = req.s.contexts._.defined['physics/box2dweb/Box2DModuleGJMod'];
      const world = window.__wdbWorld || (window.WDB && window.WDB.phys && window.WDB.phys.world);
      out.userData.push({ note: 'world not reachable directly' });
    } catch (e) { out.userData.push({ note: 'ERR ' + e.message }); }

    // 4. localStorage / sessionStorage — the client often keeps its own id.
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        out.localStorage[k] = String(localStorage.getItem(k)).slice(0, 200);
      }
    } catch (e) { /* ignore */ }

    return out;
  });

  console.log(JSON.stringify(dump, null, 2));

  // 5. Now hook Box2D ourselves and dump every disc's user data.
  const discs = await frame.evaluate(() => new Promise((resolve) => {
    const req = window.requirejs;
    const mod = req.s.contexts._.defined['physics/box2dweb/Box2DModuleGJMod'];
    const proto = mod.b2World.prototype;
    const original = proto.Step;
    const rows = [];
    proto.Step = function (dt, vel, pos) {
      original.apply(this, arguments);
      if (rows.length > 400) return;
      const bodies = [];
      for (let b = this.GetBodyList(); b; b = b.GetNext()) {
        let ud = null;
        try { ud = b.GetUserData(); } catch (e) { /* ignore */ }
        if (!ud) continue;
        if (ud.type !== 'disc' && ud.type !== 'phys') continue;
        const pos = b.GetPosition();
        bodies.push({
          type: ud.type, arrayID: ud.arrayID, team: ud.team,
          impulses: ud.impulsesThisStep,
          x: pos.x, y: pos.y,
          udKeys: Object.keys(ud)
        });
      }
      if (bodies.length) rows.push({ n: rows.length, bodies });
    };
    setTimeout(() => { proto.Step = original; resolve(rows.slice(0, 6)); }, 3000);
  }));
  console.log('=== discs ===');
  console.log(JSON.stringify(discs, null, 2));

  await browser.close();
  room.disconnect();
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
