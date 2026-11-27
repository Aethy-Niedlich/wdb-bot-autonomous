# bonk.io protocol notes

Everything here was established by observing the live game and its client
while building this bot. It is written down because most of it is not
documented anywhere else, and because the bot depends on it.

## Transport

* **Socket.IO** (Engine.IO v3) over TLS, default path `/socket.io/`.
* The room server is chosen per region; the client asks
  `POST https://bonk2.io/scripts/getrooms.php` for the server list and
  connects to `https://<server>.bonk.io/`.
* `POST https://bonk2.io/scripts/autojoin.php` with a `joinID` resolves a room
  link (`bonk.io/<6 digits><5 character bypass>`) into a server and address.
* The certificate chain of the game servers is incomplete, so Node clients
  need `rejectUnauthorized: false`. Browsers are more forgiving here because
  the chain is served by the CDN front end.

## The room

| direction | id | payload |
|---|---|---|
| → | 12 | create room: `{peerID, roomName, maxPlayers, password, dbid, guest, minLevel, maxLevel, latitude, longitude, country, version, hidden, quick, mode}` |
| → | 13 | join room: `{joinID, roomPassword, guest, dbid, version, peerID, bypass, guestName\|token, avatar}` |
| → | 4 | input frame: `{c: frameCounter, f: frame}` |
| → | 5 | trigger start: `{is: <initial state>, gs: <game settings>}` |
| → | 22 / 23 | map delete / map add: `{d}` / `{m: <map blob>}` |
| → | 11 | inform in lobby: `{sid: playerId, gs: {...}}` |
| → | 34 | change host: `{targetId}` |
| ← | 3 | joined room: `(roomId, hostId, peers[], ..., autoJoinId, bypass)` |
| ← | 4 | player joined |
| ← | 5 / 6 | player left / host left |
| ← | 7 | input frame of another player: `{c, f}` |
| ← | 15 | game start: `{is: <initial state>, gs: {...}}` |
| ← | 16 | status message |
| ← | 49 | share link (room id + bypass) |

## The game is lock-step

The server **never sends positions**. It relays input frames; every client
recomputes the whole match locally from the map, the seed and the inputs. The
only thing that has to be agreed up front is the *initial state*.

`is` is encoded like this:

```
is = swapHead(LZString.compressToEncodedURIComponent(base64(PSON.encode(state))))
```

where `swapHead` flips the case of the first 101 characters. The decoded state
holds at least `players[]` and `discs[]`.

The **host** sends `is` in the trigger-start packet. If it is empty, every
other client crashes when the round begins — which is exactly what happens
when a headless client hosts the room. That is why this bot hands host
ownership to the real client before starting a match.

## Controls

Six controls, packed into one byte, in this order:

| bit | value | control |
|---|---|---|
| 0 | 1 | left |
| 1 | 2 | right |
| 2 | 4 | up |
| 3 | 8 | down |
| 4 | 16 | heavy |
| 5 | 32 | grapple |

The same layout appears in the replay format (`u16 slot, u32 tick, u8 flags`),
in the physics input struct (`{left, right, up, down, action, action2}`) and
in the game's own key handling.

* `grapple` fires a rope at the **nearest** object in reach — there is no aim
  vector in the protocol, the game picks the target itself.
* `heavy` makes the disc heavier and slower; `up + heavy + grapple` is the
  super jump.
* A jump always starts by grappling the ground.

## The map

Maps are stored as a JSON object with a `physics` section (shapes, fixtures,
bodies, joints), a `ppm` (pixels per metre, 12 for bonk.io) and a `m` section
with the name, author and database id.

The WeiRd DeAth BalL map is id **80622**, author **jin0412**, and is played in
the grapple mode (`sp`).

In the live physics the map's coordinates are shifted so that the map origin
sits at the position of the map's "Base" body. For WDB that origin is at
x ≈ 30.42 m, and the arena runs from x ≈ -27.92 m (the red goal zone) to
x ≈ 88.75 m (the blue goal zone) with the floor at y ≈ 39.58 m.

The bodies the bot sees:

| body | dynamic? | mass | radius | meaning |
|---|---|---|---|---|
| arrayID 0, 1 | yes | 1.00 | 1.00 m | player discs |
| arrayID 4 | yes | 0.17 | 1.04 m | the DeathBall |
| arrayID 6 | yes | 9.48 | — | the map's "Base" body |
| arrayID 0..3, 7, 8 | no | 0 | — | arena anchors (goals, walls, barrier) |

## What the game exposes to a script

* `window.requirejs.s.contexts._.defined['physics/box2dweb/Box2DModuleGJMod']`
  — the Box2D module, whose `b2World.prototype.Step` can be wrapped.
* `window.PIXI` — the renderer (the classic "Bonk Commands" trick hooks
  `PIXI.Graphics.prototype.drawCircle` to find players on screen).
* `#gamerenderer` — the element the keyboard events have to be dispatched on.
* `#pretty_top_name` — the player's own name.
* `localStorage` — the game's saved key bindings.

## Reading a room list

The public room list is delivered over Socket.IO when a client asks for the
lobby state; the browser shows it in `#roomlisttable`. Joining somebody
else's room works with the same `bonk.io/<id><bypass>` link.
