# The simulator — a headless "WeiRd DeAth BalL" arena

This directory runs bonk.io's **own physics** in a plain Node process, so a
policy can be played against opponents thousands of times in seconds instead
of waiting for live rooms. It is the DAgger testbed: the place where a
policy is tried out before it is let near a real game.

## Why a simulator at all

A live room is a bad place to learn:

* one round is tens of seconds, and rooms are flaky (bonk.io sometimes never
  hands out the share link);
* the game sometimes stalls mid-session;
* the only feedback is a win or a loss, which is far too coarse to tell
  "the bot walked into the ball" apart from "the bot never reached the goal".

The simulator removes all three problems. It is deterministic, it runs as
fast as the CPU allows, and it exposes every body in the world — so the
counters in `evaluate.mjs` can say *what happened*, not just *who won*.

## Setting it up

bonk.io's client is proprietary and is **not** redistributed with this
repository. Fetch it once:

```bash
node sim/fetch_engine.mjs            # downloads into sim/vendor/ (git-ignored)
node sim/measure.mjs                 # measures the physics -> measured-physics.json
node sim/evaluate.mjs --opponent expert --matches 10
```

If you have your own copies of the client files, use
`node sim/fetch_engine.mjs --from <dir>` instead.

## What is in here

| file | what it does |
|---|---|
| `fetch_engine.mjs` | puts the client files in `sim/vendor/` |
| `bonk_init.mjs` | loads the client in Node (stubs the browser globals it touches) |
| `engine.mjs` | the arena: `reset()`, `step()`, and a live-format snapshot |
| `bot-bridge.mjs` | loads the bot's own perception, expert and policy into Node |
| `opponents.mjs` | the opponents: `idle`, `chaser`, `defender`, `expert` |
| `evaluate.mjs` | plays matches and counts what happened |
| `measure.mjs` | measures the physics and writes `measured-physics.json` |
| `measured-physics.json` | the numbers the bot is built on |

## The important property: one perception, two worlds

`engine.mjs` builds a simulation frame into *exactly* the state object that
`bot/src/20-perception.js` builds from the live physics hook. The simulator
does not have its own observation format and there is no translation layer,
so the policy that is evaluated in the simulator is the policy that runs in
the browser. If the two ever disagreed, the simulator would be measuring a
different game from the one the bot plays.

`bot-bridge.mjs` loads the browser modules by importing them; they attach
themselves to a global `WDB` object in Node exactly as they do in the page.

## Counting mechanics, not wins

`evaluate.mjs` prints the win rate *next to* the counters that explain it:

```
result
  matches won / lost / drawn     3 / 0 / 0
  win rate                       100.0%

mechanic counters (the evidence behind the rate)
  goals for / against            24 / 0
  matches that timed out         0
  frames holding the ball        0
  frames our disc was dead       1848
  frames doing nothing at all    24
  closest the ball got (m short) 44.3
```

A win rate on its own has lied repeatedly in this project. A bot that never
moves wins every round that times out, and a bot that scores one goal in
three hundred frames looks exactly like a bot that never scores once the
sample is small. The counters are the evidence; the rate is the summary.

The two traps the counters exist to catch:

* **Timeouts count as wins.** Standing still is therefore optimal, and the
  win rate cannot tell that apart from playing well. Hence the "frames
  doing nothing at all" counter.
* **A goal is not a ball position.** In this game a point is scored when one
  team is wiped out — either because the ball touched their disc or because
  the ball reached the goal pocket and the cap zone wiped them out. So the
  round tracker watches the *opponent's disc* disappear, not the ball's
  position alone.

## What the simulator is not

It is not the live game. It uses the same physics, but it has no network, no
renderer and no other humans. A policy that wins here still has to be
checked in a real practice room; the simulator only tells you which policies
are worth that trouble.
