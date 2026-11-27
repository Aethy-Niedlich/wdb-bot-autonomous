#!/usr/bin/env node
/**
 * scripts/install-workflows.mjs — copy the staged workflows into place.
 *
 * The workflows live in `workflows/` as well as `.github/workflows/` because
 * automated accounts are not allowed to write into `.github/workflows/`
 * directly. Run this once (locally, or from any machine that can push to the
 * repository) to install them:
 *
 *     node scripts/install-workflows.mjs
 *
 * It needs a GitHub token with `workflow` scope in the environment:
 *
 *     GITHUB_TOKEN=ghp_... node scripts/install-workflows.mjs
 *
 * Alternatively open the repository on github.com, choose
 * "Add file -> Create new file", type the path
 * `.github/workflows/play.yml` and paste the contents of `workflows/play.yml`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const source = path.join(root, 'workflows');
const target = path.join(root, '.github', 'workflows');
const token = process.env.GITHUB_TOKEN;

if (!fs.existsSync(source)) {
  console.error('no workflows/ directory');
  process.exit(1);
}
if (!token) {
  console.error('set GITHUB_TOKEN to a token with the "workflow" scope');
  console.error('or copy the files from workflows/ into .github/workflows/ by hand');
  process.exit(1);
}

const { owner, repo } = (() => {
  const remote = process.env.GITHUB_REPOSITORY || '';
  const [o, r] = remote.split('/');
  return { owner: o, repo: r };
})();

if (!owner || !repo) {
  console.error('set GITHUB_REPOSITORY=owner/repo');
  process.exit(1);
}

const files = fs.readdirSync(source).filter((f) => f.endsWith('.yml'));

for (const file of files) {
  const body = fs.readFileSync(path.join(source, file), 'utf8');
  const url = `https://api.github.com/repos/${owner}/${repo}/contents/.github/workflows/${file}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'User-Agent': 'wdb-bot-installer'
  };
  let sha;
  const existing = await fetch(`${url}?ref=main`, { headers });
  if (existing.ok) {
    const info = await existing.json();
    sha = Array.isArray(info) ? info[0].sha : info.sha;
  }
  const response = await fetch(url, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      message: `ci: install the ${file} workflow`,
      content: Buffer.from(body, 'utf8').toString('base64'),
      branch: 'main',
      ...(sha ? { sha } : {})
    })
  });
  const result = await response.json().catch(() => ({}));
  console.log(`${file} -> ${response.ok ? 'installed' : JSON.stringify(result)}`);
}
