import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const TRANSIENT_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const MAX_CORRUPT_BACKUPS = 5;
const ACTIVE_ASYNC_LOCK_TOKENS = new Map();

function markAsyncLockToken(lockKey, token) {
  let set = ACTIVE_ASYNC_LOCK_TOKENS.get(lockKey);
  if (!set) {
    set = new Set();
    ACTIVE_ASYNC_LOCK_TOKENS.set(lockKey, set);
  }
  set.add(token);
}

function unmarkAsyncLockToken(lockKey, token) {
  const set = ACTIVE_ASYNC_LOCK_TOKENS.get(lockKey);
  if (!set) return;
  set.delete(token);
  if (set.size === 0) {
    ACTIVE_ASYNC_LOCK_TOKENS.delete(lockKey);
  }
}

function hasAsyncLockForPath(lockKey) {
  const set = ACTIVE_ASYNC_LOCK_TOKENS.get(lockKey);
  return Boolean(set && set.size > 0);
}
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

function sleepAsync(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

async function withFsRetryAsync(fn, attempts = 5) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= attempts || !TRANSIENT_FS_CODES.has(err?.code)) throw err;
      await sleepAsync(15 * (attempt + 1));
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

function parseLockOwner(rawContent) {
  const content = String(rawContent || '').trim();
  const match = content.match(/^(\d+):(\d+)(?::([0-9a-f]+))?$/i);
  if (!match) return { valid: false, pid: 0, token: '' };
  return { valid: true, pid: Number(match[1]), token: content };
}

function inspectLockOwner(lockPath) {
  try {
    return parseLockOwner(fs.readFileSync(lockPath, 'utf8'));
  } catch {
    return { valid: false, pid: 0, token: '' };
  }
}

async function inspectLockOwnerAsync(lockPath) {
  try {
    return parseLockOwner(await fs.promises.readFile(lockPath, 'utf8'));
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

async function statFileMetaAsync(targetPath) {
  const st = await fs.promises.stat(targetPath, { bigint: true });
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
  let asyncLockHeld = false;
  let asyncQueue = Promise.resolve();

  function unlinkWithRetry(targetPath, maxAttempts = 5) {
    try {
      withFsRetry(() => fs.unlinkSync(targetPath), maxAttempts);
      return true;
    } catch (err) {
      return err?.code === 'ENOENT';
    }
  }

  async function unlinkWithRetryAsync(targetPath, maxAttempts = 5) {
    try {
      await withFsRetryAsync(() => fs.promises.unlink(targetPath), maxAttempts);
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
      acquired = true;
      try {
        fs.writeSync(fd, `${process.pid}:${Date.now()}`);
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      if (acquired) {
        unlinkWithRetry(reclaimPath, 5);
        return false;
      }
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
    const lockPath = filePath ? `${filePath}.lock` : null;
    const lockKey = lockPath ? path.resolve(lockPath).toLowerCase() : null;
    if (asyncLockHeld || (lockKey && hasAsyncLockForPath(lockKey))) {
      throw new Error(
        `[win-explorer:${logTag}] Sync mutate() cannot acquire lock while mutateAsync() holds lock for ${filePath || 'in-memory store'}`
      );
    }
    if (!filePath) return null;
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

  async function readFromDiskAsync({ throwOnIoError = false } = {}) {
    if (!filePath) return { status: 'none' };
    try {
      return await withFsRetryAsync(async () => {
        const stat = await statFileMetaAsync(filePath);
        const rawText = await fs.promises.readFile(filePath, 'utf8');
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

  async function pruneOldCorruptBackupsAsync(dir, baseName, keepPath = null) {
    if (!Number.isInteger(maxCorruptBackups) || maxCorruptBackups <= 0) return;
    const prefix = `${baseName}.corrupt.`;
    const keepKey = keepPath ? path.resolve(keepPath).toLowerCase() : null;
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const backups = [];
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.startsWith(prefix)) continue;
      const full = path.join(dir, ent.name);
      try {
        const st = await fs.promises.stat(full);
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
      await unlinkWithRetryAsync(stale.full, 3);
    }
  }

  async function backupCorruptFileAsync() {
    if (!filePath || !corruptOnDisk) return null;
    const dir = path.dirname(filePath);
    const baseName = path.basename(filePath);
    const nowMs = Date.now();
    const backupPath = path.join(
      dir,
      `${baseName}.corrupt.${nowMs}.${crypto.randomBytes(3).toString('hex')}`
    );
    try {
      await withFsRetryAsync(() => fs.promises.copyFile(filePath, backupPath), 5);
      // Windows copyFile preserves source mtime; bump mtime to backup time so pruning never mistakes a fresh backup for oldest.
      try {
        const now = new Date(nowMs);
        await fs.promises.utimes(backupPath, now, now);
      } catch {
        // Non-fatal; pruneOldCorruptBackupsAsync also sorts by embedded timestamp and protects backupPath.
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
    await pruneOldCorruptBackupsAsync(dir, baseName, backupPath);
    return backupPath;
  }

  async function syncAsync({ strict = false } = {}) {
    if (!filePath) return false;
    try {
      return await withFsRetryAsync(async () => {
        const stat = await statFileMetaAsync(filePath);
        if (!sameStat(stat, lastKnownStat)) {
          const disk = await readFromDiskAsync({ throwOnIoError: strict });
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

  async function tryReclaimStaleLockAsync(lockPath, expectedToken) {
    const reclaimPath = `${lockPath}.reclaim`;
    let acquired = false;
    try {
      const fh = await fs.promises.open(reclaimPath, 'wx');
      acquired = true;
      try {
        await fh.writeFile(`${process.pid}:${Date.now()}`, 'utf8');
      } finally {
        await fh.close();
      }
    } catch (err) {
      if (acquired) {
        await unlinkWithRetryAsync(reclaimPath, 5);
        return false;
      }
      if (err?.code === 'EEXIST') {
        try {
          const rst = await fs.promises.stat(reclaimPath);
          const rOwner = await inspectLockOwnerAsync(reclaimPath);
          const rDead = rOwner.valid && rOwner.pid !== process.pid && !isPidAlive(rOwner.pid);
          if (rDead || Date.now() - rst.mtimeMs > staleLockMs) {
            await unlinkWithRetryAsync(reclaimPath, 3);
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
        st = await fs.promises.stat(lockPath);
      } catch (err) {
        return err?.code === 'ENOENT';
      }
      const owner = await inspectLockOwnerAsync(lockPath);
      if (expectedToken && owner.token !== expectedToken) return false;
      const ownerDead = owner.valid && owner.pid !== process.pid && !isPidAlive(owner.pid);
      if (!ownerDead && Date.now() - st.mtimeMs <= staleLockMs) return false;
      const removedPath = `${lockPath}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
      try {
        await fs.promises.rename(lockPath, removedPath);
        await unlinkWithRetryAsync(removedPath, 3);
        return true;
      } catch {
        return false;
      }
    } finally {
      if (acquired) {
        await unlinkWithRetryAsync(reclaimPath, 5);
      }
    }
  }

  async function acquireFileLockAsync() {
    if (!filePath) return null;
    const lockPath = `${filePath}.lock`;
    const lockKey = path.resolve(lockPath).toLowerCase();
    const dir = path.dirname(filePath);
    try {
      await fs.promises.mkdir(dir, { recursive: true });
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
        const fh = await fs.promises.open(lockPath, 'wx');
        asyncLockHeld = true;
        markAsyncLockToken(lockKey, token);
        try {
          try {
            await fh.writeFile(token, 'utf8');
          } finally {
            await fh.close();
          }
          return { lockPath, token, lockKey };
        } catch (writeErr) {
          try {
            await unlinkWithRetryAsync(lockPath, 3);
          } finally {
            unmarkAsyncLockToken(lockKey, token);
            asyncLockHeld = false;
          }
          throw writeErr;
        }
      } catch (err) {
        lastErr = err;
        if (err.code === 'EEXIST') {
          let st;
          try {
            st = await fs.promises.stat(lockPath);
          } catch (statErr) {
            if (statErr?.code === 'ENOENT') {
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
            const owner = await inspectLockOwnerAsync(lockPath);
            const ownerDead = owner.valid && owner.pid !== process.pid && !isPidAlive(owner.pid);
            if (ownerDead || Date.now() - st.mtimeMs > staleLockMs) {
              if ((await tryReclaimStaleLockAsync(lockPath, owner.token)) && Date.now() < deadline) {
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
        await sleepAsync(12 + Math.floor(Math.random() * 14));
      }
    }
  }

  async function releaseFileLockAsync(lockHandle) {
    if (!lockHandle || !lockHandle.lockPath) return;
    let current;
    try {
      current = (await withFsRetryAsync(() => fs.promises.readFile(lockHandle.lockPath, 'utf8'))).trim();
    } catch {
      return;
    }
    if (current !== lockHandle.token) return;
    await unlinkWithRetryAsync(lockHandle.lockPath, 5);
  }

  async function saveAtomicAsync(nextData) {
    if (!filePath) return;
    const payload = JSON.stringify(nextData, null, 2);
    const dir = path.dirname(filePath);
    const tmpFile = path.join(
      dir,
      `${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
    );
    let renamed = false;
    try {
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.writeFile(tmpFile, payload, 'utf8');
      const stat = await statFileMetaAsync(tmpFile);
      await withFsRetryAsync(() => fs.promises.rename(tmpFile, filePath), 7);
      renamed = true;
      lastKnownStat = stat;
    } catch (err) {
      throw new Error('[win-explorer:' + logTag + '] Failed to persist ' + filePath + ': ' + err.message, { cause: err });
    } finally {
      if (!renamed) {
        try {
          await unlinkWithRetryAsync(tmpFile, 3);
        } catch {
          // Ignore cleanup failure.
        }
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

  async function runMutateAsync(updater) {
    const lockHandle = await acquireFileLockAsync();
    if (!lockHandle) asyncLockHeld = true;
    try {
      await syncAsync({ strict: true });
      const draft = clone(data);
      const changed = await updater(draft);
      if (changed === false) return { changed: false, data };
      const next = sanitize(draft);
      if (corruptOnDisk) {
        await backupCorruptFileAsync();
      }
      await saveAtomicAsync(next);
      corruptOnDisk = false;
      data = next;
      version += 1;
      return { changed: true, data };
    } finally {
      try {
        await releaseFileLockAsync(lockHandle);
      } finally {
        if (lockHandle?.lockKey) {
          unmarkAsyncLockToken(lockHandle.lockKey, lockHandle.token);
        }
        asyncLockHeld = false;
      }
    }
  }

  function mutateAsync(updater) {
    const run = asyncQueue.then(() => runMutateAsync(updater));
    asyncQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  const initial = readFromDisk();
  if (initial.status === 'ok') data = initial.data;

  return {
    getData,
    getVersion,
    mutate,
    mutateAsync,
    sync,
  };
}
