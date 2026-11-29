#!/usr/bin/env node
/**
 * probe/probe-ids.mjs — compare the lobby player ids with the physics
 * arrayIDs, and look for a packet that tells the client its own id.
 *
 * If the physics arrayID of our own disc equals the player id the lobby
 * knows us by, the bot can stop guessing which disc is "us".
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

  // Hook the socket BEFORE the match starts, so we see the lobby packets.
  await frame.evaluate(() => {
    window.__probe = { packets: [], sockets: [] };
    const req = window.requirejs;
    const mod = req.s.contexts._.defined['socketio'];
    const managers = mod.managers || {};
    for (const key of Object.keys(managers)) {
      const manager = managers[key];
      const nsps = manager.nsps || {};
      for (const ns of Object.keys(nsps)) {
        const socket = nsps[ns];
        if (!socket) continue;
        window.__probe.sockets.push({
          ns, socketId: socket.id,
          keys: Object.keys(socket).slice(0, 40),
          own: Object.getOwnPropertyNames(socket).filter((k) =>
            /id|player|room|name|user|state/i.test(k)).slice(0, 30)
        });
        const original = socket.onevent ? socket.onevent.bind(socket) : null;
        if (original) {
          socket.onevent = function (packet) {
            try {
              const data = packet && packet.data;
              let preview = null;
              if (data && typeof data === 'object') {
                preview = Object.keys(data).slice(0, 12).reduce((acc, k) => {
                  acc[k] = (data[k] && typeof data[k] === 'object') ? '[obj]' : data[k];
                  return acc;
                }, {});
              } else if (typeof data === 'string') {
                preview = data.slice(0, 200);
              }
              window.__probe.packets.push({ name: packet && packet.name, data: preview });
            } catch (e) { /* ignore */ }
            return original(packet);
          };
        }
      }
    }
  });

  const me = [...room.state.players.values()].find((p) => p.id !== room.state.myId);
  if (me) { room.giveHost(me.id); await page.waitForTimeout(1500); }
  await frame.evaluate(() => {
    const btn = document.getElementById('newbonklobby_startbutton');
    if (btn) btn.click();
  });
  await page.waitForTimeout(9000);

  const socketInfo = await frame.evaluate(() => window.__probe.sockets);
  console.log('=== sockets ===');
  console.log(JSON.stringify(socketInfo, null, 2));

  const packets = await frame.evaluate(() => window.__probe.packets.slice(0, 25));
  console.log('=== packets ===');
  console.log(JSON.stringify(packets, null, 2));

  // Hook Box2D and dump every disc's user data.
  const discs = await frame.evaluate(() => new Promise((resolve) => {
    const req = window.requirejs;
    const mod = req.s.contexts._.defined['physics/box2dweb/Box2DModuleGJMod'];
    const proto = mod.Dynamics.b2World.prototype;
    const original = proto.Step;
    const rows = [];
    proto.Step = function () {
      original.apply(this, arguments);
      if (rows.length >= 3) return;
      const bodies = [];
      for (let b = this.GetBodyList(); b; b = b.GetNext()) {
        let ud = null;
        try { ud = b.GetUserData(); } catch (e) { /* ignore */ }
        if (!ud || ud.type !== 'disc') continue;
        const p = b.GetPosition();
        bodies.push({
          arrayID: ud.arrayID, team: ud.team, impulses: ud.impulsesThisStep,
          x: p.x, y: p.y, udKeys: Object.keys(ud),
          ud: JSON.parse(JSON.stringify(ud, (k, v) =>
            (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length > 8)
              ? '[big]' : v))
        });
      }
      if (bodies.length) rows.push(bodies);
    };
    setTimeout(() => { proto.Step = original; resolve(rows); }, 2500);
  }));
  console.log('=== discs ===');
  console.log(JSON.stringify(discs, null, 2));

  await browser.close();
  room.disconnect();
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
