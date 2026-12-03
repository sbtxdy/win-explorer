import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { TARGETS } from '../scripts/build-ui.mjs';
import { PLUGIN_ROOT, TIMEOUT_SENTINEL, resetRemoteProbeState, runRemoteIo } from '../server/paths.mjs';
import {
  inspectSqliteFile,
  isSqlite3Header,
  isSqliteExt,
} from '../server/sqlite-inspect.mjs';
import { TOOLS } from '../server/tools/index.mjs';
import { createPageSandbox } from './helpers/dom-sandbox.mjs';
import { useTempDir } from './helpers/fixtures.mjs';
import { SAMPLE_DRIVES, createToolHarness } from './helpers/tool-harness.mjs';
import { emitToolResult, flush, reply } from './helpers/ui-host.mjs';

let hasNodeSqlite = false;
try {
  const mod = await import('node:sqlite');
  hasNodeSqlite = typeof mod?.DatabaseSync === 'function';
} catch {
  hasNodeSqlite = false;
}

async function createSampleDb(dbPath) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        bio TEXT,
        avatar BLOB
      );
      CREATE TABLE logs (
        id INTEGER PRIMARY KEY,
        msg TEXT
      );
      CREATE VIEW user_names AS SELECT id, name FROM users;
    `);
    const insertUser = db.prepare('INSERT INTO users (id, name, bio, avatar) VALUES (?, ?, ?, ?)');
    insertUser.run(1, 'Alice', 'hello', Buffer.from([1, 2, 3, 4]));
    insertUser.run(2, 'Bob', null, null);
    insertUser.run(3, 'Charlie', 'x'.repeat(2500), null);
    const insertLog = db.prepare('INSERT INTO logs (id, msg) VALUES (?, ?)');
    for (let i = 1; i <= 5; i += 1) {
      insertLog.run(i, `entry-${i}`);
    }
  } finally {
    db.close();
  }
}

test('server/sqlite-inspect.mjs and sqlite-worker.mjs have no static top-level node:sqlite import and degrade gracefully on Node 20', async (t) => {
  const src = fs.readFileSync(path.join(PLUGIN_ROOT, 'server', 'sqlite-inspect.mjs'), 'utf8');
  const workerSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'server', 'sqlite-worker.mjs'), 'utf8');
  assert.equal(/^\s*import\s+[^'"]*['"]node:sqlite['"]/m.test(src), false, 'sqlite-inspect must not statically import node:sqlite at top level');
  assert.equal(/^\s*import\s+[^'"]*['"]node:sqlite['"]/m.test(workerSrc), false, 'sqlite-worker must not statically import node:sqlite at top level');
  assert.equal(/\bCOUNT\s*\(/i.test(workerSrc), false, 'sqlite-worker must never issue SELECT COUNT(*)');
  assert.match(workerSrc, /SQLITE_WORKER_BUSY_TIMEOUT_MS\s*=\s*200/);

  assert.equal(isSqliteExt('.sqlite'), true);
  assert.equal(isSqliteExt('.sqlite3'), true);
  assert.equal(isSqliteExt('.db'), true);
  assert.equal(isSqliteExt('DB3'), true);
  assert.equal(isSqliteExt('.txt'), false);
  assert.equal(isSqlite3Header(Buffer.from('SQLite format 3\0extra')), true);
  assert.equal(isSqlite3Header(Buffer.from('Not SQLite header')), false);

  const tmpDir = useTempDir(t, 'win-explorer-sqlite-node20-');
  const dbPath = path.join(tmpDir, 'demo.sqlite');
  fs.writeFileSync(dbPath, Buffer.concat([Buffer.from('SQLite format 3\0', 'ascii'), Buffer.alloc(64)]));
  const res = await inspectSqliteFile(dbPath, {
    sqliteLoader: async () => {
      const err = new Error('No such built-in module: node:sqlite');
      err.code = 'ERR_UNKNOWN_BUILTIN_MODULE';
      throw err;
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.unsupportedNodeVersion, true);
  assert.match(res.error, /Node >= 22\.5/);
});

test('inspectSqliteFile lists tables/views and paginates via LIMIT+1 inside worker thread without blocking', { skip: !hasNodeSqlite }, async (t) => {
  const tmpDir = useTempDir(t, 'win-explorer-sqlite-real-');
  const dbPath = path.join(tmpDir, 'app.sqlite3');
  await createSampleDb(dbPath);

  // Page 1 of default table ('logs' comes alphabetically before 'users', both before view 'user_names').
  const page1 = await inspectSqliteFile(dbPath, {
    limit: 2,
    offset: 0,
  });
  assert.equal(page1.ok, true, JSON.stringify(page1));
  assert.deepEqual(
    page1.sqlite.tables.map((tb) => `${tb.type}:${tb.name}`),
    ['table:logs', 'table:users', 'view:user_names']
  );
  assert.equal(page1.sqlite.activeTable, 'logs');
  assert.equal(page1.sqlite.rows.length, 2);
  assert.equal(page1.sqlite.hasMore, true);
  assert.equal(page1.sqlite.offset, 0);
  assert.equal(page1.sqlite.limit, 2);

  // Last page of 'logs'.
  const page3 = await inspectSqliteFile(dbPath, {
    table: 'logs',
    limit: 2,
    offset: 4,
  });
  assert.equal(page3.ok, true, JSON.stringify(page3));
  assert.equal(page3.sqlite.rows.length, 1);
  assert.equal(page3.sqlite.hasMore, false);

  // Switch to 'users' table: verify BLOB, NULL, and long text truncation.
  const usersRes = await inspectSqliteFile(dbPath, {
    table: 'users',
    limit: 10,
    offset: 0,
  });
  assert.equal(usersRes.ok, true, JSON.stringify(usersRes));
  assert.equal(usersRes.sqlite.activeTable, 'users');
  assert.equal(usersRes.sqlite.hasMore, false);
  assert.match(usersRes.sqlite.schemaSql, /CREATE TABLE users/i);
  assert.equal(usersRes.sqlite.columns[0].pk, true);
  assert.deepEqual(usersRes.sqlite.rows[0], [1, 'Alice', 'hello', '[BLOB 4 B]']);
  assert.deepEqual(usersRes.sqlite.rows[1], [2, 'Bob', null, null]);
  assert.equal(usersRes.sqlite.rows[2][2].length, 2001);
  assert.ok(usersRes.sqlite.rows[2][2].endsWith('…'));
});

test('inspectSqliteFile terminates runaway recursive CTE view on timeout, matches spaced table names exactly, and isolates broken views', { skip: !hasNodeSqlite }, async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const tmpDir = useTempDir(t, 'win-explorer-sqlite-edge-');
  const dbPath = path.join(tmpDir, 'edge.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE a_first (id INTEGER PRIMARY KEY, label TEXT);
      INSERT INTO a_first VALUES (1, 'first');
      CREATE TABLE " spaced table " (id INTEGER PRIMARY KEY, val TEXT);
      INSERT INTO " spaced table " VALUES (99, 'exact-space-match');
      CREATE TABLE temp_src (x INTEGER);
      CREATE VIEW broken_view AS SELECT * FROM temp_src;
      DROP TABLE temp_src;
      CREATE VIEW runaway_cte AS
        WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt)
        SELECT x FROM cnt WHERE x < 0;
    `);
  } finally {
    db.close();
  }

  // 1. Leading/trailing spaces in table names must match exactly without .trim() fallback.
  const spaced = await inspectSqliteFile(dbPath, { table: ' spaced table ' });
  assert.equal(spaced.ok, true, JSON.stringify(spaced));
  assert.equal(spaced.sqlite.activeTable, ' spaced table ');
  assert.deepEqual(spaced.sqlite.rows, [[99, 'exact-space-match']]);

  // 2. Broken view keeps tables list intact and reports queryError so UI can still switch tables.
  const broken = await inspectSqliteFile(dbPath, { table: 'broken_view' });
  assert.equal(broken.ok, true, JSON.stringify(broken));
  assert.equal(broken.sqlite.activeTable, 'broken_view');
  assert.ok(broken.sqlite.tables.length >= 3);
  assert.ok(broken.sqlite.queryError, 'broken view should report queryError');

  // 3. Infinite recursive CTE is terminated by workerTimeoutMs without freezing main thread.
  const t0 = Date.now();
  const timed = await inspectSqliteFile(dbPath, { table: 'runaway_cte', workerTimeoutMs: 250 });
  const elapsed = Date.now() - t0;
  assert.equal(timed.ok, false);
  assert.equal(timed.timedOut, true);
  assert.ok(elapsed < 3000, `worker timeout should abort quickly, took ${elapsed}ms`);
});

test('inspectSqliteFile skips remote/SMB paths, non-SQLite headers, oversized files, and bounds slow header reads', async (t) => {
  const tmpDir = useTempDir(t, 'win-explorer-sqlite-guards-');
  const fakeDb = path.join(tmpDir, 'Thumbs.db');
  const realHdr = path.join(tmpDir, 'big.sqlite');
  fs.writeFileSync(fakeDb, Buffer.from('D0CF11E0A1B11AE1-not-sqlite'));
  fs.writeFileSync(realHdr, Buffer.concat([Buffer.from('SQLite format 3\0', 'ascii'), Buffer.alloc(1024)]));

  let loaderCalled = false;
  const trackingLoader = async () => {
    loaderCalled = true;
    throw new Error('loader should not be called');
  };

  const origOpen = fs.promises.open;
  try {
    // 1. Remote mapped drive skipped without touching sqliteLoader.
    const remoteRes = await inspectSqliteFile('Z:\\shared\\corp.db', {
      knownDrives: SAMPLE_DRIVES,
      prefetchedMeta: {
        exists: true,
        isDirectory: false,
        isBrokenLink: false,
        size: 4096,
        path: 'Z:\\shared\\corp.db',
        name: 'corp.db',
        ext: '.db',
      },
      sqliteLoader: trackingLoader,
    });
    assert.equal(remoteRes.ok, false);
    assert.equal(remoteRes.remoteSkipped, true);
    assert.equal(loaderCalled, false);

    // 2. Non-SQLite binary (.db like Thumbs.db) detected before loading node:sqlite.
    const notSqliteRes = await inspectSqliteFile(fakeDb, { sqliteLoader: trackingLoader });
    assert.equal(notSqliteRes.ok, false);
    assert.equal(notSqliteRes.notSqlite, true);
    assert.equal(loaderCalled, false);

    // 3. Oversized file skipped before reading/opening SQLite.
    const tooLargeRes = await inspectSqliteFile(realHdr, { maxFileBytes: 128, sqliteLoader: trackingLoader });
    assert.equal(tooLargeRes.ok, false);
    assert.equal(tooLargeRes.tooLarge, true);
    assert.equal(loaderCalled, false);

    // 3b. Local symlink resolving to a remote/UNC path is skipped before opening SQLite.
    const symRemoteRes = await inspectSqliteFile(realHdr, {
      knownDrives: SAMPLE_DRIVES,
      realpath: async () => 'Z:\\shared\\linked.sqlite',
      sqliteLoader: trackingLoader,
    });
    assert.equal(symRemoteRes.ok, false);
    assert.equal(symRemoteRes.remoteSkipped, true);
    assert.equal(loaderCalled, false);

    // 4. Header read timeout via runRemoteIo aborts inspectSqliteFile cleanly and closes leaked handle.
    resetRemoteProbeState();
    let leakedClosed = false;
    let unhandledErr = null;
    const onUnhandled = (err) => { unhandledErr = err; };
    process.on('unhandledRejection', onUnhandled);
    const origLstat = fs.promises.lstat;
    const slowRemoteDb = 'Z:\\shared\\slow-header.sqlite';
    try {
      fs.promises.lstat = async (p, ...rest) => {
        if (p === slowRemoteDb) {
          return { isSymbolicLink: () => false };
        }
        return origLstat.call(fs.promises, p, ...rest);
      };
      fs.promises.open = async (p, ...rest) => {
        if (p === slowRemoteDb) {
          await new Promise((r) => setTimeout(r, 120));
          return { close: async () => { leakedClosed = true; } };
        }
        return origOpen.call(fs.promises, p, ...rest);
      };
      const t0 = Date.now();
      const timedHdrRes = await inspectSqliteFile(slowRemoteDb, {
        knownDrives: SAMPLE_DRIVES,
        isRemote: false,
        remoteTimeoutMs: 40,
        realpath: async (p) => p,
        prefetchedMeta: {
          exists: true,
          isDirectory: false,
          isBrokenLink: false,
          size: 4096,
          path: slowRemoteDb,
          name: 'slow-header.sqlite',
          ext: '.sqlite',
        },
        sqliteLoader: trackingLoader,
      });
      const elapsed = Date.now() - t0;
      assert.equal(timedHdrRes.ok, false);
      assert.equal(timedHdrRes.timedOut, true);
      assert.match(timedHdrRes.error, /超时/);
      assert.equal(loaderCalled, false);
      assert.ok(elapsed < 1000, `header read timeout should abort promptly, took ${elapsed}ms`);

      await new Promise((r) => setTimeout(r, 160));
      assert.equal(leakedClosed, true, 'late-resolving FileHandle must be closed after timeout');
      assert.equal(unhandledErr, null, 'timeout cleanup must not leak unhandled rejections');
    } finally {
      process.off('unhandledRejection', onUnhandled);
      fs.promises.lstat = origLstat;
      fs.promises.open = origOpen;
    }
  } finally {
    fs.promises.open = origOpen;
    resetRemoteProbeState();
  }
});

test('inspectSqliteFile handles 64-bit BigInts beyond MAX_SAFE_INTEGER, Infinity REALs, BLOB/NULL, and GENERATED columns', { skip: !hasNodeSqlite }, async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const tmpDir = useTempDir(t, 'win-explorer-sqlite-types-');
  const dbPath = path.join(tmpDir, 'types.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE metrics (
        id INTEGER PRIMARY KEY,
        big_val INTEGER,
        real_val REAL,
        raw_blob BLOB,
        note TEXT
      );
      INSERT INTO metrics VALUES (1, 13384512000123456, 3.14, X'DEADBEEF', 'webkit-ts');
      INSERT INTO metrics VALUES (2, 1890123456789012345, 1e999, NULL, 'snowflake');
      INSERT INTO metrics VALUES (3, -9223372036854775807, -1e999, X'0102', 'neg-i64');
      INSERT INTO metrics VALUES (4, 9007199254740991, 0.0, NULL, 'max-safe');
      INSERT INTO metrics VALUES (5, -9007199254740991, -42.5, NULL, 'min-safe');
      INSERT INTO metrics VALUES (6, 9007199254740992, NULL, NULL, 'unsafe-plus-1');

      CREATE TABLE orders (
        id INTEGER PRIMARY KEY,
        item TEXT NOT NULL,
        price INTEGER NOT NULL,
        qty INTEGER NOT NULL,
        total INTEGER GENERATED ALWAYS AS (price * qty) VIRTUAL,
        summary TEXT GENERATED ALWAYS AS (item || ':' || (price * qty)) STORED
      );
      INSERT INTO orders (id, item, price, qty) VALUES (1, 'apple', 3, 4);
      INSERT INTO orders (id, item, price, qty) VALUES (2, 'book', 25, 2);
    `);
  } finally {
    db.close();
  }

  // 1. 64-bit integer precision + REAL Infinity + BLOB + NULL without ERR_OUT_OF_RANGE.
  const metricsRes = await inspectSqliteFile(dbPath, { table: 'metrics', limit: 20, offset: 0 });
  assert.equal(metricsRes.ok, true, JSON.stringify(metricsRes));
  assert.equal(metricsRes.sqlite.queryError, null);
  assert.equal(metricsRes.sqlite.rows.length, 6);

  // Row 1: Chrome WebKit microsecond timestamp (> MAX_SAFE_INTEGER) -> exact string; BLOB -> formatted tag.
  assert.strictEqual(metricsRes.sqlite.rows[0][0], 1);
  assert.strictEqual(metricsRes.sqlite.rows[0][1], '13384512000123456');
  assert.strictEqual(metricsRes.sqlite.rows[0][2], 3.14);
  assert.strictEqual(metricsRes.sqlite.rows[0][3], '[BLOB 4 B]');
  assert.strictEqual(metricsRes.sqlite.rows[0][4], 'webkit-ts');

  // Row 2: Snowflake ID -> exact string; 1e999 -> 'Infinity'; NULL -> null.
  assert.strictEqual(metricsRes.sqlite.rows[1][1], '1890123456789012345');
  assert.strictEqual(metricsRes.sqlite.rows[1][2], 'Infinity');
  assert.strictEqual(metricsRes.sqlite.rows[1][3], null);

  // Row 3: Negative 64-bit int -> exact string; -1e999 -> '-Infinity'.
  assert.strictEqual(metricsRes.sqlite.rows[2][1], '-9223372036854775807');
  assert.strictEqual(metricsRes.sqlite.rows[2][2], '-Infinity');
  assert.strictEqual(metricsRes.sqlite.rows[2][3], '[BLOB 2 B]');

  // Rows 4-5: Exact safe integer boundaries stay JS numbers.
  assert.strictEqual(typeof metricsRes.sqlite.rows[3][1], 'number');
  assert.strictEqual(metricsRes.sqlite.rows[3][1], Number.MAX_SAFE_INTEGER);
  assert.strictEqual(typeof metricsRes.sqlite.rows[4][1], 'number');
  assert.strictEqual(metricsRes.sqlite.rows[4][1], Number.MIN_SAFE_INTEGER);

  // Row 6: MAX_SAFE_INTEGER + 1 stays exact decimal string.
  assert.strictEqual(metricsRes.sqlite.rows[5][1], '9007199254740992');
  assert.strictEqual(metricsRes.sqlite.rows[5][2], null);

  // 2. GENERATED ALWAYS AS (...) VIRTUAL & STORED columns appear in columns and rows.
  const ordersRes = await inspectSqliteFile(dbPath, { table: 'orders', limit: 10, offset: 0 });
  assert.equal(ordersRes.ok, true, JSON.stringify(ordersRes));
  assert.equal(ordersRes.sqlite.queryError, null);
  assert.deepEqual(
    ordersRes.sqlite.columns.map((c) => c.name),
    ['id', 'item', 'price', 'qty', 'total', 'summary']
  );
  assert.deepEqual(ordersRes.sqlite.rows, [
    [1, 'apple', 3, 4, 12, 'apple:12'],
    [2, 'book', 25, 2, 50, 'book:50'],
  ]);
});

test('inspect_sqlite_file tool is app-only and handles real DBs and graceful fallbacks through tool harness', { skip: !hasNodeSqlite }, async (t) => {
  const toolDef = TOOLS.find((tool) => tool.name === 'inspect_sqlite_file');
  assert.ok(toolDef, 'inspect_sqlite_file should be registered in TOOLS');
  assert.deepEqual(toolDef._meta?.ui?.visibility, ['app']);

  const tmpDir = useTempDir(t, 'win-explorer-sqlite-tool-');
  const dbPath = path.join(tmpDir, 'data.sqlite');
  const fakeDb = path.join(tmpDir, 'Thumbs.db');
  await createSampleDb(dbPath);
  fs.writeFileSync(fakeDb, 'not a sqlite file at all');

  const harness = createToolHarness(tmpDir);
  const okRes = await harness.handle('inspect_sqlite_file', { path: dbPath, table: 'users', limit: 2, offset: 0 });
  assert.equal(okRes.isError, undefined);
  assert.equal(okRes.structuredContent.ok, true);
  assert.equal(okRes.structuredContent.fallback, null);
  assert.equal(okRes.structuredContent.sqlite.activeTable, 'users');
  assert.equal(okRes.structuredContent.sqlite.rows.length, 2);
  assert.equal(okRes.structuredContent.sqlite.hasMore, true);

  const notSqliteRes = await harness.handle('inspect_sqlite_file', { path: fakeDb });
  assert.equal(notSqliteRes.isError, undefined);
  assert.equal(notSqliteRes.structuredContent.ok, true);
  assert.equal(notSqliteRes.structuredContent.sqlite, null);
  assert.equal(notSqliteRes.structuredContent.fallback.code, 'not_sqlite');

  const dirRes = await harness.handle('inspect_sqlite_file', { path: tmpDir });
  assert.equal(dirRes.isError, true);
});

test('browser app.html Quick Look renders SQLite tables, switches tables, paginates, and toggles schema SQL', async () => {
  const browserTarget = TARGETS.find((t) => t.name === 'browser');
  const env = createPageSandbox(browserTarget, { loadScripts: false, strictIds: true });
  env.loadBuiltHtml(browserTarget.outPath);

  const initMsg = env.posted.find((m) => m.method === 'ui/initialize');
  assert.ok(initMsg);
  reply(env, initMsg.id, { hostCapabilities: { updateModelContext: {} }, hostContext: { theme: 'dark' } });
  await flush();

  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\db',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'db', path: 'D:\\db' }],
      entries: [
        { name: 'app.sqlite', path: 'D:\\db\\app.sqlite', ext: '.sqlite', size: 8192, mtimeMs: 1700000000000, isDirectory: false },
        { name: 'legacy.db', path: 'D:\\db\\legacy.db', ext: '.db', size: 1024, mtimeMs: 1700000000000, isDirectory: false },
      ],
      totalCount: 2,
      truncated: false,
    },
    roots: [{ label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘' }],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  await flush();

  const doc = env.sandbox.document;
  const listContainer = env.elements.get('list-container');
  const qlBody = env.elements.get('ql-body');
  const rows = listContainer.querySelectorAll('.file-row');
  assert.equal(rows.length, 2);

  // Open Quick Look on app.sqlite.
  rows[0].dispatchEvent({ type: 'click', shiftKey: false, ctrlKey: false, metaKey: false });
  env.emitWindowEvent('keydown', { key: ' ', target: doc.body });
  await flush();

  const req1 = env.posted.find(
    (m) => m.method === 'tools/call' && m.params?.name === 'inspect_sqlite_file' && m.params?.arguments?.path === 'D:\\db\\app.sqlite'
  );
  assert.ok(req1);
  reply(env, req1.id, {
    structuredContent: {
      ok: true,
      meta: { name: 'app.sqlite', path: 'D:\\db\\app.sqlite', ext: '.sqlite', size: 8192, mtimeMs: 1700000000000, isDirectory: false },
      fallback: null,
      sqlite: {
        tables: [
          { name: 'users', type: 'table', sql: 'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)' },
          { name: 'logs', type: 'table', sql: 'CREATE TABLE logs (id INTEGER PRIMARY KEY, msg TEXT)' },
        ],
        tablesTruncated: false,
        activeTable: 'users',
        columns: [
          { name: 'id', type: 'INTEGER', pk: true, notnull: false },
          { name: 'name', type: 'TEXT', pk: false, notnull: true },
        ],
        rows: [[1, 'Alice'], [2, null]],
        hasMore: true,
        offset: 0,
        limit: 50,
        schemaSql: 'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)',
      },
    },
  });
  await flush();

  assert.ok(qlBody.querySelector('.ql-sqlite-table'));
  assert.equal(qlBody.querySelectorAll('.ql-sqlite-table tbody tr').length, 2);
  assert.ok(qlBody.querySelector('.ql-sqlite-null'));

  // Toggle schema SQL visibility.
  const schemaPre = qlBody.querySelector('.ql-sqlite-schema');
  assert.equal(schemaPre.style.display, 'none');
  const schemaBtn = qlBody.querySelectorAll('.ql-sqlite-btn').find((b) => b.textContent === '建表 SQL');
  schemaBtn.dispatchEvent({ type: 'click' });
  assert.equal(schemaPre.style.display, 'block');

  // Click Next Page -> requests offset: 50.
  const nextBtn = qlBody.querySelector('.ql-sqlite-next');
  assert.equal(nextBtn.disabled, false);
  nextBtn.dispatchEvent({ type: 'click' });
  await flush();
  const req2 = env.posted.find(
    (m) => m.method === 'tools/call' && m.params?.name === 'inspect_sqlite_file' && m.params?.arguments?.offset === 50
  );
  assert.ok(req2, 'Clicking Next Page should request offset 50');

  // Switch table via <select>.
  const sel = qlBody.querySelector('.ql-sqlite-select');
  sel.value = 'logs';
  sel.dispatchEvent({ type: 'change' });
  await flush();
  const req3 = env.posted.find(
    (m) => m.method === 'tools/call' && m.params?.name === 'inspect_sqlite_file' && m.params?.arguments?.table === 'logs'
  );
  assert.ok(req3, 'Changing select should request table logs');

  // Simulate broken view / RPC failure when switching tables: toolbar <select> must remain intact!
  reply(env, req3.id, {
    isError: true,
    content: [{ type: 'text', text: '查询损坏视图失败：no such table' }],
  });
  await flush();
  const keptSel = qlBody.querySelector('.ql-sqlite-select');
  assert.ok(keptSel, 'Table selector toolbar must stay rendered after a broken view error');
  assert.ok(qlBody.querySelector('.ql-sqlite-query-error'), 'Error message must appear inside table area');
  assert.equal(qlBody.querySelector('.ql-sqlite-schema').style.display, 'none', 'Old schema panel must be hidden on table error');
  const resetSchemaBtn = qlBody.querySelector('.ql-sqlite-schema-btn');
  assert.equal(resetSchemaBtn.textContent, '建表 SQL');
  assert.equal(resetSchemaBtn.getAttribute('aria-pressed'), 'false');
  assert.equal(qlBody.querySelector('.ql-sqlite-prev').disabled, true, 'Prev button disabled at offset 0');

  // User can immediately switch back to healthy table 'users' from the preserved <select>.
  keptSel.value = 'users';
  keptSel.dispatchEvent({ type: 'change' });
  await flush();
  const reqRecover = env.posted.filter(
    (m) => m.method === 'tools/call' && m.params?.name === 'inspect_sqlite_file' && m.params?.arguments?.table === 'users'
  );
  assert.ok(reqRecover.length >= 1, 'User must be able to recover by switching to another table');

  // Close and open legacy.db with Node 20 fallback notice.
  env.elements.get('btn-ql-close').dispatchEvent({ type: 'click' });
  await flush();
  rows[1].dispatchEvent({ type: 'click', shiftKey: false, ctrlKey: false, metaKey: false });
  env.emitWindowEvent('keydown', { key: ' ', target: doc.body });
  await flush();
  const req4 = env.posted.find(
    (m) => m.method === 'tools/call' && m.params?.name === 'inspect_sqlite_file' && m.params?.arguments?.path === 'D:\\db\\legacy.db'
  );
  assert.ok(req4);
  reply(env, req4.id, {
    structuredContent: {
      ok: true,
      meta: { name: 'legacy.db', path: 'D:\\db\\legacy.db', ext: '.db', size: 1024, isDirectory: false },
      sqlite: null,
      fallback: { code: 'unsupported_node', message: '当前 Node.js 版本（v20.19.0）暂不支持内置 node:sqlite（需 Node >= 22.5）' },
    },
  });
  await flush();
  const fallbackEl = qlBody.querySelector('.ql-sqlite-fallback');
  assert.ok(fallbackEl);
  assert.equal(fallbackEl.dataset.fallbackCode, 'unsupported_node');
  assert.match(fallbackEl.textContent, /Node >= 22\.5/);
});

test('local symlink realpath timeout does not poison the local drive negative cache', async (t) => {
  const tmpDir = useTempDir(t, 'win-explorer-sqlite-nocache-');
  const dbPath = path.join(tmpDir, 'link.sqlite');
  const siblingPath = path.join(tmpDir, 'sibling.txt');
  fs.writeFileSync(dbPath, Buffer.from('SQLite format 3\0' + '\0'.repeat(96)));
  fs.writeFileSync(siblingPath, 'ok');
  t.after(() => resetRemoteProbeState());
  resetRemoteProbeState();
  const timedOut = await inspectSqliteFile(dbPath, {
    knownDrives: SAMPLE_DRIVES,
    isRemote: false,
    realpathTimeoutMs: 40,
    realpath: async () => {
      await new Promise((r) => setTimeout(r, 150));
      return '\\\\offline-server\\share\\target.sqlite';
    },
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.timedOut, true);

  // A subsequent normal IO on the exact same local drive must NOT fail immediately from drive negative cache.
  const probe = await runRemoteIo(siblingPath, 1000, async () => 'local-drive-healthy');
  assert.notEqual(probe, TIMEOUT_SENTINEL, 'Local drive must not be poisoned by symlink probe timeout');
  assert.equal(probe, 'local-drive-healthy');
});
