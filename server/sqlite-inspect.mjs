import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { win32 as path } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  REMOTE_ACTION_TIMEOUT_MS,
  getRemoteProbeTimeoutMs,
  isRemoteOrNetworkPath,
} from './fs-browse.mjs';
import {
  SYMLINK_TARGET_TIMEOUT_MS,
  TIMEOUT_SENTINEL,
  inspectFilePathAsync,
  readEntryMetadata,
  runRemoteIo,
} from './paths.mjs';

export const SQLITE_EXTS = new Set(['.sqlite', '.sqlite3', '.db', '.db3']);
export const MAX_SQLITE_INSPECT_BYTES = 256 * 1024 * 1024;
export const MAX_SQLITE_TABLES = 200;
export const SQLITE_WORKER_TIMEOUT_MS = 4000;

const SQLITE3_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');
const SQLITE_WORKER_PATH = fileURLToPath(new URL('./sqlite-worker.mjs', import.meta.url));
const MAX_WORKER_STDOUT_BYTES = 16 * 1024 * 1024;

export function isSqliteExt(ext) {
  if (typeof ext !== 'string' || !ext.trim()) return false;
  const norm = ext.trim().toLowerCase();
  return SQLITE_EXTS.has(norm.startsWith('.') ? norm : `.${norm}`);
}

export function isSqlite3Header(buf) {
  if (!buf || buf.length < SQLITE3_MAGIC.length) return false;
  for (let i = 0; i < SQLITE3_MAGIC.length; i += 1) {
    if (buf[i] !== SQLITE3_MAGIC[i]) return false;
  }
  return true;
}

async function defaultSqliteLoader() {
  const mod = await import('node:sqlite');
  return mod?.DatabaseSync || null;
}

async function loadDatabaseSync(sqliteLoader = defaultSqliteLoader) {
  try {
    const DatabaseSync = await sqliteLoader();
    if (typeof DatabaseSync !== 'function') {
      return { ok: false, unsupportedNodeVersion: true };
    }
    return { ok: true, DatabaseSync };
  } catch (err) {
    const code = err && typeof err === 'object' ? err.code : '';
    const msg = err instanceof Error ? err.message : String(err);
    if (
      code === 'ERR_UNKNOWN_BUILTIN_MODULE' ||
      code === 'ERR_MODULE_NOT_FOUND' ||
      /node:sqlite/i.test(msg)
    ) {
      return { ok: false, unsupportedNodeVersion: true };
    }
    return { ok: false, error: msg };
  }
}

/**
 * Resolve symlink targets so a local link pointing at a remote share cannot bypass the
 * remote-path guard. Remote roots are never probed (that is exactly what blocks the loop).
 */
export async function resolveRealPathSafe(
  targetPath,
  { isRemote = false, timeoutMs = 0, realpath = null } = {}
) {
  const original = typeof targetPath === 'string' ? targetPath : '';
  if (!original.trim()) return { realPath: original, isSymlink: false, timedOut: false };
  const realpathImpl =
    typeof realpath === 'function' ? realpath : (p) => fs.promises.realpath(p);

  const localIoOpts = isRemote ? {} : { bypassRemoteCache: true, recordNegativeCache: false };
  let isSymlink = false;
  let linkTarget = null;
  try {
    const lstatRes = await runRemoteIo(original, timeoutMs, () => fs.promises.lstat(original), localIoOpts);
    if (lstatRes === TIMEOUT_SENTINEL) return { realPath: original, isSymlink: false, timedOut: true };
    isSymlink = Boolean(lstatRes?.isSymbolicLink?.());
    if (isSymlink) {
      try {
        const rl = await runRemoteIo(original, timeoutMs, () => fs.promises.readlink(original), localIoOpts);
        if (rl !== TIMEOUT_SENTINEL && typeof rl === 'string' && rl) {
          linkTarget = path.resolve(path.dirname(original), rl);
        }
      } catch {
        // Ignore readlink error; fall through to realpath.
      }
    }
  } catch {
    if (typeof realpath !== 'function') {
      return { realPath: original, isSymlink: false, timedOut: false };
    }
  }

  const probeTimeout = isRemote ? 0 : timeoutMs;
  try {
    const res = await runRemoteIo(original, probeTimeout, () => realpathImpl(original), localIoOpts);
    if (res === TIMEOUT_SENTINEL) return { realPath: linkTarget || original, isSymlink, timedOut: true };
    if (typeof res === 'string' && res) return { realPath: res, isSymlink, timedOut: false };
  } catch {
    // Fall back to readlink target or original path; caller still applies remote checks.
  }
  return { realPath: linkTarget || original, isSymlink, timedOut: false };
}

/**
 * Runs the blocking `node:sqlite` inspection inside a short-lived child process with a hard
 * timeout so `SIGKILL` / `TerminateProcess` can forcibly abort runaway native C `sqlite3_step`
 * queries (recursive-CTE views, huge OFFSETs) or external EXCLUSIVE locks without freezing the
 * MCP event loop or hanging process shutdown.
 */
export function runInspectInWorker(
  { dbPath, table = null, offset = 0, limit = 50 },
  { timeoutMs = SQLITE_WORKER_TIMEOUT_MS, workerFactory = null } = {}
) {
  return new Promise((resolve) => {
    let child = null;
    let settled = false;
    let timedOut = false;
    let timer = null;
    let killGraceTimer = null;
    const stdoutChunks = [];
    let stdoutBytes = 0;
    const stderrChunks = [];

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killGraceTimer) clearTimeout(killGraceTimer);
      timer = null;
      killGraceTimer = null;
      resolve(result);
    };

    try {
      child = typeof workerFactory === 'function'
        ? workerFactory()
        : spawn(process.execPath, ['--no-warnings', SQLITE_WORKER_PATH], {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
    } catch (err) {
      finish({
        ok: false,
        workerFailed: true,
        error: `启动 SQLite 查询子进程失败：${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }

    child.stdout?.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes <= MAX_WORKER_STDOUT_BYTES) {
        stdoutChunks.push(chunk);
      }
    });
    child.stderr?.on('data', (chunk) => {
      if (stderrChunks.length < 16) stderrChunks.push(chunk);
    });

    child.on('error', (err) => {
      finish({
        ok: false,
        error: `SQLite 查询子进程出错：${err instanceof Error ? err.message : String(err)}`,
      });
    });

    child.on('close', () => {
      if (timedOut) {
        finish({ ok: false, timedOut: true });
        return;
      }
      const rawOut = Buffer.concat(stdoutChunks).toString('utf8').trim();
      if (rawOut) {
        try {
          const parsed = JSON.parse(rawOut);
          if (parsed && typeof parsed === 'object') {
            finish(parsed);
            return;
          }
        } catch {
          // Fall through to stderr / generic error.
        }
      }
      const errText = Buffer.concat(stderrChunks).toString('utf8').trim();
      if (/ERR_UNKNOWN_BUILTIN_MODULE|ERR_MODULE_NOT_FOUND|node:sqlite/i.test(errText)) {
        finish({ ok: false, unsupportedNodeVersion: true });
        return;
      }
      finish({
        ok: false,
        error: errText ? `SQLite 查询失败：${errText.slice(0, 300)}` : 'SQLite 查询子进程提前退出',
      });
    });

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore kill error if already exited.
        }
        // Wait briefly for OS close/handle release before resolving, with a bounded fallback.
        killGraceTimer = setTimeout(() => {
          finish({ ok: false, timedOut: true });
        }, 500);
        if (typeof killGraceTimer.unref === 'function') killGraceTimer.unref();
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    }

    child.stdin?.on('error', () => {
      // Ignore asynchronous EPIPE if child exited before consuming stdin.
    });
    try {
      child.stdin?.end(JSON.stringify({ dbPath, table, offset, limit }));
    } catch {
      // Ignore EPIPE if child exited early; close handler settles the promise.
    }
  });
}

function hasPrefetchedMeta(meta) {
  return Boolean(
    meta &&
    typeof meta === 'object' &&
    typeof meta.exists === 'boolean' &&
    typeof meta.isDirectory === 'boolean' &&
    typeof meta.isBrokenLink === 'boolean' &&
    typeof meta.size === 'number' &&
    typeof meta.path === 'string' &&
    typeof meta.name === 'string'
  );
}

/**
 * Inspect a local SQLite 3 database safely in read-only mode:
 * - Lazy-imports `node:sqlite` so Node 20 startup never crashes (graceful fallback on Node < 22.5).
 * - Rejects remote/SMB paths, including local symlinks whose resolved target is remote.
 * - Executes all blocking SQLite work inside a child process with a hard timeout.
 * - Never runs `SELECT COUNT(*)`; paginates the active table via `LIMIT (n + 1)`.
 */
export async function inspectSqliteFile(
  filePath,
  {
    table = null,
    offset = 0,
    limit = 50,
    knownDrives = [],
    isRemote = null,
    remoteTimeoutMs = REMOTE_ACTION_TIMEOUT_MS,
    prefetchedMeta = null,
    maxFileBytes = MAX_SQLITE_INSPECT_BYTES,
    sqliteLoader = defaultSqliteLoader,
    workerTimeoutMs = SQLITE_WORKER_TIMEOUT_MS,
    workerFactory = null,
    realpath = null,
    realpathTimeoutMs = 0,
  } = {}
) {
  const remote = typeof isRemote === 'boolean' ? isRemote : isRemoteOrNetworkPath(filePath, knownDrives);
  const timeoutMs = getRemoteProbeTimeoutMs(filePath, knownDrives, remoteTimeoutMs);
  const meta = hasPrefetchedMeta(prefetchedMeta)
    ? prefetchedMeta
    : await inspectFilePathAsync(filePath, { timeoutMs });

  if (!meta.exists) {
    return { ok: false, error: `数据库文件不存在：${filePath}` };
  }
  if (meta.isDirectory || meta.isBrokenLink) {
    return { ok: false, error: '目标不是有效的 SQLite 数据库文件' };
  }

  if (remote) {
    return {
      ok: false,
      remoteSkipped: true,
      meta,
      error: '网络或映射盘上的 SQLite 文件已跳过内置查询（避免同步 I/O 阻塞），请复制到本地或使用系统默认程序打开',
    };
  }

  const realTimeoutMs = realpathTimeoutMs > 0 ? realpathTimeoutMs : SYMLINK_TARGET_TIMEOUT_MS;
  const resolved = await resolveRealPathSafe(meta.path || filePath, {
    isRemote: false,
    timeoutMs: realTimeoutMs,
    realpath,
  });
  if (resolved.timedOut) {
    return {
      ok: false,
      timedOut: true,
      meta,
      error: '解析数据库符号链接目标超时，请稍后重试或使用默认程序打开',
    };
  }
  if (
    resolved.realPath &&
    resolved.realPath !== (meta.path || filePath) &&
    isRemoteOrNetworkPath(resolved.realPath, knownDrives)
  ) {
    return {
      ok: false,
      remoteSkipped: true,
      meta,
      error: '该符号链接指向网络或映射盘，已跳过内置查询（避免同步 I/O 阻塞），请复制到本地或使用系统默认程序打开',
    };
  }

  // Re-check the real target metadata so a link to an oversized directory/file is handled too.
  let openPath = meta.path || filePath;
  if (resolved.realPath && resolved.realPath !== openPath) {
    const realMeta = await readEntryMetadata(resolved.realPath, null, {
      symlinkTimeoutMs: realTimeoutMs,
      ioTimeoutMs: realTimeoutMs,
      isRemote: false,
    });
    if (!realMeta.exists || realMeta.isDirectory) {
      return { ok: false, meta, error: '目标不是有效的 SQLite 数据库文件' };
    }
    if (realMeta.size > maxFileBytes) {
      return {
        ok: false,
        tooLarge: true,
        meta,
        error: `数据库文件较大（超过 ${Math.round(maxFileBytes / (1024 * 1024))} MB 内置预览上限），请使用专业 SQLite 工具或默认程序打开`,
      };
    }
    openPath = resolved.realPath;
  }

  if (meta.size > maxFileBytes) {
    return {
      ok: false,
      tooLarge: true,
      meta,
      error: `数据库文件较大（超过 ${Math.round(maxFileBytes / (1024 * 1024))} MB 内置预览上限），请使用专业 SQLite 工具或默认程序打开`,
    };
  }

  let handle = null;
  let timedOutIo = false;
  try {
    let openPromise = null;
    const opened = await runRemoteIo(openPath, timeoutMs, () => {
      openPromise = fs.promises.open(openPath, 'r');
      return openPromise;
    });
    if (opened === TIMEOUT_SENTINEL) {
      timedOutIo = true;
      if (openPromise) openPromise.then((h) => h.close().catch(() => {})).catch(() => {});
      return { ok: false, timedOut: true, meta, error: '读取数据库文件头超时，请稍后重试或使用默认程序打开' };
    }
    handle = opened;
    const hdr = Buffer.allocUnsafe(SQLITE3_MAGIC.length);
    const readRes = await runRemoteIo(openPath, timeoutMs, () => handle.read(hdr, 0, SQLITE3_MAGIC.length, 0));
    if (readRes === TIMEOUT_SENTINEL) {
      timedOutIo = true;
      return { ok: false, timedOut: true, meta, error: '读取数据库文件头超时，请稍后重试或使用默认程序打开' };
    }
    if (readRes.bytesRead < SQLITE3_MAGIC.length || !isSqlite3Header(hdr)) {
      return {
        ok: false,
        notSqlite: true,
        meta,
        error: '不是有效的 SQLite 3 数据库文件（可能是其他二进制数据库格式），请使用系统默认程序查看',
      };
    }
  } catch (err) {
    return { ok: false, meta, error: `读取数据库文件头失败：${err.message}` };
  } finally {
    if (handle) {
      if (timedOutIo) {
        handle.close().catch(() => {});
      } else {
        try {
          await handle.close();
        } catch {
          // Ignore close error.
        }
      }
    }
  }

  const loaded = await loadDatabaseSync(sqliteLoader);
  if (!loaded.ok) {
    if (loaded.unsupportedNodeVersion) {
      return {
        ok: false,
        unsupportedNodeVersion: true,
        meta,
        error: `当前 Node.js 版本（${process.version}）暂不支持内置 node:sqlite（需 Node >= 22.5），请使用系统默认程序打开`,
      };
    }
    return {
      ok: false,
      meta,
      error: `加载内置 SQLite 模块失败：${loaded.error || '未知错误'}`,
    };
  }

  const result = await runInspectInWorker(
    { dbPath: openPath, table, offset, limit },
    { timeoutMs: workerTimeoutMs, workerFactory }
  );

  if (result.ok) {
    return { ok: true, meta, sqlite: result.sqlite };
  }
  if (result.unsupportedNodeVersion) {
    return {
      ok: false,
      unsupportedNodeVersion: true,
      meta,
      error: `当前 Node.js 版本（${process.version}）暂不支持内置 node:sqlite（需 Node >= 22.5），请使用系统默认程序打开`,
    };
  }
  if (result.timedOut) {
    return {
      ok: false,
      timedOut: true,
      meta,
      error: `SQLite 查询超时（超过 ${workerTimeoutMs} ms，可能被递归视图、深分页或外部独占锁阻塞），已强制中止，请稍后重试或使用默认程序打开`,
    };
  }
  return {
    ok: false,
    meta,
    error: result.error || '读取 SQLite 数据库失败',
  };
}
