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

  function saveAtomic(nextData) {
    if (!filePath) return;
    const payload = JSON.stringify(nextData, null, 2);
    const dir = path.dirname(filePath);
    const tmpFile = path.join(
      dir,
      `${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
    );
    const retrySleep = (ms) => {
      try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      } catch {
        // Ignore if SharedArrayBuffer is unavailable.
      }
    };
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
    sync();
    const draft = clone(data);
    const changed = updater(draft);
    if (changed === false) return { changed: false, data };
    const next = sanitize(draft);
    saveAtomic(next);
    data = next;
    version += 1;
    return { changed: true, data };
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
