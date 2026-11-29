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

/**
 * Work out the play area of a map from its shapes.
 *
 * The map's *bodies* are only anchors: the "Unnamed" body on each side sits
 * in the middle of the goal pocket, not on the wall. The walls themselves
 * are shapes, so we read them from the geometry:
 *
 *   - the thin, very tall rectangles are the walls and the centre barrier
 *     (the outermost two are the walls, the one in between is the barrier)
 *   - the widest horizontal rectangle near the bottom is the floor
 *   - the named bodies "red win" / "blue win" are the goal areas, one at
 *     each end, named after the team that wins when the ball gets there
 *
 * Everything is returned in *map metres*; the bot adds the live offset.
 */
export function computeGeometry(mapJson) {
  const ppm = mapJson.physics?.ppm || 12;
  const shapes = mapJson.physics?.shapes || [];

  const thinTall = [];
  const flats = [];
  for (const shape of shapes) {
    if (shape.type !== 'bx') continue;
    const w = shape.w, h = shape.h, c = shape.c;
    if (h > 100 && w <= 5) {
      thinTall.push(c[0]);          // a wall or the centre barrier
    } else if (h <= 100 && w > 400) {
      flats.push(c[1] - h / 2);     // top surface of a wide platform (y grows downwards)
    }
  }
  thinTall.sort((a, b) => a - b);

  const bodies = mapJson.physics?.bodies || [];
  const named = (name) => bodies.find((b) => b.s?.n === name);
  const ballBody = named('DeathBall');
  const redWin = named('red win');
  const blueWin = named('blue win');

  // The floor is the wide platform the ball rests on: the one whose top
  // surface sits just below the ball's spawn point (y grows downwards, so
  // "below" means a larger y).
  const spawnY = ballBody ? ballBody.p[1] : 0;
  let floor = null;
  for (const top of flats) {
    if (top < spawnY) continue;
    if (floor === null || top < floor) floor = top;
  }

  // The goal areas: the named bodies at each end.
  const goalXs = [redWin, blueWin].filter(Boolean).map((b) => b.p[0] / ppm);
  const goalLeft = goalXs.length ? Math.min(...goalXs) : null;
  const goalRight = goalXs.length ? Math.max(...goalXs) : null;

  // Every static body of the map, in metres. The live world has exactly
  // these bodies (shifted), so the bot can line them up to find out where
  // the map ended up in the live world.
  const anchors = [];
  for (const body of bodies) {
    if (!body.s || body.s.type !== 's') continue;   // 's' = static, 'd' = dynamic
    anchors.push({ x: body.p[0] / ppm, y: body.p[1] / ppm, name: body.s.n || '' });
  }

  return {
    // where the ball waits for the kickoff, relative to the map origin
    ballSpawn: ballBody ? { x: ballBody.p[0] / ppm, y: ballBody.p[1] / ppm } : { x: 0, y: 0 },
    // the walls that bound the play area (the thin verticals), outermost first
    wallLeft: thinTall.length ? thinTall[0] / ppm : null,
    wallRight: thinTall.length ? thinTall[thinTall.length - 1] / ppm : null,
    barrierX: thinTall.length > 2 ? thinTall[Math.floor(thinTall.length / 2)] / ppm : null,
    goalLeft: goalLeft,
    goalRight: goalRight,
    // the top surface of the floor
    floorY: floor !== null ? floor / ppm : null,
    // the static bodies, so the bot can line the live world up with the map
    anchors: anchors
  };
}

/** Convenience: load + encode in one go. */
export function loadMapBlob(opts = {}) {
  const map = loadMap(opts);
  return { ...map, blob: encodeMap(map.json), geometry: computeGeometry(map.json) };
}
