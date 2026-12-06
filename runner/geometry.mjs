/**
 * runner/geometry.mjs — the map's geometry, read out of the map file.
 *
 * Kept apart from runner/map.mjs so that the simulator can use it without
 * pulling in the lobby-client dependencies: this module has no imports at all,
 * and both the live runner and the headless simulator derive their arena
 * from it, so there is exactly one definition of "where is the goal".
 */
/**
 * Work out the play area of a map from its shapes.
 *
 * The geometry is read out of the map file itself, never guessed:
 *
 *   - a *body* is an anchor; a *shape* is attached to it with an offset, so
 *     a shape's place on the map is `body.p + shape.c`.
 *   - the goal pockets are the **cap zones**: `mapJson.capZones` points at a
 *     fixture, and that fixture's shape is the pocket — a wide, very tall box
 *     at each end of the map.
 *   - the ball scores when it *touches* a pocket, so the line the ball's
 *     centre has to cross is the pocket's inner edge plus one ball radius.
 *     For "WeiRd DeAth BalL" the pockets span map x = -750..-650 and
 *     +650..+750, so the lines are map x = -637.5 px and +637.5 px.
 *   - the side walls are the tall, narrow boxes *inside* the pockets; the
 *     boxes beyond the pockets are the arena's outer walls.
 *   - the floor is the widest horizontal box near the bottom.
 *
 * Everything is returned in *map metres*; the bot adds the live offset.
 */
export function computeGeometry(mapJson) {
  const ppm = mapJson.physics?.ppm || 12;
  const shapes = mapJson.physics?.shapes || [];
  const fixtures = mapJson.physics?.fixtures || [];
  const bodies = mapJson.physics?.bodies || [];
  const capZones = mapJson.capZones || [];

  // Every shape of every static body, placed on the map.
  const boxes = [];
  const boxByFixture = new Map();
  for (const body of bodies) {
    if (!body.s) continue;
    // The ball is not part of the level, and the level itself ("Base") is
    // marked dynamic even though it never moves, so everything but the ball
    // counts as geometry.
    if (body.s.n === 'DeathBall') continue;
    for (const fi of body.fx || []) {
      const fx = fixtures[fi];
      if (!fx) continue;
      const shape = shapes[fx.sh];
      if (!shape) continue;
      const cx = body.p[0] + (shape.c ? shape.c[0] : 0);
      const cy = body.p[1] + (shape.c ? shape.c[1] : 0);
      const box = {
        fixture: fi,
        body: body.s.n || '',
        type: shape.type,
        x0: cx - (shape.w || 0) / 2,
        x1: cx + (shape.w || 0) / 2,
        y0: cy - (shape.h || 0) / 2,
        y1: cy + (shape.h || 0) / 2,
        rotated: !!shape.a
      };
      boxes.push(box);
      boxByFixture.set(fi, box);
    }
  }

  // The radius of the ball, straight from the map's own ball body.
  const ballBody = bodies.find((b) => b.s?.n === 'DeathBall');
  let ballRadiusPx = 12.5;
  if (ballBody) {
    for (const fi of ballBody.fx || []) {
      const fx = fixtures[fi];
      const shape = fx ? shapes[fx.sh] : null;
      if (shape && shape.type === 'ci' && shape.r) { ballRadiusPx = shape.r; break; }
    }
  }

  // The goal pockets.
  const pockets = [];
  for (const cz of capZones) {
    const box = boxByFixture.get(cz.i);
    if (!box) continue;
    pockets.push({
      team: typeof cz.ty === 'number' ? cz.ty : null,
      body: box.body,
      x0: Math.min(box.x0, box.x1),
      x1: Math.max(box.x0, box.x1)
    });
  }
  // Fall back to the named goal bodies if the map declares no cap zones.
  if (!pockets.length) {
    for (const body of bodies) {
      const name = body.s?.n || '';
      if (name !== 'red win' && name !== 'blue win') continue;
      pockets.push({
        team: name === 'red win' ? 2 : 3,
        body: name,
        x0: body.p[0] - 50,
        x1: body.p[0] + 50
      });
    }
  }

  // The line the ball's *centre* has to reach: the inner edge of the pocket
  // plus one ball radius, because the ball has to touch the pocket.
  let goalLineLeft = null, goalLineRight = null;
  let goalTeamLeft = null, goalTeamRight = null;
  let pocketInnerLeft = null, pocketInnerRight = null;
  let pocketOuterLeft = null, pocketOuterRight = null;
  for (const p of pockets) {
    if (p.x1 < 0) {
      pocketInnerLeft = p.x1; pocketOuterLeft = p.x0;
      goalLineLeft = p.x1 + ballRadiusPx;
      goalTeamLeft = p.team;
    } else {
      pocketInnerRight = p.x0; pocketOuterRight = p.x1;
      goalLineRight = p.x0 - ballRadiusPx;
      goalTeamRight = p.team;
    }
  }

  // The tall, narrow boxes are the walls. The ones outside the pockets are
  // the arena's outer walls; the ones inside bound the play area.
  const verticals = boxes.filter(
    (b) => b.type === 'bx' && !b.rotated && b.y1 - b.y0 > 400 && b.x1 - b.x0 <= 40
  );
  let pocketOuter = 0;
  if (pocketOuterLeft !== null) pocketOuter = Math.max(pocketOuter, Math.abs(pocketOuterLeft));
  if (pocketOuterRight !== null) pocketOuter = Math.max(pocketOuter, Math.abs(pocketOuterRight));
  // The map also carries hair-thin decorative bars next to the real walls;
  // the wall is the thick one, so prefer it when both are there.
  const thick = verticals.filter((b) => (b.x1 - b.x0) > 5);
  const walls = (thick.length ? thick : verticals)
    .map((b) => (b.x0 + b.x1) / 2)
    .filter((x) => !(pocketOuter > 0 && Math.abs(x) >= pocketOuter - 1))
    .sort((a, b) => a - b);
  const wallLeft = walls.length ? walls[0] : null;
  const wallRight = walls.length ? walls[walls.length - 1] : null;

  // The floor: the widest horizontal box near the bottom.
  const flats = boxes
    .filter((b) => b.type === 'bx' && !b.rotated && b.x1 - b.x0 > 400 && b.y1 - b.y0 <= 100)
    .map((b) => b.y0)
    .sort((a, b) => a - b);
  let floor = null;
  for (const top of flats) {
    if (ballBody && top < ballBody.p[1]) continue;
    if (floor === null || top < floor) floor = top;
  }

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
    ballRadius: ballRadiusPx / ppm,
    // the walls that bound the play area (the tall boxes inside the pockets)
    wallLeft: wallLeft === null ? null : wallLeft / ppm,
    wallRight: wallRight === null ? null : wallRight / ppm,
    // the lines the ball's centre has to cross to score, and who scores there
    goalLineLeft: goalLineLeft === null ? null : goalLineLeft / ppm,
    goalLineRight: goalLineRight === null ? null : goalLineRight / ppm,
    goalTeamLeft: goalTeamLeft,
    goalTeamRight: goalTeamRight,
    // the inner edges of the goal pockets (the ball is inside the pocket)
    pocketInnerLeft: pocketInnerLeft === null ? null : pocketInnerLeft / ppm,
    pocketInnerRight: pocketInnerRight === null ? null : pocketInnerRight / ppm,
    // the top surface of the floor
    floorY: floor !== null ? floor / ppm : null,
    // the static bodies, so the bot can line the live world up with the map
    anchors: anchors
  };
}
