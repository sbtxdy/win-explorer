import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const DEFAULT_MAX_ENTRIES = 64;
const DEFAULT_TTL_MS = 30 * 60 * 1000;

export const MEDIA_MIME_MAP = new Map([
  ['.mp4', 'video/mp4'],
  ['.m4v', 'video/mp4'],
  ['.webm', 'video/webm'],
  ['.ogv', 'video/ogg'],
  ['.mov', 'video/quicktime'],
  ['.mkv', 'video/x-matroska'],
  ['.avi', 'video/x-msvideo'],
  ['.wmv', 'video/x-ms-wmv'],
  ['.flv', 'video/x-flv'],
  ['.mp3', 'audio/mpeg'],
  ['.wav', 'audio/wav'],
  ['.ogg', 'audio/ogg'],
  ['.oga', 'audio/ogg'],
  ['.flac', 'audio/flac'],
  ['.aac', 'audio/aac'],
  ['.m4a', 'audio/mp4'],
  ['.opus', 'audio/ogg'],
  ['.wma', 'audio/x-ms-wma'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.svg', 'image/svg+xml'],
  ['.bmp', 'image/bmp'],
]);

export function getMediaMimeType(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return MEDIA_MIME_MAP.get(ext) || 'application/octet-stream';
}

export function parseByteRange(rangeHeader, fileSize) {
  if (typeof rangeHeader !== 'string' || !rangeHeader.trim()) return null;
  const match = /^bytes=(\d*)-(\d*)(?:\s*,|$)/i.exec(rangeHeader.trim());
  if (!match) return { invalid: true };
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return { invalid: true };
  if (fileSize <= 0) return { invalid: true };

  let start;
  let end;
  if (!rawStart) {
    const suffixLen = Number.parseInt(rawEnd, 10);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) return { invalid: true };
    start = Math.max(0, fileSize - suffixLen);
    end = fileSize - 1;
  } else {
    start = Number.parseInt(rawStart, 10);
    end = rawEnd ? Number.parseInt(rawEnd, 10) : fileSize - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= fileSize || end < start) {
      return { invalid: true };
    }
    end = Math.min(end, fileSize - 1);
  }
  return { invalid: false, start, end };
}

function sendStatus(res, statusCode, body = '') {
  if (res.writableEnded) return;
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

/**
 * Localhost-only (127.0.0.1) HTTP Range streaming server for large video/audio files.
 * Uses random per-file tokens so arbitrary filesystem paths are never directly exposed.
 */
export function createMediaServer({
  maxEntries = DEFAULT_MAX_ENTRIES,
  ttlMs = DEFAULT_TTL_MS,
} = {}) {
  const entries = new Map();
  let server = null;
  let origin = null;
  let startPromise = null;
  let closed = false;

  function pruneEntries(now = Date.now()) {
    for (const [token, item] of entries.entries()) {
      if (item.expiresAt <= now) {
        entries.delete(token);
      }
    }
    while (entries.size >= maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (!oldestKey) break;
      entries.delete(oldestKey);
    }
  }

  async function handleRequest(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      sendStatus(res, 405, 'Method Not Allowed');
      return;
    }

    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      sendStatus(res, 400, 'Bad Request');
      return;
    }

    const match = /^\/media\/([0-9a-f]{32,64})(?:\/|$)/i.exec(pathname);
    if (!match) {
      sendStatus(res, 404, 'Not Found');
      return;
    }

    const token = match[1].toLowerCase();
    const item = entries.get(token);
    if (!item || item.expiresAt <= Date.now()) {
      if (item) entries.delete(token);
      sendStatus(res, 404, 'Media token expired or not found');
      return;
    }

    let stat;
    try {
      stat = await fs.promises.stat(item.filePath);
      if (!stat.isFile()) {
        sendStatus(res, 404, 'Not Found');
        return;
      }
    } catch {
      sendStatus(res, 404, 'File unavailable');
      return;
    }

    const size = stat.size;
    const baseHeaders = {
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'Access-Control-Allow-Origin': '*',
      'Content-Type': item.mime,
    };

    const range = parseByteRange(req.headers.range, size);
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
      const { start, end } = range;
      const chunkLength = end - start + 1;
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Content-Length': String(chunkLength),
      });
      if (method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(item.filePath, { start, end });
      const abort = () => {
        if (!stream.destroyed) stream.destroy();
      };
      req.on('close', abort);
      res.on('close', abort);
      stream.on('error', () => {
        if (!res.writableEnded) res.destroy();
      });
      stream.pipe(res);
      return;
    }

    res.writeHead(200, {
      ...baseHeaders,
      'Content-Length': String(size),
    });
    if (method === 'HEAD' || size === 0) {
      res.end();
      return;
    }
    const stream = fs.createReadStream(item.filePath);
    const abort = () => {
      if (!stream.destroyed) stream.destroy();
    };
    req.on('close', abort);
    res.on('close', abort);
    stream.on('error', () => {
      if (!res.writableEnded) res.destroy();
    });
    stream.pipe(res);
  }

  function ensureStarted() {
    if (closed) {
      return Promise.reject(new Error('Media server closed'));
    }
    if (origin) return Promise.resolve(origin);
    if (startPromise) return startPromise;

    startPromise = new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        handleRequest(req, res).catch(() => {
          if (!res.writableEnded) sendStatus(res, 500, 'Internal Server Error');
        });
      });
      srv.once('error', (err) => {
        if (server === srv) server = null;
        startPromise = null;
        reject(err);
      });
      srv.listen(0, '127.0.0.1', () => {
        if (closed) {
          try {
            srv.close();
          } catch {
            // Ignore close failure.
          }
          reject(new Error('Media server closed during startup'));
          return;
        }
        server = srv;
        srv.unref?.();
        const addr = srv.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        origin = `http://127.0.0.1:${port}`;
        resolve(origin);
      });
    });

    return startPromise;
  }

  function getOrigin() {
    return origin;
  }

  async function registerFile(filePath) {
    const resolvedOrigin = await ensureStarted();
    const now = Date.now();
    pruneEntries(now);
    const token = crypto.randomBytes(24).toString('hex');
    const mime = getMediaMimeType(filePath);
    entries.set(token, {
      filePath,
      mime,
      expiresAt: now + ttlMs,
    });
    const encodedName = encodeURIComponent(path.basename(filePath) || 'media');
    return {
      token,
      mime,
      origin: resolvedOrigin,
      url: `${resolvedOrigin}/media/${token}/${encodedName}`,
    };
  }

  function close() {
    closed = true;
    entries.clear();
    origin = null;
    startPromise = null;
    if (server) {
      const srv = server;
      server = null;
      try {
        srv.closeAllConnections?.();
        srv.close();
      } catch {
        // Ignore close error.
      }
    }
  }

  return {
    ensureStarted,
    getOrigin,
    registerFile,
    close,
  };
}
