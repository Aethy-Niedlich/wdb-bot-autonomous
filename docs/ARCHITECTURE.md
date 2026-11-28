# Architecture

This document explains how the bot works, from the bonk.io room down to the
individual key press, and why each piece is built the way it is.

```
runner/play.mjs
 │
 ├─ bonktools ────────── Socket.IO ─────────────► bonk.io room server
 │    createRoom(mode=grapple, map=WeiRd DeAth BalL)
 │    joinRoom(url)  •  giveHost(playerId)  •  startGame()
 │
 └─ Playwright ───────── headless Chromium ──────► https://bonk.io/<room>
      ├─ addInitScript(bot/dist/wdb-bot.user.js)
      ├─ guest login, join the room
      └─ the bot script (below)

bot/dist/wdb-bot.user.js  (built from bot/src/*.js)
 │
 ├─ 10-physics.js   hook b2World.prototype.Step
 │                   → discs, ball, arena, grapple joints
 ├─ 20-perception.js mirrored state + 16 features
 ├─ 30-expert.js    rule based teacher        ┐
 ├─ 40-policy.js    MLP policy                ├ pick one
 ├─ 50-input.js     controls → key events     ┘
 ├─ 60-recorder.js  NDJSON trace
 └─ 70-main.js      the 30 Hz loop + window.WDB API
```

## 1. The room

bonk.io's multiplayer runs on Socket.IO. The `bonktools` package (MIT) is a
headless client for it, so the runner can create a room without a browser at
all:

```js
createRoom({
  auth: { type: 'guest', guestName: 'WDB Bot' },
  desiredState: {
    roomName: 'WDB Bot', password: '', maxPlayers: 4,
    mode: 'sp',      // 'sp' = grapple
    rounds: 3,
    map: <LZ-String blob of the map>
  },
  hidden: true
})
```

`mode: 'sp'` is the grapple mode that WeiRd DeAth BalL is played in. The map
blob is the map JSON compressed with LZ-String, which is the format the
headless client expects; the official client accepts the same map.

## 2. Who starts the match

This is the subtlest part of the protocol and it is worth spelling out.

bonk.io is **lock-step**: the server never sends positions. Every client
recomputes the whole match from the map, the seed and the stream of input
frames. To make sure everybody agrees, the room's **host** sends the
deterministic *initial state* (`is`) together with the game settings (`gs`)
in the packet that triggers the start.

The headless client library does not run the physics, so it cannot compute
that initial state — it sends an empty one. A client that receives an empty
initial state crashes the moment the round begins (`fromBase64(undefined)`).

The fix is to let the **real client** start the match:

1. the headless client creates the room and hands host ownership to the
   browser (`giveHost`),
2. the browser — which is running bonk.io's own code, including the physics —
   presses **Start**,
3. the browser computes the initial state and the server relays it to every
   player.

That is why the runner drives the lobby UI at all: it is the only way to get
a match that every client can agree on.

## 3. Reading the world

The bot never looks at pixels. bonk.io loads its physics as an Emscripten
Box2D build through RequireJS:

```js
window.requirejs.s.contexts._.defined['physics/box2dweb/Box2DModuleGJMod']
```

We patch `b2World.prototype.Step` and read the world after the game has
stepped it:

| what | how it is recognised |
|---|---|
| player disc | dynamic, radius ≈ 1.00 m, mass ≈ 1 |
| the ball | dynamic, radius ≈ 1.04 m, mass ≈ 0.17 |
| arena anchors | static bodies (goal zones, side walls, the centre barrier) |
| grapple | a joint whose two bodies are our disc and the ball |

The arena is reconstructed from the anchor bodies: the outermost static bodies
are the goal zones and the floor is where the players stand. The **walls**,
however, cannot be read that way — the anchor on each side sits in the middle
of the goal pocket, about 15 m outside the wall itself. The runner therefore
passes the map's geometry to the bot (`runner/map.mjs` derives the walls, the
goal areas and the floor from the map's shapes), and the bot recovers the live
offset from the ball waiting at the kickoff spot:

```
map metres  ──▶  live metres = map metres + (ball at rest − ball spawn)
walls        ±30.42   →  live  0.00 and 60.83
goal areas   ±58.33   →  live -27.92 and 88.75   (matches the live anchors)
floor        -20.42   →  live 39.55
```

### Which goal to attack

The map's goal areas are named after the team that *wins* when the ball gets
there, and they sit at the **opponent's** end: `"red win"` is at blue's end
and `"blue win"` at red's end. So the bot always attacks the extreme on the
far side of the barrier from itself.

### Rounds and outcomes

The bot tracks what happens in a round so that the training data can be
filtered by how it ended:

| event | how it is seen |
|---|---|
| goal | the ball crosses the wall we are attacking |
| conceded | the ball crosses the wall behind us |
| death | our disc disappears (the ball got us) |
| round over | the ball is back at the kickoff spot after having moved |

Each finished round is written to the trace as its own record, so the
trainer can keep only the rounds that were won (`--result win`).

### Identifying our own disc

The game does not tell the client which body is "us". The bot works it out:
it holds **right** for eight ticks and looks for the disc whose horizontal
velocity increased. The game only applies thrust to the player whose input it
received, so that is us. The identification is redone after every round reset.

## 4. The two brains

Both brains consume the same 16-feature vector, which is built in a **mirrored
frame**: the bot always behaves as if it were on the left side of the map, so
one policy serves both teams.

```
 0 ball_dx        4 self_vx        8  ball_side      12 ball_distance
 1 ball_dy        5 self_vy        9  kickoff        13 grapple_ready
 2 ball_vx        6 on_floor      10  ball_height    14 enemy_dx
 3 ball_vy        7 holding_ball  11  self_height    15 enemy_dy
```

**The expert** (`bot/src/30-expert.js`) is a small rule set:

* *dodge* — the ball kills, so if it is heading at us we move perpendicular to
  its path (or hop over it);
* *chase* — walk to the predicted landing spot of the ball;
* *grab* — when the ball is close and lower than we are, grapple it (the
  grapple latches onto the nearest object, so we have to be underneath it);
* *carry* — with the ball in hand, walk it towards the enemy's net and swing
  it when an opponent is close;
* *cover* — stand between the ball and our own net.

**The policy** (`bot/src/40-policy.js`) is a 16 → 64 → 64 → 27 MLP with tanh
hidden layers and a linear output. The 27 outputs are the clean combinations
of `[nothing|left|right] × [nothing|up|down] × [nothing|heavy|grapple]`.
Weights live in `models/policy.json` as base64 float32 arrays; the JavaScript
reader and the Python trainer are checked against each other by
`test/policy_parity.test.mjs`.

## 5. Input

The game listens for DOM keyboard events, so the bot dispatches synthetic
`keydown`/`keyup` events on the renderer element. Two details:

* bonk drops keys that were pressed at an inconvenient moment, so every held
  key is re-dispatched every 300 ms (auto-repeat);
* the key bindings are read from the game's own `localStorage` when it can be
  found, and fall back to arrows + `Z` (grapple) + `X` (heavy).

## 6. Learning loop

```
  match ──► trace.jsonl ──► train_bc.py ──► models/policy.json ──┐
     ▲                                                         │
     └─────────────────────────────────────────────────────────┘
                              (committed to the repository)
```

Each decision writes one NDJSON line with the feature vector, the control
mask that was applied and the reason the expert gave. The trainer filters the
rows (a single behaviour source, and only rows where the ball existed),
clones the expert's behaviour and exports the weights.

`train/train_bc.py` refuses to write a model from fewer than 200 samples, so
a broken run cannot replace a good policy with noise.

The loss is **weighted by inverse class frequency**. Walking dominates the
data (roughly 80% of all decisions), so an unweighted model converges on
"always walk left": 85% accurate, and it never grapples the ball at all.
The weights keep the rare, decisive actions — the hop and the grab — alive
through training.

## 7. Free hosting

The bot needs a machine that stays online. The cheapest one that needs no
account is **GitHub Actions**: a scheduled workflow starts a headless browser,
plays for a while and stops. Public repositories get free minutes.

Other options are documented in [DEPLOY.md](DEPLOY.md).
