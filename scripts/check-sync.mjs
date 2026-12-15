#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLUGIN_ROOT } from '../server/paths.mjs';
import { buildAll, getSyncedVersion } from './build-ui.mjs';

const __filename = fileURLToPath(import.meta.url);

export function readPluginMeta(rootDir = PLUGIN_ROOT) {
  return JSON.parse(fs.readFileSync(path.join(rootDir, 'plugin.json'), 'utf8'));
}

export function getDefaultPluginDir(pluginName) {
  return path.join(os.homedir(), '.gemini', 'config', 'plugins', pluginName);
}

export const RUNTIME_ENTRIES = [
  'plugin.json',
  'mcp_config.json',
  'README.md',
  'LICENSE',
  'assets',
  'dist',
  'rules',
  'server',
  'skills',
];

function hashFile(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function collectFiles(rootDir, entries) {
  const map = new Map();
  const walk = (absPath, relPrefix) => {
    const stat = fs.lstatSync(absPath);
    if (stat.isSymbolicLink()) {
      map.set(relPrefix, '__symlink__');
      return;
    }
    if (stat.isDirectory()) {
      for (const dirent of fs.readdirSync(absPath, { withFileTypes: true })) {
        const childRel = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
        walk(path.join(absPath, dirent.name), childRel);
      }
      return;
    }
    if (stat.isFile()) {
      map.set(relPrefix, hashFile(absPath));
    }
  };

  const topEntriesByLower = new Map(
    fs.readdirSync(rootDir).map((name) => [name.toLowerCase(), name])
  );
  for (const rel of entries) {
    if (!rel.includes('/') && !rel.includes('\\')) {
      const actualName = topEntriesByLower.get(rel.toLowerCase());
      if (actualName) {
        walk(path.join(rootDir, actualName), actualName);
      }
      continue;
    }
    const abs = path.join(rootDir, rel);
    if (fs.lstatSync(abs, { throwIfNoEntry: false })) {
      walk(abs, rel);
    }
  }
  return map;
}

export function diffRuntimeSync(sourceRoot = PLUGIN_ROOT, destDir = null) {
  const pluginMeta = readPluginMeta(sourceRoot);
  const pluginName = pluginMeta.name || 'win-explorer';
  const targetDir = destDir || getDefaultPluginDir(pluginName);

  const srcFiles = collectFiles(sourceRoot, RUNTIME_ENTRIES);
  const targetStat = fs.lstatSync(targetDir, { throwIfNoEntry: false });
  if (!targetStat) {
    return {
      installed: false,
      isSymlink: false,
      targetDir,
      missing: [...srcFiles.keys()],
      modified: [],
      extra: [],
      inSync: false,
    };
  }
  if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
    return {
      installed: true,
      isSymlink: targetStat.isSymbolicLink(),
      targetDir,
      missing: [],
      modified: [],
      extra: [],
      inSync: false,
    };
  }

  const dstFiles = collectFiles(targetDir, RUNTIME_ENTRIES);
  const runtimeEntriesLower = new Set(RUNTIME_ENTRIES.map((entry) => entry.toLowerCase()));
  const dstByLower = new Map();
  for (const [rel, hash] of dstFiles.entries()) {
    dstByLower.set(rel.toLowerCase(), { rel, hash });
  }
  const srcByLower = new Map();
  for (const [rel, hash] of srcFiles.entries()) {
    srcByLower.set(rel.toLowerCase(), { rel, hash });
  }
  const missing = [];
  const modified = [];
  const extra = fs.readdirSync(targetDir).filter((name) => !runtimeEntriesLower.has(name.toLowerCase()));

  for (const [rel, srcHash] of srcFiles.entries()) {
    const dstEntry = dstByLower.get(rel.toLowerCase());
    if (!dstEntry) missing.push(rel);
    else if (dstEntry.hash !== srcHash || dstEntry.rel !== rel) modified.push(rel);
  }
  for (const rel of dstFiles.keys()) {
    if (!srcByLower.has(rel.toLowerCase())) extra.push(rel);
  }

  return {
    installed: true,
    isSymlink: false,
    targetDir,
    missing,
    modified,
    extra,
    inSync: missing.length === 0 && modified.length === 0 && extra.length === 0,
  };
}

// Prints the sync status and returns a problem description, or null when in sync.
export function reportRuntimeSync(report, { listFiles = false } = {}) {
  const write = (line) => process.stdout.write(`${line}\n`);
  if (!report.installed) {
    write(`[WARN] Plugin not installed at ${report.targetDir}`);
    return `Plugin not installed at ${report.targetDir}`;
  }
  if (report.isSymlink) {
    write(`[DRIFT] Installed plugin path is a symlink/junction (expected real directory): ${report.targetDir}`);
    return `Installed plugin path is a symlink/junction: ${report.targetDir}`;
  }
  if (report.inSync) {
    write(`[OK] Installed plugin in sync (${report.targetDir})`);
    return null;
  }
  write(
    `[DRIFT] Installed plugin differs (${report.targetDir}): M=${report.modified.length}, +=${report.missing.length}, -=${report.extra.length}`
  );
  if (listFiles) {
    for (const f of report.modified) write(`  M ${f}`);
    for (const f of report.missing) write(`  + ${f} (missing in installed)`);
    for (const f of report.extra) write(`  - ${f} (extra in installed)`);
  }
  return 'Installed plugin is out of sync with workspace';
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const strict = process.argv.includes('--strict');
  const version = getSyncedVersion();
  buildAll({ checkOnly: true });
  process.stdout.write(`[OK] Version synced (v${version}) and dist/ matches ui/\n`);
  const problem = reportRuntimeSync(diffRuntimeSync(PLUGIN_ROOT), { listFiles: true });
  if (problem && strict) process.exit(1);
}
