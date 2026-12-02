import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import { win32 as path } from 'node:path';
import {
  REMOTE_ACTION_TIMEOUT_MS,
  getRemoteProbeTimeoutMs,
  isRemoteOrNetworkPath,
} from './fs-browse.mjs';
import { TIMEOUT_SENTINEL, inspectFilePathAsync, runRemoteIo } from './paths.mjs';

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

const MAX_TEXT_PREVIEW_BYTES = 128 * 1024;
const MAX_DIRECT_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_DIRECT_THUMB_BYTES = 200 * 1024;
const MAX_GDI_THUMB_BYTES = 32 * 1024 * 1024;

const BINARY_EXTS = new Set([
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods', '.odp', '.epub', '.mobi', '.chm',
  '.zip', '.7z', '.rar', '.gz', '.tgz', '.bz2', '.xz', '.zst', '.lz4', '.tar', '.cab', '.iso', '.dmg',
  '.vhd', '.vhdx', '.msi', '.msix', '.appx', '.nupkg', '.vsix', '.jar', '.war', '.ear', '.apk', '.ipa',
  '.deb', '.rpm', '.whl', '.crx',
  '.exe', '.dll', '.sys', '.drv', '.ocx', '.scr', '.cpl', '.so', '.dylib', '.a', '.lib', '.o', '.class',
  '.pyc', '.pyo', '.wasm', '.node', '.lnk',
  '.mp3', '.wav', '.flac', '.aac', '.m4a', '.ogg', '.opus', '.wma', '.mid', '.midi',
  '.mp4', '.mkv', '.avi', '.mov', '.wmv', '.flv', '.webm', '.m4v', '.mpg', '.mpeg', '.3gp',
  '.tif', '.tiff', '.psd', '.heic', '.heif', '.avif', '.raw', '.cr2', '.nef', '.dng',
  '.ttf', '.otf', '.woff', '.woff2', '.eot', '.fon',
  '.sqlite', '.sqlite3', '.mdb', '.accdb', '.parquet', '.arrow', '.feather', '.pickle', '.pkl',
  '.npy', '.npz', '.pt', '.pth', '.onnx', '.safetensors', '.gguf',
]);

export function isImageExt(ext) {
  return IMAGE_MIME_MAP.has(String(ext || '').toLowerCase());
}

function isBinaryExt(ext) {
  return BINARY_EXTS.has(String(ext || '').toLowerCase());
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
    } catch (err) {
      if (/dimensions exceed safety limit/i.test(err?.message || '')) {
        return { ok: false, error: '图片分辨率超过 6400 万像素上限，请使用默认程序查看' };
      }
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
  const len = buf.length;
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

function detectUtf16Bom(slice) {
  if (slice[0] === 0xff && slice[1] === 0xfe && !(slice[2] === 0 && slice[3] === 0)) return 'utf-16le';
  if (slice[0] === 0xfe && slice[1] === 0xff) return 'utf-16be';
  return null;
}

function decodeUtf16Chunk(slice, encoding, offset, more) {
  const start = offset === 0 ? 2 : 0;
  let end = slice.length - (slice.length % 2);
  const isLe = encoding === 'utf-16le';
  const readUnit = (i) => isLe ? slice.readUInt16LE(i) : slice.readUInt16BE(i);
  let suspicious = 0;
  for (let i = start; i < end; i += 2) {
    const code = readUnit(i);
    if (!code) return null;
    if (code < 7 || (code > 14 && code < 32 && code !== 27)) suspicious += 1;
  }
  if (suspicious > (end - start) / 20) return null;
  if (more && end > start) {
    const last = readUnit(end - 2);
    if ((last >= 0xd800 && last <= 0xdbff) || last === 13) end -= 2;
  }
  const body = slice.subarray(start, end);
  return {
    encoding,
    consumed: more ? end : slice.length,
    text: isLe ? body.toString('utf16le') : Buffer.from(body).swap16().toString('utf16le'),
  };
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

function trimIncompleteTrailingGb18030(slice) {
  const isDigit = (b) => b >= 0x30 && b <= 0x39;
  const isLead = (b) => b >= 0x81 && b <= 0xfe;
  for (let i = 0; i < slice.length;) {
    if (!isLead(slice[i])) { i += 1; continue; }
    if (i + 1 === slice.length) return slice.subarray(0, i);
    const next = slice[i + 1];
    if (isDigit(next)) {
      if (i + 2 === slice.length || (isLead(slice[i + 2]) && i + 3 === slice.length)) {
        return slice.subarray(0, i);
      }
      if (isLead(slice[i + 2]) && isDigit(slice[i + 3])) { i += 4; continue; }
    }
    i += next >= 0x40 && next <= 0xfe && next !== 0x7f ? 2 : 1;
  }
  return slice;
}

function decodeTextChunk(slice, encoding, offset, more) {
  if (encoding === 'utf-16le' || encoding === 'utf-16be') {
    return decodeUtf16Chunk(slice, encoding, offset, more);
  }
  if (looksBinaryBuffer(slice)) return null;
  const trimCr = (bytes) => more && bytes.at(-1) === 13 ? bytes.subarray(0, -1) : bytes;
  const decoderOpts = { ignoreBOM: offset !== 0 };
  if (encoding !== 'gb18030') {
    const bytes = trimCr(more ? trimIncompleteTrailingUtf8(slice) : slice);
    try {
      const decoder = offset === 0 ? UTF8_FATAL_DECODER : new TextDecoder('utf-8', { fatal: true, ...decoderOpts });
      return { encoding: 'utf-8', consumed: bytes.length, text: decoder.decode(bytes) };
    } catch {
      // A file whose first segment is ASCII can still turn out to be GB18030.
    }
  }
  const bytes = trimCr(more ? trimIncompleteTrailingGb18030(slice) : slice);
  return { encoding: 'gb18030', consumed: bytes.length, text: new TextDecoder('gb18030', decoderOpts).decode(bytes) };
}

const previewCursorKey = randomBytes(32);
const INVALID_CURSOR_REASON = '文件已更改或续读位置已失效，请关闭后重新打开预览';

function textCursorTag(meta, payload) {
  return createHmac('sha256', previewCursorKey)
    .update(JSON.stringify([meta.path, meta.size, meta.mtimeMs, payload]))
    .digest();
}

function makeTextCursor(meta, offset, encoding) {
  const payload = `${offset}:${encoding}`;
  return `${payload}:${textCursorTag(meta, payload).toString('base64url')}`;
}

function parseTextCursor(meta, token) {
  const match = typeof token === 'string' && token.length <= 96
    ? /^(\d{1,16}):(utf-8|utf-16le|utf-16be|gb18030):([\w-]{43})$/.exec(token)
    : null;
  if (!match) return null;
  const [, position, encoding, tag] = match;
  const offset = Number(position);
  if (!Number.isSafeInteger(offset) || offset <= 0 || offset >= meta.size) return null;
  if (!timingSafeEqual(textCursorTag(meta, `${position}:${encoding}`), Buffer.from(tag, 'base64url'))) return null;
  return { offset, encoding };
}

const BINARY_FILE_REASON = '二进制文件，请用系统默认程序打开';
const REMOTE_READ_TIMEOUT_REASON = '读取网络文件内容超时，请稍后重试或用系统默认程序打开';

function binaryPreview(meta, reason) {
  return { ok: true, preview: { kind: 'binary', meta, reason } };
}

export async function readQuickLookPreview(
  targetPath,
  {
    shell = null,
    maxBytes = MAX_TEXT_PREVIEW_BYTES,
    knownDrives = [],
    remoteTimeoutMs = REMOTE_ACTION_TIMEOUT_MS,
    prefetchedMeta = null,
    cursor = undefined,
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
  const continuation = cursor === undefined ? null : parseTextCursor(meta, cursor);
  if (cursor !== undefined && (!continuation || meta.isDirectory || meta.isBrokenLink || isImageExt(meta.ext) || isBinaryExt(meta.ext))) {
    return { ok: false, error: INVALID_CURSOR_REASON };
  }
  const offset = continuation?.offset ?? 0;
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
    return binaryPreview(meta, '符号链接目标已失效');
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
    return binaryPreview(meta, img.error || '无法生成图片预览');
  }

  if (isBinaryExt(meta.ext)) {
    return binaryPreview(meta, BINARY_FILE_REASON);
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
      return binaryPreview(meta, REMOTE_READ_TIMEOUT_REASON);
    }
    handle = opened;
    const readLen = Math.min(meta.size - offset, Math.min(MAX_TEXT_PREVIEW_BYTES, maxBytes));
    const buf = Buffer.allocUnsafe(readLen);
    let bytesRead = 0;
    if (readLen > 0) {
      const readRes = await runRemoteIo(meta.path, timeoutMs, () => handle.read(buf, 0, readLen, offset));
      if (readRes === TIMEOUT_SENTINEL) {
        timedOutIo = true;
        return binaryPreview(meta, REMOTE_READ_TIMEOUT_REASON);
      }
      bytesRead = readRes.bytesRead;
    }
    const slice = buf.subarray(0, bytesRead);
    const encoding = continuation?.encoding ?? detectUtf16Bom(slice);
    const chunk = decodeTextChunk(slice, encoding, offset, offset + bytesRead < meta.size);
    if (!chunk) return binaryPreview(meta, BINARY_FILE_REASON);
    const end = offset + chunk.consumed;
    const truncated = end < meta.size;
    if (truncated && end === offset) return { ok: false, error: INVALID_CURSOR_REASON };
    const { text } = chunk;
    const lineCount = text ? text.split(/\r?\n/).length : 0;
    return {
      ok: true,
      preview: {
        kind: 'text',
        meta,
        text,
        truncated,
        lineCount,
        bytesRead: end,
        nextCursor: truncated ? makeTextCursor(meta, end, chunk.encoding) : null,
      },
    };
  } catch (err) {
    return binaryPreview(meta, `无法读取内容：${err.code || err.message}`);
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
