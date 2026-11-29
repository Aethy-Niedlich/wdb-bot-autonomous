#!/usr/bin/env node
/**
 * probe/probe-map-ids.mjs — find the link between the lobby player ids and
 * the physics arrayIDs, and dump every body the world knows about.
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

  // Grab our own socket id and every lobby player (with peer ids).
  const lobby = await frame.evaluate(() => {
    const req = window.requirejs;
    const mod = req.s.contexts._.defined['socketio'];
    const managers = mod.managers || {};
    const out = { socketIds: [], peers: [] };
    for (const key of Object.keys(managers)) {
      const nsps = managers[key].nsps || {};
      for (const ns of Object.keys(nsps)) {
        const socket = nsps[ns];
        if (socket) out.socketIds.push(socket.id);
      }
    }
    // The lobby player list lives in the game code; look for it in the
    // socket's own state.
    for (const key of Object.keys(managers)) {
      const m = managers[key];
      out.peers.push({
        key,
        own: Object.getOwnPropertyNames(m).filter((k) => /player|room|id/i.test(k)),
        nspKeys: Object.keys(m.nsps || {}),
        sockets: (m.nsps && m.nsps['/'] && m.nsps['/'].sockets)
          ? Object.keys(m.nsps['/'].sockets) : null
      });
    }
    return out;
  });
  console.log('=== lobby ===');
  console.log(JSON.stringify(lobby, null, 2));
  console.log('=== room roster (as seen by the runner) ===');
  console.log(JSON.stringify([...room.state.players.values()].map((p) => ({
    id: p.id, peerID: p.peerID, userName: p.userName, guest: p.guest, team: p.team
  })), null, 2));

  const me = [...room.state.players.values()].find((p) => p.id !== room.state.myId);
  if (me) { room.giveHost(me.id); await page.waitForTimeout(1500); }
  await frame.evaluate(() => {
    const btn = document.getElementById('newbonklobby_startbutton');
    if (btn) btn.click();
  });
  await page.waitForTimeout(9000);

  // Dump every body: id, radius, mass, position and the whole user data.
  const bodies = await frame.evaluate(() => new Promise((resolve) => {
    const req = window.requirejs;
    const mod = req.s.contexts._.defined['physics/box2dweb/Box2DModuleGJMod'];
    const proto = mod.Dynamics.b2World.prototype;
    const original = proto.Step;
    const rows = [];
    proto.Step = function () {
      original.apply(this, arguments);
      if (rows.length >= 2) return;
      const list = [];
      for (let b = this.GetBodyList(); b; b = b.GetNext()) {
        let ud = null;
        try { ud = b.GetUserData(); } catch (e) { /* ignore */ }
        let radius = null;
        try {
          for (let f = b.GetFixtureList(); f; f = f.GetNext()) {
            const shape = f.GetShape();
            if (shape.GetType() === 0 || shape.GetType() === 1) { radius = shape.m_radius; break; }
          }
        } catch (e) { /* ignore */ }
        const p = b.GetPosition();
        if (!(radius !== null && radius > 0.8 && radius < 1.2)) continue;
        list.push({
          type: b.GetType(), radius,
          mass: (() => { try { return b.GetMass(); } catch (e) { return null; } })(),
          x: p.x, y: p.y,
          ud: ud ? JSON.parse(JSON.stringify(ud, (k, v) =>
            (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length > 10)
              ? '[big]' : v)) : null
        });
      }
      rows.push(list);
    };
    setTimeout(() => { proto.Step = original; resolve(rows); }, 2500);
  }));
  console.log('=== bodies ===');
  console.log(JSON.stringify(bodies, null, 2).slice(0, 6000));

  await browser.close();
  room.disconnect();
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
