import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import { win32 as path } from 'node:path';
import {
  REMOTE_ACTION_TIMEOUT_MS,
  getRemoteProbeTimeoutMs,
  isRemoteOrNetworkPath,
} from './fs-browse.mjs';
import { SYMLINK_TARGET_TIMEOUT_MS, TIMEOUT_SENTINEL, inspectFilePathAsync, runRemoteIo } from './paths.mjs';
import {
  closeHandle,
  decodeTextChunk,
  detectUtf16Bom,
  hasPrefetchedMeta,
  isBinaryExt,
  openReadHandle,
  readHandleAt,
  resolveRealPathSafe,
} from './preview-common.mjs';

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
const MAX_DIRECT_THUMB_BYTES = 200 * 1024;
const MAX_GDI_DIRECT_IMAGE_BYTES = 512 * 1024;
const MAX_NON_GDI_IMAGE_BYTES = 700 * 1024;
const MAX_GDI_THUMB_BYTES = 32 * 1024 * 1024;
const NON_GDI_IMAGE_EXTS = new Set(['.svg', '.gif', '.webp', '.ico']);
const IMAGE_TOO_LARGE_ERROR = '图片体积过大，请使用侧栏或默认程序查看';
const CLOUD_PLACEHOLDER_ERROR = '该文件为 OneDrive 仅联机占位文件，未下载到本地，请先在资源管理器中下载后再预览';
const REMOTE_IMAGE_TIMEOUT_ERROR = '读取网络图片超时，请稍后重试或用默认程序查看';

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

async function readImageFileBounded(
  ioTarget,
  mime,
  {
    timeoutMs = 0,
    cap = MAX_NON_GDI_IMAGE_BYTES,
    sizeExceededError = IMAGE_TOO_LARGE_ERROR,
    gdiRetryMinBytes = 0,
  } = {}
) {
  let handle = null;
  let timedOutIo = false;
  try {
    const opened = await openReadHandle(ioTarget, timeoutMs);
    if (opened === TIMEOUT_SENTINEL) {
      timedOutIo = true;
      return { ok: false, error: REMOTE_IMAGE_TIMEOUT_ERROR };
    }
    handle = opened;
    const liveStat = timeoutMs > 0
      ? await runRemoteIo(ioTarget, timeoutMs, () => handle.stat())
      : await handle.stat();
    if (liveStat === TIMEOUT_SENTINEL) {
      timedOutIo = true;
      return { ok: false, error: REMOTE_IMAGE_TIMEOUT_ERROR };
    }
    const liveSize = Number.isFinite(liveStat?.size) ? liveStat.size : 0;
    if (gdiRetryMinBytes > 0 && liveSize > gdiRetryMinBytes && liveSize <= MAX_GDI_THUMB_BYTES) {
      return { needGdi: true, liveSize };
    }
    if (liveSize > cap) {
      return { ok: false, error: sizeExceededError };
    }
    const buf = Buffer.allocUnsafe(cap + 1);
    let totalRead = 0;
    while (totalRead <= cap) {
      const readRes = await readHandleAt(
        handle,
        ioTarget,
        timeoutMs,
        buf,
        totalRead,
        cap + 1 - totalRead,
        totalRead
      );
      if (readRes === TIMEOUT_SENTINEL) {
        timedOutIo = true;
        return { ok: false, error: REMOTE_IMAGE_TIMEOUT_ERROR };
      }
      const n = readRes?.bytesRead || 0;
      if (n <= 0) break;
      totalRead += n;
    }
    if (totalRead > cap) {
      return { ok: false, error: sizeExceededError };
    }
    const imageBuf = buf.subarray(0, totalRead);
    return {
      ok: true,
      dataUrl: `data:${mime};base64,${imageBuf.toString('base64')}`,
      width: null,
      height: null,
      origWidth: null,
      origHeight: null,
      size: totalRead,
    };
  } catch (err) {
    if (/CLOUD_PLACEHOLDER/i.test(err?.message || '')) {
      return { ok: false, error: CLOUD_PLACEHOLDER_ERROR };
    }
    return { ok: false, error: `读取图片失败：${err.message}` };
  } finally {
    await closeHandle(handle, timedOutIo);
  }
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
  const knownIsSymlink = hasPrefetchedMeta(prefetchedMeta) && typeof prefetchedMeta.isSymlink === 'boolean'
    ? prefetchedMeta.isSymlink
    : undefined;
  const rp = await resolveRealPathSafe(targetPath, {
    knownDrives,
    isRemote: typeof isRemote === 'boolean' ? isRemote : undefined,
    knownIsSymlink,
    timeoutMs: SYMLINK_TARGET_TIMEOUT_MS,
    remoteTimeoutMs,
  });
  if (rp.timedOut) {
    return { ok: false, error: REMOTE_IMAGE_TIMEOUT_ERROR };
  }
  const effectiveRemote = Boolean(remote || rp.isRemote);
  const ioTarget = rp.isSymlink || rp.isRemote ? (rp.realPath || targetPath) : targetPath;
  const statTarget = rp.isRemote ? ioTarget : targetPath;
  const timeoutMs = effectiveRemote && remoteTimeoutMs > 0 ? remoteTimeoutMs : 0;
  const meta = hasPrefetchedMeta(prefetchedMeta)
    ? prefetchedMeta
    : await inspectFilePathAsync(statTarget, { timeoutMs });
  if (!meta.exists) {
    return { ok: false, error: '图片文件不存在或无法读取' };
  }
  if (meta.isDirectory || meta.isBrokenLink) {
    return { ok: false, error: '目标不是图片文件' };
  }
  const clampedMaxDim = Math.max(48, Math.min(1920, Number.isFinite(maxDim) ? Math.round(maxDim) : 256));
  const isThumbRequest = clampedMaxDim <= 320;
  const isGdiFormat = !NON_GDI_IMAGE_EXTS.has(ext);
  const gdiTriggerLimit = isThumbRequest ? MAX_DIRECT_THUMB_BYTES : MAX_GDI_DIRECT_IMAGE_BYTES;
  const preferResize = isGdiFormat && (ext === '.bmp' || meta.size > gdiTriggerLimit);
  const canUseGdiThumb =
    !effectiveRemote &&
    isGdiFormat &&
    Boolean(shell && typeof shell.makeImageThumb === 'function');

  const tryGdiThumb = async (reportedSize) => {
    try {
      const thumb = await shell.makeImageThumb(ioTarget, { maxDim: clampedMaxDim });
      if (thumb && thumb.dataUrl) {
        return {
          ok: true,
          dataUrl: thumb.dataUrl,
          width: thumb.width || null,
          height: thumb.height || null,
          origWidth: thumb.origWidth || null,
          origHeight: thumb.origHeight || null,
          size: reportedSize,
        };
      }
      return null;
    } catch (err) {
      const errMsg = err?.message || '';
      if (/CLOUD_PLACEHOLDER/i.test(errMsg)) {
        return { ok: false, error: CLOUD_PLACEHOLDER_ERROR };
      }
      if (/dimensions exceed safety limit/i.test(errMsg)) {
        return { ok: false, error: '图片分辨率超过 6400 万像素上限，请使用默认程序查看' };
      }
      // Fall back to bounded direct read if under safety cap.
      return null;
    }
  };

  let gdiAttempted = false;
  if (preferResize && canUseGdiThumb && meta.size <= MAX_GDI_THUMB_BYTES) {
    gdiAttempted = true;
    const gdiRes = await tryGdiThumb(meta.size);
    if (gdiRes) return gdiRes;
  }

  const remoteThumbLimited = effectiveRemote && isThumbRequest;
  const directReadCap = remoteThumbLimited ? MAX_DIRECT_THUMB_BYTES : MAX_NON_GDI_IMAGE_BYTES;
  const sizeExceededError = remoteThumbLimited
    ? '网络路径图片较大，已跳过缩略图生成'
    : IMAGE_TOO_LARGE_ERROR;

  if (meta.size > directReadCap) {
    return { ok: false, error: sizeExceededError };
  }

  const bounded = await readImageFileBounded(ioTarget, mime, {
    timeoutMs,
    cap: directReadCap,
    sizeExceededError,
    gdiRetryMinBytes: !gdiAttempted && canUseGdiThumb ? gdiTriggerLimit : 0,
  });
  if (!bounded.needGdi) {
    return bounded;
  }

  const gdiRes = await tryGdiThumb(bounded.liveSize);
  if (gdiRes) return gdiRes;
  if (bounded.liveSize > directReadCap) {
    return { ok: false, error: sizeExceededError };
  }
  return readImageFileBounded(ioTarget, mime, {
    timeoutMs,
    cap: directReadCap,
    sizeExceededError,
  });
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
    ? /^(\d{1,16}):(utf-8(?:-bom)?|utf-16le|utf-16be|gb18030):([\w-]{43})$/.exec(token)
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
  const meta = hasPrefetchedMeta(prefetchedMeta, { requireExt: true })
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
      isRemote: remote ? true : undefined,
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
    const opened = await openReadHandle(meta.path, timeoutMs);
    if (opened === TIMEOUT_SENTINEL) {
      timedOutIo = true;
      return binaryPreview(meta, REMOTE_READ_TIMEOUT_REASON);
    }
    handle = opened;
    const readLen = Math.min(meta.size - offset, Math.min(MAX_TEXT_PREVIEW_BYTES, maxBytes));
    const buf = Buffer.allocUnsafe(readLen);
    let bytesRead = 0;
    if (readLen > 0) {
      const readRes = await readHandleAt(handle, meta.path, timeoutMs, buf, 0, readLen, offset);
      if (readRes === TIMEOUT_SENTINEL) {
        timedOutIo = true;
        return binaryPreview(meta, REMOTE_READ_TIMEOUT_REASON);
      }
      bytesRead = readRes.bytesRead;
    }
    const slice = buf.subarray(0, bytesRead);
    const encoding = continuation?.encoding ?? detectUtf16Bom(slice);
    const chunk = decodeTextChunk(slice, encoding, offset, offset + bytesRead < meta.size, {
      maxBinaryCheckBytes: slice.length,
    });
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
    await closeHandle(handle, timedOutIo);
  }
}
