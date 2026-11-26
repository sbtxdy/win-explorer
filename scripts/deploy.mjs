#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildAll, getSyncedVersion } from './build-ui.mjs';
import { RUNTIME_ENTRIES, diffRuntimeSync } from './check-sync.mjs';
import { runDoctor } from './doctor.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function parseCliArgs(argv) {
  let pluginName = '';
  let skipBuild = false;
  let runTests = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--skip-build') skipBuild = true;
    else if (arg === '--test') runTests = true;
    else if (arg.startsWith('--plugin-name=')) pluginName = arg.slice('--plugin-name='.length).trim();
    else if (arg === '--plugin-name' && argv[i + 1]) {
      pluginName = argv[i + 1].trim();
      i += 1;
    }
  }
  return { pluginName, skipBuild, runTests };
}

const sharingErrors = new Set(['EPERM', 'EACCES', 'EBUSY']);

function renameWithRetry(from, to) {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      if (attempt >= 4 || !sharingErrors.has(err.code)) throw err;
      Atomics.wait(wait, 0, 0, 40 * (attempt + 1));
    }
  }
}

function activateStage(target, stage, previous, old, move) {
  if (old) {
    try {
      move(target, previous);
    } catch (err) {
      if (!sharingErrors.has(err.code) || !old.isDirectory() || old.isSymbolicLink() ||
          !stage || !fs.lstatSync(stage).isDirectory()) throw err;
      // A running host can pin both the plugin and server directories as working directories.
      fs.mkdirSync(previous);
      const installed = new Set(fs.readdirSync(target));
      const staged = new Set(fs.readdirSync(stage));
      const entries = new Set([...staged, ...installed]);
      if (entries.delete('plugin.json')) entries.add('plugin.json');
      for (const name of entries) {
        const dest = path.join(target, name);
        const replacement = staged.has(name) ? path.join(stage, name) : null;
        const original = installed.has(name) ? fs.lstatSync(dest) : null;
        activateStage(dest, replacement, path.join(previous, name), original, move);
      }
      process.stdout.write(`[OK] Updated entries in locked directory ${target}\n`);
      return;
    }
  }
  if (stage) move(stage, target);
}

function installRuntime(destDir, pluginName, skipPs) {
  const parent = path.dirname(destDir);
  fs.mkdirSync(parent, { recursive: true });
  const target = path.join(fs.realpathSync(parent), path.basename(destDir));
  const source = fs.realpathSync(ROOT);
  const within = (base, item) => {
    const rel = path.relative(base, item);
    return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
  };
  if (target === path.parse(target).root || within(target, source) || within(source, target)) {
    throw new Error(`Unsafe installation destination: ${target}`);
  }

  const old = fs.lstatSync(target, { throwIfNoEntry: false });
  if (old && !old.isSymbolicLink() && fs.readdirSync(target).length) {
    const manifest = path.join(target, 'plugin.json');
    if (!fs.existsSync(manifest) || JSON.parse(fs.readFileSync(manifest, 'utf8')).name !== pluginName) {
      throw new Error(`Existing directory does not contain the ${pluginName} plugin: ${target}`);
    }
  }

  // One transaction per destination. Keep the original reachable if rollback itself fails.
  const transaction = path.join(path.dirname(target), '.' + path.basename(target) + '.deploy');
  try {
    fs.mkdirSync(transaction);
  } catch (err) {
    if (err.code === 'EEXIST') throw new Error(`Deployment in progress or interrupted; inspect ${transaction} before retrying`);
    throw err;
  }
  const stage = path.join(transaction, 'new');
  const previous = path.join(transaction, 'previous');
  const moves = [];
  function move(from, to) {
    renameWithRetry(from, to);
    moves.push({ from, to });
  }
  let keepBackup = false;
  try {
    fs.mkdirSync(stage);
    for (const rel of RUNTIME_ENTRIES) {
      fs.cpSync(path.join(ROOT, rel), path.join(stage, rel), { recursive: true });
    }
    fs.accessSync(path.join(stage, 'server', 'index.mjs'));
    const report = runDoctor({ strict: true, skipPs, destDirOverride: stage });
    if (!report.ok) throw new Error(`Staged plugin verification failed: ${report.errors.join('; ')}`);

    activateStage(target, stage, previous, old, move);
    if (!diffRuntimeSync(ROOT, target).inSync) throw new Error('Installed plugin failed hash verification');
  } catch (err) {
    const restoreErrors = [];
    for (const { from, to } of moves.reverse()) {
      try {
        if (fs.lstatSync(from, { throwIfNoEntry: false })) throw new Error('destination occupied');
        renameWithRetry(to, from);
      } catch (restoreError) {
        restoreErrors.push(`${to} -> ${from}: ${restoreError.message}`);
      }
    }
    if (restoreErrors.length) {
      keepBackup = true;
      throw new Error(`Installation failed: ${err.message}. Recovery files kept at ${transaction}: ${restoreErrors.join('; ')}`);
    }
    throw err;
  } finally {
    if (!keepBackup) {
      try {
        fs.rmSync(transaction, { recursive: true, force: true, maxRetries: 3 });
      } catch (err) {
        process.stderr.write(`[WARN] Deployment cleanup pending at ${transaction}: ${err.message}\n`);
      }
    }
  }
}

async function refreshAntigravityMcp(pluginName) {
  const token = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!token) {
    process.stdout.write(
      `[INFO] ANTIGRAVITY_CSRF_TOKEN not set (external shell). Reload ${pluginName}_explorer in Antigravity MCP settings if needed.\n`
    );
    return;
  }
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS || 'localhost:5387';
  try {
    const res = await fetch(
      `http://${addr}/exa.language_server_pb.LanguageServerService/RefreshMcpServers`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-codeium-csrf-token': token,
        },
        body: JSON.stringify({ serverName: `${pluginName}_explorer` }),
      }
    );
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    process.stdout.write(`[OK] Requested Antigravity MCP refresh for ${pluginName}_explorer\n`);
  } catch (err) {
    process.stdout.write(`[INFO] Skipped live MCP refresh: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}

export async function deployPlugin({
  pluginName = '',
  skipBuild = false,
  runTests = false,
  skipPs = null,
  destDirOverride = null,
} = {}) {
  const pluginMeta = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8'));
  const resolvedName = pluginName || pluginMeta.name || 'win-explorer';
  const version = getSyncedVersion();

  if (!skipBuild) {
    process.stdout.write('[BUILD] Building UI artifacts from ui/ ...\n');
    const built = buildAll({ checkOnly: false });
    for (const r of built) {
      process.stdout.write(`[OK] Built ${r.outPath} (${r.bytes} bytes, v${r.version})\n`);
    }
  }

  if (runTests) {
    process.stdout.write('[TEST] Running automated test suite ...\n');
    const res = spawnSync(process.execPath, ['scripts/run-tests.mjs'], {
      cwd: ROOT,
      stdio: 'inherit',
    });
    if (res.status !== 0) {
      throw new Error(`Test suite failed with exit code ${res.status}`);
    }
  }

  const pluginsDir = path.join(os.homedir(), '.gemini', 'config', 'plugins');
  if (/[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(resolvedName)) {
    throw new Error('Invalid plugin directory name');
  }
  const destDir = path.resolve(destDirOverride || path.join(pluginsDir, resolvedName));
  installRuntime(destDir, pluginMeta.name, typeof skipPs === 'boolean' ? skipPs : runTests);

  process.stdout.write(`[OK] Installed ${resolvedName} v${version} to ${destDir}\n`);
  if (!destDirOverride) {
    await refreshAntigravityMcp(resolvedName);
  }
  return { pluginName: resolvedName, version, destDir };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const opts = parseCliArgs(process.argv.slice(2));
  deployPlugin(opts).catch((err) => {
    process.stderr.write(`[FAIL] ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
