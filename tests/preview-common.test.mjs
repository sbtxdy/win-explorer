import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { TIMEOUT_SENTINEL, resetRemoteProbeState, runRemoteIo } from '../server/paths.mjs';
import {
  decodeTextChunk,
  detectUtf16Bom,
  isBinaryExt,
  looksBinaryBuffer,
  resolveRealPathSafe,
  trimIncompleteTrailingUtf8,
} from '../server/preview-common.mjs';
import { useTempDir } from './helpers/fixtures.mjs';
import { SAMPLE_DRIVES } from './helpers/tool-harness.mjs';

test('resolveRealPathSafe handles explicit/auto remote detection, local junctions, remote targets, timeouts, and knownIsSymlink', async (t) => {
  const tmpDir = useTempDir(t, 'win-explorer-preview-common-');
  t.after(() => resetRemoteProbeState());
  resetRemoteProbeState();

  const realDir = path.join(tmpDir, 'real-dir');
  fs.mkdirSync(realDir, { recursive: true });
  const localFile = path.join(realDir, 'note.txt');
  fs.writeFileSync(localFile, 'hello', 'utf8');

  // 1. Explicit isRemote: true / false on a local file.
  const explicitRemote = await resolveRealPathSafe(localFile, { isRemote: true, knownDrives: SAMPLE_DRIVES });
  assert.equal(explicitRemote.ok, true);
  assert.equal(explicitRemote.isRemote, true);
  assert.equal(explicitRemote.timedOut, false);

  const explicitLocal = await resolveRealPathSafe(localFile, { isRemote: false, knownDrives: SAMPLE_DRIVES });
  assert.equal(explicitLocal.ok, true);
  assert.equal(explicitLocal.isRemote, false);
  assert.equal(explicitLocal.timedOut, false);

  // 2. Omitted isRemote (undefined) auto-detects UNC and mapped network drive.
  const uncPath = '\\\\server\\share\\file.txt';
  const mappedPath = 'Z:\\a';
  const origLstat = fs.promises.lstat;
  const remoteLstatMock = t.mock.method(fs.promises, 'lstat', async (p, ...rest) => {
    if (p === uncPath || p === mappedPath) {
      return { isSymbolicLink: () => false };
    }
    return origLstat.call(fs.promises, p, ...rest);
  });
  const uncRes = await resolveRealPathSafe(uncPath, {
    knownDrives: SAMPLE_DRIVES,
    realpath: async (p) => p,
  });
  assert.equal(uncRes.ok, true);
  assert.equal(uncRes.isRemote, true);
  assert.equal(uncRes.realPath, uncPath);

  const mappedRes = await resolveRealPathSafe(mappedPath, {
    knownDrives: SAMPLE_DRIVES,
    realpath: async (p) => p,
  });
  assert.equal(mappedRes.ok, true);
  assert.equal(mappedRes.isRemote, true);
  assert.equal(mappedRes.realPath, mappedPath);
  remoteLstatMock.mock.restore();

  const autoLocalRes = await resolveRealPathSafe(localFile, { knownDrives: SAMPLE_DRIVES });
  assert.equal(autoLocalRes.ok, true);
  assert.equal(autoLocalRes.isRemote, false);

  // 3. Real local directory junction pointing to local directory stays isRemote: false.
  if (process.platform === 'win32') {
    const junctionDir = path.join(tmpDir, 'dir-junction');
    fs.symlinkSync(realDir, junctionDir, 'junction');
    const junctionRes = await resolveRealPathSafe(junctionDir, { knownDrives: SAMPLE_DRIVES });
    assert.equal(junctionRes.ok, true);
    assert.equal(junctionRes.isRemote, false);
    assert.equal(junctionRes.isSymlink, true);
    // fs.promises.realpath uses GetFinalPathNameByHandleW on Windows (expanding 8.3 short names like RUNNER~1),
    // so compare against fs.realpathSync.native rather than JS-only fs.realpathSync.
    assert.equal(junctionRes.realPath.toLowerCase(), fs.realpathSync.native(realDir).toLowerCase());

    const throughJunctionFile = path.join(junctionDir, 'note.txt');
    const nestedRes = await resolveRealPathSafe(throughJunctionFile, { knownDrives: SAMPLE_DRIVES });
    assert.equal(nestedRes.ok, true);
    assert.equal(nestedRes.isRemote, false);
    assert.equal(nestedRes.realPath.toLowerCase(), fs.realpathSync.native(localFile).toLowerCase());
  }

  // 4. Local symlink/junction resolving to remote UNC via injected realpath reports isRemote: true.
  const localToRemote = await resolveRealPathSafe(localFile, {
    knownDrives: SAMPLE_DRIVES,
    isRemote: false,
    realpath: async () => '\\\\nas\\share\\f',
  });
  assert.equal(localToRemote.ok, true);
  assert.equal(localToRemote.isRemote, true);
  assert.equal(localToRemote.realPath, '\\\\nas\\share\\f');
  assert.equal(localToRemote.timedOut, false);

  // 5. Slow realpath on remote path times out cleanly with { ok: false, timedOut: true }.
  resetRemoteProbeState();
  const slowRemote = await resolveRealPathSafe('\\\\slow-nas\\share\\doc.txt', {
    knownDrives: SAMPLE_DRIVES,
    remoteTimeoutMs: 40,
    knownIsSymlink: false,
    realpath: async () => {
      await new Promise((r) => setTimeout(r, 200));
      return '\\\\slow-nas\\share\\doc.txt';
    },
  });
  assert.equal(slowRemote.ok, false);
  assert.equal(slowRemote.timedOut, true);
  assert.equal(slowRemote.isRemote, true);

  // Slow realpath on local path with timeoutMs also times out without poisoning local drive negative cache.
  resetRemoteProbeState();
  const slowLocal = await resolveRealPathSafe(localFile, {
    knownDrives: SAMPLE_DRIVES,
    timeoutMs: 40,
    realpath: async () => {
      await new Promise((r) => setTimeout(r, 200));
      return localFile;
    },
  });
  assert.equal(slowLocal.ok, false);
  assert.equal(slowLocal.timedOut, true);
  const localCheck = await runRemoteIo(localFile, 500, async () => 'local-ok');
  assert.notEqual(localCheck, TIMEOUT_SENTINEL);
  assert.equal(localCheck, 'local-ok');

  // 6. knownIsSymlink: false skips duplicate lstat but still calls realpath to detect parent junction -> remote.
  let lstatCalls = 0;
  let realpathCalls = 0;
  t.mock.method(fs.promises, 'lstat', async (...args) => {
    lstatCalls += 1;
    return fs.lstatSync(args[0]);
  });
  const parentJunctionRes = await resolveRealPathSafe(localFile, {
    knownDrives: SAMPLE_DRIVES,
    knownIsSymlink: false,
    realpath: async () => {
      realpathCalls += 1;
      return '\\\\nas\\share\\via-parent-junction\\note.txt';
    },
  });
  assert.equal(lstatCalls, 0, 'knownIsSymlink: false must skip lstat');
  assert.equal(realpathCalls, 1, 'knownIsSymlink: false must still invoke realpath');
  assert.equal(parentJunctionRes.ok, true);
  assert.equal(parentJunctionRes.isSymlink, false);
  assert.equal(parentJunctionRes.isRemote, true);
  assert.equal(parentJunctionRes.realPath, '\\\\nas\\share\\via-parent-junction\\note.txt');
});

test('decodeTextChunk handles UTF-8 BOM, BOM+bad byte lock, ASCII->GB18030 upgrade (incl. 4-byte), and multi-byte carry', () => {
  // 1. UTF-8 BOM + valid UTF-8.
  const bomValid = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('你好 UTF-8 🚀', 'utf8')]);
  const bomValidRes = decodeTextChunk(bomValid, null, 0, false);
  assert.ok(bomValidRes);
  assert.equal(bomValidRes.encoding, 'utf-8-bom');
  assert.equal(bomValidRes.consumed, bomValid.length);
  assert.equal(bomValidRes.text, '你好 UTF-8 🚀');

  // 2. UTF-8 BOM + 1 invalid byte (0xFF) stays utf-8-bom (lenient UTF-8 with U+FFFD), never downgrades to GB18030.
  const bomCorrupt = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from('中文前段', 'utf8'),
    Buffer.from([0xff]),
    Buffer.from('后段', 'utf8'),
  ]);
  const bomCorruptRes = decodeTextChunk(bomCorrupt, null, 0, false);
  assert.ok(bomCorruptRes);
  assert.equal(bomCorruptRes.encoding, 'utf-8-bom');
  assert.equal(bomCorruptRes.consumed, bomCorrupt.length);
  assert.equal(bomCorruptRes.text, '中文前段\uFFFD后段');

  // Continuation page passing encoding: 'utf-8-bom' also stays locked to lenient UTF-8 even with bad bytes.
  const bomCont = Buffer.concat([
    Buffer.from('续页中文', 'utf8'),
    Buffer.from([0xff]),
    Buffer.from('结尾', 'utf8'),
  ]);
  const bomContRes = decodeTextChunk(bomCont, 'utf-8-bom', bomCorrupt.length, false);
  assert.ok(bomContRes);
  assert.equal(bomContRes.encoding, 'utf-8-bom');
  assert.equal(bomContRes.text, '续页中文\uFFFD结尾');

  // 3. No-BOM pure ASCII first chunk + continuation chunk with GB18030 Chinese + 4-byte U+20000 (0x95 0x32 0x82 0x36).
  const asciiPart = Buffer.from('HEADER=1\n', 'ascii');
  const gbPart = Buffer.from([
    0xd6, 0xd0, 0xce, 0xc4, // "中文" (2-byte GBK/GB18030)
    0x95, 0x32, 0x82, 0x36, // U+20000 "𠀀" (4-byte GB18030)
    0xb2, 0xe2, 0xca, 0xd4, // "测试"
  ]);
  const firstAscii = decodeTextChunk(asciiPart, null, 0, true);
  assert.ok(firstAscii);
  assert.equal(firstAscii.encoding, 'utf-8');
  assert.equal(firstAscii.text, 'HEADER=1\n');

  const upgradedGb = decodeTextChunk(gbPart, firstAscii.encoding, firstAscii.consumed, false);
  assert.ok(upgradedGb);
  assert.equal(upgradedGb.encoding, 'gb18030');
  assert.equal(upgradedGb.text, '中文\u{20000}测试');

  // 4. Truncated multi-byte boundary carry across chunks decodes losslessly.
  // 4a. UTF-8 split inside 3-byte CJK and 4-byte emoji.
  const utf8Full = Buffer.from('中🚀文\r\nOK', 'utf8');
  // '中' = 3 bytes, '🚀' = 4 bytes -> cut at 5 bytes (middle of '🚀').
  const u1 = decodeTextChunk(utf8Full.subarray(0, 5), null, 0, true);
  assert.ok(u1);
  assert.equal(u1.encoding, 'utf-8');
  assert.equal(u1.consumed, 3);
  assert.equal(u1.text, '中');
  // Next slice starts at consumed (3) and ends right after '\r' (offset 11, before '\n') with more=true -> trims '\r'.
  const u2 = decodeTextChunk(utf8Full.subarray(u1.consumed, 11), u1.encoding, u1.consumed, true);
  assert.ok(u2);
  assert.equal(u2.text, '🚀文');
  const u3 = decodeTextChunk(utf8Full.subarray(u1.consumed + u2.consumed), u2.encoding, u1.consumed + u2.consumed, false);
  assert.ok(u3);
  assert.equal(u1.text + u2.text + u3.text, '中🚀文\r\nOK');

  // 4b. GB18030 split inside 2-byte and 4-byte sequences.
  const gbFull = Buffer.from([
    0xd6, 0xd0,             // "中" (2 bytes)
    0x95, 0x32, 0x82, 0x36, // U+20000 (4 bytes)
    0xce, 0xc4,             // "文" (2 bytes)
  ]);
  for (const splitAt of [1, 3, 4, 5, 7]) {
    const part1 = decodeTextChunk(gbFull.subarray(0, splitAt), 'gb18030', 0, true);
    assert.ok(part1, `splitAt=${splitAt} part1`);
    const carry = gbFull.subarray(part1.consumed, splitAt);
    const stitched = Buffer.concat([carry, gbFull.subarray(splitAt)]);
    const part2 = decodeTextChunk(stitched, 'gb18030', part1.consumed, false);
    assert.ok(part2, `splitAt=${splitAt} part2`);
    assert.equal(part1.text + part2.text, '中\u{20000}文', `GB18030 carry lossless at splitAt=${splitAt}`);
  }
});

test('isBinaryExt and looksBinaryBuffer classify binary extensions, control ratios, and post-8KiB NUL bytes', () => {
  // isBinaryExt matrix.
  for (const ext of ['.pdf', '.PDF', '.exe', '.DLL', '.zip', '.sqlite', '.wasm', '.mp4', '.mp3', '.psd']) {
    assert.equal(isBinaryExt(ext), true, `expected binary ext: ${ext}`);
  }
  for (const ext of ['.txt', '.md', '.js', '.ts', '.ps', '.pl', '.json', '.png', '', null, undefined]) {
    assert.equal(isBinaryExt(ext), false, `expected non-binary ext: ${String(ext)}`);
  }

  // looksBinaryBuffer matrix.
  assert.equal(looksBinaryBuffer(Buffer.alloc(0)), false);
  assert.equal(looksBinaryBuffer(Buffer.from('Hello\tWorld\r\n\x1b[32mANSI OK\x1b[0m\n', 'utf8')), false);

  // NUL byte anywhere triggers binary.
  assert.equal(looksBinaryBuffer(Buffer.from([0x41, 0x42, 0x00, 0x43])), true);

  // High ratio (> 10%) of suspicious control chars -> binary; low ratio (<= 10%) -> text.
  assert.equal(looksBinaryBuffer(Buffer.from([0x01, 0x02, 0x41, 0x42, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48])), true);
  assert.equal(
    looksBinaryBuffer(Buffer.concat([Buffer.from([0x01]), Buffer.alloc(19, 0x41)])),
    false,
    '1/20 = 5% suspicious control ratio must not trigger binary'
  );

  // NUL byte after 8 KiB is caught by default full-length scan, whereas maxBytes=8192 misses it.
  const lateNul = Buffer.concat([Buffer.alloc(10250, 0x41), Buffer.from([0x00]), Buffer.from('tail')]);
  assert.equal(looksBinaryBuffer(lateNul), true, 'default full scan must detect NUL past 8 KiB');
  assert.equal(looksBinaryBuffer(lateNul, 8192), false, 'explicit 8 KiB cap ignores bytes beyond 8 KiB');

  // decodeTextChunk defaults maxBinaryCheckBytes to Math.min(slice.length, 8192) to avoid scanning multi-MB buffers.
  const defaultDecoded = decodeTextChunk(lateNul, null, 0, false);
  assert.ok(defaultDecoded, 'default decodeTextChunk caps binary probe at 8 KiB');
  const fullScanDecoded = decodeTextChunk(lateNul, null, 0, false, { maxBinaryCheckBytes: lateNul.length });
  assert.equal(fullScanDecoded, null, 'explicit full-length maxBinaryCheckBytes detects post-8KiB NUL');
});

test('decodeTextChunk keeps no-BOM UTF-8 on isolated bad bytes or mixed GBK lines without misclassifying pure GB18030', () => {
  assert.equal(typeof trimIncompleteTrailingUtf8, 'function');
  assert.equal(typeof detectUtf16Bom, 'function');
  assert.equal(typeof decodeTextChunk, 'function');

  // 1. No-BOM UTF-8 with an isolated corrupt byte stays utf-8 (no GB18030 mojibake collapse).
  const singleBadByte = Buffer.concat([
    Buffer.from('第一行中文日志正常输出\n第二行包含坏字节:', 'utf8'),
    Buffer.from([0xff]),
    Buffer.from('后续正常中文\n第三行完成\n', 'utf8'),
  ]);
  const badByteRes = decodeTextChunk(singleBadByte, null, 0, false);
  assert.ok(badByteRes);
  assert.equal(badByteRes.encoding, 'utf-8');
  assert.equal(badByteRes.consumed, singleBadByte.length);
  assert.equal(badByteRes.text, '第一行中文日志正常输出\n第二行包含坏字节:\uFFFD后续正常中文\n第三行完成\n');

  // 2. No-BOM UTF-8 log mixed with 1 GBK Windows error line decodes UTF-8 lines as UTF-8 and only the GBK line as GB18030.
  // GBK bytes for "错误: 拒绝访问\r\n"
  const gbkErrLine = Buffer.from([
    0xb4, 0xed, 0xce, 0xf3, 0x3a, 0x20, 0xbe, 0xdc, 0xbe, 0xf8, 0xb7, 0xc3, 0xce, 0xca, 0x0d, 0x0a,
  ]);
  const mixedLog = Buffer.concat([
    Buffer.from('2026-01-01 INFO 服务启动成功，开始监听请求\r\n', 'utf8'),
    Buffer.from('2026-01-01 INFO 加载本地配置文件完成\r\n', 'utf8'),
    gbkErrLine,
    Buffer.from('2026-01-01 INFO 重试后恢复正常服务\r\n', 'utf8'),
  ]);
  const mixedRes = decodeTextChunk(mixedLog, null, 0, false);
  assert.ok(mixedRes);
  assert.equal(mixedRes.encoding, 'utf-8');
  assert.equal(mixedRes.consumed, mixedLog.length);
  assert.equal(
    mixedRes.text,
    '2026-01-01 INFO 服务启动成功，开始监听请求\r\n' +
    '2026-01-01 INFO 加载本地配置文件完成\r\n' +
    '错误: 拒绝访问\r\n' +
    '2026-01-01 INFO 重试后恢复正常服务\r\n'
  );

  // 3. Large pure GB18030 file (repeated Level-1 + 4-byte GB18030 bytes) must still classify as gb18030.
  const gbLine = Buffer.from([
    0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4, // "中文测试"
    0xbe, 0xdc, 0xbe, 0xf8, 0xb7, 0xc3, 0xce, 0xca, // "拒绝访问"
    0x95, 0x32, 0x82, 0x36, // U+20000
    0x0d, 0x0a,
  ]);
  const largeGb = Buffer.concat(Array.from({ length: 200 }, () => gbLine));
  const largeGbRes = decodeTextChunk(largeGb, null, 0, false);
  assert.ok(largeGbRes);
  assert.equal(largeGbRes.encoding, 'gb18030');
  assert.equal(largeGbRes.text, new TextDecoder('gb18030').decode(largeGb));
});
