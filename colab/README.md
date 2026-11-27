# Colab notebooks

Two notebooks that let you work with the bot from Google Colab, without
installing anything on your own machine.

| notebook | what it does |
|---|---|
| `install_workflows.ipynb` | copies the three workflow files from `workflows/` into `.github/workflows/` so the bot can run on a schedule |
| `run_bot.ipynb` | installs the dependencies, clones the bot, plays a match, trains a policy from the trace and commits the result back |

## Opening them

1. Go to <https://colab.research.google.com/>
2. **File → Import notebook → GitHub** and enter
   `Aethy-Niedlich/wdb-bot-autonomous/colab/install_workflows.ipynb`
   (or `run_bot.ipynb`).
3. **Runtime → Run all.**

## The token

Both notebooks need a GitHub token in the **Secrets** panel (🔑, left
sidebar → *Add new secret*):

| secret | scope | needed by |
|---|---|---|
| `GITHUB_TOKEN` | `repo` + `workflow` | `install_workflows` (needs `workflow`) |
| `GITHUB_TOKEN` | `repo` | `run_bot` (pushes traces and the policy) |

A classic personal access token is required (the fine-grained ones do not
carry a `workflow` scope):
<https://github.com/settings/tokens/new>

Tick *Notebook access* on the secret so the notebook can read it.

## Why Colab is a second option, not the main one

* Colab sessions are **reset regularly** — they end after ~12 hours and
  after 90 minutes of inactivity, and the next session starts from a clean
  disk. Only what is committed back to GitHub survives.
* There is **no schedule**. You start the run yourself.
* Free Colab runtimes are not guaranteed to keep a headless Chromium
  running for long.

GitHub Actions remains the better home for the scheduled bot — it is free,
persistent and already wired up. Use Colab for the one-off setup (installing
the workflows) and for interactive experiments.
