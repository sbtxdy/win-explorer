// Short-lived child process worker that runs blocking `node:sqlite` queries off the MCP main thread.
// Using an isolated child process guarantees `child.kill('SIGKILL')` (Win32 TerminateProcess) can
// forcibly abort runaway native C `sqlite3_step` loops (e.g. recursive CTE views) or external locks
// immediately without freezing or hanging process shutdown.
import fs from 'node:fs';

const SQLITE_WORKER_BUSY_TIMEOUT_MS = 200;
const MAX_CELL_STR_LEN = 2000;
const DEFAULT_MAX_SQLITE_TABLES = 200;
const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 200;
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function serializeCellValue(val) {
  if (val === null || val === undefined) return null;
  if (val instanceof Uint8Array || Buffer.isBuffer(val)) return `[BLOB ${val.byteLength} B]`;
  if (typeof val === 'bigint') {
    return val >= MIN_SAFE_BIGINT && val <= MAX_SAFE_BIGINT ? Number(val) : val.toString();
  }
  if (typeof val === 'number' && !Number.isFinite(val)) return String(val);
  if (typeof val === 'string') {
    return val.length > MAX_CELL_STR_LEN ? `${val.slice(0, MAX_CELL_STR_LEN)}…` : val;
  }
  return val;
}

function unsupported(err) {
  const code = err && typeof err === 'object' ? err.code : '';
  const msg = err instanceof Error ? err.message : String(err);
  return (
    code === 'ERR_UNKNOWN_BUILTIN_MODULE' ||
    code === 'ERR_MODULE_NOT_FOUND' ||
    /node:sqlite/i.test(msg)
  );
}

async function runInspect({ dbPath, table, offset, limit, maxTables }) {
  const maxTableLimit = Number.isInteger(maxTables) && maxTables > 0 ? maxTables : DEFAULT_MAX_SQLITE_TABLES;
  const { DatabaseSync } = await import('node:sqlite');
  if (typeof DatabaseSync !== 'function') {
    return { ok: false, unsupportedNodeVersion: true };
  }
  let db = null;
  try {
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, readBigInts: true });
    } catch (openErr) {
      if (openErr?.code === 'ERR_INVALID_ARG_VALUE' || openErr instanceof TypeError) {
        db = new DatabaseSync(dbPath, { readOnly: true });
      } else {
        throw openErr;
      }
    }
    try {
      db.exec(`PRAGMA busy_timeout = ${SQLITE_WORKER_BUSY_TIMEOUT_MS}; PRAGMA query_only = ON;`);
    } catch {
      // Some builds restrict PRAGMA changes on read-only handles; non-fatal.
    }

    const rawObjects = db
      .prepare(
        "SELECT name, type, sql FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name LIMIT ?"
      )
      .all(maxTableLimit + 1);

    const tablesTruncated = rawObjects.length > maxTableLimit;
    const tables = rawObjects.slice(0, maxTableLimit).map((obj) => ({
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
          queryError: null,
        },
      };
    }

    // Exact match only: legitimate SQLite identifiers may contain leading/trailing spaces.
    const requestedName = typeof table === 'string' && table.length > 0 ? table : null;
    const activeObj = (requestedName && tables.find((t) => t.name === requestedName)) || tables[0];

    try {
      let colRows;
      try {
        colRows = db.prepare(`PRAGMA table_xinfo(${quoteIdent(activeObj.name)})`).all();
      } catch {
        colRows = db.prepare(`PRAGMA table_info(${quoteIdent(activeObj.name)})`).all();
      }
      let columns = colRows
        .filter((c) => Number(c.hidden) !== 1)
        .map((c) => ({
          name: String(c.name),
          type: String(c.type || ''),
          pk: Boolean(c.pk),
          notnull: Boolean(c.notnull),
        }));

      // LIMIT + 1 avoids an expensive full-table row-count scan.
      const stmt = db.prepare(`SELECT * FROM ${quoteIdent(activeObj.name)} LIMIT ? OFFSET ?`);
      if (typeof stmt.setReadBigInts === 'function') {
        stmt.setReadBigInts(true);
      }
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
          queryError: null,
        },
      };
    } catch (queryErr) {
      return {
        ok: true,
        sqlite: {
          tables,
          tablesTruncated,
          activeTable: activeObj.name,
          columns: [],
          rows: [],
          hasMore: false,
          offset: safeOffset,
          limit: safeLimit,
          schemaSql: activeObj.sql,
          queryError: queryErr instanceof Error ? queryErr.message : String(queryErr),
        },
      };
    }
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

(async () => {
  let result;
  try {
    const raw = fs.readFileSync(0, 'utf8');
    const payload = JSON.parse(raw || '{}');
    result = await runInspect(payload);
  } catch (err) {
    if (unsupported(err)) {
      result = { ok: false, unsupportedNodeVersion: true };
    } else {
      result = {
        ok: false,
        error: `读取 SQLite 数据库失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  process.stdout.write(JSON.stringify(result));
})();
