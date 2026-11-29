# WDB Bot

A Bonk.io **WeiRd DeAth BalL** bot that lives entirely in this repository, plays the
real game on bonk.io from a headless browser, records what it does and learns a
policy from its own matches.

There is nothing to install on your machine. The bot runs on **GitHub Actions**
(free for public repositories), the training data and the learned policy are
committed back to the repository, and every match is archived as an artefact.

```
┌─ GitHub Actions (free, cron) ────────────────────────────────┐
│                                                               │
│   runner/play.mjs                                            │
│     ├── bonktools  ──── Socket.IO ────► bonk.io room server │
│     │                  (grapple mode, WeiRd DeAth BalL map)   │
│     └── Playwright ──► headless Chromium ──► bonk.io client  │
│                          └── bot/src/*  (the brain)          │
│                                └── trace.jsonl  (training)   │
│                                                               │
│   runner/train_bc.py  ──► models/policy.json ──► committed   │
└───────────────────────────────────────────────────────────────┘
```

---

## How it works

**1. The room.** bonk.io runs its own Socket.IO protocol. The
[`bonktools`](https://www.npmjs.com/package/bonktools) package (MIT) speaks it
without a browser, so the runner creates a room in **grapple mode** (`sp`) with
the **WeiRd DeAth BalL** map and gets a shareable link.

**2. The match.** A headless Chromium opens that link, logs in as a guest and
joins. Host ownership is then handed to the browser, because bonk.io's real
client is the only one that can compute the deterministic *initial state* of a
match — without it every other client crashes when the round starts. The
browser then presses **Start** and the round begins.

**3. The brain.** The bot script is injected into the game page
(`bot/dist/wdb-bot.user.js`). It does **not** guess where things are from
pixels: it hooks the game's own Box2D world
(`physics/box2dweb/Box2DModuleGJMod`) and reads the exact position and
velocity of the ball and of every player, thirty times a second.

```
bonk.io page
 └── <iframe id="maingameframe">  gameframe-release.html
      ├── RequireJS  →  Box2D (Emscripten)
      │     └── b2World.prototype.Step  ←  we hook this
      ├── PIXI renderer
      └── keyboard listeners  ←  we dispatch synthetic key events here
```

**4. The controller.** Two brains share one set of eyes:

| brain | what it is | used for |
|---|---|---|
| **expert** (`bot/src/30-expert.js`) | rules: intercept the ball, dodge it, grab it, carry it to the enemy's net | plays out of the box and produces the training data |
| **policy** (`bot/src/40-policy.js`) | a small MLP (16 → 64 → 64 → 27) that imitates the expert | takes over once `models/policy.json` exists |

**5. The learning loop.** Every decision is written to an NDJSON trace. Each
row carries the feature vector, the control mask that was **applied** (`a`)
and the control mask the **expert** would have applied in the same state
(`x`). The second one is what makes the loop work: it turns the trace into
"the states the policy visited, and what the teacher would have done there",
so the policy can be trained on its own mistakes instead of on its own
habits.

`train/train_bc.py` then clones that behaviour, keeping only the rounds that
were **won** (`--result`), and exports the weights to `models/policy.json`,
which is committed back to the repository — where the next scheduled run
picks it up. This is outcome-filtered [DAgger](https://arxiv.org/abs/1011.0686):
play, label, keep what worked, repeat.

Two bots join the same room for this. With a single player the round is
never really played — the ball just sits at the kickoff spot — so no goals
and no outcomes would ever be recorded.

---

## Run it

### On GitHub Actions (the free "website")

1. Create a repository from this one (or push it to your own account).
2. Make it **public** if you want the unlimited free Actions minutes.
3. **Install the workflows.** Automated accounts are not allowed to write
   into `.github/workflows/`, so the three workflow files are staged in
   `workflows/`. Copy them into place once:

   ```bash
   GITHUB_TOKEN=ghp_... GITHUB_REPOSITORY=owner/repo node scripts/install-workflows.mjs
   ```

   or, without a token: on github.com choose **Add file → Create new file**,
   type the path `.github/workflows/play.yml` and paste the contents of
   `workflows/play.yml` (same for `ci.yml` and `train.yml`).

4. Open the **Actions** tab and enable the `play` workflow, or just wait for
   the schedule to fire.

`play.yml` creates a room, plays for ten minutes, uploads the trace and the
report as artefacts and commits the trace into `data/traces/`. `train.yml`
retrains the policy from everything in `data/traces/` and commits
`models/policy.json`. `ci.yml` runs the unit tests on every push.

Optional repository secrets:

| secret | why |
|---|---|
| `BONK_USER` / `BONK_PASS` | a bonk.io account gives the bot a stable name and level; guests work too |

### Locally (if you want to watch it)

```bash
npm install
npx playwright install chromium
node bot/build.mjs
node runner/play.mjs --minutes 5 --out runs/local
```

Add `--headful` to watch the browser window, and `WDB_CHROMIUM_PATH=/usr/bin/chromium`
if your system Chromium is newer than the Playwright build.

To join a room somebody else hosts (for example a private practice room):

```bash
node runner/play.mjs --room-url https://bonk.io/123456abcde --minutes 30
```

### Train

```bash
pip install numpy
python3 train/train_bc.py --data runs/latest/trace.jsonl --out models/policy.json
```

That clones the expert. For the **DAgger** step — training on the states the
policy visited, labelled by the expert, and keeping only the rounds that
were won — use:

```bash
python3 train/train_bc.py \
  --data data/traces \
  --out models/policy.json \
  --source teacher \      # only the rows the expert labelled
  --result auto \         # prefer the won rounds, fall back to all of them
  --epochs 120
```

| flag | meaning |
|---|---|
| `--source expert` | the teacher's label, plus the legacy expert demonstrations |
| `--source teacher` | only the rows that carry an explicit teacher label (`x`) |
| `--source policy` | the policy's own action — self-imitation, rarely useful |
| `--result win` | only the rounds that were won |
| `--result auto` | prefer the won rounds, fall back to every round |

The trainer prints the action histogram, the training accuracy and a
per-action breakdown; it refuses to write a policy from fewer than 200
samples so that a broken run cannot overwrite a good model with noise.

It also **weights the classes by inverse frequency**. The expert spends most
of its time walking and only rarely grapples, so an unweighted model happily
learns "always walk left" — 85% accurate and completely useless. With the
weights, the rare but decisive actions (the jump and the grab) survive the
training.

---

## Repository layout

```
bot/
  src/00-config.js      control encoding, tunables, shared helpers
  src/10-physics.js     the Box2D hook: bodies, ball, arena, grapple joints
  src/20-perception.js  mirrored state + the 16 feature vector
  src/30-expert.js      the rule based teacher
  src/40-policy.js      MLP inference (loads models/policy.json)
  src/50-input.js       control set → synthetic key events
  src/60-recorder.js    NDJSON training traces
  src/70-main.js        the loop and the window.WDB API
  build.mjs             concatenates src/ into dist/wdb-bot.user.js
runner/
  play.mjs              room + browser + bot + trace collection
  map.mjs               loads and encodes the map
train/
  dataset.py            traces → (features, actions)
  train_bc.py           behaviour cloning → models/policy.json
models/policy.json      the learned policy (committed)
maps/wdb.json           the WeiRd DeAth BalL map (see maps/README.md)
test/bot.test.mjs       unit tests (node --test)
test/dataset.test.mjs   the trainer and the outcome filter
probe/                  small scripts that check a fact against the live game
docs/                   architecture, protocol notes, deployment options
```

---

## The bot's API

The injected script exposes a small API on `window.WDB` so the runner can ask
questions and pull data out:

```js
WDB.status()            // { self, ball, arena, source, decision, errors, ... }
WDB.state()             // the current symmetric state + feature vector
WDB.startRecording()    // begin writing traces
WDB.drainTrace()        // pull the recorded NDJSON lines
WDB.setPolicy(doc)      // load a policy at runtime
WDB.setEnabled(false)   // stop controlling (release all keys)
WDB.setConfig({...})    // tune the controller live
WDB.calibrate()         // force a re-identification of our own disc
```

---

## How the bot knows which player it is

The game never tells the client which physics body belongs to it. The bot
finds out: it holds a key for eight ticks and watches which disc moves the
way it should — the game only applies thrust to the player whose input it
received, so that disc is us. The identification is re-done whenever the
round resets and the slots are renumbered.

With two bots in the same room this needs one more thing: the bots must not
use the *same* key, or each of them sees the other one's disc move too and
cannot tell which is which. So every bot is given its own probe — the first
holds **right**, the second holds **left** — and the runner passes it to the
bot when it starts.

The bot also learns **which half of the map is ours** from the kickoff, when
everybody is still on their own half. The team id is stable, so the side
never changes during a round. (Deriving it from our own position instead
would flip the whole mirrored frame every time the disc crossed the middle,
and the bot would walk towards the wrong net.)

Two bots also need to be on **opposite teams**: the runner switches the
room's teams on and hands out red and blue. Without that both bots land in
the room's free-for-all team, play on the same side of the map and never
have to defend anything.

---

## Honest limitations

* **The ball kills.** The expert is deliberately cautious: dying is worse
  than losing the ball. It plays defensively until it has learned a better
  trade-off from data.
* **The first seconds of a round are a countdown.** The world is frozen and
  input is ignored until the round starts, so the bot appears to sit still
  for the first four or five seconds while already holding the right keys.
* **One opponent.** A room with two bot instances gives a real 1v1; with one
  instance the opponent is a human or nobody.
* **The self-play loop is wired up now.** The bot notices when the ball goes
  past a wall (a goal), when its own disc disappears (the ball got it) and
  when the round resets. Every finished round is written to the trace as a
  separate record, and the trainer can train only on the rounds that were
  won:

```bash
python3 train/train_bc.py --data data/traces --source teacher --result win --out models/policy.json
```

Every recorded row also carries the **teacher's** answer to the state the
policy visited, so the policy is trained on its own mistakes instead of on
its own habits. Without that label the bot would only ever imitate itself,
which locks in whatever it already does — including its mistakes.

**The learned policy is only as good as the traces.** The first policy is
  an imitation of the expert, so it inherits the expert's limits. The
  DAgger loop improves on it only as fast as the bot wins rounds, and a bot
  that never scores produces no better data than the expert gave it.
* **bonk.io is a game about other people.** The bot plays in rooms it creates
  (hidden) or rooms you point it at. Keep it out of public matchmaking
  unless you are comfortable with that — see *Etiquette* below.

---

## Etiquette

* This bot is for **private rooms, practice and self-play**.
* bonk.io's terms of service, and the rules of the rooms you join, apply to
  you. Automating a game to gain an advantage in public matches is not
  something this project supports.
* Do not use it to harass other players, and do not use other people's
  gameplay data.

---

## Provenance

This repository is an **independent, clean-room implementation**. It was
written from scratch against the observable behaviour of the game and the
public protocol; no third-party bot source was copied. The map in `maps/` is
bonk.io community content (map id 80622, "WeiRd DeAth BalL", by jin0412) and
is included so the bot can open a WDB room by itself — see `maps/README.md`.

The following projects were used as *reference material* for understanding the
game, its protocol and the physics:

* [GreasyFork "WDB Bot (practice)"](https://greasyfork.org/en/scripts/598200-wdb-bot-practice) by Bobby Xq
* [GreasyFork "WDB Bot (practice) - Improved"](https://greasyfork.org/en/scripts/603320-wdb-bot-practice-improved/code)
* [Aethy-Niedlich/wdb-bot](https://github.com/Aethy-Niedlich/wdb-bot), [wdb-bot-phd](https://github.com/Aethy-Niedlich/wdb-bot-phd), [wdb-bonk-bot](https://github.com/Aethy-Niedlich/wdb-bonk-bot), [Claude-WDB-Bot](https://github.com/Aethy-Niedlich/Claude-WDB-Bot)

Their authors are the reason the mechanics of this mode are documented at all.

## Licence

MIT for the code in this repository. bonk.io, its game code and its maps
remain the property of their respective owners and are **not** redistributed
here.
