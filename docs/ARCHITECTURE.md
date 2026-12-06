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
of the goal pocket, about 12 m outside the wall itself. The runner therefore
passes the map's geometry to the bot (`runner/geometry.mjs` derives the walls,
the goal lines, the floor and the list of static bodies from the map's
shapes and its cap zones).

The goal line is the part that is easy to get wrong. The ball scores by
*touching* a goal pocket, and the pockets are the map's **cap zones**: a
wide, very tall box at each end of the map, spanning map x = ±650..±750 px.
The ball's centre therefore has to reach ±637.5 px — the pocket's inner edge
plus one ball radius — which is map x = ±53.125 m. Reading the goal off the
thin ±365 px bars instead (they are the edges of the *visible map*, not the
pockets) puts it 22.7 m out, further than the ball can ever get, so a goal
could never be detected at all.

To place the map in the live world the bot lines the live static bodies up
with the map's: it tries every live body against every map body and keeps the
shift that puts the whole map on top of the live world. (Guessing the shift
from the ball's position does not work — the ball is only at the kickoff spot
for a moment, and a wrong guess puts the walls in the wrong place, which is
how the bot once decided it had scored with the ball nowhere near a goal.)

```
map metres  ──▶  live metres = map metres + the shift found by matching
side walls   ±29.58   →  live   0.83 and 60.00   (map x = ±355 px)
goal lines   ±53.13   →  live -22.71 and 83.54   (map x = ±637.5 px)
goal pockets ±54.17   →  live -23.75 and 84.58   (map x = ±650 px)
floor         18.75   →  live  39.58
```

The live goal lines (-22.71 m and +83.54 m) are the numbers the engine
reports, and they are what `sim/measured-physics.json` records.

The match is done on the **whole** set of static bodies, not on the two
outermost ones: while the world is still being built the goal markers may be
missing, and then the anchor in the middle would be taken for a wall.

### Which goal to attack

The map's goal areas are named after the team that *wins* when the ball gets
there, and they sit at the **opponent's** end: `"red win"` is at blue's end
and `"blue win"` at red's end. So the bot always attacks the extreme on the
far side of the barrier from itself. Team 2 (red) spawns on the right and
attacks the left pocket; team 3 (blue) spawns on the left and attacks the
right one.

### What actually scores

A point is scored when one team is **wiped out**, not when the ball crosses
a line. The ball can do that two ways: it kills any disc it touches, and
reaching a goal pocket completes the map's cap zone, which kills the other
team. So the round tracker watches the *opponent's disc* disappear — that is
the win signal — and uses the goal lines as a secondary hint.

### Which half are we on?

"Which half of the map are we on" sounds like a question about our position,
and that is exactly the trap: the disc crosses the middle constantly, and
every time it does, the whole mirrored frame flips — the bot then walks
towards the *other* net. The goal it was carrying the ball to swaps sides
underneath it.

What does not change is the **team**. A team always spawns on its own half,
so the kickoff — the one moment when everybody is still at their spawn —
tells us which half belongs to which team. The bot learns that map from
*every* disc, not just its own: a bot that briefly locked onto the
opponent's disc must not be able to poison it. From then on the side
follows the team id, so the mirrored frame never flips mid-round.

The team ids on this map are 2 (red, which spawns right) and 3 (blue, which
spawns left), which is what the reference kick-off recordings show.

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

The round ids restart with every session, so each bot writes its **own**
trace file — two sessions sharing a file would mix their round ids.

### Identifying our own disc

The game does not tell the client which body is "us". The bot works it out:
it holds a key for eight ticks and looks for the disc whose velocity moved
the way it should. The game only applies thrust to the player whose input it
received, so that is us. The identification is redone after every round reset.

Which key matters when two bots share the room. If both hold "right", each
of them sees the other one's disc speed up as well and cannot tell the two
apart — it locks onto whichever disc happened to move more, and from then on
it is playing the opponent. So every bot gets its own probe: the runner
hands the first bot "right" (and looks for the disc that speeds up) and the
second one "left" (and looks for the disc that slows down).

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

The bot learns by **outcome-filtered DAgger**: the policy plays, the expert
labels what it saw, and only the rounds that were won are used for training.

```
  match ──► trace.jsonl ──► train_bc.py ──► models/policy.json ──┐
     ▲                    (--source teacher                  │
     │                     --result auto)                     │
     └─────────────────────────────────────────────────────────┘
                              (committed to the repository)
```

### The teacher label

Every recorded row carries two masks:

| field | meaning |
|---|---|
| `a` | the control mask the bot actually applied |
| `x` | the control mask the **expert** would have applied in that state |

`x` is written on every step, even when the policy is the one driving. That
is what makes the data useful: without it the trace only says what the policy
did, and training on that teaches the policy to imitate itself. With it, the
trace says *the states the policy visited, and what the teacher would have
done there* — which is exactly the dataset DAgger asks for.

The trainer keeps the two apart. `--source expert` uses the teacher's label,
`--source policy` uses the policy's own action, and `--source teacher` is the
strict subset: only rows that carry an explicit `x`. A row with a label
belongs to the expert set alone, so a state never ends up with two different
labels.

### The outcome filter

Each finished round is written to the trace as its own record
(`{"type":"round","round":7,"result":"win","reason":"goal"}`), and the rows
belonging to it carry that round's id. `--result win` keeps only the rounds
that were won, so the policy is trained on the situations that actually
worked. `--result auto` — the default in the training workflow — prefers the
won rounds and falls back to everything when there are not enough of them yet.

### Mixing

`--expert-mix` decides how often the expert is allowed to *act* rather than
just label. The label is written either way; mixing only decides who drives.
It keeps the visited states inside the distribution the expert was written
for, which matters because the expert's advice is only good in states it
understands.

### Guard rails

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
