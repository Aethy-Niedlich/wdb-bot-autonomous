#!/usr/bin/env node
/**
 * runner/map.mjs — load the WDB map and encode it the way bonk.io expects.
 *
 * The map travels through the room protocol as one string. The official
 * client sends the map object inside the lobby/game settings; bonk.io's
 * headless client library expects the same map as an LZ-String blob, which we
 * compress here.
 *
 * The map itself is community content (bonk.io map id 80622, "WeiRd DeAth
 * BalL", by jin0412). See maps/README.md for provenance.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import LZString from 'lz-string';
import { computeGeometry } from './geometry.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, '..');

/**
 * @param {object} [opts]
 * @param {string} [opts.file]  path to the raw map JSON
 * @param {string} [opts.id]    map name shown in the lobby (default "WeiRd DeAth BalL")
 */
export function loadMap(opts = {}) {
  const file = opts.file || path.join(repoRoot, 'maps', 'wdb.json');
  if (!fs.existsSync(file)) {
    throw new Error(
      `map file not found: ${file}\n` +
      'Put the WDB map JSON there (see maps/README.md) or pass --map-file.'
    );
  }
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  return {
    json: raw,
    name: raw?.m?.n?.trim() || opts.id || 'custom map',
    author: raw?.m?.a || 'unknown',
    dbid: raw?.m?.dbid ?? null
  };
}

/** Encode a map object the way the bonk.io headless client expects it. */
export function encodeMap(mapJson) {
  return LZString.compressToBase64(JSON.stringify(mapJson));
}

/** Convenience: load + encode in one go. */
export function loadMapBlob(opts = {}) {
  const map = loadMap(opts);
  return { ...map, blob: encodeMap(map.json), geometry: computeGeometry(map.json) };
}

export { computeGeometry };
