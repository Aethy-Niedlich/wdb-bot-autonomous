# The GitHub Actions workflows

The three workflow files live here as well as in `.github/workflows/`.

Automated accounts (GitHub Apps, most CI integrations) are not allowed to
write into `.github/workflows/`, so they are staged in this folder and copied
into place by a repository administrator:

```bash
GITHUB_TOKEN=ghp_... GITHUB_REPOSITORY=owner/repo node scripts/install-workflows.mjs
```

or by hand on github.com: **Add file -> Create new file**, type the path
`.github/workflows/play.yml` and paste the contents of `workflows/play.yml`.

| file | what it does |
|---|---|
| `ci.yml` | unit tests on every push |
| `play.yml` | scheduled match: plays, uploads artefacts, commits the trace |
| `train.yml` | retrains `models/policy.json` from the collected traces |
