import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readQuickLookPreview } from '../server/file-preview.mjs';
import { makeTempDir } from './helpers/fixtures.mjs';

test('readQuickLookPreview decodes UTF-16LE/BE BOM text while rejecting UTF-32LE and NUL-bearing binaries', async () => {
  const tmpDir = makeTempDir();
  try {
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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('readQuickLookPreview decodes GBK/GB18030 text and handles truncated UTF-8 multi-byte boundaries', async () => {
  const tmpDir = makeTempDir();
  try {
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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('readQuickLookPreview treats unambiguous binary extensions (e.g. .pdf) and late-offset binary bytes as binary without hurting .ts/.ps/.pl', async () => {
  const tmpDir = makeTempDir();
  try {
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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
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

test('readQuickLookPreview paginates UTF-8/emoji/CRLF text via cursors and reassembles exact original bytes at EOF', async () => {
  const tmpDir = makeTempDir();
  try {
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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('readQuickLookPreview paginates UTF-16 BOM LE/BE (surrogate pairs) and GB18030 without corrupting split units', async () => {
  const tmpDir = makeTempDir();
  try {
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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('readQuickLookPreview single-request boundary: default 128KiB chunk reports nextCursor only when more bytes remain', async () => {
  const tmpDir = makeTempDir();
  try {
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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('readQuickLookPreview rejects malformed, mismatched and stale cursors with ok:false', async () => {
  const tmpDir = makeTempDir();
  try {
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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('readQuickLookPreview reconstructs a >1MiB TXT across multiple bounded requests', async () => {
  const tmpDir = makeTempDir();
  try {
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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
