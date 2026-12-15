import crypto from 'node:crypto';
import { win32 as path } from 'node:path';
import {
  getImageMimeType,
  isImageExt,
  readImagePreviewDataUrl,
  readQuickLookPreview,
} from './file-preview.mjs';
import { GitError, readGitDiff } from './git.mjs';
import { getRemoteProbeTimeoutMs } from './fs-browse.mjs';
import { inspectFilePathAsync, normalizePathValue, pathKey } from './paths.mjs';
import { REMOTE_ACTION_TIMEOUT_MS, resolveDrivesForPaths } from './tools/common.mjs';

export const FILE_RESOURCE_TEMPLATE = {
  uriTemplate: 'win-explorer://file/{token}',
  name: '引用文件内容',
  description: '读取用户从 win-explorer 卡片引用或粘贴的本地文件或截图内容',
  mimeType: 'text/plain',
};

export const DIFF_RESOURCE_TEMPLATE = {
  uriTemplate: 'win-explorer://diff/{token}',
  name: '引用 Git 差异',
  description: '读取用户从 win-explorer 文件卡片引用的 Git 差异文本',
  mimeType: 'text/x-diff',
};

export const RESOURCE_TEMPLATES = [FILE_RESOURCE_TEMPLATE, DIFF_RESOURCE_TEMPLATE];

const FILE_URI_RE = /^win-explorer:\/\/file\/([A-Za-z0-9_-]{12,64})$/;
const DIFF_URI_RE = /^win-explorer:\/\/diff\/([A-Za-z0-9_-]{12,64})$/;
const DEFAULT_MAX_ENTRIES = 512;
const DEFAULT_TTL_MS = 30 * 60 * 1000;
const MAX_RESOURCE_TEXT_BYTES = 256 * 1024;

function clipUtf8Text(text, maxBytes = MAX_RESOURCE_TEXT_BYTES) {
  const str = String(text || '');
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  const buf = Buffer.from(str, 'utf8').subarray(0, maxBytes);
  let cut = buf.toString('utf8');
  if (cut.endsWith('\uFFFD')) cut = cut.slice(0, -1);
  return `${cut}\n…（资源内容超出 ${Math.round(maxBytes / 1024)} KiB 上限，已截断）`;
}

function guessTextMimeType(ext) {
  const e = String(ext || '').toLowerCase();
  if (e === '.md' || e === '.markdown') return 'text/markdown';
  if (e === '.json') return 'application/json';
  if (e === '.html' || e === '.htm') return 'text/html';
  if (e === '.css') return 'text/css';
  if (e === '.csv') return 'text/csv';
  if (e === '.xml' || e === '.svg') return 'application/xml';
  if (e === '.js' || e === '.mjs' || e === '.cjs') return 'text/javascript';
  if (e === '.ts' || e === '.tsx') return 'text/typescript';
  return 'text/plain';
}

const LOCATION_LINE_RANGE_RE =
  /^(?:#?L(\d+)(?:(?::|C)(\d+))?(?:-L?(\d+)(?:(?::|C)(\d+))?)?|(\d+)(?::(\d+))?(?:-L?(\d+)(?::(\d+))?)?)$/i;

export function parseLocationLineRange(location) {
  if (typeof location !== 'string' || !location.trim()) return null;
  const m = LOCATION_LINE_RANGE_RE.exec(location.trim());
  if (!m) return null;
  const rawStart = m[1] ?? m[5];
  const rawStartCol = m[2] ?? m[6];
  const rawEnd = m[3] ?? m[7];
  const rawEndCol = m[4] ?? m[8];
  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start < 1) return null;
  if (rawStartCol !== undefined) {
    const startCol = Number(rawStartCol);
    if (!Number.isSafeInteger(startCol) || startCol < 0) return null;
  }
  let end = start;
  if (rawEnd !== undefined) {
    const parsedEnd = Number(rawEnd);
    if (!Number.isSafeInteger(parsedEnd) || parsedEnd < 1) return null;
    if (rawEndCol !== undefined) {
      const endCol = Number(rawEndCol);
      if (!Number.isSafeInteger(endCol) || endCol < 0) return null;
    }
    end = parsedEnd >= start ? parsedEnd : start;
  }
  return { start, end };
}

function formatDiffResourceText(diff) {
  const header = [
    `# Git Diff: ${diff.rel}`,
    `# Path: ${diff.path}`,
    ...(diff.base ? [`# Base: ${diff.base}`] : []),
  ];
  if (diff.clean || !Array.isArray(diff.sections) || diff.sections.length === 0) {
    return `${header.join('\n')}\n\n(没有文本差异)\n`;
  }
  const parts = [header.join('\n')];
  for (const section of diff.sections) {
    parts.push(`\n=== ${section.label} (+${section.added} -${section.deleted}) ===`);
    if (section.binary) {
      parts.push('(二进制文件差异)');
      continue;
    }
    for (const hunk of section.hunks || []) {
      if (hunk.header) parts.push(hunk.header);
      for (const line of hunk.lines || []) {
        const prefix = line.p || (line.t === '\\' ? '\\ ' : line.t || ' ');
        parts.push(`${prefix}${line.s || ''}`);
      }
    }
    if (section.truncated) {
      parts.push('…（差异内容已截断）');
    }
  }
  return clipUtf8Text(parts.join('\n'));
}

export function createResourceLinkStore({
  maxEntries = DEFAULT_MAX_ENTRIES,
  maxPinnedEntries = 256,
  ttlMs = DEFAULT_TTL_MS,
  now = () => Date.now(),
} = {}) {
  const pinnedEntries = new Map();
  const pinnedByKey = new Map();
  const ephemeralEntries = new Map();
  const ephemeralByKey = new Map();

  function pruneBucket(bucket, keyIndex) {
    const t = now();
    for (const [token, entry] of bucket) {
      if (t - entry.createdAt > ttlMs) {
        bucket.delete(token);
        if (entry.dedupeKey && keyIndex.get(entry.dedupeKey) === token) {
          keyIndex.delete(entry.dedupeKey);
        }
      }
    }
  }

  function putInBucket(bucket, keyIndex, cap, entry, dedupeKey) {
    pruneBucket(bucket, keyIndex);
    const t = now();
    if (dedupeKey) {
      const existingToken = keyIndex.get(dedupeKey);
      if (existingToken && bucket.has(existingToken)) {
        const existing = bucket.get(existingToken);
        bucket.delete(existingToken);
        bucket.set(existingToken, { ...existing, ...entry, dedupeKey, createdAt: t });
        return existingToken;
      }
    }
    while (bucket.size >= cap) {
      const oldestKey = bucket.keys().next().value;
      if (oldestKey === undefined) break;
      const oldEntry = bucket.get(oldestKey);
      bucket.delete(oldestKey);
      if (oldEntry?.dedupeKey && keyIndex.get(oldEntry.dedupeKey) === oldestKey) {
        keyIndex.delete(oldEntry.dedupeKey);
      }
    }
    const token = crypto.randomBytes(18).toString('base64url');
    bucket.set(token, { ...entry, dedupeKey, createdAt: t });
    if (dedupeKey) keyIndex.set(dedupeKey, token);
    return token;
  }

  function registerFile({ path: rawPath, name = '', location = null, ephemeral = false } = {}) {
    const absPath = normalizePathValue(rawPath);
    if (!absPath) return null;
    const baseName = (typeof name === 'string' && name.trim()) || path.basename(absPath) || absPath;
    const ext = path.extname(absPath).toLowerCase();
    const loc = typeof location === 'string' && location.trim()
      ? location.trim().replace(/^#/, '')
      : null;
    const mimeType = isImageExt(ext) ? (getImageMimeType(ext) || 'image/png') : guessTextMimeType(ext);
    const dedupeKey = `file:${pathKey(absPath)}|${loc ? loc.toUpperCase() : ''}`;
    const entry = {
      kind: 'file',
      path: absPath,
      name: baseName,
      location: loc,
      mimeType,
    };
    const token = ephemeral
      ? putInBucket(ephemeralEntries, ephemeralByKey, maxEntries, entry, dedupeKey)
      : putInBucket(pinnedEntries, pinnedByKey, maxPinnedEntries, entry, dedupeKey);
    const uri = `win-explorer://file/${token}`;
    return {
      type: 'resource_link',
      uri,
      name: loc ? `${baseName}#${loc}` : baseName,
      description: loc ? `${absPath}#${loc}` : absPath,
      mimeType,
    };
  }

  function registerDiff({ path: rawPath, oldPath = '', base = '', name = '' } = {}) {
    const absPath = normalizePathValue(rawPath);
    if (!absPath) return null;
    const normalizedOld = oldPath ? normalizePathValue(oldPath) : '';
    const baseName = (typeof name === 'string' && name.trim()) || path.basename(absPath) || absPath;
    const safeBase = typeof base === 'string' ? base.trim() : '';
    const dedupeKey = `diff:${pathKey(absPath)}|${normalizedOld ? pathKey(normalizedOld) : ''}|${safeBase}`;
    const token = putInBucket(
      pinnedEntries,
      pinnedByKey,
      maxPinnedEntries,
      {
        kind: 'diff',
        path: absPath,
        oldPath: normalizedOld,
        base: safeBase,
        name: baseName,
        mimeType: 'text/x-diff',
      },
      dedupeKey
    );
    const uri = `win-explorer://diff/${token}`;
    const label = safeBase ? `${baseName} (diff vs ${safeBase})` : `${baseName} (git diff)`;
    return {
      type: 'resource_link',
      uri,
      name: label,
      description: safeBase ? `${absPath} 对比 ${safeBase} 的 Git 差异` : `${absPath} 的工作区 Git 差异`,
      mimeType: 'text/x-diff',
    };
  }

  function isDynamicUri(uri) {
    return typeof uri === 'string' && (FILE_URI_RE.test(uri) || DIFF_URI_RE.test(uri));
  }

  function resolveFromBucket(bucket, keyIndex, token, expectedKind) {
    const entry = bucket.get(token);
    if (!entry || entry.kind !== expectedKind) return null;
    if (now() - entry.createdAt > ttlMs) {
      bucket.delete(token);
      if (entry.dedupeKey && keyIndex.get(entry.dedupeKey) === token) {
        keyIndex.delete(entry.dedupeKey);
      }
      return null;
    }
    return entry;
  }

  function resolveEntry(uri) {
    if (typeof uri !== 'string') return null;
    let m = FILE_URI_RE.exec(uri);
    let expectedKind = 'file';
    if (!m) {
      m = DIFF_URI_RE.exec(uri);
      expectedKind = 'diff';
    }
    if (!m) return null;
    const token = m[1];
    return (
      resolveFromBucket(pinnedEntries, pinnedByKey, token, expectedKind) ||
      resolveFromBucket(ephemeralEntries, ephemeralByKey, token, expectedKind)
    );
  }

  async function readDynamicResource(uri, { shell = null } = {}) {
    const entry = resolveEntry(uri);
    if (!entry) {
      return { ok: false, code: -32602, error: `Resource not found or expired: ${uri}` };
    }

    if (entry.kind === 'diff') {
      try {
        const knownDrives = await resolveDrivesForPaths([entry.path, entry.oldPath], shell);
        const diff = await readGitDiff({
          path: entry.path,
          oldPath: entry.oldPath,
          base: entry.base,
          knownDrives,
          remoteTimeoutMs: REMOTE_ACTION_TIMEOUT_MS,
        });
        return {
          ok: true,
          contents: [
            {
              uri,
              mimeType: 'text/x-diff',
              text: formatDiffResourceText(diff),
            },
          ],
        };
      } catch (err) {
        const msg = err instanceof GitError ? err.message : (err instanceof Error ? err.message : String(err));
        return { ok: false, code: -32603, error: `读取 Git 差异资源失败：${msg}` };
      }
    }

    // kind === 'file'
    const knownDrives = await resolveDrivesForPaths([entry.path], shell);
    const probeTimeoutMs = getRemoteProbeTimeoutMs(entry.path, knownDrives, REMOTE_ACTION_TIMEOUT_MS);
    const meta = await inspectFilePathAsync(entry.path, { timeoutMs: probeTimeoutMs });
    if (!meta.exists) {
      return { ok: false, code: -32602, error: `引用文件不存在：${entry.path}` };
    }
    if (meta.isDirectory) {
      return {
        ok: true,
        contents: [
          {
            uri,
            mimeType: 'text/plain',
            text: `目录路径：${entry.path}`,
          },
        ],
      };
    }

    if (isImageExt(meta.ext)) {
      const img = await readImagePreviewDataUrl(entry.path, {
        maxDim: 1600,
        shell,
        knownDrives,
        remoteTimeoutMs: REMOTE_ACTION_TIMEOUT_MS,
        prefetchedMeta: meta,
      });
      if (img.ok && typeof img.dataUrl === 'string') {
        const commaIdx = img.dataUrl.indexOf(',');
        const headerPart = commaIdx > 0 ? img.dataUrl.slice(0, commaIdx) : '';
        const mimeMatch = /^data:([^;]+);base64$/i.exec(headerPart);
        if (mimeMatch && commaIdx > 0) {
          return {
            ok: true,
            contents: [
              {
                uri,
                mimeType: mimeMatch[1],
                blob: img.dataUrl.slice(commaIdx + 1),
              },
            ],
          };
        }
      }
      return {
        ok: true,
        contents: [
          {
            uri,
            mimeType: 'text/plain',
            text: `图片文件：${entry.path}（${img.error || '无法内联读取图片内容'}）`,
          },
        ],
      };
    }

    const previewRes = await readQuickLookPreview(entry.path, {
      shell,
      knownDrives,
      remoteTimeoutMs: REMOTE_ACTION_TIMEOUT_MS,
      prefetchedMeta: meta,
    });
    if (!previewRes.ok || !previewRes.preview) {
      return { ok: false, code: -32603, error: previewRes.error || `无法读取文件：${entry.path}` };
    }
    const preview = previewRes.preview;
    if (preview.kind !== 'text') {
      return {
        ok: true,
        contents: [
          {
            uri,
            mimeType: 'text/plain',
            text: `文件：${entry.path}\n状态：${preview.reason || '非纯文本文件'}`,
          },
        ],
      };
    }

    const body = preview.text || '';
    const range = parseLocationLineRange(entry.location);
    const prefix = entry.location
      ? `# File: ${entry.path}#${entry.location}\n`
      : `# File: ${entry.path}\n`;
    let fullText = '';
    if (range) {
      const lines = body.replace(/\r\n?/g, '\n').split('\n');
      if (lines.length > 1 && lines[lines.length - 1] === '') {
        lines.pop();
      }
      const totalLines = lines.length;
      if (range.start <= totalLines) {
        const ctxStart = Math.max(1, range.start - 5);
        const ctxEnd = Math.min(totalLines, range.end + 15);
        const numbered = [];
        for (let ln = ctxStart; ln <= ctxEnd; ln += 1) {
          const mark = ln >= range.start && ln <= range.end ? '>' : ' ';
          numbered.push(`${mark} ${ln}: ${lines[ln - 1]}`);
        }
        let truncHint = '';
        if (preview.truncated) {
          if (range.end > totalLines) {
            truncHint = `\n--- 提示：目标范围 ${entry.location} 超出前 128 KiB 预览范围（仅已读 ${totalLines} 行），L${totalLines + 1}-L${range.end} 及后续内容已截断 ---\n`;
          } else if (ctxEnd >= totalLines) {
            truncHint = `\n--- 提示：文件超出前 128 KiB 预览范围（仅已读 ${totalLines} 行），末尾上下文或最后一行可能已截断 ---\n`;
          }
        }
        fullText = `${prefix}\n--- 定位片段 ${entry.location} (含上下文 L${ctxStart}-L${ctxEnd}) ---\n${numbered.join('\n')}\n${truncHint}`;
      } else if (preview.truncated) {
        const truncNote = `\n--- 提示：目标行 ${entry.location} 超出前 128 KiB 预览范围（已读 ${totalLines} 行，已截断），以下返回文件开头片段 ---\n`;
        fullText = `${prefix}${truncNote}\n${body}`;
      } else {
        const oobNote = `\n--- 提示：目标行 ${entry.location} 超出文件总行数（共 ${totalLines} 行），以下返回完整文件 ---\n`;
        fullText = `${prefix}${oobNote}\n${body}`;
      }
    } else if (preview.truncated) {
      fullText = `${prefix}\n${body}\n…（文件超出前 128 KiB 预览范围，已截断）`;
    } else {
      fullText = `${prefix}\n${body}`;
    }
    return {
      ok: true,
      contents: [
        {
          uri,
          mimeType: entry.mimeType || 'text/plain',
          text: clipUtf8Text(fullText),
        },
      ],
    };
  }

  return {
    registerFile,
    registerDiff,
    isDynamicUri,
    resolveEntry,
    readDynamicResource,
    size: () => pinnedEntries.size + ephemeralEntries.size,
    clear: () => {
      pinnedEntries.clear();
      pinnedByKey.clear();
      ephemeralEntries.clear();
      ephemeralByKey.clear();
    },
  };
}

export function attachFileResourceLinks(store, items, { limit = 30 } = {}) {
  if (!store || !Array.isArray(items) || items.length === 0) return items;
  let count = 0;
  return items.map((item) => {
    if (!item || typeof item !== 'object' || item.resourceLink) return item;
    if (count >= limit || !item.path || item.isDirectory || item.exists === false || item.isBrokenLink) {
      return item;
    }
    const link = store.registerFile({
      path: item.path,
      name: item.name || '',
      location: item.location || null,
      ephemeral: true,
    });
    if (!link) return item;
    count += 1;
    return { ...item, resourceLink: link };
  });
}
