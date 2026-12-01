import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const SQLITE3_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');
const MAX_CELL_STR_LEN = 2000;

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

/**
 * Inspect a local SQLite 3 database in strict read-only mode using Node's built-in node:sqlite.
 * @param {string} filePath
 * @param {{ table?: string | null, offset?: number, limit?: number }} options
 */
export async function inspectSqliteFile(filePath, { table = null, offset = 0, limit = 100 } = {}) {
  let handle;
  try {
    handle = await fs.promises.open(filePath, 'r');
    const hdr = Buffer.allocUnsafe(SQLITE3_MAGIC.length);
    const { bytesRead } = await handle.read(hdr, 0, SQLITE3_MAGIC.length, 0);
    if (bytesRead < SQLITE3_MAGIC.length || !isSqlite3Header(hdr)) {
      return { ok: false, notSqlite: true, error: '不是有效的 SQLite 3 数据库文件' };
    }
  } catch (err) {
    return { ok: false, error: `读取数据库文件头失败：${err.message}` };
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Ignore close error.
      }
    }
  }

  let db;
  try {
    db = new DatabaseSync(filePath, { readOnly: true });
    const rawObjects = db
      .prepare(
        "SELECT name, type, sql FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name"
      )
      .all();

    const tables = rawObjects.map((obj) => {
      let rowCount = null;
      try {
        const countRow = db.prepare(`SELECT COUNT(*) AS c FROM ${quoteIdent(obj.name)}`).get();
        rowCount = Number(countRow?.c ?? 0);
      } catch {
        rowCount = null;
      }
      return {
        name: String(obj.name),
        type: String(obj.type),
        rowCount,
        sql: typeof obj.sql === 'string' ? obj.sql : '',
      };
    });

    if (tables.length === 0) {
      return {
        ok: true,
        sqlite: {
          tables: [],
          activeTable: null,
          columns: [],
          rows: [],
          totalRows: 0,
          offset: 0,
          limit: 100,
          schemaSql: '',
        },
      };
    }

    const requestedName = typeof table === 'string' && table.trim() ? table.trim() : null;
    const activeObj = (requestedName && tables.find((t) => t.name === requestedName)) || tables[0];
    const safeOffset = Math.max(0, Number.isFinite(Number(offset)) ? Math.floor(Number(offset)) : 0);
    const safeLimit = Math.max(1, Math.min(200, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 100));

    const colRows = db.prepare(`PRAGMA table_info(${quoteIdent(activeObj.name)})`).all();
    let columns = colRows.map((c) => ({
      name: String(c.name),
      type: String(c.type || ''),
      pk: Boolean(c.pk),
      notnull: Boolean(c.notnull),
    }));

    const stmt = db.prepare(`SELECT * FROM ${quoteIdent(activeObj.name)} LIMIT ? OFFSET ?`);
    const rawRows = stmt.all(safeLimit, safeOffset);
    if (columns.length === 0 && rawRows.length > 0) {
      columns = Object.keys(rawRows[0]).map((name) => ({ name, type: '', pk: false, notnull: false }));
    }

    const colNames = columns.map((c) => c.name);
    const rows = rawRows.map((row) => colNames.map((col) => serializeCellValue(row[col])));

    return {
      ok: true,
      sqlite: {
        tables,
        activeTable: activeObj.name,
        columns,
        rows,
        totalRows: activeObj.rowCount,
        offset: safeOffset,
        limit: safeLimit,
        schemaSql: activeObj.sql,
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: `读取 SQLite 数据库失败：${err && err.message ? err.message : String(err)}`,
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
