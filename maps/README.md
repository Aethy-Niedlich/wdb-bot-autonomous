# The map in this folder

`wdb.json` is the **WeiRd DeAth BalL** map for bonk.io:

| field | value |
|---|---|
| map id | 80622 |
| name | WeiRd DeAth BalL |
| author | jin0412 |
| mode | `sp` (grapple) |
| pixels per metre | 12 |

It is included here so the bot can open a WeiRd DeAth BalL room by itself
instead of needing somebody to host one. The file is the raw map object in
bonk.io's own format (shapes, fixtures, bodies, joints, spawns and cap
zones); `runner/map.mjs` compresses it into the string the room protocol
expects.

## Provenance

The map is community content from bonk.io's public map database and belongs
to its author. It is **not** part of bonk.io's game code and it is not
modified here. If you would rather not ship it, delete the file and pass a
different map:

```bash
node runner/play.mjs --map-file /path/to/your/map.json
```

The bot then plays whatever map that file describes — the controller does
not hard-code anything about WeiRd DeAth BalL, it reads the arena from the
live physics.

## Map format, in short

```jsonc
{
  "v": 15,                       // map version
  "s": { "re": false, "pq": 1 },  // settings: restitution, physics quality
  "physics": {
    "ppm": 12,                   // pixels per metre
    "shapes":   [ /* polygons and circles */ ],
    "fixtures": [ /* shape + material + density */ ],
    "bodies":   [ /* named bodies: DeathBall, Walls, Base, Barriers, "red win" ... */ ],
    "joints":   [ /* gear joints */ ]
  },
  "spawns":  [ { "x": -315, "y": 212.5, "n": "Bluede" } ],
  "capZones":[ { "n": "Cap Zone", "ty": 3 } ],
  "m": { "a": "jin0412", "n": "WeiRd DeAth BalL ", "dbid": 80622, "mo": "sp" }
}
```

The goal zones are the `"red win"` and `"blue win"` bodies; the cap zones kill
a disc that enters them, which is how a goal is scored.
