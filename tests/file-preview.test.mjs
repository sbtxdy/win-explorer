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
