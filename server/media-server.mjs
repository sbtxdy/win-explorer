import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { win32 as path } from 'node:path';
import { TIMEOUT_SENTINEL, runRemoteIo } from './paths.mjs';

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
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'cross-origin',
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

/**
 * Lazy-started localhost-only (127.0.0.1) HTTP Range streaming server for audio/video Quick Look.
 * Binds an ephemeral port only when a whitelisted media file is registered, enforces strict
 * extension & origin policies without wildcard CORS, and automatically shuts down when idle.
 */
export function createMediaServer({
  maxEntries = DEFAULT_MAX_ENTRIES,
  ttlMs = DEFAULT_TTL_MS,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
} = {}) {
  const tokens = new Map();
  let server = null;
  let listening = false;
  let origin = null;
  let startPromise = null;
  let activeStreams = 0;
  let idleTimer = null;
  let closed = false;
  let epoch = 0;

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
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

  function stopServer() {
    clearIdleTimer();
    epoch += 1;
    const current = server;
    server = null;
    listening = false;
    origin = null;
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
    if (activeStreams > 0 || liveTokenCount() > 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (activeStreams > 0 || liveTokenCount() > 0) return;
      stopServer();
    }, idleTimeoutMs);
    idleTimer.unref?.();
  }

  async function handleRequest(req, res) {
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

    if (!isMediaExt(path.extname(item.filePath))) {
      tokens.delete(token);
      sendStatus(req, res, 403, {}, 'Unsupported media type');
      return;
    }

    const timeoutMs = item.isRemote && item.remoteTimeoutMs > 0 ? item.remoteTimeoutMs : 0;
    let stat;
    try {
      stat = timeoutMs > 0
        ? await runRemoteIo(item.filePath, timeoutMs, () => fs.promises.stat(item.filePath))
        : await fs.promises.stat(item.filePath);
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
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'cross-origin',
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
    const release = () => {
      if (released) return;
      released = true;
      activeStreams = Math.max(0, activeStreams - 1);
      maybeScheduleIdleClose();
    };

    let handle = null;
    try {
      let openPromise = null;
      let opened;
      try {
        opened = timeoutMs > 0
          ? await runRemoteIo(item.filePath, timeoutMs, () => {
              openPromise = fs.promises.open(item.filePath, 'r');
              return openPromise;
            })
          : await fs.promises.open(item.filePath, 'r');
      } catch {
        release();
        sendStatus(req, res, 404, {}, 'File unavailable');
        return;
      }
      if (opened === TIMEOUT_SENTINEL) {
        if (openPromise) {
          openPromise.then((h) => h.close().catch(() => {})).catch(() => {});
        }
        release();
        sendStatus(req, res, 504, {}, 'Gateway Timeout');
        return;
      }
      handle = opened;
      res.writeHead(statusCode, responseHeaders);
      const stream = handle.createReadStream({ start, end });
      const abort = () => {
        if (!stream.destroyed) stream.destroy();
      };
      req.on('close', abort);
      res.on('close', abort);
      stream.on('error', () => {
        if (!res.writableEnded) res.destroy();
      });
      stream.on('close', () => {
        release();
        handle.close().catch(() => {});
      });
      stream.pipe(res);
    } catch {
      release();
      if (handle) handle.close().catch(() => {});
      sendStatus(req, res, 500, {}, 'Internal Server Error');
    }
  }

  function ensureStarted() {
    if (closed) {
      return Promise.reject(new Error('Media server closed'));
    }
    if (listening && origin) return Promise.resolve(origin);
    if (startPromise) return startPromise;

    const myEpoch = epoch;
    startPromise = new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        handleRequest(req, res).catch(() => {
          sendStatus(req, res, 500, {}, 'Internal Server Error');
        });
      });
      srv.once('error', (err) => {
        if (epoch === myEpoch) {
          server = null;
          listening = false;
          origin = null;
          startPromise = null;
        }
        reject(err);
      });
      srv.listen(0, '127.0.0.1', () => {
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
        origin = `http://127.0.0.1:${port}`;
        startPromise = null;
        resolve(origin);
      });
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

  async function registerFile(filePath, { preferInline = false, isRemote = false, remoteTimeoutMs = 0 } = {}) {
    const mime = getMediaMimeType(filePath);
    const kind = getMediaKind(filePath);
    if (!mime || !kind) {
      throw new Error(`不支持的音视频格式：${path.extname(String(filePath || '')) || filePath}`);
    }
    if (preferInline) {
      const data = isRemote && remoteTimeoutMs > 0
        ? await runRemoteIo(filePath, remoteTimeoutMs, () => readInlineMedia(filePath))
        : await readInlineMedia(filePath);
      if (data === TIMEOUT_SENTINEL) throw new Error('读取媒体文件超时');
      if (typeof data === 'string') return { kind, mime, dataBase64: data };
    }
    const resolvedOrigin = await ensureStarted();
    const now = Date.now();
    pruneEntries(now);
    const token = crypto.randomBytes(24).toString('hex');
    tokens.set(token, {
      filePath,
      mime,
      kind,
      isRemote: Boolean(isRemote),
      remoteTimeoutMs: Number.isFinite(Number(remoteTimeoutMs)) ? Number(remoteTimeoutMs) : 0,
      expiresAt: now + ttlMs,
    });
    clearIdleTimer();
    const encodedName = encodeURIComponent(path.basename(filePath) || 'media');
    return {
      token,
      kind,
      mime,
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
