#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildAll } from './build-ui.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
const fast = args.includes('--fast');
const filters = args.filter((arg) => arg !== '--fast');
const files = fs.readdirSync(path.join(root, 'tests')).sort()
  .filter((file) => file.endsWith('.test.mjs') && (!filters.length || filters.some((part) => file.includes(part))))
  .map((file) => path.join('tests', file));

if (!files.length) {
  process.stderr.write('No test files matched ' + filters.join(', ') + '\n');
  process.exitCode = 1;
} else {
  // dist/ is untracked, so tests always run against a fresh build of ui/.
  buildAll();
  const res = spawnSync(process.execPath, ['--test', ...files], {
    cwd: root, stdio: 'inherit',
    env: fast ? { ...process.env, WIN_EXPLORER_FAST: '1' } : process.env,
  });
  if (res.error) throw res.error;
  process.exitCode = res.status ?? 1;
}
