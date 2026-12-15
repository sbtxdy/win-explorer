import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  MAX_HTML_PREVIEW_BYTES,
  MAX_HTML_SRCDOC_JSON_BYTES,
  buildHtmlPreviewCsp,
  injectHtmlPreviewHead,
  isHtmlExt,
  readHtmlPreview,
  readImagePreviewDataUrl,
  readQuickLookPreview,
  validateWindowsEntryName,
} from '../server/file-preview.mjs';
import { isBinaryExt } from '../server/preview-common.mjs';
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

  // 7. Length cap (> 255 rejected, matching NTFS native limit).
  assert.equal(validateWindowsEntryName('a'.repeat(200)).ok, true);
  assert.equal(validateWindowsEntryName('a'.repeat(255)).ok, true);
  const tooLong = validateWindowsEntryName('a'.repeat(256));
  assert.equal(tooLong.ok, false);
  assert.match(tooLong.error, /255/);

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

test('OneDrive placeholder guard blocks direct reads for small images, webp, text, HTML, and symlink targets', async (t) => {
  const tmpDir = useTempDir(t, 'win-explorer-cloud-guard-');
  const smallPng = path.join(tmpDir, 'small.png');
  const midWebp = path.join(tmpDir, 'photo.webp');
  const noteTxt = path.join(tmpDir, 'note.txt');
  const pageHtml = path.join(tmpDir, 'page.html');
  const linkTxt = path.join(tmpDir, 'link-to-cloud.txt');
  const linkImg = path.join(tmpDir, 'link-to-cloud.png');
  const linkHtml = path.join(tmpDir, 'link-to-cloud.html');
  const realCloudTxt = path.join(tmpDir, 'real-cloud.txt');
  const realCloudImg = path.join(tmpDir, 'real-cloud.png');
  const realCloudHtml = path.join(tmpDir, 'real-cloud.html');

  fs.writeFileSync(smallPng, Buffer.alloc(16 * 1024, 0x89));
  fs.writeFileSync(midWebp, Buffer.alloc(300 * 1024, 0x52));
  fs.writeFileSync(noteTxt, 'hello cloud note\n', 'utf8');
  fs.writeFileSync(pageHtml, '<!DOCTYPE html><html><body>hi</body></html>', 'utf8');
  fs.writeFileSync(linkTxt, 'placeholder-link', 'utf8');
  fs.writeFileSync(linkImg, Buffer.alloc(8 * 1024, 0x89));
  fs.writeFileSync(linkHtml, '<h1>link</h1>', 'utf8');
  fs.writeFileSync(realCloudTxt, 'real cloud text', 'utf8');
  fs.writeFileSync(realCloudImg, Buffer.alloc(8 * 1024, 0x89));
  fs.writeFileSync(realCloudHtml, '<h1>real cloud html</h1>', 'utf8');

  const cloudTargets = new Set([
    smallPng.toLowerCase(),
    midWebp.toLowerCase(),
    noteTxt.toLowerCase(),
    pageHtml.toLowerCase(),
    realCloudTxt.toLowerCase(),
    realCloudImg.toLowerCase(),
    realCloudHtml.toLowerCase(),
  ]);

  const symlinkMap = new Map([
    [linkTxt.toLowerCase(), realCloudTxt],
    [linkImg.toLowerCase(), realCloudImg],
    [linkHtml.toLowerCase(), realCloudHtml],
  ]);

  const origOpen = fs.promises.open;
  const origLstat = fs.promises.lstat;
  const origStat = fs.promises.stat;
  const origReadlink = fs.promises.readlink;
  const origRealpath = fs.promises.realpath;
  const openedPaths = [];
  t.mock.method(fs.promises, 'open', async (p, ...rest) => {
    openedPaths.push(String(p));
    return origOpen.call(fs.promises, p, ...rest);
  });
  t.mock.method(fs.promises, 'lstat', async (p, ...rest) => {
    const mapped = symlinkMap.get(String(p).toLowerCase());
    if (mapped) {
      const st = await origLstat.call(fs.promises, mapped, ...rest);
      return {
        isSymbolicLink: () => true,
        isDirectory: () => false,
        size: st.size,
        mtimeMs: st.mtimeMs,
      };
    }
    return origLstat.call(fs.promises, p, ...rest);
  });
  t.mock.method(fs.promises, 'stat', async (p, ...rest) => {
    const mapped = symlinkMap.get(String(p).toLowerCase());
    if (mapped) return origStat.call(fs.promises, mapped, ...rest);
    return origStat.call(fs.promises, p, ...rest);
  });
  t.mock.method(fs.promises, 'readlink', async (p, ...rest) => {
    const mapped = symlinkMap.get(String(p).toLowerCase());
    if (mapped) return mapped;
    return origReadlink.call(fs.promises, p, ...rest);
  });
  t.mock.method(fs.promises, 'realpath', async (p, ...rest) => {
    const mapped = symlinkMap.get(String(p).toLowerCase());
    if (mapped) return mapped;
    return origRealpath.call(fs.promises, p, ...rest);
  });

  const probedTargets = [];
  let gdiCalls = 0;
  const cloudShell = {
    isCloudPlaceholder: async (p) => {
      probedTargets.push(String(p));
      return cloudTargets.has(String(p).toLowerCase());
    },
    makeImageThumb: async () => {
      gdiCalls += 1;
      return { dataUrl: 'data:image/png;base64,AAAA', width: 1, height: 1 };
    },
  };

  // 1) Small PNG (<= 512 KiB full & <= 200 KiB thumb) blocked before direct read.
  const pngFull = await readImagePreviewDataUrl(smallPng, { maxDim: 1200, shell: cloudShell });
  assert.equal(pngFull.ok, false);
  assert.match(pngFull.error, /OneDrive.*占位/);
  const pngThumb = await readImagePreviewDataUrl(smallPng, { maxDim: 256, shell: cloudShell });
  assert.equal(pngThumb.ok, false);
  assert.match(pngThumb.error, /OneDrive.*占位/);

  // 2) <= 700 KiB .webp blocked before direct read.
  const webpRes = await readImagePreviewDataUrl(midWebp, { maxDim: 1200, shell: cloudShell });
  assert.equal(webpRes.ok, false);
  assert.match(webpRes.error, /OneDrive.*占位/);

  // 3) Text file blocked in readQuickLookPreview.
  const txtRes = await readQuickLookPreview(noteTxt, { shell: cloudShell });
  assert.equal(txtRes.ok, true);
  assert.equal(txtRes.preview.kind, 'binary');
  assert.match(txtRes.preview.reason, /OneDrive.*占位/);

  // 4) HTML file blocked in readHtmlPreview.
  const htmlRes = await readHtmlPreview(pageHtml, { shell: cloudShell });
  assert.equal(htmlRes.ok, false);
  assert.match(htmlRes.error, /OneDrive.*占位/);

  // 5) Local symlinks pointing to cloud placeholder files dereference before checking placeholder.
  const linkTxtRes = await readQuickLookPreview(linkTxt, { shell: cloudShell });
  assert.equal(linkTxtRes.ok, true);
  assert.equal(linkTxtRes.preview.kind, 'binary');
  assert.match(linkTxtRes.preview.reason, /OneDrive.*占位/);

  const linkImgRes = await readImagePreviewDataUrl(linkImg, { maxDim: 1200, shell: cloudShell });
  assert.equal(linkImgRes.ok, false);
  assert.match(linkImgRes.error, /OneDrive.*占位/);

  const linkHtmlRes = await readHtmlPreview(linkHtml, { shell: cloudShell });
  assert.equal(linkHtmlRes.ok, false);
  assert.match(linkHtmlRes.error, /OneDrive.*占位/);

  assert.equal(openedPaths.length, 0, 'OneDrive cloud placeholder interception must never open file contents');
  assert.equal(gdiCalls, 0);
  assert.ok(probedTargets.some((p) => p.toLowerCase() === realCloudTxt.toLowerCase()));
  assert.ok(probedTargets.some((p) => p.toLowerCase() === realCloudImg.toLowerCase()));
  assert.ok(probedTargets.some((p) => p.toLowerCase() === realCloudHtml.toLowerCase()));

  // 6) Fail-open when shell.isCloudPlaceholder throws, and remote paths bypass local placeholder check.
  const throwingShell = {
    isCloudPlaceholder: async () => {
      throw new Error('helper unavailable');
    },
  };
  const failOpenTxt = await readQuickLookPreview(noteTxt, { shell: throwingShell });
  assert.equal(failOpenTxt.ok, true);
  assert.equal(failOpenTxt.preview.kind, 'text');
  assert.equal(failOpenTxt.preview.text, 'hello cloud note\n');

  const failOpenHtml = await readHtmlPreview(pageHtml, { shell: throwingShell });
  assert.equal(failOpenHtml.ok, true);
  assert.ok(failOpenHtml.html.srcdoc.includes('<body>hi</body>'));

  let remotePlaceholderCalls = 0;
  const remoteCheckShell = {
    isCloudPlaceholder: async () => {
      remotePlaceholderCalls += 1;
      return true;
    },
  };
  const remoteImgRes = await readImagePreviewDataUrl(smallPng, {
    maxDim: 1200,
    isRemote: true,
    shell: remoteCheckShell,
  });
  assert.equal(remoteImgRes.ok, true);
  assert.equal(remotePlaceholderCalls, 0, 'remote paths must not call local isCloudPlaceholder');

  // 7) Newly added binary extensions short-circuit as binary in readQuickLookPreview without opening disk.
  const addedBinaryExts = [
    '.db', '.db3', '.sqlite-wal', '.sqlite-shm', '.sqlite3-wal', '.sqlite3-shm',
    '.cbz', '.xpi', '.tbz2', '.txz', '.ogv', '.oga',
  ];
  openedPaths.length = 0;
  for (const ext of addedBinaryExts) {
    assert.equal(isBinaryExt(ext), true, `expected ${ext} in BINARY_EXTS`);
    const binFile = path.join(tmpDir, `sample${ext}`);
    fs.writeFileSync(binFile, 'plain ascii bytes', 'utf8');
    const r = await readQuickLookPreview(binFile);
    assert.equal(r.ok, true);
    assert.equal(r.preview.kind, 'binary', `${ext} must short-circuit as binary preview`);
  }
  assert.equal(openedPaths.length, 0, 'binary extensions must not open file handle');

  // 8) GDI+ fallback to direct read (e.g. .bmp or makeImageThumb returning null) still checks isCloudPlaceholder before opening disk.
  const cloudBmp = path.join(tmpDir, 'cloud-fallback.bmp');
  fs.writeFileSync(cloudBmp, Buffer.from('BM' + '\x00'.repeat(64), 'latin1'));
  openedPaths.length = 0;
  let fallbackGdiCalls = 0;
  const fallbackShell = {
    makeImageThumb: async () => {
      fallbackGdiCalls += 1;
      return null;
    },
    isCloudPlaceholder: async (p) => String(p).toLowerCase() === cloudBmp.toLowerCase(),
  };
  const bmpRes = await readImagePreviewDataUrl(cloudBmp, { maxDim: 1200, shell: fallbackShell });
  assert.equal(fallbackGdiCalls, 1);
  assert.equal(bmpRes.ok, false);
  assert.match(bmpRes.error, /OneDrive.*占位/);
  assert.equal(openedPaths.length, 0, 'GDI+ fallback must check isCloudPlaceholder before direct open');
});

test('injectHtmlPreviewHead and readHtmlPreview enforce CSP, theme shim, data-class safety, size caps, encoding, and symlink ext checks', async (t) => {
  assert.equal(isHtmlExt('.html'), true);
  assert.equal(isHtmlExt('HTM'), true);
  assert.equal(isHtmlExt('.svg'), false);
  assert.equal(isHtmlExt('.txt'), false);
  assert.equal(isHtmlExt(''), false);

  const staticCsp = buildHtmlPreviewCsp({ allowScripts: false });
  assert.equal(staticCsp.includes('script-src'), false);
  assert.ok(staticCsp.includes("default-src 'none'"));
  assert.ok(staticCsp.includes("connect-src 'none'"));
  assert.ok(staticCsp.includes("frame-src 'none'"));
  assert.ok(staticCsp.includes("object-src 'none'"));
  assert.ok(staticCsp.includes("base-uri 'none'"));
  assert.ok(staticCsp.includes("form-action 'none'"));

  const scriptCsp = buildHtmlPreviewCsp({ allowScripts: true });
  assert.ok(scriptCsp.includes("script-src 'unsafe-inline' https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js"));
  assert.ok(scriptCsp.includes("connect-src 'none'"));

  // Theme shim & CSP meta order, quoted '>' attr, '$&' body, and data-class preservation.
  const rawHtml =
    '<!-- <html> -->\n<!DOCTYPE html><html data-class="dark" data-expr="a>b"><head><link rel="stylesheet" href="a.css"><script>window.x=1</script></head><body>$&</body></html>';
  const injectedLight = injectHtmlPreviewHead(rawHtml, { allowScripts: false, theme: 'light' });
  assert.ok(injectedLight.includes('<html data-class="dark" data-expr="a>b" class="light">'), 'must not mistake data-class for class');
  const cspIdx = injectedLight.indexOf('<meta http-equiv="Content-Security-Policy"');
  const styleIdx = injectedLight.indexOf('<style data-win-explorer-theme-shim="1">');
  const linkIdx = injectedLight.indexOf('<link rel="stylesheet"');
  const scriptIdx = injectedLight.indexOf('<script>window.x=1</script>');
  assert.ok(cspIdx > 0 && styleIdx > cspIdx && linkIdx > styleIdx && scriptIdx > styleIdx);
  assert.ok(injectedLight.includes('--card: #f5f5f7'));
  assert.ok(injectedLight.includes('<body>$&</body>'));

  // Existing class alongside data-class preserves whitespace and both attributes cleanly.
  const bothAttrs = injectHtmlPreviewHead(
    '<!DOCTYPE html><html data-class="keep" class="app-root"><head></head><body>ok</body></html>',
    { allowScripts: true, theme: 'dark' }
  );
  assert.ok(bothAttrs.includes('<html data-class="keep" class="app-root dark">'));
  assert.ok(bothAttrs.includes('--card: #1c1c1e'));
  assert.ok(bothAttrs.includes('tailwindcss.min.js'));

  // Script-leading fragment: CSP meta must precede <script> and never rewrite tags inside script strings.
  const fragment = '<script>const tpl = "<!DOCTYPE html><html><head></head></html>";</script><head></head><div>hi</div>';
  const injectedFrag = injectHtmlPreviewHead(fragment, { allowScripts: false, theme: 'light' });
  assert.ok(injectedFrag.startsWith('<meta http-equiv="Content-Security-Policy"'));
  assert.ok(injectedFrag.indexOf('<meta http-equiv="Content-Security-Policy"') < injectedFrag.indexOf('<script>'));
  assert.ok(injectedFrag.includes('const tpl = "<!DOCTYPE html><html><head></head></html>";'));

  // Adversarial malformed preambles must NEVER push <meta CSP> into <body> or after attacker tags.
  const adversarialPayloads = [
    ['leading non-whitespace text', 'x<head><script src="https://www.gstatic.com/evil.js"></script></head>', 'x<head>'],
    ['abrupt comment <!-->', '<!--><img src="https://www.gstatic.com/x"><!-- --><head></head>', '<img'],
    ['abrupt comment <!--->', '<!---><script>evil()</script><!-- --><head></head>', '<script>'],
    ['bang comment --!>', '<!-- --!><script>evil()</script><!-- --><head></head>', '<script>'],
    ['bogus doctype quote', '<!doctype html " ><script>evil()</script> "><head></head>', '<script>'],
    ['bogus PI quote', '<?xml a="><script>evil()</script> "><head></head>', '<script>'],
    ['stray closing tag quote', '</" ><script>evil()</script> "><head></head>', '<script>'],
    ['stray < non-letter', '<1><head><script>evil()</script></head>', '<1>'],
    ['stray quote in html attr name', '<html "><script>evil()</script> "><head></head>', '<script>'],
    ['leading = quote in <head>', '<head ="><body><img src="https://evil.test/x">">', '<body>'],
    ['leading = quote in <html>', '<html ="><body><img src="https://evil.test/x">">', '<body>'],
    ['slash then = quote in <head>', '<head a/="><body><img src="https://evil.test/x">">', '<body>'],
    ['NBSP before <head>', '\u00A0<head><img src="https://evil.test/x"></head>', '\u00A0<head>'],
    ['vertical tab before <head>', '\u000B<head><img src="https://evil.test/x"></head>', '\u000B<head>'],
    ['ideographic space before <head>', '\u3000<head><img src="https://evil.test/x"></head>', '\u3000<head>'],
    ['BOM before <head>', '\uFEFF<head><img src="https://evil.test/x"></head>', '\uFEFF<head>'],
    ['doctype + NBSP before <head>', '<!DOCTYPE html>\u00A0<head><img src="https://evil.test/x"></head>', '\u00A0<head>'],
    ['NBSP in <head> tag name', '<head\u00A0><img src="https://evil.test/x"></head>', '<head\u00A0>'],
    ['NBSP after = before quote in <head>', '<head a=\u00A0"><body><img src="https://evil.test/x">">', '<body>'],
  ];
  for (const [label, payload, attackerToken] of adversarialPayloads) {
    const out = injectHtmlPreviewHead(payload, { allowScripts: true, theme: 'light' });
    const metaPos = out.indexOf('<meta http-equiv="Content-Security-Policy"');
    const atkPos = out.indexOf(attackerToken);
    assert.ok(metaPos >= 0 && atkPos > metaPos, `${label}: CSP meta must precede ${attackerToken}`);
  }

  // Leading '=' attr before a real class attr on <html> still updates class safely and keeps CSP before <body>.
  const eqThenClassOut = injectHtmlPreviewHead('<html =" class="app"><body>ok</body></html>', {
    allowScripts: false,
    theme: 'dark',
  });
  assert.ok(eqThenClassOut.includes('<html =" class="app dark">'));
  assert.ok(
    eqThenClassOut.indexOf('<meta http-equiv="Content-Security-Policy"') < eqThenClassOut.indexOf('<body>')
  );

  // Embedded class="..." substring inside another attribute value on <html> must not be hijacked.
  const attrSubstrHtml = `<html lang="en" data-note='see class="demo"'><head></head><body>ok</body></html>`;
  const attrSubstrOut = injectHtmlPreviewHead(attrSubstrHtml, { allowScripts: false, theme: 'light' });
  assert.ok(
    attrSubstrOut.includes(`<html lang="en" data-note='see class="demo"' class="light">`),
    'must not rewrite class="..." text embedded inside another attribute value'
  );

  const tmpDir = useTempDir(t, 'win-explorer-html-srcdoc-');
  const okHtml = path.join(tmpDir, 'card.html');
  const utf16Html = path.join(tmpDir, 'utf16.htm');
  const oversizedHtml = path.join(tmpDir, 'huge.html');
  const jsonBurstHtml = path.join(tmpDir, 'quotes.html');
  const binaryHtml = path.join(tmpDir, 'fake.html');
  const lateBinaryHtml = path.join(tmpDir, 'late-fake.html');
  const secretTxt = path.join(tmpDir, 'secret.txt');
  const symlinkHtml = path.join(tmpDir, 'alias.html');

  fs.writeFileSync(okHtml, '<!DOCTYPE html><html><head><title>Hi</title></head><body><h1>Demo</h1></body></html>', 'utf8');
  fs.writeFileSync(
    utf16Html,
    Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('<!DOCTYPE html><html><body>中文 UTF16</body></html>', 'utf16le')])
  );
  fs.writeFileSync(oversizedHtml, Buffer.alloc(MAX_HTML_PREVIEW_BYTES + 32, 0x20));
  // 420 KiB of double-quotes stays under 512 KiB raw cap but JSON-escapes to > 840 KiB (> 768 KiB JSON cap).
  fs.writeFileSync(jsonBurstHtml, '"'.repeat(420 * 1024), 'ascii');
  fs.writeFileSync(binaryHtml, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]));
  fs.writeFileSync(lateBinaryHtml, Buffer.concat([Buffer.from('<p>' + 'A'.repeat(10000) + '</p>', 'ascii'), Buffer.from([0x00, 0xff])]));
  fs.writeFileSync(secretTxt, 'top-secret', 'utf8');
  fs.writeFileSync(symlinkHtml, '<h1>alias</h1>', 'utf8');

  const okRes = await readHtmlPreview(okHtml, { allowScripts: true, theme: 'dark' });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.html.allowScripts, true);
  assert.equal(okRes.html.theme, 'dark');
  assert.equal(okRes.html.meta.name, 'card.html');
  assert.ok(okRes.html.srcdoc.includes('<meta http-equiv="Content-Security-Policy"'));
  assert.ok(okRes.html.srcdoc.includes('tailwindcss.min.js'));
  assert.ok(okRes.html.srcdoc.includes('<html class="dark">'));
  assert.ok(Buffer.byteLength(JSON.stringify(okRes.html.srcdoc), 'utf8') <= MAX_HTML_SRCDOC_JSON_BYTES);

  // UTF-16LE HTML decodes cleanly.
  const utf16Res = await readHtmlPreview(utf16Html, { allowScripts: false, theme: 'light' });
  assert.equal(utf16Res.ok, true);
  assert.ok(utf16Res.html.srcdoc.includes('中文 UTF16'));
  assert.ok(utf16Res.html.srcdoc.includes('<html class="light">'));

  // > 512 KiB rejected immediately and also via TOCTOU stale prefetchedMeta.
  const hugeRes = await readHtmlPreview(oversizedHtml);
  assert.equal(hugeRes.ok, false);
  assert.match(hugeRes.error, /超过 512 KiB/);

  const toctouRes = await readHtmlPreview(oversizedHtml, {
    prefetchedMeta: {
      exists: true,
      isDirectory: false,
      isBrokenLink: false,
      isSymlink: false,
      size: 64,
      path: oversizedHtml,
      name: 'huge.html',
      ext: '.html',
    },
  });
  assert.equal(toctouRes.ok, false);
  assert.match(toctouRes.error, /超过 512 KiB/);

  // Serialized JSON > 768 KiB rejected.
  const burstRes = await readHtmlPreview(jsonBurstHtml);
  assert.equal(burstRes.ok, false);
  assert.match(burstRes.error, /超过 512 KiB/);

  // Binary disguised as .html (leading or late NUL) rejected.
  const binRes = await readHtmlPreview(binaryHtml);
  assert.equal(binRes.ok, false);
  assert.match(binRes.error, /二进制|编码/);

  const lateBinRes = await readHtmlPreview(lateBinaryHtml);
  assert.equal(lateBinRes.ok, false);
  assert.match(lateBinRes.error, /二进制|编码/);

  // Symlink changing extension (.html -> .txt) rejected without opening target.
  const origRealpath = fs.promises.realpath;
  const origOpen = fs.promises.open;
  let secretOpened = 0;
  const rpMock = t.mock.method(fs.promises, 'realpath', async (p, ...rest) => {
    if (String(p).toLowerCase() === symlinkHtml.toLowerCase()) return secretTxt;
    return origRealpath.call(fs.promises, p, ...rest);
  });
  const openMock = t.mock.method(fs.promises, 'open', async (p, ...rest) => {
    if (String(p).toLowerCase() === secretTxt.toLowerCase() || String(p).toLowerCase() === symlinkHtml.toLowerCase()) {
      secretOpened += 1;
    }
    return origOpen.call(fs.promises, p, ...rest);
  });
  const symRes = await readHtmlPreview(symlinkHtml);
  rpMock.mock.restore();
  openMock.mock.restore();
  assert.equal(symRes.ok, false);
  assert.match(symRes.error, /符号链接指向不支持的 HTML 预览格式/);
  assert.equal(secretOpened, 0);
});

test('readQuickLookPreview supports tail mode (UTF-8 newline alignment + UTF-16LE BOM) and explicit encoding overrides', async (t) => {
  const tmpDir = useTempDir(t, 'win-explorer-tail-enc-');

  // 1) Large multi-line UTF-8 log with Chinese text -> tail seeks to end & aligns cleanly to full line.
  const logPath = path.join(tmpDir, 'app.log');
  const logLines = Array.from({ length: 40 }, (_, i) => `[INFO ${String(i + 1).padStart(2, '0')}] 中文日志输出记录 line-${i + 1}`);
  fs.writeFileSync(logPath, `${logLines.join('\n')}\n`, 'utf8');

  const tailRes = await readQuickLookPreview(logPath, { maxBytes: 180, mode: 'tail' });
  assert.equal(tailRes.ok, true);
  assert.equal(tailRes.preview.kind, 'text');
  assert.equal(tailRes.preview.mode, 'tail');
  assert.equal(tailRes.preview.truncated, false);
  assert.equal(tailRes.preview.truncatedStart, true);
  assert.equal(tailRes.preview.nextCursor, null);
  assert.equal(tailRes.preview.encoding, 'utf-8');
  assert.ok(tailRes.preview.text.startsWith('[INFO '), 'tail preview should align to newline boundary without partial leading line');
  assert.ok(tailRes.preview.text.includes('line-40'), 'tail preview must include the very last log line');

  // 2) Large UTF-16LE BOM file in tail mode detects BOM at offset 0 and decodes trailing lines cleanly.
  const u16BomPath = path.join(tmpDir, 'u16-bom.log');
  const u16Lines = Array.from({ length: 30 }, (_, i) => `U16-LINE-${String(i + 1).padStart(2, '0')} 日志`);
  fs.writeFileSync(
    u16BomPath,
    Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`${u16Lines.join('\n')}\n`, 'utf16le')])
  );
  const u16Tail = await readQuickLookPreview(u16BomPath, { maxBytes: 120, mode: 'tail' });
  assert.equal(u16Tail.ok, true);
  assert.equal(u16Tail.preview.kind, 'text');
  assert.equal(u16Tail.preview.mode, 'tail');
  assert.equal(u16Tail.preview.encoding, 'utf-16le');
  assert.ok(u16Tail.preview.text.includes('U16-LINE-30 日志'));

  // 3) BOM-less UTF-16LE file: auto detects NUL as binary, explicit encoding='utf-16le' decodes without eating first 2 bytes.
  const u16NoBomPath = path.join(tmpDir, 'u16-nobom.txt');
  fs.writeFileSync(u16NoBomPath, Buffer.from('Hello 世界\nLine2', 'utf16le'));
  const autoBin = await readQuickLookPreview(u16NoBomPath);
  assert.equal(autoBin.ok, true);
  assert.equal(autoBin.preview.kind, 'binary');
  const forcedU16 = await readQuickLookPreview(u16NoBomPath, { encoding: 'utf-16le' });
  assert.equal(forcedU16.ok, true);
  assert.equal(forcedU16.preview.kind, 'text');
  assert.equal(forcedU16.preview.encoding, 'utf-16le');
  assert.equal(forcedU16.preview.text, 'Hello 世界\nLine2');

  // 4) GBK bytes: auto/gb18030 decodes Chinese, explicit encoding='utf-8' stays strict UTF-8 (lenient replacement) without switching.
  const gbkPath = path.join(tmpDir, 'gbk.txt');
  // GBK bytes for "中文测试"
  fs.writeFileSync(gbkPath, Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4]));
  const gbRes = await readQuickLookPreview(gbkPath, { encoding: 'gb18030' });
  assert.equal(gbRes.ok, true);
  assert.equal(gbRes.preview.encoding, 'gb18030');
  assert.equal(gbRes.preview.text, '中文测试');
  const strictUtf8 = await readQuickLookPreview(gbkPath, { encoding: 'utf-8' });
  assert.equal(strictUtf8.ok, true);
  assert.equal(strictUtf8.preview.encoding, 'utf-8');
  assert.ok(strictUtf8.preview.text.includes('\uFFFD'));

  // 5) Single-line GBK file without newlines in tail mode must NOT skip 0x81..0xBF lead bytes as UTF-8 continuations.
  // GBK bytes for "一" = [0xD2, 0xBB], "中" = [0xD6, 0xD0], "阿" = [0xB0, 0xA2] (0xB0 matches 0x80..0xBF!).
  const singleLineGbkPath = path.join(tmpDir, 'single-line-gbk.log');
  const gbkUnit = Buffer.from([0xb0, 0xa2, 0xd6, 0xd0]); // "阿中" (4 bytes)
  const gbkLong = Buffer.concat(Array.from({ length: 64 }, () => gbkUnit)); // 256 bytes, no \n
  fs.writeFileSync(singleLineGbkPath, gbkLong);
  const gbkTail = await readQuickLookPreview(singleLineGbkPath, { maxBytes: 128, mode: 'tail', encoding: 'gb18030' });
  assert.equal(gbkTail.ok, true);
  assert.equal(gbkTail.preview.encoding, 'gb18030');
  assert.equal(gbkTail.preview.text, '阿中'.repeat(32));

  // 5b) >128 KiB single-line multi-byte UTF-8 file in tail + auto-encoding aligns across mid-character cut cleanly.
  const singleLineUtf8Path = path.join(tmpDir, 'single-line-cjk.log');
  // '中' is 3 UTF-8 bytes; 43691 * 3 = 131073 B -> default 128 KiB tail starts at offset 1 (continuation byte 0xB8).
  fs.writeFileSync(singleLineUtf8Path, '中'.repeat(43691), 'utf8');
  const singleUtf8Tail = await readQuickLookPreview(singleLineUtf8Path, { mode: 'tail', encoding: 'auto' });
  assert.equal(singleUtf8Tail.ok, true);
  assert.equal(singleUtf8Tail.preview.kind, 'text');
  assert.equal(singleUtf8Tail.preview.mode, 'tail');
  assert.equal(singleUtf8Tail.preview.encoding, 'utf-8');
  assert.equal(singleUtf8Tail.preview.truncated, false);
  assert.equal(singleUtf8Tail.preview.truncatedStart, true);
  assert.equal(singleUtf8Tail.preview.startByte, 3);
  assert.equal(singleUtf8Tail.preview.text, '中'.repeat(43690));
  assert.equal(singleUtf8Tail.preview.text.includes('\uFFFD'), false);

  // 4-byte UTF-8 emoji split mid-character (3 trailing continuation bytes) also aligns cleanly in auto tail mode.
  const singleLineEmojiPath = path.join(tmpDir, 'single-line-emoji.log');
  // '😀' is 4 UTF-8 bytes; 32768 * 4 + 1 = 131073 B -> offset 1 lands on byte 1 of first emoji (3 continuation bytes).
  fs.writeFileSync(singleLineEmojiPath, `${'😀'.repeat(32768)}A`, 'utf8');
  const singleEmojiTail = await readQuickLookPreview(singleLineEmojiPath, { mode: 'tail', encoding: 'auto' });
  assert.equal(singleEmojiTail.ok, true);
  assert.equal(singleEmojiTail.preview.kind, 'text');
  assert.equal(singleEmojiTail.preview.encoding, 'utf-8');
  assert.equal(singleEmojiTail.preview.startByte, 4);
  assert.equal(singleEmojiTail.preview.text, `${'😀'.repeat(32767)}A`);
  assert.equal(singleEmojiTail.preview.text.includes('\uFFFD'), false);

  // Auto-encoding single-line GBK file starting with 0xB0 (in 0x80..0xBF) must still decode as gb18030 without dropping bytes.
  const autoSingleGbkTail = await readQuickLookPreview(singleLineGbkPath, { maxBytes: 128, mode: 'tail', encoding: 'auto' });
  assert.equal(autoSingleGbkTail.ok, true);
  assert.equal(autoSingleGbkTail.preview.kind, 'text');
  assert.equal(autoSingleGbkTail.preview.encoding, 'gb18030');
  assert.equal(autoSingleGbkTail.preview.text, '阿中'.repeat(32));

  // 6) Binary-flagged file exposes canForceEncoding=true and permits forced UTF-8 / GB18030 decoding.
  assert.equal(autoBin.preview.canForceEncoding, true);
  const binWithNulPath = path.join(tmpDir, 'mixed-nul.dat');
  fs.writeFileSync(binWithNulPath, Buffer.from([0x41, 0x42, 0x00, 0x43, 0x44]));
  const autoNul = await readQuickLookPreview(binWithNulPath);
  assert.equal(autoNul.ok, true);
  assert.equal(autoNul.preview.kind, 'binary');
  assert.equal(autoNul.preview.canForceEncoding, true);
  const forcedUtf8Nul = await readQuickLookPreview(binWithNulPath, { encoding: 'utf-8' });
  assert.equal(forcedUtf8Nul.ok, true);
  assert.equal(forcedUtf8Nul.preview.kind, 'text');
  assert.equal(forcedUtf8Nul.preview.encoding, 'utf-8');
  assert.ok(forcedUtf8Nul.preview.text.includes('AB'));

  // 7) Forced encoding pagination preserves forced mode across cursors (even if next chunk contains NUL bytes).
  const bigNulPath = path.join(tmpDir, 'big-nul.bin');
  fs.writeFileSync(bigNulPath, Buffer.concat([Buffer.from('HEAD\x00'), Buffer.alloc(60, 0x41), Buffer.from('\x00TAIL')]));
  const forcedPage1 = await readQuickLookPreview(bigNulPath, { maxBytes: 32, encoding: 'utf-8' });
  assert.equal(forcedPage1.ok, true);
  assert.equal(forcedPage1.preview.kind, 'text');
  assert.equal(forcedPage1.preview.truncated, true);
  assert.ok(forcedPage1.preview.nextCursor);
  const forcedPage2 = await readQuickLookPreview(bigNulPath, { maxBytes: 32, cursor: forcedPage1.preview.nextCursor });
  assert.equal(forcedPage2.ok, true);
  assert.equal(forcedPage2.preview.kind, 'text');
  const forcedPage3 = forcedPage2.preview.nextCursor
    ? await readQuickLookPreview(bigNulPath, { maxBytes: 32, cursor: forcedPage2.preview.nextCursor })
    : null;
  const combined = forcedPage1.preview.text + forcedPage2.preview.text + (forcedPage3?.preview?.text || '');
  assert.ok(combined.includes('HEAD') && combined.includes('TAIL'));
});

test('readQuickLookPreview directory computes Top-8 direct children sorted by size with bounded subtree budget', async (t) => {
  const tmpDir = useTempDir(t, 'win-explorer-dir-space-');
  // Create 10 direct entries (8 files + 2 subdirs) so Top-8 truncation and sorting are exercised.
  for (let i = 1; i <= 8; i += 1) {
    fs.writeFileSync(path.join(tmpDir, `file-${i}.bin`), Buffer.alloc(i * 100, 0x41));
  }
  const tieA = path.join(tmpDir, 'tie-a.txt');
  const tieB = path.join(tmpDir, 'tie-b.txt');
  fs.writeFileSync(tieA, Buffer.alloc(500, 0x42));
  fs.writeFileSync(tieB, Buffer.alloc(500, 0x43));

  const bigSub = path.join(tmpDir, 'big-sub');
  const nested = path.join(bigSub, 'l2');
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(bigSub, 'a.dat'), Buffer.alloc(1200, 0x44));
  fs.writeFileSync(path.join(nested, 'b.dat'), Buffer.alloc(900, 0x45));

  const deepSub = path.join(tmpDir, 'deep-sub');
  const d4 = path.join(deepSub, 'd2', 'd3', 'd4');
  fs.mkdirSync(d4, { recursive: true });
  fs.writeFileSync(path.join(deepSub, 'top.dat'), Buffer.alloc(1500, 0x46));
  fs.writeFileSync(path.join(d4, 'too-deep.dat'), Buffer.alloc(5000, 0x47));

  const res = await readQuickLookPreview(tmpDir, { dirSizeMaxDepth: 2 });
  assert.equal(res.ok, true);
  assert.equal(res.preview.kind, 'directory');
  assert.equal(res.preview.childCount, 12);
  assert.equal(res.preview.dirCount, 2);
  assert.equal(res.preview.fileCount, 10);
  assert.equal(res.preview.topChildren.length, 8);

  // big-sub (2100 B, depth <= 2, not partial) must rank #1; deep-sub (1500 B, hit maxDepth=2) must rank #2 with partial=true.
  assert.equal(res.preview.topChildren[0].name, 'big-sub');
  assert.equal(res.preview.topChildren[0].isDirectory, true);
  assert.equal(res.preview.topChildren[0].size, 2100);
  assert.equal(res.preview.topChildren[0].partial, false);
  assert.equal(res.preview.topChildren[0].ext, '');

  assert.equal(res.preview.topChildren[1].name, 'deep-sub');
  assert.equal(res.preview.topChildren[1].isDirectory, true);
  assert.equal(res.preview.topChildren[1].size, 1500);
  assert.equal(res.preview.topChildren[1].partial, true);

  // Regular files sorted descending by size; equal-size tie broken by name.
  assert.equal(res.preview.topChildren[2].name, 'file-8.bin');
  assert.equal(res.preview.topChildren[2].size, 800);
  assert.equal(res.preview.topChildren[2].ext, '.bin');
  assert.equal(res.preview.topChildren[2].partial, false);
  const sizes = res.preview.topChildren.map((c) => c.size);
  for (let i = 1; i < sizes.length; i += 1) {
    assert.ok(sizes[i - 1] >= sizes[i], 'topChildren must be sorted descending by size');
  }

  // Entry-count cap marks subdir as partial=true.
  const cappedRes = await readQuickLookPreview(tmpDir, { dirSizeMaxEntries: 1 });
  const cappedBig = cappedRes.preview.topChildren.find((c) => c.name === 'big-sub');
  assert.ok(cappedBig);
  assert.equal(cappedBig.partial, true);
});

test('readQuickLookPreview resolves .lnk shortcuts to kind:shortcut and falls back to binary on error', async (t) => {
  const tmpDir = useTempDir(t, 'win-explorer-lnk-');
  const lnkFile = path.join(tmpDir, 'app.lnk');
  const realFile = path.join(tmpDir, 'target.txt');
  const realDir = path.join(tmpDir, 'target-dir');
  fs.writeFileSync(lnkFile, Buffer.from([0x4c, 0x00, 0x00, 0x00, 0x01, 0x14, 0x02, 0x00]));
  fs.writeFileSync(realFile, 'hello target', 'utf8');
  fs.mkdirSync(realDir);

  // 1) Existing file target.
  const fileShell = {
    resolveLnkTarget: async (p) => {
      assert.equal(p.toLowerCase(), lnkFile.toLowerCase());
      return {
        targetPath: realFile,
        arguments: '--verbose',
        workingDirectory: tmpDir,
        description: 'Demo shortcut',
      };
    },
  };
  const fileRes = await readQuickLookPreview(lnkFile, { shell: fileShell });
  assert.equal(fileRes.ok, true);
  assert.equal(fileRes.preview.kind, 'shortcut');
  assert.equal(fileRes.preview.ext, '.lnk');
  assert.equal(fileRes.preview.name, 'app.lnk');
  assert.equal(fileRes.preview.meta.name, 'app.lnk');
  assert.equal(fileRes.preview.targetPath, realFile);
  assert.equal(fileRes.preview.targetExists, true);
  assert.equal(fileRes.preview.targetIsDirectory, false);
  assert.equal(fileRes.preview.arguments, '--verbose');
  assert.equal(fileRes.preview.workingDirectory, tmpDir);
  assert.equal(fileRes.preview.description, 'Demo shortcut');

  // 2) Existing directory target.
  const dirRes = await readQuickLookPreview(lnkFile, {
    shell: { resolveLnkTarget: async () => ({ targetPath: realDir }) },
  });
  assert.equal(dirRes.ok, true);
  assert.equal(dirRes.preview.kind, 'shortcut');
  assert.equal(dirRes.preview.targetExists, true);
  assert.equal(dirRes.preview.targetIsDirectory, true);

  // 3) Missing target reports targetExists: false.
  const missingRes = await readQuickLookPreview(lnkFile, {
    shell: { resolveLnkTarget: async () => ({ targetPath: path.join(tmpDir, 'gone.exe') }) },
  });
  assert.equal(missingRes.ok, true);
  assert.equal(missingRes.preview.kind, 'shortcut');
  assert.equal(missingRes.preview.targetExists, false);
  assert.equal(missingRes.preview.targetIsDirectory, false);

  // 4) Throwing resolveLnkTarget or absent helper falls back cleanly to binary preview.
  const throwRes = await readQuickLookPreview(lnkFile, {
    shell: { resolveLnkTarget: async () => { throw new Error('COM failure'); } },
  });
  assert.equal(throwRes.ok, true);
  assert.equal(throwRes.preview.kind, 'binary');

  const noShellRes = await readQuickLookPreview(lnkFile);
  assert.equal(noShellRes.ok, true);
  assert.equal(noShellRes.preview.kind, 'binary');
});

test('readQuickLookPreview .lnk skips non-WSL remote UNC/network probing, probes WSL safely, and avoids local remote-negative-cache pollution (P2-1)', async (t) => {
  t.after(() => resetRemoteProbeState());
  resetRemoteProbeState();

  const tmpDir = useTempDir(t, 'win-explorer-lnk-p2-');
  const lnkFile = path.join(tmpDir, 'remote-or-local.lnk');
  const localTarget = path.join(tmpDir, 'local-app.exe');
  fs.writeFileSync(lnkFile, Buffer.from([0x4c, 0x00, 0x00, 0x00, 0x01, 0x14, 0x02, 0x00]));
  fs.writeFileSync(localTarget, 'MZ', 'utf8');

  const origLstat = fs.promises.lstat;
  const origStat = fs.promises.stat;
  const probedLstat = [];
  const probedStat = [];
  const wslFile = '\\\\wsl.localhost\\Ubuntu\\home\\dev\\run.sh';
  const wslDir = '\\\\wsl$\\Ubuntu\\home\\dev\\proj';
  const wslSlow = '\\\\wsl.localhost\\SlowDistro\\home\\dev\\hang.sh';

  t.mock.method(fs.promises, 'lstat', (target, ...rest) => {
    const s = String(target);
    probedLstat.push(s);
    if (s.toLowerCase() === wslFile.toLowerCase()) {
      return Promise.resolve({ isSymbolicLink: () => false, isDirectory: () => false, size: 12, mtimeMs: 100 });
    }
    if (s.toLowerCase() === wslDir.toLowerCase()) {
      return Promise.resolve({ isSymbolicLink: () => false, isDirectory: () => true, size: 0, mtimeMs: 100 });
    }
    if (s.toLowerCase() === wslSlow.toLowerCase()) {
      return new Promise(() => {});
    }
    return origLstat.call(fs.promises, target, ...rest);
  });
  t.mock.method(fs.promises, 'stat', (target, ...rest) => {
    probedStat.push(String(target));
    return origStat.call(fs.promises, target, ...rest);
  });

  // 1) Non-WSL remote UNC (standard, forward-slash, extended \\?\UNC\) and mapped network drives MUST NEVER be lstat/stat probed.
  const remoteTargets = [
    '\\\\evil.attacker.test\\share\\payload.exe',
    '//evil.attacker.test/share/payload.exe',
    '\\\\?\\UNC\\evil.attacker.test\\share\\payload.exe',
    'Z:\\mapped-share\\tool.exe',
  ];
  for (const remoteTarget of remoteTargets) {
    probedLstat.length = 0;
    probedStat.length = 0;
    const res = await readQuickLookPreview(lnkFile, {
      knownDrives: SAMPLE_DRIVES,
      shell: {
        resolveLnkTarget: async () => ({
          targetPath: remoteTarget,
          arguments: '--flag',
          workingDirectory: '\\\\evil.attacker.test\\share',
          description: 'Remote shortcut',
        }),
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.preview.kind, 'shortcut');
    assert.equal(res.preview.targetPath, remoteTarget);
    assert.equal(res.preview.targetExists, false);
    assert.equal(res.preview.targetIsDirectory, false);
    assert.equal(res.preview.targetProbeSkipped, true);
    assert.equal(res.preview.arguments, '--flag');
    assert.equal(
      probedLstat.some((p) => p.toLowerCase().includes('evil.attacker.test') || p.toUpperCase().startsWith('Z:')),
      false,
      `must NEVER lstat remote .lnk target ${remoteTarget}`
    );
    assert.equal(probedStat.length, 0, `must NEVER stat remote .lnk target ${remoteTarget}`);
  }

  // 2) WSL UNC targets ARE still probed (not skipped) and report file/dir existence cleanly.
  probedLstat.length = 0;
  const wslFileRes = await readQuickLookPreview(lnkFile, {
    knownDrives: SAMPLE_DRIVES,
    shell: { resolveLnkTarget: async () => ({ targetPath: wslFile }) },
  });
  assert.equal(wslFileRes.ok, true);
  assert.equal(wslFileRes.preview.kind, 'shortcut');
  assert.equal(wslFileRes.preview.targetExists, true);
  assert.equal(wslFileRes.preview.targetIsDirectory, false);
  assert.equal(wslFileRes.preview.targetProbeSkipped, undefined);
  assert.ok(probedLstat.some((p) => p.toLowerCase() === wslFile.toLowerCase()));

  const wslDirRes = await readQuickLookPreview(lnkFile, {
    knownDrives: SAMPLE_DRIVES,
    shell: { resolveLnkTarget: async () => ({ targetPath: wslDir }) },
  });
  assert.equal(wslDirRes.ok, true);
  assert.equal(wslDirRes.preview.kind, 'shortcut');
  assert.equal(wslDirRes.preview.targetExists, true);
  assert.equal(wslDirRes.preview.targetIsDirectory, true);
  assert.equal(wslDirRes.preview.targetProbeSkipped, undefined);

  // Stalled WSL target still respects remoteTimeoutMs without hanging.
  resetRemoteProbeState();
  const wslStart = Date.now();
  const wslSlowRes = await readQuickLookPreview(lnkFile, {
    knownDrives: SAMPLE_DRIVES,
    remoteTimeoutMs: 40,
    shell: { resolveLnkTarget: async () => ({ targetPath: wslSlow }) },
  });
  assert.equal(wslSlowRes.ok, true);
  assert.equal(wslSlowRes.preview.kind, 'shortcut');
  assert.equal(wslSlowRes.preview.targetExists, false);
  assert.ok(Date.now() - wslStart < 1000);

  // 3) Local .lnk target must NOT hit remote negative-cache or remote slot gate.
  resetRemoteProbeState();
  const { runRemoteIo, TIMEOUT_SENTINEL } = await import('../server/paths.mjs');
  let releaseDriveNeg;
  const poisonDrive = runRemoteIo(localTarget, 25, () => new Promise((resolve) => {
    releaseDriveNeg = () => resolve('late');
  }));
  assert.equal(await poisonDrive, TIMEOUT_SENTINEL);
  releaseDriveNeg();
  await new Promise((r) => setImmediate(r));

  // Even with local drive's root key poisoned in remoteNegativeCache, local .lnk target still probes cleanly.
  const localRes = await readQuickLookPreview(lnkFile, {
    knownDrives: SAMPLE_DRIVES,
    shell: { resolveLnkTarget: async () => ({ targetPath: localTarget }) },
  });
  assert.equal(localRes.ok, true);
  assert.equal(localRes.preview.kind, 'shortcut');
  assert.equal(localRes.preview.targetExists, true);
  assert.equal(localRes.preview.targetIsDirectory, false);
  assert.equal(localRes.preview.targetProbeSkipped, undefined);

  // Even when both global remote slow-I/O slots are saturated by stalled shares, local .lnk target is not blocked.
  resetRemoteProbeState();
  const blockers = [];
  const p1 = runRemoteIo('\\\\sat-nas-1\\share\\a.txt', 300, () => new Promise((r) => blockers.push(() => r('1'))));
  const p2 = runRemoteIo('\\\\sat-nas-2\\share\\b.txt', 300, () => new Promise((r) => blockers.push(() => r('2'))));
  const unblockedStart = Date.now();
  const localWhileSat = await readQuickLookPreview(lnkFile, {
    knownDrives: SAMPLE_DRIVES,
    shell: { resolveLnkTarget: async () => ({ targetPath: localTarget }) },
  });
  assert.equal(localWhileSat.ok, true);
  assert.equal(localWhileSat.preview.targetExists, true);
  assert.ok(Date.now() - unblockedStart < 250, 'local .lnk target probe must not queue behind remote slow-I/O slots');
  while (blockers.length > 0) blockers.shift()();
  await Promise.all([p1, p2]);
  resetRemoteProbeState();
});

test('readQuickLookPreview attaches structuredFormat hints (.csv/.tsv/.json/.jsonl/.svg) and bounded svgDataUrl', async (t) => {
  const tmpDir = useTempDir(t, 'win-explorer-structured-');
  const fixtures = [
    ['data.csv', 'name,score\nalice,95\n', 'csv'],
    ['data.tsv', 'name\tscore\nbob\t88\n', 'tsv'],
    ['config.json', '{"ok":true,"n":1}\n', 'json'],
    ['events.jsonl', '{"id":1}\n{"id":2}\n', 'jsonl'],
    ['stream.ndjson', '{"id":3}\n', 'jsonl'],
  ];
  for (const [name, content, expectedFmt] of fixtures) {
    const filePath = path.join(tmpDir, name);
    fs.writeFileSync(filePath, content, 'utf8');
    const res = await readQuickLookPreview(filePath);
    assert.equal(res.ok, true);
    assert.equal(res.preview.kind, 'text');
    assert.equal(res.preview.structuredFormat, expectedFmt);
    assert.equal(res.preview.svgDataUrl, undefined);
  }

  const plainTxt = path.join(tmpDir, 'notes.txt');
  fs.writeFileSync(plainTxt, 'plain text', 'utf8');
  const plainRes = await readQuickLookPreview(plainTxt);
  assert.equal(plainRes.preview.structuredFormat, undefined);

  // Small SVG returns kind:'text', structuredFormat:'svg', and full svgDataUrl.
  const smallSvg = path.join(tmpDir, 'icon.svg');
  const svgBody = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>';
  fs.writeFileSync(smallSvg, svgBody, 'utf8');
  const smallSvgRes = await readQuickLookPreview(smallSvg);
  assert.equal(smallSvgRes.ok, true);
  assert.equal(smallSvgRes.preview.kind, 'text');
  assert.equal(smallSvgRes.preview.structuredFormat, 'svg');
  assert.equal(smallSvgRes.preview.text, svgBody);
  assert.equal(
    smallSvgRes.preview.svgDataUrl,
    `data:image/svg+xml;base64,${Buffer.from(svgBody, 'utf8').toString('base64')}`
  );

  // Medium SVG (> 128 KiB text slice, <= 512 KiB render cap) still reads bounded full SVG for svgDataUrl.
  const midSvg = path.join(tmpDir, 'diagram.svg');
  const midSvgBody = `<svg xmlns="http://www.w3.org/2000/svg"><!-- ${'x'.repeat(160 * 1024)} --></svg>`;
  fs.writeFileSync(midSvg, midSvgBody, 'utf8');
  const midSvgRes = await readQuickLookPreview(midSvg);
  assert.equal(midSvgRes.ok, true);
  assert.equal(midSvgRes.preview.kind, 'text');
  assert.equal(midSvgRes.preview.structuredFormat, 'svg');
  assert.equal(midSvgRes.preview.truncated, true);
  assert.equal(
    midSvgRes.preview.svgDataUrl,
    `data:image/svg+xml;base64,${Buffer.from(midSvgBody, 'utf8').toString('base64')}`
  );

  // Oversized SVG (> 512 KiB) omits svgDataUrl while keeping source preview.
  const hugeSvg = path.join(tmpDir, 'huge.svg');
  fs.writeFileSync(hugeSvg, `<svg>${'y'.repeat(520 * 1024)}</svg>`, 'utf8');
  const hugeSvgRes = await readQuickLookPreview(hugeSvg);
  assert.equal(hugeSvgRes.ok, true);
  assert.equal(hugeSvgRes.preview.kind, 'text');
  assert.equal(hugeSvgRes.preview.structuredFormat, 'svg');
  assert.equal(hugeSvgRes.preview.svgDataUrl, undefined);

  // Cloud placeholder SVG is blocked before reading content.
  const cloudSvgRes = await readQuickLookPreview(smallSvg, {
    shell: { isCloudPlaceholder: async () => true },
  });
  assert.equal(cloudSvgRes.ok, true);
  assert.equal(cloudSvgRes.preview.kind, 'binary');
  assert.match(cloudSvgRes.preview.reason, /OneDrive.*占位/);
});

test('readImagePreviewDataUrl supports IShellItemImageFactory shell thumbs for .pdf/.mp4 with cloud & remote guards', async (t) => {
  const tmpDir = useTempDir(t, 'win-explorer-shell-thumb-');
  const pdfFile = path.join(tmpDir, 'manual.pdf');
  const mp4File = path.join(tmpDir, 'clip.mp4');
  fs.writeFileSync(pdfFile, '%PDF-1.4\n%%EOF\n', 'utf8');
  fs.writeFileSync(mp4File, Buffer.alloc(128, 0x00));

  const thumbCalls = [];
  const mockShell = {
    isCloudPlaceholder: async () => false,
    makeShellThumb: async (p, opts) => {
      thumbCalls.push([p, opts]);
      return { dataUrl: 'data:image/png;base64,iVBORw0KGgo=', width: 200, height: 256 };
    },
  };

  // 1) Local .pdf invokes shell.makeShellThumb with maxEdge and returns thumbSource:'shell'.
  const pdfRes = await readImagePreviewDataUrl(pdfFile, { maxDim: 256, shell: mockShell });
  assert.equal(pdfRes.ok, true);
  assert.equal(pdfRes.dataUrl, 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal(pdfRes.width, 200);
  assert.equal(pdfRes.height, 256);
  assert.equal(pdfRes.ext, '.pdf');
  assert.equal(pdfRes.mimeType, 'image/png');
  assert.equal(pdfRes.thumbSource, 'shell');
  assert.equal(typeof pdfRes.mtimeMs, 'number');
  assert.equal(thumbCalls.length, 1);
  assert.deepEqual(thumbCalls[0][1], { maxEdge: 256 });

  // 2) Local .mp4 also uses shell thumbnail.
  const mp4Res = await readImagePreviewDataUrl(mp4File, { maxDim: 160, shell: mockShell });
  assert.equal(mp4Res.ok, true);
  assert.equal(mp4Res.ext, '.mp4');
  assert.equal(mp4Res.thumbSource, 'shell');

  // 3) OneDrive cloud placeholder blocks makeShellThumb completely.
  let cloudThumbCalls = 0;
  const cloudRes = await readImagePreviewDataUrl(pdfFile, {
    maxDim: 256,
    shell: {
      isCloudPlaceholder: async () => true,
      makeShellThumb: async () => {
        cloudThumbCalls += 1;
        return { dataUrl: 'data:image/png;base64,AAAA', width: 64, height: 64 };
      },
    },
  });
  assert.equal(cloudRes.ok, false);
  assert.match(cloudRes.error, /OneDrive.*占位/);
  assert.equal(cloudThumbCalls, 0);

  // 4) Remote path blocks makeShellThumb completely.
  const callsBeforeRemote = thumbCalls.length;
  const remoteRes = await readImagePreviewDataUrl(pdfFile, {
    maxDim: 256,
    isRemote: true,
    shell: mockShell,
  });
  assert.equal(remoteRes.ok, false);
  assert.match(remoteRes.error, /网络路径/);
  assert.equal(thumbCalls.length, callsBeforeRemote);

  // 5) Without shell.makeShellThumb, .pdf returns unsupported format error cleanly.
  const noHelperRes = await readImagePreviewDataUrl(pdfFile, { maxDim: 256, shell: {} });
  assert.equal(noHelperRes.ok, false);
});
