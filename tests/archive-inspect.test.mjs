import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { listArchiveFile, readArchiveEntryFile } from '../server/archive-inspect.mjs';
import { resetRemoteProbeState } from '../server/paths.mjs';
import { TOOLS } from '../server/tools/index.mjs';
import { makeTempDir, ONE_PX_PNG } from './helpers/fixtures.mjs';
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

function tarHeader({ name, size, isDirectory = false, typeFlag = null }) {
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

// entries: [{ name, data: Buffer|string, isDirectory?: boolean, paxPath?: string }]
function buildTar(entries) {
  const chunks = [];
  for (const entry of entries) {
    const isDir = Boolean(entry.isDirectory);
    const data = isDir ? Buffer.alloc(0) : Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data || '', 'utf8');

    // PAX extended header 'x' carrying a >100-byte path.
    if (entry.paxPath) {
      const record = ` path=${entry.paxPath}\n`;
      const recordBytes = Buffer.byteLength(record, 'utf8');
      let len = String(recordBytes).length + recordBytes;
      if (String(len).length + recordBytes !== len) len = String(len).length + recordBytes;
      const paxBody = Buffer.from(`${len}${record}`, 'utf8');
      chunks.push(tarHeader({ name: 'PaxHeader', size: paxBody.length, typeFlag: 'x' }), pad512(paxBody));
    }

    const headerName = entry.paxPath ? entry.paxPath.slice(0, 100) : entry.name;
    chunks.push(tarHeader({ name: headerName, size: data.length, isDirectory: isDir }), pad512(data));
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

test('listArchiveFile reports exact ZIP entry metadata for Stored/Deflate/nested/UTF-8/image/binary/encrypted', async () => {
  const tmpDir = makeTempDir();
  try {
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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('readArchiveEntryFile extracts UTF-8 text (Stored + Deflate), PNG image, and detects binary entries', async () => {
  const tmpDir = makeTempDir();
  try {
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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('readArchiveEntryFile rejects encrypted, oversized (including spoofed zip bomb), missing, and directory entries', async () => {
  const tmpDir = makeTempDir();
  try {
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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2) TAR & TAR.GZ streaming listing & extraction.
// ---------------------------------------------------------------------------

test('listArchiveFile/readArchiveEntryFile handle .tar and .tar.gz (incl. PAX long path, PNG) accurately', async () => {
  const tmpDir = makeTempDir();
  try {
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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3) Unknown format & input validation.
// ---------------------------------------------------------------------------

test('unknown .bin content, missing paths, directories, empty/dangerous entryPaths are rejected cleanly', async () => {
  const tmpDir = makeTempDir();
  try {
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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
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

test('tool harness round-trips list_archive_entries and read_archive_entry over a real temp ZIP', async () => {
  const tmpDir = makeTempDir();
  try {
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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6) Browser Quick Look archive browsing + bundle isolation.
// ---------------------------------------------------------------------------

const ARCHIVE_MARKERS = ['list_archive_entries', 'read_archive_entry', 'ql-archive-view'];

function bundleText(relPath) {
  const abs = path.join(process.cwd(), 'dist', relPath);
  return fs.readFileSync(abs, 'utf8');
}

test('dist/inline.html and dist/question.html bundles do not include archive-preview glue', () => {
  for (const bundle of ['inline.html', 'question.html']) {
    let text;
    try {
      text = bundleText(bundle);
    } catch {
      // Bundle not built in this checkout: nothing to isolate, skip gracefully.
      continue;
    }
    for (const marker of ARCHIVE_MARKERS) {
      assert.equal(text.includes(marker), false, `${bundle} must not contain ${marker}`);
    }
  }
});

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
  assert.equal(env.elements.get('ql-body').querySelector('.ql-archive-view'), null, 'stale listing reply after close must be ignored');
});
