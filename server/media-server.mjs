import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { win32 as path } from 'node:path';
import { SYMLINK_TARGET_TIMEOUT_MS, TIMEOUT_SENTINEL, runRemoteIo } from './paths.mjs';
import { openReadHandle, resolveRealPathSafe } from './preview-common.mjs';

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

export async function resolveMediaResourceCsp(mediaServer, onError = null) {
  if (!mediaServer || typeof mediaServer.ensureStarted !== 'function') return null;
  try {
    const mediaOrigin = await mediaServer.ensureStarted({ lockForCsp: true });
    return mediaOrigin ? { resourceDomains: [mediaOrigin] } : null;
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

    const match = /^\/media\/([0-9a-f]{32,64})(?:\/|$)/i.exec(pathname);
    if (!match) {
      sendStatus(req, res, 404, {}, 'Not Found');
      return;
    }

    const token = match[1].toLowerCase();
    const item = tokens.get(token);
    if (!item || item.expiresAt <= Date.now()) {
      if (item) {
        tokens.delete(token);
        maybeScheduleIdleClose();
      }
      sendStatus(req, res, 404, {}, 'Media token expired or not found');
      return;
    }

    const targetCheck = await resolveMediaTarget(item.filePath, {
      knownDrives: item.knownDrives,
      isRemote: item.isRemote,
      remoteTimeoutMs: item.remoteTimeoutMs,
      realpath,
    });
    if (targetCheck.timedOut) {
      sendStatus(req, res, 504, {}, 'Gateway Timeout');
      return;
    }
    const resolvedTarget = targetCheck.realPath || item.filePath;
    const effectiveRemote = Boolean(item.isRemote || targetCheck.isRemote);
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
      filePath,
      mime: resolvedMime,
      kind: resolvedKind,
      knownDrives: Array.isArray(knownDrives) ? knownDrives : [],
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
    revokeToken,
    isListening,
    getOrigin,
    close,
  };
}
