#!/usr/bin/env node
/**
 * sim/fetch_engine.mjs — put bonk.io's client files in place.
 *
 * bonk.io's client is proprietary and is **not** redistributed with this
 * repository. This script pulls the three files the headless engine needs
 * into `sim/vendor/` (which is git-ignored), so a fresh checkout becomes
 * runnable with one command:
 *
 *   node sim/fetch_engine.mjs                # download
 *   node sim/fetch_engine.mjs --from ./dir   # build from copies you have
 *
 * The three files are:
 *
 *   bonk-core.mjs         the game's own code: the Physics class, the map
 *                          codec, the renderer (the part we need is Physics)
 *   Box2DModuleGlMod.js   bonk's patched Box2D build
 *   SafeTrig.js            a rounding helper the client relies on
 *
 * Where they come from
 * --------------------
 * The obvious place is bonk.io itself. Since 2026 the client ships as an
 * obfuscated build whose `requirejs` header no longer exposes the module
 * names, so the "rewrite the header into an ESM factory" trick no longer
 * produces a bootable core. The files below are therefore fetched from a
 * public copy of the last build that can be wrapped, which is what the
 * engine wrapper in `sim/engine.mjs` expects.
 *
 * If you have your own copies of the client files (for example saved from
 * the browser console), use `--from <dir>` instead; they must be named
 * `alpha2s.js`, `Box2DModuleGJMod.js` and `SafeTrig.js`.
 */
import { mkdirSync, writeFileSync, existsSync, readFileSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const VENDOR = join(HERE, 'vendor');

/**
 * Public copies of the client files. The first entry is the repository that
 * ships a working, wrappable build of the engine; the second is bonk.io
 * itself, which is tried last because its current build cannot be wrapped.
 */
const SOURCES = [
  {
    name: 'Aethy-Niedlich/wdb-bonk-bot',
    files: {
      'bonk-core.mjs': 'sim/bonk/bonk-core.mjs',
      'Box2DModuleGlMod.js': 'sim/bonk/Box2DModuleGlMod.js',
      'SafeTrig.js': 'sim/bonk/SafeTrig.js'
    }
  },
  {
    name: 'bonk.io (may not be wrappable)',
    files: {
      'SafeTrig.js': 'js/SafeTrig.js',
      'Box2DModuleGlMod.js': 'js/physics/box2dweb/Box2DModuleGJMod.js'
    }
  }
];

async function download(url) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  const text = await res.text();
  if (text.length < 500) throw new Error(`suspiciously small (${text.length} bytes): ${url}`);
  return text;
}

async function fetchOne(file, remote) {
  for (const source of SOURCES) {
    const path = source.files[file];
    if (!path) continue;
    const url = `https://raw.githubusercontent.com/${source.name}/main/${path}`;
    try {
      const text = await download(url);
      console.log(`  ${file} <- ${source.name} (${(text.length / 1024).toFixed(0)} KB)`);
      return text;
    } catch (e) {
      console.warn(`  ${file}: ${e.message}`);
    }
  }
  return null;
}

const fromIdx = process.argv.indexOf('--from');
const FROM = fromIdx >= 0 ? process.argv[fromIdx + 1] : null;

mkdirSync(VENDOR, { recursive: true });
const wanted = ['bonk-core.mjs', 'Box2DModuleGlMod.js', 'SafeTrig.js'];

for (const file of wanted) {
  const target = join(VENDOR, file);
  if (existsSync(target) && readFileSync(target, 'utf8').length > 500) {
    console.log(`  ${file} already present`);
    continue;
  }
  if (FROM) {
    const candidates = [
      join(FROM, file),
      join(FROM, 'alpha2s.js') === target ? '' : null,
      join(FROM, 'physics', 'box2dweb', file)
    ].filter(Boolean);
    const hit = candidates.find((c) => existsSync(c));
    if (!hit) {
      console.warn(`  ${file}: not found under ${FROM}`);
      continue;
    }
    copyFileSync(hit, target);
    console.log(`  ${file} <- ${hit}`);
    continue;
  }
  const text = await fetchOne(file, file);
  if (text) writeFileSync(target, text);
}

const missing = wanted.filter((f) => !existsSync(join(VENDOR, f)));
if (missing.length) {
  console.error(`\nmissing: ${missing.join(', ')}`);
  console.error('The engine cannot run without them. Try:');
  console.error('  node sim/fetch_engine.mjs --from <dir-with-the-client-files>');
  process.exit(1);
}
console.log('\nengine files are in sim/vendor/ — now run:  node sim/measure.mjs');
