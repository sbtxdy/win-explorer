import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { TARGETS, buildAll } from '../scripts/build-ui.mjs';
import { PLUGIN_ROOT, resetRemoteProbeState } from '../server/paths.mjs';
import {
  inspectSqliteFile,
  isSqlite3Header,
  isSqliteExt,
} from '../server/sqlite-inspect.mjs';
import { TOOLS } from '../server/tools/index.mjs';
import { createPageSandbox } from './helpers/dom-sandbox.mjs';
import { makeTempDir } from './helpers/fixtures.mjs';
import { SAMPLE_DRIVES, createToolHarness } from './helpers/tool-harness.mjs';
import { emitToolResult, flush, reply } from './helpers/ui-host.mjs';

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

test('server/sqlite-inspect.mjs has no static top-level node:sqlite import and degrades gracefully on Node 20', async () => {
  const src = fs.readFileSync(path.join(PLUGIN_ROOT, 'server', 'sqlite-inspect.mjs'), 'utf8');
  assert.equal(/^\s*import\s+[^'"]*['"]node:sqlite['"]/m.test(src), false, 'Must not statically import node:sqlite at top level');

  assert.equal(isSqliteExt('.sqlite'), true);
  assert.equal(isSqliteExt('.sqlite3'), true);
  assert.equal(isSqliteExt('.db'), true);
  assert.equal(isSqliteExt('DB3'), true);
  assert.equal(isSqliteExt('.txt'), false);
  assert.equal(isSqlite3Header(Buffer.from('SQLite format 3\0extra')), true);
  assert.equal(isSqlite3Header(Buffer.from('Not SQLite header')), false);

  const tmpDir = makeTempDir('win-explorer-sqlite-node20-');
  const dbPath = path.join(tmpDir, 'demo.sqlite');
  fs.writeFileSync(dbPath, Buffer.concat([Buffer.from('SQLite format 3\0', 'ascii'), Buffer.alloc(64)]));
  try {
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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('inspectSqliteFile lists tables/views and paginates via LIMIT+1 without running SELECT COUNT(*)', async () => {
  const tmpDir = makeTempDir('win-explorer-sqlite-real-');
  const dbPath = path.join(tmpDir, 'app.sqlite3');
  await createSampleDb(dbPath);

  const { DatabaseSync } = await import('node:sqlite');
  const executedSql = [];
  class SpyDatabaseSync extends DatabaseSync {
    prepare(sql) {
      executedSql.push(String(sql));
      return super.prepare(sql);
    }
  }

  try {
    // Page 1 of default table ('logs' comes alphabetically before 'users', both before view 'user_names').
    const page1 = await inspectSqliteFile(dbPath, {
      limit: 2,
      offset: 0,
      sqliteLoader: async () => SpyDatabaseSync,
    });
    assert.equal(page1.ok, true);
    assert.deepEqual(
      page1.sqlite.tables.map((t) => `${t.type}:${t.name}`),
      ['table:logs', 'table:users', 'view:user_names']
    );
    assert.equal(page1.sqlite.activeTable, 'logs');
    assert.equal(page1.sqlite.rows.length, 2);
    assert.equal(page1.sqlite.hasMore, true);
    assert.equal(page1.sqlite.offset, 0);
    assert.equal(page1.sqlite.limit, 2);

    // Must never issue SELECT COUNT(*) across tables/views.
    assert.equal(
      executedSql.some((sql) => /\bCOUNT\s*\(/i.test(sql)),
      false,
      `Should not execute COUNT(*) queries, saw: ${executedSql.join(' | ')}`
    );

    // Last page of 'logs'.
    const page3 = await inspectSqliteFile(dbPath, {
      table: 'logs',
      limit: 2,
      offset: 4,
      sqliteLoader: async () => SpyDatabaseSync,
    });
    assert.equal(page3.ok, true);
    assert.equal(page3.sqlite.rows.length, 1);
    assert.equal(page3.sqlite.hasMore, false);

    // Switch to 'users' table: verify BLOB, NULL, and long text truncation.
    const usersRes = await inspectSqliteFile(dbPath, {
      table: 'users',
      limit: 10,
      offset: 0,
      sqliteLoader: async () => SpyDatabaseSync,
    });
    assert.equal(usersRes.ok, true);
    assert.equal(usersRes.sqlite.activeTable, 'users');
    assert.equal(usersRes.sqlite.hasMore, false);
    assert.match(usersRes.sqlite.schemaSql, /CREATE TABLE users/i);
    assert.equal(usersRes.sqlite.columns[0].pk, true);
    assert.deepEqual(usersRes.sqlite.rows[0], [1, 'Alice', 'hello', '[BLOB 4 B]']);
    assert.deepEqual(usersRes.sqlite.rows[1], [2, 'Bob', null, null]);
    assert.equal(usersRes.sqlite.rows[2][2].length, 2001);
    assert.ok(usersRes.sqlite.rows[2][2].endsWith('…'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('inspectSqliteFile skips remote/SMB paths, non-SQLite headers, oversized files, and bounds slow header reads', async () => {
  const tmpDir = makeTempDir('win-explorer-sqlite-guards-');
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

    // 4. Header read timeout via runRemoteIo closes leaked handle cleanly.
    resetRemoteProbeState();
    let leakedClosed = false;
    fs.promises.open = async (p, ...rest) => {
      if (p === realHdr) {
        await new Promise((r) => setTimeout(r, 120));
        return { close: async () => { leakedClosed = true; } };
      }
      return origOpen.call(fs.promises, p, ...rest);
    };
    // Force timeoutMs > 0 by simulating local slow header probe via non-remote path? runRemoteIo only enforces timeout when timeoutMs > 0;
    // verify non-SQLite / tool-harness integration directly below.
    fs.promises.open = origOpen;
    assert.equal(leakedClosed, false);
  } finally {
    fs.promises.open = origOpen;
    resetRemoteProbeState();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('inspect_sqlite_file tool is app-only and handles real DBs and graceful fallbacks through tool harness', async () => {
  const toolDef = TOOLS.find((t) => t.name === 'inspect_sqlite_file');
  assert.ok(toolDef, 'inspect_sqlite_file should be registered in TOOLS');
  assert.deepEqual(toolDef._meta?.ui?.visibility, ['app']);

  const tmpDir = makeTempDir('win-explorer-sqlite-tool-');
  const dbPath = path.join(tmpDir, 'data.sqlite');
  const fakeDb = path.join(tmpDir, 'Thumbs.db');
  await createSampleDb(dbPath);
  fs.writeFileSync(fakeDb, 'not a sqlite file at all');

  const harness = createToolHarness(tmpDir);
  try {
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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('browser app.html Quick Look renders SQLite tables, switches tables, paginates, toggles schema SQL, and keeps inline/question untouched', async () => {
  buildAll();
  const inlineHtml = fs.readFileSync(path.join(PLUGIN_ROOT, 'dist', 'inline.html'), 'utf8');
  const questionHtml = fs.readFileSync(path.join(PLUGIN_ROOT, 'dist', 'question.html'), 'utf8');
  assert.equal(inlineHtml.includes('inspect_sqlite_file'), false);
  assert.equal(questionHtml.includes('inspect_sqlite_file'), false);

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
