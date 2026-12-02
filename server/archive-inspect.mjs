import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { win32 as path } from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { getImageMimeType } from './file-preview.mjs';
import { REMOTE_ACTION_TIMEOUT_MS, getRemoteProbeTimeoutMs } from './fs-browse.mjs';
import { IS_WIN, TIMEOUT_SENTINEL, inspectFilePathAsync, runRemoteIo } from './paths.mjs';

export const MAX_LIST_ENTRIES = 5000;
export const MAX_CD_BYTES = 32 * 1024 * 1024;
export const MAX_EXTRACT_OUT_BYTES = 2 * 1024 * 1024;
export const MAX_EXTRACT_COMP_BYTES = 24 * 1024 * 1024;
export const MAX_TEXT_PREVIEW_BYTES = 200 * 1024;
export const MAX_TAR_META_BYTES = 1 * 1024 * 1024;
export const MAX_TAR_GZ_TOTAL_BYTES = 128 * 1024 * 1024;
export const EOCD_SEARCH_BYTES = 65557;
export const TAR_TOOL_TIMEOUT_MS = 12000;
export const SYSTEM_TAR_EXE = 'C:\\Windows\\System32\\tar.exe';
export const REMOTE_ARCHIVE_TIMEOUT_REASON = '读取网络压缩包超时，请稍后重试或用系统默认程序打开';

const ARCHIVE_EXTS = new Set([
  '.zip', '.jar', '.war', '.apk', '.epub', '.cbz', '.xpi',
  '.tar', '.gz', '.tgz', '.tar.gz', '.tar.bz2', '.tbz2', '.tar.xz', '.txz', '.tar.zst',
  '.7z', '.rar', '.bz2', '.xz', '.zst',
]);

const BINARY_ENTRY_REASON = '二进制条目，请使用系统默认程序解压查看';

const inflateRawAsync = promisify(zlib.inflateRaw);

class RemoteTimeoutError extends Error {
  constructor() {
    super(REMOTE_ARCHIVE_TIMEOUT_REASON);
    this.name = 'RemoteTimeoutError';
    this.code = 'REMOTE_TIMEOUT';
  }
}

export function isArchivePath(filePath) {
  const lower = String(filePath || '').toLowerCase();
  if (!lower) return false;
  for (const ext of ARCHIVE_EXTS) {
    if (ext.indexOf('.', 1) !== -1 && lower.endsWith(ext)) return true;
  }
  return ARCHIVE_EXTS.has(path.extname(lower));
}

export function normalizeEntryPath(entryPath) {
  let clean = String(entryPath || '').replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  while (clean.startsWith('./') || clean.startsWith('/')) {
    clean = clean.startsWith('./') ? clean.slice(2) : clean.slice(1);
  }
  return clean;
}

function entryBaseName(entryPath) {
  const norm = normalizeEntryPath(entryPath);
  const idx = norm.lastIndexOf('/');
  return idx === -1 ? norm : norm.slice(idx + 1);
}

// ---------------------------------------------------------------------------
// Bounded IO helpers.
// ---------------------------------------------------------------------------

async function openReadHandle(filePath, timeoutMs) {
  let openPromise = null;
  const opened = await runRemoteIo(filePath, timeoutMs, () => {
    openPromise = fs.promises.open(filePath, 'r');
    return openPromise;
  });
  if (opened === TIMEOUT_SENTINEL) {
    openPromise?.then((h) => h.close().catch(() => {})).catch(() => {});
    throw new RemoteTimeoutError();
  }
  return opened;
}

async function readAt(handle, filePath, timeoutMs, buf, offset, length, position) {
  const res = await runRemoteIo(filePath, timeoutMs, () =>
    handle.read(buf, offset, length, position)
  );
  if (res === TIMEOUT_SENTINEL) {
    throw new RemoteTimeoutError();
  }
  return res;
}

async function closeHandle(handle, timedOut) {
  if (!handle) return;
  if (timedOut) {
    handle.close().catch(() => {});
    return;
  }
  try {
    await handle.close();
  } catch {
    // Ignore close errors.
  }
}

function hasUsableMeta(meta) {
  return Boolean(
    meta &&
      typeof meta === 'object' &&
      typeof meta.exists === 'boolean' &&
      typeof meta.isDirectory === 'boolean' &&
      typeof meta.isBrokenLink === 'boolean' &&
      typeof meta.size === 'number'
  );
}

// ---------------------------------------------------------------------------
// ZIP support
// ---------------------------------------------------------------------------

const ZIP_LOCAL_SIG = 0x04034b50;
const ZIP_CENTRAL_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_EOCD64_LOCATOR_SIG = 0x07064b50;
const ZIP_EOCD64_SIG = 0x06064b50;

function decodeZipName(rawBytes, flags) {
  const bytes = Buffer.from(rawBytes);
  if ((flags & 0x0800) !== 0) {
    return bytes.toString('utf8');
  }
  let name = bytes.toString('utf8');
  if (name.includes('\uFFFD')) {
    try {
      name = new TextDecoder('gbk').decode(bytes);
    } catch {
      try {
        name = new TextDecoder('gb18030').decode(bytes);
      } catch {
        // Keep lossy UTF-8 decoding.
      }
    }
  }
  return name;
}

function findEocd(tailBuf) {
  for (let i = tailBuf.length - 22; i >= 0; i -= 1) {
    if (tailBuf.readUInt32LE(i) === ZIP_EOCD_SIG) return i;
  }
  return -1;
}

function readZip64Extra(extraBuf, sizes) {
  let off = 0;
  while (off + 4 <= extraBuf.length) {
    const headerId = extraBuf.readUInt16LE(off);
    const size = extraBuf.readUInt16LE(off + 2);
    const bodyStart = off + 4;
    const bodyEnd = Math.min(bodyStart + size, extraBuf.length);
    if (headerId === 0x0001) {
      let cursor = bodyStart;
      if (sizes.uncompressed === 0xffffffff && cursor + 8 <= bodyEnd) {
        sizes.uncompressed = Number(extraBuf.readBigUInt64LE(cursor));
        cursor += 8;
      }
      if (sizes.compressed === 0xffffffff && cursor + 8 <= bodyEnd) {
        sizes.compressed = Number(extraBuf.readBigUInt64LE(cursor));
        cursor += 8;
      }
      if (sizes.localOffset === 0xffffffff && cursor + 8 <= bodyEnd) {
        sizes.localOffset = Number(extraBuf.readBigUInt64LE(cursor));
        cursor += 8;
      }
      return;
    }
    off = bodyStart + size;
  }
}

function dosDateTimeToMs(dosTime, dosDate) {
  const year = ((dosDate >> 9) & 0x7f) + 1980;
  const month = (dosDate >> 5) & 0x0f;
  const day = dosDate & 0x1f;
  const hours = (dosTime >> 11) & 0x1f;
  const minutes = (dosTime >> 5) & 0x3f;
  const seconds = (dosTime & 0x1f) * 2;
  const ms = Date.UTC(year, Math.max(0, month - 1), Math.max(1, day), hours, minutes, seconds);
  return Number.isFinite(ms) ? ms : 0;
}

function parseCentralDirectory(cdBuf, cdCount) {
  const entries = [];
  let off = 0;
  for (let i = 0; i < cdCount; i += 1) {
    if (off + 46 > cdBuf.length) break;
    if (cdBuf.readUInt32LE(off) !== ZIP_CENTRAL_SIG) break;
    const flags = cdBuf.readUInt16LE(off + 8);
    const method = cdBuf.readUInt16LE(off + 10);
    const compressedSize32 = cdBuf.readUInt32LE(off + 20);
    const uncompressedSize32 = cdBuf.readUInt32LE(off + 24);
    const nameLen = cdBuf.readUInt16LE(off + 28);
    const extraLen = cdBuf.readUInt16LE(off + 30);
    const commentLen = cdBuf.readUInt16LE(off + 32);
    const localOffset32 = cdBuf.readUInt32LE(off + 42);
    const nameStart = off + 46;
    const nameEnd = nameStart + nameLen;
    const extraStart = nameEnd;
    const extraEnd = extraStart + extraLen;
    if (extraEnd > cdBuf.length) break;
    const rawName = cdBuf.subarray(nameStart, nameEnd);
    const extra = cdBuf.subarray(extraStart, extraEnd);
    const sizes = {
      uncompressed: uncompressedSize32,
      compressed: compressedSize32,
      localOffset: localOffset32,
    };
    if (
      uncompressedSize32 === 0xffffffff ||
      compressedSize32 === 0xffffffff ||
      localOffset32 === 0xffffffff
    ) {
      readZip64Extra(extra, sizes);
    }
    const name = decodeZipName(rawName, flags);
    const isDirectory = name.endsWith('/') || name.endsWith('\\');
    entries.push({
      entryPath: name,
      name: entryBaseName(name) || name,
      isDirectory,
      size: sizes.uncompressed,
      compressedSize: sizes.compressed,
      method,
      flags,
      encrypted: (flags & 0x0001) !== 0,
      localOffset: sizes.localOffset,
      mtimeMs: dosDateTimeToMs(cdBuf.readUInt16LE(off + 12), cdBuf.readUInt16LE(off + 14)),
    });
    off = extraEnd + commentLen;
  }
  return entries;
}

async function readZipCentralDirectory(handle, filePath, timeoutMs, fileSize) {
  const tailLen = Math.min(fileSize, EOCD_SEARCH_BYTES);
  if (tailLen < 22) {
    throw new Error('压缩包损坏：无法定位目录结束记录');
  }
  const tailBuf = Buffer.allocUnsafe(tailLen);
  const tailRead = await readAt(handle, filePath, timeoutMs, tailBuf, 0, tailLen, fileSize - tailLen);
  if (tailRead.bytesRead < 22) {
    throw new Error('压缩包损坏：无法定位目录结束记录');
  }
  const tail = tailBuf.subarray(0, tailRead.bytesRead);
  const eocdOff = findEocd(tail);
  if (eocdOff === -1) {
    throw new Error('压缩包损坏：未找到 ZIP 目录结束记录');
  }

  let cdCount = tail.readUInt16LE(eocdOff + 10);
  let cdSize = tail.readUInt32LE(eocdOff + 12);
  let cdOffset = tail.readUInt32LE(eocdOff + 16);

  if (eocdOff >= 20 && tail.readUInt32LE(eocdOff - 20) === ZIP_EOCD64_LOCATOR_SIG) {
    const eocd64Offset = Number(tail.readBigUInt64LE(eocdOff - 20 + 8));
    const eocd64Buf = Buffer.allocUnsafe(56);
    const eocd64Read = await readAt(handle, filePath, timeoutMs, eocd64Buf, 0, 56, eocd64Offset);
    if (eocd64Read.bytesRead >= 56 && eocd64Buf.readUInt32LE(0) === ZIP_EOCD64_SIG) {
      cdCount = Number(eocd64Buf.readBigUInt64LE(32));
      cdSize = Number(eocd64Buf.readBigUInt64LE(40));
      cdOffset = Number(eocd64Buf.readBigUInt64LE(48));
    }
  }

  if (!Number.isFinite(cdOffset) || cdOffset < 0) {
    throw new Error('压缩包损坏：目录偏移无效');
  }
  const clampedCdSize = Math.min(Number.isFinite(cdSize) ? cdSize : 0, MAX_CD_BYTES);
  if (clampedCdSize <= 0) {
    return { entries: [], cdCount: 0, truncated: false };
  }
  const cdBuf = Buffer.allocUnsafe(clampedCdSize);
  const cdRead = await readAt(handle, filePath, timeoutMs, cdBuf, 0, clampedCdSize, cdOffset);
  const entries = parseCentralDirectory(cdBuf.subarray(0, cdRead.bytesRead), cdCount);
  return {
    entries,
    cdCount,
    truncated: entries.length < cdCount || clampedCdSize < cdSize,
  };
}

async function listZipEntries(filePath, timeoutMs, maxEntries, fileSize) {
  let handle;
  let timedOut = false;
  try {
    handle = await openReadHandle(filePath, timeoutMs);
    const { entries, cdCount, truncated } = await readZipCentralDirectory(
      handle,
      filePath,
      timeoutMs,
      fileSize
    );
    const limited = entries.slice(0, maxEntries);
    return {
      ok: true,
      format: 'zip',
      canExtract: true,
      totalEntries: cdCount || entries.length,
      truncated: Boolean(truncated) || entries.length > limited.length,
      entries: limited,
    };
  } catch (err) {
    timedOut = err instanceof RemoteTimeoutError;
    throw err;
  } finally {
    await closeHandle(handle, timedOut);
  }
}

async function readZipEntry(
  filePath,
  entryPath,
  timeoutMs,
  fileSize,
  { maxOutBytes = MAX_EXTRACT_OUT_BYTES, maxCompressedBytes = MAX_EXTRACT_COMP_BYTES } = {}
) {
  const normalized = normalizeEntryPath(entryPath);
  let handle;
  let timedOut = false;
  try {
    handle = await openReadHandle(filePath, timeoutMs);
    const { entries } = await readZipCentralDirectory(handle, filePath, timeoutMs, fileSize);
    const target =
      entries.find((e) => e.entryPath === entryPath) ||
      entries.find((e) => normalizeEntryPath(e.entryPath) === normalized);
    if (!target) {
      return { ok: false, error: `压缩包中不存在条目：${entryPath}` };
    }
    if (target.isDirectory) {
      return { ok: false, error: `目标是文件夹条目，无法读取：${entryPath}` };
    }
    if (target.encrypted) {
      return { ok: false, error: '条目已加密，请使用系统默认程序解压查看' };
    }
    if (target.method !== 0 && target.method !== 8) {
      return { ok: false, error: `不支持的压缩算法（method=${target.method}），请使用系统默认程序解压查看` };
    }
    if (target.size > maxOutBytes) {
      return { ok: false, error: '条目解压后体积过大，请使用系统默认程序查看' };
    }
    if (target.compressedSize > maxCompressedBytes) {
      return { ok: false, error: '条目压缩体积过大，请使用系统默认程序查看' };
    }

    const lfhBuf = Buffer.allocUnsafe(30);
    const lfhRead = await readAt(handle, filePath, timeoutMs, lfhBuf, 0, 30, target.localOffset);
    if (lfhRead.bytesRead < 30 || lfhBuf.readUInt32LE(0) !== ZIP_LOCAL_SIG) {
      return { ok: false, error: '压缩包损坏：本地文件头无效' };
    }
    const dataOffset =
      target.localOffset + 30 + lfhBuf.readUInt16LE(26) + lfhBuf.readUInt16LE(28);

    const payload = Buffer.allocUnsafe(target.compressedSize);
    if (target.compressedSize > 0) {
      const payloadRead = await readAt(
        handle,
        filePath,
        timeoutMs,
        payload,
        0,
        target.compressedSize,
        dataOffset
      );
      if (payloadRead.bytesRead !== target.compressedSize) {
        return { ok: false, error: '压缩包损坏：条目数据不完整' };
      }
    }

    if (target.method === 0) {
      return {
        ok: true,
        buf: payload.subarray(0, Math.min(payload.length, maxOutBytes)),
        entryPath: target.entryPath,
        method: 0,
      };
    }
    try {
      const inflated = await inflateRawAsync(payload, { maxOutputLength: Math.max(1, maxOutBytes) });
      return { ok: true, buf: inflated, entryPath: target.entryPath, method: 8 };
    } catch (err) {
      if (/maxOutputLength|output length|Cannot create a Buffer larger/i.test(err?.message || '')) {
        return { ok: false, error: '条目解压后体积过大，请使用系统默认程序查看' };
      }
      return { ok: false, error: `解压失败：${err.code || err.message}` };
    }
  } catch (err) {
    timedOut = err instanceof RemoteTimeoutError;
    throw err;
  } finally {
    await closeHandle(handle, timedOut);
  }
}

// ---------------------------------------------------------------------------
// TAR / TAR.GZ streaming parser
// ---------------------------------------------------------------------------

function parseTarNumber(buf, offset, length) {
  if (buf[offset] & 0x80) {
    const isNegative = (buf[offset] & 0x40) !== 0;
    let value = buf[offset] & 0x3f;
    for (let i = 1; i < length; i += 1) {
      value = value * 256 + buf[offset + i];
    }
    return isNegative ? -value : value;
  }
  const raw = buf.toString('latin1', offset, offset + length).replace(/\0.*$/, '').trim();
  if (!raw) return 0;
  const parsed = parseInt(raw, 8);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseTarString(buf, offset, length) {
  const slice = buf.subarray(offset, offset + length);
  const end = slice.indexOf(0);
  return (end === -1 ? slice : slice.subarray(0, end)).toString('utf8');
}

function parsePaxRecords(paxBuf) {
  const out = {};
  let off = 0;
  while (off < paxBuf.length) {
    const spaceIdx = paxBuf.indexOf(0x20, off);
    if (spaceIdx === -1) break;
    const len = parseInt(paxBuf.toString('latin1', off, spaceIdx), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const recordEnd = off + len;
    if (recordEnd > paxBuf.length) break;
    const kv = paxBuf.toString('utf8', spaceIdx + 1, recordEnd - 1);
    const eq = kv.indexOf('=');
    if (eq !== -1) out[kv.slice(0, eq)] = kv.slice(eq + 1);
    off = recordEnd;
  }
  return out;
}

function createAsyncByteReader(stream, { maxTotalBytes = 0 } = {}) {
  const chunks = [];
  let headOffset = 0;
  let bufferedLen = 0;
  let totalRead = 0;
  let ended = false;
  let waiter = null;
  let failure = null;

  const wake = () => {
    if (!waiter) return;
    const w = waiter;
    waiter = null;
    w.resolve();
  };

  const fail = (err) => {
    if (!failure) failure = err;
    ended = true;
    wake();
  };

  stream.on('data', (chunk) => {
    if (ended) return;
    if (chunk && chunk.length > 0) {
      totalRead += chunk.length;
      if (maxTotalBytes > 0 && totalRead > maxTotalBytes) {
        const limitErr = new Error('压缩包解压总体积超过安全上限，请使用系统默认程序查看');
        limitErr.code = 'TAR_DECOMPRESS_LIMIT';
        try {
          stream.destroy(limitErr);
        } catch {
          // Ignore destroy errors.
        }
        fail(limitErr);
        return;
      }
      chunks.push(chunk);
      bufferedLen += chunk.length;
    }
    wake();
  });
  stream.on('end', () => {
    ended = true;
    wake();
  });
  stream.on('close', () => {
    ended = true;
    wake();
  });
  stream.on('error', (err) => {
    fail(err);
  });

  const consumeBytes = (nBytes) => {
    const want = Math.min(nBytes, bufferedLen);
    if (want <= 0) return Buffer.alloc(0);
    const first = chunks[0];
    const firstAvail = first.length - headOffset;
    if (firstAvail >= want) {
      const slice = first.subarray(headOffset, headOffset + want);
      headOffset += want;
      bufferedLen -= want;
      if (headOffset >= first.length) {
        chunks.shift();
        headOffset = 0;
      }
      return slice;
    }
    const out = Buffer.allocUnsafe(want);
    let written = 0;
    while (written < want && chunks.length > 0) {
      const cur = chunks[0];
      const avail = cur.length - headOffset;
      const take = Math.min(avail, want - written);
      cur.copy(out, written, headOffset, headOffset + take);
      written += take;
      headOffset += take;
      bufferedLen -= take;
      if (headOffset >= cur.length) {
        chunks.shift();
        headOffset = 0;
      }
    }
    return out;
  };

  const dropBytes = (nBytes) => {
    let left = Math.min(nBytes, bufferedLen);
    bufferedLen -= left;
    while (left > 0 && chunks.length > 0) {
      const cur = chunks[0];
      const avail = cur.length - headOffset;
      if (avail <= left) {
        left -= avail;
        chunks.shift();
        headOffset = 0;
      } else {
        headOffset += left;
        left = 0;
      }
    }
  };

  const reader = {
    get bufferedLength() {
      return bufferedLen;
    },
    fail,
    async ensure(nBytes) {
      if (failure) throw failure;
      while (bufferedLen < nBytes && !ended) {
        await new Promise((resolve) => {
          waiter = { resolve };
        });
        if (failure) throw failure;
      }
      if (failure) throw failure;
      return bufferedLen >= nBytes;
    },
    async take(nBytes) {
      await reader.ensure(nBytes);
      return consumeBytes(nBytes);
    },
    async skip(nBytes) {
      let remaining = nBytes;
      while (remaining > 0) {
        if (bufferedLen === 0) {
          const ok = await reader.ensure(1);
          if (!ok) return false;
        }
        const step = Math.min(remaining, bufferedLen);
        dropBytes(step);
        remaining -= step;
      }
      return true;
    },
    release() {
      chunks.length = 0;
      headOffset = 0;
      bufferedLen = 0;
    },
  };
  return reader;
}

function waitStreamClosed(stream, maxMs = 250) {
  if (!stream || stream.closed) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stream.off('close', finish);
      resolve();
    };
    const timer = setTimeout(finish, maxMs);
    timer.unref?.();
    stream.once('close', finish);
  });
}

function createTarWalk(filePath, isGzip, onEntry, { maxTotalBytes = isGzip ? MAX_TAR_GZ_TOTAL_BYTES : 0 } = {}) {
  let fileStream = null;
  let gunzip = null;
  let destroyed = false;

  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    try {
      fileStream?.on('error', () => {});
      fileStream?.destroy();
    } catch {
      // Ignore destroy errors.
    }
    try {
      gunzip?.on('error', () => {});
      gunzip?.destroy();
    } catch {
      // Ignore destroy errors.
    }
  };

  const promise = (async () => {
    if (destroyed) throw new RemoteTimeoutError();
    try {
      fileStream = fs.createReadStream(filePath);
      if (isGzip) {
        gunzip = zlib.createGunzip();
      }
      const source = isGzip ? gunzip : fileStream;
      const reader = createAsyncByteReader(source, { maxTotalBytes });
      if (isGzip) {
        // Explicit upstream error handler prevents uncaughtException when the .tar.gz file vanishes or disconnects mid-stream.
        fileStream.on('error', (err) => {
          reader.fail(err);
          try {
            gunzip?.destroy(err);
          } catch {
            // Ignore secondary destroy errors.
          }
        });
        fileStream.pipe(gunzip);
      }

      let longName = null;
      let paxPath = null;

      for (;;) {
        const header = await reader.take(512);
        if (header.length < 512) break;
        // End-of-archive marker: two zero blocks; the first all-zero header ends the walk.
        let allZero = true;
        for (let i = 0; i < 512; i += 1) {
          if (header[i] !== 0) {
            allZero = false;
            break;
          }
        }
        if (allZero) break;

        const typeFlag = String.fromCharCode(header[156] || 0x30);
        const size = parseTarNumber(header, 124, 12);
        if (size < 0 || !Number.isSafeInteger(size)) {
          throw new Error('TAR 条目头包含非法文件大小');
        }
        const paddedSize = Math.ceil(size / 512) * 512;
        if (!Number.isSafeInteger(paddedSize)) {
          throw new Error('TAR 条目头包含非法对齐大小');
        }

        if (typeFlag === 'L' || typeFlag === 'x' || typeFlag === 'g' || typeFlag === 'K') {
          if (size > MAX_TAR_META_BYTES) {
            throw new Error('TAR 扩展元数据块超过安全上限');
          }
          const payload = await reader.take(size);
          if (paddedSize > size) await reader.skip(paddedSize - size);
          if (typeFlag === 'L') {
            longName = parseTarString(payload, 0, payload.length);
          } else if (typeFlag === 'x') {
            const pax = parsePaxRecords(payload);
            if (pax.path) paxPath = pax.path;
          }
          // 'g' (global PAX) and 'K' (long linkname) are intentionally skipped.
          if (payload.length < size) break;
          continue;
        }

        const nameField = parseTarString(header, 0, 100);
        const prefixField = parseTarString(header, 345, 155);
        let entryPath = prefixField ? `${prefixField}/${nameField}` : nameField;
        if (paxPath) entryPath = paxPath;
        else if (longName) entryPath = longName;
        longName = null;
        paxPath = null;

        const isDirectory = typeFlag === '5' || entryPath.endsWith('/');
        const entry = {
          entryPath,
          name: entryBaseName(entryPath) || entryPath,
          isDirectory,
          size,
          compressedSize: size,
          method: isGzip ? 'gzip' : 'none',
          encrypted: false,
          mtimeMs: parseTarNumber(header, 136, 12) * 1000,
        };

        const verdict = await onEntry(entry);
        if (verdict && verdict.stop) break;
        if (verdict && verdict.wantPayload) {
          const payload = await reader.take(size);
          const done = await onEntry.payload(payload, entry);
          if (paddedSize > size && !(await reader.skip(paddedSize - size))) break;
          if (done === false) break;
          continue;
        }
        if (!(await reader.skip(paddedSize))) break;
      }

      return onEntry.finish ? await onEntry.finish() : undefined;
    } finally {
      destroy();
      await waitStreamClosed(fileStream);
    }
  })();

  return { promise, destroy };
}

async function runTarWalk(filePath, isGzip, onEntry, timeoutMs, walkOptions = {}) {
  if (!timeoutMs || timeoutMs <= 0) {
    const walk = createTarWalk(filePath, isGzip, onEntry, walkOptions);
    try {
      return await walk.promise;
    } finally {
      walk.destroy();
    }
  }
  let walk = null;
  // Create the read stream inside runRemoteIo so negative-cache & concurrency gates run before opening any fd.
  const res = await runRemoteIo(filePath, timeoutMs, () => {
    walk = createTarWalk(filePath, isGzip, onEntry, walkOptions);
    return walk.promise;
  });
  if (res === TIMEOUT_SENTINEL) {
    walk?.destroy();
    throw new RemoteTimeoutError();
  }
  walk?.destroy();
  return res;
}

async function listTarEntries(filePath, timeoutMs, maxEntries, isGzip, walkOptions = {}) {
  const entries = [];
  let totalEntries = 0;
  let truncated = false;
  const onEntry = async (entry) => {
    totalEntries += 1;
    if (entries.length < maxEntries) entries.push(entry);
    else truncated = true;
    return { stop: false };
  };
  onEntry.finish = () => ({
    ok: true,
    format: isGzip ? 'tar.gz' : 'tar',
    canExtract: true,
    totalEntries,
    truncated,
    entries,
  });
  return runTarWalk(filePath, isGzip, onEntry, timeoutMs, walkOptions);
}

async function readTarEntry(filePath, entryPath, timeoutMs, isGzip, maxOutBytes, walkOptions = {}) {
  const wanted = normalizeEntryPath(entryPath);
  let result = null;
  const onEntry = async (entry) => {
    if (normalizeEntryPath(entry.entryPath) !== wanted || entry.isDirectory) {
      return { stop: false };
    }
    if (entry.size > maxOutBytes) {
      result = { ok: false, error: '条目解压后体积过大，请使用系统默认程序查看' };
      return { stop: true };
    }
    result = { ok: true, buf: Buffer.alloc(0), entryPath: entry.entryPath };
    return { stop: false, wantPayload: true };
  };
  onEntry.payload = (payload, entry) => {
    if (payload.length < entry.size) {
      result = { ok: false, error: '压缩包已截断或损坏，无法完整读取该条目' };
      return false;
    }
    result = {
      ok: true,
      buf: Buffer.from(payload.subarray(0, Math.min(payload.length, maxOutBytes))),
      entryPath: entry.entryPath,
    };
    return false;
  };
  onEntry.finish = () => result || { ok: false, error: `压缩包中不存在条目：${entryPath}` };
  return runTarWalk(filePath, isGzip, onEntry, timeoutMs, walkOptions);
}

// ---------------------------------------------------------------------------
// Windows system tar.exe fallback
// ---------------------------------------------------------------------------

function systemTarAvailable() {
  if (!IS_WIN) return false;
  try {
    return fs.existsSync(SYSTEM_TAR_EXE);
  } catch {
    return false;
  }
}

function runSystemTar(args, filePath, timeoutMs, { encoding = 'utf8', maxBuffer = 8 * 1024 * 1024 } = {}) {
  // Keep execFile's own timeout above runRemoteIo's timeoutMs so runRemoteIo owns remote-timeout
  // classification instead of execFile killing first and being swallowed as an unsupported archive.
  const execTimeout = timeoutMs > 0 ? Math.max(TAR_TOOL_TIMEOUT_MS, timeoutMs + 2000) : TAR_TOOL_TIMEOUT_MS;
  let child = null;
  const run = () =>
    new Promise((resolve, reject) => {
      child = execFile(
        SYSTEM_TAR_EXE,
        args,
        {
          timeout: execTimeout,
          maxBuffer,
          windowsHide: true,
          encoding,
        },
        (err, stdout, stderr) => {
          if (err) {
            if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
              reject(err);
              return;
            }
            if (err.killed || err.code === 'ETIMEDOUT') {
              reject(new RemoteTimeoutError());
              return;
            }
            const msg = stderr ? String(stderr).trim() : err.message;
            reject(new Error(msg || err.message));
            return;
          }
          resolve({ stdout });
        }
      );
    });

  if (!timeoutMs || timeoutMs <= 0) {
    return run();
  }
  return runRemoteIo(filePath, timeoutMs, run).then((res) => {
    if (res === TIMEOUT_SENTINEL) {
      try {
        child?.kill();
      } catch {
        // Ignore kill error.
      }
      throw new RemoteTimeoutError();
    }
    return res;
  });
}

function unsupportedTarResult(format, hint) {
  return {
    ok: true,
    format,
    unsupported: true,
    canExtract: false,
    hint,
    totalEntries: 0,
    truncated: false,
    entries: [],
  };
}

// GNU tar (`-rw-r--r-- root/root 123 2024-01-01 10:00 name`)
const GNU_TAR_LIST_RE =
  /^([drwxlpscbh-])[rwxsStT-]{9}[+@.]?\s+\S+\/\S+\s+(\d+)\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\s+(.*)$/;
// Windows bsdtar / libarchive (`-rwxr-xr-x  0 0      0           2 2月 26  2024 docs/a b.txt`,
// `-rw-r--r--  0 Administrator Domain Users 10 2月 29  2024 docs/a.txt`,
// `drwxr-xr-x  0 root   root       0 Dec  2 16:50 docs/`, or `26 Feb  2024` day-first locales)
const BSD_TAR_LIST_RE =
  /^([drwxlpscbh-])[rwxsStT-]{9}[+@.]?\s+\d+\s+\S.*?\s+(\d+)\s+(?:(?:\d{1,2}[^\s\d]\S*|[^\s\d]\S*)\s+\d{1,2}|\d{1,2}\s+(?:\d{1,2}[^\s\d]\S*|[^\s\d]\S*)|\d{4}-\d{2}-\d{2})\s+(?:\d{4}|\d{1,2}:\d{2}(?::\d{2})?)\s+(.*)$/;

export function escapeBsdtarPattern(entryPath) {
  return String(entryPath || '').replace(/([*?[])/g, '\\$1');
}

export function parseTarListOutput(stdout) {
  const entries = [];
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, '');
    if (!line.trim()) continue;
    const match = GNU_TAR_LIST_RE.exec(line) || BSD_TAR_LIST_RE.exec(line);
    let entryPath = line;
    let size = 0;
    let isDirectory = line.endsWith('/');
    if (match) {
      const modeChar = match[1];
      size = Number(match[2]) || 0;
      entryPath = match[3];
      if (modeChar === 'l') {
        entryPath = entryPath.replace(/ -> .*$/, '');
      } else if (modeChar === 'h') {
        entryPath = entryPath.replace(/ link to .*$/, '');
      }
      isDirectory = modeChar === 'd' || entryPath.endsWith('/');
    }
    if (!entryPath) continue;
    entries.push({
      entryPath,
      name: entryBaseName(entryPath) || entryPath,
      isDirectory,
      size,
      compressedSize: size,
      method: 'system-tar',
      encrypted: false,
      mtimeMs: 0,
    });
  }
  return entries;
}

async function listViaSystemTar(filePath, timeoutMs, maxEntries, format) {
  if (!systemTarAvailable()) {
    return unsupportedTarResult(format, '当前系统缺少 tar.exe，无法浏览该格式，请使用系统默认程序打开');
  }
  try {
    const { stdout } = await runSystemTar(['-t', '-v', '-f', filePath], filePath, timeoutMs);
    const entries = parseTarListOutput(stdout);
    const limited = entries.slice(0, maxEntries);
    return {
      ok: true,
      format,
      canExtract: true,
      totalEntries: entries.length,
      truncated: entries.length > limited.length,
      entries: limited,
    };
  } catch (err) {
    if (err instanceof RemoteTimeoutError) throw err;
    return unsupportedTarResult(
      format,
      '当前 tar.exe 无法读取该压缩包（可能已加密或不受支持），请使用系统默认程序打开'
    );
  }
}

export function validateEntryPathForExtract(entryPath) {
  if (typeof entryPath !== 'string' || !entryPath.trim()) {
    return { ok: false, error: '条目路径不能为空' };
  }
  if (entryPath.includes('\0') || /[\r\n]/.test(entryPath)) {
    return { ok: false, error: '条目路径包含非法控制字符' };
  }
  const slashNorm = entryPath.replace(/\\/g, '/');
  if (slashNorm.startsWith('/') || /^[A-Za-z]:/.test(slashNorm)) {
    return { ok: false, error: '条目路径不能为绝对路径或包含盘符' };
  }
  const cleanEntry = normalizeEntryPath(slashNorm);
  if (!cleanEntry) {
    return { ok: false, error: '条目路径不能为空' };
  }
  if (cleanEntry.startsWith('-')) {
    return { ok: false, error: '条目路径不能以 - 开头' };
  }
  if (/^[A-Za-z]:/.test(cleanEntry) || cleanEntry.startsWith('/')) {
    return { ok: false, error: '条目路径不能为绝对路径或包含盘符' };
  }
  const segments = cleanEntry.split('/');
  if (segments.includes('..')) {
    return { ok: false, error: '条目路径不能包含 .. 上级目录引用' };
  }
  return { ok: true, entryPath: cleanEntry };
}

async function readViaSystemTar(filePath, entryPath, timeoutMs, maxOutBytes) {
  const validated = validateEntryPathForExtract(entryPath);
  if (!validated.ok) return { ok: false, error: validated.error };
  if (!systemTarAvailable()) {
    return { ok: false, error: '当前系统缺少 tar.exe，无法读取该条目，请使用系统默认程序打开' };
  }
  try {
    const { stdout } = await runSystemTar(
      ['-x', '-f', filePath, '-O', '--', escapeBsdtarPattern(validated.entryPath)],
      filePath,
      timeoutMs,
      { encoding: 'buffer', maxBuffer: maxOutBytes }
    );
    const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || '');
    if (buf.length > maxOutBytes) {
      return { ok: false, error: '条目解压后体积过大，请使用系统默认程序查看' };
    }
    return { ok: true, buf, entryPath: validated.entryPath };
  } catch (err) {
    if (err instanceof RemoteTimeoutError) throw err;
    if (err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      return { ok: false, error: '条目解压后体积过大，请使用系统默认程序查看' };
    }
    return {
      ok: false,
      error: '当前 tar.exe 无法读取该条目（可能已加密或不受支持），请使用系统默认程序打开',
    };
  }
}

// ---------------------------------------------------------------------------
// Extracted-entry classification
// ---------------------------------------------------------------------------

function looksBinaryBuffer(buf) {
  const len = Math.min(buf.length, 8192);
  let suspicious = 0;
  for (let i = 0; i < len; i += 1) {
    const b = buf[i];
    if (b === 0) return true;
    if (b < 7 || (b > 14 && b < 32 && b !== 27)) suspicious += 1;
  }
  return len > 0 && suspicious / len > 0.1;
}

function decodeUtf16BomText(slice) {
  if (slice.length < 2) return null;
  const isLe =
    slice[0] === 0xff &&
    slice[1] === 0xfe &&
    !(slice.length >= 4 && slice[2] === 0x00 && slice[3] === 0x00);
  const isBe = slice[0] === 0xfe && slice[1] === 0xff;
  if (!isLe && !isBe) return null;

  const bodyLen = (slice.length - 2) & ~1;
  const body = slice.subarray(2, 2 + bodyLen);
  let suspicious = 0;
  let units = 0;
  for (let i = 0; i < bodyLen; i += 2) {
    const code = isLe ? body.readUInt16LE(i) : body.readUInt16BE(i);
    units += 1;
    if (code === 0) return { isBinary: true, text: '' };
    if (code < 7 || (code > 14 && code < 32 && code !== 27)) suspicious += 1;
  }
  if (units > 0 && suspicious / units > 0.1) {
    return { isBinary: true, text: '' };
  }
  const text = isLe ? body.toString('utf16le') : Buffer.from(body).swap16().toString('utf16le');
  return { isBinary: false, text };
}

const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });

function trimIncompleteTrailingUtf8(slice) {
  const len = slice.length;
  if (len === 0) return slice;
  let i = len - 1;
  const minLead = Math.max(0, len - 4);
  while (i >= minLead && (slice[i] & 0xc0) === 0x80) i -= 1;
  if (i < minLead) return slice;
  const lead = slice[i];
  let expected = 1;
  if ((lead & 0xe0) === 0xc0) expected = 2;
  else if ((lead & 0xf0) === 0xe0) expected = 3;
  else if ((lead & 0xf8) === 0xf0) expected = 4;
  else return slice;
  return len - i < expected ? slice.subarray(0, i) : slice;
}

function decodeTextPreviewBuffer(slice, truncated) {
  if (!slice.length) return '';
  const utf8Slice = truncated ? trimIncompleteTrailingUtf8(slice) : slice;
  try {
    return UTF8_FATAL_DECODER.decode(utf8Slice);
  } catch {
    try {
      return new TextDecoder('gb18030').decode(slice, { stream: Boolean(truncated) });
    } catch {
      return slice.toString('utf8');
    }
  }
}

export function classifyExtractedEntry(buf, entryPath) {
  const normalized = normalizeEntryPath(entryPath);
  const name = path.win32.basename(normalized.replace(/\//g, '\\')) || normalized;
  const ext = path.win32.extname(name).toLowerCase();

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

  const sample = buf.subarray(0, MAX_TEXT_PREVIEW_BYTES);
  const utf16 = decodeUtf16BomText(sample);
  if (!(utf16 ? utf16.isBinary : looksBinaryBuffer(sample))) {
    const truncated = buf.length > MAX_TEXT_PREVIEW_BYTES;
    const text = utf16 ? utf16.text : decodeTextPreviewBuffer(sample, truncated);
    return {
      ok: true,
      kind: 'text',
      entryPath: normalized,
      name,
      size: buf.length,
      text,
      truncated,
      lineCount: text ? text.split(/\r?\n/).length : 0,
    };
  }

  return {
    ok: true,
    kind: 'binary',
    entryPath: normalized,
    name,
    size: buf.length,
    reason: BINARY_ENTRY_REASON,
  };
}

// ---------------------------------------------------------------------------
// Format sniffing
// ---------------------------------------------------------------------------

function sniffArchiveFormat(headBuf, filePath) {
  const lower = String(filePath || '').toLowerCase();
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'tar.gz';
  if (lower.endsWith('.tar.bz2') || lower.endsWith('.tbz2')) return 'tar.bz2';
  if (lower.endsWith('.tar.xz') || lower.endsWith('.txz')) return 'tar.xz';
  if (lower.endsWith('.tar.zst')) return 'tar.zst';

  if (headBuf.length >= 4) {
    if (headBuf[0] === 0x50 && headBuf[1] === 0x4b) {
      if (headBuf[2] === 0x03 && headBuf[3] === 0x04) return 'zip';
      if (headBuf[2] === 0x05 && headBuf[3] === 0x06) return 'zip';
      if (headBuf[2] === 0x07 && headBuf[3] === 0x08) return 'zip';
    }
    if (headBuf.readUInt32BE(0) === 0x377abcaf) return '7z';
    if (headBuf.readUInt32BE(0) === 0x52617221) return 'rar';
    if (headBuf[0] === 0x42 && headBuf[1] === 0x5a && headBuf[2] === 0x68) return 'bzip2';
    if (headBuf[0] === 0xfd && headBuf[1] === 0x37 && headBuf[2] === 0x7a && headBuf[3] === 0x58) {
      return 'xz';
    }
    if (headBuf.readUInt32LE(0) === 0xfd2fb528) return 'zstd';
    if (headBuf[0] === 0x1f && headBuf[1] === 0x8b) return 'gzip';
  }
  // TAR has "ustar" at offset 257.
  if (headBuf.length >= 262) {
    const magic = headBuf.toString('latin1', 257, 262);
    if (magic === 'ustar') return 'tar';
  }

  if (lower.endsWith('.tar')) return 'tar';
  if (lower.endsWith('.gz')) return 'gzip';
  if (lower.endsWith('.bz2')) return 'bzip2';
  if (lower.endsWith('.xz')) return 'xz';
  if (lower.endsWith('.zst')) return 'zstd';
  return 'unknown';
}

function formatLabel(format) {
  const labels = {
    zip: 'ZIP',
    tar: 'TAR',
    'tar.gz': 'TAR.GZ',
    'tar.bz2': 'TAR.BZ2',
    'tar.xz': 'TAR.XZ',
    'tar.zst': 'TAR.ZST',
    gzip: 'GZIP',
    bzip2: 'BZIP2',
    xz: 'XZ',
    zstd: 'ZSTD',
    '7z': '7Z',
    rar: 'RAR',
  };
  return labels[format] || String(format || '未知').toUpperCase();
}

// ---------------------------------------------------------------------------
// Top-level API
// ---------------------------------------------------------------------------

async function prepareArchive(filePath, { knownDrives, remoteTimeoutMs, prefetchedMeta }) {
  const timeoutMs = getRemoteProbeTimeoutMs(filePath, knownDrives, remoteTimeoutMs);
  const meta = hasUsableMeta(prefetchedMeta)
    ? prefetchedMeta
    : await inspectFilePathAsync(filePath, { timeoutMs });
  if (!meta.exists) {
    return { ok: false, error: `文件或目录不存在：${filePath}` };
  }
  if (meta.isDirectory) {
    return { ok: false, error: `目标是文件夹，无法作为压缩包打开：${filePath}` };
  }
  if (meta.isBrokenLink) {
    return { ok: false, error: `符号链接目标已失效：${filePath}` };
  }

  let handle;
  let timedOut = false;
  let headBuf;
  try {
    handle = await openReadHandle(filePath, timeoutMs);
    const readLen = Math.min(512, meta.size);
    headBuf = Buffer.allocUnsafe(Math.max(readLen, 0));
    if (readLen > 0) {
      const headRead = await readAt(handle, filePath, timeoutMs, headBuf, 0, readLen, 0);
      headBuf = headBuf.subarray(0, headRead.bytesRead);
    } else {
      headBuf = Buffer.alloc(0);
    }
  } catch (err) {
    timedOut = err instanceof RemoteTimeoutError;
    if (timedOut) {
      return { ok: false, timedOut: true, error: REMOTE_ARCHIVE_TIMEOUT_REASON };
    }
    return { ok: false, error: `读取压缩包失败：${err.code || err.message}` };
  } finally {
    await closeHandle(handle, timedOut);
  }

  return {
    ok: true,
    meta,
    timeoutMs,
    format: sniffArchiveFormat(headBuf, filePath),
  };
}

export async function listArchiveFile(
  filePath,
  {
    maxEntries = MAX_LIST_ENTRIES,
    maxTarGzTotalBytes = MAX_TAR_GZ_TOTAL_BYTES,
    knownDrives = [],
    remoteTimeoutMs = REMOTE_ACTION_TIMEOUT_MS,
    prefetchedMeta = null,
  } = {}
) {
  const prep = await prepareArchive(filePath, { knownDrives, remoteTimeoutMs, prefetchedMeta });
  if (!prep.ok) return prep;

  const { meta, timeoutMs, format } = prep;
  const limit = Math.max(1, Math.min(MAX_LIST_ENTRIES, Number(maxEntries) || MAX_LIST_ENTRIES));
  const tarWalkOpts = format === 'tar.gz' ? { maxTotalBytes: maxTarGzTotalBytes } : {};
  try {
    let res;
    if (format === 'zip') {
      res = await listZipEntries(filePath, timeoutMs, limit, meta.size);
    } else if (format === 'tar' || format === 'tar.gz') {
      res = await listTarEntries(filePath, timeoutMs, limit, format === 'tar.gz', tarWalkOpts);
    } else if (format === 'unknown') {
      res = {
        ok: true,
        format: 'unknown',
        unsupported: true,
        canExtract: false,
        hint: '无法识别的压缩包格式，请使用系统默认程序打开',
        totalEntries: 0,
        truncated: false,
        entries: [],
      };
    } else {
      res = await listViaSystemTar(filePath, timeoutMs, limit, format);
    }
    if (!res.ok) return res;
    return { ...res, formatLabel: formatLabel(res.format), fileSize: meta.size };
  } catch (err) {
    if (err instanceof RemoteTimeoutError) {
      return { ok: false, timedOut: true, error: REMOTE_ARCHIVE_TIMEOUT_REASON };
    }
    if (err?.code === 'TAR_DECOMPRESS_LIMIT') {
      return { ok: false, error: err.message };
    }
    return { ok: false, error: `读取压缩包目录失败：${err.code || err.message}` };
  }
}

export async function readArchiveEntryFile(
  filePath,
  entryPath,
  {
    maxOutBytes = MAX_EXTRACT_OUT_BYTES,
    maxCompressedBytes = MAX_EXTRACT_COMP_BYTES,
    maxTarGzTotalBytes = MAX_TAR_GZ_TOTAL_BYTES,
    knownDrives = [],
    remoteTimeoutMs = REMOTE_ACTION_TIMEOUT_MS,
    prefetchedMeta = null,
  } = {}
) {
  if (typeof entryPath !== 'string' || !entryPath.trim()) {
    return { ok: false, error: '条目路径不能为空' };
  }
  const prep = await prepareArchive(filePath, { knownDrives, remoteTimeoutMs, prefetchedMeta });
  if (!prep.ok) return prep;

  const { meta, timeoutMs, format } = prep;
  const clampedOut = Math.max(1, Math.min(MAX_EXTRACT_OUT_BYTES, Number(maxOutBytes) || MAX_EXTRACT_OUT_BYTES));
  const clampedComp = Math.max(1, Math.min(MAX_EXTRACT_COMP_BYTES, Number(maxCompressedBytes) || MAX_EXTRACT_COMP_BYTES));
  const tarWalkOpts = format === 'tar.gz' ? { maxTotalBytes: maxTarGzTotalBytes } : {};

  try {
    let extracted;
    if (format === 'zip') {
      extracted = await readZipEntry(filePath, entryPath, timeoutMs, meta.size, {
        maxOutBytes: clampedOut,
        maxCompressedBytes: clampedComp,
      });
    } else if (format === 'tar' || format === 'tar.gz') {
      extracted = await readTarEntry(filePath, entryPath, timeoutMs, format === 'tar.gz', clampedOut, tarWalkOpts);
    } else if (format === 'unknown') {
      return { ok: false, error: '无法识别的压缩包格式，请使用系统默认程序打开' };
    } else {
      extracted = await readViaSystemTar(filePath, entryPath, timeoutMs, clampedOut);
    }
    if (!extracted.ok) return extracted;
    return classifyExtractedEntry(extracted.buf, extracted.entryPath || entryPath);
  } catch (err) {
    if (err instanceof RemoteTimeoutError) {
      return { ok: false, timedOut: true, error: REMOTE_ARCHIVE_TIMEOUT_REASON };
    }
    if (err?.code === 'TAR_DECOMPRESS_LIMIT') {
      return { ok: false, error: err.message };
    }
    return { ok: false, error: `读取压缩包条目失败：${err.code || err.message}` };
  }
}
