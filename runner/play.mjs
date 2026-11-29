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
  // A second bot in the same room. Without an opponent the round never
  // starts: the ball just sits at the kickoff spot and nothing happens.
  opponent: args.opponent === undefined
    ? (process.env.WDB_OPPONENT === '0' ? 0 : 1)
    : Number(args.opponent),
  // DAgger knobs: how often the expert drives instead of the policy, and how
  // often the policy picks a random action.
  expertMix: Number(args['expert-mix'] ?? process.env.WDB_EXPERT_MIX ?? 0),
  epsilon: Number(args.epsilon ?? process.env.WDB_EPSILON ?? 0),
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
        map: mapInfo.blob,
        // With teams switched on the room can hand red and blue out, so the
        // two bots end up on opposite sides. Without it both land in FFA and
        // they play on the same side of the map.
        teamsEnabled: CONFIG.opponent > 0
      },
      hidden: true,
      timeoutMs: 20000
    }), 'create the room');
  }
  log('room:', room.shareLink);

  const roster = new Map();
  const joinOrder = [];
  room.on('player-join', (p) => {
    roster.set(p.id, p);
    if (!joinOrder.includes(p.id)) joinOrder.push(p.id);
    log('player joined:', p.userName, '#' + p.id);
  });
  room.on('player-leave', (p) => {
    roster.delete(p.id);
    log('player left:', p.userName, '#' + p.id);
  });
  room.on('room-dead', (reason) => log('room dead:', JSON.stringify(reason)));

  /* --- 2. browsers --------------------------------------------------- */
  const launchOptions = {
    headless: CONFIG.headless,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-gl=swiftshader']
  };
  // CI images sometimes ship a system chromium instead of the playwright build.
  const chromiumPath = args['chromium-path'] || process.env.WDB_CHROMIUM_PATH;
  if (chromiumPath) launchOptions.executablePath = chromiumPath;

  /**
   * Open the room in a fresh browser and log in as a guest.
   * A second player is what actually starts the match: the headless room
   * host never sends inputs, so with one player the round never begins.
   */
  async function joinAs(name, index) {
    const browser = await chromium.launch(launchOptions);
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.addInitScript(botSource);
    const page = await context.newPage();
    page.on('pageerror', (e) => log(`[${name}] page error:`, String(e.message || e).slice(0, 160)));
    if (CONFIG.debug) page.on('console', (m) => console.log(`  [${name}]`, m.text().slice(0, 200)));

    log(`[${name}] opening`, room.shareLink);
    await page.goto(room.shareLink, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(8000);

    const frame = page.frames().find((f) => f.url().includes('gameframe'));
    if (!frame) throw new Error(`[${name}] the game frame never appeared`);
    await frame.getByText('Play as Guest', { exact: false }).first().click();
    await page.waitForTimeout(1800);
    await frame.getByText('Play as Guest', { exact: false }).last().click();
    await page.waitForTimeout(5000);

    // Hand the map geometry to the bot: the live bodies are only anchors,
    // so the bot cannot work out where the walls really are on its own.
    if (mapInfo && mapInfo.geometry) {
      await frame.evaluate((geo) => window.WDB.setConfig({ map: geo }), mapInfo.geometry);
    }
    // How often the expert takes over from the policy (DAgger). The expert
    // is asked for a label on every step either way; this only decides who
    // is allowed to act.
    //
    // Every bot also gets its own calibration probe. The bot works out which
    // disc is "us" by holding a key and watching which disc moves; if two
    // bots hold the same key they cannot tell their discs apart. The first
    // bot holds right, the second holds left.
    const probe = index % 2 === 0
      ? { calibrationKey: 'right', calibrationSign: 1 }
      : { calibrationKey: 'left', calibrationSign: -1 };
    await frame.evaluate((patch) => window.WDB.setConfig(patch), {
      expertMix: CONFIG.expertMix,
      epsilon: CONFIG.epsilon,
      calibrationKey: probe.calibrationKey,
      calibrationSign: probe.calibrationSign
    });
    // Record from the very beginning: the kickoff is the moment the round
    // starts and the bot learns which half of the map is ours, so it must be
    // in the trace.
    await frame.evaluate(() => window.WDB.startRecording());
    return { browser, page, frame, name };
  }

  const players = [];
  players.push(await joinAs(CONFIG.guestName, 0));
  for (let i = 0; i < CONFIG.opponent; i++) {
    players.push(await joinAs(`${CONFIG.guestName} ${i + 2}`, i + 1));
  }
  log(`${players.length} bot(s) joined the room`);

  const frame = players[0].frame;

  /* --- 4. wait for the browsers to appear in the roster -------------- */
  const ourIds = new Set();
  let browserPlayer = null;
  for (let i = 0; i < 60 && ourIds.size < players.length; i++) {
    ourIds.clear();
    for (const p of room.state.players.values()) {
      if (p.id === room.state.myId) continue;
      if (!browserPlayer) browserPlayer = p;
      ourIds.add(p.id);
    }
    if (ourIds.size < players.length) await players[0].page.waitForTimeout(500);
  }
  if (!browserPlayer) throw new Error('no browser player joined the room');
  log('browser player joined:', browserPlayer.userName, '#' + browserPlayer.id);

  /* --- 4b. put the bots on opposite teams ------------------------------ */
  // Without this both bots land in the room's FFA team and play on the same
  // side of the map, so neither of them ever has to defend anything. The
  // teams are 2 = red and 3 = blue.
  if (CONFIG.opponent > 0 && joinOrder.length >= players.length) {
    try {
      joinOrder.forEach((id, index) => room.setTeam(id, index === 0 ? 2 : 3));
      log('teams assigned:', joinOrder.map((id, i) => `#${id} -> ${i === 0 ? 'red' : 'blue'}`).join(', '));
      await players[0].page.waitForTimeout(1000);
    } catch (err) {
      log('could not assign the teams:', err.message);
    }
  }

  // Now that the roster is known, tell every bot which player id the lobby
  // knows it by. If the physics body carries the same id, the bot does not
  // have to guess which disc is "us" at all.
  for (let i = 0; i < players.length; i++) {
    const lobbyId = joinOrder[i];
    if (lobbyId === undefined) continue;
    await players[i].frame.evaluate((id) => window.WDB.setConfig({ lobbyId: id }), lobbyId);
    log(`[${players[i].name}] lobby id ${lobbyId}`);
  }

  /* --- 5. hand the host to the browser and start the match ----------- */
  if (!CONFIG.roomUrl) {
    // The official client computes the deterministic initial state of the
    // match; only it can start a game that every client agrees on.
    try {
      room.giveHost(browserPlayer.id);
      log('host handed to the browser client');
      await players[0].page.waitForTimeout(2000);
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

  // Ready up, so the match can actually begin.
  for (const player of players) {
    await player.frame.evaluate(() => {
      const btn = document.getElementById('newbonklobby_readybutton');
      if (btn) btn.click();
    }).catch(() => {});
  }

  /* --- 6. play ------------------------------------------------------- */
  // Every bot writes its own trace file. The round ids restart with every
  // session, so two sessions must never share a file.
  const traces = players.map((player, i) => {
    const file = path.join(CONFIG.outDir, i === 0 ? 'trace.jsonl' : `trace-${i + 1}.jsonl`);
    // 'w', not 'a': two sessions in one file would interleave their
    // timestamps and poison the training set.
    const stream = fs.createWriteStream(file, { flags: 'w' });
    stream.write(JSON.stringify({
      type: 'meta',
      tool: 'wdb-bot',
      startedAt: new Date().toISOString(),
      room: room.shareLink,
      map: mapInfo ? mapInfo.name : null,
      minutes: CONFIG.minutes,
      bot: player.name
    }) + '\n');
    return { player, stream, file };
  });

  for (const { player, stream, file } of traces) {
    if (fs.existsSync(CONFIG.policyFile)) {
      const doc = JSON.parse(fs.readFileSync(CONFIG.policyFile, 'utf8'));
      await player.frame.evaluate((d) => window.WDB.setPolicy(d), doc);
      log(`[${player.name}] policy loaded: ${CONFIG.policyFile}`);
    } else {
      log(`[${player.name}] no trained policy yet — the expert plays (and teaches)`);
    }
  }

  const deadline = Date.now() + CONFIG.minutes * 60 * 1000;
  let lastTrace = 0;
  let summary = null;

  while (Date.now() < deadline) {
    await players[0].page.waitForTimeout(1000);
    try {
      const status = await players[0].frame.evaluate(() => window.WDB.status());
      if (status && status.physicsTick && Date.now() - lastTrace > CONFIG.traceEveryMs) {
        lastTrace = Date.now();
        for (const { player, stream } of traces) {
          const lines = await player.frame.evaluate(() => window.WDB.drainTrace());
          for (const line of lines) stream.write(line + '\n');
        }
        if (status.self && status.ball) {
          log(`t=${status.physicsTick} self=(${status.self.x.toFixed(1)},${status.self.y.toFixed(1)}) ` +
              `disc=${status.self.id} lobby=${status.lobbyId} ball=(${status.ball.x.toFixed(1)},${status.ball.y.toFixed(1)}) ` +
              `src=${status.source} why="${status.decision?.why || ''}" errors=${status.errors}`);
        }
      }
      summary = status;
    } catch (err) {
      log('status error:', err.message);
    }
  }

  for (const { stream } of traces) stream.end();
  try {
    await players[0].frame.evaluate(() => window.WDB.releaseKeys());
  } catch (err) { /* the page may be gone */ }

  const report = {
    startedAt: new Date(Date.now() - CONFIG.minutes * 60000).toISOString(),
    finishedAt: new Date().toISOString(),
    minutes: CONFIG.minutes,
    room: room.shareLink,
    map: mapInfo ? { name: mapInfo.name, author: mapInfo.author, dbid: mapInfo.dbid } : null,
    bots: traces.length,
    status: summary
  };
  fs.writeFileSync(path.join(CONFIG.outDir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  for (const { file } of traces) log('trace written to', file);
  log('report written to', path.join(CONFIG.outDir, 'report.json'));

  for (const player of players) {
    await player.browser.close().catch(() => {});
  }
  try { room.disconnect(); } catch (err) { /* ignore */ }
  // bonk.io keeps sockets alive; make sure the runner terminates.
  process.exit(0);
}

main().catch((err) => {
  console.error('runner failed:', err);
  process.exit(1);
});
