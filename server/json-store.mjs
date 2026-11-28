import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const TRANSIENT_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const SLEEP_WAIT_ARRAY = typeof SharedArrayBuffer === 'function'
  ? new Int32Array(new SharedArrayBuffer(4))
  : null;

function retrySleep(ms) {
  if (!SLEEP_WAIT_ARRAY) return;
  try {
    Atomics.wait(SLEEP_WAIT_ARRAY, 0, 0, ms);
  } catch {
    // Ignore if Atomics.wait is unavailable.
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function inspectLockOwner(lockPath) {
  try {
    const content = fs.readFileSync(lockPath, 'utf8').trim();
    const match = content.match(/^(\d+):(\d+)(?::([0-9a-f]+))?$/i);
    if (!match) return { valid: false, pid: 0, token: '' };
    return { valid: true, pid: Number(match[1]), token: content };
  } catch {
    return { valid: false, pid: 0, token: '' };
  }
}

function statFileMeta(targetPath) {
  const st = fs.statSync(targetPath, { bigint: true });
  return {
    mtime: st.mtimeNs ?? st.mtimeMs,
    size: st.size,
    ino: st.ino ?? null,
  };
}

function sameStat(a, b) {
  if (!a || !b) return false;
  return a.mtime === b.mtime && a.size === b.size && a.ino === b.ino;
}

export function createJsonStore({
  filePath,
  logTag = 'store',
  createDefault,
  sanitize,
  clone = (v) => structuredClone(v),
  lockTimeoutMs = 1500,
  staleLockMs = 5000,
}) {
  let data = createDefault();
  let lastKnownStat = null;
  let version = 0;

  function unlinkWithRetry(targetPath, maxAttempts = 5) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        fs.unlinkSync(targetPath);
        return true;
      } catch (err) {
        if (err && err.code === 'ENOENT') return true;
        if (attempt < maxAttempts && err && TRANSIENT_FS_CODES.has(err.code)) {
          retrySleep(15 * (attempt + 1));
          continue;
        }
        return false;
      }
    }
  }

  function readFromDisk({ throwOnIoError = false } = {}) {
    if (!filePath) return { status: 'none' };
    for (let attempt = 0; ; attempt += 1) {
      try {
        const stat = statFileMeta(filePath);
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        const clean = sanitize(parsed);
        lastKnownStat = stat;
        return { status: 'ok', data: clean };
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          return { status: 'enoent' };
        }
        if (err instanceof SyntaxError) {
          return { status: 'corrupt', error: err };
        }
        if (attempt < 5 && err && TRANSIENT_FS_CODES.has(err.code)) {
          retrySleep(15 * (attempt + 1));
          continue;
        }
        if (throwOnIoError) {
          throw new Error(`[win-explorer:${logTag}] Failed to read ${filePath}: ${err.message}`, { cause: err });
        }
        return { status: 'error', error: err };
      }
    }
  }

  function sync({ strict = false } = {}) {
    if (!filePath) return false;
    for (let attempt = 0; ; attempt += 1) {
      try {
        const stat = statFileMeta(filePath);
        if (!sameStat(stat, lastKnownStat)) {
          const disk = readFromDisk({ throwOnIoError: strict });
          if (disk.status === 'ok') {
            data = disk.data;
            version += 1;
            return true;
          }
          if (disk.status === 'enoent' && lastKnownStat !== null) {
            data = createDefault();
            lastKnownStat = null;
            version += 1;
            return true;
          }
        }
        return false;
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          if (lastKnownStat !== null) {
            data = createDefault();
            lastKnownStat = null;
            version += 1;
            return true;
          }
          return false;
        }
        if (attempt < 5 && err && TRANSIENT_FS_CODES.has(err.code)) {
          retrySleep(15 * (attempt + 1));
          continue;
        }
        if (strict) {
          throw err instanceof Error && err.message.startsWith(`[win-explorer:${logTag}]`)
            ? err
            : new Error(`[win-explorer:${logTag}] Failed to sync ${filePath}: ${err.message}`, { cause: err });
        }
        return false;
      }
    }
  }

  function tryReclaimStaleLock(lockPath, expectedToken) {
    const reclaimPath = `${lockPath}.reclaim`;
    let acquired = false;
    try {
      const fd = fs.openSync(reclaimPath, 'wx');
      try {
        fs.writeSync(fd, `${process.pid}:${Date.now()}`);
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
    } catch (err) {
      if (err?.code === 'EEXIST') {
        try {
          const rst = fs.statSync(reclaimPath);
          const rOwner = inspectLockOwner(reclaimPath);
          const rDead = rOwner.valid && rOwner.pid !== process.pid && !isPidAlive(rOwner.pid);
          if (rDead || Date.now() - rst.mtimeMs > staleLockMs) {
            unlinkWithRetry(reclaimPath, 3);
          }
        } catch {
          // Reclaim lock disappeared.
        }
      }
      return false;
    }

    try {
      let st;
      try {
        st = fs.statSync(lockPath);
      } catch (err) {
        return err?.code === 'ENOENT';
      }
      const owner = inspectLockOwner(lockPath);
      if (expectedToken && owner.token !== expectedToken) return false;
      const ownerDead = owner.valid && owner.pid !== process.pid && !isPidAlive(owner.pid);
      if (!ownerDead && Date.now() - st.mtimeMs <= staleLockMs) return false;
      const removedPath = `${lockPath}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
      try {
        fs.renameSync(lockPath, removedPath);
        unlinkWithRetry(removedPath, 3);
        return true;
      } catch {
        return false;
      }
    } finally {
      if (acquired) {
        unlinkWithRetry(reclaimPath, 5);
      }
    }
  }

  function acquireFileLock() {
    if (!filePath) return null;
    const lockPath = `${filePath}.lock`;
    const dir = path.dirname(filePath);
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (err) {
      throw new Error(`[win-explorer:${logTag}] Failed to prepare lock directory for ${filePath}: ${err.message}`, {
        cause: err,
      });
    }
    const deadline = Date.now() + lockTimeoutMs;
    let lastErr = null;
    while (true) {
      try {
        const token = `${process.pid}:${Date.now()}:${crypto.randomBytes(6).toString('hex')}`;
        const fd = fs.openSync(lockPath, 'wx');
        try {
          fs.writeSync(fd, token);
        } finally {
          fs.closeSync(fd);
        }
        return { lockPath, token };
      } catch (err) {
        lastErr = err;
        if (err.code === 'EEXIST') {
          let st;
          try {
            st = fs.statSync(lockPath);
          } catch (statErr) {
            if (statErr?.code === 'ENOENT') {
              // Lock disappeared between EEXIST and stat; retry immediately before deadline.
              if (Date.now() < deadline) continue;
            } else {
              lastErr = statErr;
              if (!TRANSIENT_FS_CODES.has(statErr?.code)) {
                throw new Error(`[win-explorer:${logTag}] Failed to inspect lock for ${filePath}: ${statErr.message}`, {
                  cause: statErr,
                });
              }
            }
          }
          if (st) {
            const owner = inspectLockOwner(lockPath);
            const ownerDead = owner.valid && owner.pid !== process.pid && !isPidAlive(owner.pid);
            if (ownerDead || Date.now() - st.mtimeMs > staleLockMs) {
              if (tryReclaimStaleLock(lockPath, owner.token) && Date.now() < deadline) {
                continue;
              }
            }
          }
        } else if (!TRANSIENT_FS_CODES.has(err.code)) {
          throw new Error(`[win-explorer:${logTag}] Failed to acquire lock for ${filePath}: ${err.message}`, {
            cause: err,
          });
        }
        if (Date.now() >= deadline) {
          throw new Error(
            `[win-explorer:${logTag}] Timed out acquiring lock for ${filePath} (${lastErr?.code || 'LOCKED'})`,
            { cause: lastErr }
          );
        }
        retrySleep(12 + Math.floor(Math.random() * 14));
      }
    }
  }

  function releaseFileLock(lockHandle) {
    if (!lockHandle || !lockHandle.lockPath) return;
    for (let attempt = 0; ; attempt += 1) {
      try {
        const current = fs.readFileSync(lockHandle.lockPath, 'utf8').trim();
        if (current !== lockHandle.token) return;
        break;
      } catch (err) {
        if (err && err.code === 'ENOENT') return;
        if (attempt < 5 && err && TRANSIENT_FS_CODES.has(err.code)) {
          retrySleep(15 * (attempt + 1));
          continue;
        }
        return;
      }
    }
    unlinkWithRetry(lockHandle.lockPath, 5);
  }

  function saveAtomic(nextData) {
    if (!filePath) return;
    const payload = JSON.stringify(nextData, null, 2);
    const dir = path.dirname(filePath);
    const tmpFile = path.join(
      dir,
      `${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
    );
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(tmpFile, payload, 'utf8');
      const stat = statFileMeta(tmpFile);
      for (let attempt = 0; ; attempt += 1) {
        try {
          fs.renameSync(tmpFile, filePath);
          break;
        } catch (err) {
          if (attempt >= 7 || !TRANSIENT_FS_CODES.has(err.code)) throw err;
          retrySleep(15 * (attempt + 1));
        }
      }
      lastKnownStat = stat;
    } catch (err) {
      throw new Error('[win-explorer:' + logTag + '] Failed to persist ' + filePath + ': ' + err.message, { cause: err });
    } finally {
      try {
        if (fs.existsSync(tmpFile)) unlinkWithRetry(tmpFile, 3);
      } catch {
        // Ignore cleanup failure.
      }
    }
  }

  function getData() {
    sync();
    return data;
  }

  function getVersion() {
    sync();
    return version;
  }

  function mutate(updater) {
    const lockHandle = acquireFileLock();
    try {
      sync({ strict: true });
      const draft = clone(data);
      const changed = updater(draft);
      if (changed === false) return { changed: false, data };
      const next = sanitize(draft);
      saveAtomic(next);
      data = next;
      version += 1;
      return { changed: true, data };
    } finally {
      releaseFileLock(lockHandle);
    }
  }

  const initial = readFromDisk();
  if (initial.status === 'ok') data = initial.data;

  return {
    getData,
    getVersion,
    mutate,
    sync,
  };
}
