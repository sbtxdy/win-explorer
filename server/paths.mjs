import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const SERVER_DIR = __dirname;
export const PLUGIN_ROOT = path.resolve(__dirname, '..');
export const IS_WIN = process.platform === 'win32';

export const APP_URI = 'ui://win-explorer/app.html';
export const INLINE_URI = 'ui://win-explorer/inline.html';
export const QUESTION_URI = 'ui://win-explorer/question.html';
export const APP_MIME_TYPE = 'text/html;profile=mcp-app';

const WIN_HIDDEN_EXACT = new Set([
  '$recycle.bin',
  'system volume information',
  'desktop.ini',
  'thumbs.db',
  'pagefile.sys',
  'hiberfil.sys',
  'swapfile.sys',
  'dumpstack.log',
  'dumpstack.log.tmp',
  'config.msi',
  'recovery',
  '$winreagent',
  'bootmgr',
  'bootnxt',
  'bootsect.bak',
]);

export function readPluginVersion() {
  try {
    const raw = fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf8');
    const parsed = JSON.parse(raw);
    if (typeof parsed.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // Fallback if plugin.json is unreadable.
  }
  return '0.0.0-dev';
}

export function parseArgs(argv) {
  let dataDir = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--data_dir=')) {
      dataDir = arg.slice('--data_dir='.length);
    } else if (arg === '--data_dir' && argv[i + 1]) {
      dataDir = argv[i + 1];
      i += 1;
    }
  }
  return { dataDir };
}

const WIN32_MAX_PATH = 260;

function stripExtendedPathPrefix(input) {
  const uncMatch = /^(?:\\\\|\/\/)\?[\\/]UNC[\\/](.+)$/i.exec(input);
  if (uncMatch) {
    return {
      stripped: true,
      value: `\\\\${uncMatch[1].replace(/^[\\/]+/, '').replace(/\//g, '\\')}`,
    };
  }
  const driveMatch = /^(?:\\\\|\/\/)\?[\\/]([a-zA-Z]:(?:[\\/].*)?)$/.exec(input);
  if (driveMatch) {
    const drivePart = driveMatch[1].replace(/\//g, '\\');
    return {
      stripped: true,
      value: /^[a-zA-Z]:$/.test(drivePart) ? `${drivePart}\\` : drivePart,
    };
  }
  return { stripped: false, value: input };
}

export function normalizePathValue(p) {
  if (!p) return '';
  let input = String(p);
  const { stripped, value } = stripExtendedPathPrefix(input);
  if (stripped) {
    const resolvedCandidate = path.win32.resolve(value);
    if (resolvedCandidate.length < WIN32_MAX_PATH) {
      input = resolvedCandidate;
    }
  }
  let resolved = path.win32.resolve(input);
  if (/^[a-z]:/.test(resolved)) {
    resolved = resolved[0].toUpperCase() + resolved.slice(1);
  } else if (/^\\\\\?\\[a-z]:/.test(resolved)) {
    resolved = `\\\\?\\${resolved[4].toUpperCase()}${resolved.slice(5)}`;
  } else if (/^\\\\\?\\unc\\/i.test(resolved)) {
    resolved = `\\\\?\\UNC\\${resolved.slice(8)}`;
  }
  if (resolved.length > 3 && resolved.endsWith('\\')) {
    resolved = resolved.replace(/\\+$/, '');
  }
  return resolved;
}

export function pathKey(p) {
  return normalizePathValue(p).toLowerCase();
}

export function samePath(a, b) {
  if (!a || !b) return false;
  return pathKey(a) === pathKey(b);
}

const FS_ERROR_MESSAGES = {
  EACCES: '没有访问或写入权限',
  EPERM: '没有访问或写入权限',
  EBUSY: '文件或目录正被其他程序占用，请关闭后重试',
  ENOENT: '路径不存在或已被移除',
  EEXIST: '目标名称已存在',
  ENOTDIR: '路径中存在非目录项',
  EISDIR: '目标是一个文件夹',
  ENAMETOOLONG: '路径或名称过长',
  ENOSPC: '磁盘空间不足',
  EROFS: '目标位置为只读，无法修改',
  EXDEV: '不支持跨磁盘直接移动',
  ENOTEMPTY: '目标文件夹非空',
};

export function formatFsError(err) {
  const code = err && typeof err.code === 'string' ? err.code : '';
  if (code && FS_ERROR_MESSAGES[code]) {
    return FS_ERROR_MESSAGES[code];
  }
  return (err && typeof err.message === 'string' && err.message.trim()) || code || '未知错误';
}

export function isFsRoot(p) {
  if (!p) return true;
  const resolved = normalizePathValue(p);
  return pathKey(path.win32.parse(resolved).root) === pathKey(resolved);
}

export function toSafeFileUri(targetPath) {
  try {
    return pathToFileURL(normalizePathValue(targetPath)).href;
  } catch {
    return null;
  }
}

export function dedupePaths(list, maxLen = 50) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string' || !item.trim()) continue;
    const norm = normalizePathValue(item);
    const key = pathKey(norm);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(norm);
      if (out.length >= maxLen) break;
    }
  }
  return out;
}

function unquotePath(inputPath) {
  if (!inputPath || typeof inputPath !== 'string') return '';
  let trimmed = inputPath.trim();
  if (!trimmed) return '';

  // Strip surrounding quotes copied from Windows Explorer ("Copy as path").
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (!trimmed) return '';

  return trimmed;
}

function safeDecodeUriComponent(str) {
  try {
    return decodeURIComponent(str);
  } catch {
    return str.replace(/(?:%[0-9a-fA-F]{2})+/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq;
      }
    });
  }
}

function resolveLiteralPath(trimmed, baseDir) {
  if (!trimmed) return '';
  if (/^file:\/\//i.test(trimmed)) {
    const normalizedUrl = `file://${trimmed.slice('file://'.length)}`;
    try {
      trimmed = fileURLToPath(normalizedUrl);
    } catch {
      try {
        const parsedUrl = new URL(normalizedUrl);
        let pathname = safeDecodeUriComponent(parsedUrl.pathname);
        if (parsedUrl.hostname && parsedUrl.hostname.toLowerCase() !== 'localhost') {
          trimmed = `\\\\${parsedUrl.hostname}${pathname.replace(/\//g, '\\')}`;
        } else {
          if (/^\/+[a-zA-Z]:/.test(pathname)) {
            pathname = pathname.replace(/^\/+/, '');
          }
          trimmed = pathname;
        }
      } catch {
        trimmed = trimmed.slice('file://'.length).replace(/^\/+(?=[a-zA-Z]:)/, '');
      }
    }
  }

  // Support Git Bash / MSYS style paths like /d/project on Windows.
  if (/^\/[a-zA-Z](?:\/|$)/.test(trimmed)) {
    const drive = trimmed[1].toUpperCase();
    const rest = trimmed.slice(2).replace(/\//g, '\\');
    trimmed = `${drive}:${rest || '\\'}`;
  }

  const home = os.homedir();
  if (trimmed === '~') return normalizePathValue(home);
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return normalizePathValue(path.win32.join(home, trimmed.slice(2)));
  }

  if (/^[a-zA-Z]:$/.test(trimmed)) {
    return `${trimmed[0].toUpperCase()}:\\`;
  }

  let resolved;
  if (baseDir && typeof baseDir === 'string' && !path.win32.isAbsolute(trimmed)) {
    const resolvedBase = resolveLiteralPath(unquotePath(baseDir), null);
    if (resolvedBase) {
      resolved = normalizePathValue(path.win32.resolve(resolvedBase, trimmed));
    }
  }
  if (!resolved) {
    resolved = normalizePathValue(trimmed);
  }

  return resolved;
}

export function parsePathReferenceLexical(inputPath, baseDir = null) {
  const input = unquotePath(inputPath);
  const literal = resolveLiteralPath(input, baseDir);
  const match = /^(.*?)(#L\d+(?:-L?\d+)?|:\d+(?::\d+|-\d+)?)$/i.exec(input);
  if (!match) return { literal, stripped: null, location: null, uriFragment: false };
  const [, name, suffix] = match;
  if (!name || (suffix.startsWith(':') && /^[a-z]$/i.test(name))) {
    return { literal, stripped: null, location: null, uriFragment: false };
  }
  // A raw #fragment on a file URI is metadata. A literal '#' in a URI filename is %23.
  const uriFragment = /^file:\/\//i.test(input) && suffix.startsWith('#');
  const stripped = resolveLiteralPath(name, baseDir);
  const digits = suffix.replace(/^(#L|:)/i, '').replace(/-L?/i, '-L');
  return { literal, stripped, location: 'L' + digits, uriFragment };
}

export const TIMEOUT_SENTINEL = Symbol('timeout');
export const SYMLINK_TARGET_TIMEOUT_MS = 1000;
const REMOTE_NEGATIVE_CACHE_TTL_MS = 6000;

const REMOTE_GLOBAL_MAX_CONCURRENCY = 2;
const REMOTE_PER_ROOT_MAX_CONCURRENCY = 1;
const SYMLINK_STAT_MAX_CONCURRENCY = 2;

function createBoundedSlotGate({ maxConcurrent, maxPerKey = Infinity, shouldRejectWaiter = null }) {
  let inFlight = 0;
  let generation = 0;
  const activeByKey = new Map();
  const waitQueue = [];
  const hasPerKeyLimit = Number.isFinite(maxPerKey);

  const canTake = (key) => {
    if (inFlight >= maxConcurrent) return false;
    if (hasPerKeyLimit && key) {
      return (activeByKey.get(key) || 0) < maxPerKey;
    }
    return true;
  };

  const settleWaiter = (waiter, value) => {
    if (waiter.timer) clearTimeout(waiter.timer);
    waiter.resolve(value);
  };

  const drain = () => {
    if (waitQueue.length === 0) return;
    const now = shouldRejectWaiter ? Date.now() : 0;
    for (let i = 0; i < waitQueue.length; ) {
      const waiter = waitQueue[i];
      if (shouldRejectWaiter && shouldRejectWaiter(waiter, now)) {
        waitQueue.splice(i, 1);
        settleWaiter(waiter, null);
        continue;
      }
      if (!canTake(waiter.key)) {
        i += 1;
        continue;
      }
      waitQueue.splice(i, 1);
      settleWaiter(waiter, takeSlot(waiter.key));
    }
  };

  const takeSlot = (key) => {
    inFlight += 1;
    if (hasPerKeyLimit && key) {
      activeByKey.set(key, (activeByKey.get(key) || 0) + 1);
    }
    const tokenGen = generation;
    let released = false;
    return () => {
      if (released || tokenGen !== generation) return;
      released = true;
      if (hasPerKeyLimit && key) {
        const next = (activeByKey.get(key) || 1) - 1;
        if (next <= 0) activeByKey.delete(key);
        else activeByKey.set(key, next);
      }
      inFlight = Math.max(0, inFlight - 1);
      drain();
    };
  };

  return {
    acquire({ key = null, waitMs = 0, meta = null } = {}) {
      if (canTake(key)) {
        return Promise.resolve(takeSlot(key));
      }
      if (waitMs <= 0) return Promise.resolve(null);
      return new Promise((resolve) => {
        const waiter = { key, meta, resolve, timer: null };
        waiter.timer = setTimeout(() => {
          const idx = waitQueue.indexOf(waiter);
          if (idx >= 0) waitQueue.splice(idx, 1);
          resolve(null);
        }, waitMs);
        waitQueue.push(waiter);
      });
    },
    failWaiters(predicate) {
      for (let i = 0; i < waitQueue.length; ) {
        const waiter = waitQueue[i];
        if (predicate(waiter)) {
          waitQueue.splice(i, 1);
          settleWaiter(waiter, null);
        } else {
          i += 1;
        }
      }
    },
    getKeyActive(key) {
      return key ? (activeByKey.get(key) || 0) : 0;
    },
    reset() {
      generation += 1;
      inFlight = 0;
      activeByKey.clear();
      while (waitQueue.length > 0) {
        settleWaiter(waitQueue.shift(), null);
      }
    },
  };
}

const remoteNegativeCache = new Map();
const remoteSlotGate = createBoundedSlotGate({
  maxConcurrent: REMOTE_GLOBAL_MAX_CONCURRENCY,
  maxPerKey: REMOTE_PER_ROOT_MAX_CONCURRENCY,
  shouldRejectWaiter: (waiter, now) =>
    Boolean(waiter.key && !waiter.meta?.bypassRemoteCache && (remoteNegativeCache.get(waiter.key) || 0) > now),
});
const symlinkStatGate = createBoundedSlotGate({
  maxConcurrent: SYMLINK_STAT_MAX_CONCURRENCY,
});

export function extractDriveLetter(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return null;
  const plain = stripExtendedPathPrefix(targetPath.trim()).value;
  const match = /^([a-zA-Z]):/.exec(plain);
  return match ? match[1].toUpperCase() : null;
}

function getRemoteRootKey(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return null;
  const trimmed = targetPath.trim();
  if (!trimmed) return null;
  const plain = stripExtendedPathPrefix(trimmed).value;
  const unc = /^(?:\\\\|\/\/)([^\\/?]+)[\\/]([^\\/]+)/.exec(plain);
  if (unc) {
    return `unc:\\\\${unc[1].toLowerCase()}\\${unc[2].toLowerCase()}`;
  }
  const letter = extractDriveLetter(plain);
  if (letter) {
    return `drive:${letter.toLowerCase()}:`;
  }
  return null;
}

export function clearRemoteNegativeCache(targetPaths) {
  const list = Array.isArray(targetPaths) ? targetPaths : [targetPaths];
  for (const targetPath of list) {
    const rootKey = getRemoteRootKey(targetPath);
    if (rootKey) remoteNegativeCache.delete(rootKey);
  }
}

export function resetRemoteProbeState() {
  remoteNegativeCache.clear();
  remoteSlotGate.reset();
  symlinkStatGate.reset();
}

function failWaitersForRoot(rootKey) {
  if (!rootKey) return;
  remoteSlotGate.failWaiters((waiter) => waiter.key === rootKey && !waiter.meta?.bypassRemoteCache);
}

async function runBoundedSymlinkStat(fullPath, timeoutMs) {
  if (!timeoutMs || timeoutMs <= 0) {
    return fs.promises.stat(fullPath);
  }
  const deadline = Date.now() + timeoutMs;
  const release = await symlinkStatGate.acquire({ waitMs: timeoutMs });
  if (!release) return TIMEOUT_SENTINEL;

  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    release();
    return TIMEOUT_SENTINEL;
  }

  let rawPromise;
  try {
    rawPromise = Promise.resolve(fs.promises.stat(fullPath));
  } catch (err) {
    release();
    throw err;
  }
  rawPromise.then(release, release);
  return withTimeout(rawPromise, remaining, TIMEOUT_SENTINEL);
}

export async function runRemoteIo(
  targetPath,
  timeoutMs,
  fn,
  { bypassRemoteCache = false, recordNegativeCache = true } = {}
) {
  if (!timeoutMs || timeoutMs <= 0) {
    return fn();
  }
  const rootKey = getRemoteRootKey(targetPath);
  const now = Date.now();
  if (rootKey) {
    if (bypassRemoteCache) {
      remoteNegativeCache.delete(rootKey);
    } else {
      const blockedUntil = remoteNegativeCache.get(rootKey) || 0;
      if (blockedUntil > now) {
        return TIMEOUT_SENTINEL;
      }
      if (blockedUntil > 0) {
        remoteNegativeCache.delete(rootKey);
      }
    }
  }

  const deadline = now + timeoutMs;
  const releaseSlot = await remoteSlotGate.acquire({
    key: rootKey,
    waitMs: timeoutMs,
    meta: { bypassRemoteCache },
  });
  if (!releaseSlot) {
    if (
      recordNegativeCache &&
      rootKey &&
      remoteSlotGate.getKeyActive(rootKey) >= REMOTE_PER_ROOT_MAX_CONCURRENCY
    ) {
      remoteNegativeCache.set(rootKey, Date.now() + REMOTE_NEGATIVE_CACHE_TTL_MS);
      failWaitersForRoot(rootKey);
    }
    return TIMEOUT_SENTINEL;
  }

  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    releaseSlot();
    return TIMEOUT_SENTINEL;
  }

  let settled = false;
  let timedOut = false;

  let rawPromise;
  try {
    rawPromise = Promise.resolve(fn());
  } catch (err) {
    releaseSlot();
    throw err;
  }

  rawPromise.then(
    () => {
      settled = true;
      if (!timedOut && rootKey) {
        remoteNegativeCache.delete(rootKey);
      }
      releaseSlot();
    },
    () => {
      settled = true;
      releaseSlot();
    }
  );

  const result = await withTimeout(rawPromise, remaining, TIMEOUT_SENTINEL);
  if (result === TIMEOUT_SENTINEL && !settled) {
    timedOut = true;
    if (recordNegativeCache && rootKey) {
      remoteNegativeCache.set(rootKey, Date.now() + REMOTE_NEGATIVE_CACHE_TTL_MS);
      failWaitersForRoot(rootKey);
    }
  }
  return result;
}

export function withTimeout(promise, timeoutMs, fallbackValue) {
  if (!timeoutMs || timeoutMs <= 0) return promise;
  let timer = null;
  const safePromise = Promise.resolve(promise);
  safePromise.catch(() => {});
  return Promise.race([
    safePromise,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallbackValue), timeoutMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function probeWithIoTimeout(targetPath, timeoutMs, bypassRemoteCache) {
  return probeEntryMetadata(targetPath, null, {
    symlinkTimeoutMs: timeoutMs > 0
      ? Math.min(timeoutMs, SYMLINK_TARGET_TIMEOUT_MS)
      : SYMLINK_TARGET_TIMEOUT_MS,
    ioTimeoutMs: timeoutMs,
    bypassRemoteCache,
  });
}

async function probePathAsync(targetPath, timeoutMs = 0, { bypassRemoteCache = false } = {}) {
  if (!targetPath) return { exists: false, isDirectory: false, timedOut: false, metadata: null };
  const probed = await probeWithIoTimeout(targetPath, timeoutMs, bypassRemoteCache);
  if (probed.timedOut && !probed.metadata.exists) {
    return { exists: false, isDirectory: false, timedOut: true, metadata: null };
  }
  return {
    exists: probed.metadata.exists,
    isDirectory: probed.metadata.isDirectory,
    timedOut: false,
    metadata: probed.metadata,
  };
}

function buildResolvedMeta(targetPath, metadata) {
  const resolved = normalizePathValue(targetPath);
  const parentDir = normalizePathValue(path.win32.dirname(resolved));
  return formatFileMeta(resolved, metadata, parentDir, true);
}

export async function resolvePathAsync(inputPath, baseDir = null, options = {}) {
  return resolveParsedPathAsync(parsePathReferenceLexical(inputPath, baseDir), options);
}

export async function resolveParsedPathAsync(
  parsed,
  {
    allowMissing = false,
    timeoutMs = 0,
    includeMeta = false,
    literalOnly = false,
    bypassRemoteCache = false,
  } = {}
) {
  if (!parsed.literal) {
    return { path: '', location: null, exists: false, isDirectory: false, timedOut: false };
  }
  const resolvedAs = (resolvedPath, location, probe) => ({
    path: resolvedPath,
    location,
    exists: probe.exists,
    isDirectory: probe.isDirectory,
    timedOut: probe.timedOut,
    ...(includeMeta && probe.exists ? { meta: buildResolvedMeta(resolvedPath, probe.metadata) } : {}),
  });
  if (literalOnly || !parsed.stripped) {
    return resolvedAs(parsed.literal, null, await probePathAsync(parsed.literal, timeoutMs, { bypassRemoteCache }));
  }
  if (!parsed.uriFragment) {
    const literalProbe = await probePathAsync(parsed.literal, timeoutMs, { bypassRemoteCache });
    if (literalProbe.exists) {
      return resolvedAs(parsed.literal, null, literalProbe);
    }
    if (literalProbe.timedOut) {
      return allowMissing
        ? resolvedAs(parsed.stripped, parsed.location, literalProbe)
        : resolvedAs(parsed.literal, null, literalProbe);
    }
  }
  const strippedProbe = await probePathAsync(parsed.stripped, timeoutMs, { bypassRemoteCache });
  if (strippedProbe.exists || allowMissing || parsed.uriFragment) {
    return resolvedAs(parsed.stripped, parsed.location, strippedProbe);
  }
  return resolvedAs(parsed.literal, null, strippedProbe);
}

export function getAppDataDir() {
  return process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity');
}

export function getBrainDir() {
  return path.join(getAppDataDir(), 'brain');
}

export async function pathExistsAsync(targetPath) {
  if (!targetPath) return false;
  try {
    await fs.promises.lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function isDirectoryPathAsync(targetPath) {
  if (!targetPath) return false;
  try {
    return (await fs.promises.stat(targetPath)).isDirectory();
  } catch {
    return false;
  }
}

export async function mapWithConcurrency(items, concurrency, fn) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const out = new Array(items.length);
  let nextIndex = 0;
  async function runWorker() {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      out[index] = await fn(items[index], index);
    }
  }
  const count = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: count }, runWorker));
  return out;
}

function pathMetadata(stat, targetStat, fallback = null) {
  const type = stat || fallback;
  const isSymlink = type?.isSymbolicLink() ?? false;
  const isDirectory = (targetStat || type)?.isDirectory() ?? false;
  return {
    exists: Boolean(stat),
    isDirectory,
    isSymlink,
    isBrokenLink: isSymlink && Boolean(stat) && !targetStat,
    size: ((!isDirectory && targetStat) || stat)?.size ?? 0,
    mtimeMs: stat?.mtimeMs ?? 0,
  };
}

export async function probeEntryMetadata(
  fullPath,
  dirent = null,
  {
    symlinkTimeoutMs = SYMLINK_TARGET_TIMEOUT_MS,
    ioTimeoutMs = 0,
    isRemote = ioTimeoutMs > 0,
    bypassRemoteCache = false,
    recordNegativeCache = true,
  } = {}
) {
  if (!fullPath) {
    return { metadata: pathMetadata(null, null, dirent), timedOut: false, errorCode: null };
  }
  const useRemoteGuard = ioTimeoutMs > 0 && Boolean(isRemote);
  let stat;
  let target;
  let timedOut = false;
  let errorCode = null;
  try {
    const lstatRes = useRemoteGuard
      ? await runRemoteIo(fullPath, ioTimeoutMs, () => fs.promises.lstat(fullPath), { bypassRemoteCache, recordNegativeCache })
      : ioTimeoutMs > 0
        ? await withTimeout(fs.promises.lstat(fullPath), ioTimeoutMs, TIMEOUT_SENTINEL)
        : await fs.promises.lstat(fullPath);
    if (lstatRes === TIMEOUT_SENTINEL) {
      timedOut = true;
    } else {
      stat = lstatRes;
      if (stat.isSymbolicLink()) {
        const targetTimeout = ioTimeoutMs > 0 && symlinkTimeoutMs > 0
          ? Math.min(ioTimeoutMs, symlinkTimeoutMs)
          : (ioTimeoutMs || symlinkTimeoutMs);
        const targetRes = useRemoteGuard
          ? await runRemoteIo(fullPath, targetTimeout, () => fs.promises.stat(fullPath), { bypassRemoteCache, recordNegativeCache })
          : await runBoundedSymlinkStat(fullPath, targetTimeout);
        if (targetRes === TIMEOUT_SENTINEL) {
          timedOut = true;
        } else {
          target = targetRes;
        }
      }
    }
  } catch (err) {
    errorCode = err?.code || null;
  }
  return {
    metadata: pathMetadata(stat, target, dirent),
    timedOut,
    errorCode,
  };
}

export async function readEntryMetadata(
  fullPath,
  dirent = null,
  options = {}
) {
  return (await probeEntryMetadata(fullPath, dirent, options)).metadata;
}

function formatFileMeta(resolved, metadata, parentDir, parentExists) {
  return {
    name: path.win32.basename(resolved) || resolved,
    path: resolved,
    fileUri: metadata.isBrokenLink ? null : toSafeFileUri(resolved),
    parentDir,
    parentExists,
    ...metadata,
    ext: metadata.isDirectory ? '' : path.win32.extname(resolved).toLowerCase(),
  };
}

export async function inspectFilePathAsync(
  resolvedPath,
  { timeoutMs = 0, timedOut: presetTimedOut = false, bypassRemoteCache = false } = {}
) {
  const resolved = normalizePathValue(resolvedPath);
  const parentDir = normalizePathValue(path.win32.dirname(resolved));
  if (presetTimedOut) {
    return formatFileMeta(resolved, pathMetadata(null, null), parentDir, false);
  }
  const probed = await probeWithIoTimeout(resolved, timeoutMs, bypassRemoteCache);
  const timedOut = probed.timedOut && !probed.metadata.exists;
  const metadata = timedOut ? pathMetadata(null, null) : probed.metadata;
  let parentExists = false;
  if (metadata.exists) {
    parentExists = true;
  } else if (!timedOut && parentDir) {
    const parentProbe = await probeWithIoTimeout(parentDir, timeoutMs, bypassRemoteCache);
    parentExists = !parentProbe.timedOut && Boolean(parentProbe.metadata.exists && parentProbe.metadata.isDirectory);
  }
  return formatFileMeta(resolved, metadata, parentDir, parentExists);
}

export function isHiddenName(name) {
  if (!name) return false;
  if (name.startsWith('.')) return true;
  const lower = name.toLowerCase();
  if (WIN_HIDDEN_EXACT.has(lower)) return true;
  if (lower.startsWith('ntuser.') || lower.startsWith('~$')) return true;
  return false;
}

export function isInternalArtifactFile(name) {
  if (!name) return true;
  if (isHiddenName(name)) return true;
  const lower = name.toLowerCase();
  if (lower.endsWith('.metadata.json')) return true;
  if (/\.resolved(?:\.\d+)?$/i.test(lower)) return true;
  return false;
}

export function buildBreadcrumbs(dirPath) {
  const parts = [];
  let current = normalizePathValue(dirPath);
  while (true) {
    const parent = normalizePathValue(path.win32.dirname(current));
    const name = path.win32.basename(current) || current;
    parts.unshift({ name, path: current });
    if (samePath(parent, current)) break;
    current = parent;
  }
  return parts;
}

export function computeCommonDir(dirCandidates) {
  const dirs = [];
  for (const raw of dirCandidates) {
    if (!raw) continue;
    dirs.push(normalizePathValue(raw));
  }
  if (dirs.length === 0) return null;
  if (dirs.length === 1) return dirs[0];

  const parsed = dirs.map((d) => {
    const { root } = path.win32.parse(d);
    const rest = d.slice(root.length);
    const segs = rest ? rest.split(/[\\/]+/).filter(Boolean) : [];
    return { root, segs };
  });

  const firstRoot = parsed[0].root;
  const sameRoot = parsed.every((p) => pathKey(p.root) === pathKey(firstRoot));
  if (!sameRoot) {
    return dirs[0];
  }

  const commonSegs = [];
  const minLen = Math.min(...parsed.map((p) => p.segs.length));
  for (let i = 0; i < minLen; i += 1) {
    const seg = parsed[0].segs[i];
    const segLower = seg.toLowerCase();
    if (!parsed.every((p) => p.segs[i].toLowerCase() === segLower)) break;
    commonSegs.push(seg);
  }

  const candidate = normalizePathValue(path.win32.join(firstRoot, ...commonSegs));
  if (
    commonSegs.length === 0 &&
    isFsRoot(candidate) &&
    !dirs.every((d) => samePath(d, candidate))
  ) {
    return dirs[0];
  }
  return candidate;
}

export function computeRelativePath(targetPath, baseDir) {
  if (!targetPath || !baseDir) return null;
  const normTarget = normalizePathValue(targetPath);
  const normBase = normalizePathValue(baseDir);
  if (samePath(normTarget, normBase)) return path.win32.basename(normTarget) || normTarget;
  const rel = path.win32.relative(normBase, normTarget);
  if (!rel || rel === '..' || rel.startsWith('..\\') || rel.startsWith('../') || path.win32.isAbsolute(rel)) {
    return null;
  }
  return rel;
}

export function assignRelativePaths(items, baseDir) {
  for (const item of items) {
    const rel = computeRelativePath(item.path, baseDir);
    if (rel) item.relativePath = rel;
  }
}
