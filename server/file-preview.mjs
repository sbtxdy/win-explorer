import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import { win32 as path } from 'node:path';
import {
  REMOTE_ACTION_TIMEOUT_MS,
  getRemoteProbeTimeoutMs,
  isRemoteOrNetworkPath,
} from './fs-browse.mjs';
import {
  SYMLINK_TARGET_TIMEOUT_MS,
  TIMEOUT_SENTINEL,
  inspectFilePathAsync,
  isWslPath,
  mapWithConcurrency,
  normalizePathValue,
  runRemoteIo,
} from './paths.mjs';
import {
  closeHandle,
  decodeTextChunk,
  detectUtf16Bom,
  hasPrefetchedMeta,
  isBinaryExt,
  openReadHandle,
  readHandleAt,
  resolveRealPathSafe,
  trimIncompleteTrailingUtf8,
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
export const SHELL_THUMB_EXTS = new Set([
  '.pdf', '.mp4', '.mkv', '.mov', '.avi', '.wmv', '.webm',
  '.docx', '.xlsx', '.pptx', '.psd', '.heic', '.heif', '.avif', '.ico',
]);
const STRUCTURED_FORMAT_MAP = new Map([
  ['.csv', 'csv'],
  ['.tsv', 'tsv'],
  ['.json', 'json'],
  ['.jsonl', 'jsonl'],
  ['.ndjson', 'jsonl'],
  ['.svg', 'svg'],
]);
const MAX_SVG_RENDER_BYTES = 512 * 1024;
const DIR_SIZE_BUDGET_MS = 600;
const DIR_SIZE_MAX_ENTRIES_PER_SUBDIR = 500;
const DIR_SIZE_MAX_DEPTH = 3;
const DIR_TOP_CHILDREN_LIMIT = 8;
const DIR_CHILD_COLLATOR = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' });
const IMAGE_TOO_LARGE_ERROR = '图片体积过大，请使用侧栏或默认程序查看';
const CLOUD_PLACEHOLDER_ERROR = '该文件为 OneDrive 仅联机占位文件，未下载到本地，请先在资源管理器中下载后再预览';
const REMOTE_IMAGE_TIMEOUT_ERROR = '读取网络图片超时，请稍后重试或用默认程序查看';
const REMOTE_HTML_TIMEOUT_ERROR = '读取网络 HTML 文件超时，请稍后重试或用默认程序打开';
const HTML_TOO_LARGE_ERROR = 'HTML 文件超过 512 KiB 内嵌渲染预览上限，请切换源码视图或使用默认程序打开';
const HTML_EXTS = new Set(['.html', '.htm']);
const GSTATIC_TAILWIND_SRC = 'https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js';

export const MAX_HTML_PREVIEW_BYTES = 512 * 1024;
export const MAX_HTML_SRCDOC_JSON_BYTES = 768 * 1024;

async function checkCloudPlaceholder(ioTarget, { shell = null, effectiveRemote = false } = {}) {
  if (effectiveRemote || !shell || typeof shell.isCloudPlaceholder !== 'function') {
    return false;
  }
  try {
    return Boolean(await shell.isCloudPlaceholder(ioTarget));
  } catch {
    return false;
  }
}

export function isImageExt(ext) {
  return IMAGE_MIME_MAP.has(String(ext || '').toLowerCase());
}

export function isShellThumbExt(ext) {
  return SHELL_THUMB_EXTS.has(String(ext || '').toLowerCase());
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
  if (name.length > 255) {
    return { ok: false, error: '名称过长（最多 255 个字符）' };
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
    // OneDrive cloud placeholder check runs before direct read (or inside makeImageThumb).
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
  const isShellThumb = SHELL_THUMB_EXTS.has(ext);
  if (!mime && !isShellThumb) {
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

  if (isShellThumb && typeof shell?.makeShellThumb === 'function') {
    if (effectiveRemote) {
      if (!mime) {
        return { ok: false, error: '网络路径暂不支持系统缩略图生成' };
      }
    } else {
      if (await checkCloudPlaceholder(ioTarget, { shell, effectiveRemote })) {
        return { ok: false, error: CLOUD_PLACEHOLDER_ERROR };
      }
      try {
        const thumb = await shell.makeShellThumb(ioTarget, { maxEdge: clampedMaxDim });
        if (thumb && thumb.dataUrl) {
          return {
            ok: true,
            dataUrl: thumb.dataUrl,
            width: thumb.width || null,
            height: thumb.height || null,
            ext,
            mimeType: thumb.mimeType || 'image/png',
            size: meta.size,
            mtimeMs: Number.isFinite(meta.mtimeMs) ? meta.mtimeMs : null,
            thumbSource: 'shell',
          };
        }
        if (!mime) {
          return { ok: false, error: '无法生成系统缩略图' };
        }
      } catch (err) {
        const errMsg = err?.message || '';
        if (/CLOUD_PLACEHOLDER/i.test(errMsg)) {
          return { ok: false, error: CLOUD_PLACEHOLDER_ERROR };
        }
        if (!mime) {
          return { ok: false, error: errMsg || '无法生成系统缩略图' };
        }
      }
    }
  } else if (!mime) {
    return { ok: false, error: '不支持的图片格式' };
  }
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

  if (await checkCloudPlaceholder(ioTarget, { shell, effectiveRemote })) {
    return { ok: false, error: CLOUD_PLACEHOLDER_ERROR };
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

function makeTextCursor(meta, offset, encoding, forced = false) {
  const payload = forced ? `${offset}:${encoding}:f` : `${offset}:${encoding}`;
  return `${payload}:${textCursorTag(meta, payload).toString('base64url')}`;
}

function parseTextCursor(meta, token) {
  const match = typeof token === 'string' && token.length <= 96
    ? /^(\d{1,16}):(utf-8(?:-bom|-strict)?|utf-16le|utf-16be|gb18030)(:f)?:([\w-]{43})$/.exec(token)
    : null;
  if (!match) return null;
  const [, position, encoding, forcedFlag, tag] = match;
  const offset = Number(position);
  if (!Number.isSafeInteger(offset) || offset <= 0 || offset >= meta.size) return null;
  const payload = forcedFlag ? `${position}:${encoding}:f` : `${position}:${encoding}`;
  if (!timingSafeEqual(textCursorTag(meta, payload), Buffer.from(tag, 'base64url'))) return null;
  return { offset, encoding, forced: Boolean(forcedFlag) };
}

const BINARY_FILE_REASON = '二进制文件，请用系统默认程序打开';
const REMOTE_READ_TIMEOUT_REASON = '读取网络文件内容超时，请稍后重试或用系统默认程序打开';
const VALID_PREVIEW_MODES = new Set(['head', 'tail']);
const VALID_PREVIEW_ENCODINGS = new Set(['auto', 'utf-8', 'gb18030', 'utf-16le', 'utf-16be']);

const TAIL_UTF8_PROBE_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function isValidUtf8Prefix(slice) {
  const sample = slice.subarray(0, Math.min(slice.length, 256));
  const trimmed = trimIncompleteTrailingUtf8(sample);
  if (trimmed.length === 0) return false;
  try {
    TAIL_UTF8_PROBE_DECODER.decode(trimmed);
    return true;
  } catch {
    return false;
  }
}

function alignTailSlice(slice, startOffset, encoding) {
  if (startOffset <= 0 || slice.length === 0) {
    return { slice, startOffset };
  }
  if (encoding === 'utf-16le' || encoding === 'utf-16be') {
    let skip = startOffset % 2 === 1 ? 1 : 0;
    if (slice.length - skip >= 2) {
      const firstUnit = encoding === 'utf-16le' ? slice.readUInt16LE(skip) : slice.readUInt16BE(skip);
      if (firstUnit >= 0xdc00 && firstUnit <= 0xdfff) {
        skip += 2;
      }
    }
    return {
      slice: slice.subarray(Math.min(skip, slice.length)),
      startOffset: startOffset + Math.min(skip, slice.length),
    };
  }
  // Prefer aligning to the next newline within the first 4 KiB so tail logs start cleanly on a full line.
  const scanLimit = Math.min(slice.length, 4096);
  const nlIdx = slice.subarray(0, scanLimit).indexOf(0x0a);
  if (nlIdx >= 0 && nlIdx + 1 < slice.length) {
    return {
      slice: slice.subarray(nlIdx + 1),
      startOffset: startOffset + nlIdx + 1,
    };
  }
  // Never strip leading bytes for explicit GB18030 without newline (0x81..0xBF are valid GBK lead bytes).
  if (encoding === 'gb18030') {
    return { slice, startOffset };
  }
  // For single-line UTF-8 logs, skip 1..3 leading continuation bytes only if doing so yields valid UTF-8.
  let skip = 0;
  while (skip < 3 && skip < slice.length && (slice[skip] & 0xc0) === 0x80) {
    skip += 1;
  }
  if (skip > 0 && (encoding === 'utf-8' || (!isValidUtf8Prefix(slice) && isValidUtf8Prefix(slice.subarray(skip))))) {
    return {
      slice: slice.subarray(skip),
      startOffset: startOffset + skip,
    };
  }
  return { slice, startOffset };
}

function binaryPreview(meta, reason, { canForceEncoding = false } = {}) {
  return {
    ok: true,
    preview: {
      kind: 'binary',
      meta,
      reason,
      ...(canForceEncoding ? { canForceEncoding: true } : {}),
    },
  };
}

async function computeBoundedSubtreeSize(
  rootSubdir,
  { deadline, maxEntries = DIR_SIZE_MAX_ENTRIES_PER_SUBDIR, maxDepth = DIR_SIZE_MAX_DEPTH }
) {
  let totalBytes = 0;
  let visited = 0;
  let partial = false;
  const stack = [{ dir: rootSubdir, depth: 1 }];

  while (stack.length > 0) {
    if (Date.now() >= deadline) {
      partial = true;
      break;
    }
    const { dir, depth } = stack.pop();
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      partial = true;
      continue;
    }
    for (const entry of entries) {
      if (Date.now() >= deadline || visited >= maxEntries) {
        partial = true;
        break;
      }
      visited += 1;
      if (entry.isSymbolicLink?.()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory?.()) {
        if (depth < maxDepth) {
          stack.push({ dir: fullPath, depth: depth + 1 });
        } else {
          partial = true;
        }
      } else if (entry.isFile?.()) {
        try {
          const st = await fs.promises.lstat(fullPath);
          if (Number.isFinite(st?.size)) totalBytes += st.size;
        } catch {
          partial = true;
        }
      }
    }
    if (visited >= maxEntries || Date.now() >= deadline) {
      partial = true;
      break;
    }
  }
  return { size: totalBytes, partial };
}

async function inspectDirectoryQuickLook(
  dirPath,
  {
    timeoutMs = 0,
    isRemote = false,
    budgetMs = DIR_SIZE_BUDGET_MS,
    maxEntriesPerSubdir = DIR_SIZE_MAX_ENTRIES_PER_SUBDIR,
    maxDepth = DIR_SIZE_MAX_DEPTH,
  } = {}
) {
  let dirEntries;
  try {
    dirEntries = await runRemoteIo(dirPath, timeoutMs, () => fs.promises.readdir(dirPath, { withFileTypes: true }));
    if (dirEntries === TIMEOUT_SENTINEL || !Array.isArray(dirEntries)) {
      return { childCount: null, dirCount: 0, fileCount: 0, topChildren: [] };
    }
  } catch {
    return { childCount: null, dirCount: 0, fileCount: 0, topChildren: [] };
  }

  const childCount = dirEntries.length;
  let dirCount = 0;
  let fileCount = 0;
  const effectiveRemote = Boolean(isRemote || timeoutMs > 0);
  const deadline = Date.now() + Math.max(50, budgetMs);

  const fileItems = [];
  const dirItems = [];
  for (const dirent of dirEntries) {
    const name = dirent.name;
    const fullPath = normalizePathValue(path.join(dirPath, name));
    const isSymlink = Boolean(dirent.isSymbolicLink?.());
    const isDirectory = !isSymlink && Boolean(dirent.isDirectory?.());
    if (isDirectory) {
      dirCount += 1;
      dirItems.push({ name, path: fullPath, isDirectory: true, ext: '' });
    } else {
      fileCount += 1;
      fileItems.push({
        name,
        path: fullPath,
        isDirectory: false,
        isSymlink,
        ext: path.extname(name).toLowerCase(),
      });
    }
  }

  const measuredFiles = await mapWithConcurrency(fileItems, 16, async (item) => {
    if (effectiveRemote || Date.now() >= deadline) {
      return {
        name: item.name,
        path: item.path,
        isDirectory: false,
        size: 0,
        ext: item.ext,
        partial: true,
      };
    }
    try {
      const st = await fs.promises.lstat(item.path);
      return {
        name: item.name,
        path: item.path,
        isDirectory: false,
        size: Number.isFinite(st?.size) ? st.size : 0,
        ext: item.ext,
        partial: false,
      };
    } catch {
      return {
        name: item.name,
        path: item.path,
        isDirectory: false,
        size: 0,
        ext: item.ext,
        partial: true,
      };
    }
  });

  const measuredDirs = [];
  for (const item of dirItems) {
    if (effectiveRemote || Date.now() >= deadline) {
      measuredDirs.push({
        name: item.name,
        path: item.path,
        isDirectory: true,
        size: 0,
        ext: '',
        partial: true,
      });
      continue;
    }
    const { size, partial } = await computeBoundedSubtreeSize(item.path, {
      deadline,
      maxEntries: maxEntriesPerSubdir,
      maxDepth,
    });
    measuredDirs.push({
      name: item.name,
      path: item.path,
      isDirectory: true,
      size,
      ext: '',
      partial,
    });
  }

  const allMeasured = [...measuredFiles, ...measuredDirs];
  allMeasured.sort((a, b) => {
    if (b.size !== a.size) return b.size - a.size;
    return DIR_CHILD_COLLATOR.compare(a.name, b.name);
  });

  return {
    childCount,
    dirCount,
    fileCount,
    topChildren: allMeasured.slice(0, DIR_TOP_CHILDREN_LIMIT),
  };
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
    mode = 'head',
    encoding: requestedEncodingRaw = 'auto',
    dirSizeBudgetMs = DIR_SIZE_BUDGET_MS,
    dirSizeMaxEntries = DIR_SIZE_MAX_ENTRIES_PER_SUBDIR,
    dirSizeMaxDepth = DIR_SIZE_MAX_DEPTH,
  } = {}
) {
  const requestedMode = VALID_PREVIEW_MODES.has(mode) ? mode : 'head';
  const requestedEncoding = VALID_PREVIEW_ENCODINGS.has(requestedEncodingRaw) ? requestedEncodingRaw : 'auto';
  const timeoutMs = getRemoteProbeTimeoutMs(targetPath, knownDrives, remoteTimeoutMs);
  const remote = isRemoteOrNetworkPath(targetPath, knownDrives);
  const meta = hasPrefetchedMeta(prefetchedMeta, { requireExt: true })
    ? prefetchedMeta
    : await inspectFilePathAsync(targetPath, { timeoutMs });
  if (!meta.exists) {
    return { ok: false, error: `文件或目录不存在：${targetPath}` };
  }
  const metaExtLower = String(meta.ext || '').toLowerCase();
  const isImageQuickLook = isImageExt(metaExtLower) && metaExtLower !== '.svg';
  const continuation = cursor === undefined ? null : parseTextCursor(meta, cursor);
  if (
    cursor !== undefined &&
    (!continuation || meta.isDirectory || meta.isBrokenLink || isImageQuickLook)
  ) {
    return { ok: false, error: INVALID_CURSOR_REASON };
  }
  const offset = continuation?.offset ?? 0;
  if (meta.isDirectory) {
    const dirInfo = await inspectDirectoryQuickLook(meta.path, {
      timeoutMs,
      isRemote: remote,
      budgetMs: dirSizeBudgetMs,
      maxEntriesPerSubdir: dirSizeMaxEntries,
      maxDepth: dirSizeMaxDepth,
    });
    return {
      ok: true,
      preview: {
        kind: 'directory',
        meta,
        childCount: dirInfo.childCount,
        dirCount: dirInfo.dirCount,
        fileCount: dirInfo.fileCount,
        topChildren: dirInfo.topChildren,
      },
    };
  }
  if (meta.isBrokenLink) {
    return binaryPreview(meta, '符号链接目标已失效');
  }

  if (isImageQuickLook) {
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

  const explicitEncoding = !continuation && requestedEncoding !== 'auto' ? requestedEncoding : null;
  const forcedDecode = Boolean(explicitEncoding || continuation?.forced);

  if (!forcedDecode && metaExtLower === '.lnk' && typeof shell?.resolveLnkTarget === 'function') {
    if (!remote && (await checkCloudPlaceholder(meta.path, { shell, effectiveRemote: false }))) {
      return binaryPreview(meta, CLOUD_PLACEHOLDER_ERROR);
    }
    try {
      const info = await shell.resolveLnkTarget(meta.path);
      if (info && typeof info === 'object' && info.ok !== false) {
        const resolvedTarget = typeof info.targetPath === 'string' ? info.targetPath.trim() : '';
        let targetExists = false;
        let targetIsDirectory = false;
        let targetProbeSkipped = false;
        if (resolvedTarget) {
          // Skip auto-probing non-WSL UNC / mapped network targets to prevent silent SMB/NTLMv2 leaks.
          if (isRemoteOrNetworkPath(resolvedTarget, knownDrives, { allowWsl: true })) {
            targetProbeSkipped = true;
          } else {
            const targetIsWsl = isWslPath(resolvedTarget);
            const targetTimeoutMs = targetIsWsl
              ? Math.min(remoteTimeoutMs || REMOTE_ACTION_TIMEOUT_MS, 1000)
              : SYMLINK_TARGET_TIMEOUT_MS;
            const targetMeta = await inspectFilePathAsync(resolvedTarget, {
              timeoutMs: targetTimeoutMs,
              isRemote: targetIsWsl,
            });
            targetExists = Boolean(targetMeta?.exists && !targetMeta?.isBrokenLink);
            targetIsDirectory = Boolean(targetExists && targetMeta?.isDirectory);
          }
        }
        return {
          ok: true,
          preview: {
            kind: 'shortcut',
            meta,
            path: meta.path,
            name: meta.name,
            size: meta.size,
            mtimeMs: meta.mtimeMs,
            ext: '.lnk',
            targetPath: resolvedTarget,
            targetExists,
            targetIsDirectory,
            ...(targetProbeSkipped ? { targetProbeSkipped: true } : {}),
            arguments: typeof info.arguments === 'string' ? info.arguments : '',
            workingDirectory: typeof info.workingDirectory === 'string' ? info.workingDirectory : '',
            description: typeof info.description === 'string' ? info.description : '',
          },
        };
      }
    } catch {
      // Non-fatal shortcut resolution error: fall back to standard binary preview.
    }
  }

  if (isBinaryExt(meta.ext) && !forcedDecode) {
    return binaryPreview(meta, BINARY_FILE_REASON, { canForceEncoding: true });
  }

  let effectiveRemote = Boolean(remote);
  let ioTarget = meta.path;
  if (!effectiveRemote) {
    const rp = await resolveRealPathSafe(meta.path, {
      knownDrives,
      knownIsSymlink: typeof meta.isSymlink === 'boolean' ? meta.isSymlink : undefined,
      timeoutMs: SYMLINK_TARGET_TIMEOUT_MS,
      remoteTimeoutMs,
    });
    if (rp.timedOut) {
      return binaryPreview(meta, REMOTE_READ_TIMEOUT_REASON);
    }
    effectiveRemote = Boolean(rp.isRemote);
    ioTarget = rp.isSymlink || rp.isRemote ? (rp.realPath || meta.path) : meta.path;
  }
  const ioTimeoutMs = effectiveRemote && remoteTimeoutMs > 0 ? remoteTimeoutMs : 0;
  if (await checkCloudPlaceholder(ioTarget, { shell, effectiveRemote })) {
    return binaryPreview(meta, CLOUD_PLACEHOLDER_ERROR);
  }

  let handle;
  let timedOutIo = false;
  try {
    const opened = await openReadHandle(ioTarget, ioTimeoutMs);
    if (opened === TIMEOUT_SENTINEL) {
      timedOutIo = true;
      return binaryPreview(meta, REMOTE_READ_TIMEOUT_REASON);
    }
    handle = opened;
    const windowCap = Math.min(MAX_TEXT_PREVIEW_BYTES, maxBytes);
    const isTail = !continuation && requestedMode === 'tail';
    const rawOffset = isTail ? Math.max(0, meta.size - windowCap) : offset;
    const readLen = Math.min(Math.max(0, meta.size - rawOffset), windowCap);
    const buf = Buffer.allocUnsafe(readLen);
    let bytesRead = 0;
    if (readLen > 0) {
      const readRes = await readHandleAt(handle, ioTarget, ioTimeoutMs, buf, 0, readLen, rawOffset);
      if (readRes === TIMEOUT_SENTINEL) {
        timedOutIo = true;
        return binaryPreview(meta, REMOTE_READ_TIMEOUT_REASON);
      }
      bytesRead = readRes.bytesRead;
    }
    const rawSlice = buf.subarray(0, bytesRead);
    let detectedEncoding = continuation?.encoding ?? explicitEncoding ?? null;
    if (!detectedEncoding) {
      if (rawOffset === 0) {
        detectedEncoding = detectUtf16Bom(rawSlice);
      } else if (isTail && meta.size >= 4) {
        const bomBuf = Buffer.allocUnsafe(4);
        const bomRes = await readHandleAt(handle, ioTarget, ioTimeoutMs, bomBuf, 0, 4, 0);
        if (bomRes === TIMEOUT_SENTINEL) {
          timedOutIo = true;
          return binaryPreview(meta, REMOTE_READ_TIMEOUT_REASON);
        }
        if (bomRes.bytesRead >= 2) {
          detectedEncoding = detectUtf16Bom(bomBuf.subarray(0, bomRes.bytesRead));
        }
      }
    }
    const aligned = isTail
      ? alignTailSlice(rawSlice, rawOffset, detectedEncoding)
      : { slice: rawSlice, startOffset: rawOffset };
    const effectiveOffset = aligned.startOffset;
    const slice = aligned.slice;
    const moreAfterChunk = !isTail && effectiveOffset + bytesRead < meta.size;
    const chunk = decodeTextChunk(slice, detectedEncoding, effectiveOffset, moreAfterChunk, {
      maxBinaryCheckBytes: forcedDecode ? 0 : slice.length,
      strictEncoding: forcedDecode,
    });
    if (!chunk) {
      return binaryPreview(meta, BINARY_FILE_REASON, { canForceEncoding: true });
    }
    const end = effectiveOffset + chunk.consumed;
    const truncated = !isTail && end < meta.size;
    if (truncated && end === effectiveOffset) return { ok: false, error: INVALID_CURSOR_REASON };
    const { text } = chunk;
    const lineCount = text ? text.split(/\r?\n/).length : 0;
    const cursorEncoding =
      (explicitEncoding === 'utf-8' || continuation?.encoding === 'utf-8-strict') && chunk.encoding === 'utf-8'
        ? 'utf-8-strict'
        : chunk.encoding;
    const structuredFormat = STRUCTURED_FORMAT_MAP.get(metaExtLower) || null;
    let svgDataUrl = null;
    if (structuredFormat === 'svg' && !continuation && !isTail && meta.size > 0 && meta.size <= MAX_SVG_RENDER_BYTES) {
      if (!truncated && effectiveOffset === 0 && bytesRead === meta.size) {
        svgDataUrl = `data:image/svg+xml;base64,${rawSlice.toString('base64')}`;
      } else {
        try {
          const liveStat = ioTimeoutMs > 0
            ? await runRemoteIo(ioTarget, ioTimeoutMs, () => handle.stat())
            : await handle.stat();
          const liveSize = liveStat !== TIMEOUT_SENTINEL && Number.isFinite(liveStat?.size) ? liveStat.size : 0;
          if (liveSize > 0 && liveSize <= MAX_SVG_RENDER_BYTES) {
            const fullBuf = Buffer.allocUnsafe(MAX_SVG_RENDER_BYTES + 1);
            rawSlice.copy(fullBuf, 0, 0, bytesRead);
            let totalRead = bytesRead;
            let svgTimedOut = false;
            while (totalRead <= MAX_SVG_RENDER_BYTES) {
              const moreRes = await readHandleAt(
                handle,
                ioTarget,
                ioTimeoutMs,
                fullBuf,
                totalRead,
                MAX_SVG_RENDER_BYTES + 1 - totalRead,
                totalRead
              );
              if (moreRes === TIMEOUT_SENTINEL) {
                timedOutIo = true;
                svgTimedOut = true;
                break;
              }
              const n = moreRes?.bytesRead || 0;
              if (n <= 0) break;
              totalRead += n;
            }
            if (!svgTimedOut && totalRead > 0 && totalRead <= MAX_SVG_RENDER_BYTES) {
              svgDataUrl = `data:image/svg+xml;base64,${fullBuf.subarray(0, totalRead).toString('base64')}`;
            }
          }
        } catch {
          // Non-fatal: still return SVG source preview.
        }
      }
    }
    return {
      ok: true,
      preview: {
        kind: 'text',
        meta,
        text,
        mode: isTail ? 'tail' : 'head',
        encoding: chunk.encoding,
        truncated,
        truncatedStart: isTail && effectiveOffset > 0,
        startByte: effectiveOffset,
        lineCount,
        bytesRead: isTail ? chunk.consumed : end,
        nextCursor: truncated ? makeTextCursor(meta, end, cursorEncoding, forcedDecode) : null,
        ...(structuredFormat ? { structuredFormat } : {}),
        ...(svgDataUrl ? { svgDataUrl } : {}),
      },
    };
  } catch (err) {
    return binaryPreview(meta, `无法读取内容：${err.code || err.message}`);
  } finally {
    await closeHandle(handle, timedOutIo);
  }
}

export function isHtmlExt(ext) {
  if (typeof ext !== 'string' || !ext) return false;
  const trimmed = ext.trim().toLowerCase();
  if (!trimmed) return false;
  const key = trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
  return HTML_EXTS.has(key);
}

export function buildHtmlPreviewCsp({ allowScripts = false } = {}) {
  if (allowScripts) {
    return [
      "default-src 'none'",
      `script-src 'unsafe-inline' ${GSTATIC_TAILWIND_SRC}`,
      "style-src 'unsafe-inline'",
      'img-src data: blob:',
      'font-src data:',
      'media-src data: blob:',
      "connect-src 'none'",
      "frame-src 'none'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
    ].join('; ');
  }
  return [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    'img-src data: blob:',
    'font-src data:',
    'media-src data: blob:',
    "connect-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}

function buildHtmlThemeStyle(theme) {
  const isDark = theme === 'dark';
  const vars = isDark
    ? [
        'color-scheme: dark',
        '--background: #141416',
        '--content: #141416',
        '--card: #1c1c1e',
        '--sidebar: #1c1c1e',
        '--card-border: rgba(255, 255, 255, 0.12)',
        '--border: rgba(255, 255, 255, 0.14)',
        '--foreground: #f5f5f7',
        '--muted-foreground: #a1a1a6',
        '--placeholder: #7c7c82',
        '--code-foreground: #f5f5f7',
        '--primary: #4da3ff',
        '--primary-foreground: #0b1220',
        '--secondary: #2c2c2e',
        '--secondary-foreground: #f5f5f7',
        '--accent: #14263d',
        '--link: #58a6ff',
        '--success: #4ade80',
        '--warning: #fbbf24',
        '--error: #f87171',
        '--chart-1: #60a5fa',
        '--chart-2: #4ade80',
        '--chart-3: #fbbf24',
        '--chart-4: #c084fc',
        '--chart-5: #fb7185',
        '--chart-6: #22d3ee',
      ]
    : [
        'color-scheme: light',
        '--background: #ffffff',
        '--content: #ffffff',
        '--card: #f5f5f7',
        '--sidebar: #f5f5f7',
        '--card-border: rgba(0, 0, 0, 0.1)',
        '--border: rgba(0, 0, 0, 0.12)',
        '--foreground: #1d1d1f',
        '--muted-foreground: #6e6e73',
        '--placeholder: #8e8e93',
        '--code-foreground: #1d1d1f',
        '--primary: #0a66ff',
        '--primary-foreground: #ffffff',
        '--secondary: #e8e8ed',
        '--secondary-foreground: #1d1d1f',
        '--accent: #ebf3fe',
        '--link: #0a66ff',
        '--success: #16a34a',
        '--warning: #d97706',
        '--error: #dc2626',
        '--chart-1: #2563eb',
        '--chart-2: #16a34a',
        '--chart-3: #d97706',
        '--chart-4: #9333ea',
        '--chart-5: #e11d48',
        '--chart-6: #0891b2',
      ];
  return (
    `<style data-win-explorer-theme-shim="1">` +
    `:root{${vars.join(';')};}` +
    `:where(html){background:var(--background);color:var(--foreground);}` +
    `:where(body){margin:0;padding:12px 16px;color:var(--foreground);background:var(--background);font-family:system-ui,-apple-system,"Segoe UI",sans-serif;font-size:14px;line-height:1.5;}` +
    `</style>`
  );
}

function findHtmlCommentEnd(html, lt) {
  // HTML5 abrupt closing of empty comments: <!--> and <!--->
  if (html.startsWith('<!-->', lt)) return lt + 5;
  if (html.startsWith('<!--->', lt)) return lt + 6;
  const bodyStart = lt + 4;
  const normalEnd = html.indexOf('-->', bodyStart);
  const bangEnd = html.indexOf('--!>', bodyStart);
  if (normalEnd >= 0 && (bangEnd < 0 || normalEnd < bangEnd)) return normalEnd + 3;
  if (bangEnd >= 0) return bangEnd + 4;
  return -1;
}

// HTML5 defines ASCII whitespace strictly as TAB, LF, FF, CR, SPACE (never \u000B, \u00A0, \u3000, \uFEFF).
const HTML_ASCII_WS_RE = /[\t\n\f\r ]/;
const HTML_NON_ASCII_WS_RE = /[^\t\n\f\r ]/;

function findStartTagClose(html, start) {
  const len = html.length;
  let i = start;
  while (i < len) {
    while (i < len && (HTML_ASCII_WS_RE.test(html[i]) || html[i] === '/')) i += 1;
    if (i >= len) return -1;
    if (html[i] === '>') return i;
    // HTML5 §13.2.5.32-33: the first char of an attribute name (even '=') always starts the
    // name rather than a value; quotes only delimit values after '=' following a non-empty name.
    i += 1;
    while (i < len && !/[\t\n\f\r /=>]/.test(html[i])) i += 1;
    while (i < len && HTML_ASCII_WS_RE.test(html[i])) i += 1;
    if (i < len && html[i] === '=') {
      i += 1;
      while (i < len && HTML_ASCII_WS_RE.test(html[i])) i += 1;
      if (i >= len) return -1;
      const ch = html[i];
      if (ch === '"' || ch === "'") {
        const closeQuote = html.indexOf(ch, i + 1);
        if (closeQuote < 0) return -1;
        i = closeQuote + 1;
      } else if (ch !== '>') {
        while (i < len && !/[\t\n\f\r >]/.test(html[i])) i += 1;
      }
    }
  }
  return -1;
}

function findHtmlClassAttr(tagRaw) {
  const len = tagRaw.length;
  let i = 5; // skip '<html'
  while (i < len - 1) {
    while (i < len - 1 && (HTML_ASCII_WS_RE.test(tagRaw[i]) || tagRaw[i] === '/')) i += 1;
    if (i >= len - 1 || tagRaw[i] === '>') break;
    const attrStart = i;
    i += 1;
    while (i < len - 1 && !/[\t\n\f\r /=>]/.test(tagRaw[i])) i += 1;
    const name = tagRaw.slice(attrStart, i).toLowerCase();
    while (i < len - 1 && HTML_ASCII_WS_RE.test(tagRaw[i])) i += 1;
    let value = '';
    let quote = '"';
    if (i < len - 1 && tagRaw[i] === '=') {
      i += 1;
      while (i < len - 1 && HTML_ASCII_WS_RE.test(tagRaw[i])) i += 1;
      if (i < len - 1 && (tagRaw[i] === '"' || tagRaw[i] === "'")) {
        quote = tagRaw[i];
        const valStart = i + 1;
        const closeQuote = tagRaw.indexOf(quote, valStart);
        if (closeQuote < 0 || closeQuote >= len - 1) break;
        value = tagRaw.slice(valStart, closeQuote);
        i = closeQuote + 1;
      } else if (i < len - 1 && tagRaw[i] !== '>') {
        const valStart = i;
        while (i < len - 1 && !/[\t\n\f\r >]/.test(tagRaw[i])) i += 1;
        value = tagRaw.slice(valStart, i);
      }
    }
    if (name === 'class') {
      return { start: attrStart, end: i, quote, value };
    }
  }
  return null;
}

function scanHtmlInsertionPoints(html) {
  const len = html.length;
  let doctype = null;
  let htmlTag = null;
  let headTag = null;
  let i = 0;

  while (i < len) {
    const lt = html.indexOf('<', i);
    // Any non-ASCII-whitespace char implicitly closes <head> and opens <body> in HTML5, so stop before it.
    if (lt < 0 || HTML_NON_ASCII_WS_RE.test(html.slice(i, lt))) break;

    if (html.startsWith('<!--', lt)) {
      const end = findHtmlCommentEnd(html, lt);
      if (end < 0) break;
      i = end;
      continue;
    }

    const next = html[lt + 1] || '';
    if (next === '!') {
      // HTML5 DOCTYPE and bogus comments always close at the first raw '>'.
      const close = html.indexOf('>', lt + 2);
      if (close < 0) break;
      const raw = html.slice(lt, close + 1);
      if (!doctype && !htmlTag && /^<!doctype(?:[\t\n\f\r ]|>)/i.test(raw)) {
        doctype = { start: lt, end: close + 1, raw };
      }
      i = close + 1;
      continue;
    }

    if (next === '?') {
      // Processing instructions are bogus comments in HTML5 and close at the first raw '>'.
      const close = html.indexOf('>', lt + 2);
      if (close < 0) break;
      i = close + 1;
      continue;
    }

    if (next === '/' || !/[a-zA-Z]/.test(next)) {
      // Unexpected closing tag or literal '<' (text) before <head>: stop so <meta CSP> precedes it.
      break;
    }

    let nameEnd = lt + 1;
    while (nameEnd < len && /[a-zA-Z0-9:-]/.test(html[nameEnd])) {
      nameEnd += 1;
    }
    const afterName = html[nameEnd] || '';
    if (afterName && !/[\t\n\f\r />]/.test(afterName)) break;
    const tagName = html.slice(lt + 1, nameEnd).toLowerCase();
    const close = findStartTagClose(html, nameEnd);
    if (close < 0) break;
    const raw = html.slice(lt, close + 1);
    const selfClosing = raw.endsWith('/>');

    if (tagName === 'html' && !htmlTag && !selfClosing) {
      htmlTag = { start: lt, end: close + 1, raw };
    } else if (tagName === 'head' && !headTag && !selfClosing) {
      headTag = { start: lt, end: close + 1, raw };
      break;
    } else {
      // Stop before any other element (<script>, <link>, <style>, <body>, etc.) so <meta CSP> always precedes it.
      break;
    }

    i = close + 1;
  }

  return { doctype, htmlTag, headTag };
}

export function injectHtmlPreviewHead(rawHtml, { allowScripts = false, theme = 'light' } = {}) {
  const html = typeof rawHtml === 'string' ? rawHtml : '';
  const themeClass = theme === 'dark' ? 'dark' : 'light';
  const csp = buildHtmlPreviewCsp({ allowScripts: Boolean(allowScripts) });
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${csp}">`;
  const styleTag = buildHtmlThemeStyle(themeClass);
  const injectedHead = `${cspMeta}\n${styleTag}`;
  let out = html;

  let { doctype, htmlTag, headTag } = scanHtmlInsertionPoints(out);
  if (htmlTag) {
    let nextTag = htmlTag.raw;
    const classAttr = findHtmlClassAttr(nextTag);
    if (classAttr) {
      const tokens = classAttr.value.split(/[\t\n\f\r ]+/).filter(Boolean);
      if (!tokens.includes('light') && !tokens.includes('dark')) {
        const updated = `class=${classAttr.quote}${[...tokens, themeClass].join(' ')}${classAttr.quote}`;
        nextTag = nextTag.slice(0, classAttr.start) + updated + nextTag.slice(classAttr.end);
      }
    } else {
      nextTag = `${nextTag.slice(0, -1)} class="${themeClass}">`;
    }
    const delta = nextTag.length - htmlTag.raw.length;
    out = out.slice(0, htmlTag.start) + nextTag + out.slice(htmlTag.end);
    htmlTag = { start: htmlTag.start, end: htmlTag.end + delta, raw: nextTag };
    if (headTag && headTag.start >= htmlTag.start) {
      headTag = { start: headTag.start + delta, end: headTag.end + delta, raw: headTag.raw };
    }
  }

  if (headTag) {
    return `${out.slice(0, headTag.end)}\n${injectedHead}\n${out.slice(headTag.end)}`;
  }
  if (htmlTag) {
    return `${out.slice(0, htmlTag.end)}\n${injectedHead}\n${out.slice(htmlTag.end)}`;
  }
  if (doctype) {
    return `${out.slice(0, doctype.end)}\n${injectedHead}\n${out.slice(doctype.end)}`;
  }
  return `${injectedHead}\n${out}`;
}

export async function readHtmlPreview(
  targetPath,
  {
    allowScripts = false,
    theme = 'light',
    shell = null,
    knownDrives = [],
    remoteTimeoutMs = REMOTE_ACTION_TIMEOUT_MS,
    prefetchedMeta = null,
  } = {}
) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    return { ok: false, error: 'HTML 文件路径无效' };
  }
  const probeTimeoutMs = getRemoteProbeTimeoutMs(targetPath, knownDrives, remoteTimeoutMs);
  const remote = isRemoteOrNetworkPath(targetPath, knownDrives);
  const meta = hasPrefetchedMeta(prefetchedMeta, { requireExt: true })
    ? prefetchedMeta
    : await inspectFilePathAsync(targetPath, { timeoutMs: probeTimeoutMs });
  if (!meta.exists) {
    return { ok: false, error: `HTML 文件不存在：${targetPath}` };
  }
  if (meta.isDirectory || meta.isBrokenLink) {
    return { ok: false, error: '目标不是有效的 HTML 文件' };
  }
  const ext = meta.ext || path.extname(meta.path || targetPath).toLowerCase();
  if (!isHtmlExt(ext)) {
    return { ok: false, error: `不支持的 HTML 预览格式：${ext || '未知扩展名'}` };
  }
  if (meta.size > MAX_HTML_PREVIEW_BYTES) {
    return { ok: false, error: HTML_TOO_LARGE_ERROR };
  }

  const fileTarget = meta.path || targetPath;
  const rp = await resolveRealPathSafe(fileTarget, {
    knownDrives,
    isRemote: remote ? true : undefined,
    knownIsSymlink: typeof meta.isSymlink === 'boolean' ? meta.isSymlink : undefined,
    timeoutMs: SYMLINK_TARGET_TIMEOUT_MS,
    remoteTimeoutMs,
  });
  if (rp.timedOut) {
    return { ok: false, error: REMOTE_HTML_TIMEOUT_ERROR };
  }
  const effectiveRemote = Boolean(remote || rp.isRemote);
  const resolvedPath = rp.realPath || fileTarget;
  const ioTarget = rp.isSymlink || rp.isRemote ? resolvedPath : fileTarget;
  if (!isHtmlExt(path.extname(resolvedPath)) || !isHtmlExt(path.extname(ioTarget))) {
    const badTarget = !isHtmlExt(path.extname(resolvedPath)) ? resolvedPath : ioTarget;
    return {
      ok: false,
      error: `符号链接指向不支持的 HTML 预览格式：${path.extname(String(badTarget || '')) || badTarget}`,
    };
  }

  const ioTimeoutMs = effectiveRemote && remoteTimeoutMs > 0 ? remoteTimeoutMs : 0;
  if (await checkCloudPlaceholder(ioTarget, { shell, effectiveRemote })) {
    return { ok: false, error: CLOUD_PLACEHOLDER_ERROR };
  }

  let handle = null;
  let timedOutIo = false;
  let rawBuf;
  try {
    const opened = await openReadHandle(ioTarget, ioTimeoutMs);
    if (opened === TIMEOUT_SENTINEL) {
      timedOutIo = true;
      return { ok: false, error: REMOTE_HTML_TIMEOUT_ERROR };
    }
    handle = opened;
    const liveStat = ioTimeoutMs > 0
      ? await runRemoteIo(ioTarget, ioTimeoutMs, () => handle.stat())
      : await handle.stat();
    if (liveStat === TIMEOUT_SENTINEL) {
      timedOutIo = true;
      return { ok: false, error: REMOTE_HTML_TIMEOUT_ERROR };
    }
    if (!liveStat || typeof liveStat.isFile !== 'function' || !liveStat.isFile()) {
      return { ok: false, error: '目标不是有效的 HTML 文件' };
    }
    const liveSize = Number.isFinite(liveStat.size) ? liveStat.size : 0;
    if (liveSize > MAX_HTML_PREVIEW_BYTES) {
      return { ok: false, error: HTML_TOO_LARGE_ERROR };
    }
    const buf = Buffer.allocUnsafe(MAX_HTML_PREVIEW_BYTES + 1);
    let totalRead = 0;
    while (totalRead <= MAX_HTML_PREVIEW_BYTES) {
      const readRes = await readHandleAt(
        handle,
        ioTarget,
        ioTimeoutMs,
        buf,
        totalRead,
        MAX_HTML_PREVIEW_BYTES + 1 - totalRead,
        totalRead
      );
      if (readRes === TIMEOUT_SENTINEL) {
        timedOutIo = true;
        return { ok: false, error: REMOTE_HTML_TIMEOUT_ERROR };
      }
      const n = readRes?.bytesRead || 0;
      if (n <= 0) break;
      totalRead += n;
    }
    if (totalRead > MAX_HTML_PREVIEW_BYTES) {
      return { ok: false, error: HTML_TOO_LARGE_ERROR };
    }
    rawBuf = buf.subarray(0, totalRead);
  } catch (err) {
    return { ok: false, error: `读取 HTML 文件失败：${err.code || err.message}` };
  } finally {
    await closeHandle(handle, timedOutIo);
  }

  const encoding = detectUtf16Bom(rawBuf);
  const decoded = decodeTextChunk(rawBuf, encoding, 0, false, {
    maxBinaryCheckBytes: rawBuf.length,
  });
  if (!decoded) {
    return { ok: false, error: '文件内容疑似二进制数据或编码不受支持，已拒绝 HTML 渲染预览' };
  }

  const scriptsEnabled = Boolean(allowScripts);
  const normalizedTheme = theme === 'dark' ? 'dark' : 'light';
  const srcdoc = injectHtmlPreviewHead(decoded.text, {
    allowScripts: scriptsEnabled,
    theme: normalizedTheme,
  });
  if (Buffer.byteLength(JSON.stringify(srcdoc), 'utf8') > MAX_HTML_SRCDOC_JSON_BYTES) {
    return { ok: false, error: HTML_TOO_LARGE_ERROR };
  }

  return {
    ok: true,
    html: {
      srcdoc,
      allowScripts: scriptsEnabled,
      theme: normalizedTheme,
      meta,
    },
  };
}
