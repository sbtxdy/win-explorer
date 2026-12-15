import fs from 'node:fs';
import { win32 as path } from 'node:path';
import os from 'node:os';
import { collectRecentArtifacts } from './artifacts.mjs';
import {
  PLUGIN_ROOT,
  SYMLINK_TARGET_TIMEOUT_MS,
  TIMEOUT_SENTINEL,
  assignRelativePaths,
  buildBreadcrumbs,
  computeCommonDir,
  extractDriveLetter,
  formatFsError,
  getBrainDir,
  inspectFilePathAsync,
  isFsRoot,
  isHiddenName,
  isWslPath,
  mapWithConcurrency,
  normalizePathValue,
  parsePathReferenceLexical,
  pathKey,
  probeEntryMetadata,
  readEntryMetadata,
  resolveParsedPathAsync,
  runRemoteIo,
  samePath,
  toSafeFileUri,
  withTimeout,
} from './paths.mjs';

export const REMOTE_PROBE_TIMEOUT_MS = 400;
export const REMOTE_FALLBACK_TIMEOUT_MS = 1200;
export const REMOTE_ACTION_TIMEOUT_MS = 3000;

const DIR_COLLATOR = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' });

function probeLocalEntry(targetPath, symlinkTimeoutMs = SYMLINK_TARGET_TIMEOUT_MS) {
  return probeEntryMetadata(targetPath, null, {
    symlinkTimeoutMs,
    ioTimeoutMs: symlinkTimeoutMs,
    isRemote: false,
  });
}

async function isLocalDirectorySafeAsync(
  targetPath,
  { symlinkTimeoutMs = SYMLINK_TARGET_TIMEOUT_MS } = {}
) {
  if (!targetPath) return false;
  const { metadata } = await probeLocalEntry(targetPath, symlinkTimeoutMs);
  return metadata.exists && metadata.isDirectory;
}

function resolveInfoDir(info) {
  if (!info?.exists) return null;
  return info.isDirectory ? info.path : normalizePathValue(path.dirname(info.path));
}

function createDeadlineBudget(budgetMs, { ioTimeoutMs = 0 } = {}) {
  const deadline = Date.now() + budgetMs;
  const minTailBudgetMs = ioTimeoutMs > 0
    ? Math.min(150, Math.floor(ioTimeoutMs / 4), Math.floor(budgetMs / 4))
    : 0;
  return {
    isExpired: () => Date.now() > deadline,
    remainingSlice() {
      const remaining = deadline - Date.now();
      return remaining <= minTailBudgetMs ? 0 : remaining;
    },
  };
}

async function resolveUserFolderAsync(
  home,
  folderName,
  { symlinkTimeoutMs = SYMLINK_TARGET_TIMEOUT_MS } = {}
) {
  const candidates = [path.join(home, folderName)];
  if (process.env.OneDrive) {
    candidates.push(path.join(process.env.OneDrive, folderName));
  }
  if (process.env.OneDriveConsumer) {
    candidates.push(path.join(process.env.OneDriveConsumer, folderName));
  }
  candidates.push(path.join(home, 'OneDrive', folderName));
  for (const candidate of candidates) {
    if (await isLocalDirectorySafeAsync(candidate, { symlinkTimeoutMs })) return candidate;
  }
  return null;
}

export function findDriveByPath(targetPath, knownDrives = []) {
  const letter = extractDriveLetter(targetPath);
  if (!letter || !Array.isArray(knownDrives) || knownDrives.length === 0) return null;
  return (
    knownDrives.find((drv) => drv && String(drv.letter || '').toUpperCase() === letter) || null
  );
}

export function isRemoteOrNetworkPath(
  targetPath,
  knownDrives = [],
  { partial = Boolean(knownDrives && knownDrives.partial), allowWsl = false } = {}
) {
  if (!targetPath || typeof targetPath !== 'string') return false;
  const trimmed = targetPath.trim();
  if (allowWsl && isWslPath(trimmed)) return false;
  const letter = extractDriveLetter(trimmed);
  if (!letter) {
    return trimmed.startsWith('\\\\') || trimmed.startsWith('//');
  }
  if (!Array.isArray(knownDrives) || knownDrives.length === 0) return Boolean(partial);
  const matched = findDriveByPath(trimmed, knownDrives);
  if (matched) return matched.driveType === 'network';
  return Boolean(partial);
}

export function getRemoteProbeTimeoutMs(targetPath, knownDrives = [], remoteTimeoutMs = 0) {
  return remoteTimeoutMs > 0 && isRemoteOrNetworkPath(targetPath, knownDrives) ? remoteTimeoutMs : 0;
}

export async function resolvePathWithRemoteTimeout(
  inputPath,
  {
    baseDir = null,
    allowMissing = false,
    knownDrives = [],
    remoteTimeoutMs = 0,
    includeMeta = false,
    literalOnly = false,
    bypassRemoteCache = false,
  } = {}
) {
  const parsed = parsePathReferenceLexical(inputPath, baseDir);
  return resolveParsedPathAsync(parsed, {
    allowMissing,
    timeoutMs: getRemoteProbeTimeoutMs(parsed.literal, knownDrives, remoteTimeoutMs),
    includeMeta,
    literalOnly,
    bypassRemoteCache,
  });
}

export async function resolveBaseDirAsync(baseDir, { knownDrives = [], remoteTimeoutMs = 0 } = {}) {
  if (typeof baseDir !== 'string' || !baseDir.trim()) return null;
  return resolvePathWithRemoteTimeout(baseDir, { knownDrives, remoteTimeoutMs });
}

export function normalizeEntryLocation(loc) {
  if (typeof loc !== 'string') return '';
  return loc.trim().replace(/^#/, '').toUpperCase();
}

function makeDedupeKey(resolvedPath, loc = '') {
  const base = pathKey(resolvedPath);
  if (!base) return '';
  return loc ? `${base}\0${loc}` : base;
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
    includeMeta = false,
    literalOnly = false,
    dedupeWithLocation = false,
    getLocation = null,
    getRawPath = (entry) => (typeof entry === 'string' ? entry : entry?.path || ''),
  } = {}
) {
  if (!Array.isArray(entries) || entries.length === 0 || maxLen <= 0) {
    return { entries: [], truncated: false, omittedCount: 0 };
  }

  const readEntryLoc = (entry) =>
    dedupeWithLocation && typeof getLocation === 'function'
      ? normalizeEntryLocation(getLocation(entry))
      : '';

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
        const entryLoc = readEntryLoc(entry);
        const key = dedupeWithLocation
          ? makeDedupeKey(lexical.literal, entryLoc)
          : pathKey(lexical.literal);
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
          return Promise.resolve({ path: item.literal, location: null, timedOut: false, meta: null });
        }
        return resolvePathWithRemoteTimeout(item.rawPath, {
          baseDir,
          allowMissing: true,
          knownDrives,
          remoteTimeoutMs,
          includeMeta,
        });
      })
    );

    for (let i = 0; i < batch.length && resolvedEntries.length < maxLen; i += 1) {
      const info = probed[i];
      if (!info?.path) continue;
      const key = dedupeWithLocation
        ? makeDedupeKey(info.path, normalizeEntryLocation(info.location || readEntryLoc(batch[i].entry)))
        : pathKey(info.path);
      if (seen.has(key)) continue;
      seen.add(key);
      resolvedEntries.push({
        entry: batch[i].entry,
        resolved: info.path,
        location: info.location || null,
        timedOut: Boolean(info.timedOut),
        meta: info.meta || null,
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
      const key = dedupeWithLocation
        ? makeDedupeKey(
            candidatePath,
            normalizeEntryLocation((!literalOnly && lexical.stripped ? lexical.location : '') || readEntryLoc(entry))
          )
        : pathKey(candidatePath);
      if (overflowSeen.has(key)) continue;
      overflowSeen.add(key);
      omittedCount += 1;
    }
    if (omittedCount > 0) truncated = true;
  }

  return { entries: resolvedEntries, truncated, omittedCount };
}

export function inspectResolvedEntryMeta({ resolved, timedOut, meta }, { knownDrives = [], remoteTimeoutMs = 0 } = {}) {
  if (meta) return meta;
  const timeoutMs = getRemoteProbeTimeoutMs(resolved, knownDrives, remoteTimeoutMs);
  return inspectFilePathAsync(resolved, { timeoutMs, timedOut });
}

export async function resolveEntryListWithMeta(
  entries,
  {
    baseDir = null,
    baseInfo = undefined,
    maxLen = 200,
    rawCap,
    knownDrives = [],
    remoteTimeoutMs = 0,
    literalOnly = false,
    dedupeWithLocation = false,
    getLocation = null,
    getRawPath = (entry) => (typeof entry === 'string' ? entry : entry?.path || ''),
    mapItem = (meta) => meta,
    fallbackToParentDir = false,
  } = {}
) {
  const resolvedBaseInfo =
    baseInfo !== undefined
      ? baseInfo
      : await resolveBaseDirAsync(baseDir, { knownDrives, remoteTimeoutMs });
  const explicitBase = resolvedBaseInfo?.path || null;
  const validBaseDir = explicitBase && resolvedBaseInfo?.isDirectory ? explicitBase : null;

  if (!Array.isArray(entries) || entries.length === 0 || maxLen <= 0) {
    return { items: [], commonDir: validBaseDir, truncated: false, omittedCount: 0 };
  }

  const { entries: resolvedEntries, truncated, omittedCount } = await resolveUniquePathEntries(entries, {
    baseDir: explicitBase,
    maxLen,
    ...(rawCap !== undefined ? { rawCap } : {}),
    knownDrives,
    remoteTimeoutMs,
    includeMeta: true,
    literalOnly,
    dedupeWithLocation,
    getLocation,
    getRawPath,
  });

  const items = await mapWithConcurrency(resolvedEntries, 16, async (resolvedEntry) =>
    mapItem(await inspectResolvedEntryMeta(resolvedEntry, { knownDrives, remoteTimeoutMs }), resolvedEntry)
  );

  let commonDir = validBaseDir;
  if (!commonDir) {
    const existingDirs = items
      .filter((item) => item.exists)
      .map((item) => (item.isDirectory ? item.path : item.parentDir));
    const candidates = existingDirs.length > 0 || !fallbackToParentDir
      ? existingDirs
      : items.filter((item) => item.parentExists).map((item) => item.parentDir);
    commonDir = computeCommonDir(candidates);
  }

  if (commonDir) assignRelativePaths(items, commonDir);
  return { items, commonDir, truncated, omittedCount };
}

async function probePinStatusAsync(
  targetPath,
  drives,
  { symlinkTimeoutMs = SYMLINK_TARGET_TIMEOUT_MS } = {}
) {
  if (isRemoteOrNetworkPath(targetPath, drives)) return 'valid';
  const probe = await probeLocalEntry(targetPath, symlinkTimeoutMs);
  if (probe.timedOut) return 'valid';
  if (probe.metadata.exists && !probe.errorCode) {
    return probe.metadata.isDirectory ? 'valid' : 'invalid';
  }
  if (probe.errorCode !== 'ENOENT' && probe.errorCode !== 'ENOTDIR') return 'unavailable';
  // Keep pins on a disconnected or unavailable drive for the next time it is mounted.
  const rootProbe = await probeLocalEntry(path.parse(targetPath).root, symlinkTimeoutMs);
  if (rootProbe.timedOut) return 'unavailable';
  return rootProbe.metadata.exists && !rootProbe.errorCode && rootProbe.metadata.isDirectory
    ? 'invalid'
    : 'unavailable';
}

export async function resolveExplicitPath(
  requestedPath,
  { baseDir = null, knownDrives = [], remoteTimeoutMs = REMOTE_ACTION_TIMEOUT_MS, bypassRemoteCache = false } = {}
) {
  const info = await resolvePathWithRemoteTimeout(requestedPath, {
    baseDir,
    knownDrives,
    remoteTimeoutMs,
    bypassRemoteCache,
  });
  if (!info.path) {
    throw new Error('路径不能为空');
  }
  const dirPath = resolveInfoDir(info);
  if (!dirPath) {
    throw new Error(`路径不存在：${requestedPath}`);
  }
  return {
    dirPath,
    highlightPath: info.isDirectory ? null : info.path,
  };
}

function collectDefaultDirEntries(appState, { includeLastPath = false, excludeHomeCwd = false } = {}) {
  const home = normalizePathValue(os.homedir());
  const brainDir = getBrainDir();
  const rawCwd = normalizePathValue(process.cwd());
  const cwd =
    rawCwd &&
    !isFsRoot(rawCwd) &&
    !samePath(rawCwd, PLUGIN_ROOT) &&
    (!excludeHomeCwd || !samePath(rawCwd, home))
      ? rawCwd
      : null;
  return {
    home,
    brainDir,
    cwd,
    lastPath: includeLastPath ? appState?.lastPath || null : null,
    recentDirs: Array.isArray(appState?.recentDirs) ? appState.recentDirs : [],
  };
}

function dedupeDirCandidates(items, { knownDrives = [], normalize = normalizePathValue } = {}) {
  const out = [];
  const seen = new Set();
  for (const item of items) {
    if (!item?.path) continue;
    const norm = normalize(item.path);
    const key = pathKey(norm);
    if (!norm || seen.has(key)) continue;
    if (item.skipRemote !== false && isRemoteOrNetworkPath(norm, knownDrives, { allowWsl: true })) continue;
    seen.add(key);
    out.push({ path: norm, key, verifyLocal: item.verifyLocal !== false });
  }
  return out;
}

async function verifyLocalDirsAsync(candidates, { symlinkTimeoutMs = SYMLINK_TARGET_TIMEOUT_MS } = {}) {
  const toCheck = candidates.filter((item) => item.verifyLocal);
  const checks = await mapWithConcurrency(toCheck, 8, (item) =>
    isLocalDirectorySafeAsync(item.path, { symlinkTimeoutMs })
  );
  return new Set(toCheck.filter((_, i) => checks[i]).map((item) => item.key));
}

export async function getDefaultPathCandidatesAsync(
  appState,
  knownDrives = [],
  { symlinkTimeoutMs = SYMLINK_TARGET_TIMEOUT_MS } = {}
) {
  const { home, brainDir, cwd, lastPath, recentDirs } = collectDefaultDirEntries(appState, {
    includeLastPath: true,
  });
  const candidates = dedupeDirCandidates(
    [
      { path: lastPath },
      { path: cwd },
      ...recentDirs.map((dir) => ({ path: dir })),
      { path: brainDir, skipRemote: false },
      { path: home, skipRemote: false, verifyLocal: false },
    ],
    { knownDrives }
  );
  const verifiedKeys = await verifyLocalDirsAsync(candidates, { symlinkTimeoutMs });
  return candidates
    .filter((item) => !item.verifyLocal || verifiedKeys.has(item.key))
    .map((item) => item.path);
}

export async function readDefaultDirectory(appState, requestedPath, options = {}, knownDrives = []) {
  const symlinkTimeoutMs = options.symlinkTimeoutMs ?? SYMLINK_TARGET_TIMEOUT_MS;
  const { requestedDirVerified = false, ...readOpts } = options;
  let primaryDir = null;
  if (requestedPath) {
    if (requestedDirVerified) {
      primaryDir = normalizePathValue(requestedPath);
    } else {
      const info = await resolvePathWithRemoteTimeout(requestedPath, {
        knownDrives,
        remoteTimeoutMs: options.remoteTimeoutMs ?? REMOTE_FALLBACK_TIMEOUT_MS,
      });
      primaryDir = resolveInfoDir(info);
    }
  }
  let lastError = null;
  if (primaryDir) {
    try {
      return await readDirectoryEntries(primaryDir, { ...readOpts, knownDrives });
    } catch (err) {
      lastError = err;
    }
  }
  const defaultCandidates = await getDefaultPathCandidatesAsync(appState, knownDrives, { symlinkTimeoutMs });
  for (const candidate of defaultCandidates) {
    if (primaryDir && samePath(primaryDir, candidate)) continue;
    try {
      return await readDirectoryEntries(candidate, { ...readOpts, knownDrives });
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
  'dist',
  'build',
  'target',
  '.next',
  '.nuxt',
  '.venv',
  'venv',
  'coverage',
  '.cache',
  '.turbo',
  '.parcel-cache',
  '.pytest_cache',
  '.mypy_cache',
  'out',
]);

async function readDirentsOrThrow(dirPath, ioTimeoutMs, bypassRemoteCache) {
  try {
    const res = await runRemoteIo(
      dirPath,
      ioTimeoutMs,
      () => fs.promises.readdir(dirPath, { withFileTypes: true }),
      { bypassRemoteCache }
    );
    if (res === TIMEOUT_SENTINEL) {
      throw new Error(`读取目录超时 ${dirPath}`);
    }
    return res;
  } catch (err) {
    if (err?.message?.startsWith('读取目录超时 ')) throw err;
    throw new Error(`读取目录失败 ${dirPath}：${formatFsError(err)}`);
  }
}

function buildDirEntry(name, fullPath, { isDirectory, isSymlink, isBrokenLink, size, mtimeMs }, relativePath) {
  return {
    name,
    path: fullPath,
    ...(relativePath === undefined ? {} : { relativePath }),
    fileUri: isBrokenLink ? null : toSafeFileUri(fullPath),
    isDirectory, isSymlink, isBrokenLink, size, mtimeMs,
    ext: isDirectory ? '' : path.extname(name).toLowerCase(),
  };
}

async function collectRecursiveMatches(
  rootDir,
  {
    showHidden = false,
    normalizedQuery = '',
    maxDepth = 4,
    timeBudgetMs = 2000,
    maxMatches = 1600,
    ioTimeoutMs = 0,
    isSlowRemote = ioTimeoutMs > 0,
    bypassRemoteCache = false,
  }
) {
  const rootDirents = await readDirentsOrThrow(rootDir, ioTimeoutMs, bypassRemoteCache);

  const budget = createDeadlineBudget(Math.max(200, timeBudgetMs), { ioTimeoutMs });
  let matches = [];
  let timedOut = false;
  const useRemoteGuard = Boolean(isSlowRemote) && ioTimeoutMs > 0;
  const concurrency = useRemoteGuard ? 1 : 6;
  let frontier = [{ dir: rootDir, depth: 0, preloadedDirents: rootDirents }];

  const scanNode = async ({ dir, depth, preloadedDirents = null }) => {
    if (timedOut || matches.length >= maxMatches) return [];
    if (budget.isExpired()) {
      timedOut = true;
      return [];
    }
    let dirents = preloadedDirents;
    if (!dirents) {
      try {
        const remainingMs = budget.remainingSlice();
        if (remainingMs <= 0) {
          timedOut = true;
          return [];
        }
        const readTimeout = ioTimeoutMs > 0 ? Math.min(ioTimeoutMs, remainingMs) : remainingMs;
        const recordNegativeCache = useRemoteGuard && readTimeout >= ioTimeoutMs;
        const res = useRemoteGuard
          ? await runRemoteIo(
              dir,
              readTimeout,
              () => fs.promises.readdir(dir, { withFileTypes: true }),
              { recordNegativeCache }
            )
          : await withTimeout(fs.promises.readdir(dir, { withFileTypes: true }), readTimeout, TIMEOUT_SENTINEL);
        if (res === TIMEOUT_SENTINEL) {
          timedOut = true;
          return [];
        }
        dirents = res;
      } catch {
        return [];
      }
    }
    if (timedOut || matches.length >= maxMatches) return [];
    const subdirs = [];
    for (const dirent of dirents) {
      if (budget.isExpired()) {
        timedOut = true;
        break;
      }
      if (matches.length >= maxMatches) break;
      const name = dirent.name;
      if (!showHidden && isHiddenName(name, dir)) continue;
      const fullPath = normalizePathValue(path.join(dir, name));
      const rel = path.relative(rootDir, fullPath);
      if (name.toLowerCase().includes(normalizedQuery) || rel.toLowerCase().includes(normalizedQuery)) {
        matches.push({ dirent, fullPath, relativePath: rel });
        if (matches.length >= maxMatches) break;
      }
      if (
        depth < maxDepth &&
        dirent.isDirectory() &&
        !dirent.isSymbolicLink() &&
        !RECURSIVE_IGNORED_DIRS.has(name.toLowerCase())
      ) {
        subdirs.push({ dir: fullPath, depth: depth + 1, preloadedDirents: null });
      }
    }
    return subdirs;
  };

  while (frontier.length > 0 && !timedOut && matches.length < maxMatches) {
    const nextLayers = await mapWithConcurrency(frontier, concurrency, scanNode);
    if (matches.length > maxMatches) {
      matches = matches.slice(0, maxMatches);
    }
    if (timedOut || matches.length >= maxMatches) break;
    const nextFrontier = [];
    for (const subdirs of nextLayers) {
      if (!subdirs || subdirs.length === 0) continue;
      for (const sub of subdirs) nextFrontier.push(sub);
    }
    frontier = nextFrontier;
  }

  return { matches, timedOut };
}

export async function readDirectoryEntries(dirPath, options = {}) {
  const {
    showHidden = false,
    sortBy = 'name',
    sortDir = 'asc',
    query = '',
    offset = 0,
    limit = 800,
    recursive = false,
    maxDepth = 4,
    timeBudgetMs = 2000,
    knownDrives = [],
    remoteTimeoutMs = REMOTE_ACTION_TIMEOUT_MS,
    symlinkTimeoutMs = SYMLINK_TARGET_TIMEOUT_MS,
    bypassRemoteCache = false,
    listDirectoryFast = null,
    runFastFileSearch = null,
  } = options;

  const safeOffset = Number.isFinite(Number(offset)) ? Math.max(0, Math.trunc(Number(offset))) : 0;
  const rawLimit = Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : 800;
  const safeLimit = Math.max(1, Math.min(5000, rawLimit));

  const resolvedDir = normalizePathValue(dirPath);
  const normalizedQuery = query.trim().toLowerCase();
  const useRecursive = Boolean(recursive && normalizedQuery);
  const ioTimeoutMs = getRemoteProbeTimeoutMs(resolvedDir, knownDrives, remoteTimeoutMs);
  const isSlowRemote = isRemoteOrNetworkPath(resolvedDir, knownDrives, { allowWsl: true });
  const metaConcurrency = isSlowRemote && ioTimeoutMs > 0 ? 1 : 32;

  const createMetaReader = () => {
    const budget = ioTimeoutMs > 0 ? createDeadlineBudget(ioTimeoutMs, { ioTimeoutMs }) : null;
    let firstRemoteProbe = true;
    return (fullPath, dirent) => {
      if (budget) {
        const remaining = budget.remainingSlice();
        if (remaining <= 0) {
          const isSymlink = dirent?.isSymbolicLink?.() ?? false;
          const isDirectory = dirent?.isDirectory?.() ?? false;
          return Promise.resolve({ isDirectory, isSymlink, isBrokenLink: false, size: 0, mtimeMs: 0 });
        }
        const useFullBudget = isSlowRemote && firstRemoteProbe;
        firstRemoteProbe = false;
        const sliceMs = useFullBudget ? ioTimeoutMs : Math.max(50, remaining);
        return readEntryMetadata(fullPath, dirent, {
          ioTimeoutMs: sliceMs,
          isRemote: isSlowRemote,
          symlinkTimeoutMs: Math.min(symlinkTimeoutMs, sliceMs),
          recordNegativeCache: useFullBudget,
        });
      }
      return readEntryMetadata(fullPath, dirent, { symlinkTimeoutMs });
    };
  };

  const direction = sortDir === 'desc' ? -1 : 1;
  const compareEntries = (a, b) => {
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
    return DIR_COLLATOR.compare(a.name, b.name) * direction;
  };

  let entries = null;
  let sliced = null;
  let totalCount = 0;
  let hasMore = false;
  let truncated = false;
  let searchTimedOut = false;
  let searchTruncated = false;
  let searchEngine = null;

  if (useRecursive) {
    const canUseFastSearch =
      !isSlowRemote &&
      ioTimeoutMs === 0 &&
      !isRemoteOrNetworkPath(resolvedDir, knownDrives) &&
      typeof runFastFileSearch === 'function';
    let fastSearchEntries = null;
    if (canUseFastSearch) {
      try {
        const fastTimeoutMs = Math.max(
          200,
          Math.min(10000, Number.isFinite(Number(timeBudgetMs)) ? Number(timeBudgetMs) : 2000)
        );
        const fastRes = await runFastFileSearch(resolvedDir, query.trim(), {
          includeHidden: showHidden,
          maxMatches: 800,
          timeoutMs: fastTimeoutMs,
        });
        if (fastRes && fastRes.ok && Array.isArray(fastRes.paths)) {
          searchEngine = typeof fastRes.engine === 'string' && fastRes.engine ? fastRes.engine : 'fast';
          searchTruncated = Boolean(fastRes.truncated);
          searchTimedOut = Boolean(fastRes.timedOut || fastRes.truncated);
          const seenKeys = new Set();
          const candidates = [];
          let droppedHiddenCount = 0;
          for (const rawMatch of fastRes.paths) {
            if (typeof rawMatch !== 'string' || !rawMatch.trim()) continue;
            const fullPath = normalizePathValue(
              path.isAbsolute(rawMatch) ? rawMatch : path.join(resolvedDir, rawMatch)
            );
            if (!fullPath || samePath(fullPath, resolvedDir)) continue;
            const key = pathKey(fullPath);
            if (!key || seenKeys.has(key)) continue;
            const rel = path.relative(resolvedDir, fullPath);
            if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
            if (!showHidden) {
              const segments = rel.split(/[\\/]+/).filter(Boolean);
              const hasHiddenSegment = segments.some((seg, idx) => {
                const parentForSeg = idx === 0
                  ? resolvedDir
                  : path.join(resolvedDir, ...segments.slice(0, idx));
                return isHiddenName(seg, parentForSeg);
              });
              if (hasHiddenSegment) {
                droppedHiddenCount += 1;
                continue;
              }
            }
            seenKeys.add(key);
            candidates.push({ fullPath, name: path.basename(fullPath), relativePath: rel });
          }
          // If es.exe returned a truncated result set completely saturated by hidden/system dirs,
          // fall back to BFS instead of returning false-empty visible results.
          if (
            fastRes.engine === 'es' &&
            fastRes.truncated &&
            !showHidden &&
            droppedHiddenCount > 0 &&
            candidates.length === 0
          ) {
            fastSearchEntries = null;
            searchEngine = null;
            searchTimedOut = false;
            searchTruncated = false;
          } else {
            const stated = await mapWithConcurrency(candidates, 32, async ({ fullPath, name, relativePath }) => {
              const probe = await probeEntryMetadata(fullPath, null, {
                symlinkTimeoutMs,
                ioTimeoutMs: symlinkTimeoutMs,
                isRemote: false,
              });
              if (!probe.metadata.exists) return null;
              return buildDirEntry(name, fullPath, probe.metadata, relativePath);
            });
            fastSearchEntries = stated.filter(Boolean);
          }
        }
      } catch {
        fastSearchEntries = null;
        searchEngine = null;
        searchTimedOut = false;
        searchTruncated = false;
      }
    }

    if (fastSearchEntries !== null) {
      entries = fastSearchEntries;
    } else {
      const scanned = await collectRecursiveMatches(resolvedDir, {
        showHidden,
        normalizedQuery,
        maxDepth: Math.max(1, Math.min(8, Number.isInteger(maxDepth) ? maxDepth : 4)),
        timeBudgetMs,
        maxMatches: Math.min(10000, Math.max((safeOffset + safeLimit) * 2, 1600)),
        ioTimeoutMs,
        isSlowRemote,
        bypassRemoteCache,
      });
      searchTimedOut = scanned.timedOut;
      const readMeta = createMetaReader();
      entries = await mapWithConcurrency(scanned.matches, metaConcurrency, async ({ dirent, fullPath, relativePath }) =>
        buildDirEntry(dirent.name, fullPath, await readMeta(fullPath, dirent), relativePath)
      );
    }
  } else {
    let fastEntries = null;
    if (!isSlowRemote && ioTimeoutMs === 0 && typeof listDirectoryFast === 'function') {
      try {
        const fastRaw = await listDirectoryFast(resolvedDir, { includeHidden: showHidden });
        const fastList = Array.isArray(fastRaw)
          ? fastRaw
          : (Array.isArray(fastRaw?.entries) ? fastRaw.entries : null);
        if (fastList !== null) {
          const candidates = [];
          const symlinkIndices = [];
          for (const item of fastList) {
            if (!item || typeof item.name !== 'string' || !item.name) continue;
            if (!showHidden && (item.isHidden || item.isSystem || isHiddenName(item.name, resolvedDir))) {
              continue;
            }
            if (normalizedQuery && !item.name.toLowerCase().includes(normalizedQuery)) {
              continue;
            }
            const fullPath = normalizePathValue(path.join(resolvedDir, item.name));
            const isDirectory = Boolean(item.isDirectory);
            const isSymlink = Boolean(item.isSymlink);
            const isBrokenLink = Boolean(item.isBrokenLink);
            const size = isDirectory ? 0 : (Number.isFinite(Number(item.size)) ? Number(item.size) : 0);
            const mtimeMs = Number.isFinite(Number(item.mtimeMs)) ? Number(item.mtimeMs) : 0;
            if (isSymlink) {
              symlinkIndices.push(candidates.length);
            }
            candidates.push({
              name: item.name,
              fullPath,
              isDirectory,
              isSymlink,
              isBrokenLink,
              size,
              mtimeMs,
              isCloudPlaceholder: Boolean(item.isCloudPlaceholder),
            });
          }
          if (symlinkIndices.length > 0) {
            await mapWithConcurrency(symlinkIndices, metaConcurrency, async (idx) => {
              const c = candidates[idx];
              const probe = await probeEntryMetadata(c.fullPath, null, {
                symlinkTimeoutMs,
                ioTimeoutMs: symlinkTimeoutMs,
                isRemote: false,
              });
              if (probe.metadata.exists) {
                c.isDirectory = probe.metadata.isDirectory;
                c.isBrokenLink = probe.metadata.isBrokenLink;
                c.size = probe.metadata.isDirectory ? 0 : probe.metadata.size;
                if (probe.metadata.mtimeMs > 0) {
                  c.mtimeMs = probe.metadata.mtimeMs;
                }
              }
            });
          }
          fastEntries = candidates.map((c) => {
            const entry = buildDirEntry(c.name, c.fullPath, {
              isDirectory: c.isDirectory,
              isSymlink: c.isSymlink,
              isBrokenLink: c.isBrokenLink,
              size: c.size,
              mtimeMs: c.mtimeMs,
            });
            if (c.isCloudPlaceholder) {
              entry.isCloudPlaceholder = true;
            }
            return entry;
          });
        }
      } catch {
        fastEntries = null;
      }
    }

    if (fastEntries !== null) {
      entries = fastEntries;
    } else {
      const dirents = await readDirentsOrThrow(resolvedDir, ioTimeoutMs, bypassRemoteCache);

      const visible = dirents.filter(({ name }) =>
        (showHidden || !isHiddenName(name, resolvedDir)) && name.toLowerCase().includes(normalizedQuery)
      );
      const readMeta = createMetaReader();
      const needsMetaForSort = sortBy === 'mtime' || sortBy === 'size';

      if (!needsMetaForSort) {
        const candidates = visible.map((dirent) => {
          const isSymlink = Boolean(dirent.isSymbolicLink?.());
          const isDirectory = !isSymlink && Boolean(dirent.isDirectory?.());
          return {
            dirent,
            name: dirent.name,
            fullPath: null,
            isSymlink,
            isDirectory,
            ext: isDirectory ? '' : path.extname(dirent.name).toLowerCase(),
            meta: null,
          };
        });

        const symlinkCandidates = candidates.filter((c) => c.isSymlink);
        if (symlinkCandidates.length > 0) {
          await mapWithConcurrency(symlinkCandidates, metaConcurrency, async (c) => {
            c.fullPath = normalizePathValue(path.join(resolvedDir, c.name));
            const meta = await readMeta(c.fullPath, c.dirent);
            c.meta = meta;
            c.isDirectory = meta.isDirectory;
            c.ext = meta.isDirectory ? '' : path.extname(c.name).toLowerCase();
          });
        }

        candidates.sort(compareEntries);
        totalCount = candidates.length;
        const pageCandidates = candidates.slice(safeOffset, safeOffset + safeLimit);
        hasMore = safeOffset + pageCandidates.length < totalCount;
        truncated = hasMore;

        sliced = await mapWithConcurrency(pageCandidates, metaConcurrency, async (c) => {
          const fullPath = c.fullPath || normalizePathValue(path.join(resolvedDir, c.name));
          return buildDirEntry(c.name, fullPath, c.meta || (await readMeta(fullPath, c.dirent)));
        });
      } else {
        entries = await mapWithConcurrency(visible, metaConcurrency, async (dirent) => {
          const fullPath = normalizePathValue(path.join(resolvedDir, dirent.name));
          return buildDirEntry(dirent.name, fullPath, await readMeta(fullPath, dirent));
        });
      }
    }
  }

  if (sliced === null) {
    entries.sort(compareEntries);
    totalCount = entries.length;
    sliced = entries.slice(safeOffset, safeOffset + safeLimit);
    hasMore = safeOffset + sliced.length < totalCount;
    truncated = hasMore || searchTruncated;
  }
  const parentCandidate = normalizePathValue(path.dirname(resolvedDir));
  const parentPath = !samePath(parentCandidate, resolvedDir) ? parentCandidate : null;

  return {
    currentPath: resolvedDir,
    parentPath,
    breadcrumbs: buildBreadcrumbs(resolvedDir),
    entries: sliced,
    totalCount,
    offset: safeOffset,
    limit: safeLimit,
    hasMore,
    truncated,
    ...(useRecursive ? { recursive: true, searchTimedOut, ...(searchTruncated ? { searchTruncated: true } : {}), ...(searchEngine ? { searchEngine } : {}) } : {}),
  };
}

export function createBrowserService({
  stateStore,
  getDrives,
  getCachedDrives = null,
  symlinkTimeoutMs = SYMLINK_TARGET_TIMEOUT_MS,
  listDirectoryFast = null,
  runFastFileSearch = null,
}) {
  let cachedRoots = null;
  let cachedRootsAt = 0;
  let cachedRootsSig = null;

  const readKnownDrives = () => (typeof getCachedDrives === 'function' ? getCachedDrives() : []);
  const computeRootsSig = (state) => JSON.stringify([state?.pinnedPaths || [], state?.recentDirs || []]);

  async function getQuickRoots(forceRefresh = false) {
    const now = Date.now();
    // Call getState() first so external state.json edits trigger mtime/size reload before checking cache signature.
    const initialState = stateStore.getState();
    const initialRootsSig = computeRootsSig(initialState);
    if (
      !forceRefresh &&
      cachedRoots &&
      cachedRootsSig === initialRootsSig &&
      now - cachedRootsAt < 10000
    ) {
      return cachedRoots;
    }

    const drives = typeof getDrives === 'function' ? await getDrives(forceRefresh) : [];
    const appState = stateStore.getState();
    const rootsSig = computeRootsSig(appState);
    const { home, brainDir, cwd, recentDirs } = collectDefaultDirEntries(appState, {
      excludeHomeCwd: true,
    });
    const localCandidates = dedupeDirCandidates(
      [
        { path: cwd },
        ...recentDirs.map((dir) => ({ path: dir })),
        { path: brainDir },
        { path: home },
        ...drives.filter((drv) => drv.driveType !== 'network').map((drv) => ({ path: drv.path })),
      ],
      { knownDrives: drives, normalize: (raw) => parsePathReferenceLexical(raw).literal }
    );

    const knownFolders = drives && typeof drives.knownFolders === 'object' && drives.knownFolders
      ? drives.knownFolders
      : null;

    const resolveKnownOrUserFolderAsync = async (knownPath, fallbackFolderName) => {
      const candidate = typeof knownPath === 'string' && knownPath.trim()
        ? normalizePathValue(knownPath)
        : '';
      if (candidate) {
        if (isRemoteOrNetworkPath(candidate, drives, { allowWsl: true })) {
          try {
            const st = await runRemoteIo(candidate, symlinkTimeoutMs, () => fs.promises.stat(candidate));
            if (st !== TIMEOUT_SENTINEL && st && typeof st.isDirectory === 'function' && st.isDirectory()) {
              return candidate;
            }
          } catch {
            // Fall back to local user folder when redirected remote folder is offline or inaccessible.
          }
        } else if (await isLocalDirectorySafeAsync(candidate, { symlinkTimeoutMs })) {
          return candidate;
        }
      }
      return resolveUserFolderAsync(home, fallbackFolderName, { symlinkTimeoutMs });
    };

    const [pinStatuses, verifiedLocalDirs, userFolders] = await Promise.all([
      mapWithConcurrency(appState.pinnedPaths, 8, (p) =>
        probePinStatusAsync(p, drives, { symlinkTimeoutMs })
      ),
      verifyLocalDirsAsync(localCandidates, { symlinkTimeoutMs }),
      Promise.all([
        resolveKnownOrUserFolderAsync(knownFolders?.desktop, 'Desktop'),
        resolveKnownOrUserFolderAsync(knownFolders?.downloads, 'Downloads'),
        resolveKnownOrUserFolderAsync(knownFolders?.documents, 'Documents'),
      ]),
    ]);
    const [desktopDir, downloadsDir, documentsDir] = userFolders;

    const roots = [];
    const seen = new Set();

    const pushRoot = (label, rawPath, category, badge, { verified = false } = {}) => {
      if (!rawPath) return;
      const resolved = parsePathReferenceLexical(rawPath).literal;
      const key = pathKey(resolved);
      if (!resolved || seen.has(key)) return;
      const isRemote = category === 'drive-network' || isRemoteOrNetworkPath(resolved, drives, { allowWsl: true });
      if (!verified && !isRemote && !verifiedLocalDirs.has(key)) return;
      seen.add(key);
      roots.push({ label, path: resolved, category, badge: badge || null });
    };

    if (cwd) {
      pushRoot(path.basename(cwd) || '当前工作区', cwd, 'workspace', '工作区');
    }

    for (let i = 0; i < appState.pinnedPaths.length; i += 1) {
      const p = appState.pinnedPaths[i];
      const label = path.basename(p) || p;
      const status = pinStatuses[i];
      if (status === 'invalid') {
        roots.push({ label, path: p, category: 'pinned-invalid', badge: '已失效' });
      } else if (status === 'valid') {
        pushRoot(label, p, 'pinned', '收藏', { verified: true });
      }
    }

    for (const recentDir of recentDirs) {
      pushRoot(path.basename(recentDir) || recentDir, recentDir, 'recent-dir', '最近');
    }

    pushRoot('产出目录', brainDir, 'artifacts', '产物');

    if (desktopDir) pushRoot('桌面', desktopDir, 'system', null, { verified: true });
    if (downloadsDir) pushRoot('下载', downloadsDir, 'system', null, { verified: true });
    if (documentsDir) pushRoot('文档', documentsDir, 'system', null, { verified: true });
    pushRoot('主目录 (~)', home, 'system');

    for (const drv of drives) {
      const badge = drv.driveType === 'network'
        ? '网络'
        : drv.driveType === 'removable'
          ? '移动'
          : drv.driveType === 'cdrom'
            ? '光驱'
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
      cachedRootsSig = rootsSig;
    } else {
      cachedRoots = null;
      cachedRootsAt = 0;
      cachedRootsSig = null;
    }
    return roots;
  }

  return {
    getQuickRoots,
    async clearInvalidPins() {
      const drives = typeof getDrives === 'function' ? await getDrives(false) : readKnownDrives();
      const snapshotPins = [...stateStore.getState().pinnedPaths];
      const statuses = await mapWithConcurrency(snapshotPins, 8, (p) =>
        probePinStatusAsync(p, drives, { symlinkTimeoutMs })
      );
      const invalidKeys = new Set();
      for (let i = 0; i < snapshotPins.length; i += 1) {
        if (statuses[i] === 'invalid') {
          invalidKeys.add(pathKey(snapshotPins[i]));
        }
      }
      let removed = 0;
      if (invalidKeys.size > 0) {
        const applyRemoval = (draft) => {
          const kept = draft.pinnedPaths.filter((p) => !invalidKeys.has(pathKey(p)));
          removed = draft.pinnedPaths.length - kept.length;
          draft.pinnedPaths = kept;
          return removed > 0;
        };
        if (typeof stateStore.mutateAsync === 'function') {
          await stateStore.mutateAsync(applyRemoval);
        } else {
          stateStore.mutate(applyRemoval);
        }
      }
      cachedRoots = null;
      cachedRootsAt = 0;
      cachedRootsSig = null;
      return removed;
    },
    async readDefaultDirectory(requestedPath, options = {}) {
      const drives = typeof getDrives === 'function' ? await getDrives(false) : readKnownDrives();
      return readDefaultDirectory(
        stateStore.getState(),
        requestedPath,
        {
          symlinkTimeoutMs,
          ...(typeof listDirectoryFast === 'function' ? { listDirectoryFast } : {}),
          ...(typeof runFastFileSearch === 'function' ? { runFastFileSearch } : {}),
          ...options,
        },
        drives
      );
    },
    resolveExplicitPath(requestedPath, options = {}) {
      return resolveExplicitPath(requestedPath, {
        ...options,
        knownDrives: Array.isArray(options.knownDrives) ? options.knownDrives : readKnownDrives(),
      });
    },
    readDirectoryEntries(dirPath, options = {}) {
      return readDirectoryEntries(dirPath, {
        ...(typeof listDirectoryFast === 'function' ? { listDirectoryFast } : {}),
        ...(typeof runFastFileSearch === 'function' ? { runFastFileSearch } : {}),
        ...options,
        knownDrives: Array.isArray(options.knownDrives) ? options.knownDrives : readKnownDrives(),
      });
    },
    collectRecentArtifacts,
  };
}
