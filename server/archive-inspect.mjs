import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { win32 as path } from 'node:path';
import zlib from 'node:zlib';
import { detectBinaryFormat, formatHexDumpLines } from './binary-inspect.mjs';
import { getImageMimeType } from './file-preview.mjs';
import { IS_WIN } from './paths.mjs';

const MAX_LIST_ENTRIES = 5000;
const MAX_CD_BYTES = 32 * 1024 * 1024;
const MAX_EXTRACT_OUT_BYTES = 2 * 1024 * 1024;
const MAX_EXTRACT_COMP_BYTES = 24 * 1024 * 1024;
const MAX_TEXT_PREVIEW_BYTES = 200 * 1024;
const EOCD_SEARCH_BYTES = 65557;
const TAR_TOOL_TIMEOUT_MS = 12000;
const SYSTEM_TAR_EXE = 'C:\\Windows\\System32\\tar.exe';

let cachedGbkDecoder;
function decodeGbk(buf) {
  if (cachedGbkDecoder === undefined) {
    try {
      cachedGbkDecoder = new TextDecoder('gbk', { fatal: false });
    } catch {
      cachedGbkDecoder = null;
    }
  }
  return cachedGbkDecoder ? cachedGbkDecoder.decode(buf) : null;
}

function decodeZipEntryName(buf, utf8Flag = false) {
  if (!buf || buf.length === 0) return '';
  const utf8 = buf.toString('utf8');
  if (utf8Flag || !utf8.includes('\uFFFD')) {
    return utf8;
  }
  const gbk = decodeGbk(buf);
  return gbk !== null ? gbk : utf8;
}

function normalizeArchiveEntryPath(rawPath) {
  return String(rawPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
}

function getArchiveFormatHint(filePath, headBuf) {
  const lower = String(filePath || '').toLowerCase();
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'tar.gz';
  if (lower.endsWith('.tar.bz2') || lower.endsWith('.tbz2')) return 'tar.bz2';
  if (lower.endsWith('.tar.xz') || lower.endsWith('.txz')) return 'tar.xz';
  if (lower.endsWith('.tar.zst')) return 'tar.zst';

  if (headBuf && headBuf.length >= 6) {
    if (headBuf[0] === 0x50 && headBuf[1] === 0x4b) {
      if ((headBuf[2] === 0x03 && headBuf[3] === 0x04) || (headBuf[2] === 0x05 && headBuf[3] === 0x06)) {
        return 'zip';
      }
    }
    if (headBuf[0] === 0x1f && headBuf[1] === 0x8b) return 'gzip';
    if (headBuf[0] === 0x37 && headBuf[1] === 0x7a && headBuf[2] === 0xbc && headBuf[3] === 0xaf) return '7z';
    if (headBuf[0] === 0x52 && headBuf[1] === 0x61 && headBuf[2] === 0x72 && headBuf[3] === 0x21) return 'rar';
    if (headBuf[0] === 0x42 && headBuf[1] === 0x5a && headBuf[2] === 0x68) return 'bzip2';
    if (headBuf[0] === 0xfd && headBuf[1] === 0x37 && headBuf[2] === 0x7a && headBuf[3] === 0x58) return 'xz';
    if (headBuf[0] === 0x28 && headBuf[1] === 0xb5 && headBuf[2] === 0x2f && headBuf[3] === 0xfd) return 'zstd';
  }
  if (headBuf && headBuf.length >= 263 && headBuf.subarray(257, 262).toString('ascii') === 'ustar') {
    return 'tar';
  }

  const ext = path.extname(lower);
  if (ext === '.zip' || ext === '.jar' || ext === '.war' || ext === '.apk' || ext === '.epub') return 'zip';
  if (ext === '.tar') return 'tar';
  if (ext === '.gz') return 'gzip';
  if (ext === '.7z') return '7z';
  if (ext === '.rar') return 'rar';
  if (ext === '.bz2') return 'bzip2';
  if (ext === '.xz') return 'xz';
  if (ext === '.zst') return 'zstd';
  return 'unknown';
}

async function readHead(handle, len = 512) {
  const buf = Buffer.allocUnsafe(len);
  const { bytesRead } = await handle.read(buf, 0, len, 0);
  return buf.subarray(0, bytesRead);
}

function parseZip64ExtraField(extraBuf, needUncomp, needComp, needOffset) {
  let cursor = 0;
  let uncomp = null;
  let comp = null;
  let offset = null;
  while (cursor + 4 <= extraBuf.length) {
    const id = extraBuf.readUInt16LE(cursor);
    const sz = extraBuf.readUInt16LE(cursor + 2);
    const dataStart = cursor + 4;
    const dataEnd = Math.min(extraBuf.length, dataStart + sz);
    if (id === 0x0001) {
      let p = dataStart;
      if (needUncomp && p + 8 <= dataEnd) {
        uncomp = Number(extraBuf.readBigUInt64LE(p));
        p += 8;
      }
      if (needComp && p + 8 <= dataEnd) {
        comp = Number(extraBuf.readBigUInt64LE(p));
        p += 8;
      }
      if (needOffset && p + 8 <= dataEnd) {
        offset = Number(extraBuf.readBigUInt64LE(p));
      }
      break;
    }
    cursor = dataEnd;
  }
  return { uncomp, comp, offset };
}

async function readZipDirectoryBuffer(handle, fileSize) {
  const tailLen = Math.min(fileSize, EOCD_SEARCH_BYTES);
  const tailOffset = Math.max(0, fileSize - tailLen);
  const tailBuf = Buffer.allocUnsafe(tailLen);
  const { bytesRead } = await handle.read(tailBuf, 0, tailLen, tailOffset);
  const tail = tailBuf.subarray(0, bytesRead);

  let eocdPos = -1;
  for (let i = tail.length - 22; i >= 0; i -= 1) {
    if (
      tail[i] === 0x50 &&
      tail[i + 1] === 0x4b &&
      tail[i + 2] === 0x05 &&
      tail[i + 3] === 0x06
    ) {
      const commentLen = tail.readUInt16LE(i + 20);
      if (i + 22 + commentLen === tail.length) {
        eocdPos = i;
        break;
      }
      if (eocdPos < 0) eocdPos = i;
    }
  }
  if (eocdPos < 0) {
    throw new Error('未找到 ZIP 中央目录结束标记 (EOCD)');
  }

  let totalEntries = tail.readUInt16LE(eocdPos + 10);
  let cdSize = tail.readUInt32LE(eocdPos + 12);
  let cdOffset = tail.readUInt32LE(eocdPos + 16);

  const absEocdOffset = tailOffset + eocdPos;
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const locOffset = absEocdOffset - 20;
    if (locOffset >= 0) {
      const locBuf = Buffer.allocUnsafe(20);
      await handle.read(locBuf, 0, 20, locOffset);
      if (locBuf.readUInt32LE(0) === 0x07064b50) {
        const eocd64Offset = Number(locBuf.readBigUInt64LE(8));
        if (Number.isSafeInteger(eocd64Offset) && eocd64Offset >= 0 && eocd64Offset + 56 <= fileSize) {
          const e64 = Buffer.allocUnsafe(56);
          await handle.read(e64, 0, 56, eocd64Offset);
          if (e64.readUInt32LE(0) === 0x06064b50) {
            totalEntries = Number(e64.readBigUInt64LE(32));
            cdSize = Number(e64.readBigUInt64LE(40));
            cdOffset = Number(e64.readBigUInt64LE(48));
          }
        }
      }
    }
  }

  if (!Number.isSafeInteger(cdSize) || cdSize < 0 || cdSize > MAX_CD_BYTES) {
    throw new Error('ZIP 中央目录体积过大或损坏，请使用默认程序打开');
  }
  if (!Number.isSafeInteger(cdOffset) || cdOffset < 0 || cdOffset + cdSize > fileSize) {
    throw new Error('ZIP 中央目录偏移越界或文件不完整');
  }

  const cdBuf = Buffer.allocUnsafe(cdSize);
  let readTotal = 0;
  while (readTotal < cdSize) {
    const res = await handle.read(cdBuf, readTotal, cdSize - readTotal, cdOffset + readTotal);
    if (res.bytesRead === 0) break;
    readTotal += res.bytesRead;
  }
  return { cdBuf: cdBuf.subarray(0, readTotal), expectedTotal: totalEntries };
}

function* iterateZipCentralDirectory(cdBuf) {
  let cursor = 0;
  while (cursor + 46 <= cdBuf.length) {
    if (cdBuf.readUInt32LE(cursor) !== 0x02014b50) break;
    const flags = cdBuf.readUInt16LE(cursor + 8);
    const method = cdBuf.readUInt16LE(cursor + 10);
    let compSize = cdBuf.readUInt32LE(cursor + 20);
    let uncompSize = cdBuf.readUInt32LE(cursor + 24);
    const nameLen = cdBuf.readUInt16LE(cursor + 28);
    const extraLen = cdBuf.readUInt16LE(cursor + 30);
    const commentLen = cdBuf.readUInt16LE(cursor + 32);
    const extAttrs = cdBuf.readUInt32LE(cursor + 38);
    let localHeaderOffset = cdBuf.readUInt32LE(cursor + 42);

    const nameStart = cursor + 46;
    const extraStart = nameStart + nameLen;
    const nextCursor = extraStart + extraLen + commentLen;
    if (nextCursor > cdBuf.length) break;

    if (uncompSize === 0xffffffff || compSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      const z64 = parseZip64ExtraField(
        cdBuf.subarray(extraStart, extraStart + extraLen),
        uncompSize === 0xffffffff,
        compSize === 0xffffffff,
        localHeaderOffset === 0xffffffff
      );
      if (z64.uncomp !== null) uncompSize = z64.uncomp;
      if (z64.comp !== null) compSize = z64.comp;
      if (z64.offset !== null) localHeaderOffset = z64.offset;
    }

    const rawName = decodeZipEntryName(cdBuf.subarray(nameStart, extraStart), (flags & 0x0800) !== 0);
    const dir = rawName.endsWith('/') || rawName.endsWith('\\') || (extAttrs & 0x10) !== 0;
    const normalized = normalizeArchiveEntryPath(rawName);
    const baseName = normalized ? normalized.split('/').pop() : '';

    yield {
      path: normalized,
      rawName,
      name: baseName,
      dir,
      size: dir ? 0 : uncompSize,
      compressedSize: compSize,
      method,
      encrypted: (flags & 0x0001) !== 0,
      localHeaderOffset,
    };

    cursor = nextCursor;
  }
}

export async function listZipEntries(filePath, fileSize, { maxEntries = MAX_LIST_ENTRIES } = {}) {
  let handle;
  try {
    handle = await fs.promises.open(filePath, 'r');
    const { cdBuf, expectedTotal } = await readZipDirectoryBuffer(handle, fileSize);
    const entries = [];
    let counted = 0;
    for (const item of iterateZipCentralDirectory(cdBuf)) {
      if (!item.path) continue;
      counted += 1;
      if (entries.length < maxEntries) {
        entries.push({
          index: entries.length,
          path: item.path,
          name: item.name,
          dir: item.dir,
          size: item.size,
          compressedSize: item.compressedSize,
          method: item.method,
          encrypted: item.encrypted,
        });
      }
    }
    const totalEntries = Math.max(counted, expectedTotal || 0);
    return {
      ok: true,
      format: 'zip',
      totalEntries,
      truncated: counted > maxEntries || totalEntries > maxEntries,
      canExtract: true,
      entries,
    };
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Ignore close error.
      }
    }
  }
}

export async function readZipEntry(
  filePath,
  fileSize,
  entryPath,
  { maxOutBytes = MAX_EXTRACT_OUT_BYTES, maxCompressedBytes = MAX_EXTRACT_COMP_BYTES } = {}
) {
  const targetNorm = normalizeArchiveEntryPath(entryPath);
  if (!targetNorm) {
    return { ok: false, error: '无效的压缩包条目路径' };
  }
  let handle;
  try {
    handle = await fs.promises.open(filePath, 'r');
    const { cdBuf } = await readZipDirectoryBuffer(handle, fileSize);
    let target = null;
    for (const item of iterateZipCentralDirectory(cdBuf)) {
      if (!item.dir && item.path === targetNorm) {
        target = item;
        break;
      }
    }
    if (!target) {
      return { ok: false, error: `压缩包中未找到条目：${entryPath}` };
    }
    if (target.encrypted) {
      return { ok: false, error: '该条目已加密，请使用系统默认程序解压查看' };
    }
    if (target.method !== 0 && target.method !== 8) {
      return { ok: false, error: `暂不支持 ZIP 压缩方法 #${target.method}，请使用默认程序打开` };
    }
    if (target.size > maxOutBytes) {
      return {
        ok: false,
        error: `条目体积较大（${formatBytesSimple(target.size)}，预览上限 ${formatBytesSimple(maxOutBytes)}），请使用默认程序解压查看`,
      };
    }
    if (target.compressedSize > maxCompressedBytes) {
      return {
        ok: false,
        error: `压缩数据过大（${formatBytesSimple(target.compressedSize)}），请使用默认程序解压查看`,
      };
    }

    const lfh = Buffer.allocUnsafe(30);
    const lfhRead = await handle.read(lfh, 0, 30, target.localHeaderOffset);
    if (lfhRead.bytesRead < 30 || lfh.readUInt32LE(0) !== 0x04034b50) {
      return { ok: false, error: 'ZIP 本地文件头损坏，无法提取该条目' };
    }
    const lfhNameLen = lfh.readUInt16LE(26);
    const lfhExtraLen = lfh.readUInt16LE(28);
    const dataOffset = target.localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    if (dataOffset + target.compressedSize > fileSize) {
      return { ok: false, error: 'ZIP 条目数据越界或压缩包不完整' };
    }

    const compBuf = Buffer.allocUnsafe(target.compressedSize);
    let compRead = 0;
    while (compRead < target.compressedSize) {
      const r = await handle.read(compBuf, compRead, target.compressedSize - compRead, dataOffset + compRead);
      if (r.bytesRead === 0) break;
      compRead += r.bytesRead;
    }
    const compSlice = compBuf.subarray(0, compRead);
    const rawBuf = target.method === 0
      ? compSlice
      : zlib.inflateRawSync(compSlice, { maxOutputLength: maxOutBytes });

    return classifyExtractedEntry(rawBuf, target.path);
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Ignore close error.
      }
    }
  }
}

function parseTarOctal(buf) {
  if (buf.length > 0 && (buf[0] & 0x80) !== 0) {
    // GNU base-256 integer
    let val = 0;
    for (let i = 1; i < buf.length; i += 1) {
      val = val * 256 + buf[i];
    }
    return val;
  }
  const str = buf.toString('latin1').replace(/\0.*$/, '').trim();
  if (!str) return 0;
  const parsed = Number.parseInt(str, 8);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parsePaxPath(buf) {
  const str = buf.toString('utf8');
  let cursor = 0;
  let pathVal = '';
  while (cursor < str.length) {
    const space = str.indexOf(' ', cursor);
    if (space < 0) break;
    const recLen = Number.parseInt(str.slice(cursor, space), 10);
    if (!Number.isFinite(recLen) || recLen <= 0) break;
    const eq = str.indexOf('=', space + 1);
    const end = cursor + recLen;
    if (eq > space) {
      const key = str.slice(space + 1, eq);
      const val = str.slice(eq + 1, Math.max(eq + 1, end - 1));
      if (key === 'path') pathVal = val;
    }
    cursor = end;
  }
  return pathVal;
}

function streamTarWalk(filePath, gzipped, onEntry) {
  return new Promise((resolve, reject) => {
    const fileStream = fs.createReadStream(filePath);
    const gunzip = gzipped ? zlib.createGunzip() : null;
    const input = gunzip ? fileStream.pipe(gunzip) : fileStream;

    let acc = Buffer.alloc(0);
    let mode = 'header';
    let skipRemaining = 0;
    let captureKind = '';
    let captureSize = 0;
    let capturePad = 0;
    let captureChunks = [];
    let captureLen = 0;
    let currentMeta = null;
    let nextLongName = '';
    let nextPaxPath = '';
    let stopped = false;

    const cleanupStreams = () => {
      if (stopped) return;
      stopped = true;
      try {
        fileStream.destroy();
        gunzip?.destroy();
      } catch {
        // Ignore stream cleanup errors.
      }
    };

    function finishEntryCapture() {
      const full = Buffer.concat(captureChunks, captureLen).subarray(0, captureSize);
      captureChunks = [];
      captureLen = 0;

      if (captureKind === 'longname') {
        nextLongName = full.toString('utf8').replace(/\0+$/, '');
      } else if (captureKind === 'pax') {
        const p = parsePaxPath(full);
        if (p) nextPaxPath = p;
      } else if (captureKind === 'target') {
        const decision = onEntry(currentMeta, full);
        if (decision === 'stop') {
          cleanupStreams();
          resolve();
          return false;
        }
      }
      if (capturePad > 0) {
        mode = 'skip';
        skipRemaining = capturePad;
      } else {
        mode = 'header';
      }
      return true;
    }

    function consume() {
      while (!stopped) {
        if (mode === 'skip') {
          if (acc.length === 0) break;
          if (acc.length <= skipRemaining) {
            skipRemaining -= acc.length;
            acc = Buffer.alloc(0);
            if (skipRemaining === 0) mode = 'header';
            break;
          }
          acc = acc.subarray(skipRemaining);
          skipRemaining = 0;
          mode = 'header';
        }

        if (mode === 'capture') {
          if (acc.length === 0) break;
          const need = captureSize - captureLen;
          if (acc.length < need) {
            captureChunks.push(acc);
            captureLen += acc.length;
            acc = Buffer.alloc(0);
            break;
          }
          if (need > 0) {
            captureChunks.push(acc.subarray(0, need));
            captureLen += need;
            acc = acc.subarray(need);
          }
          if (!finishEntryCapture()) return;
          continue;
        }

        if (acc.length < 512) break;
        const header = acc.subarray(0, 512);
        acc = acc.subarray(512);

        let allZero = true;
        for (let i = 0; i < 512; i += 1) {
          if (header[i] !== 0) {
            allZero = false;
            break;
          }
        }
        if (allZero) continue;

        const namePart = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
        const prefixPart = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
        const size = parseTarOctal(header.subarray(124, 136));
        const typeFlag = String.fromCharCode(header[156] || 48);

        if (typeFlag === 'L' || typeFlag === 'x') {
          const pad = (512 - (size % 512)) % 512;
          if (size <= 256 * 1024) {
            mode = 'capture';
            captureKind = typeFlag === 'L' ? 'longname' : 'pax';
            captureSize = size;
            capturePad = pad;
            captureChunks = [];
            captureLen = 0;
          } else {
            mode = 'skip';
            skipRemaining = size + pad;
          }
          continue;
        }

        if (typeFlag === 'g') {
          const pad = (512 - (size % 512)) % 512;
          mode = 'skip';
          skipRemaining = size + pad;
          continue;
        }

        let rawPath = nextPaxPath || nextLongName || (prefixPart ? `${prefixPart}/${namePart}` : namePart);
        nextLongName = '';
        nextPaxPath = '';
        const dir = typeFlag === '5' || rawPath.endsWith('/');
        const normalized = normalizeArchiveEntryPath(rawPath);
        const pad = (512 - (size % 512)) % 512;
        const meta = {
          path: normalized,
          name: normalized ? normalized.split('/').pop() : '',
          dir,
          size: dir ? 0 : size,
        };

        const action = normalized ? onEntry(meta, null) : 'skip';
        if (action === 'stop') {
          cleanupStreams();
          resolve();
          return;
        }
        if (action === 'read') {
          currentMeta = meta;
          mode = 'capture';
          captureKind = 'target';
          captureSize = size;
          capturePad = pad;
          captureChunks = [];
          captureLen = 0;
        } else if (size + pad > 0) {
          mode = 'skip';
          skipRemaining = size + pad;
        }
      }
    }

    input.on('data', (chunk) => {
      if (stopped) return;
      acc = acc.length > 0 ? Buffer.concat([acc, chunk]) : chunk;
      try {
        consume();
      } catch (err) {
        cleanupStreams();
        reject(err);
      }
    });
    input.once('end', () => {
      if (!stopped) resolve();
    });
    input.once('error', (err) => {
      if (!stopped) {
        cleanupStreams();
        reject(err);
      }
    });
    fileStream.once('error', (err) => {
      if (!stopped) {
        cleanupStreams();
        reject(err);
      }
    });
  });
}

export async function listTarEntries(filePath, { gzipped = false, maxEntries = MAX_LIST_ENTRIES } = {}) {
  const entries = [];
  let totalEntries = 0;
  await streamTarWalk(filePath, gzipped, (meta) => {
    totalEntries += 1;
    if (entries.length < maxEntries) {
      entries.push({
        index: entries.length,
        path: meta.path,
        name: meta.name,
        dir: meta.dir,
        size: meta.size,
      });
    }
    return 'skip';
  });
  return {
    ok: true,
    format: gzipped ? 'tar.gz' : 'tar',
    totalEntries,
    truncated: totalEntries > maxEntries,
    canExtract: true,
    entries,
  };
}

export async function readTarEntry(
  filePath,
  entryPath,
  { gzipped = false, maxOutBytes = MAX_EXTRACT_OUT_BYTES } = {}
) {
  const targetNorm = normalizeArchiveEntryPath(entryPath);
  if (!targetNorm) {
    return { ok: false, error: '无效的归档条目路径' };
  }
  let matchedMeta = null;
  let tooLargeError = null;
  let capturedBuf = null;

  await streamTarWalk(filePath, gzipped, (meta, payload) => {
    if (payload) {
      capturedBuf = payload;
      return 'stop';
    }
    if (!meta.dir && meta.path === targetNorm) {
      matchedMeta = meta;
      if (meta.size > maxOutBytes) {
        tooLargeError = `条目体积较大（${formatBytesSimple(meta.size)}，预览上限 ${formatBytesSimple(maxOutBytes)}），请使用默认程序解压查看`;
        return 'stop';
      }
      return 'read';
    }
    return 'skip';
  });

  if (tooLargeError) return { ok: false, error: tooLargeError };
  if (!matchedMeta || !capturedBuf) {
    return { ok: false, error: `归档中未找到条目：${entryPath}` };
  }
  return classifyExtractedEntry(capturedBuf, matchedMeta.path);
}

function runSystemTar(args, { encoding = 'utf8', maxBuffer = 4 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      SYSTEM_TAR_EXE,
      args,
      {
        encoding,
        maxBuffer,
        timeout: TAR_TOOL_TIMEOUT_MS,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (err) {
          const msg = stderr ? String(stderr).trim() : err.message;
          reject(new Error(msg || err.message));
          return;
        }
        resolve(stdout);
      }
    );
  });
}

async function listViaSystemTar(filePath, format) {
  if (!IS_WIN || !fs.existsSync(SYSTEM_TAR_EXE)) {
    return {
      ok: true,
      format,
      unsupported: true,
      canExtract: false,
      hint: `当前环境不支持 ${format.toUpperCase()} 内置浏览，请点击下方「默认打开」。`,
      totalEntries: 0,
      truncated: false,
      entries: [],
    };
  }
  try {
    const out = await runSystemTar(['-tf', filePath], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
    const rawLines = String(out || '').split(/\r?\n/).filter(Boolean);
    const entries = [];
    for (const raw of rawLines) {
      const dir = raw.endsWith('/') || raw.endsWith('\\');
      const normalized = normalizeArchiveEntryPath(raw);
      if (!normalized) continue;
      if (entries.length < MAX_LIST_ENTRIES) {
        entries.push({
          index: entries.length,
          path: normalized,
          name: normalized.split('/').pop(),
          dir,
          size: null,
        });
      }
    }
    return {
      ok: true,
      format,
      totalEntries: rawLines.length,
      truncated: rawLines.length > MAX_LIST_ENTRIES,
      canExtract: true,
      entries,
    };
  } catch {
    return {
      ok: true,
      format,
      unsupported: true,
      canExtract: false,
      hint: `该 ${format.toUpperCase()} 压缩包使用了受加密或非内置编码算法，请点击下方「默认打开」查看。`,
      totalEntries: 0,
      truncated: false,
      entries: [],
    };
  }
}

async function readViaSystemTar(filePath, entryPath, maxOutBytes = MAX_EXTRACT_OUT_BYTES) {
  if (!IS_WIN || !fs.existsSync(SYSTEM_TAR_EXE)) {
    return { ok: false, error: '系统缺少 tar.exe，请使用默认程序打开' };
  }
  const cleanEntry = String(entryPath || '').replace(/^\.\//, '');
  if (!cleanEntry || cleanEntry.startsWith('-')) {
    return { ok: false, error: '非法条目名称' };
  }
  try {
    const buf = await runSystemTar(['-xOf', filePath, cleanEntry], {
      encoding: 'buffer',
      maxBuffer: maxOutBytes,
    });
    return classifyExtractedEntry(buf, cleanEntry);
  } catch (err) {
    return {
      ok: false,
      error: `无法直接提取该条目（可能受密码保护、体积超过 2 MB 或格式受限）：${err.message}`,
    };
  }
}

function formatBytesSimple(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function looksBinary(buf) {
  const len = Math.min(buf.length, 8192);
  let suspicious = 0;
  for (let i = 0; i < len; i += 1) {
    const b = buf[i];
    if (b === 0) return true;
    if (b < 7 || (b > 14 && b < 32 && b !== 27)) suspicious += 1;
  }
  return len > 0 && suspicious / len > 0.1;
}

export function classifyExtractedEntry(buf, entryPath) {
  const normalized = normalizeArchiveEntryPath(entryPath);
  const name = normalized ? normalized.split('/').pop() : 'entry';
  const ext = path.extname(name).toLowerCase();
  const imgMime = getImageMimeType(ext);
  if (imgMime) {
    return {
      ok: true,
      kind: 'image',
      entryPath: normalized,
      name,
      size: buf.length,
      dataUrl: `data:${imgMime};base64,${buf.toString('base64')}`,
    };
  }
  if (!looksBinary(buf)) {
    const slice = buf.subarray(0, MAX_TEXT_PREVIEW_BYTES);
    let text = slice.toString('utf8');
    if (text.includes('\uFFFD')) {
      const gbk = decodeGbk(slice);
      if (gbk !== null) text = gbk;
    }
    return {
      ok: true,
      kind: 'text',
      entryPath: normalized,
      name,
      size: buf.length,
      text,
      truncated: buf.length > MAX_TEXT_PREVIEW_BYTES,
    };
  }
  return {
    ok: true,
    kind: 'binary',
    entryPath: normalized,
    name,
    size: buf.length,
    magic: detectBinaryFormat(buf.subarray(0, 4096), ext),
    hexDump: formatHexDumpLines(buf.subarray(0, 4096), 4096),
  };
}

export async function listArchiveFile(filePath, { maxEntries = MAX_LIST_ENTRIES } = {}) {
  let stat;
  let handle;
  try {
    stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) return { ok: false, error: '目标不是普通压缩包文件' };
    handle = await fs.promises.open(filePath, 'r');
    const head = await readHead(handle, 512);
    await handle.close();
    handle = null;

    const format = getArchiveFormatHint(filePath, head);
    if (format === 'zip') {
      const res = await listZipEntries(filePath, stat.size, { maxEntries });
      return { ...res, fileSize: stat.size };
    }
    if (format === 'tar' || format === 'tar.gz') {
      const res = await listTarEntries(filePath, { gzipped: format === 'tar.gz', maxEntries });
      return { ...res, fileSize: stat.size };
    }
    const fallback = await listViaSystemTar(filePath, format);
    return { ...fallback, fileSize: stat.size };
  } catch (err) {
    return { ok: false, error: `解析压缩包目录失败：${err && err.message ? err.message : String(err)}` };
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Ignore close error.
      }
    }
  }
}

export async function readArchiveEntryFile(filePath, entryPath) {
  let stat;
  let handle;
  try {
    stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) return { ok: false, error: '目标不是普通压缩包文件' };
    handle = await fs.promises.open(filePath, 'r');
    const head = await readHead(handle, 512);
    await handle.close();
    handle = null;

    const format = getArchiveFormatHint(filePath, head);
    if (format === 'zip') {
      return await readZipEntry(filePath, stat.size, entryPath);
    }
    if (format === 'tar' || format === 'tar.gz') {
      return await readTarEntry(filePath, entryPath, { gzipped: format === 'tar.gz' });
    }
    return await readViaSystemTar(filePath, entryPath);
  } catch (err) {
    return { ok: false, error: `读取压缩包条目失败：${err && err.message ? err.message : String(err)}` };
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Ignore close error.
      }
    }
  }
}
