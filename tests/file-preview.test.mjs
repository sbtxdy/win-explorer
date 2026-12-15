import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  readImagePreviewDataUrl,
  readQuickLookPreview,
  validateWindowsEntryName,
} from '../server/file-preview.mjs';
import { resetRemoteProbeState } from '../server/paths.mjs';
import { useTempDir } from './helpers/fixtures.mjs';
import { SAMPLE_DRIVES } from './helpers/tool-harness.mjs';

test('readQuickLookPreview decodes UTF-16LE/BE BOM text while rejecting UTF-32LE and NUL-bearing binaries', async (t) => {
  const tmpDir = useTempDir(t);
  const lePath = path.join(tmpDir, 'ps-log.txt');
  const leContent = '第一行 PowerShell 输出\r\n第二行 OK';
  fs.writeFileSync(lePath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(leContent, 'utf16le')]));

  const bePath = path.join(tmpDir, 'export-be.reg');
  const beContent = 'Windows Registry Editor\n中文键=值';
  const beBody = Buffer.from(beContent, 'utf16le');
  beBody.swap16();
  fs.writeFileSync(bePath, Buffer.concat([Buffer.from([0xfe, 0xff]), beBody]));

  const emptyBomPath = path.join(tmpDir, 'empty-utf16.txt');
  fs.writeFileSync(emptyBomPath, Buffer.from([0xff, 0xfe]));

  const utf32Path = path.join(tmpDir, 'utf32.bin');
  fs.writeFileSync(utf32Path, Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00]));

  const nulUtf16Path = path.join(tmpDir, 'bad-utf16.bin');
  fs.writeFileSync(nulUtf16Path, Buffer.from([0xff, 0xfe, 0x41, 0x00, 0x00, 0x00, 0x42, 0x00]));

  const leRes = await readQuickLookPreview(lePath);
  assert.equal(leRes.ok, true);
  assert.equal(leRes.preview.kind, 'text');
  assert.equal(leRes.preview.text, leContent);
  assert.equal(leRes.preview.lineCount, 2);

  const beRes = await readQuickLookPreview(bePath);
  assert.equal(beRes.ok, true);
  assert.equal(beRes.preview.kind, 'text');
  assert.equal(beRes.preview.text, beContent);

  const emptyRes = await readQuickLookPreview(emptyBomPath);
  assert.equal(emptyRes.ok, true);
  assert.equal(emptyRes.preview.kind, 'text');
  assert.equal(emptyRes.preview.text, '');

  const utf32Res = await readQuickLookPreview(utf32Path);
  assert.equal(utf32Res.ok, true);
  assert.equal(utf32Res.preview.kind, 'binary');

  const nulRes = await readQuickLookPreview(nulUtf16Path);
  assert.equal(nulRes.ok, true);
  assert.equal(nulRes.preview.kind, 'binary');
});

test('readQuickLookPreview decodes GBK/GB18030 text and handles truncated UTF-8 multi-byte boundaries', async (t) => {
  const tmpDir = useTempDir(t);
  const gbkPath = path.join(tmpDir, 'report.csv');
  // GBK bytes for "中文,123\r\n测试"
  const gbkBytes = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x2c, 0x31, 0x32, 0x33, 0x0d, 0x0a, 0xb2, 0xe2, 0xca, 0xd4]);
  fs.writeFileSync(gbkPath, gbkBytes);

  const gbkRes = await readQuickLookPreview(gbkPath);
  assert.equal(gbkRes.ok, true);
  assert.equal(gbkRes.preview.kind, 'text');
  assert.equal(gbkRes.preview.text, '中文,123\r\n测试');
  assert.equal(gbkRes.preview.lineCount, 2);
  assert.equal(gbkRes.preview.truncated, false);

  const gbkTruncRes = await readQuickLookPreview(gbkPath, { maxBytes: 3 });
  assert.equal(gbkTruncRes.ok, true);
  assert.equal(gbkTruncRes.preview.kind, 'text');
  assert.equal(gbkTruncRes.preview.text, '中');
  assert.equal(gbkTruncRes.preview.truncated, true);

  const utf8Path = path.join(tmpDir, 'utf8-cn.txt');
  fs.writeFileSync(utf8Path, '中文内容', 'utf8');
  // 5 bytes cuts right inside the second 3-byte UTF-8 character ("文"); must stay UTF-8 instead of falling back to GB18030.
  const utf8TruncRes = await readQuickLookPreview(utf8Path, { maxBytes: 5 });
  assert.equal(utf8TruncRes.ok, true);
  assert.equal(utf8TruncRes.preview.kind, 'text');
  assert.equal(utf8TruncRes.preview.text, '中');
  assert.equal(utf8TruncRes.preview.truncated, true);
});

test('readQuickLookPreview treats unambiguous binary extensions (e.g. .pdf) and late-offset binary bytes as binary without hurting .ts/.ps/.pl', async (t) => {
  const tmpDir = useTempDir(t);
  // Uncompressed pure-ASCII PDF must classify as binary without reading/dumping PDF source.
  const pdfPath = path.join(tmpDir, 'spec.pdf');
  fs.writeFileSync(pdfPath, '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'utf8');
  const pdfRes = await readQuickLookPreview(pdfPath);
  assert.equal(pdfRes.ok, true);
  assert.equal(pdfRes.preview.kind, 'binary');

  // Extensionless/unknown file with >8KB text preamble followed by NUL/binary bytes must be caught by full-slice scan.
  const lateBinPath = path.join(tmpDir, 'mixed-late-binary.dat');
  const headerText = Buffer.from('A'.repeat(9000), 'utf8');
  const binaryTail = Buffer.from([0x78, 0x9c, 0x00, 0x01, 0x02, 0xff]);
  fs.writeFileSync(lateBinPath, Buffer.concat([headerText, binaryTail]));
  const lateBinRes = await readQuickLookPreview(lateBinPath);
  assert.equal(lateBinRes.ok, true);
  assert.equal(lateBinRes.preview.kind, 'binary');

  // UTF-16LE text >8KB stays text; UTF-16LE with NUL unit after 8KB is classified as binary.
  const utf16TextPath = path.join(tmpDir, 'long-utf16.txt');
  const longBody = 'Hello\r\n'.repeat(1500);
  fs.writeFileSync(utf16TextPath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(longBody, 'utf16le')]));
  const utf16TextRes = await readQuickLookPreview(utf16TextPath);
  assert.equal(utf16TextRes.ok, true);
  assert.equal(utf16TextRes.preview.kind, 'text');
  assert.equal(utf16TextRes.preview.text.startsWith('Hello\r\n'), true);

  const utf16LateNulPath = path.join(tmpDir, 'late-nul-utf16.bin');
  fs.writeFileSync(
    utf16LateNulPath,
    Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('B'.repeat(4500), 'utf16le'), Buffer.from([0x00, 0x00])])
  );
  const utf16LateNulRes = await readQuickLookPreview(utf16LateNulPath);
  assert.equal(utf16LateNulRes.ok, true);
  assert.equal(utf16LateNulRes.preview.kind, 'binary');

  // Ambiguous extensions (.ts, .ps, .pl) with text content must NOT be short-circuited as binary.
  for (const [name, content] of [
    ['app.ts', 'export const x: number = 1;\n'],
    ['script.ps', '%!PS-Adobe-3.0\nshowpage\n'],
    ['tool.pl', 'use strict;\nprint "ok\\n";\n'],
  ]) {
    const p = path.join(tmpDir, name);
    fs.writeFileSync(p, content, 'utf8');
    const r = await readQuickLookPreview(p);
    assert.equal(r.ok, true);
    assert.equal(r.preview.kind, 'text', `${name} must remain text previewable`);
    assert.equal(r.preview.text, content);
  }
});

async function readAllTextChunks(targetPath, { maxBytes, maxChunks = 64 } = {}) {
  const first = await readQuickLookPreview(targetPath, { maxBytes });
  assert.equal(first.ok, true);
  assert.equal(first.preview.kind, 'text');
  const firstChunk = {
    text: first.preview.text,
    truncated: first.preview.truncated,
    nextCursor: first.preview.nextCursor,
    bytesRead: first.preview.bytesRead,
  };
  const chunks = [firstChunk];
  let last = firstChunk;
  let guard = 0;
  while (last.nextCursor) {
    assert.ok(guard < maxChunks, 'pagination must terminate within maxChunks');
    guard += 1;
    const res = await readQuickLookPreview(targetPath, { maxBytes, cursor: last.nextCursor });
    assert.equal(res.ok, true);
    assert.equal(res.preview.kind, 'text');
    chunks.push({
      text: res.preview.text,
      truncated: res.preview.truncated,
      nextCursor: res.preview.nextCursor,
      bytesRead: res.preview.bytesRead,
    });
    last = chunks[chunks.length - 1];
  }
  return chunks;
}

test('readQuickLookPreview paginates UTF-8/emoji/CRLF text via cursors and reassembles exact original bytes at EOF', async (t) => {
  const tmpDir = useTempDir(t);
  const p = path.join(tmpDir, 'utf8-multibyte.txt');
  const content = '首行 emoji 😀🚀 混排\r\n第二行 latin ok\r\n末尾 👨‍👩‍👧 연속';
  fs.writeFileSync(p, content, 'utf8');

  const totalBytes = fs.statSync(p).size;
  assert.ok(totalBytes > 32, 'fixture should be larger than the small chunk size');

  for (const maxBytes of [13, 19, 32]) {
    const chunks = await readAllTextChunks(p, { maxBytes });
    assert.ok(chunks.length > 1, `maxBytes ${maxBytes} should need multiple requests`);

    // Leading chunks must advertise more to come, and never emit a cursor at EOF.
    for (let i = 0; i < chunks.length - 1; i += 1) {
      assert.equal(chunks[i].truncated, true, `chunk ${i} should be truncated`);
      assert.equal(typeof chunks[i].nextCursor, 'string');
      assert.ok(chunks[i].nextCursor.length > 0);
    }
    const tail = chunks[chunks.length - 1];
    assert.equal(tail.truncated, false);
    assert.ok(tail.nextCursor === null || tail.nextCursor === undefined);

    // bytesRead is cumulative through the end of each segment (incl. any BOM).
    let prevBytes = 0;
    for (const chunk of chunks) {
      assert.equal(typeof chunk.bytesRead, 'number');
      assert.ok(chunk.bytesRead > prevBytes, 'bytesRead must strictly advance');
      assert.ok(chunk.bytesRead <= totalBytes);
      prevBytes = chunk.bytesRead;
    }
    assert.equal(prevBytes, totalBytes);

    const rebuilt = chunks.map((c) => c.text).join('');
    assert.equal(rebuilt, content, `reassembled text for maxBytes=${maxBytes}`);
  }
});

test('readQuickLookPreview paginates UTF-16 BOM LE/BE (surrogate pairs) and GB18030 without corrupting split units', async (t) => {
  const tmpDir = useTempDir(t);
  const text = '第一行 😀\r\n第二行 a\r\n结尾 𝒳𝒴';

  // UTF-16LE with BOM.
  const lePath = path.join(tmpDir, 'utf16-le-page.txt');
  fs.writeFileSync(lePath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]));
  const leTotal = fs.statSync(lePath).size;
  const leChunks = await readAllTextChunks(lePath, { maxBytes: 17 });
  assert.ok(leChunks.length > 1);
  assert.equal(leChunks.map((c) => c.text).join(''), text);
  for (let i = 0; i < leChunks.length - 1; i += 1) {
    assert.equal(leChunks[i].truncated, true);
    assert.ok(typeof leChunks[i].nextCursor === 'string' && leChunks[i].nextCursor.length > 0);
  }
  assert.equal(leChunks[leChunks.length - 1].truncated, false);
  assert.equal(leChunks[leChunks.length - 1].bytesRead, leTotal);
  // BOM counts toward bytesRead accounting.
  assert.ok(leChunks[0].bytesRead >= 2);

  // UTF-16BE with BOM.
  const bePath = path.join(tmpDir, 'utf16-be-page.txt');
  const beBody = Buffer.from(text, 'utf16le');
  beBody.swap16();
  fs.writeFileSync(bePath, Buffer.concat([Buffer.from([0xfe, 0xff]), beBody]));
  const beTotal = fs.statSync(bePath).size;
  const beChunks = await readAllTextChunks(bePath, { maxBytes: 23 });
  assert.ok(beChunks.length > 1);
  assert.equal(beChunks.map((c) => c.text).join(''), text);
  assert.equal(beChunks[beChunks.length - 1].bytesRead, beTotal);
  assert.ok(beChunks[beChunks.length - 1].nextCursor === null || beChunks[beChunks.length - 1].nextCursor === undefined);

  // GB18030 (superset of GBK) known bytes: "中文,123\r\n测试" then "结束".
  const gbPath = path.join(tmpDir, 'gb18030-page.csv');
  const gbBytes = Buffer.from([
    0xd6, 0xd0, 0xce, 0xc4, 0x2c, 0x31, 0x32, 0x33, 0x0d, 0x0a, 0xb2, 0xe2, 0xca, 0xd4, 0xbd, 0xe1, 0xca, 0xf8,
  ]);
  fs.writeFileSync(gbPath, gbBytes);
  const gbExpected = new TextDecoder('gb18030').decode(gbBytes);
  const gbChunks = await readAllTextChunks(gbPath, { maxBytes: 15 });
  assert.ok(gbChunks.length > 1, 'GB18030 fixture should span multiple chunks');
  assert.equal(gbChunks.map((c) => c.text).join(''), gbExpected);
  assert.equal(gbChunks[gbChunks.length - 1].bytesRead, gbBytes.length);
  assert.equal(gbChunks[gbChunks.length - 1].truncated, false);
});

test('readQuickLookPreview single-request boundary: default 128KiB chunk reports nextCursor only when more bytes remain', async (t) => {
  const tmpDir = useTempDir(t);
  const bigContent = 'HEAD ' + 'x'.repeat(128 * 1024);
  const bigPath = path.join(tmpDir, 'big-default.txt');
  fs.writeFileSync(bigPath, bigContent, 'utf8');
  const bigTotal = fs.statSync(bigPath).size;

  const first = await readQuickLookPreview(bigPath);
  assert.equal(first.ok, true);
  assert.equal(first.preview.kind, 'text');
  assert.equal(first.preview.text, bigContent.slice(0, 128 * 1024));
  assert.equal(first.preview.truncated, true);
  assert.equal(typeof first.preview.nextCursor, 'string');
  assert.ok(first.preview.nextCursor.length > 0);
  assert.equal(first.preview.bytesRead, 128 * 1024);

  const second = await readQuickLookPreview(bigPath, { cursor: first.preview.nextCursor });
  assert.equal(second.ok, true);
  assert.equal(second.preview.text, bigContent.slice(128 * 1024));
  assert.equal(second.preview.truncated, false);
  assert.ok(second.preview.nextCursor === null || second.preview.nextCursor === undefined);
  assert.equal(second.preview.bytesRead, bigTotal);

  const exactPath = path.join(tmpDir, 'exact-default.txt');
  const exactContent = 'y'.repeat(128 * 1024);
  fs.writeFileSync(exactPath, exactContent, 'utf8');
  const exactRes = await readQuickLookPreview(exactPath);
  assert.equal(exactRes.ok, true);
  assert.equal(exactRes.preview.text, exactContent);
  assert.equal(exactRes.preview.truncated, false);
  assert.ok(exactRes.preview.nextCursor === null || exactRes.preview.nextCursor === undefined);
  assert.equal(exactRes.preview.bytesRead, 128 * 1024);
});

test('readQuickLookPreview rejects malformed, mismatched and stale cursors with ok:false', async (t) => {
  const tmpDir = useTempDir(t);
  const aPath = path.join(tmpDir, 'cursor-a.txt');
  const bPath = path.join(tmpDir, 'cursor-b.txt');
  fs.writeFileSync(aPath, 'A'.repeat(60) + '\r\n结束', 'utf8');
  fs.writeFileSync(bPath, 'B'.repeat(60) + '\r\n结尾', 'utf8');

  const firstA = await readQuickLookPreview(aPath, { maxBytes: 16 });
  assert.equal(firstA.ok, true);
  assert.ok(typeof firstA.preview.nextCursor === 'string');
  const cursorA = firstA.preview.nextCursor;

  // Malformed / garbage tokens.
  for (const bad of ['', 'not-a-cursor', '%%%', 'null', '{"offset":-1}']) {
    const res = await readQuickLookPreview(aPath, { maxBytes: 16, cursor: bad });
    assert.equal(res.ok, false, `cursor ${JSON.stringify(bad)} must be rejected`);
    assert.ok(typeof res.error === 'string' && res.error.length > 0);
  }

  // Cursor issued for a different file must not be honored.
  const wrongPathRes = await readQuickLookPreview(bPath, { maxBytes: 16, cursor: cursorA });
  assert.equal(wrongPathRes.ok, false);
  assert.ok(typeof wrongPathRes.error === 'string' && wrongPathRes.error.length > 0);

  // Stale cursor after the file grows.
  fs.writeFileSync(aPath, 'A'.repeat(60) + '\r\n结束' + '\r\nAPPENDED MORE TEXT', 'utf8');
  const grownRes = await readQuickLookPreview(aPath, { maxBytes: 16, cursor: cursorA });
  assert.equal(grownRes.ok, false, 'cursor must be rejected after size change');

  // Stale cursor after the file is rewritten to the same length (content/mtime change).
  const fresh = await readQuickLookPreview(aPath, { maxBytes: 16 });
  assert.equal(fresh.ok, true);
  const freshCursor = fresh.preview.nextCursor;
  assert.ok(typeof freshCursor === 'string');
  const before = fs.statSync(aPath);
  fs.writeFileSync(aPath, fs.readFileSync(aPath, 'utf8').replace(/^A/, 'Z'), 'utf8');
  fs.utimesSync(aPath, before.atime, new Date(before.mtimeMs + 2000));
  assert.equal(fs.statSync(aPath).size, before.size);
  const rewrittenRes = await readQuickLookPreview(aPath, { maxBytes: 16, cursor: freshCursor });
  assert.equal(rewrittenRes.ok, false, 'cursor must be rejected after rewrite/mtime change');
});

test('readQuickLookPreview reconstructs a >1MiB TXT across multiple bounded requests', async (t) => {
  const tmpDir = useTempDir(t);
  const p = path.join(tmpDir, 'large-log.txt');
  const line = '2024-01-01 INFO 中文日志 🚀 payload\r\n';
  const repeat = Math.ceil((1024 * 1024 + 4096) / Buffer.byteLength(line, 'utf8'));
  const content = line.repeat(repeat);
  fs.writeFileSync(p, content, 'utf8');
  const totalBytes = fs.statSync(p).size;
  assert.ok(totalBytes > 1024 * 1024);

  const chunks = await readAllTextChunks(p, { maxBytes: 200 * 1024, maxChunks: 16 });
  assert.ok(chunks.length > 8, `expected chunks bounded at 128 KiB, got ${chunks.length}`);

  let prevBytes = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    assert.ok(chunks[i].bytesRead > prevBytes);
    assert.ok(chunks[i].bytesRead - prevBytes <= 128 * 1024);
    prevBytes = chunks[i].bytesRead;
    if (i < chunks.length - 1) {
      assert.equal(chunks[i].truncated, true);
      assert.ok(typeof chunks[i].nextCursor === 'string' && chunks[i].nextCursor.length > 0);
    }
  }
  assert.equal(chunks[chunks.length - 1].truncated, false);
  assert.ok(chunks[chunks.length - 1].nextCursor === null || chunks[chunks.length - 1].nextCursor === undefined);
  assert.equal(prevBytes, totalBytes);
  assert.equal(chunks.map((c) => c.text).join(''), content);
});

test('validateWindowsEntryName covers empty, illegal chars, control chars, dots, reserved names, length cap, and valid names', () => {
  // 1. Non-string, empty, and whitespace-only.
  for (const bad of [null, undefined, 123, '', '   ', '\t\r\n']) {
    assert.equal(validateWindowsEntryName(bad).ok, false, `must reject empty/non-string: ${JSON.stringify(bad)}`);
  }

  // 2. All Windows illegal filename characters: < > : " / \ | ? *
  for (const ch of ['<', '>', ':', '"', '/', '\\', '|', '?', '*']) {
    const res = validateWindowsEntryName(`file${ch}name.txt`);
    assert.equal(res.ok, false, `must reject illegal char ${JSON.stringify(ch)}`);
  }

  // 3. All ASCII control characters 0x00..0x1F embedded in name.
  for (let code = 0; code <= 0x1f; code += 1) {
    const res = validateWindowsEntryName(`a${String.fromCharCode(code)}b.txt`);
    assert.equal(res.ok, false, `must reject control char 0x${code.toString(16).padStart(2, '0')}`);
  }

  // 4. Dot navigation entries.
  for (const bad of ['.', '..', ' . ', ' .. ']) {
    assert.equal(validateWindowsEntryName(bad).ok, false, `must reject dot entry ${JSON.stringify(bad)}`);
  }

  // 5. Trailing dot rejected; leading/trailing spaces trimmed cleanly so Windows never gets a trailing-space name.
  for (const bad of ['file.', 'file..', 'file. ', 'report.txt.']) {
    assert.equal(validateWindowsEntryName(bad).ok, false, `must reject trailing dot ${JSON.stringify(bad)}`);
  }
  assert.deepEqual(validateWindowsEntryName('file '), { ok: true, name: 'file' });
  assert.deepEqual(validateWindowsEntryName('  draft.md  '), { ok: true, name: 'draft.md' });

  // 6. All Windows reserved device names: CON, PRN, AUX, NUL, COM1..9, LPT1..9 (case-insensitive & with extensions).
  const reservedBases = [
    'CON', 'PRN', 'AUX', 'NUL',
    ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
    ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
  ];
  for (const base of reservedBases) {
    for (const variant of [base, base.toLowerCase(), `${base.toLowerCase()}.txt`, `${base}.tar.gz`]) {
      const res = validateWindowsEntryName(variant);
      assert.equal(res.ok, false, `must reject reserved Windows device name: ${variant}`);
    }
  }
  for (const allowed of ['COM0', 'LPT0', 'COM10', 'LPT10', 'CON2', 'mycon.txt', 'console.js']) {
    assert.equal(validateWindowsEntryName(allowed).ok, true, `must allow non-reserved lookalike: ${allowed}`);
  }

  // 7. Length cap (> 200 rejected, including > 255).
  assert.equal(validateWindowsEntryName('a'.repeat(200)).ok, true);
  assert.equal(validateWindowsEntryName('a'.repeat(201)).ok, false);
  assert.equal(validateWindowsEntryName('a'.repeat(256)).ok, false);

  // 8. Valid Chinese, space, emoji, and bracket filenames.
  for (const good of ['测试报告.docx', 'my draft file.txt', '🚀 release notes.md', '[draft] 报告 (1).md']) {
    assert.deepEqual(validateWindowsEntryName(good), { ok: true, name: good });
  }
});

test('readQuickLookPreview locks UTF-8 BOM + bad bytes across cursors and upgrades no-BOM ASCII -> GB18030 on continuation', async (t) => {
  const tmpDir = useTempDir(t, 'win-explorer-preview-enc-');

  // 1. UTF-8 BOM + corrupt byte 0xFF in both page 1 and continuation page stays utf-8-bom (never GB18030 mojibake).
  const bomBadPath = path.join(tmpDir, 'bom-corrupt.txt');
  const bomBadBuf = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from('首段中文', 'utf8'),
    Buffer.from([0xff]),
    Buffer.from('中间内容A', 'utf8'),
    Buffer.from([0xff]),
    Buffer.from('续页中文结束', 'utf8'),
  ]);
  fs.writeFileSync(bomBadPath, bomBadBuf);

  const expectedLenient = new TextDecoder('utf-8', { fatal: false }).decode(bomBadBuf);
  const bomPage1 = await readQuickLookPreview(bomBadPath, { maxBytes: 18 });
  assert.equal(bomPage1.ok, true);
  assert.equal(bomPage1.preview.kind, 'text');
  assert.equal(bomPage1.preview.truncated, true);
  assert.match(bomPage1.preview.nextCursor, /^\d+:utf-8-bom:/);
  assert.ok(bomPage1.preview.text.includes('首段中文'));
  assert.ok(bomPage1.preview.text.includes('\uFFFD'));

  const bomChunks = await readAllTextChunks(bomBadPath, { maxBytes: 18 });
  assert.ok(bomChunks.length >= 2);
  for (let i = 0; i < bomChunks.length - 1; i += 1) {
    assert.match(bomChunks[i].nextCursor, /^\d+:utf-8-bom:/, `chunk ${i} cursor must stay utf-8-bom`);
  }
  assert.equal(bomChunks.map((c) => c.text).join(''), expectedLenient);

  // 2. No-BOM pure ASCII first page + continuation pages with GB18030 Chinese (incl. 4-byte U+20000).
  const asciiThenGbPath = path.join(tmpDir, 'ascii-then-gb18030.txt');
  const asciiHead = Buffer.from('ASCII-HEADER-LINE-01\r\n', 'ascii');
  const gbTail = Buffer.from([
    0xd6, 0xd0, 0xce, 0xc4, // "中文"
    0x95, 0x32, 0x82, 0x36, // U+20000 "𠀀" (4-byte GB18030)
    0xb2, 0xe2, 0xca, 0xd4, // "测试"
    0xbd, 0xe1, 0xca, 0xf8, // "结束"
  ]);
  fs.writeFileSync(asciiThenGbPath, Buffer.concat([asciiHead, gbTail]));

  const gbFirst = await readQuickLookPreview(asciiThenGbPath, { maxBytes: asciiHead.length });
  assert.equal(gbFirst.ok, true);
  assert.equal(gbFirst.preview.kind, 'text');
  assert.equal(gbFirst.preview.text, 'ASCII-HEADER-LINE-01\r\n');
  assert.equal(gbFirst.preview.truncated, true);
  assert.match(gbFirst.preview.nextCursor, /^\d+:utf-8:/);

  const gbSecond = await readQuickLookPreview(asciiThenGbPath, { maxBytes: 10, cursor: gbFirst.preview.nextCursor });
  assert.equal(gbSecond.ok, true);
  assert.equal(gbSecond.preview.kind, 'text');
  assert.equal(gbSecond.preview.truncated, true);
  assert.match(gbSecond.preview.nextCursor, /^\d+:gb18030:/, 'continuation must auto-upgrade cursor to gb18030');

  const gbThird = await readQuickLookPreview(asciiThenGbPath, { maxBytes: 10, cursor: gbSecond.preview.nextCursor });
  assert.equal(gbThird.ok, true);
  assert.equal(gbThird.preview.kind, 'text');
  assert.equal(gbThird.preview.truncated, false);
  assert.equal(gbFirst.preview.text + gbSecond.preview.text + gbThird.preview.text, 'ASCII-HEADER-LINE-01\r\n中文\u{20000}测试结束');
});

test('readImagePreviewDataUrl skips GDI+ thumbnail for local path resolving to remote UNC and reports realpath timeout', async (t) => {
  const tmpDir = useTempDir(t, 'win-explorer-img-remote-');
  t.after(() => resetRemoteProbeState());
  resetRemoteProbeState();

  const imgPath = path.join(tmpDir, 'large-link.png');
  const largeSize = 250 * 1024; // > 200 KiB MAX_DIRECT_THUMB_BYTES
  fs.writeFileSync(imgPath, Buffer.alloc(largeSize, 0x41));

  let gdiThumbCalls = 0;
  const mockShell = {
    makeImageThumb: async () => {
      gdiThumbCalls += 1;
      return { dataUrl: 'data:image/png;base64,AAAA', width: 10, height: 10 };
    },
  };

  // 1. Local path resolving to remote UNC skips shell.makeImageThumb and returns remote skip hint.
  const origRealpath = fs.promises.realpath;
  const rpMock = t.mock.method(fs.promises, 'realpath', async (p, ...rest) => {
    if (p === imgPath) return '\\\\nas\\share\\large-link.png';
    return origRealpath.call(fs.promises, p, ...rest);
  });

  const remoteResolvedRes = await readImagePreviewDataUrl(imgPath, {
    maxDim: 256,
    shell: mockShell,
    knownDrives: SAMPLE_DRIVES,
    prefetchedMeta: {
      exists: true,
      isDirectory: false,
      isBrokenLink: false,
      size: largeSize,
      path: imgPath,
      name: 'large-link.png',
      ext: '.png',
    },
  });
  assert.equal(gdiThumbCalls, 0, 'GDI+ makeImageThumb must be skipped when realpath resolves to remote UNC');
  assert.equal(remoteResolvedRes.ok, false);
  assert.match(remoteResolvedRes.error, /网络路径图片较大，已跳过缩略图生成/);
  rpMock.mock.restore();

  // 2a. Remote path with hanging realpath returns Chinese timeout error.
  resetRemoteProbeState();
  const slowRemoteImg = 'Z:\\slow\\photo.png';
  const origLstat = fs.promises.lstat;
  const lstatMock = t.mock.method(fs.promises, 'lstat', async (p, ...rest) => {
    if (p === slowRemoteImg) return { isSymbolicLink: () => false };
    if (p === imgPath) return { isSymbolicLink: () => true };
    return origLstat.call(fs.promises, p, ...rest);
  });
  const origReadlink = fs.promises.readlink;
  const readlinkMock = t.mock.method(fs.promises, 'readlink', async (p, ...rest) => {
    if (p === imgPath) return '\\\\offline-nas\\share\\photo.png';
    return origReadlink.call(fs.promises, p, ...rest);
  });
  const slowRpMock = t.mock.method(fs.promises, 'realpath', async (p, ...rest) => {
    if (p === slowRemoteImg || p === imgPath) {
      await new Promise((r) => setTimeout(r, 200));
      return '\\\\offline-nas\\share\\photo.png';
    }
    return origRealpath.call(fs.promises, p, ...rest);
  });

  const remoteTimeoutRes = await readImagePreviewDataUrl(slowRemoteImg, {
    maxDim: 256,
    shell: mockShell,
    knownDrives: SAMPLE_DRIVES,
    remoteTimeoutMs: 40,
  });
  assert.equal(remoteTimeoutRes.ok, false);
  assert.match(remoteTimeoutRes.error, /超时/);

  // 2b. Local symlink pointing to remote UNC with hanging realpath also returns Chinese timeout error.
  resetRemoteProbeState();
  const symlinkTimeoutRes = await readImagePreviewDataUrl(imgPath, {
    maxDim: 256,
    shell: mockShell,
    knownDrives: SAMPLE_DRIVES,
    remoteTimeoutMs: 40,
  });
  assert.equal(symlinkTimeoutRes.ok, false);
  assert.match(symlinkTimeoutRes.error, /超时/);
  assert.equal(gdiThumbCalls, 0);

  slowRpMock.mock.restore();
  readlinkMock.mock.restore();
  lstatMock.mock.restore();
});

test('readImagePreviewDataUrl prevents TOCTOU over-read, enforces format-specific 1 MiB caps, and blocks OneDrive placeholder fallback', async (t) => {
  const tmpDir = useTempDir(t, 'win-explorer-img-caps-');

  // 1) .ico is excluded from GDI+ and capped at 700 KiB; .webp/.gif/.svg follow the same 700 KiB cap.
  let gdiCalls = 0;
  const mockShell = {
    makeImageThumb: async () => {
      gdiCalls += 1;
      return { dataUrl: 'data:image/jpeg;base64,QUFB', width: 100, height: 100, origWidth: 800, origHeight: 600 };
    },
  };

  for (const [ext, mime] of [
    ['.ico', 'image/x-icon'],
    ['.webp', 'image/webp'],
    ['.gif', 'image/gif'],
    ['.svg', 'image/svg+xml'],
  ]) {
    const okFile = path.join(tmpDir, `ok-650k${ext}`);
    fs.writeFileSync(okFile, Buffer.alloc(650 * 1024, 0x41));
    const okRes = await readImagePreviewDataUrl(okFile, { maxDim: 1200, shell: mockShell });
    assert.equal(okRes.ok, true, `${ext} at 650 KiB should succeed via direct read`);
    assert.ok(okRes.dataUrl.startsWith(`data:${mime};base64,`));
    assert.ok(okRes.dataUrl.length < 950 * 1024, `${ext} dataUrl must stay below 950 KiB redline`);

    const bigFile = path.join(tmpDir, `big-720k${ext}`);
    fs.writeFileSync(bigFile, Buffer.alloc(720 * 1024, 0x42));
    const bigRes = await readImagePreviewDataUrl(bigFile, { maxDim: 1200, shell: mockShell });
    assert.equal(bigRes.ok, false, `${ext} at 720 KiB must be rejected`);
    assert.match(bigRes.error, /图片体积过大，请使用侧栏或默认程序查看/);
  }
  assert.equal(gdiCalls, 0, '.ico/.webp/.gif/.svg must never be sent to GDI+');

  // 2) GDI+ raster (.png/.jpg) > 512 KiB in full preview (maxDim > 320) prefers GDI+ resize; <= 512 KiB reads directly.
  const midPng = path.join(tmpDir, 'mid-400k.png');
  fs.writeFileSync(midPng, Buffer.alloc(400 * 1024, 0x89));
  const midRes = await readImagePreviewDataUrl(midPng, { maxDim: 1200, shell: mockShell });
  assert.equal(midRes.ok, true);
  assert.ok(midRes.dataUrl.startsWith('data:image/png;base64,'));
  assert.equal(gdiCalls, 0, '400 KiB PNG <= 512 KiB reads directly without GDI+');

  const bigPng = path.join(tmpDir, 'big-600k.png');
  fs.writeFileSync(bigPng, Buffer.alloc(600 * 1024, 0x89));
  const bigPngRes = await readImagePreviewDataUrl(bigPng, { maxDim: 1200, shell: mockShell });
  assert.equal(bigPngRes.ok, true);
  assert.equal(bigPngRes.dataUrl, 'data:image/jpeg;base64,QUFB');
  assert.equal(gdiCalls, 1, '600 KiB PNG (> 512 KiB) at maxDim=1200 must use GDI+ resize');

  // 3) TOCTOU: stale prefetchedMeta says 100 B, but live file on disk is 750 KiB -> rejected via handle.stat() without full read.
  const grownWebp = path.join(tmpDir, 'grown.webp');
  fs.writeFileSync(grownWebp, Buffer.alloc(750 * 1024, 0x52));
  const grownRes = await readImagePreviewDataUrl(grownWebp, {
    maxDim: 1200,
    prefetchedMeta: { exists: true, isDirectory: false, isBrokenLink: false, isSymlink: false, size: 100 },
  });
  assert.equal(grownRes.ok, false);
  assert.match(grownRes.error, /图片体积过大，请使用侧栏或默认程序查看/);

  // 4) TOCTOU: stale prefetchedMeta says 100 B, live PNG is 600 KiB -> handle.stat() triggers GDI+ resize.
  const grownPngRes = await readImagePreviewDataUrl(bigPng, {
    maxDim: 1200,
    shell: mockShell,
    prefetchedMeta: { exists: true, isDirectory: false, isBrokenLink: false, isSymlink: false, size: 100 },
  });
  assert.equal(grownPngRes.ok, true);
  assert.equal(gdiCalls, 2, 'live handle.stat() > 512 KiB must reroute to GDI+');

  // 5) TOCTOU during read: handle.stat() lies (100 B) while concurrent writer streams > 700 KiB -> bounded cap+1 stops read immediately.
  const streamTarget = path.join(tmpDir, 'streaming-grow.webp');
  fs.writeFileSync(streamTarget, Buffer.alloc(100, 0x52));
  const origOpen = fs.promises.open;
  let bytesPulled = 0;
  let closed = false;
  const openMock = t.mock.method(fs.promises, 'open', async (p, ...rest) => {
    if (String(p).toLowerCase() === streamTarget.toLowerCase()) {
      return {
        stat: async () => ({ size: 100 }),
        read: async (buf, offset, length) => {
          const chunk = Math.min(length, 64 * 1024);
          buf.fill(0x52, offset, offset + chunk);
          bytesPulled += chunk;
          return { bytesRead: chunk, buffer: buf };
        },
        close: async () => {
          closed = true;
        },
      };
    }
    return origOpen.call(fs.promises, p, ...rest);
  });
  const streamRes = await readImagePreviewDataUrl(streamTarget, {
    maxDim: 1200,
    prefetchedMeta: { exists: true, isDirectory: false, isBrokenLink: false, isSymlink: false, size: 100 },
  });
  openMock.mock.restore();
  assert.equal(streamRes.ok, false);
  assert.match(streamRes.error, /图片体积过大，请使用侧栏或默认程序查看/);
  assert.equal(bytesPulled, 700 * 1024 + 1, 'read loop must stop at cap + 1 bytes without reading unbounded data');
  assert.equal(closed, true, 'file handle must always be closed after bounded overflow');

  // 6) CLOUD_PLACEHOLDER error from makeImageThumb returns friendly Chinese hint and NEVER falls back to direct file read.
  let directOpenCount = 0;
  const openSpy = t.mock.method(fs.promises, 'open', async (p, ...rest) => {
    if (String(p).toLowerCase() === bigPng.toLowerCase()) {
      directOpenCount += 1;
    }
    return origOpen.call(fs.promises, p, ...rest);
  });
  const cloudShell = {
    makeImageThumb: async () => {
      throw new Error('CLOUD_PLACEHOLDER: 该文件为 OneDrive 仅联机占位文件，未下载到本地');
    },
  };
  const cloudRes = await readImagePreviewDataUrl(bigPng, { maxDim: 1200, shell: cloudShell });
  openSpy.mock.restore();
  assert.equal(cloudRes.ok, false);
  assert.match(cloudRes.error, /OneDrive.*占位/);
  assert.equal(directOpenCount, 0, 'CLOUD_PLACEHOLDER must never fall back to direct read and trigger hydration');
});

test('readQuickLookPreview preserves UTF-8 cursor pagination across stray bad byte and mixed GBK error line', async (t) => {
  const tmpDir = useTempDir(t, 'win-explorer-preview-mixed-utf8-');
  const mixedPath = path.join(tmpDir, 'mixed-log.txt');
  const page1Bytes = Buffer.concat([
    Buffer.from('第一页正常中文日志条目一\n第二行正常中文日志条目二\n', 'utf8'),
    Buffer.from([0xb4, 0xed, 0xce, 0xf3, 0x3a, 0x20, 0xbe, 0xdc, 0xbe, 0xf8, 0xb7, 0xc3, 0xce, 0xca, 0x0a]), // GBK "错误: 拒绝访问\n"
    Buffer.from('坏字节:', 'utf8'),
    Buffer.from([0xff]),
    Buffer.from('仍然正常\n', 'utf8'),
  ]);
  const page2Bytes = Buffer.from('第二页纯正中文内容保持UTF8游标正常续读\n', 'utf8');
  fs.writeFileSync(mixedPath, Buffer.concat([page1Bytes, page2Bytes]));

  const p1 = await readQuickLookPreview(mixedPath, { maxBytes: page1Bytes.length });
  assert.equal(p1.ok, true);
  assert.equal(p1.preview.kind, 'text');
  assert.equal(p1.preview.truncated, true);
  assert.match(p1.preview.nextCursor, /^\d+:utf-8:/, 'cursor must stay utf-8 instead of locking to gb18030');
  assert.ok(p1.preview.text.includes('第一页正常中文日志条目一'));
  assert.ok(p1.preview.text.includes('错误: 拒绝访问'));
  assert.ok(p1.preview.text.includes('坏字节:\uFFFD仍然正常'));

  const p2 = await readQuickLookPreview(mixedPath, { maxBytes: 128, cursor: p1.preview.nextCursor });
  assert.equal(p2.ok, true);
  assert.equal(p2.preview.kind, 'text');
  assert.equal(p2.preview.truncated, false);
  assert.equal(p2.preview.text, '第二页纯正中文内容保持UTF8游标正常续读\n');
});
