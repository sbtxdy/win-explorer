import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createJsonStore } from '../server/json-store.mjs';
import { createStateStore } from '../server/state.mjs';
import { makeTempDir } from './helpers/fixtures.mjs';

test('createStateStore persists atomically and skips redundant lastPath writes', () => {
  const dir = makeTempDir();
  try {
    const stateFile = path.join(dir, 'state.json');
    const store = createStateStore(stateFile);

    assert.equal(store.setLastPath(dir), true);
    const v1 = store.getVersion();
    assert.equal(store.setLastPath(dir), false);
    assert.equal(store.getVersion(), v1);

    const reloaded = createStateStore(stateFile);
    assert.equal(reloaded.getState().lastPath.toLowerCase(), dir.toLowerCase());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createStateStore caps recentDirs at 5 and syncs external file changes including same-ms size changes', async () => {
  const dir = makeTempDir();
  try {
    const stateFile = path.join(dir, 'state.json');
    const subdirs = [];
    for (let i = 0; i < 7; i += 1) {
      const sub = path.join(dir, `d${i}`);
      fs.mkdirSync(sub);
      subdirs.push(sub);
    }

    const storeA = createStateStore(stateFile);
    for (const sub of subdirs) {
      await storeA.recordRecentDir(sub);
    }
    assert.equal(storeA.getState().recentDirs.length, 5);
    assert.equal(storeA.getState().recentDirs[0].toLowerCase(), subdirs[6].toLowerCase());

    // Simulate external writer keeping the exact same mtime but changing content size.
    const prevStat = fs.statSync(stateFile);
    const external = { ...storeA.getState(), showHidden: true, pinnedPaths: [subdirs[0], subdirs[1]] };
    fs.writeFileSync(stateFile, JSON.stringify(external, null, 2), 'utf8');
    fs.utimesSync(stateFile, prevStat.atime, prevStat.mtime);

    assert.equal(storeA.getState().showHidden, true);
    assert.equal(storeA.getState().pinnedPaths.length, 2);

    // Regression: setLastPath / recordRecentDir must sync external changes before early-return.
    storeA.setLastPath(subdirs[0]);
    const externalOther = { ...storeA.getState(), lastPath: subdirs[1], recentDirs: [subdirs[1]] };
    fs.writeFileSync(stateFile, JSON.stringify(externalOther, null, 2), 'utf8');
    const future2 = new Date(Date.now() + 10000);
    fs.utimesSync(stateFile, future2, future2);

    assert.equal(storeA.setLastPath(subdirs[0]), true);
    assert.equal(storeA.getState().lastPath.toLowerCase(), subdirs[0].toLowerCase());
    assert.equal(await storeA.recordRecentDir(subdirs[6]), true);
    assert.equal(storeA.getState().recentDirs[0].toLowerCase(), subdirs[6].toLowerCase());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createStateStore recovers gracefully from corrupt JSON and strips unknown legacy keys', () => {
  const dir = makeTempDir();
  try {
    const stateFile = path.join(dir, 'state.json');
    fs.writeFileSync(stateFile, '{not valid json', 'utf8');
    const store = createStateStore(stateFile);
    assert.equal(store.getState().showHidden, false);
    assert.deepEqual(store.getState().pinnedPaths, []);

    fs.writeFileSync(
      stateFile,
      JSON.stringify({ showHidden: true, obsoleteField: 'should-be-dropped' }),
      'utf8'
    );
    const cleaned = createStateStore(stateFile);
    assert.equal(cleaned.getState().showHidden, true);
    assert.equal('obsoleteField' in cleaned.getState(), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('version sees external deletion and failed writes leave the last committed state', () => {
  const dir = makeTempDir();
  try {
    const file = path.join(dir, 'state.json');
    const store = createStateStore(file);
    store.mutate((draft) => { draft.showHidden = true; });
    const written = store.getVersion();
    fs.unlinkSync(file);
    assert.equal(store.getVersion(), written + 1);
    assert.equal(store.getState().showHidden, false);
    fs.mkdirSync(file);
    const beforeFailure = store.getVersion();
    assert.throws(() => store.mutate((draft) => { draft.showHidden = true; }));
    assert.equal(store.getVersion(), beforeFailure);
    assert.equal(store.getState().showHidden, false);
    assert.deepEqual(fs.readdirSync(dir), ['state.json']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('json-store reclaims legacy dead-PID lock cleanly and never deletes another holder live lock on release', () => {
  const dir = makeTempDir();
  try {
    const file = path.join(dir, 'state.json');
    const lockPath = `${file}.lock`;
    // 1) Legacy pid:ts dead-PID lock format is still recognized and reclaimed atomically.
    fs.writeFileSync(lockPath, '99999999:1700000000000', 'utf8');
    const store = createStateStore(file);
    store.mutate((draft) => {
      draft.showHidden = true;
    });
    assert.equal(store.getState().showHidden, true);
    assert.deepEqual(fs.readdirSync(dir), ['state.json']);

    // 2) If another process reclaims and owns .lock while holder A is inside mutate(), A must not delete B's live lock.
    const otherToken = `${process.pid}:${Date.now()}:deadbeef1234`;
    store.mutate((draft) => {
      assert.equal(fs.existsSync(lockPath), true);
      const originalToken = fs.readFileSync(lockPath, 'utf8').trim();
      assert.match(originalToken, /^\d+:\d+:[0-9a-f]{12}$/);
      assert.notEqual(originalToken, otherToken);
      fs.writeFileSync(lockPath, otherToken, 'utf8');
      draft.showHidden = false;
    });
    assert.equal(fs.existsSync(lockPath), true, 'releaseFileLock must preserve another owner token');
    assert.equal(fs.readFileSync(lockPath, 'utf8').trim(), otherToken);
    fs.unlinkSync(lockPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('json-store retries transient EBUSY/EPERM errors during lock release and stale reclaim cleanup', (t) => {
  const dir = makeTempDir();
  try {
    const file = path.join(dir, 'state.json');
    const lockPath = `${file}.lock`;
    const reclaimPath = `${lockPath}.reclaim`;

    // Seed a dead-PID lock so mutate() exercises both tryReclaimStaleLock cleanup and releaseFileLock.
    fs.writeFileSync(lockPath, '99999999:1700000000000', 'utf8');

    const origReadFileSync = fs.readFileSync;
    const origUnlinkSync = fs.unlinkSync;
    let lockReadFailures = 0;
    let lockUnlinkFailures = 0;
    let reclaimUnlinkFailures = 0;

    t.mock.method(fs, 'readFileSync', (target, ...rest) => {
      if (String(target) === lockPath && lockReadFailures < 1) {
        const content = origReadFileSync(target, ...rest);
        if (String(content).startsWith(`${process.pid}:`)) {
          lockReadFailures += 1;
          throw Object.assign(new Error('transient lock read EBUSY'), { code: 'EBUSY' });
        }
        return content;
      }
      return origReadFileSync(target, ...rest);
    });
    t.mock.method(fs, 'unlinkSync', (target, ...rest) => {
      const s = String(target);
      if (s === reclaimPath && reclaimUnlinkFailures < 2) {
        reclaimUnlinkFailures += 1;
        throw Object.assign(new Error('transient reclaim EPERM'), { code: 'EPERM' });
      }
      if (s === lockPath && lockUnlinkFailures < 2) {
        lockUnlinkFailures += 1;
        throw Object.assign(new Error('transient lock unlink EBUSY'), { code: 'EBUSY' });
      }
      return origUnlinkSync(target, ...rest);
    });

    const store = createStateStore(file);
    store.mutate((draft) => {
      draft.showHidden = true;
    });
    assert.equal(reclaimUnlinkFailures, 2);
    assert.equal(lockReadFailures, 1);
    assert.equal(lockUnlinkFailures, 2);
    assert.equal(fs.existsSync(lockPath), false, 'live lock must be cleanly removed after transient EBUSY/EPERM');
    assert.equal(fs.existsSync(reclaimPath), false, 'reclaim lock must be cleanly removed after transient EPERM');
    assert.deepEqual(fs.readdirSync(dir), ['state.json']);

    // Follow-up mutate must acquire lock immediately without stale-lock stall.
    store.mutate((draft) => {
      draft.showHidden = false;
    });
    assert.equal(store.getState().showHidden, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('json-store acquireFileLock bounds transient EPERM/EBUSY lock-stat errors within lockTimeoutMs without spinning', (t) => {
  const dir = makeTempDir();
  try {
    const file = path.join(dir, 'state.json');
    const lockPath = `${file}.lock`;
    fs.writeFileSync(lockPath, `${process.pid}:${Date.now()}:held`, 'utf8');

    const origStatSync = fs.statSync;
    let statCalls = 0;
    let injectedCode = 'EPERM';
    t.mock.method(fs, 'statSync', (target, ...rest) => {
      if (String(target) === lockPath) {
        statCalls += 1;
        throw Object.assign(new Error(`injected ${injectedCode}`), { code: injectedCode });
      }
      return origStatSync(target, ...rest);
    });

    const store = createJsonStore({
      filePath: file,
      logTag: 'lock-test',
      createDefault: () => ({ count: 0 }),
      sanitize: (v) => v,
      lockTimeoutMs: 60,
      staleLockMs: 5000,
    });

    // 1) Transient EPERM on lock stat must back off and time out cleanly within lockTimeoutMs (no CPU spin).
    const started = Date.now();
    assert.throws(
      () => store.mutate((d) => { d.count += 1; }),
      /Timed out acquiring lock.*\(EPERM\)/
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1000, `expected bounded timeout, took ${elapsed}ms`);
    assert.ok(statCalls >= 1 && statCalls <= 15, `expected bounded backoff retries, got ${statCalls} statSync calls`);

    // 2) Non-transient fatal error on lock stat must fail immediately without waiting for lockTimeoutMs.
    statCalls = 0;
    injectedCode = 'EIO';
    assert.throws(
      () => store.mutate((d) => { d.count += 1; }),
      /Failed to inspect lock/
    );
    assert.equal(statCalls, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('json-store reclaims stale lock files and always removes lock after mutate', () => {
  const dir = makeTempDir();
  try {
    const filePath = path.join(dir, 'store.json');
    const lockPath = `${filePath}.lock`;
    fs.writeFileSync(lockPath, '99999:0', 'utf8');
    const staleDate = new Date(Date.now() - 20_000);
    fs.utimesSync(lockPath, staleDate, staleDate);

    const store = createJsonStore({
      filePath,
      createDefault: () => ({ count: 0 }),
      sanitize: (v) => ({ count: Number(v?.count) || 0 }),
    });
    const res = store.mutate((draft) => {
      draft.count = 42;
      return true;
    });
    assert.equal(res.changed, true);
    assert.equal(store.getData().count, 42);
    assert.equal(fs.existsSync(lockPath), false, 'lock file must be removed after mutate');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('json-store fails closed on live lock timeout, reclaims dead-PID lock promptly, retries EBUSY, and detects same-size same-mtime replacement', (t) => {
  const dir = makeTempDir();
  try {
    const filePath = path.join(dir, 'store.json');
    const lockPath = `${filePath}.lock`;
    const store = createJsonStore({
      filePath,
      createDefault: () => ({ count: 0 }),
      sanitize: (v) => ({ count: Number(v?.count) || 0 }),
      lockTimeoutMs: 90,
      staleLockMs: 5000,
    });
    store.mutate((draft) => {
      draft.count = 1;
      return true;
    });

    // 1) Active lock owned by a live PID must fail closed instead of writing without a lock.
    fs.writeFileSync(lockPath, `${process.pid}:${Date.now()}`, 'utf8');
    assert.throws(
      () => store.mutate((draft) => { draft.count = 99; return true; }),
      /Timed out acquiring lock/
    );
    assert.equal(JSON.parse(fs.readFileSync(filePath, 'utf8')).count, 1);
    assert.equal(store.getData().count, 1);
    fs.unlinkSync(lockPath);

    // 2) Fresh lock owned by a dead PID must be reclaimed immediately without waiting for staleLockMs.
    const deadPid = [2147483000, 999999, 888888].find((pid) => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (err) {
        return err?.code === 'ESRCH';
      }
    });
    assert.ok(deadPid, 'expected at least one unused PID for dead-lock test');
    fs.writeFileSync(lockPath, `${deadPid}:${Date.now()}`, 'utf8');
    const started = Date.now();
    store.mutate((draft) => {
      draft.count = 2;
      return true;
    });
    assert.ok(Date.now() - started < 500, 'dead-PID lock should be reclaimed immediately');
    assert.equal(store.getData().count, 2);
    assert.equal(fs.existsSync(lockPath), false);

    // 3) Atomic replacement preserving exact byte size & mtime (different ino) must be detected by sync().
    const prevStat = fs.statSync(filePath);
    const tmpSwap = path.join(dir, 'swap.tmp');
    const sameLenPayload = JSON.stringify({ count: 3 }, null, 2);
    assert.equal(Buffer.byteLength(sameLenPayload, 'utf8'), prevStat.size);
    fs.writeFileSync(tmpSwap, sameLenPayload, 'utf8');
    fs.utimesSync(tmpSwap, prevStat.atime, prevStat.mtime);
    fs.renameSync(tmpSwap, filePath);
    assert.equal(store.getData().count, 3);

    // 4) Transient EBUSY on readFileSync retries; persistent EBUSY fails closed inside mutate().
    const origReadFileSync = fs.readFileSync;
    let remainingBusy = 2;
    let failAllBusy = false;
    t.mock.method(fs, 'readFileSync', (target, ...rest) => {
      if (String(target) === filePath) {
        if (failAllBusy || remainingBusy > 0) {
          remainingBusy -= 1;
          throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
        }
      }
      return origReadFileSync(target, ...rest);
    });
    fs.writeFileSync(filePath, JSON.stringify({ count: 4 }, null, 2), 'utf8');
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(filePath, future, future);
    assert.equal(store.getData().count, 4);

    fs.writeFileSync(filePath, JSON.stringify({ count: 5 }, null, 2), 'utf8');
    const future2 = new Date(Date.now() + 4000);
    fs.utimesSync(filePath, future2, future2);
    failAllBusy = true;
    assert.throws(
      () => store.mutate((draft) => { draft.count = 6; return true; }),
      /Failed to read/
    );
    failAllBusy = false;
    assert.equal(JSON.parse(origReadFileSync(filePath, 'utf8')).count, 5, 'disk state must not be clobbered on read error');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
