import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const TRANSIENT_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const MAX_CORRUPT_BACKUPS = 5;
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

function withFsRetry(fn, attempts = 5) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return fn();
    } catch (err) {
      if (attempt >= attempts || !TRANSIENT_FS_CODES.has(err?.code)) throw err;
      retrySleep(15 * (attempt + 1));
    }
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
  maxCorruptBackups = MAX_CORRUPT_BACKUPS,
}) {
  let data = createDefault();
  let lastKnownStat = null;
  let version = 0;
  let corruptOnDisk = false;

  function unlinkWithRetry(targetPath, maxAttempts = 5) {
    try {
      withFsRetry(() => fs.unlinkSync(targetPath), maxAttempts);
      return true;
    } catch (err) {
      return err?.code === 'ENOENT';
    }
  }

  function readFromDisk({ throwOnIoError = false } = {}) {
    if (!filePath) return { status: 'none' };
    try {
      return withFsRetry(() => {
        const stat = statFileMeta(filePath);
        const rawText = fs.readFileSync(filePath, 'utf8');
        const cleanedText = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
        const parsed = JSON.parse(cleanedText);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          corruptOnDisk = true;
          return { status: 'corrupt', error: new SyntaxError('Expected top-level JSON object') };
        }
        const clean = sanitize(parsed);
        lastKnownStat = stat;
        corruptOnDisk = false;
        return { status: 'ok', data: clean };
      });
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        corruptOnDisk = false;
        return { status: 'enoent' };
      }
      if (err instanceof SyntaxError) {
        corruptOnDisk = true;
        return { status: 'corrupt', error: err };
      }
      if (throwOnIoError) {
        throw new Error(`[win-explorer:${logTag}] Failed to read ${filePath}: ${err.message}`, { cause: err });
      }
      return { status: 'error', error: err };
    }
  }

  function parseCorruptBackupTimestamp(fileName, prefix, fallbackMs) {
    const rest = fileName.slice(prefix.length);
    const match = /^(\d+)\./.exec(rest);
    if (match) {
      const parsed = Number(match[1]);
      if (Number.isFinite(parsed)) return parsed;
    }
    return fallbackMs;
  }

  function pruneOldCorruptBackups(dir, baseName, keepPath = null) {
    if (!Number.isInteger(maxCorruptBackups) || maxCorruptBackups <= 0) return;
    const prefix = `${baseName}.corrupt.`;
    const keepKey = keepPath ? path.resolve(keepPath).toLowerCase() : null;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const backups = [];
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.startsWith(prefix)) continue;
      const full = path.join(dir, ent.name);
      try {
        const st = fs.statSync(full);
        backups.push({
          full,
          isKeep: Boolean(keepKey && path.resolve(full).toLowerCase() === keepKey),
          orderTs: parseCorruptBackupTimestamp(ent.name, prefix, st.mtimeMs),
          mtimeMs: st.mtimeMs,
        });
      } catch {
        // Ignore racing removal.
      }
    }
    if (backups.length <= maxCorruptBackups) return;
    backups.sort((a, b) => {
      if (a.isKeep !== b.isKeep) return a.isKeep ? -1 : 1;
      return (b.orderTs - a.orderTs) || (b.mtimeMs - a.mtimeMs);
    });
    for (const stale of backups.slice(maxCorruptBackups)) {
      if (stale.isKeep) continue;
      unlinkWithRetry(stale.full, 3);
    }
  }

  function backupCorruptFile() {
    if (!filePath || !corruptOnDisk) return null;
    const dir = path.dirname(filePath);
    const baseName = path.basename(filePath);
    const nowMs = Date.now();
    const backupPath = path.join(
      dir,
      `${baseName}.corrupt.${nowMs}.${crypto.randomBytes(3).toString('hex')}`
    );
    try {
      withFsRetry(() => fs.copyFileSync(filePath, backupPath), 5);
      // Windows copyFileSync preserves source mtime; bump mtime to backup time so pruning never mistakes a fresh backup for oldest.
      try {
        const now = new Date(nowMs);
        fs.utimesSync(backupPath, now, now);
      } catch {
        // Non-fatal; pruneOldCorruptBackups also sorts by embedded timestamp and protects backupPath.
      }
    } catch (err) {
      if (err?.code === 'ENOENT') {
        corruptOnDisk = false;
        return null;
      }
      throw new Error(`[win-explorer:${logTag}] Failed to back up corrupt ${filePath}: ${err.message}`, {
        cause: err,
      });
    }
    process.stderr.write(`[win-explorer:${logTag}] Backed up corrupt ${filePath} to ${backupPath}\n`);
    pruneOldCorruptBackups(dir, baseName, backupPath);
    return backupPath;
  }

  function resetToDefaultIfLoaded() {
    if (lastKnownStat === null) return false;
    data = createDefault();
    lastKnownStat = null;
    version += 1;
    return true;
  }

  function sync({ strict = false } = {}) {
    if (!filePath) return false;
    try {
      return withFsRetry(() => {
        const stat = statFileMeta(filePath);
        if (!sameStat(stat, lastKnownStat)) {
          const disk = readFromDisk({ throwOnIoError: strict });
          if (disk.status === 'ok') {
            data = disk.data;
            version += 1;
            return true;
          }
          if (disk.status === 'enoent') {
            return resetToDefaultIfLoaded();
          }
        }
        return false;
      });
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        corruptOnDisk = false;
        return resetToDefaultIfLoaded();
      }
      if (strict) {
        throw err instanceof Error && err.message.startsWith(`[win-explorer:${logTag}]`)
          ? err
          : new Error(`[win-explorer:${logTag}] Failed to sync ${filePath}: ${err.message}`, { cause: err });
      }
      return false;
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
    let current;
    try {
      current = withFsRetry(() => fs.readFileSync(lockHandle.lockPath, 'utf8').trim());
    } catch {
      return;
    }
    if (current !== lockHandle.token) return;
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
      withFsRetry(() => fs.renameSync(tmpFile, filePath), 7);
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
      if (corruptOnDisk) {
        backupCorruptFile();
      }
      saveAtomic(next);
      corruptOnDisk = false;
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
