import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createJsonStore } from '../server/json-store.mjs';
import { createStateStore } from '../server/state.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'win-explorer-state-'));
}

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
