#!/usr/bin/env node
/**
 * runner/play.mjs — run the WDB bot headless against a live bonk.io match.
 *
 * Flow (all of it happens in the cloud, nothing is installed on a laptop):
 *
 *   1. A room is created over bonk.io's own Socket.IO protocol with the
 *      headless client library `bonktools` (MIT). The room is set to the
 *      grapple mode and to the WeiRd DeAth BalL map.
 *   2. A headless Chromium opens the room link, logs in as a guest and joins.
 *   3. Host ownership is handed to the browser: bonk.io's real client then
 *      computes the deterministic initial state of the match and starts it.
 *      (The headless client cannot do this — it does not run the physics.)
 *   4. The bot script is injected into the game page, reads the live physics
 *      world and plays.
 *   5. Every decision is streamed to an NDJSON trace file so the training
 *      pipeline can learn from the match.
 *
 * Usage:
 *   node runner/play.mjs --minutes 10 --out runs/latest
 *   node runner/play.mjs --room-url https://bonk.io/123456abcde   # join a hosted room
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadMapBlob, repoRoot } from './map.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

/* ------------------------------------------------------------------ config */

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else { out[key] = next; i++; }
  }
  return out;
}

const args = parseArgs(process.argv);

const CONFIG = {
  minutes: Number(args.minutes || process.env.WDB_MINUTES || 10),
  outDir: path.resolve(args.out || process.env.WDB_OUT || path.join(repoRoot, 'runs', 'latest')),
  roomUrl: args['room-url'] || process.env.WDB_ROOM_URL || null,
  mapFile: args['map-file'] || process.env.WDB_MAP_FILE || null,
  mode: args.mode || process.env.WDB_MODE || 'sp',       // 'sp' = grapple
  rounds: Number(args.rounds || process.env.WDB_ROUNDS || 3),
  maxPlayers: Number(args['max-players'] || process.env.WDB_MAX_PLAYERS || 4),
  roomName: args['room-name'] || process.env.WDB_ROOM_NAME || 'WDB Bot',
  roomPassword: args['room-password'] || process.env.WDB_ROOM_PASSWORD || '',
  user: args.user || process.env.BONK_USER || null,
  pass: args.pass || process.env.BONK_PASS || null,
  guestName: args['guest-name'] || process.env.BONK_GUEST_NAME || 'WDB Bot',
  headless: args.headless === true || process.env.WDB_HEADFUL !== '1',
  policyFile: args.policy || process.env.WDB_POLICY || path.join(repoRoot, 'models', 'policy.json'),
  botScript: args.bot || path.join(repoRoot, 'bot', 'dist', 'wdb-bot.user.js'),
  traceEveryMs: Number(args['trace-interval'] || 5000),
  debug: args.debug === true || process.env.WDB_DEBUG === '1'
};

/* ----------------------------------------------------------------- helpers */

function log(...args) {
  const stamp = new Date().toISOString().slice(11, 19);
  console.log(`[${stamp}]`, ...args);
}

async function loadPlaywright() {
  try {
    return await import('playwright');
  } catch (err) {
    // Playwright is often installed globally (npm -g) in CI images.
    const { execSync } = await import('node:child_process');
    try {
      const root = execSync('npm root -g', { encoding: 'utf8' }).trim();
      const mod = await import(path.join(root, 'playwright', 'index.js'));
      return mod.default || mod;
    } catch (err2) {
      throw new Error(
        'playwright is not installed. Run: npm install --save-dev playwright && npx playwright install chromium'
      );
    }
  }
}

async function loadBonktools() {
  try {
    return await import('bonktools');
  } catch (err) {
    throw new Error('bonktools is not installed. Run: npm install bonktools');
  }
}

/** bonk.io occasionally drops a room request; a couple of retries is enough. */
async function withRetries(action, what, attempts = 5, delayMs = 8000) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await action();
    } catch (err) {
      lastError = err;
      log(`could not ${what} (attempt ${attempt}/${attempts}): ${err.message}`);
      if (attempt < attempts) await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastError;
}

function authConfig() {
  if (CONFIG.user && CONFIG.pass) {
    return { type: 'registered', username: CONFIG.user, password: CONFIG.pass };
  }
  return { type: 'guest', guestName: CONFIG.guestName };
}

/* -------------------------------------------------------------------- main */

async function main() {
  fs.mkdirSync(CONFIG.outDir, { recursive: true });

  const bonktools = await loadBonktools();
  const { chromium } = await loadPlaywright();

  if (!fs.existsSync(CONFIG.botScript)) {
    throw new Error(`bot script not built: ${CONFIG.botScript} (run: node bot/build.mjs)`);
  }
  const botSource = fs.readFileSync(CONFIG.botScript, 'utf8');

  let mapInfo = null;
  if (!CONFIG.roomUrl) {
    mapInfo = loadMapBlob(CONFIG.mapFile ? { file: CONFIG.mapFile } : {});
    log(`map: ${mapInfo.name} by ${mapInfo.author} (dbid ${mapInfo.dbid})`);
  }

  /* --- 1. room ------------------------------------------------------- */
  let room;
  if (CONFIG.roomUrl) {
    log(`joining hosted room: ${CONFIG.roomUrl}`);
    room = await withRetries(() => bonktools.joinRoom(CONFIG.roomUrl, { auth: authConfig() }),
      'join the room');
  } else {
    log('creating room…');
    room = await withRetries(() => bonktools.createRoom({
      auth: authConfig(),
      desiredState: {
        roomName: CONFIG.roomName,
        password: CONFIG.roomPassword,
        maxPlayers: CONFIG.maxPlayers,
        mode: CONFIG.mode,
        rounds: CONFIG.rounds,
        map: mapInfo.blob
      },
      hidden: true,
      timeoutMs: 20000
    }), 'create the room');
  }
  log('room:', room.shareLink);

  const players = new Map();
  room.on('player-join', (p) => {
    players.set(p.id, p);
    log('player joined:', p.userName, '#' + p.id);
  });
  room.on('player-leave', (p) => {
    players.delete(p.id);
    log('player left:', p.userName, '#' + p.id);
  });
  room.on('room-dead', (reason) => log('room dead:', JSON.stringify(reason)));

  /* --- 2. browser ---------------------------------------------------- */
  const launchOptions = {
    headless: CONFIG.headless,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-gl=swiftshader']
  };
  // CI images sometimes ship a system chromium instead of the playwright build.
  const chromiumPath = args['chromium-path'] || process.env.WDB_CHROMIUM_PATH;
  if (chromiumPath) launchOptions.executablePath = chromiumPath;
  const browser = await chromium.launch(launchOptions);
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript(botSource);

  const page = await context.newPage();
  page.on('pageerror', (e) => log('page error:', String(e.message || e).slice(0, 160)));
  if (CONFIG.debug) page.on('console', (m) => console.log('  page:', m.text().slice(0, 200)));

  log('opening', room.shareLink);
  await page.goto(room.shareLink, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(8000);

  const gameFrame = () => page.frames().find((f) => f.url().includes('gameframe'));

  /* --- 3. guest login ------------------------------------------------ */
  const frame = gameFrame();
  if (!frame) throw new Error('the game frame never appeared');
  await frame.getByText('Play as Guest', { exact: false }).first().click();
  await page.waitForTimeout(1800);
  await frame.getByText('Play as Guest', { exact: false }).last().click();
  await page.waitForTimeout(5000);

  // Hand the map geometry to the bot: the live bodies are only anchors, so
  // the bot cannot work out where the walls really are on its own.
  if (mapInfo && mapInfo.geometry) {
    await frame.evaluate((geo) => window.WDB.setConfig({ map: geo }), mapInfo.geometry);
    log('map geometry handed to the bot');
  }

  /* --- 4. wait for the browser to appear in the roster --------------- */
  let browserPlayer = null;
  for (let i = 0; i < 40 && !browserPlayer; i++) {
    for (const p of room.state.players.values()) {
      if (p.id !== room.state.myId) { browserPlayer = p; break; }
    }
    if (!browserPlayer) await page.waitForTimeout(500);
  }
  if (!browserPlayer) throw new Error('the browser player never joined the room');
  log('browser player joined:', browserPlayer.userName, '#' + browserPlayer.id);

  /* --- 5. hand the host to the browser and start the match ----------- */
  if (!CONFIG.roomUrl) {
    // The official client computes the deterministic initial state of the
    // match; only it can start a game that every client agrees on.
    try {
      room.giveHost(browserPlayer.id);
      log('host handed to the browser client');
      await page.waitForTimeout(2000);
    } catch (err) {
      log('could not hand over host:', err.message);
    }
  }

  const startClicked = await frame.evaluate(() => {
    const btn = document.getElementById('newbonklobby_startbutton');
    if (!btn) return false;
    btn.click();
    return true;
  });
  log(startClicked ? 'clicked Start' : 'no Start button found (host starts the match)');

  /* --- 6. play ------------------------------------------------------- */
  const tracePath = path.join(CONFIG.outDir, 'trace.jsonl');
  // 'w', not 'a': two sessions in one file would interleave their
  // timestamps and poison the training set.
  const traceStream = fs.createWriteStream(tracePath, { flags: 'w' });
  traceStream.write(JSON.stringify({
    type: 'meta',
    tool: 'wdb-bot',
    startedAt: new Date().toISOString(),
    room: room.shareLink,
    map: mapInfo ? mapInfo.name : null,
    minutes: CONFIG.minutes
  }) + '\n');

  if (fs.existsSync(CONFIG.policyFile)) {
    const doc = JSON.parse(fs.readFileSync(CONFIG.policyFile, 'utf8'));
    await frame.evaluate((d) => window.WDB.setPolicy(d), doc);
    log('policy loaded:', CONFIG.policyFile);
  } else {
    log('no trained policy yet — the expert plays (and teaches)');
  }

  await frame.evaluate(() => window.WDB.startRecording());

  const deadline = Date.now() + CONFIG.minutes * 60 * 1000;
  let lastTrace = 0;
  let summary = null;

  while (Date.now() < deadline) {
    await page.waitForTimeout(1000);
    try {
      const status = await frame.evaluate(() => window.WDB.status());
      if (status && status.physicsTick && Date.now() - lastTrace > CONFIG.traceEveryMs) {
        lastTrace = Date.now();
        const lines = await frame.evaluate(() => window.WDB.drainTrace());
        for (const line of lines) traceStream.write(line + '\n');
        if (status.self && status.ball) {
          log(`t=${status.physicsTick} self=(${status.self.x.toFixed(1)},${status.self.y.toFixed(1)}) ` +
              `ball=(${status.ball.x.toFixed(1)},${status.ball.y.toFixed(1)}) src=${status.source} ` +
              `why="${status.decision?.why || ''}" errors=${status.errors}`);
        }
      }
      summary = status;
    } catch (err) {
      log('status error:', err.message);
    }
  }

  traceStream.end();
  try {
    await frame.evaluate(() => window.WDB.releaseKeys());
  } catch (err) { /* the page may be gone */ }

  const report = {
    startedAt: new Date(Date.now() - CONFIG.minutes * 60000).toISOString(),
    finishedAt: new Date().toISOString(),
    minutes: CONFIG.minutes,
    room: room.shareLink,
    map: mapInfo ? { name: mapInfo.name, author: mapInfo.author, dbid: mapInfo.dbid } : null,
    status: summary
  };
  fs.writeFileSync(path.join(CONFIG.outDir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  log('trace written to', tracePath);
  log('report written to', path.join(CONFIG.outDir, 'report.json'));

  await browser.close().catch(() => {});
  try { room.disconnect(); } catch (err) { /* ignore */ }
  // bonk.io keeps sockets alive; make sure the runner terminates.
  process.exit(0);
}

main().catch((err) => {
  console.error('runner failed:', err);
  process.exit(1);
});
