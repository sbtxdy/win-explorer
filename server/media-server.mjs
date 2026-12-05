import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { win32 as path } from 'node:path';
import { SYMLINK_TARGET_TIMEOUT_MS, TIMEOUT_SENTINEL, runRemoteIo } from './paths.mjs';
import { decodeTextChunk, detectUtf16Bom, openReadHandle, resolveRealPathSafe } from './preview-common.mjs';

const SECURITY_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'cross-origin',
};

export const VIDEO_MIME_MAP = new Map([
  ['.mp4', 'video/mp4'],
  ['.m4v', 'video/mp4'],
  ['.webm', 'video/webm'],
  ['.ogv', 'video/ogg'],
  ['.mov', 'video/quicktime'],
  ['.mkv', 'video/x-matroska'],
  ['.avi', 'video/x-msvideo'],
  ['.wmv', 'video/x-ms-wmv'],
  ['.flv', 'video/x-flv'],
]);

export const AUDIO_MIME_MAP = new Map([
  ['.mp3', 'audio/mpeg'],
  ['.wav', 'audio/wav'],
  ['.ogg', 'audio/ogg'],
  ['.oga', 'audio/ogg'],
  ['.flac', 'audio/flac'],
  ['.aac', 'audio/aac'],
  ['.m4a', 'audio/mp4'],
  ['.opus', 'audio/opus'],
  ['.wma', 'audio/x-ms-wma'],
]);

export const MEDIA_MIME_MAP = new Map([...VIDEO_MIME_MAP, ...AUDIO_MIME_MAP]);

export const HTML_MIME_MAP = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.htm', 'text/html; charset=utf-8'],
]);

export const MAX_HTML_PREVIEW_BYTES = 4 * 1024 * 1024;
const GSTATIC_TAILWIND_SRC = 'https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js';
const HTML_PERMISSIONS_POLICY =
  'camera=(), geolocation=(), microphone=(), usb=(), bluetooth=(), payment=(), display-capture=()';

const DEFAULT_MAX_ENTRIES = 64;
const DEFAULT_TTL_MS = 30 * 60 * 1000;
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

function normalizeExt(ext) {
  if (typeof ext !== 'string' || !ext) return '';
  const trimmed = ext.trim().toLowerCase();
  if (!trimmed) return '';
  return trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
}

export function isMediaExt(ext) {
  const key = normalizeExt(ext);
  return Boolean(key) && MEDIA_MIME_MAP.has(key);
}

export function isHtmlExt(ext) {
  const key = normalizeExt(ext);
  return Boolean(key) && HTML_MIME_MAP.has(key);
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

function findTagClose(html, start) {
  const len = html.length;
  let quote = '';
  for (let i = start; i < len; i += 1) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function scanHtmlInsertionPoints(html) {
  const len = html.length;
  let doctype = null;
  let htmlTag = null;
  let headTag = null;
  let i = 0;

  while (i < len) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;

    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      if (end < 0) break;
      i = end + 3;
      continue;
    }

    const next = html[lt + 1] || '';
    if (next === '!') {
      const close = findTagClose(html, lt + 2);
      if (close < 0) break;
      const raw = html.slice(lt, close + 1);
      if (!doctype && /^<!doctype\b/i.test(raw)) {
        doctype = { start: lt, end: close + 1, raw };
      }
      i = close + 1;
      continue;
    }

    if (next === '/' || next === '?') {
      const close = findTagClose(html, lt + 2);
      if (close < 0) break;
      i = close + 1;
      continue;
    }

    if (!/[a-zA-Z]/.test(next)) {
      i = lt + 1;
      continue;
    }

    let nameEnd = lt + 1;
    while (nameEnd < len && /[a-zA-Z0-9:-]/.test(html[nameEnd])) {
      nameEnd += 1;
    }
    const tagName = html.slice(lt + 1, nameEnd).toLowerCase();
    const close = findTagClose(html, nameEnd);
    if (close < 0) break;
    const raw = html.slice(lt, close + 1);
    const selfClosing = raw.endsWith('/>');

    if (tagName === 'html' && !htmlTag) {
      htmlTag = { start: lt, end: close + 1, raw };
    } else if (tagName === 'head' && !headTag) {
      headTag = { start: lt, end: close + 1, raw };
      break;
    } else if (tagName === 'body') {
      break;
    } else if (!selfClosing && (tagName === 'script' || tagName === 'style' || tagName === 'textarea' || tagName === 'title')) {
      const closeRe = new RegExp(`</${tagName}\\s*>`, 'ig');
      closeRe.lastIndex = close + 1;
      const endMatch = closeRe.exec(html);
      if (!endMatch) break;
      i = endMatch.index + endMatch[0].length;
      continue;
    }

    i = close + 1;
  }

  return { doctype, htmlTag, headTag };
}

export function injectHtmlThemeShim(rawHtml, theme = 'light') {
  const html = typeof rawHtml === 'string' ? rawHtml : '';
  const themeClass = theme === 'dark' ? 'dark' : 'light';
  const styleTag = buildHtmlThemeStyle(themeClass);
  let out = html;

  let { doctype, htmlTag, headTag } = scanHtmlInsertionPoints(out);
  if (htmlTag) {
    let nextTag = htmlTag.raw;
    const classAttr = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(nextTag);
    if (classAttr) {
      const existing = classAttr[1] ?? classAttr[2] ?? '';
      const tokens = existing.split(/\s+/).filter(Boolean);
      if (!tokens.includes('light') && !tokens.includes('dark')) {
        const quote = classAttr[1] !== undefined ? '"' : "'";
        const updated = `class=${quote}${[...tokens, themeClass].join(' ')}${quote}`;
        nextTag = nextTag.slice(0, classAttr.index) + updated + nextTag.slice(classAttr.index + classAttr[0].length);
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
    return `${out.slice(0, headTag.end)}\n${styleTag}\n${out.slice(headTag.end)}`;
  }
  if (htmlTag) {
    return `${out.slice(0, htmlTag.end)}\n${styleTag}\n${out.slice(htmlTag.end)}`;
  }
  if (doctype) {
    return `${out.slice(0, doctype.end)}\n${styleTag}\n${out.slice(doctype.end)}`;
  }
  return `${styleTag}\n${out}`;
}

export function getMediaKind(filePath) {
  const ext = normalizeExt(path.extname(typeof filePath === 'string' ? filePath : ''));
  if (VIDEO_MIME_MAP.has(ext)) return 'video';
  if (AUDIO_MIME_MAP.has(ext)) return 'audio';
  return null;
}

export function getMediaMimeType(filePath) {
  const ext = normalizeExt(path.extname(typeof filePath === 'string' ? filePath : ''));
  if (!ext) return null;
  return MEDIA_MIME_MAP.get(ext) || null;
}

export function parseByteRange(rangeHeader, fileSize) {
  if (typeof rangeHeader !== 'string' || !rangeHeader.trim()) return null;
  const match = /^bytes=(\d*)-(\d*)(?:\s*,|$)/i.exec(rangeHeader.trim());
  if (!match) return { invalid: true };
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return { invalid: true };
  const size = Number(fileSize);
  if (!Number.isFinite(size) || size <= 0) return { invalid: true };

  let start;
  let end;
  if (!rawStart) {
    const suffix = Number.parseInt(rawEnd, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number.parseInt(rawStart, 10);
    end = rawEnd ? Number.parseInt(rawEnd, 10) : size - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= size || end < start) {
      return { invalid: true };
    }
    end = Math.min(end, size - 1);
  }
  return { invalid: false, start, end };
}

export function isAllowedOrigin(originHeader) {
  if (originHeader === undefined || originHeader === null) return true;
  const raw = String(originHeader).trim();
  if (!raw || raw === 'null') return true;
  const lower = raw.toLowerCase();
  if (/^http:\/\/127\.0\.0\.1(:\d+)?$/.test(lower)) return true;
  if (/^http:\/\/localhost(:\d+)?$/.test(lower)) return true;
  if (/^vscode-webview:\/\//.test(lower)) return true;
  if (/^antigravity:\/\//.test(lower)) return true;
  return false;
}

function sendStatus(req, res, statusCode, extraHeaders = {}, body = '') {
  if (res.writableEnded) return;
  const payload = body === undefined ? '' : String(body);
  const headers = {
    'Content-Type': 'text/plain; charset=utf-8',
    ...SECURITY_HEADERS,
    ...extraHeaders,
  };
  if (statusCode !== 204) {
    headers['Content-Length'] = String(Buffer.byteLength(payload));
  }
  res.writeHead(statusCode, headers);
  if (req.method === 'HEAD' || statusCode === 204) {
    res.end();
    return;
  }
  res.end(payload);
}

function resolveMediaTarget(
  filePath,
  { knownDrives = [], isRemote = undefined, remoteTimeoutMs = 0, realpath = null } = {}
) {
  return resolveRealPathSafe(filePath, {
    knownDrives,
    isRemote,
    timeoutMs: SYMLINK_TARGET_TIMEOUT_MS,
    remoteTimeoutMs,
    realpath,
  });
}

export function buildMediaResourceCsp(origin) {
  if (!origin) return null;
  return { resourceDomains: [origin], frameDomains: [origin] };
}

export async function resolveMediaResourceCsp(mediaServer, onError = null) {
  if (!mediaServer || typeof mediaServer.ensureStarted !== 'function') return null;
  try {
    const mediaOrigin = await mediaServer.ensureStarted({ lockForCsp: true });
    return buildMediaResourceCsp(mediaOrigin);
  } catch (err) {
    if (typeof onError === 'function') onError(err);
    return null;
  }
}

/**
 * Lazy-started localhost-only (127.0.0.1) HTTP Range streaming server for audio/video Quick Look.
 * Binds an ephemeral single port on demand, enforces strict Host, Origin, symlink & extension
 * policies without wildcard CORS, and automatically shuts down when tokens expire or go idle.
 */
export function createMediaServer({
  maxEntries = DEFAULT_MAX_ENTRIES,
  ttlMs = DEFAULT_TTL_MS,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  realpath = null,
} = {}) {
  const tokens = new Map();
  let server = null;
  let listening = false;
  let origin = null;
  let expectedHost = null;
  let pinnedPort = 0;
  let cspLockedPort = 0;
  let startPromise = null;
  let startAllowsPortChange = false;
  let pendingLockForCsp = false;
  let activeStreams = 0;
  let idleTimer = null;
  let expiryTimer = null;
  let closed = false;
  let epoch = 0;

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function clearExpiryTimer() {
    if (expiryTimer) {
      clearTimeout(expiryTimer);
      expiryTimer = null;
    }
  }

  function pruneEntries(now = Date.now()) {
    for (const [token, item] of tokens.entries()) {
      if (item.expiresAt <= now) {
        tokens.delete(token);
      }
    }
    while (tokens.size >= maxEntries) {
      const oldestKey = tokens.keys().next().value;
      if (!oldestKey) break;
      tokens.delete(oldestKey);
    }
  }

  function liveTokenCount() {
    const now = Date.now();
    for (const [token, item] of tokens.entries()) {
      if (item.expiresAt <= now) tokens.delete(token);
    }
    return tokens.size;
  }

  function scheduleNextExpiryCheck() {
    clearExpiryTimer();
    if (!listening || closed) return;
    let earliest = Infinity;
    for (const item of tokens.values()) {
      if (item.expiresAt < earliest) earliest = item.expiresAt;
    }
    if (!Number.isFinite(earliest)) return;
    const delay = Math.min(2147483647, Math.max(10, earliest - Date.now() + 5));
    expiryTimer = setTimeout(() => {
      expiryTimer = null;
      liveTokenCount();
      maybeScheduleIdleClose();
    }, delay);
    expiryTimer.unref?.();
  }

  function stopServer() {
    clearIdleTimer();
    clearExpiryTimer();
    epoch += 1;
    const current = server;
    server = null;
    listening = false;
    origin = null;
    expectedHost = null;
    startPromise = null;
    if (current) {
      try {
        current.closeAllConnections?.();
        current.close();
      } catch {
        // Ignore close failures on already-closed sockets.
      }
    }
  }

  function maybeScheduleIdleClose() {
    clearIdleTimer();
    if (!listening || idleTimeoutMs <= 0) return;
    const remaining = liveTokenCount();
    if (remaining > 0) {
      scheduleNextExpiryCheck();
      return;
    }
    clearExpiryTimer();
    if (activeStreams > 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (activeStreams > 0 || liveTokenCount() > 0) {
        scheduleNextExpiryCheck();
        return;
      }
      stopServer();
    }, idleTimeoutMs);
    idleTimer.unref?.();
  }

  async function handleRequest(req, res) {
    const hostHeader = String(req.headers.host || '').trim().toLowerCase();
    if (!expectedHost || hostHeader !== expectedHost) {
      sendStatus(req, res, 403, {}, 'Forbidden');
      return;
    }

    if (!isAllowedOrigin(req.headers.origin)) {
      sendStatus(req, res, 403, {}, 'Forbidden');
      return;
    }

    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      sendStatus(req, res, 405, { Allow: 'GET, HEAD' }, 'Method Not Allowed');
      return;
    }

    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      sendStatus(req, res, 400, {}, 'Bad Request');
      return;
    }

    const match = /^\/(media|html)\/([0-9a-f]{32,64})(?:\/|$)/i.exec(pathname);
    if (!match) {
      sendStatus(req, res, 404, {}, 'Not Found');
      return;
    }

    const routeKind = match[1].toLowerCase();
    const token = match[2].toLowerCase();
    const item = tokens.get(token);
    if (!item || item.expiresAt <= Date.now()) {
      if (item) {
        tokens.delete(token);
        maybeScheduleIdleClose();
      }
      sendStatus(req, res, 404, {}, 'Preview token expired or not found');
      return;
    }
    const itemRouteKind = item.routeKind || 'media';
    if (itemRouteKind !== routeKind) {
      sendStatus(req, res, 404, {}, 'Not Found');
      return;
    }

    const targetCheck = await resolveMediaTarget(item.filePath, {
      knownDrives: item.knownDrives,
      isRemote: item.pathIsRemote,
      remoteTimeoutMs: item.remoteTimeoutMs,
      realpath,
    });
    if (targetCheck.timedOut) {
      sendStatus(req, res, 504, {}, 'Gateway Timeout');
      return;
    }
    const resolvedTarget = targetCheck.realPath || item.filePath;
    const effectiveRemote = Boolean(item.isRemote || targetCheck.isRemote);
    if (routeKind === 'html') {
      if (!isHtmlExt(path.extname(item.filePath)) || !isHtmlExt(path.extname(resolvedTarget))) {
        tokens.delete(token);
        maybeScheduleIdleClose();
        sendStatus(req, res, 403, {}, 'Unsupported HTML preview type');
        return;
      }
      const targetPath = targetCheck.isSymlink || targetCheck.isRemote || typeof realpath === 'function'
        ? resolvedTarget
        : item.filePath;
      const timeoutMs = effectiveRemote && item.remoteTimeoutMs > 0 ? item.remoteTimeoutMs : 0;
      let stat;
      try {
        stat = timeoutMs > 0
          ? await runRemoteIo(targetPath, timeoutMs, () => fs.promises.stat(targetPath))
          : await fs.promises.stat(targetPath);
      } catch {
        sendStatus(req, res, 404, {}, 'File unavailable');
        return;
      }
      if (stat === TIMEOUT_SENTINEL) {
        sendStatus(req, res, 504, {}, 'Gateway Timeout');
        return;
      }
      if (!stat || typeof stat.size !== 'number' || !stat.isFile()) {
        sendStatus(req, res, 404, {}, 'Not Found');
        return;
      }
      if (stat.size > MAX_HTML_PREVIEW_BYTES) {
        sendStatus(req, res, 413, {}, 'HTML file exceeds preview size limit');
        return;
      }
      let rawBuf;
      try {
        rawBuf = timeoutMs > 0
          ? await runRemoteIo(targetPath, timeoutMs, () => fs.promises.readFile(targetPath))
          : await fs.promises.readFile(targetPath);
      } catch {
        sendStatus(req, res, 404, {}, 'File unavailable');
        return;
      }
      if (rawBuf === TIMEOUT_SENTINEL) {
        sendStatus(req, res, 504, {}, 'Gateway Timeout');
        return;
      }
      if (rawBuf.length > MAX_HTML_PREVIEW_BYTES) {
        sendStatus(req, res, 413, {}, 'HTML file exceeds preview size limit');
        return;
      }
      const encoding = detectUtf16Bom(rawBuf);
      const decoded = decodeTextChunk(rawBuf, encoding, 0, false);
      if (!decoded) {
        sendStatus(req, res, 415, {}, 'Unsupported HTML encoding');
        return;
      }
      const bodyText = injectHtmlThemeShim(decoded.text, item.theme);
      const bodyBuf = Buffer.from(bodyText, 'utf8');
      const htmlHeaders = {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': String(bodyBuf.length),
        'Content-Security-Policy': buildHtmlPreviewCsp({ allowScripts: item.allowScripts }),
        'Permissions-Policy': HTML_PERMISSIONS_POLICY,
      };
      if (!res.writableEnded) {
        res.writeHead(200, htmlHeaders);
        if (method === 'HEAD') {
          res.end();
        } else {
          res.end(bodyBuf);
        }
      }
      return;
    }

    if (!isMediaExt(path.extname(item.filePath)) || !isMediaExt(path.extname(resolvedTarget))) {
      tokens.delete(token);
      maybeScheduleIdleClose();
      sendStatus(req, res, 403, {}, 'Unsupported media type');
      return;
    }
    const targetPath = targetCheck.isSymlink || targetCheck.isRemote || typeof realpath === 'function'
      ? resolvedTarget
      : item.filePath;

    const timeoutMs = effectiveRemote && item.remoteTimeoutMs > 0 ? item.remoteTimeoutMs : 0;
    let stat;
    try {
      stat = timeoutMs > 0
        ? await runRemoteIo(targetPath, timeoutMs, () => fs.promises.stat(targetPath))
        : await fs.promises.stat(targetPath);
    } catch {
      sendStatus(req, res, 404, {}, 'File unavailable');
      return;
    }
    if (stat === TIMEOUT_SENTINEL) {
      sendStatus(req, res, 504, {}, 'Gateway Timeout');
      return;
    }
    if (!stat || typeof stat.size !== 'number' || !stat.isFile()) {
      sendStatus(req, res, 404, {}, 'Not Found');
      return;
    }

    const size = stat.size;
    const baseHeaders = {
      'Accept-Ranges': 'bytes',
      ...SECURITY_HEADERS,
      'Content-Type': item.mime,
    };

    const range = parseByteRange(req.headers.range, size);
    let start = 0;
    let end = size > 0 ? size - 1 : 0;
    let statusCode = 200;

    if (range) {
      if (range.invalid) {
        if (!res.writableEnded) {
          res.writeHead(416, {
            ...baseHeaders,
            'Content-Range': `bytes */${size}`,
          });
          res.end();
        }
        return;
      }
      start = range.start;
      end = range.end;
      statusCode = 206;
    }

    if (size === 0) {
      if (!res.writableEnded) {
        res.writeHead(200, { ...baseHeaders, 'Content-Length': '0' });
        res.end();
      }
      return;
    }

    const chunkLength = end - start + 1;
    const responseHeaders = {
      ...baseHeaders,
      'Content-Length': String(chunkLength),
      ...(statusCode === 206 ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
    };

    if (method === 'HEAD') {
      if (!res.writableEnded) {
        res.writeHead(statusCode, responseHeaders);
        res.end();
      }
      return;
    }

    activeStreams += 1;
    let released = false;
    let clientAborted = Boolean(req.destroyed || res.destroyed || res.writableEnded);
    let stream = null;
    const onAbort = () => {
      clientAborted = true;
      if (stream && !stream.destroyed) stream.destroy();
    };
    const cleanupListeners = () => {
      req.off('close', onAbort);
      res.off('close', onAbort);
    };
    const release = () => {
      if (released) return;
      released = true;
      cleanupListeners();
      activeStreams = Math.max(0, activeStreams - 1);
      maybeScheduleIdleClose();
    };
    req.on('close', onAbort);
    res.on('close', onAbort);

    let handle = null;
    try {
      if (clientAborted) {
        release();
        return;
      }
      let opened;
      try {
        opened = await openReadHandle(targetPath, timeoutMs);
      } catch {
        release();
        sendStatus(req, res, 404, {}, 'File unavailable');
        return;
      }
      if (opened === TIMEOUT_SENTINEL) {
        release();
        sendStatus(req, res, 504, {}, 'Gateway Timeout');
        return;
      }
      handle = opened;
      if (clientAborted || req.destroyed || res.destroyed || res.writableEnded) {
        handle.close().catch(() => {});
        handle = null;
        release();
        return;
      }
      res.writeHead(statusCode, responseHeaders);
      stream = handle.createReadStream({ start, end });
      const activeHandle = handle;
      stream.on('error', () => {
        if (!res.writableEnded) res.destroy();
      });
      stream.on('close', () => {
        release();
        activeHandle.close().catch(() => {});
      });
      if (clientAborted || req.destroyed || res.destroyed || res.writableEnded) {
        if (!stream.destroyed) stream.destroy();
        return;
      }
      stream.pipe(res);
    } catch {
      release();
      if (stream && !stream.destroyed) {
        try {
          stream.destroy();
        } catch {
          // Ignore destroy failure.
        }
      }
      if (handle) handle.close().catch(() => {});
      sendStatus(req, res, 500, {}, 'Internal Server Error');
    }
  }

  function ensureStarted(opts = {}) {
    if (closed) {
      return Promise.reject(new Error('Media server closed'));
    }
    const lockForCsp = Boolean(opts && opts.lockForCsp);
    if (listening && origin) {
      if (lockForCsp && pinnedPort > 0) cspLockedPort = pinnedPort;
      return Promise.resolve(origin);
    }
    if (startPromise) {
      if (lockForCsp) pendingLockForCsp = true;
      if (!lockForCsp || startAllowsPortChange) return startPromise;
      return startPromise.then(
        (resolvedOrigin) => {
          if (pinnedPort > 0) cspLockedPort = pinnedPort;
          return resolvedOrigin;
        },
        () => ensureStarted(opts)
      );
    }

    const myEpoch = epoch;
    const allowPortChange = lockForCsp || cspLockedPort === 0;
    const desiredPort = cspLockedPort > 0 ? cspLockedPort : (pinnedPort || 0);
    startAllowsPortChange = allowPortChange;
    pendingLockForCsp = lockForCsp;
    startPromise = new Promise((resolve, reject) => {
      const bindOnPort = (portToTry, allowFallback) => {
        const srv = http.createServer((req, res) => {
          handleRequest(req, res).catch(() => {
            sendStatus(req, res, 500, {}, 'Internal Server Error');
          });
        });
        srv.once('error', (err) => {
          if (portToTry !== 0 && err?.code === 'EADDRINUSE') {
            if (allowFallback) {
              bindOnPort(0, false);
              return;
            }
            if (epoch === myEpoch) {
              server = null;
              listening = false;
              origin = null;
              expectedHost = null;
              startPromise = null;
              startAllowsPortChange = false;
              pendingLockForCsp = false;
            }
            reject(new Error('本地流媒体端口已被占用，请关闭并重新打开文件浏览器面板以刷新预览通道'));
            return;
          }
          if (epoch === myEpoch) {
            server = null;
            listening = false;
            origin = null;
            expectedHost = null;
            startPromise = null;
            startAllowsPortChange = false;
            pendingLockForCsp = false;
          }
          reject(err);
        });
        srv.listen(portToTry, '127.0.0.1', () => {
          if (closed || epoch !== myEpoch) {
            try {
              srv.close();
            } catch {
              // Ignore close failure.
            }
            reject(new Error('Media server closed during startup'));
            return;
          }
          server = srv;
          listening = true;
          srv.unref?.();
          const addr = srv.address();
          const port = typeof addr === 'object' && addr ? addr.port : 0;
          pinnedPort = port;
          if (lockForCsp || pendingLockForCsp) {
            cspLockedPort = port;
          }
          expectedHost = `127.0.0.1:${port}`;
          origin = `http://${expectedHost}`;
          startPromise = null;
          startAllowsPortChange = false;
          pendingLockForCsp = false;
          maybeScheduleIdleClose();
          resolve(origin);
        });
      };
      bindOnPort(desiredPort, allowPortChange);
    });

    return startPromise;
  }

  async function readInlineMedia(filePath) {
    // 512 KiB becomes about 683 KiB after base64, leaving room for the tool envelope.
    const cap = 512 * 1024;
    const handle = await fs.promises.open(filePath, 'r');
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size === 0 || stat.size > cap) return null;
      const bytes = Buffer.allocUnsafe(stat.size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      return offset === stat.size ? bytes.subarray(0, offset).toString('base64') : null;
    } finally {
      await handle.close();
    }
  }

  async function registerFile(
    filePath,
    { preferInline = false, isRemote = undefined, remoteTimeoutMs = 0, knownDrives = [] } = {}
  ) {
    const mime = getMediaMimeType(filePath);
    const kind = getMediaKind(filePath);
    if (!mime || !kind) {
      throw new Error(`不支持的音视频格式：${path.extname(String(filePath || '')) || filePath}`);
    }
    const targetCheck = await resolveMediaTarget(filePath, {
      knownDrives,
      isRemote,
      remoteTimeoutMs,
      realpath,
    });
    if (targetCheck.timedOut) {
      throw new Error('解析音视频符号链接目标超时');
    }
    const resolvedPath = targetCheck.realPath || filePath;
    const resolvedMime = getMediaMimeType(resolvedPath);
    const resolvedKind = getMediaKind(resolvedPath);
    if (!resolvedMime || !resolvedKind) {
      throw new Error(`符号链接指向不支持的音视频格式：${path.extname(String(resolvedPath || '')) || resolvedPath}`);
    }
    const effectiveRemote = Boolean(isRemote || targetCheck.isRemote);
    const effectiveTimeoutMs = Number.isFinite(Number(remoteTimeoutMs)) ? Number(remoteTimeoutMs) : 0;

    if (preferInline) {
      const data = effectiveRemote && effectiveTimeoutMs > 0
        ? await runRemoteIo(resolvedPath, effectiveTimeoutMs, () => readInlineMedia(resolvedPath))
        : await readInlineMedia(resolvedPath);
      if (data === TIMEOUT_SENTINEL) throw new Error('读取媒体文件超时');
      if (typeof data === 'string') return { kind: resolvedKind, mime: resolvedMime, dataBase64: data };
    }
    const resolvedOrigin = await ensureStarted();
    const now = Date.now();
    pruneEntries(now);
    const token = crypto.randomBytes(24).toString('hex');
    tokens.set(token, {
      routeKind: 'media',
      filePath,
      mime: resolvedMime,
      kind: resolvedKind,
      knownDrives: Array.isArray(knownDrives) ? knownDrives : [],
      pathIsRemote: typeof isRemote === 'boolean' ? isRemote : undefined,
      isRemote: effectiveRemote,
      remoteTimeoutMs: effectiveTimeoutMs,
      expiresAt: now + ttlMs,
    });
    clearIdleTimer();
    scheduleNextExpiryCheck();
    const encodedName = encodeURIComponent(path.basename(filePath) || 'media');
    return {
      token,
      kind: resolvedKind,
      mime: resolvedMime,
      origin: resolvedOrigin,
      url: `${resolvedOrigin}/media/${token}/${encodedName}`,
    };
  }

  async function registerHtmlFile(
    filePath,
    { allowScripts = false, theme = 'light', isRemote = undefined, remoteTimeoutMs = 0, knownDrives = [] } = {}
  ) {
    if (!isHtmlExt(path.extname(String(filePath || '')))) {
      throw new Error(`不支持的 HTML 预览格式：${path.extname(String(filePath || '')) || filePath}`);
    }
    const targetCheck = await resolveMediaTarget(filePath, {
      knownDrives,
      isRemote,
      remoteTimeoutMs,
      realpath,
    });
    if (targetCheck.timedOut) {
      throw new Error('解析 HTML 符号链接目标超时');
    }
    const resolvedPath = targetCheck.realPath || filePath;
    if (!isHtmlExt(path.extname(resolvedPath))) {
      throw new Error(`符号链接指向不支持的 HTML 预览格式：${path.extname(String(resolvedPath || '')) || resolvedPath}`);
    }
    const effectiveRemote = Boolean(isRemote || targetCheck.isRemote);
    const effectiveTimeoutMs = Number.isFinite(Number(remoteTimeoutMs)) ? Number(remoteTimeoutMs) : 0;
    const timeoutMs = effectiveRemote && effectiveTimeoutMs > 0 ? effectiveTimeoutMs : 0;
    let stat;
    try {
      stat = timeoutMs > 0
        ? await runRemoteIo(resolvedPath, timeoutMs, () => fs.promises.stat(resolvedPath))
        : await fs.promises.stat(resolvedPath);
    } catch {
      throw new Error('无法读取 HTML 文件');
    }
    if (stat === TIMEOUT_SENTINEL) {
      throw new Error('读取 HTML 文件超时');
    }
    if (!stat || !stat.isFile()) {
      throw new Error('目标不是有效的 HTML 文件');
    }
    if (stat.size > MAX_HTML_PREVIEW_BYTES) {
      throw new Error('HTML 文件超过 4 MB 渲染预览上限，请切换源码视图或使用默认程序打开');
    }

    const resolvedOrigin = await ensureStarted();
    const now = Date.now();
    pruneEntries(now);
    const token = crypto.randomBytes(24).toString('hex');
    const normalizedTheme = theme === 'dark' ? 'dark' : 'light';
    const scriptsEnabled = Boolean(allowScripts);
    tokens.set(token, {
      routeKind: 'html',
      filePath,
      mime: 'text/html; charset=utf-8',
      kind: 'html',
      allowScripts: scriptsEnabled,
      theme: normalizedTheme,
      knownDrives: Array.isArray(knownDrives) ? knownDrives : [],
      pathIsRemote: typeof isRemote === 'boolean' ? isRemote : undefined,
      isRemote: effectiveRemote,
      remoteTimeoutMs: effectiveTimeoutMs,
      expiresAt: now + ttlMs,
    });
    clearIdleTimer();
    scheduleNextExpiryCheck();
    const encodedName = encodeURIComponent(path.basename(filePath) || 'preview.html');
    return {
      token,
      kind: 'html',
      mime: 'text/html; charset=utf-8',
      allowScripts: scriptsEnabled,
      theme: normalizedTheme,
      origin: resolvedOrigin,
      url: `${resolvedOrigin}/html/${token}/${encodedName}`,
    };
  }

  function revokeToken(token) {
    if (typeof token !== 'string' || !token) return false;
    const removed = tokens.delete(token.toLowerCase());
    if (removed) maybeScheduleIdleClose();
    return removed;
  }

  function isListening() {
    return listening;
  }

  function getOrigin() {
    return origin;
  }

  function close() {
    closed = true;
    tokens.clear();
    activeStreams = 0;
    cspLockedPort = 0;
    startAllowsPortChange = false;
    pendingLockForCsp = false;
    stopServer();
  }

  return {
    ensureStarted,
    registerFile,
    registerHtmlFile,
    revokeToken,
    isListening,
    getOrigin,
    close,
  };
}
