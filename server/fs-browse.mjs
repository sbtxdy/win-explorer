import fs from 'node:fs';
import { win32 as path } from 'node:path';
import os from 'node:os';
import { collectRecentArtifacts } from './artifacts.mjs';
import {
  PLUGIN_ROOT,
  SYMLINK_TARGET_TIMEOUT_MS,
  TIMEOUT_SENTINEL,
  buildBreadcrumbs,
  getBrainDir,
  isDirectoryPath,
  isFsRoot,
  isHiddenName,
  mapWithConcurrency,
  normalizePathValue,
  parsePathReferenceLexical,
  pathKey,
  readEntryMetadata,
  resolvePathAsync,
  samePath,
  toSafeFileUri,
  withTimeout,
} from './paths.mjs';

export const REMOTE_PROBE_TIMEOUT_MS = 400;
export const REMOTE_FALLBACK_TIMEOUT_MS = 1200;
export const REMOTE_ACTION_TIMEOUT_MS = 3000;

function resolveUserFolder(home, folderName) {
  const candidates = [path.join(home, folderName)];
  if (process.env.OneDrive) {
    candidates.push(path.join(process.env.OneDrive, folderName));
  }
  if (process.env.OneDriveConsumer) {
    candidates.push(path.join(process.env.OneDriveConsumer, folderName));
  }
  candidates.push(path.join(home, 'OneDrive', folderName));
  for (const candidate of candidates) {
    if (isDirectoryPath(candidate)) return candidate;
  }
  return null;
}

export function isRemoteOrNetworkPath(
  targetPath,
  knownDrives = [],
  { partial = Boolean(knownDrives && knownDrives.partial) } = {}
) {
  if (!targetPath || typeof targetPath !== 'string') return false;
  const trimmed = targetPath.trim();
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) return true;
  const match = trimmed.match(/^([a-zA-Z]):/);
  if (!match) return false;
  if (!Array.isArray(knownDrives) || knownDrives.length === 0) return Boolean(partial);
  const letter = match[1].toUpperCase();
  const matched = knownDrives.find(
    (drv) => drv && String(drv.letter || '').toUpperCase() === letter
  );
  if (matched) return matched.driveType === 'network';
  return Boolean(partial);
}

export function getRemoteProbeTimeoutMs(targetPath, knownDrives = [], remoteTimeoutMs = 0) {
  return remoteTimeoutMs > 0 && isRemoteOrNetworkPath(targetPath, knownDrives) ? remoteTimeoutMs : 0;
}

export async function resolvePathWithRemoteTimeout(
  inputPath,
  { baseDir = null, allowMissing = false, knownDrives = [], remoteTimeoutMs = 0, includeMeta = false } = {}
) {
  const lexical = parsePathReferenceLexical(inputPath, baseDir);
  if (!lexical.literal) {
    return { path: '', location: null, exists: false, isDirectory: false, timedOut: false };
  }
  const timeoutMs = getRemoteProbeTimeoutMs(lexical.literal, knownDrives, remoteTimeoutMs);
  return resolvePathAsync(inputPath, baseDir, { allowMissing, timeoutMs, includeMeta });
}

export async function resolveBaseDirAsync(baseDir, { knownDrives = [], remoteTimeoutMs = 0 } = {}) {
  if (typeof baseDir !== 'string' || !baseDir.trim()) return null;
  return resolvePathWithRemoteTimeout(baseDir, { knownDrives, remoteTimeoutMs });
}

export async function resolveUniquePathEntries(
  entries,
  {
    baseDir = null,
    maxLen = 200,
    rawCap = Math.max(maxLen * 50, 2000),
    batchSize = 16,
    knownDrives = [],
    remoteTimeoutMs = 0,
    literalOnly = false,
    getRawPath = (entry) => (typeof entry === 'string' ? entry : entry?.path || ''),
  } = {}
) {
  if (!Array.isArray(entries) || entries.length === 0 || maxLen <= 0) {
    return { entries: [], truncated: false, omittedCount: 0 };
  }

  const resolvedEntries = [];
  const seen = new Set();
  const rawLimit = Math.min(entries.length, rawCap);
  let cursor = 0;

  while (cursor < rawLimit && resolvedEntries.length < maxLen) {
    const remaining = maxLen - resolvedEntries.length;
    const batchCap = Math.min(batchSize, remaining);
    const batch = [];
    const batchLexicalKeys = new Set();
    while (cursor < rawLimit && batch.length < batchCap) {
      const entry = entries[cursor++];
      const rawPath = getRawPath(entry);
      const lexical = parsePathReferenceLexical(rawPath, baseDir);
      if (!lexical.literal) continue;
      const needsProbe = !literalOnly && Boolean(lexical.stripped);
      if (!needsProbe) {
        const key = pathKey(lexical.literal);
        if (seen.has(key) || batchLexicalKeys.has(key)) continue;
        batchLexicalKeys.add(key);
        batch.push({ entry, rawPath, literal: lexical.literal, needsProbe: false });
      } else {
        batch.push({ entry, rawPath, literal: lexical.literal, needsProbe: true });
      }
    }
    if (batch.length === 0) break;

    const probed = await Promise.all(
      batch.map((item) => {
        if (!item.needsProbe) {
          return Promise.resolve({ path: item.literal, location: null, timedOut: false });
        }
        return resolvePathWithRemoteTimeout(item.rawPath, {
          baseDir,
          allowMissing: true,
          knownDrives,
          remoteTimeoutMs,
        });
      })
    );

    for (let i = 0; i < batch.length && resolvedEntries.length < maxLen; i += 1) {
      const info = probed[i];
      if (!info?.path) continue;
      const key = pathKey(info.path);
      if (seen.has(key)) continue;
      seen.add(key);
      resolvedEntries.push({
        entry: batch[i].entry,
        resolved: info.path,
        location: info.location || null,
        timedOut: Boolean(info.timedOut),
      });
    }
  }

  let omittedCount = 0;
  let truncated = entries.length > rawLimit;
  if (resolvedEntries.length >= maxLen && cursor < rawLimit) {
    const overflowSeen = new Set(seen);
    while (cursor < rawLimit) {
      const entry = entries[cursor++];
      const lexical = parsePathReferenceLexical(getRawPath(entry), baseDir);
      if (!lexical.literal) continue;
      const candidatePath = !literalOnly && lexical.stripped ? lexical.stripped : lexical.literal;
      const key = pathKey(candidatePath);
      if (overflowSeen.has(key)) continue;
      overflowSeen.add(key);
      omittedCount += 1;
    }
    if (omittedCount > 0) truncated = true;
  }

  return { entries: resolvedEntries, truncated, omittedCount };
}

function isInvalidPin(targetPath, drives) {
  if (isRemoteOrNetworkPath(targetPath, drives)) return false;
  try {
    return !fs.statSync(targetPath).isDirectory();
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') return false;
    // Keep pins on a disconnected or unavailable drive for the next time it is mounted.
    return isDirectoryPath(path.parse(targetPath).root);
  }
}

export async function resolveExplicitPath(
  requestedPath,
  { knownDrives = [], remoteTimeoutMs = REMOTE_ACTION_TIMEOUT_MS } = {}
) {
  const info = await resolvePathWithRemoteTimeout(requestedPath, { knownDrives, remoteTimeoutMs });
  if (!info.path) {
    throw new Error('路径不能为空');
  }
  if (info.isDirectory) {
    return { dirPath: info.path, highlightPath: null };
  }
  if (info.exists) {
    return {
      dirPath: normalizePathValue(path.dirname(info.path)),
      highlightPath: info.path,
    };
  }
  throw new Error(`路径不存在：${requestedPath}`);
}

export function getDefaultPathCandidates(appState, knownDrives = []) {
  const candidates = [];
  const seen = new Set();
  const push = (raw) => {
    if (!raw) return;
    const norm = normalizePathValue(raw);
    const key = pathKey(norm);
    if (!norm || seen.has(key)) return;
    seen.add(key);
    candidates.push(norm);
  };
  const isSafeLocalDir = (raw) => Boolean(raw) && !isRemoteOrNetworkPath(raw, knownDrives) && isDirectoryPath(raw);

  if (isSafeLocalDir(appState?.lastPath)) {
    push(appState.lastPath);
  }
  const cwd = normalizePathValue(process.cwd());
  if (cwd && !isFsRoot(cwd) && !samePath(cwd, PLUGIN_ROOT) && isSafeLocalDir(cwd)) {
    push(cwd);
  }
  for (const recentDir of appState?.recentDirs || []) {
    if (isSafeLocalDir(recentDir)) push(recentDir);
  }
  const brain = getBrainDir();
  if (isDirectoryPath(brain)) push(brain);
  push(os.homedir());
  return candidates;
}

export async function readDefaultDirectory(appState, requestedPath, options = {}, knownDrives = []) {
  const candidates = [];
  if (requestedPath) {
    const info = await resolvePathWithRemoteTimeout(requestedPath, {
      knownDrives,
      remoteTimeoutMs: options.remoteTimeoutMs ?? REMOTE_FALLBACK_TIMEOUT_MS,
    });
    if (info.isDirectory) candidates.push(info.path);
    else if (info.exists) candidates.push(normalizePathValue(path.dirname(info.path)));
  }
  for (const candidate of getDefaultPathCandidates(appState, knownDrives)) {
    if (!candidates.some((c) => samePath(c, candidate))) {
      candidates.push(candidate);
    }
  }
  let lastError = null;
  for (const candidate of candidates) {
    try {
      return await readDirectoryEntries(candidate, { ...options, knownDrives });
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('无法读取默认目录');
}

const RECURSIVE_IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '__pycache__',
  '$recycle.bin',
  'system volume information',
]);

async function collectRecursiveMatches(
  rootDir,
  { showHidden = false, normalizedQuery = '', maxDepth = 4, timeBudgetMs = 2000, maxMatches = 1600, ioTimeoutMs = 0 }
) {
  let rootDirents;
  try {
    const res = ioTimeoutMs > 0
      ? await withTimeout(fs.promises.readdir(rootDir, { withFileTypes: true }), ioTimeoutMs, TIMEOUT_SENTINEL)
      : await fs.promises.readdir(rootDir, { withFileTypes: true });
    if (res === TIMEOUT_SENTINEL) {
      throw new Error(`读取目录超时 ${rootDir}`);
    }
    rootDirents = res;
  } catch (err) {
    if (err?.message?.startsWith('读取目录超时 ')) throw err;
    throw new Error(`读取目录失败 ${rootDir}：${err.code || err.message}`);
  }

  const deadline = Date.now() + Math.max(200, timeBudgetMs);
  const matches = [];
  let timedOut = false;

  const walk = async (dir, depth, preloadedDirents = null) => {
    if (timedOut || matches.length >= maxMatches) return;
    if (Date.now() > deadline) {
      timedOut = true;
      return;
    }
    let dirents = preloadedDirents;
    if (!dirents) {
      try {
        const remainingMs = Math.max(1, deadline - Date.now());
        const readTimeout = ioTimeoutMs > 0 ? Math.min(ioTimeoutMs, remainingMs) : 0;
        const res = readTimeout > 0
          ? await withTimeout(fs.promises.readdir(dir, { withFileTypes: true }), readTimeout, TIMEOUT_SENTINEL)
          : await fs.promises.readdir(dir, { withFileTypes: true });
        if (res === TIMEOUT_SENTINEL) {
          timedOut = true;
          return;
        }
        dirents = res;
      } catch {
        return;
      }
    }
    const subdirs = [];
    for (const dirent of dirents) {
      if (Date.now() > deadline) {
        timedOut = true;
        return;
      }
      const name = dirent.name;
      if (!showHidden && isHiddenName(name)) continue;
      const fullPath = normalizePathValue(path.join(dir, name));
      const rel = path.relative(rootDir, fullPath);
      if (name.toLowerCase().includes(normalizedQuery) || rel.toLowerCase().includes(normalizedQuery)) {
        matches.push({ dirent, fullPath, relativePath: rel });
        if (matches.length >= maxMatches) return;
      }
      if (
        depth < maxDepth &&
        dirent.isDirectory() &&
        !dirent.isSymbolicLink() &&
        !RECURSIVE_IGNORED_DIRS.has(name.toLowerCase())
      ) {
        subdirs.push(fullPath);
      }
    }
    for (const sub of subdirs) {
      if (timedOut || matches.length >= maxMatches) break;
      await walk(sub, depth + 1);
    }
  };

  await walk(rootDir, 0, rootDirents);
  return { matches, timedOut };
}

export async function readDirectoryEntries(dirPath, options = {}) {
  const {
    showHidden = false,
    sortBy = 'name',
    sortDir = 'asc',
    query = '',
    limit = 800,
    recursive = false,
    maxDepth = 4,
    timeBudgetMs = 2000,
    knownDrives = [],
    remoteTimeoutMs = REMOTE_ACTION_TIMEOUT_MS,
    symlinkTimeoutMs = SYMLINK_TARGET_TIMEOUT_MS,
  } = options;

  const resolvedDir = normalizePathValue(dirPath);
  const normalizedQuery = query.trim().toLowerCase();
  const useRecursive = Boolean(recursive && normalizedQuery);
  const ioTimeoutMs = getRemoteProbeTimeoutMs(resolvedDir, knownDrives, remoteTimeoutMs);

  const createMetaReader = () => {
    const metaDeadline = ioTimeoutMs > 0 ? Date.now() + ioTimeoutMs : 0;
    return (fullPath, dirent) => {
      if (ioTimeoutMs > 0) {
        const remaining = metaDeadline - Date.now();
        if (remaining <= 0) {
          const isSymlink = dirent?.isSymbolicLink?.() ?? false;
          const isDirectory = dirent?.isDirectory?.() ?? false;
          return Promise.resolve({ isDirectory, isSymlink, isBrokenLink: false, size: 0, mtimeMs: 0 });
        }
        return readEntryMetadata(fullPath, dirent, {
          ioTimeoutMs: Math.max(50, remaining),
          symlinkTimeoutMs: Math.min(symlinkTimeoutMs, Math.max(50, remaining)),
        });
      }
      return readEntryMetadata(fullPath, dirent, { symlinkTimeoutMs });
    };
  };

  let entries;
  let searchTimedOut = false;

  if (useRecursive) {
    const scanned = await collectRecursiveMatches(resolvedDir, {
      showHidden,
      normalizedQuery,
      maxDepth: Math.max(1, Math.min(8, Number.isInteger(maxDepth) ? maxDepth : 4)),
      timeBudgetMs,
      maxMatches: Math.max(limit * 2, 1600),
      ioTimeoutMs,
    });
    searchTimedOut = scanned.timedOut;
    const readMeta = createMetaReader();
    entries = await mapWithConcurrency(scanned.matches, 32, async ({ dirent, fullPath, relativePath }) => {
      const { isDirectory, isSymlink, isBrokenLink, size, mtimeMs } = await readMeta(fullPath, dirent);
      return {
        name: dirent.name,
        path: fullPath,
        relativePath,
        fileUri: isBrokenLink ? null : toSafeFileUri(fullPath),
        isDirectory, isSymlink, isBrokenLink, size, mtimeMs,
        ext: isDirectory ? '' : path.extname(dirent.name).toLowerCase(),
      };
    });
  } else {
    let dirents;
    try {
      const readRes = ioTimeoutMs > 0
        ? await withTimeout(fs.promises.readdir(resolvedDir, { withFileTypes: true }), ioTimeoutMs, TIMEOUT_SENTINEL)
        : await fs.promises.readdir(resolvedDir, { withFileTypes: true });
      if (readRes === TIMEOUT_SENTINEL) {
        throw new Error(`读取目录超时 ${resolvedDir}`);
      }
      dirents = readRes;
    } catch (err) {
      if (err?.message?.startsWith('读取目录超时 ')) throw err;
      throw new Error(`读取目录失败 ${resolvedDir}：${err.code || err.message}`);
    }

    const visible = dirents.filter(({ name }) =>
      (showHidden || !isHiddenName(name)) && name.toLowerCase().includes(normalizedQuery)
    );
    const readMeta = createMetaReader();
    entries = await mapWithConcurrency(visible, 32, async (dirent) => {
      const fullPath = normalizePathValue(path.join(resolvedDir, dirent.name));
      const { isDirectory, isSymlink, isBrokenLink, size, mtimeMs } = await readMeta(fullPath, dirent);
      return {
        name: dirent.name,
        path: fullPath,
        fileUri: isBrokenLink ? null : toSafeFileUri(fullPath),
        isDirectory, isSymlink, isBrokenLink, size, mtimeMs,
        ext: isDirectory ? '' : path.extname(dirent.name).toLowerCase(),
      };
    });
  }

  const collator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' });
  const direction = sortDir === 'desc' ? -1 : 1;
  entries.sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) {
      return a.isDirectory ? -1 : 1;
    }
    if (sortBy === 'mtime') {
      if (a.mtimeMs !== b.mtimeMs) return (a.mtimeMs - b.mtimeMs) * direction;
    } else if (sortBy === 'size') {
      if (a.size !== b.size) return (a.size - b.size) * direction;
    } else if (sortBy === 'ext') {
      const extCmp = a.ext.localeCompare(b.ext);
      if (extCmp !== 0) return extCmp * direction;
    }
    return collator.compare(a.name, b.name) * direction;
  });

  const totalCount = entries.length;
  const truncated = totalCount > limit;
  const sliced = truncated ? entries.slice(0, limit) : entries;
  const parentCandidate = normalizePathValue(path.dirname(resolvedDir));
  const parentPath = !samePath(parentCandidate, resolvedDir) ? parentCandidate : null;

  return {
    currentPath: resolvedDir,
    parentPath,
    breadcrumbs: buildBreadcrumbs(resolvedDir),
    entries: sliced,
    totalCount,
    truncated,
    ...(useRecursive ? { recursive: true, searchTimedOut } : {}),
  };
}

export function createBrowserService({ stateStore, getDrives, getCachedDrives = null }) {
  let cachedRoots = null;
  let cachedRootsAt = 0;
  let cachedStateVersion = -1;

  const readKnownDrives = () => (typeof getCachedDrives === 'function' ? getCachedDrives() : []);

  async function getQuickRoots(forceRefresh = false) {
    const now = Date.now();
    const stateVersion = stateStore.getVersion();
    if (
      !forceRefresh &&
      cachedRoots &&
      cachedStateVersion === stateVersion &&
      now - cachedRootsAt < 10000
    ) {
      return cachedRoots;
    }

    const drives = typeof getDrives === 'function' ? await getDrives(forceRefresh) : [];
    const versionRead = stateStore.getVersion();
    const appState = stateStore.getState();
    const home = normalizePathValue(os.homedir());
    const roots = [];
    const seen = new Set();

    const pushRoot = (label, rawPath, category, badge) => {
      if (!rawPath) return;
      const resolved = parsePathReferenceLexical(rawPath).literal;
      const key = pathKey(resolved);
      if (!resolved || seen.has(key)) return;
      const isRemote = category === 'drive-network' || isRemoteOrNetworkPath(resolved, drives);
      if (!isRemote && !isDirectoryPath(resolved)) return;
      seen.add(key);
      roots.push({ label, path: resolved, category, badge: badge || null });
    };

    const cwd = normalizePathValue(process.cwd());
    const isUsefulCwd =
      cwd &&
      !isFsRoot(cwd) &&
      !samePath(cwd, PLUGIN_ROOT) &&
      !samePath(cwd, home);

    if (isUsefulCwd) {
      pushRoot(path.basename(cwd) || '当前工作区', cwd, 'workspace', '工作区');
    }

    for (const p of appState.pinnedPaths) {
      const label = path.basename(p) || p;
      if (isInvalidPin(p, drives)) {
        roots.push({ label, path: p, category: 'pinned-invalid', badge: '已失效' });
      } else {
        pushRoot(label, p, 'pinned', '收藏');
      }
    }

    for (const recentDir of appState.recentDirs) {
      pushRoot(path.basename(recentDir) || recentDir, recentDir, 'recent-dir', '最近');
    }

    pushRoot('反重力产出 (brain)', getBrainDir(), 'artifacts', '产物');

    const desktopDir = resolveUserFolder(home, 'Desktop');
    const downloadsDir = resolveUserFolder(home, 'Downloads');
    const documentsDir = resolveUserFolder(home, 'Documents');

    if (desktopDir) pushRoot('桌面', desktopDir, 'system');
    if (downloadsDir) pushRoot('下载', downloadsDir, 'system');
    if (documentsDir) pushRoot('文档', documentsDir, 'system');
    pushRoot('主目录 (~)', home, 'system');

    for (const drv of drives) {
      const badge = drv.driveType === 'network'
        ? '网络'
        : drv.driveType === 'removable'
          ? '移动'
          : '磁盘';
      const category = drv.driveType === 'network' ? 'drive-network' : 'drive';
      const vol = typeof drv.label === 'string' && drv.label.trim()
        ? ` ${drv.label.trim().slice(0, 20)}`
        : '';
      pushRoot(`${drv.letter}:${vol}`, drv.path, category, badge);
    }

    if (!drives?.partial) {
      cachedRoots = roots;
      cachedRootsAt = Date.now();
      cachedStateVersion = versionRead;
    } else {
      cachedRoots = null;
      cachedRootsAt = 0;
      cachedStateVersion = -1;
    }
    return roots;
  }

  return {
    getQuickRoots,
    async clearInvalidPins() {
      const drives = typeof getDrives === 'function' ? await getDrives(false) : readKnownDrives();
      let removed = 0;
      stateStore.mutate((draft) => {
        const kept = draft.pinnedPaths.filter((p) => !isInvalidPin(p, drives));
        removed = draft.pinnedPaths.length - kept.length;
        draft.pinnedPaths = kept;
        return removed > 0;
      });
      cachedRoots = null;
      return removed;
    },
    async readDefaultDirectory(requestedPath, options) {
      const drives = typeof getDrives === 'function' ? await getDrives(false) : readKnownDrives();
      return readDefaultDirectory(stateStore.getState(), requestedPath, options, drives);
    },
    resolveExplicitPath(requestedPath, options = {}) {
      const knownDrives = Array.isArray(options.knownDrives) ? options.knownDrives : readKnownDrives();
      return resolveExplicitPath(requestedPath, { ...options, knownDrives });
    },
    readDirectoryEntries(dirPath, options = {}) {
      const knownDrives = Array.isArray(options.knownDrives) ? options.knownDrives : readKnownDrives();
      return readDirectoryEntries(dirPath, { ...options, knownDrives });
    },
    collectRecentArtifacts,
  };
}
