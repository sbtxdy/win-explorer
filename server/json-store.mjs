import fs from 'node:fs';
import path from 'node:path';

export function createJsonStore({
  filePath,
  logTag = 'store',
  createDefault,
  sanitize,
  clone = (v) => structuredClone(v),
}) {
  let data = createDefault();
  let lastKnownMtimeMs = 0;
  let lastKnownSize = -1;
  let version = 0;

  function readFromDisk() {
    if (!filePath) return null;
    try {
      const stat = fs.statSync(filePath);
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const clean = sanitize(parsed);
      lastKnownMtimeMs = stat.mtimeMs;
      lastKnownSize = stat.size;
      return clean;
    } catch {
      return null;
    }
  }

  function sync() {
    if (!filePath) return false;
    try {
      const stat = fs.statSync(filePath);
      if (stat.mtimeMs !== lastKnownMtimeMs || stat.size !== lastKnownSize) {
        const disk = readFromDisk();
        if (disk) {
          data = disk;
          version += 1;
          return true;
        }
      }
    } catch (err) {
      if (err.code === 'ENOENT' && lastKnownSize >= 0) {
        data = createDefault();
        lastKnownMtimeMs = 0;
        lastKnownSize = -1;
        version += 1;
        return true;
      }
    }
    return false;
  }

  const retrySleep = (ms) => {
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    } catch {
      // Ignore if SharedArrayBuffer is unavailable.
    }
  };

  function acquireFileLock() {
    if (!filePath) return null;
    const lockPath = `${filePath}.lock`;
    const dir = path.dirname(filePath);
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      return null;
    }
    const deadline = Date.now() + 1500;
    const staleMs = 5000;
    while (true) {
      try {
        const fd = fs.openSync(lockPath, 'wx');
        try {
          fs.writeSync(fd, `${process.pid}:${Date.now()}`);
        } finally {
          fs.closeSync(fd);
        }
        return lockPath;
      } catch (err) {
        if (err.code !== 'EEXIST') return null;
        try {
          const st = fs.statSync(lockPath);
          if (Date.now() - st.mtimeMs > staleMs) {
            try {
              fs.unlinkSync(lockPath);
            } catch {
              // Another process may have already removed the stale lock.
            }
            continue;
          }
        } catch {
          // Lock disappeared between EEXIST and stat; retry immediately.
          continue;
        }
        if (Date.now() >= deadline) {
          return null;
        }
        retrySleep(12 + Math.floor(Math.random() * 14));
      }
    }
  }

  function releaseFileLock(lockPath) {
    if (!lockPath) return;
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // Ignore cleanup failure.
    }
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
      const stat = fs.statSync(tmpFile);
      for (let attempt = 0; ; attempt += 1) {
        try {
          fs.renameSync(tmpFile, filePath);
          break;
        } catch (err) {
          if (attempt >= 2 || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
          retrySleep(15 * (attempt + 1));
        }
      }
      lastKnownMtimeMs = stat.mtimeMs;
      lastKnownSize = stat.size;
    } catch (err) {
      throw new Error('[win-explorer:' + logTag + '] Failed to persist ' + filePath + ': ' + err.message, { cause: err });
    } finally {
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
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
    const lockPath = acquireFileLock();
    try {
      sync();
      const draft = clone(data);
      const changed = updater(draft);
      if (changed === false) return { changed: false, data };
      const next = sanitize(draft);
      saveAtomic(next);
      data = next;
      version += 1;
      return { changed: true, data };
    } finally {
      releaseFileLock(lockPath);
    }
  }

  const initial = readFromDisk();
  if (initial) data = initial;

  return {
    getData,
    getVersion,
    mutate,
    sync,
  };
}
