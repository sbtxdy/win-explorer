#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLUGIN_ROOT } from '../server/paths.mjs';
import { buildAll, getSyncedVersion, syncDistToInstalledPlugin } from './build-ui.mjs';
import { RUNTIME_ENTRIES, diffRuntimeSync, getDefaultPluginDir, readPluginMeta } from './check-sync.mjs';
import { runDoctor } from './doctor.mjs';

const __filename = fileURLToPath(import.meta.url);

function parseCliArgs(argv) {
  let skipBuild = false;
  let runTests = false;
  let uiOnly = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--skip-build') skipBuild = true;
    else if (arg === '--test') runTests = true;
    else if (arg === '--ui-only') uiOnly = true;
  }
  return { skipBuild, runTests, uiOnly };
}

const sharingErrors = new Set(['EPERM', 'EACCES', 'EBUSY']);
const removeRetryErrors = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY']);
const RETRY_DELAYS_MS = [20, 40, 80, 160, 320, 480, 640, 800]; // 8 retries (~2.54s total)

function sleepSync(ms) {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(wait, 0, 0, ms);
}

function renameWithRetry(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      if (attempt >= RETRY_DELAYS_MS.length || !sharingErrors.has(err.code)) throw err;
      sleepSync(RETRY_DELAYS_MS[attempt]);
    }
  }
}

function removeWithRetry(targetPath) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.rmSync(targetPath, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt >= RETRY_DELAYS_MS.length || !removeRetryErrors.has(err.code)) throw err;
      sleepSync(RETRY_DELAYS_MS[attempt]);
    }
  }
}

function writeDeployLock(lockFile, phase, startedAt) {
  fs.writeFileSync(
    lockFile,
    JSON.stringify({ pid: process.pid, startedAt, phase }),
    'utf8'
  );
}

function tryReadDeployLock(lockFile) {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function isProcessDead(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return Boolean(err && err.code === 'ESRCH');
  }
}

function acquireTransactionDir(transaction, lockFile) {
  try {
    fs.mkdirSync(transaction);
    return;
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    const lock = tryReadDeployLock(lockFile);
    const canAutoClean =
      lock?.phase === 'committed' ||
      (lock?.phase === 'staging' && isProcessDead(lock.pid));
    if (!canAutoClean) {
      throw new Error(`Deployment in progress or interrupted; inspect ${transaction} before retrying`);
    }
    process.stdout.write(`[INFO] Cleaning stale deployment transaction (${lock.phase}) at ${transaction}\n`);
    removeWithRetry(transaction);
    try {
      fs.mkdirSync(transaction);
    } catch (retryErr) {
      if (retryErr.code === 'EEXIST') {
        throw new Error(`Deployment in progress or interrupted; inspect ${transaction} before retrying`);
      }
      throw retryErr;
    }
  }
}

export function smokeTestStagedServer(stageDir, { timeoutMs = 3000, dataDir = null } = {}) {
  const entryPath = path.join(stageDir, 'server', 'index.mjs');
  const ownedDataDir = dataDir ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'win-explorer-smoke-'));
  const resolvedDataDir = dataDir || ownedDataDir;
  const input =
    [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'resources/list', params: {} }),
    ].join('\n') + '\n';

  try {
    const res = spawnSync(process.execPath, [entryPath, `--data_dir=${resolvedDataDir}`], {
      cwd: stageDir,
      input,
      encoding: 'utf8',
      timeout: timeoutMs,
    });
    if (res.error) {
      if (res.error.code === 'ETIMEDOUT') {
        throw new Error(`Staged server smoke test timed out after ${timeoutMs}ms`);
      }
      throw new Error(`Staged server smoke test failed to spawn: ${res.error.message}`);
    }
    if (res.status !== 0) {
      const detail = String(res.stderr || res.stdout || '').trim();
      throw new Error(`Staged server smoke test exited with code ${res.status}${detail ? `: ${detail}` : ''}`);
    }
    const responses = new Map();
    for (const rawLine of String(res.stdout || '').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        throw new Error(`Staged server smoke test emitted invalid JSON-RPC output: ${err.message}`);
      }
      if (parsed && parsed.id !== undefined) {
        responses.set(parsed.id, parsed);
      }
    }
    const initRes = responses.get(1);
    const toolsRes = responses.get(2);
    const resourcesRes = responses.get(3);
    if (!initRes || initRes.error || !initRes.result?.serverInfo?.name) {
      throw new Error('Staged server smoke test failed initialize handshake');
    }
    if (!toolsRes || toolsRes.error || !Array.isArray(toolsRes.result?.tools) || toolsRes.result.tools.length === 0) {
      throw new Error('Staged server smoke test returned invalid tools/list response');
    }
    if (!resourcesRes || resourcesRes.error || !Array.isArray(resourcesRes.result?.resources) || resourcesRes.result.resources.length === 0) {
      throw new Error('Staged server smoke test returned invalid resources/list response');
    }
    return {
      serverInfo: initRes.result.serverInfo,
      toolCount: toolsRes.result.tools.length,
      resourceCount: resourcesRes.result.resources.length,
    };
  } finally {
    if (ownedDataDir) {
      try {
        fs.rmSync(ownedDataDir, { recursive: true, force: true });
      } catch {
        // Ignore temp cleanup failure.
      }
    }
  }
}

export function activateStage(target, stage, previous, old, move) {
  if (old) {
    try {
      move(target, previous);
    } catch (err) {
      if (!sharingErrors.has(err.code) || !old.isDirectory() || old.isSymbolicLink() ||
          !stage || !fs.lstatSync(stage).isDirectory()) throw err;
      // A running host can pin both the plugin and server directories as working directories.
      fs.mkdirSync(previous);
      const installedByLower = new Map(fs.readdirSync(target).map((name) => [name.toLowerCase(), name]));
      const stagedByLower = new Map(fs.readdirSync(stage).map((name) => [name.toLowerCase(), name]));
      const lowerKeys = new Set([...stagedByLower.keys(), ...installedByLower.keys()]);
      if (lowerKeys.delete('plugin.json')) lowerKeys.add('plugin.json');
      for (const lower of lowerKeys) {
        const oldName = installedByLower.get(lower) || null;
        const newName = stagedByLower.get(lower) || null;
        if (oldName && newName && oldName !== newName) {
          // Case-only rename on NTFS: move old casing out to previous first, then move new casing in.
          const oldPath = path.join(target, oldName);
          const newPath = path.join(target, newName);
          const origStat = fs.lstatSync(oldPath);
          activateStage(oldPath, null, path.join(previous, oldName), origStat, move);
          activateStage(newPath, path.join(stage, newName), path.join(previous, newName), null, move);
        } else {
          const name = newName || oldName;
          const dest = path.join(target, name);
          const replacement = newName ? path.join(stage, newName) : null;
          const original = oldName ? fs.lstatSync(dest) : null;
          activateStage(dest, replacement, path.join(previous, name), original, move);
        }
      }
      process.stdout.write(`[OK] Updated entries in locked directory ${target}\n`);
      return;
    }
  }
  if (stage) move(stage, target);
}

function installRuntime(destDir, pluginName, skipPs, skipBuildCheck = false, { skipSmoke = false, move: customMove = null } = {}) {
  const parent = path.dirname(destDir);
  fs.mkdirSync(parent, { recursive: true });
  const target = path.join(fs.realpathSync(parent), path.basename(destDir));
  const source = fs.realpathSync(PLUGIN_ROOT);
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
  const lockFile = path.join(transaction, '.lock.json');
  const startedAt = new Date().toISOString();
  acquireTransactionDir(transaction, lockFile);
  const stage = path.join(transaction, 'new');
  const previous = path.join(transaction, 'previous');
  const moves = [];
  const renameEntry = typeof customMove === 'function' ? customMove : renameWithRetry;
  function move(from, to) {
    renameEntry(from, to);
    moves.push({ from, to });
  }
  let keepBackup = false;
  try {
    writeDeployLock(lockFile, 'staging', startedAt);
    fs.mkdirSync(stage);
    for (const rel of RUNTIME_ENTRIES) {
      fs.cpSync(path.join(PLUGIN_ROOT, rel), path.join(stage, rel), { recursive: true });
    }
    fs.accessSync(path.join(stage, 'server', 'index.mjs'));
    const report = runDoctor({ strict: true, skipPs, skipBuildCheck, destDirOverride: stage });
    if (!report.ok) throw new Error(`Staged plugin verification failed: ${report.errors.join('; ')}`);
    if (!skipSmoke) {
      smokeTestStagedServer(stage, { dataDir: path.join(transaction, 'smoke-data') });
    }

    writeDeployLock(lockFile, 'activating', startedAt);
    activateStage(target, stage, previous, old, move);
    if (!diffRuntimeSync(PLUGIN_ROOT, target).inSync) throw new Error('Installed plugin failed hash verification');
    writeDeployLock(lockFile, 'committed', startedAt);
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
        removeWithRetry(transaction);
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
        signal: AbortSignal.timeout(3000),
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
  skipBuild = false,
  runTests = false,
  uiOnly = false,
  skipPs = null,
  skipSmoke = false,
  destDirOverride = null,
  move = null,
} = {}) {
  const pluginMeta = readPluginMeta();
  const resolvedName = pluginMeta.name || 'win-explorer';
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
      cwd: PLUGIN_ROOT,
      stdio: 'inherit',
    });
    if (res.status !== 0) {
      throw new Error(`Test suite failed with exit code ${res.status}`);
    }
  }

  if (/[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(resolvedName)) {
    throw new Error('Invalid plugin directory name');
  }
  const destDir = path.resolve(destDirOverride || getDefaultPluginDir(resolvedName));

  if (uiOnly) {
    const { files } = syncDistToInstalledPlugin({ rootDir: PLUGIN_ROOT, destDirOverride: destDir });
    process.stdout.write(`[OK] Fast-synced ${files.length} UI artifact(s) for ${resolvedName} v${version} to ${destDir}\n`);
    if (!destDirOverride) {
      await refreshAntigravityMcp(resolvedName);
    }
    return { pluginName: resolvedName, version, destDir, uiOnly: true, files };
  }

  const shouldSkipSmoke = Boolean(skipSmoke || typeof move === 'function');
  installRuntime(
    destDir,
    pluginMeta.name,
    typeof skipPs === 'boolean' ? skipPs : runTests,
    !skipBuild || runTests,
    { skipSmoke: shouldSkipSmoke, move }
  );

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
