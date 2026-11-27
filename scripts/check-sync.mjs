#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildAll, getSyncedVersion } from './build-ui.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

export const RUNTIME_ENTRIES = [
  'plugin.json',
  'mcp_config.json',
  'README.md',
  'LICENSE',
  'assets',
  'dist',
  'rules',
  'server',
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

  for (const rel of entries) {
    const abs = path.join(rootDir, rel);
    if (fs.lstatSync(abs, { throwIfNoEntry: false })) {
      walk(abs, rel);
    }
  }
  return map;
}

export function diffRuntimeSync(sourceRoot = ROOT, destDir = null) {
  const pluginMeta = JSON.parse(fs.readFileSync(path.join(sourceRoot, 'plugin.json'), 'utf8'));
  const pluginName = pluginMeta.name || 'win-explorer';
  const targetDir = destDir || path.join(os.homedir(), '.gemini', 'config', 'plugins', pluginName);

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
  const missing = [];
  const modified = [];
  const extra = fs.readdirSync(targetDir).filter((name) => !RUNTIME_ENTRIES.includes(name));

  for (const [rel, srcHash] of srcFiles.entries()) {
    if (!dstFiles.has(rel)) missing.push(rel);
    else if (dstFiles.get(rel) !== srcHash) modified.push(rel);
  }
  for (const rel of dstFiles.keys()) {
    if (!srcFiles.has(rel)) extra.push(rel);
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

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const strict = process.argv.includes('--strict');
  const version = getSyncedVersion();
  buildAll({ checkOnly: true });
  const report = diffRuntimeSync(ROOT);

  process.stdout.write(`[OK] Version synced (v${version}) and dist/ matches ui/\n`);
  if (!report.installed) {
    process.stdout.write(`[WARN] Plugin not installed at ${report.targetDir}\n`);
    if (strict) process.exit(1);
  } else if (report.isSymlink) {
    process.stdout.write(`[DRIFT] Installed plugin path is a symlink/junction (expected real directory): ${report.targetDir}\n`);
    if (strict) process.exit(1);
  } else if (report.inSync) {
    process.stdout.write(`[OK] Installed plugin matches workspace (${report.targetDir})\n`);
  } else {
    process.stdout.write(`[DRIFT] Installed plugin differs from workspace (${report.targetDir}):\n`);
    for (const f of report.modified) process.stdout.write(`  M ${f}\n`);
    for (const f of report.missing) process.stdout.write(`  + ${f} (missing in installed)\n`);
    for (const f of report.extra) process.stdout.write(`  - ${f} (extra in installed)\n`);
    if (strict) process.exit(1);
  }
}
