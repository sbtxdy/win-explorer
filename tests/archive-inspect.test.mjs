import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import {
  SYSTEM_TAR_EXE,
  decodeTarText,
  escapeBsdtarPattern,
  listArchiveFile,
  normalizeEntryPath,
  parseTarListOutput,
  readArchiveEntryFile,
  validateEntryPathForExtract,
} from '../server/archive-inspect.mjs';
import { PLUGIN_ROOT, resetRemoteProbeState } from '../server/paths.mjs';
import { TOOLS } from '../server/tools/index.mjs';
import { makeTempDir, ONE_PX_PNG, useTempDir } from './helpers/fixtures.mjs';
import { createToolHarness, SAMPLE_DRIVES } from './helpers/tool-harness.mjs';
import { createPageSandbox } from './helpers/dom-sandbox.mjs';
import { answerInitialize, emitToolResult, flush, getTarget, reply } from './helpers/ui-host.mjs';

// ---------------------------------------------------------------------------
// In-memory ZIP / TAR builders (zero external deps).
// ---------------------------------------------------------------------------

// entries: [{ name, data: Buffer|string, method: 0|8, encrypted?: boolean,
//             spoofedSize?: number, isDirectory?: boolean }]
function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const isDir = Boolean(entry.isDirectory) || entry.name.endsWith('/');
    const rawData = isDir ? Buffer.alloc(0) : Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data || '', 'utf8');
    const method = isDir ? 0 : entry.method === 8 ? 8 : 0;
    const stored = isDir ? Buffer.alloc(0) : method === 8 ? zlib.deflateRawSync(rawData) : rawData;
    // Declared (central-directory) uncompressed size; may be spoofed to simulate a zip bomb.
    const declaredSize = typeof entry.spoofedSize === 'number' ? entry.spoofedSize : rawData.length;
    const flags = 0x0800 | (entry.encrypted ? 0x0001 : 0);
    const dosTime = 0;
    const dosDate = 0x21; // 1980-01-01

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(entry.encrypted ? stored.length + 12 : stored.length, 18); // crc field unused by parser
    lfh.writeUInt32LE(stored.length, 18 + 0); // placeholder overwritten below
    lfh.writeUInt32LE(stored.length, 18);
    lfh.writeUInt32LE(rawData.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    // CRC32 position: offset 14..18 in local header; parser ignores it.
    lfh.writeUInt32LE(0, 14);
    // Compressed/uncompressed sizes in local header at 18 / 22.
    lfh.writeUInt32LE(stored.length, 18);
    lfh.writeUInt32LE(rawData.length, 22);
    locals.push(lfh, nameBuf, stored);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(0, 16); // crc
    cdh.writeUInt32LE(stored.length, 20);
    cdh.writeUInt32LE(declaredSize, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([cdh, nameBuf]));

    offset += lfh.length + nameBuf.length + stored.length;
  }

  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, cdBuf, eocd]);
}

// ---------------------------------------------------------------------------
// TAR (ustar) builder with PAX long-path support.
// ---------------------------------------------------------------------------

function tarHeader({ name, size, isDirectory = false, typeFlag = null, linkName = '' }) {
  const buf = Buffer.alloc(512);
  const writeStr = (str, offset, length) => {
    const b = Buffer.from(String(str), 'utf8');
    b.copy(buf, offset, 0, Math.min(b.length, length));
  };
  // ustar has a 100-byte name limit; use the 155-byte prefix field split when needed.
  writeStr(name, 0, 100);
  writeStr('0000644\0', 100, 8);
  writeStr('0000000\0', 108, 8);
  writeStr('0000000\0', 116, 8);
  writeStr(`${size.toString(8).padStart(11, '0')}\0`, 124, 12);
  writeStr('00000000000\0', 136, 12);
  writeStr('        ', 148, 8); // checksum placeholder
  buf[156] = typeFlag ? typeFlag.charCodeAt(0) : (isDirectory ? 0x35 /* '5' */ : 0x30 /* '0' */);
  if (linkName) writeStr(linkName, 157, 100);
  writeStr('ustar\0', 257, 6);
  writeStr('00', 263, 2);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += buf[i];
  writeStr(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  return buf;
}

function pad512(buf) {
  const rem = buf.length % 512;
  return rem === 0 ? buf : Buffer.concat([buf, Buffer.alloc(512 - rem)]);
}

// entries: [{ name, data: Buffer|string, isDirectory?: boolean, paxPath?: string,
//             typeFlag?: string, linkName?: string, paxLinkPath?: string }]
function buildTar(entries) {
  const chunks = [];
  for (const entry of entries) {
    const isDir = Boolean(entry.isDirectory);
    const isLink = entry.typeFlag === '1' || entry.typeFlag === '2';
    const data = isDir || isLink ? Buffer.alloc(0) : Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data || '', 'utf8');

    // PAX extended header 'x' carrying >100-byte path or linkpath.
    if (entry.paxPath || entry.paxLinkPath) {
      const paxRecords = [];
      const addPax = (key, val) => {
        const record = ` ${key}=${val}\n`;
        const recordBytes = Buffer.byteLength(record, 'utf8');
        let len = String(recordBytes).length + recordBytes;
        if (String(len).length + recordBytes !== len) len = String(len).length + recordBytes;
        paxRecords.push(`${len}${record}`);
      };
      if (entry.paxPath) addPax('path', entry.paxPath);
      if (entry.paxLinkPath) addPax('linkpath', entry.paxLinkPath);
      const paxBody = Buffer.from(paxRecords.join(''), 'utf8');
      chunks.push(tarHeader({ name: 'PaxHeader', size: paxBody.length, typeFlag: 'x' }), pad512(paxBody));
    }

    const headerName = entry.paxPath ? entry.paxPath.slice(0, 100) : entry.name;
    const headerLinkName = entry.paxLinkPath ? entry.paxLinkPath.slice(0, 100) : (entry.linkName || '');
    chunks.push(
      tarHeader({
        name: headerName,
        size: data.length,
        isDirectory: isDir,
        typeFlag: entry.typeFlag || null,
        linkName: headerLinkName,
      }),
      pad512(data)
    );
  }
  // Two zero blocks end-of-archive.
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}

// ---------------------------------------------------------------------------
// 1) ZIP listing & on-demand extraction.
// ---------------------------------------------------------------------------

const UTF8_TEXT = '第一行 hello\n第二行 world\n第三行 end';
const BINARY_DATA = Buffer.from([0x00, 0x01, 0x02, 0x00, 0xff, 0x00, 0x41]);

function writeZip(dir, name, entries) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, buildZip(entries));
  return p;
}

test('listArchiveFile reports exact ZIP entry metadata for Stored/Deflate/nested/UTF-8/image/binary/encrypted', async (t) => {
  const tmpDir = useTempDir(t);
  const zipPath = writeZip(tmpDir, 'bundle.zip', [
    { name: 'docs/readme.txt', data: UTF8_TEXT, method: 0 },
    { name: 'docs/notes.txt', data: 'deflate payload 压缩', method: 8 },
    { name: 'nested/deep/inner.txt', data: 'inner', method: 8 },
    { name: 'assets/icon.png', data: ONE_PX_PNG, method: 0 },
    { name: 'data/blob.bin', data: BINARY_DATA, method: 0 },
    { name: 'secret.txt', data: 'locked', method: 0, encrypted: true },
    { name: 'docs/', data: '', method: 0, isDirectory: true },
  ]);

  const res = await listArchiveFile(zipPath);
  assert.equal(res.ok, true);
  assert.equal(res.format, 'zip');
  assert.equal(res.formatLabel, 'ZIP');
  assert.equal(res.canExtract, true);
  assert.equal(res.truncated, false);
  assert.equal(res.totalEntries, 7);
  assert.equal(res.entries.length, 7);

  const byPath = new Map(res.entries.map((e) => [e.entryPath, e]));
  for (const p of ['docs/readme.txt', 'docs/notes.txt', 'nested/deep/inner.txt', 'assets/icon.png', 'data/blob.bin', 'secret.txt', 'docs/']) {
    assert.ok(byPath.has(p), `missing entry ${p}`);
  }

  const readme = byPath.get('docs/readme.txt');
  assert.equal(readme.name, 'readme.txt');
  assert.equal(readme.isDirectory, false);
  assert.equal(readme.method, 0);
  assert.equal(readme.encrypted, false);
  assert.equal(readme.size, Buffer.byteLength(UTF8_TEXT));

  const notes = byPath.get('docs/notes.txt');
  assert.equal(notes.method, 8);
  assert.equal(notes.size, Buffer.byteLength('deflate payload 压缩'));
  assert.ok(notes.compressedSize > 0);

  assert.equal(byPath.get('nested/deep/inner.txt').name, 'inner.txt');
  assert.equal(byPath.get('assets/icon.png').size, ONE_PX_PNG.length);
  assert.equal(byPath.get('data/blob.bin').size, BINARY_DATA.length);
  assert.equal(byPath.get('secret.txt').encrypted, true);
  assert.equal(byPath.get('docs/').isDirectory, true);
  assert.ok(byPath.get('docs/').name.length > 0);
});

test('readArchiveEntryFile extracts UTF-8 text (Stored + Deflate), PNG image, and detects binary entries', async (t) => {
  const tmpDir = useTempDir(t);
  const zipPath = writeZip(tmpDir, 'bundle.zip', [
    { name: 'stored.txt', data: UTF8_TEXT, method: 0 },
    { name: 'deflated.txt', data: UTF8_TEXT, method: 8 },
    { name: 'assets/icon.png', data: ONE_PX_PNG, method: 0 },
    { name: 'data/blob.bin', data: BINARY_DATA, method: 0 },
  ]);

  const stored = await readArchiveEntryFile(zipPath, 'stored.txt');
  assert.equal(stored.ok, true);
  assert.equal(stored.kind, 'text');
  assert.equal(stored.text, UTF8_TEXT);
  assert.equal(stored.lineCount, 3);

  const deflated = await readArchiveEntryFile(zipPath, 'deflated.txt');
  assert.equal(deflated.ok, true);
  assert.equal(deflated.kind, 'text');
  assert.equal(deflated.text, UTF8_TEXT);
  assert.equal(deflated.lineCount, 3);

  const image = await readArchiveEntryFile(zipPath, 'assets/icon.png');
  assert.equal(image.ok, true);
  assert.equal(image.kind, 'image');
  assert.equal(image.dataUrl, `data:image/png;base64,${ONE_PX_PNG.toString('base64')}`);

  const bin = await readArchiveEntryFile(zipPath, 'data/blob.bin');
  assert.equal(bin.ok, true);
  assert.equal(bin.kind, 'binary');
  assert.equal(typeof bin.reason, 'string');
  assert.ok(bin.reason.length > 0);
});

test('readArchiveEntryFile rejects encrypted, oversized (including spoofed zip bomb), missing, and directory entries', async (t) => {
  const tmpDir = useTempDir(t);
  // Build a real zip bomb: highly compressible payload whose central-directory size is spoofed small.
  const bombPayload = Buffer.alloc(3 * 1024 * 1024, 0x41); // 3 MiB of 'A' -> tiny when deflated
  const zipPath = writeZip(tmpDir, 'bundle.zip', [
    { name: 'secret.txt', data: 'locked', method: 0, encrypted: true },
    { name: 'big-declared.txt', data: 'x'.repeat(64 * 1024), method: 0 },
    { name: 'bomb.txt', data: bombPayload, method: 8, spoofedSize: 128 },
    { name: 'folder/', data: '', method: 0, isDirectory: true },
  ]);

  const enc = await readArchiveEntryFile(zipPath, 'secret.txt');
  assert.equal(enc.ok, false);
  assert.match(String(enc.error), /加密/);

  const big = await readArchiveEntryFile(zipPath, 'big-declared.txt', { maxOutBytes: 1024 });
  assert.equal(big.ok, false);
  assert.match(String(big.error), /过大/);

  // Declared size 128 < maxOutBytes(64KiB) so declared-size guard passes, but inflated output exceeds it.
  const bomb = await readArchiveEntryFile(zipPath, 'bomb.txt', { maxOutBytes: 64 * 1024 });
  assert.equal(bomb.ok, false);
  assert.match(String(bomb.error), /过大/);

  const missing = await readArchiveEntryFile(zipPath, 'nope/missing.txt');
  assert.equal(missing.ok, false);
  assert.ok(typeof missing.error === 'string' && missing.error.length > 0);

  const dirEntry = await readArchiveEntryFile(zipPath, 'folder/');
  assert.equal(dirEntry.ok, false);
  assert.ok(typeof dirEntry.error === 'string' && dirEntry.error.length > 0);
});

// ---------------------------------------------------------------------------
// 2) TAR & TAR.GZ streaming listing & extraction.
// ---------------------------------------------------------------------------

test('listArchiveFile/readArchiveEntryFile handle .tar and .tar.gz (incl. PAX long path, PNG) accurately', async (t) => {
  const tmpDir = useTempDir(t);
  const longPath = `very/deeply/nested/directory/structure/that/exceeds/one/hundred/characters/in/total/${'x'.repeat(
    80
  )}/long-name.txt`;
  assert.ok(longPath.length > 100, 'PAX path must exceed 100 bytes');

  const entries = [
    { name: 'docs/readme.txt', data: UTF8_TEXT },
    { name: 'assets/icon.png', data: ONE_PX_PNG },
    { name: 'bin/blob.bin', data: BINARY_DATA },
    { name: 'placeholder', data: 'pax-long-path-content\n', paxPath: longPath },
  ];

  const tarBuf = buildTar(entries);
  const tarPath = path.join(tmpDir, 'bundle.tar');
  fs.writeFileSync(tarPath, tarBuf);
  const tarGzPath = path.join(tmpDir, 'bundle.tar.gz');
  fs.writeFileSync(tarGzPath, zlib.gzipSync(tarBuf));

  const tarList = await listArchiveFile(tarPath);
  assert.equal(tarList.ok, true);
  assert.equal(tarList.format, 'tar');
  assert.equal(tarList.formatLabel, 'TAR');
  assert.equal(tarList.canExtract, true);
  const tarPaths = tarList.entries.map((e) => e.entryPath);
  assert.ok(tarPaths.includes('docs/readme.txt'));
  assert.ok(tarPaths.includes('assets/icon.png'));
  assert.ok(tarPaths.includes(longPath), 'PAX long path entry must be listed');

  const gzList = await listArchiveFile(tarGzPath);
  assert.equal(gzList.ok, true);
  assert.equal(gzList.format, 'tar.gz', '.tar.gz must NOT be reported as gzip');
  assert.equal(gzList.formatLabel, 'TAR.GZ');
  assert.equal(gzList.canExtract, true);

  for (const p of [tarPath, tarGzPath]) {
    const readme = await readArchiveEntryFile(p, 'docs/readme.txt');
    assert.equal(readme.ok, true, `${p} readme`);
    assert.equal(readme.kind, 'text');
    assert.equal(readme.text, UTF8_TEXT);
    assert.equal(readme.lineCount, 3);

    const icon = await readArchiveEntryFile(p, 'assets/icon.png');
    assert.equal(icon.ok, true, `${p} icon`);
    assert.equal(icon.kind, 'image');
    assert.equal(icon.dataUrl, `data:image/png;base64,${ONE_PX_PNG.toString('base64')}`);

    const long = await readArchiveEntryFile(p, longPath);
    assert.equal(long.ok, true, `${p} long path`);
    assert.equal(long.kind, 'text');
    assert.equal(long.text, 'pax-long-path-content\n');
  }
});

// ---------------------------------------------------------------------------
// 3) Unknown format & input validation.
// ---------------------------------------------------------------------------

test('unknown .bin content, missing paths, directories, empty/dangerous entryPaths are rejected cleanly', async (t) => {
  const tmpDir = useTempDir(t);
  const binPath = path.join(tmpDir, 'mystery.bin');
  fs.writeFileSync(binPath, Buffer.from('this is definitely not a zip or tar archive'));
  const zipPath = writeZip(tmpDir, 'bundle.zip', [{ name: 'a.txt', data: 'a', method: 0 }]);

  const unknown = await listArchiveFile(binPath);
  assert.equal(unknown.ok, true);
  assert.equal(unknown.format, 'unknown');
  assert.equal(unknown.unsupported, true);
  assert.equal(unknown.canExtract, false);

  const unknownRead = await readArchiveEntryFile(binPath, 'a.txt');
  assert.equal(unknownRead.ok, false);

  // Missing file.
  const missing = await listArchiveFile(path.join(tmpDir, 'does-not-exist.zip'));
  assert.equal(missing.ok, false);

  // Directory path.
  const dirRes = await listArchiveFile(tmpDir);
  assert.equal(dirRes.ok, false);

  // Empty / whitespace entryPath.
  for (const bad of ['', '   ']) {
    const r = await readArchiveEntryFile(zipPath, bad);
    assert.equal(r.ok, false, `empty entryPath ${JSON.stringify(bad)} must fail`);
  }

  // Dangerous entryPaths must be rejected without touching the filesystem outside the archive.
  for (const bad of ['-rf', '../evil', 'a\0b']) {
    const r = await readArchiveEntryFile(zipPath, bad);
    assert.equal(r.ok, false, `dangerous entryPath ${JSON.stringify(bad)} must fail`);
    assert.ok(typeof r.error === 'string');
  }
});

// ---------------------------------------------------------------------------
// 4) Remote IO timeout protection.
// ---------------------------------------------------------------------------

test('listArchiveFile/readArchiveEntryFile respect runRemoteIo timeout on network paths', async () => {
  const tmpDir = makeTempDir();
  const originalOpen = fs.promises.open;
  try {
    const zipPath = writeZip(tmpDir, 'local.zip', [{ name: 'a.txt', data: 'a', method: 0 }]);
    const slowPath = 'Z:\\slow.zip';

    // Every open of the network path hangs well past remoteTimeoutMs.
    fs.promises.open = function patchedOpen(p, ...rest) {
      if (typeof p === 'string' && p.toLowerCase().startsWith('z:\\')) {
        return new Promise(() => {}); // never resolves -> must be cut off by runRemoteIo
      }
      return originalOpen.call(fs.promises, p, ...rest);
    };

    const prefetchedMeta = {
      name: 'slow.zip',
      path: slowPath,
      exists: true,
      isDirectory: false,
      isBrokenLink: false,
      size: 1024,
      ext: '.zip',
    };

    const listRes = await listArchiveFile(slowPath, {
      knownDrives: SAMPLE_DRIVES,
      remoteTimeoutMs: 50,
      prefetchedMeta,
    });
    assert.equal(listRes.ok, false);
    assert.equal(listRes.timedOut, true);

    const readRes = await readArchiveEntryFile(slowPath, 'a.txt', {
      knownDrives: SAMPLE_DRIVES,
      remoteTimeoutMs: 50,
      prefetchedMeta,
    });
    assert.equal(readRes.ok, false);
    assert.equal(readRes.timedOut, true);

    // Local path still works with the same options (patch only affects Z:\).
    const localRes = await listArchiveFile(zipPath, { knownDrives: SAMPLE_DRIVES, remoteTimeoutMs: 50 });
    assert.equal(localRes.ok, true);
    assert.equal(localRes.format, 'zip');
  } finally {
    fs.promises.open = originalOpen;
    resetRemoteProbeState();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5) MCP tool wiring & visibility.
// ---------------------------------------------------------------------------

test('TOOLS exposes list_archive_entries and read_archive_entry with app-only UI visibility', () => {
  for (const name of ['list_archive_entries', 'read_archive_entry']) {
    const tool = TOOLS.find((t) => t.name === name);
    assert.ok(tool, `TOOLS must include ${name}`);
    assert.deepEqual(tool._meta?.ui?.visibility, ['app'], `${name} must be app-visibility only`);
  }
});

test('tool harness round-trips list_archive_entries and read_archive_entry over a real temp ZIP', async (t) => {
  const tmpDir = useTempDir(t);
  const zipPath = writeZip(tmpDir, 'sample.zip', [
    { name: 'docs/readme.txt', data: UTF8_TEXT, method: 8 },
    { name: 'assets/icon.png', data: ONE_PX_PNG, method: 0 },
  ]);
  const harness = createToolHarness(tmpDir, { drives: SAMPLE_DRIVES });

  const listOut = await harness.handle('list_archive_entries', { path: zipPath });
  const listSc = listOut.structuredContent;
  assert.ok(listSc, 'list_archive_entries must return structuredContent');
  assert.equal(listSc.archive.ok, true);
  assert.equal(listSc.archive.format, 'zip');
  assert.equal(listSc.archive.canExtract, true);
  const entryPaths = listSc.archive.entries.map((e) => e.entryPath);
  assert.ok(entryPaths.includes('docs/readme.txt'));
  assert.ok(entryPaths.includes('assets/icon.png'));

  const textOut = await harness.handle('read_archive_entry', { path: zipPath, entryPath: 'docs/readme.txt' });
  const textSc = textOut.structuredContent;
  assert.ok(textSc, 'read_archive_entry must return structuredContent');
  const textEntry = textSc.entry || textSc;
  assert.equal(textEntry.kind, 'text');
  assert.equal(textEntry.text, UTF8_TEXT);

  const imgOut = await harness.handle('read_archive_entry', { path: zipPath, entryPath: 'assets/icon.png' });
  const imgEntry = imgOut.structuredContent.entry || imgOut.structuredContent;
  assert.equal(imgEntry.kind, 'image');
  assert.equal(imgEntry.dataUrl, `data:image/png;base64,${ONE_PX_PNG.toString('base64')}`);
});

// ---------------------------------------------------------------------------
// 6) Browser Quick Look archive browsing.
// ---------------------------------------------------------------------------

test('browser Quick Look browses archive folders and reads entries via tools/call, then resets on close', async () => {
  const env = createPageSandbox(getTarget('browser'));
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries: [
        {
          name: 'bundle.zip',
          path: 'D:\\repo\\bundle.zip',
          isDirectory: false,
          size: 4096,
          mtimeMs: 100,
          ext: '.zip',
          fileUri: 'file:///D:/repo/bundle.zip',
        },
      ],
      totalCount: 1,
      truncated: false,
    },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });

  const listEl = env.elements.get('list-container');
  const row = listEl.querySelector('.file-row');
  assert.ok(row, 'bundle.zip row must render');
  row.dispatch('click');

  // Space opens Quick Look; archive items must route to list_archive_entries, NOT preview_file_content.
  const previewCallsBefore = env.posted.filter((m) => m.params?.name === 'preview_file_content').length;
  env.emitWindowEvent('keydown', { key: ' ', target: listEl, preventDefault() {} });
  assert.equal(env.elements.get('quick-look-dialog').open, true);
  assert.equal(env.elements.get('ql-title').textContent, 'bundle.zip');

  const archiveListCalls = env.posted.filter((m) => m.params?.name === 'list_archive_entries');
  assert.equal(archiveListCalls.length, 1, 'Quick Look on a .zip must call list_archive_entries');
  assert.equal(archiveListCalls[0].params.arguments.path, 'D:\\repo\\bundle.zip');
  assert.equal(
    env.posted.filter((m) => m.params?.name === 'preview_file_content').length,
    previewCallsBefore,
    'archive Quick Look must not call preview_file_content'
  );

  reply(env, archiveListCalls[0].id, {
    structuredContent: {
      archive: {
        ok: true,
        format: 'zip',
        formatLabel: 'ZIP',
        canExtract: true,
        totalEntries: 3,
        truncated: false,
        entries: [
          { entryPath: 'docs/readme.txt', name: 'readme.txt', isDirectory: false, encrypted: false, size: 30 },
          { entryPath: 'assets/icon.png', name: 'icon.png', isDirectory: false, encrypted: false, size: ONE_PX_PNG.length },
          { entryPath: 'secret.txt', name: 'secret.txt', isDirectory: false, encrypted: true, size: 12 },
        ],
      },
      meta: { path: 'D:\\repo\\bundle.zip', name: 'bundle.zip', size: 4096, mtimeMs: 100 },
    },
  });
  await flush();

  const qlBody = env.elements.get('ql-body');
  assert.ok(qlBody.querySelector('.ql-archive-view'), 'archive view must render');

  // Virtual folder `docs` must appear at root level.
  const rootRows = qlBody.querySelectorAll('.ql-archive-row');
  const docsRow = rootRows.find((r) => r.dataset.entryPath === 'docs');
  assert.ok(docsRow, 'virtual folder docs must render');

  // Drilling into docs shows docs/readme.txt.
  docsRow.click();
  const insideRows = qlBody.querySelectorAll('.ql-archive-row');
  const readmeRow = insideRows.find((r) => r.dataset.entryPath === 'docs/readme.txt');
  assert.ok(readmeRow, 'docs/readme.txt must render inside docs folder');

  // Clicking the text entry issues read_archive_entry.
  readmeRow.click();
  const readCalls = env.posted.filter((m) => m.params?.name === 'read_archive_entry');
  assert.equal(readCalls.length, 1, 'clicking a text entry must call read_archive_entry');
  assert.equal(readCalls[0].params.arguments.path, 'D:\\repo\\bundle.zip');
  assert.equal(readCalls[0].params.arguments.entryPath, 'docs/readme.txt');

  reply(env, readCalls[0].id, {
    structuredContent: {
      entry: { ok: true, kind: 'text', text: 'hello archive\nsecond line\n', lineCount: 3, entryPath: 'docs/readme.txt' },
    },
  });
  await flush();

  const codeEl = qlBody.querySelector('.ql-code');
  assert.ok(codeEl, 'text entry must render a code block');
  assert.match(codeEl.textContent, /hello archive/);

  const copyBtn = qlBody.querySelector('.ql-archive-copy');
  assert.ok(copyBtn, 'copy button must render for text entries');
  assert.equal(copyBtn.style.display, 'inline-flex');
  assert.equal(copyBtn.dataset.text, 'hello archive\nsecond line\n');

  // Closing the dialog resets Quick Look state and drops stale in-flight replies.
  env.elements.get('btn-ql-close').click();
  assert.equal(env.elements.get('quick-look-dialog').open, false);
  env.elements.get('quick-look-dialog').dispatch('close');

  // A subsequent Quick Look on the same archive re-issues a fresh listing (state reset verified).
  env.emitWindowEvent('keydown', { key: ' ', target: listEl, preventDefault() {} });
  const listCallsAfterReopen = env.posted.filter((m) => m.params?.name === 'list_archive_entries');
  assert.equal(listCallsAfterReopen.length, 2);
  // Closing before the new listing resolves must drop the stale reply.
  env.elements.get('btn-ql-close').click();
  env.elements.get('quick-look-dialog').dispatch('close');
  reply(env, listCallsAfterReopen[1].id, {
    structuredContent: {
      meta: { name: 'bundle.zip', path: 'D:\\repo\\bundle.zip', size: 1024, ext: '.zip' },
      archive: { ok: true, format: 'zip', formatLabel: 'ZIP', canExtract: true, totalEntries: 0, truncated: false, entries: [] },
    },
  });
  await flush();
  const afterView = env.elements.get('ql-body').querySelector('.ql-archive-view');
  assert.equal(afterView, null, 'stale listing reply after close must be ignored');
});

// ---------------------------------------------------------------------------
// 7) Regression tests for PR #3 review items (bsdtar, stream errors, caps, validation).
// ---------------------------------------------------------------------------

test('parseTarListOutput parses Windows bsdtar (localized & English), GNU tar, and plain formats', () => {
  const sample = [
    '-rwxr-xr-x  0 0      0           2 2月 26  2024 docs/a b.txt',
    'drwxr-xr-x  0 0      0           0 12月  2 16:50 docs/',
    '-rw-r--r--  0 root   root     1024 Feb  6  2024 assets/pic 01.png',
    '-rw-r--r-- root/root 512 2024-01-01 10:00 gnu/readme.md',
    'plain/file.txt',
  ].join('\r\n');

  const entries = parseTarListOutput(sample);
  assert.equal(entries.length, 5);

  assert.equal(entries[0].entryPath, 'docs/a b.txt');
  assert.equal(entries[0].name, 'a b.txt');
  assert.equal(entries[0].size, 2);
  assert.equal(entries[0].isDirectory, false);

  assert.equal(entries[1].entryPath, 'docs/');
  assert.equal(entries[1].isDirectory, true);

  assert.equal(entries[2].entryPath, 'assets/pic 01.png');
  assert.equal(entries[2].size, 1024);

  assert.equal(entries[3].entryPath, 'gnu/readme.md');
  assert.equal(entries[3].size, 512);

  assert.equal(entries[4].entryPath, 'plain/file.txt');
});

test('validateEntryPathForExtract blocks option injection bypasses (./-rf, \\-x), drive letters, UNC and traversal', () => {
  const blocked = [
    '',
    '   ',
    '-rf',
    './-rf',
    '././--checkpoint=1',
    '\\-x',
    '/-x',
    '/etc/passwd',
    '//server/share/a.txt',
    '\\\\server\\share\\a.txt',
    'C:/Windows/win.ini',
    'C:secret.txt',
    './C:/secret.txt',
    '../evil.txt',
    'a/../../b.txt',
    'a\0b.txt',
    'a\nb.txt',
  ];
  for (const bad of blocked) {
    const res = validateEntryPathForExtract(bad);
    assert.equal(res.ok, false, `must reject dangerous entryPath: ${JSON.stringify(bad)}`);
  }

  const ok = validateEntryPathForExtract('./docs/a b.txt');
  assert.equal(ok.ok, true);
  assert.equal(ok.entryPath, 'docs/a b.txt');
});

test('real Windows tar.exe fallback lists and extracts .tar.bz2 entries with spaces cleanly', {
  skip: process.platform !== 'win32' || !fs.existsSync(SYSTEM_TAR_EXE),
}, async () => {
  const tmpDir = makeTempDir('win-explorer-bsdtar-');
  try {
    const srcDir = path.join(tmpDir, 'src');
    fs.mkdirSync(path.join(srcDir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'docs', 'a b.txt'), 'hello bsdtar world\n', 'utf8');
    const archivePath = path.join(tmpDir, 'bundle.tar.bz2');
    execFileSync(SYSTEM_TAR_EXE, ['-c', '-j', '-f', archivePath, '-C', srcDir, 'docs/a b.txt'], {
      windowsHide: true,
    });

    const listed = await listArchiveFile(archivePath);
    assert.equal(listed.ok, true, JSON.stringify(listed));
    assert.equal(listed.format, 'tar.bz2');
    assert.equal(listed.canExtract, true);
    const target = listed.entries.find((e) => e.entryPath === 'docs/a b.txt');
    assert.ok(target, `expected docs/a b.txt in bsdtar output, got: ${JSON.stringify(listed.entries)}`);
    assert.equal(target.isDirectory, false);
    assert.ok(target.size > 0);

    const extracted = await readArchiveEntryFile(archivePath, 'docs/a b.txt');
    assert.equal(extracted.ok, true, JSON.stringify(extracted));
    assert.equal(extracted.kind, 'text');
    assert.equal(extracted.text, 'hello bsdtar world\n');

    // Bypass attempts must be rejected cleanly before reaching tar.exe.
    const bypass = await readArchiveEntryFile(archivePath, './-rf');
    assert.equal(bypass.ok, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('.tar.gz upstream fileStream error is caught cleanly without uncaughtException', async () => {
  const tmpDir = makeTempDir('win-explorer-targz-err-');
  const origCreateReadStream = fs.createReadStream;
  try {
    const gzPath = path.join(tmpDir, 'vanish.tar.gz');
    fs.writeFileSync(gzPath, zlib.gzipSync(buildTar([{ name: 'a.txt', data: 'ok' }])));

    // Point createReadStream to a missing path after prepareArchive succeeds to force an upstream ENOENT error.
    fs.createReadStream = function patchedCreateReadStream(p, ...rest) {
      if (p === gzPath) {
        return origCreateReadStream.call(fs, path.join(tmpDir, 'deleted-mid-flight.tar.gz'), ...rest);
      }
      return origCreateReadStream.call(fs, p, ...rest);
    };

    const res = await listArchiveFile(gzPath);
    assert.equal(res.ok, false, 'upstream stream error must return ok:false without crashing');
  } finally {
    fs.createReadStream = origCreateReadStream;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('TAR parser rejects negative sizes, oversized metadata blocks, and enforces .tar.gz total decompressed byte cap', async (t) => {
  const tmpDir = useTempDir(t, 'win-explorer-tar-guards-');
  // 1. Negative base-256 size in TAR header.
  const negHeader = tarHeader({ name: 'neg.txt', size: 0 });
  negHeader[124] = 0xc0; // 0x80 (base-256) | 0x40 (negative)
  negHeader[135] = 0x01; // -1
  const negPath = path.join(tmpDir, 'neg.tar');
  fs.writeFileSync(negPath, Buffer.concat([negHeader, Buffer.alloc(1024)]));
  const negRes = await listArchiveFile(negPath);
  assert.equal(negRes.ok, false);
  assert.match(String(negRes.error), /非法文件大小/);

  // 2. Oversized GNU LongName ('L') metadata block (> 1 MiB).
  const bigMetaHeader = tarHeader({ name: '././@LongLink', size: 2 * 1024 * 1024, typeFlag: 'L' });
  const bigMetaPath = path.join(tmpDir, 'big-meta.tar');
  fs.writeFileSync(bigMetaPath, Buffer.concat([bigMetaHeader, Buffer.alloc(1024)]));
  const bigMetaRes = await listArchiveFile(bigMetaPath);
  assert.equal(bigMetaRes.ok, false);
  assert.match(String(bigMetaRes.error), /安全上限/);

  // 3. .tar.gz total decompressed byte circuit breaker.
  const bombTar = buildTar([{ name: 'huge.txt', data: Buffer.alloc(64 * 1024, 0x41) }]);
  const bombGzPath = path.join(tmpDir, 'bomb.tar.gz');
  fs.writeFileSync(bombGzPath, zlib.gzipSync(bombTar));
  const bombRes = await listArchiveFile(bombGzPath, { maxTarGzTotalBytes: 8 * 1024 });
  assert.equal(bombRes.ok, false);
  assert.match(String(bombRes.error), /安全上限/);
});

test('parseTarListOutput handles spaced owner/group names, hard-link suffixes, and escapeBsdtarPattern escapes wildcards', () => {
  const sample = [
    '-rw-r--r--  0 Administrator Domain Users 10 2月 29  2024 docs/a.txt',
    '-rw-r--r--  0 NT AUTHORITY\\SYSTEM BUILTIN\\Administrators 42 12月 02 18:50 ./docs/[bracket].txt',
    'hrw-rw-rw-  0 root root 0 2月 29  2024 docs/hard.txt link to docs/a_b.txt',
    'lrwxrwxrwx  0 Administrator Domain Users 0 Dec  2 16:50 docs/sym.txt -> docs/a.txt',
  ].join('\n');

  const entries = parseTarListOutput(sample);
  assert.equal(entries.length, 4);
  assert.equal(entries[0].entryPath, 'docs/a.txt');
  assert.equal(entries[0].size, 10);
  assert.equal(entries[1].entryPath, './docs/[bracket].txt');
  assert.equal(entries[1].size, 42);
  assert.equal(entries[2].entryPath, 'docs/hard.txt');
  assert.equal(entries[2].isDirectory, false);
  assert.equal(entries[3].entryPath, 'docs/sym.txt');
  assert.equal(entries[3].isDirectory, false);

  assert.equal(escapeBsdtarPattern('docs/[bracket].txt'), 'docs/\\[bracket].txt');
  assert.equal(escapeBsdtarPattern('docs/a*b?c[0].txt'), 'docs/a\\*b\\?c\\[0].txt');
  assert.equal(normalizeEntryPath('././docs//sub//file.txt'), 'docs/sub/file.txt');
});

test('readTarEntry rejects truncated TAR payloads and normalizes // paths consistently with frontend', async (t) => {
  const tmpDir = useTempDir(t, 'win-explorer-tar-trunc-');
  // 1. Truncated TAR: header claims 200 bytes, file only has 30 bytes of payload.
  const hdr = tarHeader({ name: 'cut.txt', size: 200 });
  const truncPath = path.join(tmpDir, 'truncated.tar');
  fs.writeFileSync(truncPath, Buffer.concat([hdr, Buffer.alloc(30, 0x61)]));
  const truncRes = await readArchiveEntryFile(truncPath, 'cut.txt');
  assert.equal(truncRes.ok, false);
  assert.match(String(truncRes.error), /截断|损坏/);

  // 2. Entry with leading ./ and repeated // is readable via normalized path.
  const normTar = buildTar([{ name: './docs//nested//note.txt', data: 'normalized-ok' }]);
  const normPath = path.join(tmpDir, 'norm.tar');
  fs.writeFileSync(normPath, normTar);
  const readRes = await readArchiveEntryFile(normPath, 'docs/nested/note.txt');
  assert.equal(readRes.ok, true, JSON.stringify(readRes));
  assert.equal(readRes.text, 'normalized-ok');

  // 3. Frontend archive Quick Look strips leading ./ and collapses // without creating a fake "." folder.
  const env = createPageSandbox(getTarget('browser'));
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries: [
        {
          name: 'dot.tar',
          path: 'D:\\repo\\dot.tar',
          isDirectory: false,
          size: 1024,
          mtimeMs: 100,
          ext: '.tar',
          fileUri: 'file:///D:/repo/dot.tar',
        },
      ],
      totalCount: 1,
      truncated: false,
    },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  await flush();
  const fileRow = env.elements.get('list-container').querySelector('.file-row');
  fileRow.dispatchEvent({ type: 'click', shiftKey: false, ctrlKey: false, metaKey: false });
  env.emitWindowEvent('keydown', { key: ' ', target: env.sandbox.document.body });
  await flush();
  const listReq = env.posted.find((m) => m.method === 'tools/call' && m.params?.name === 'list_archive_entries');
  assert.ok(listReq);
  reply(env, listReq.id, {
    structuredContent: {
      ok: true,
      meta: { name: 'dot.tar', path: 'D:\\repo\\dot.tar', ext: '.tar', size: 1024, mtimeMs: 100 },
      archive: {
        ok: true,
        format: 'tar',
        formatLabel: 'TAR',
        canExtract: true,
        totalEntries: 3,
        truncated: false,
        entries: [
          { entryPath: './', isDirectory: true, size: 0 },
          { entryPath: './docs/', isDirectory: true, size: 0 },
          { entryPath: './docs//nested//note.txt', isDirectory: false, size: 13 },
        ],
      },
    },
  });
  await flush();
  const qlBody = env.elements.get('ql-body');
  const rootRows = qlBody.querySelectorAll('.ql-archive-row');
  assert.equal(rootRows.length, 1, 'root must contain only docs folder, never a fake "." folder');
  assert.equal(rootRows[0].dataset.entryPath, 'docs');

  // Drill down docs -> nested -> note.txt and verify normalized entryPath sent to read_archive_entry.
  rootRows[0].dispatchEvent({ type: 'click' });
  qlBody.querySelector('.ql-archive-row').dispatchEvent({ type: 'click' });
  qlBody.querySelector('.ql-archive-row').dispatchEvent({ type: 'click' });
  await flush();
  const readReq = env.posted.find((m) => m.method === 'tools/call' && m.params?.name === 'read_archive_entry');
  assert.ok(readReq);
  assert.equal(readReq.params.arguments.entryPath, 'docs/nested/note.txt');
});

test('archive Quick Look keeps Back button on non-extractable entries and Escape clears archive search without closing dialog', async () => {
  const env = createPageSandbox(getTarget('browser'));
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries: [{ name: 'demo.7z', path: 'D:\\repo\\demo.7z', isDirectory: false, size: 1024, mtimeMs: 100, ext: '.7z' }],
      totalCount: 1,
      truncated: false,
    },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  await flush();
  env.elements.get('list-container').querySelector('.file-row').dispatchEvent({ type: 'click', shiftKey: false, ctrlKey: false, metaKey: false });
  env.emitWindowEvent('keydown', { key: ' ', target: env.sandbox.document.body });
  await flush();
  const listReq = env.posted.find((m) => m.params?.name === 'list_archive_entries');
  reply(env, listReq.id, {
    structuredContent: {
      ok: true,
      meta: { name: 'demo.7z', path: 'D:\\repo\\demo.7z', ext: '.7z', size: 1024, mtimeMs: 100 },
      archive: {
        ok: true,
        format: '7z',
        formatLabel: '7Z',
        canExtract: false,
        totalEntries: 2,
        truncated: false,
        entries: [
          { entryPath: 'a.txt', isDirectory: false, size: 10 },
          { entryPath: 'b.txt', isDirectory: false, size: 20 },
        ],
      },
    },
  });
  await flush();

  const qlBody = env.elements.get('ql-body');
  const searchInput = qlBody.querySelector('.ql-archive-search');
  assert.ok(searchInput);
  searchInput.value = 'a';
  searchInput.dispatchEvent({ type: 'input' });
  assert.equal(qlBody.querySelectorAll('.ql-archive-row').length, 1);

  // Escape inside archive search clears query instead of closing the Quick Look dialog.
  let escStopped = false;
  searchInput.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault() {}, stopPropagation() { escStopped = true; } });
  assert.equal(escStopped, true);
  assert.equal(searchInput.value, '');
  assert.equal(qlBody.querySelectorAll('.ql-archive-row').length, 2);

  // Clicking non-extractable entry renders Back button + Open with Default App button so user is never trapped, and Back restores focus to the row.
  qlBody.querySelector('.ql-archive-row').dispatchEvent({ type: 'click' });
  const btns = qlBody.querySelectorAll('.ql-archive-notice-actions button');
  assert.equal(btns.length, 2);
  assert.equal(btns[0].textContent, '返回列表');
  assert.equal(btns[1].textContent, '默认程序打开');
  btns[0].dispatchEvent({ type: 'click' });
  const restoredRows = qlBody.querySelectorAll('.ql-archive-row');
  assert.equal(restoredRows.length, 2);
  assert.strictEqual(env.sandbox.document.activeElement, restoredRows[0], 'returning to archive list must restore focus instead of dropping to body');
});

test('real Windows tar.exe escapes bracket wildcards, strips ./ on -C . archives, and reports maxBuffer cleanly', {
  skip: process.platform !== 'win32' || !fs.existsSync(SYSTEM_TAR_EXE),
}, async () => {
  const tmpDir = makeTempDir('win-explorer-bsdtar-wild-');
  try {
    const srcDir = path.join(tmpDir, 'src');
    fs.mkdirSync(path.join(srcDir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'docs', 'a.txt'), 'PLAIN-A', 'utf8');
    fs.writeFileSync(path.join(srcDir, 'docs', '[bracket].txt'), 'EXACT-BRACKET', 'utf8');
    fs.writeFileSync(path.join(srcDir, 'docs', 'big.txt'), 'X'.repeat(4096), 'utf8');

    const archivePath = path.join(tmpDir, 'dot-wild.tar.bz2');
    execFileSync(SYSTEM_TAR_EXE, ['-c', '-j', '-f', archivePath, '-C', srcDir, '.'], {
      windowsHide: true,
    });

    const bracketRes = await readArchiveEntryFile(archivePath, './docs/[bracket].txt');
    assert.equal(bracketRes.ok, true, JSON.stringify(bracketRes));
    assert.equal(bracketRes.text, 'EXACT-BRACKET', 'bracket entry must not match docs/a.txt as a glob class');

    const normRes = await readArchiveEntryFile(archivePath, 'docs/[bracket].txt');
    assert.equal(normRes.ok, true, JSON.stringify(normRes));
    assert.equal(normRes.text, 'EXACT-BRACKET');

    const overRes = await readArchiveEntryFile(archivePath, 'docs/big.txt', { maxOutBytes: 128 });
    assert.equal(overRes.ok, false);
    assert.match(String(overRes.error), /体积过大/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('decodeTarText preserves valid UTF-8 and restores CP936/GB18030 Chinese filenames without mojibake', () => {
  const utf8Text = 'docs/中文报告_2026.txt\nassets/🚀图标.png';
  assert.equal(decodeTarText(Buffer.from(utf8Text, 'utf8')), utf8Text);

  // CP936 / GB18030 bytes for "测试/中文.txt" + 4-byte GB18030 U+20000 (0x95 0x32 0x82 0x36).
  const cp936Bytes = Buffer.from([
    0xb2, 0xe2, 0xca, 0xd4, 0x2f, // "测试/"
    0xd6, 0xd0, 0xce, 0xc4,       // "中文"
    0x95, 0x32, 0x82, 0x36,       // U+20000 "𠀀"
    0x2e, 0x74, 0x78, 0x74,       // ".txt"
  ]);
  const decoded = decodeTarText(cp936Bytes);
  assert.equal(decoded, '测试/中文\u{20000}.txt');
  assert.equal(decoded.includes('\uFFFD'), false);

  assert.equal(decodeTarText(Buffer.alloc(0)), '');
  assert.equal(decodeTarText('already-string'), 'already-string');
});

test('readArchiveEntryFile classifies known binary extensions with ASCII content and post-10KiB NUL payloads as binary', async (t) => {
  const tmpDir = useTempDir(t, 'win-explorer-archive-bin-');
  const lateNulPayload = Buffer.concat([
    Buffer.alloc(10250, 0x41), // > 10 KiB pure ASCII 'A' (past legacy 8 KiB probe cap)
    Buffer.from([0x00]),
    Buffer.from('trailing-text', 'ascii'),
  ]);

  const zipPath = writeZip(tmpDir, 'classify.zip', [
    { name: 'bin/fake.exe', data: 'pure ascii text inside exe extension\n', method: 0 },
    { name: 'docs/spec.pdf', data: '%PDF-1.7\nplain ascii body\n', method: 8 },
    { name: 'mod/app.wasm', data: 'ascii text disguised as wasm\n', method: 0 },
    { name: 'raw/no_ext_late_nul', data: lateNulPayload, method: 8 },
    { name: 'raw/no_ext_clean', data: Buffer.alloc(10260, 0x42), method: 8 },
  ]);

  for (const binExtEntry of ['bin/fake.exe', 'docs/spec.pdf', 'mod/app.wasm']) {
    const res = await readArchiveEntryFile(zipPath, binExtEntry);
    assert.equal(res.ok, true, binExtEntry);
    assert.equal(res.kind, 'binary', `${binExtEntry} with ASCII content must still classify as binary`);
    assert.match(String(res.reason), /二进制/);
  }

  const lateNulRes = await readArchiveEntryFile(zipPath, 'raw/no_ext_late_nul');
  assert.equal(lateNulRes.ok, true);
  assert.equal(lateNulRes.kind, 'binary', 'NUL byte at offset 10250 (> 8 KiB) must classify as binary');

  const cleanRes = await readArchiveEntryFile(zipPath, 'raw/no_ext_clean');
  assert.equal(cleanRes.ok, true);
  assert.equal(cleanRes.kind, 'text');
});

test('pure-JS TAR parser lists and explains symlinks (typeFlag=2) and hardlinks (typeFlag=1) instead of empty text', async (t) => {
  const tmpDir = useTempDir(t, 'win-explorer-tar-links-');
  const tarBuf = buildTar([
    { name: 'docs/target.txt', data: 'real target body\n' },
    { name: 'links/sym.txt', typeFlag: '2', linkName: '../docs/target.txt' },
    { name: 'links/hard.txt', typeFlag: '1', linkName: 'docs/target.txt' },
    { name: 'links/bare-sym', typeFlag: '2', linkName: '' },
  ]);
  const tarPath = path.join(tmpDir, 'links.tar');
  fs.writeFileSync(tarPath, tarBuf);

  const listed = await listArchiveFile(tarPath);
  assert.equal(listed.ok, true, JSON.stringify(listed));
  const byPath = new Map(listed.entries.map((e) => [e.entryPath, e]));
  assert.equal(byPath.get('links/sym.txt')?.linkType, 'symlink');
  assert.equal(byPath.get('links/sym.txt')?.linkName, '../docs/target.txt');
  assert.equal(byPath.get('links/hard.txt')?.linkType, 'hardlink');
  assert.equal(byPath.get('links/hard.txt')?.linkName, 'docs/target.txt');

  const symRead = await readArchiveEntryFile(tarPath, 'links/sym.txt');
  assert.equal(symRead.ok, true, JSON.stringify(symRead));
  assert.equal(symRead.kind, 'binary');
  assert.equal(symRead.text, undefined);
  assert.match(String(symRead.reason), /符号链接/);
  assert.ok(String(symRead.reason).includes('../docs/target.txt'), `expected target path in reason: ${symRead.reason}`);

  const hardRead = await readArchiveEntryFile(tarPath, 'links/hard.txt');
  assert.equal(hardRead.ok, true, JSON.stringify(hardRead));
  assert.equal(hardRead.kind, 'binary');
  assert.equal(hardRead.text, undefined);
  assert.match(String(hardRead.reason), /硬链接/);
  assert.ok(String(hardRead.reason).includes('docs/target.txt'), `expected target path in reason: ${hardRead.reason}`);

  const bareSymRead = await readArchiveEntryFile(tarPath, 'links/bare-sym');
  assert.equal(bareSymRead.ok, true);
  assert.equal(bareSymRead.kind, 'binary');
  assert.match(String(bareSymRead.reason), /符号链接/);
});

test('frontend normalizeArchiveEntryPath and backend normalizeEntryPath align across boundary path vectors', () => {
  const uiSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'ui', 'browser', 'archive-preview.js'), 'utf8');
  const uiCtx = vm.createContext({});
  vm.runInContext(uiSrc, uiCtx);
  assert.equal(typeof uiCtx.normalizeArchiveEntryPath, 'function');

  // Shared file path vectors where frontend and backend must produce identical normalized strings.
  const exactVectors = [
    ['./a//b/file.txt', 'a/b/file.txt'],
    ['a\\b\\c', 'a/b/c'],
    ['/leading/file.txt', 'leading/file.txt'],
    ['///././nested//sub\\doc.md', 'nested/sub/doc.md'],
    ['中文 路径/file.txt', '中文 路径/file.txt'],
    ['../escape', '../escape'],
    ['./', ''],
    ['', ''],
  ];
  for (const [input, expected] of exactVectors) {
    const back = normalizeEntryPath(input);
    const front = uiCtx.normalizeArchiveEntryPath(input);
    assert.equal(back, expected, `backend normalizeEntryPath(${JSON.stringify(input)})`);
    assert.equal(front, expected, `frontend normalizeArchiveEntryPath(${JSON.stringify(input)})`);
    assert.equal(front, back, `frontend/backend mismatch on ${JSON.stringify(input)}`);
  }

  // Directory vectors with trailing slash: backend keeps trailing '/' for directory detection while
  // frontend strips it for folder keys, and both converge once trailing '/' is removed.
  const dirVectors = [
    ['./a//b/', 'a/b/', 'a/b'],
    ['/leading/', 'leading/', 'leading'],
    ['a\\b\\', 'a/b/', 'a/b'],
  ];
  for (const [input, expectedBack, expectedFront] of dirVectors) {
    const back = normalizeEntryPath(input);
    const front = uiCtx.normalizeArchiveEntryPath(input);
    assert.equal(back, expectedBack, `backend dir vector ${JSON.stringify(input)}`);
    assert.equal(front, expectedFront, `frontend dir vector ${JSON.stringify(input)}`);
    assert.equal(back.replace(/\/+$/, ''), front, `dir vector alignment ${JSON.stringify(input)}`);
  }

  // Security guard still rejects traversal vectors after normalization.
  assert.equal(validateEntryPathForExtract('../escape').ok, false);
});
