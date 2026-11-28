#!/usr/bin/env node
/**
 * scripts/prune-traces.mjs — keep the trace files at a sane size.
 *
 * Every scheduled match adds a few megabytes of training data. Left alone,
 * the repository grows by tens of megabytes a day, and git keeps every
 * version of every file forever. This keeps the newest N sessions and
 * removes the rest.
 *
 * Usage: node scripts/prune-traces.mjs [--keep 12] [--dir data/traces]
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const args = process.argv.slice(2);
function arg(name, fallback) {
  const index = args.indexOf(`--${name}`);
  return index > -1 && args[index + 1] ? args[index + 1] : fallback;
}

const keep = Number(arg('keep', '12'));
const dir = path.resolve(root, arg('dir', 'data/traces'));

if (!fs.existsSync(dir)) {
  console.log(`nothing to prune (${dir} does not exist)`);
  process.exit(0);
}

const files = fs.readdirSync(dir)
  .filter((f) => f.endsWith('.jsonl'))
  .map((f) => ({ name: f, mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
  .sort((a, b) => b.mtime - a.mtime);

if (files.length <= keep) {
  console.log(`${files.length} trace file(s), nothing to prune (keep=${keep})`);
  process.exit(0);
}

const removed = [];
for (const file of files.slice(keep)) {
  const full = path.join(dir, file.name);
  fs.rmSync(full, { force: true });
  removed.push(file.name);
  try {
    execFileSync('git', ['rm', '--cached', '--ignore-unmatch', path.relative(root, full)],
                 { cwd: root, stdio: 'ignore' });
  } catch (err) {
    // not tracked yet — fine
  }
}

console.log(`pruned ${removed.length} old trace file(s), kept the newest ${keep}`);
for (const name of removed) console.log(`  - ${name}`);
