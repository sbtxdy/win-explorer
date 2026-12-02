import fs from 'node:fs';
import { win32 as path } from 'node:path';
import {
  REMOTE_ACTION_TIMEOUT_MS,
  getRemoteProbeTimeoutMs,
  isRemoteOrNetworkPath,
} from './fs-browse.mjs';
import { TIMEOUT_SENTINEL, inspectFilePathAsync, runRemoteIo } from './paths.mjs';

export const SQLITE_EXTS = new Set(['.sqlite', '.sqlite3', '.db', '.db3']);
export const MAX_SQLITE_INSPECT_BYTES = 256 * 1024 * 1024;
export const MAX_SQLITE_TABLES = 200;

const SQLITE3_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');
const MAX_CELL_STR_LEN = 2000;
const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 200;
const BUSY_TIMEOUT_MS = 1000;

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

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function serializeCellValue(val) {
  if (val === null || val === undefined) return null;
  if (val instanceof Uint8Array || Buffer.isBuffer(val)) {
    return `[BLOB ${val.byteLength} B]`;
  }
  if (typeof val === 'bigint') {
    return val.toString();
  }
  if (typeof val === 'string') {
    return val.length > MAX_CELL_STR_LEN ? `${val.slice(0, MAX_CELL_STR_LEN)}…` : val;
  }
  return val;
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
 * - Skips remote/SMB paths to prevent synchronous SQLite I/O from blocking the Node event loop.
 * - Never runs `SELECT COUNT(*)` across every table/view; paginates the active table via `LIMIT (n + 1)`.
 */
export async function inspectSqliteFile(
  filePath,
  {
    table = null,
    offset = 0,
    limit = DEFAULT_PAGE_LIMIT,
    knownDrives = [],
    isRemote = null,
    remoteTimeoutMs = REMOTE_ACTION_TIMEOUT_MS,
    prefetchedMeta = null,
    maxFileBytes = MAX_SQLITE_INSPECT_BYTES,
    sqliteLoader = defaultSqliteLoader,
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

  if (meta.size > maxFileBytes) {
    return {
      ok: false,
      tooLarge: true,
      meta,
      error: `数据库文件较大（超过 ${Math.round(maxFileBytes / (1024 * 1024))} MB 内置预览上限），请使用专用 SQLite 工具或默认程序打开`,
    };
  }

  let handle = null;
  let timedOutIo = false;
  try {
    let openPromise = null;
    const opened = await runRemoteIo(meta.path, timeoutMs, () => {
      openPromise = fs.promises.open(meta.path, 'r');
      return openPromise;
    });
    if (opened === TIMEOUT_SENTINEL) {
      timedOutIo = true;
      if (openPromise) openPromise.then((h) => h.close().catch(() => {})).catch(() => {});
      return { ok: false, timedOut: true, meta, error: '读取数据库文件头超时，请稍后重试或使用默认程序打开' };
    }
    handle = opened;
    const hdr = Buffer.allocUnsafe(SQLITE3_MAGIC.length);
    const readRes = await runRemoteIo(meta.path, timeoutMs, () => handle.read(hdr, 0, SQLITE3_MAGIC.length, 0));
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

  const { DatabaseSync } = loaded;
  let db = null;
  try {
    db = new DatabaseSync(meta.path, { readOnly: true });
    try {
      db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}; PRAGMA query_only = ON;`);
    } catch {
      // Some SQLite builds restrict PRAGMA changes in read-only mode; ignore non-fatal errors.
    }

    const rawObjects = db
      .prepare(
        "SELECT name, type, sql FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name LIMIT ?"
      )
      .all(MAX_SQLITE_TABLES + 1);

    const tablesTruncated = rawObjects.length > MAX_SQLITE_TABLES;
    const tables = rawObjects.slice(0, MAX_SQLITE_TABLES).map((obj) => ({
      name: String(obj.name),
      type: String(obj.type),
      sql: typeof obj.sql === 'string' ? obj.sql : '',
    }));

    const safeOffset = Math.max(0, Number.isFinite(Number(offset)) ? Math.floor(Number(offset)) : 0);
    const safeLimit = Math.max(
      1,
      Math.min(MAX_PAGE_LIMIT, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : DEFAULT_PAGE_LIMIT)
    );

    if (tables.length === 0) {
      return {
        ok: true,
        meta,
        sqlite: {
          tables: [],
          tablesTruncated: false,
          activeTable: null,
          columns: [],
          rows: [],
          hasMore: false,
          offset: 0,
          limit: safeLimit,
          schemaSql: '',
        },
      };
    }

    const requestedName = typeof table === 'string' && table.trim() ? table.trim() : null;
    const activeObj = (requestedName && tables.find((t) => t.name === requestedName)) || tables[0];

    const colRows = db.prepare(`PRAGMA table_info(${quoteIdent(activeObj.name)})`).all();
    let columns = colRows.map((c) => ({
      name: String(c.name),
      type: String(c.type || ''),
      pk: Boolean(c.pk),
      notnull: Boolean(c.notnull),
    }));

    // Fetch limit + 1 rows to determine hasMore without an expensive full-table SELECT COUNT(*).
    const stmt = db.prepare(`SELECT * FROM ${quoteIdent(activeObj.name)} LIMIT ? OFFSET ?`);
    const fetchedRows = stmt.all(safeLimit + 1, safeOffset);
    const hasMore = fetchedRows.length > safeLimit;
    const pageRows = hasMore ? fetchedRows.slice(0, safeLimit) : fetchedRows;

    if (columns.length === 0 && pageRows.length > 0) {
      columns = Object.keys(pageRows[0]).map((name) => ({ name, type: '', pk: false, notnull: false }));
    }

    const colNames = columns.map((c) => c.name);
    const rows = pageRows.map((row) => colNames.map((col) => serializeCellValue(row[col])));

    return {
      ok: true,
      meta,
      sqlite: {
        tables,
        tablesTruncated,
        activeTable: activeObj.name,
        columns,
        rows,
        hasMore,
        offset: safeOffset,
        limit: safeLimit,
        schemaSql: activeObj.sql,
      },
    };
  } catch (err) {
    return {
      ok: false,
      meta,
      error: `读取 SQLite 数据库失败：${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close error.
      }
    }
  }
}
