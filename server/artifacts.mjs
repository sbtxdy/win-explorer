import fs from 'node:fs';
import { win32 as path } from 'node:path';
import {
  getBrainDir,
  isDirectoryPathAsync,
  isHiddenName,
  isInternalArtifactFile,
  mapWithConcurrency,
  normalizePathValue,
  toSafeFileUri,
} from './paths.mjs';

const ignoredDirectories = new Set(['node_modules', '__pycache__', '.git', '.system_generated']);
let conversationCache = null;

async function latestTopLevelChange(dir) {
  let latest = 0;
  try {
    const dirStat = await fs.promises.stat(dir);
    latest = dirStat.mtimeMs;
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    const filePaths = entries
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(dir, entry.name));
    await mapWithConcurrency(filePaths, 16, async (full) => {
      try {
        const st = await fs.promises.stat(full);
        if (st.mtimeMs > latest) latest = st.mtimeMs;
      } catch {
        // A file may have disappeared during the scan.
      }
    });
  } catch {
    // An optional scratch directory can be absent or unreadable.
  }
  return latest;
}

async function statMtime(target) {
  try {
    return (await fs.promises.stat(target)).mtimeMs;
  } catch {
    return 0;
  }
}

async function refineConversations(entries) {
  await mapWithConcurrency(entries, 8, async (entry) => {
    const [topMtime, scratchMtime] = await Promise.all([
      latestTopLevelChange(entry.full),
      latestTopLevelChange(path.join(entry.full, 'scratch')),
    ]);
    entry.mtimeMs = Math.max(topMtime, scratchMtime);
    entry.refined = true;
  });
}

async function listConversations(brainDir, forceRefresh, refineCap = 40) {
  const now = Date.now();
  const rootMtime = (await fs.promises.stat(brainDir)).mtimeMs;
  if (
    !forceRefresh &&
    conversationCache?.brainDir === brainDir &&
    conversationCache.rootMtime === rootMtime &&
    now - conversationCache.at < 5000
  ) {
    const dirs = conversationCache.dirs;
    const targetRefineCap = Math.min(dirs.length, Math.max(0, refineCap));
    const toRefine = dirs.slice(0, targetRefineCap).filter((entry) => !entry.refined);
    if (toRefine.length === 0) {
      return dirs;
    }
    await refineConversations(toRefine);
    dirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (conversationCache?.dirs === dirs) {
      conversationCache.refinedCount = Math.max(conversationCache.refinedCount, targetRefineCap);
    }
    return dirs;
  }
  const dirents = await fs.promises.readdir(brainDir, { withFileTypes: true });
  const convDirents = dirents.filter(
    (d) => d.isDirectory() && !isHiddenName(d.name) && !ignoredDirectories.has(d.name.toLowerCase())
  );
  const dirs = await mapWithConcurrency(convDirents, 16, async (d) => {
    const full = normalizePathValue(path.join(brainDir, d.name));
    const [dirMtime, scratchMtime] = await Promise.all([
      statMtime(full),
      statMtime(path.join(full, 'scratch')),
    ]);
    return { id: d.name, full, mtimeMs: Math.max(dirMtime, scratchMtime), refined: false };
  });
  dirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const targetRefineCap = Math.min(dirs.length, Math.max(0, refineCap));
  if (targetRefineCap > 0) {
    await refineConversations(dirs.slice(0, targetRefineCap));
    dirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }
  conversationCache = { brainDir, rootMtime, at: Date.now(), dirs, refinedCount: targetRefineCap };
  return dirs;
}

export async function collectRecentArtifacts({
  brainDirOverride = null,
  forceRefresh = false,
  includeInternal = false,
  query = '',
  limit = 150,
  maxConversations = null,
  maxEntriesVisited = null,
} = {}) {
  const brainDir = normalizePathValue(brainDirOverride || getBrainDir());
  if (!(await isDirectoryPathAsync(brainDir))) {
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

  const refineCap = Math.max(convCap * 2, 40);
  let allConvDirs = [];
  try {
    allConvDirs = await listConversations(brainDir, forceRefresh, refineCap);
  } catch {
    return { brainDir, items: [], totalConversations: 0 };
  }

  const totalConversations = allConvDirs.length;
  const convDirs = allConvDirs.slice(0, convCap);
  const candidates = [];
  let visited = 0;

  const walk = async (dir, convId, convRoot, depth) => {
    if (depth > 3 || visited >= entryCap) return;
    let children;
    try {
      children = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const subdirs = [];
    for (const entry of children) {
      if (entry.isDirectory() && ignoredDirectories.has(entry.name.toLowerCase())) continue;
      if (visited >= entryCap) break;
      visited += 1;

      if (!includeInternal && isInternalArtifactFile(entry.name)) {
        continue;
      }

      const fullPath = normalizePathValue(path.join(dir, entry.name));
      if (entry.isDirectory()) {
        subdirs.push(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;

      const rel = path.relative(convRoot, fullPath);
      if (normalizedQuery) {
        const hay = `${entry.name} ${rel} ${convId}`.toLowerCase();
        if (!hay.includes(normalizedQuery)) continue;
      }

      candidates.push({
        name: entry.name,
        path: fullPath,
        relativePath: rel,
        conversationId: convId,
        ext: path.extname(entry.name).toLowerCase(),
      });
    }
    for (const subdir of subdirs) {
      if (visited >= entryCap) break;
      await walk(subdir, convId, convRoot, depth + 1);
    }
  };

  for (const conv of convDirs) {
    if (visited >= entryCap) break;
    await walk(conv.full, conv.id, conv.full, 0);
  }

  const statted = await mapWithConcurrency(candidates, 16, async (entry) => {
    try {
      const stat = await fs.promises.stat(entry.path);
      return {
        ...entry,
        fileUri: toSafeFileUri(entry.path),
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      };
    } catch {
      return null;
    }
  });

  const items = statted.filter(Boolean);
  items.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return {
    brainDir,
    totalConversations,
    items: items.slice(0, limit),
  };
}
