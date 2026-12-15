#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLUGIN_ROOT } from '../server/paths.mjs';
import { buildAll } from './build-ui.mjs';

const __filename = fileURLToPath(import.meta.url);

export const DEFAULT_TEST_TIMEOUT_MS = 120000;

function parseTimeoutMs(raw) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
    throw new Error(`--timeout must be a positive integer (ms), got: "${raw ?? ''}"`);
  }
  const ms = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(ms) || ms <= 0) {
    throw new Error(`--timeout must be a positive integer (ms), got: "${raw}"`);
  }
  return ms;
}

export function parseTestArgs(argv = []) {
  let fast = false;
  let skipBuild = false;
  let grep = null;
  let timeoutMs = DEFAULT_TEST_TIMEOUT_MS;
  const filters = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      filters.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '--fast') {
      fast = true;
      continue;
    }
    if (arg === '--skip-build') {
      skipBuild = true;
      continue;
    }
    if (arg === '--grep') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('--grep requires a non-empty pattern argument');
      }
      grep = value;
      i += 1;
      continue;
    }
    if (arg.startsWith('--grep=')) {
      const value = arg.slice('--grep='.length);
      if (!value) {
        throw new Error('--grep requires a non-empty pattern argument');
      }
      grep = value;
      continue;
    }
    if (arg === '--timeout') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('--timeout requires a positive integer (ms) argument');
      }
      timeoutMs = parseTimeoutMs(value);
      i += 1;
      continue;
    }
    if (arg.startsWith('--timeout=')) {
      timeoutMs = parseTimeoutMs(arg.slice('--timeout='.length));
      continue;
    }
    if (arg.startsWith('--')) {
      throw new Error(`Unknown option: ${arg}`);
    }
    filters.push(arg);
  }

  return { fast, skipBuild, grep, timeoutMs, filters };
}

function runMain(argv) {
  let parsed;
  try {
    parsed = parseTestArgs(argv);
  } catch (err) {
    process.stderr.write(`[FAIL] ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
    return;
  }

  const { fast, skipBuild, grep, timeoutMs, filters } = parsed;
  const files = fs
    .readdirSync(path.join(PLUGIN_ROOT, 'tests'))
    .sort()
    .filter((file) => file.endsWith('.test.mjs') && (!filters.length || filters.some((part) => file.includes(part))))
    .map((file) => path.join('tests', file));

  if (!files.length) {
    process.stderr.write(`No test files matched ${filters.join(', ')}\n`);
    process.exitCode = 1;
    return;
  }

  // dist/ is untracked, so tests run against a fresh build of ui/ unless --skip-build is set.
  if (!skipBuild) {
    buildAll();
  }

  const nodeArgs = ['--test', `--test-timeout=${timeoutMs}`];
  if (grep) {
    nodeArgs.push(`--test-name-pattern=${grep}`);
  }
  nodeArgs.push(...files);

  const outerTimeoutMs = Math.max(timeoutMs * files.length, timeoutMs) + 5000;
  const res = spawnSync(process.execPath, nodeArgs, {
    cwd: PLUGIN_ROOT,
    stdio: 'inherit',
    timeout: outerTimeoutMs,
    env: fast ? { ...process.env, WIN_EXPLORER_FAST: '1' } : process.env,
  });

  if (res.error) {
    if (res.error.code === 'ETIMEDOUT') {
      process.stderr.write(`[FAIL] Test runner timed out after ${outerTimeoutMs}ms\n`);
      process.exitCode = 1;
      return;
    }
    throw res.error;
  }
  process.exitCode = res.status ?? 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runMain(process.argv.slice(2));
}
