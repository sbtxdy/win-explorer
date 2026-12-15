import fs from 'node:fs';
import { win32 as path } from 'node:path';
import { isRemoteOrNetworkPath } from './fs-browse.mjs';
import { SYMLINK_TARGET_TIMEOUT_MS, TIMEOUT_SENTINEL, runRemoteIo } from './paths.mjs';

function createOptionalDecoder(label, options) {
  try {
    return new TextDecoder(label, options);
  } catch {
    return null;
  }
}

const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });
const UTF8_FATAL_IGNORE_BOM_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const UTF8_LENIENT_DECODER = new TextDecoder('utf-8', { fatal: false });
const UTF8_LENIENT_IGNORE_BOM_DECODER = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });
const GB18030_DECODER = createOptionalDecoder('gb18030');
const GB18030_IGNORE_BOM_DECODER = createOptionalDecoder('gb18030', { ignoreBOM: true });
export const BINARY_EXTS = new Set([
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods', '.odp', '.epub', '.mobi', '.chm',
  '.zip', '.7z', '.rar', '.gz', '.tgz', '.bz2', '.xz', '.zst', '.lz4', '.tar', '.cab', '.iso', '.dmg',
  '.vhd', '.vhdx', '.msi', '.msix', '.appx', '.nupkg', '.vsix', '.jar', '.war', '.ear', '.apk', '.ipa',
  '.deb', '.rpm', '.whl', '.crx', '.cbz', '.xpi', '.tbz2', '.txz',
  '.exe', '.dll', '.sys', '.drv', '.ocx', '.scr', '.cpl', '.so', '.dylib', '.a', '.lib', '.o', '.class',
  '.pyc', '.pyo', '.wasm', '.node', '.lnk',
  '.mp3', '.wav', '.flac', '.aac', '.m4a', '.ogg', '.oga', '.opus', '.wma', '.mid', '.midi',
  '.mp4', '.mkv', '.avi', '.mov', '.wmv', '.flv', '.webm', '.ogv', '.m4v', '.mpg', '.mpeg', '.3gp',
  '.tif', '.tiff', '.psd', '.heic', '.heif', '.avif', '.raw', '.cr2', '.nef', '.dng',
  '.ttf', '.otf', '.woff', '.woff2', '.eot', '.fon',
  '.sqlite', '.sqlite3', '.sqlite-wal', '.sqlite-shm', '.sqlite3-wal', '.sqlite3-shm', '.db', '.db3',
  '.mdb', '.accdb', '.parquet', '.arrow', '.feather', '.pickle', '.pkl',
  '.npy', '.npz', '.pt', '.pth', '.onnx', '.safetensors', '.gguf',
]);

export function isBinaryExt(ext) {
  return BINARY_EXTS.has(String(ext || '').toLowerCase());
}

export function hasPrefetchedMeta(meta, { requirePath = false, requireExt = false } = {}) {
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
  if (requireExt) {
    return typeof meta.path === 'string' && typeof meta.name === 'string' && typeof meta.ext === 'string';
  }
  if (requirePath) {
    return typeof meta.path === 'string' && typeof meta.name === 'string';
  }
  return true;
}

export async function openReadHandle(filePath, timeoutMs = 0) {
  if (!(timeoutMs > 0)) {
    return fs.promises.open(filePath, 'r');
  }
  let openPromise = null;
  const opened = await runRemoteIo(filePath, timeoutMs, () => {
    openPromise = fs.promises.open(filePath, 'r');
    return openPromise;
  });
  if (opened === TIMEOUT_SENTINEL) {
    openPromise?.then((h) => h.close().catch(() => {})).catch(() => {});
    return TIMEOUT_SENTINEL;
  }
  return opened;
}

export function readHandleAt(handle, filePath, timeoutMs, buf, offset, length, position) {
  if (!(timeoutMs > 0)) {
    return handle.read(buf, offset, length, position);
  }
  return runRemoteIo(filePath, timeoutMs, () => handle.read(buf, offset, length, position));
}

export async function closeHandle(handle, timedOut = false) {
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

/**
 * Resolve symlink targets safely without poisoning local drive negative caches:
 * local lstat/readlink/realpath bypass the remote cache, while symlinks whose
 * target points at a remote share route realpath through that remote key.
 */
export async function resolveRealPathSafe(
  targetPath,
  {
    knownDrives = [],
    isRemote = undefined,
    knownIsSymlink = undefined,
    timeoutMs = 0,
    remoteTimeoutMs = 0,
    remoteRealpathTimeoutMs = undefined,
    realpath = null,
  } = {}
) {
  const original = typeof targetPath === 'string' ? targetPath : '';
  if (!original.trim()) {
    return { ok: true, realPath: original, isRemote: Boolean(isRemote), isSymlink: false, timedOut: false };
  }
  const realpathImpl = typeof realpath === 'function' ? realpath : (p) => fs.promises.realpath(p);
  const originalIsRemote =
    typeof isRemote === 'boolean' ? isRemote : isRemoteOrNetworkPath(original, knownDrives);
  const remoteProbeTimeout = remoteTimeoutMs > 0 ? remoteTimeoutMs : (timeoutMs > 0 ? timeoutMs : SYMLINK_TARGET_TIMEOUT_MS);
  const probeTimeout = originalIsRemote ? remoteProbeTimeout : timeoutMs;
  const localIoOpts = originalIsRemote ? {} : { bypassRemoteCache: true, recordNegativeCache: false };

  let isSymlink = typeof knownIsSymlink === 'boolean' ? knownIsSymlink : false;
  let linkTarget = null;
  try {
    if (typeof knownIsSymlink !== 'boolean') {
      const lstatRes = await runRemoteIo(original, probeTimeout, () => fs.promises.lstat(original), localIoOpts);
      if (lstatRes === TIMEOUT_SENTINEL) {
        return { ok: false, realPath: original, isRemote: originalIsRemote, isSymlink: false, timedOut: true };
      }
      isSymlink = Boolean(lstatRes?.isSymbolicLink?.());
    }
    if (isSymlink) {
      try {
        const rl = await runRemoteIo(original, probeTimeout, () => fs.promises.readlink(original), localIoOpts);
        if (rl !== TIMEOUT_SENTINEL && typeof rl === 'string' && rl) {
          linkTarget = path.resolve(path.dirname(original), rl);
        }
      } catch {
        // Ignore readlink error; fall through to realpath.
      }
    }
  } catch {
    if (typeof realpath !== 'function') {
      return { ok: true, realPath: original, isRemote: originalIsRemote, isSymlink: false, timedOut: false };
    }
  }

  let resolved = linkTarget || original;
  const linkTargetIsRemote = Boolean(linkTarget && isRemoteOrNetworkPath(linkTarget, knownDrives));
  const realpathTimeout = originalIsRemote
    ? (remoteRealpathTimeoutMs !== undefined ? remoteRealpathTimeoutMs : probeTimeout)
    : probeTimeout;
  try {
    const rp = linkTargetIsRemote
      ? await runRemoteIo(linkTarget, remoteProbeTimeout, () => realpathImpl(original))
      : await runRemoteIo(original, realpathTimeout, () => realpathImpl(original), localIoOpts);
    if (rp === TIMEOUT_SENTINEL) {
      return { ok: false, realPath: resolved, isRemote: originalIsRemote || linkTargetIsRemote, isSymlink, timedOut: true };
    }
    if (typeof rp === 'string' && rp) resolved = rp;
  } catch {
    // Keep readlink target or original path when realpath fails.
  }

  const targetRemote = originalIsRemote || isRemoteOrNetworkPath(resolved, knownDrives);
  return { ok: true, realPath: resolved, isRemote: targetRemote, isSymlink, timedOut: false };
}

export function looksBinaryBuffer(buf, maxBytes = buf.length) {
  const len = Math.min(buf.length, maxBytes);
  let suspicious = 0;
  for (let i = 0; i < len; i += 1) {
    const b = buf[i];
    if (b === 0) return true;
    if (b < 7 || (b > 14 && b < 32 && b !== 27)) suspicious += 1;
  }
  return len > 0 && suspicious / len > 0.1;
}

export function detectUtf16Bom(slice) {
  if (slice.length < 2) return null;
  if (
    slice[0] === 0xff &&
    slice[1] === 0xfe &&
    !(slice.length >= 4 && slice[2] === 0 && slice[3] === 0)
  ) {
    return 'utf-16le';
  }
  if (slice[0] === 0xfe && slice[1] === 0xff) return 'utf-16be';
  return null;
}

export function decodeUtf16Chunk(slice, encoding, offset = 0, more = false, { allowBinary = false } = {}) {
  const isLe = encoding === 'utf-16le';
  const hasMatchingBom =
    offset === 0 &&
    slice.length >= 2 &&
    ((isLe && slice[0] === 0xff && slice[1] === 0xfe) || (!isLe && slice[0] === 0xfe && slice[1] === 0xff));
  const start = hasMatchingBom ? 2 : 0;
  let end = slice.length - ((slice.length - start) % 2);
  const readUnit = (i) => (isLe ? slice.readUInt16LE(i) : slice.readUInt16BE(i));
  if (!allowBinary) {
    let suspicious = 0;
    for (let i = start; i < end; i += 2) {
      const code = readUnit(i);
      if (!code) return null;
      if (code < 7 || (code > 14 && code < 32 && code !== 27)) suspicious += 1;
    }
    if (suspicious > (end - start) / 20) return null;
  }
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

export function trimIncompleteTrailingUtf8(slice) {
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

function countUtf8Signals(text) {
  let validMultiByte = 0;
  let replacement = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0xfffd) {
      replacement += 1;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        validMultiByte += 1;
        i += 1;
        continue;
      }
    }
    // Count 3-byte+ UTF-8 codepoints (CJK, punctuation, symbols) while excluding
    // 2-byte U+0080..U+07FF to avoid accidental GBK byte-pair collisions.
    if (code >= 0x0800) {
      validMultiByte += 1;
    }
  }
  return { validMultiByte, replacement };
}

function isLikelyMixedUtf8(lenientText) {
  const { validMultiByte, replacement } = countUtf8Signals(lenientText);
  return validMultiByte >= 3 && replacement > 0 && replacement / (validMultiByte + replacement) <= 0.35;
}

function decodeMixedUtf8ByLine(bytes, offset) {
  const parts = [];
  let lineStart = 0;
  while (lineStart < bytes.length) {
    const nlIdx = bytes.indexOf(0x0a, lineStart);
    const lineEnd = nlIdx === -1 ? bytes.length : nlIdx + 1;
    const lineBytes = bytes.subarray(lineStart, lineEnd);
    const atFileStart = offset === 0 && lineStart === 0;
    const fatalDecoder = atFileStart ? UTF8_FATAL_DECODER : UTF8_FATAL_IGNORE_BOM_DECODER;
    try {
      parts.push(fatalDecoder.decode(lineBytes));
    } catch {
      const lenientDecoder = atFileStart ? UTF8_LENIENT_DECODER : UTF8_LENIENT_IGNORE_BOM_DECODER;
      const lineLenient = lenientDecoder.decode(lineBytes);
      const lineSig = countUtf8Signals(lineLenient);
      // Preserve valid UTF-8 CJK on lines with a stray corrupt byte instead of turning the line into GB18030 mojibake.
      const keepLenientUtf8 =
        lineSig.validMultiByte >= 2 &&
        lineSig.replacement > 0 &&
        lineSig.replacement / (lineSig.validMultiByte + lineSig.replacement) <= 0.25;
      if (keepLenientUtf8) {
        parts.push(lineLenient);
      } else {
        const gbDecoder = atFileStart ? GB18030_DECODER : GB18030_IGNORE_BOM_DECODER;
        parts.push(gbDecoder ? gbDecoder.decode(lineBytes) : lineLenient);
      }
    }
    lineStart = lineEnd;
  }
  return parts.join('');
}

export function decodeTextChunk(
  slice,
  encoding,
  offset = 0,
  more = false,
  { trimCr = true, maxBinaryCheckBytes = Math.min(slice.length, 8192), strictEncoding = false } = {}
) {
  if (encoding === 'utf-16le' || encoding === 'utf-16be') {
    return decodeUtf16Chunk(slice, encoding, offset, more && trimCr, { allowBinary: strictEncoding });
  }
  if (looksBinaryBuffer(slice, maxBinaryCheckBytes)) return null;
  const maybeTrimCr = (bytes) => (more && trimCr && bytes.at(-1) === 13 ? bytes.subarray(0, -1) : bytes);
  const fatalUtf8 = offset === 0 ? UTF8_FATAL_DECODER : UTF8_FATAL_IGNORE_BOM_DECODER;
  const lenientUtf8 = offset === 0 ? UTF8_LENIENT_DECODER : UTF8_LENIENT_IGNORE_BOM_DECODER;
  const gb18030 = offset === 0 ? GB18030_DECODER : GB18030_IGNORE_BOM_DECODER;
  const hasUtf8Bom =
    encoding === 'utf-8-bom' ||
    (offset === 0 && slice.length >= 3 && slice[0] === 0xef && slice[1] === 0xbb && slice[2] === 0xbf);
  const strictUtf8 = encoding === 'utf-8-strict' || (strictEncoding && encoding === 'utf-8');
  if (encoding !== 'gb18030') {
    const bytes = maybeTrimCr(more ? trimIncompleteTrailingUtf8(slice) : slice);
    try {
      return {
        encoding: hasUtf8Bom ? 'utf-8-bom' : 'utf-8',
        consumed: bytes.length,
        text: fatalUtf8.decode(bytes),
      };
    } catch {
      if (hasUtf8Bom || strictUtf8) {
        return {
          encoding: hasUtf8Bom ? 'utf-8-bom' : 'utf-8',
          consumed: bytes.length,
          text: lenientUtf8.decode(bytes),
        };
      }
      const lenientText = lenientUtf8.decode(bytes);
      if (isLikelyMixedUtf8(lenientText)) {
        return {
          encoding: 'utf-8',
          consumed: bytes.length,
          text: decodeMixedUtf8ByLine(bytes, offset),
        };
      }
      // A file whose first segment is ASCII can still turn out to be GB18030.
    }
  }
  const bytes = maybeTrimCr(more ? trimIncompleteTrailingGb18030(slice) : slice);
  if (gb18030) {
    try {
      return { encoding: 'gb18030', consumed: bytes.length, text: gb18030.decode(bytes) };
    } catch {
      // Fall through to UTF-8 fallback.
    }
  }
  return { encoding: 'utf-8', consumed: bytes.length, text: bytes.toString('utf8') };
}
