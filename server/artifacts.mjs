import fs from 'node:fs';
import { win32 as path } from 'node:path';
import {
  getBrainDir,
  isDirectoryPath,
  isHiddenName,
  isInternalArtifactFile,
  normalizePathValue,
  toSafeFileUri,
} from './paths.mjs';

const ignoredDirectories = new Set(['node_modules', '__pycache__', '.git', '.system_generated']);
let conversationCache = null;

function latestTopLevelChange(dir) {
  let latest = 0;
  try {
    latest = fs.statSync(dir).mtimeMs;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      try {
        latest = Math.max(latest, fs.statSync(path.join(dir, entry.name)).mtimeMs);
      } catch {
        // A file may have disappeared during the scan.
      }
    }
  } catch {
    // An optional scratch directory can be absent or unreadable.
  }
  return latest;
}

function listConversations(brainDir, forceRefresh) {
  const now = Date.now();
  const rootMtime = fs.statSync(brainDir).mtimeMs;
  if (!forceRefresh && conversationCache?.brainDir === brainDir &&
      conversationCache.rootMtime === rootMtime && now - conversationCache.at < 5000) {
    return conversationCache.dirs;
  }
  const dirs = fs.readdirSync(brainDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !isHiddenName(d.name) && !ignoredDirectories.has(d.name.toLowerCase()))
    .map((d) => {
      const full = normalizePathValue(path.join(brainDir, d.name));
      const mtimeMs = Math.max(latestTopLevelChange(full), latestTopLevelChange(path.join(full, 'scratch')));
      return { id: d.name, full, mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  conversationCache = { brainDir, rootMtime, at: now, dirs };
  return dirs;
}

export function collectRecentArtifacts({
  brainDirOverride = null,
  forceRefresh = false,
  includeInternal = false,
  query = '',
  limit = 150,
  maxConversations = null,
  maxEntriesVisited = null,
} = {}) {
  const brainDir = normalizePathValue(brainDirOverride || getBrainDir());
  if (!isDirectoryPath(brainDir)) {
    return { brainDir, items: [], totalConversations: 0 };
  }

  const normalizedQuery = query.trim().toLowerCase();
  const convCap =
    Number.isInteger(maxConversations) && maxConversations > 0
      ? maxConversations
      : normalizedQuery
        ? 80
        : 20;
  const entryCap =
    Number.isInteger(maxEntriesVisited) && maxEntriesVisited > 0
      ? maxEntriesVisited
      : normalizedQuery
        ? 6000
        : 3000;

  let allConvDirs = [];
  try {
    allConvDirs = listConversations(brainDir, forceRefresh);
  } catch {
    return { brainDir, items: [], totalConversations: 0 };
  }

  const totalConversations = allConvDirs.length;
  const convDirs = allConvDirs.slice(0, convCap);
  const items = [];
  let visited = 0;

  const walk = (dir, convId, convRoot, depth) => {
    if (depth > 3 || visited >= entryCap) return;
    let children;
    try {
      children = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of children) {
      if (entry.isDirectory() && ignoredDirectories.has(entry.name.toLowerCase())) continue;
      if (visited >= entryCap) return;
      visited += 1;

      if (!includeInternal && isInternalArtifactFile(entry.name)) {
        continue;
      }

      const fullPath = normalizePathValue(path.join(dir, entry.name));
      if (entry.isDirectory()) {
        walk(fullPath, convId, convRoot, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;

      const rel = path.relative(convRoot, fullPath);
      if (normalizedQuery) {
        const hay = `${entry.name} ${rel} ${convId}`.toLowerCase();
        if (!hay.includes(normalizedQuery)) continue;
      }

      try {
        const stat = fs.statSync(fullPath);
        items.push({
          name: entry.name,
          path: fullPath,
          fileUri: toSafeFileUri(fullPath),
          relativePath: rel,
          conversationId: convId,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          ext: path.extname(entry.name).toLowerCase(),
        });
      } catch {
        // Ignore unreadable file.
      }
    }
  };

  for (const conv of convDirs) {
    if (visited >= entryCap) break;
    walk(conv.full, conv.id, conv.full, 0);
  }

  items.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return {
    brainDir,
    totalConversations,
    items: items.slice(0, limit),
  };
}
