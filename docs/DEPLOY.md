# Where to run the bot

The bot needs one thing: a machine that stays online and can run a headless
Chromium. Everything below runs **without installing anything on your
laptop**.

## 1. GitHub Actions (recommended, free)

This is what the repository is set up for.

* `.github/workflows/play.yml` — scheduled match. It creates a room, plays for
  ten minutes, uploads the trace and the report as artefacts and commits the
  trace into `data/traces/`.
* `.github/workflows/train.yml` — retrains `models/policy.json` from
  `data/traces/` and commits it.
* `.github/workflows/ci.yml` — unit tests on every push.

Public repositories get unlimited free Actions minutes; private ones get
2,000 minutes a month on the free plan, which is still plenty (a ten minute
match every two hours uses about 60 minutes a month).

Settings worth changing:

* **Schedule**: edit the `cron` in `play.yml`. GitHub's scheduler has a delay
  of a few minutes and can be busy — that is normal.
* **Duration**: edit `WDB_MINUTES` in the workflow.
* **Account**: add `BONK_USER` and `BONK_PASS` as repository secrets to give
  the bot a stable identity instead of a guest name.

## 2. GitHub Codespaces (interactive)

The **Codespaces** button in the repository opens a full development
environment in the cloud. Run the bot there with a headful browser and watch
it play:

```bash
npm install
npx playwright install chromium
node bot/build.mjs
node runner/play.mjs --minutes 10 --out runs/local --headful
```

Free accounts get 60 core hours a month, which is plenty for experiments.

## 3. Any Linux box (Oracle Cloud Always Free, a VPS, a NAS)

```bash
git clone <your fork> && cd wdb-bot
npm install && npx playwright install --with-deps chromium
node bot/build.mjs
while true; do node runner/play.mjs --minutes 15 --out "runs/$(date +%s)"; done
```

Add that as a systemd unit or a cron job and the bot plays around the clock.
Oracle's Always Free tier is the cheapest genuinely-always-on option; it
needs a card for the sign-up but does not charge within the free tier.

## 4. Splitting the work

The room control and the browser can live on different machines — the runner
only needs the room link. For two bots that play each other:

```bash
# machine A
node runner/play.mjs --room-url <link> --minutes 60     # joins
# machine B
node runner/play.mjs --minutes 60                       # creates and prints the link
```

The second instance hosts the room and the first one joins it, which gives you
a real opponent instead of an empty arena.

## 5. Cost and etiquette

* Keep the bot in **private or practice rooms**. It is meant for self-play
  and for rooms you own.
* bonk.io's terms of service apply to you; automating public matchmaking to
  gain an advantage is not supported by this project.
* The Actions schedule can be set as high as you like, but a bot that plays
  24/7 in public rooms will be noticed.

## Troubleshooting

| symptom | cause |
|---|---|
| `could not create the room` | bonk.io is busy; the runner already retries three times |
| `no trained policy yet` | `models/policy.json` does not exist yet — the expert plays until the trainer commits one |
| `browser player never joined` | the room link expired or the guest login screen changed; retry |
| the bot does not move | it must be in a running match; check `runs/<x>/report.json` for `physicsTick` |
| `self` stays `null` | the bot could not identify its own disc — it re-tries every round |
