import fs from 'node:fs';
import { win32 as path } from 'node:path';
import { detectBinaryFormat, formatHexDumpLines } from './binary-inspect.mjs';
import {
  REMOTE_ACTION_TIMEOUT_MS,
  getRemoteProbeTimeoutMs,
  isRemoteOrNetworkPath,
} from './fs-browse.mjs';
import { TIMEOUT_SENTINEL, inspectFilePathAsync, runRemoteIo } from './paths.mjs';
import { inspectPdfFile } from './pdf-inspect.mjs';
import { inspectSqliteFile } from './sqlite-inspect.mjs';

const IMAGE_MIME_MAP = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.bmp', 'image/bmp'],
  ['.ico', 'image/x-icon'],
  ['.svg', 'image/svg+xml'],
]);

const WIN_RESERVED_NAMES = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const WIN_ILLEGAL_CHARS = /[<>:"/\\|?*\x00-\x1f]/;

export const MAX_TEXT_PREVIEW_BYTES = 128 * 1024;
export const MAX_DIRECT_IMAGE_BYTES = 2 * 1024 * 1024;
export const MAX_DIRECT_THUMB_BYTES = 200 * 1024;
const MAX_GDI_THUMB_BYTES = 32 * 1024 * 1024;
export const MAX_CHUNK_BYTES = 2 * 1024 * 1024;
export const DEFAULT_CHUNK_BYTES = 1536 * 1024;
export const MAX_STREAM_FILE_BYTES = 32 * 1024 * 1024;

const SQLITE_EXTENSIONS = new Set(['.sqlite', '.sqlite3', '.db', '.db3']);

export function isImageExt(ext) {
  return IMAGE_MIME_MAP.has(String(ext || '').toLowerCase());
}

export function getImageMimeType(ext) {
  return IMAGE_MIME_MAP.get(String(ext || '').toLowerCase()) || null;
}

export function validateWindowsEntryName(rawName) {
  if (typeof rawName !== 'string') {
    return { ok: false, error: '名称不能为空' };
  }
  const name = rawName.trim();
  if (!name) {
    return { ok: false, error: '名称不能为空' };
  }
  if (name === '.' || name === '..') {
    return { ok: false, error: '名称不能为 . 或 ..' };
  }
  if (name.length > 200) {
    return { ok: false, error: '名称过长（最多 200 个字符）' };
  }
  if (WIN_ILLEGAL_CHARS.test(name)) {
    return { ok: false, error: '名称不能包含 < > : " / \\ | ? * 或控制字符' };
  }
  if (name.endsWith('.')) {
    return { ok: false, error: '名称不能以句点或空格结尾' };
  }
  if (WIN_RESERVED_NAMES.test(name)) {
    return { ok: false, error: `名称 "${name}" 为 Windows 保留设备名` };
  }
  return { ok: true, name };
}

function hasPrefetchedMeta(meta, requireFull = false) {
  if (
    !meta ||
    typeof meta !== 'object' ||
    typeof meta.exists !== 'boolean' ||
    typeof meta.isDirectory !== 'boolean' ||
    typeof meta.isBrokenLink !== 'boolean' ||
    typeof meta.size !== 'number'
  ) {
    return false;
  }
  if (!requireFull) return true;
  return typeof meta.path === 'string' && typeof meta.name === 'string' && typeof meta.ext === 'string';
}

export async function readImagePreviewDataUrl(
  targetPath,
  { maxDim = 256, shell = null, knownDrives = [], isRemote = null, remoteTimeoutMs = 0, prefetchedMeta = null } = {}
) {
  const ext = path.extname(targetPath).toLowerCase();
  const mime = getImageMimeType(ext);
  if (!mime) {
    return { ok: false, error: '不支持的图片格式' };
  }
  const remote = typeof isRemote === 'boolean' ? isRemote : isRemoteOrNetworkPath(targetPath, knownDrives);
  const timeoutMs = remote && remoteTimeoutMs > 0 ? remoteTimeoutMs : 0;
  const meta = hasPrefetchedMeta(prefetchedMeta)
    ? prefetchedMeta
    : await inspectFilePathAsync(targetPath, { timeoutMs });
  if (!meta.exists) {
    return { ok: false, error: '图片文件不存在或无法读取' };
  }
  if (meta.isDirectory || meta.isBrokenLink) {
    return { ok: false, error: '目标不是图片文件' };
  }
  const clampedMaxDim = Math.max(48, Math.min(1920, Number.isFinite(maxDim) ? Math.round(maxDim) : 256));
  const isThumbRequest = clampedMaxDim <= 320;
  const directLimit = isThumbRequest ? MAX_DIRECT_THUMB_BYTES : MAX_DIRECT_IMAGE_BYTES;
  const preferResize = ext === '.bmp' || meta.size > directLimit;
  const canUseGdiThumb =
    !remote &&
    meta.size <= MAX_GDI_THUMB_BYTES &&
    ext !== '.svg' &&
    ext !== '.gif' &&
    ext !== '.webp';

  if (preferResize && canUseGdiThumb && shell && typeof shell.makeImageThumb === 'function') {
    try {
      const thumb = await shell.makeImageThumb(targetPath, { maxDim: clampedMaxDim });
      if (thumb && thumb.dataUrl) {
        return {
          ok: true,
          dataUrl: thumb.dataUrl,
          width: thumb.width || null,
          height: thumb.height || null,
          origWidth: thumb.origWidth || null,
          origHeight: thumb.origHeight || null,
          size: meta.size,
        };
      }
    } catch {
      // Fall back to direct read if under safety cap.
    }
  }

  if (remote && isThumbRequest && meta.size > MAX_DIRECT_THUMB_BYTES) {
    return { ok: false, error: '网络路径图片较大，已跳过缩略图生成' };
  }
  if (meta.size > MAX_DIRECT_IMAGE_BYTES) {
    return { ok: false, error: '图片体积过大，请使用默认程序查看' };
  }

  try {
    const buf = await runRemoteIo(targetPath, timeoutMs, () => fs.promises.readFile(targetPath));
    if (buf === TIMEOUT_SENTINEL) {
      return { ok: false, error: '读取网络图片超时，请稍后重试或用默认程序查看' };
    }
    return {
      ok: true,
      dataUrl: `data:${mime};base64,${buf.toString('base64')}`,
      width: null,
      height: null,
      origWidth: null,
      origHeight: null,
      size: meta.size,
    };
  } catch (err) {
    return { ok: false, error: `读取图片失败：${err.message}` };
  }
}

function looksBinaryBuffer(buf) {
  const len = Math.min(buf.length, 8192);
  let suspicious = 0;
  for (let i = 0; i < len; i += 1) {
    const b = buf[i];
    if (b === 0) return true;
    if (b < 7 || (b > 14 && b < 32 && b !== 27)) {
      suspicious += 1;
    }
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
  const scanBytes = Math.min(body.length, 8192) & ~1;
  let suspicious = 0;
  let units = 0;
  for (let i = 0; i < scanBytes; i += 2) {
    const code = isLe ? body.readUInt16LE(i) : body.readUInt16BE(i);
    units += 1;
    if (code === 0) return { isBinary: true, text: '' };
    if (code < 7 || (code > 14 && code < 32 && code !== 27)) {
      suspicious += 1;
    }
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
  while (i >= minLead && (slice[i] & 0xc0) === 0x80) {
    i -= 1;
  }
  if (i < minLead) return slice;
  const lead = slice[i];
  let expected = 1;
  if ((lead & 0xe0) === 0xc0) expected = 2;
  else if ((lead & 0xf0) === 0xe0) expected = 3;
  else if ((lead & 0xf8) === 0xf0) expected = 4;
  else return slice;
  return len - i < expected ? slice.subarray(0, i) : slice;
}

function decodeTextPreviewBuffer(slice, truncated = false) {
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

export async function readQuickLookPreview(
  targetPath,
  {
    shell = null,
    maxBytes = MAX_TEXT_PREVIEW_BYTES,
    knownDrives = [],
    remoteTimeoutMs = REMOTE_ACTION_TIMEOUT_MS,
    prefetchedMeta = null,
  } = {}
) {
  const timeoutMs = getRemoteProbeTimeoutMs(targetPath, knownDrives, remoteTimeoutMs);
  const remote = isRemoteOrNetworkPath(targetPath, knownDrives);
  const meta = hasPrefetchedMeta(prefetchedMeta, true)
    ? prefetchedMeta
    : await inspectFilePathAsync(targetPath, { timeoutMs });
  if (!meta.exists) {
    return { ok: false, error: `文件或目录不存在：${targetPath}` };
  }
  if (meta.isDirectory) {
    let childCount = null;
    try {
      const dirEntries = await runRemoteIo(meta.path, timeoutMs, () => fs.promises.readdir(meta.path));
      childCount = dirEntries === TIMEOUT_SENTINEL ? null : dirEntries.length;
    } catch {
      childCount = null;
    }
    return {
      ok: true,
      preview: {
        kind: 'directory',
        meta,
        childCount,
      },
    };
  }
  if (meta.isBrokenLink) {
    return {
      ok: true,
      preview: {
        kind: 'binary',
        meta,
        reason: '符号链接目标已失效',
      },
    };
  }

  if (isImageExt(meta.ext)) {
    const img = await readImagePreviewDataUrl(meta.path, {
      maxDim: 1200,
      shell,
      knownDrives,
      isRemote: remote,
      remoteTimeoutMs,
      prefetchedMeta: meta,
    });
    if (img.ok) {
      return {
        ok: true,
        preview: {
          kind: 'image',
          meta,
          dataUrl: img.dataUrl,
          width: img.origWidth || img.width,
          height: img.origHeight || img.height,
        },
      };
    }
    return {
      ok: true,
      preview: {
        kind: 'binary',
        meta,
        reason: img.error || '无法生成图片预览',
      },
    };
  }

  if (meta.ext === '.pdf') {
    const pdfRes = await inspectPdfFile(meta.path, meta.size);
    if (pdfRes.ok) {
      return {
        ok: true,
        preview: {
          kind: 'pdf',
          meta,
          pdf: pdfRes.pdf,
        },
      };
    }
  }

  if (SQLITE_EXTENSIONS.has(meta.ext)) {
    const sqlRes = await inspectSqliteFile(meta.path);
    if (sqlRes.ok) {
      return {
        ok: true,
        preview: {
          kind: 'sqlite',
          meta,
          sqlite: sqlRes.sqlite,
        },
      };
    }
  }

  let handle;
  let timedOutIo = false;
  try {
    let openPromise = null;
    const opened = await runRemoteIo(meta.path, timeoutMs, () => {
      openPromise = fs.promises.open(meta.path, 'r');
      return openPromise;
    });
    if (opened === TIMEOUT_SENTINEL) {
      timedOutIo = true;
      if (openPromise) {
        openPromise.then((h) => h.close().catch(() => {})).catch(() => {});
      }
      return {
        ok: true,
        preview: {
          kind: 'binary',
          meta,
          reason: '读取网络文件内容超时，请稍后重试或用系统默认程序打开',
        },
      };
    }
    handle = opened;
    const readLen = Math.min(meta.size, maxBytes);
    const buf = Buffer.allocUnsafe(readLen);
    let bytesRead = 0;
    if (readLen > 0) {
      const readRes = await runRemoteIo(meta.path, timeoutMs, () => handle.read(buf, 0, readLen, 0));
      if (readRes === TIMEOUT_SENTINEL) {
        timedOutIo = true;
        return {
          ok: true,
          preview: {
            kind: 'binary',
            meta,
            reason: '读取网络文件内容超时，请稍后重试或用系统默认程序打开',
          },
        };
      }
      bytesRead = readRes.bytesRead;
    }
    const slice = buf.subarray(0, bytesRead);
    const utf16 = decodeUtf16BomText(slice);
    if (utf16 ? utf16.isBinary : looksBinaryBuffer(slice)) {
      return {
        ok: true,
        preview: {
          kind: 'binary',
          meta,
          reason: '二进制文件，请用系统默认程序打开',
          magic: detectBinaryFormat(slice, meta.ext),
          hexDump: formatHexDumpLines(slice, 4096),
        },
      };
    }
    const truncated = meta.size > bytesRead;
    const text = utf16 ? utf16.text : decodeTextPreviewBuffer(slice, truncated);
    const lineCount = text ? text.split(/\r?\n/).length : 0;
    return {
      ok: true,
      preview: {
        kind: 'text',
        meta,
        text,
        truncated,
        lineCount,
      },
    };
  } catch (err) {
    return {
      ok: true,
      preview: {
        kind: 'binary',
        meta,
        reason: `无法读取内容：${err.code || err.message}`,
      },
    };
  } finally {
    if (handle) {
      if (timedOutIo) {
        handle.close().catch(() => {});
      } else {
        try {
          await handle.close();
        } catch {
          // Ignore close error.
        }
      }
    }
  }
}

/**
 * Read a bounded binary slice from a local file for client-side preview engines.
 */
export async function readFileChunk(
  targetPath,
  {
    offset = 0,
    length = DEFAULT_CHUNK_BYTES,
    maxTotalBytes = MAX_STREAM_FILE_BYTES,
    knownDrives = [],
    remoteTimeoutMs = REMOTE_ACTION_TIMEOUT_MS,
  } = {}
) {
  const timeoutMs = getRemoteProbeTimeoutMs(targetPath, knownDrives, remoteTimeoutMs);
  const meta = await inspectFilePathAsync(targetPath, { timeoutMs });
  if (!meta.exists) {
    return { ok: false, error: `文件或目录不存在：${targetPath}` };
  }
  if (meta.isDirectory || meta.isBrokenLink) {
    return { ok: false, error: '目标不是可读取的普通文件' };
  }
  if (meta.size > maxTotalBytes) {
    return {
      ok: false,
      tooLarge: true,
      totalSize: meta.size,
      maxTotalBytes,
      error: `文件体积超过内置预览上限（${Math.round(maxTotalBytes / (1024 * 1024))} MB），请使用默认程序打开`,
    };
  }

  const safeOffset = Math.max(0, Number.isFinite(Number(offset)) ? Math.floor(Number(offset)) : 0);
  const safeLength = Math.max(
    1,
    Math.min(MAX_CHUNK_BYTES, Number.isFinite(Number(length)) ? Math.floor(Number(length)) : DEFAULT_CHUNK_BYTES)
  );
  const remaining = Math.max(0, meta.size - safeOffset);
  const readLen = Math.min(safeLength, remaining);

  let handle;
  try {
    handle = await fs.promises.open(meta.path, 'r');
    let bytesRead = 0;
    let base64 = '';
    if (readLen > 0) {
      const buf = Buffer.allocUnsafe(readLen);
      const res = await handle.read(buf, 0, readLen, safeOffset);
      bytesRead = res.bytesRead;
      base64 = buf.subarray(0, bytesRead).toString('base64');
    }
    return {
      ok: true,
      name: meta.name,
      ext: meta.ext,
      totalSize: meta.size,
      mtimeMs: meta.mtimeMs,
      offset: safeOffset,
      bytesRead,
      eof: safeOffset + bytesRead >= meta.size,
      base64,
    };
  } catch (err) {
    return { ok: false, error: `读取文件分片失败：${err.code || err.message}` };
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
