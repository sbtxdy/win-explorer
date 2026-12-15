import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createJsonStore } from '../server/json-store.mjs';
import {
  DEFAULT_PREVIEW_PANE_WIDTH,
  MAX_PREVIEW_PANE_WIDTH,
  MAX_RECENT_DIRS,
  MIN_PREVIEW_PANE_WIDTH,
  VALID_BROWSER_VIEW_MODES,
  clampPreviewPaneWidth,
  createStateStore,
} from '../server/state.mjs';
import { useTempDir } from './helpers/fixtures.mjs';

test('createStateStore persists atomically and skips redundant lastPath writes', (t) => {
  const dir = useTempDir(t);
  const stateFile = path.join(dir, 'state.json');
  const store = createStateStore(stateFile);

  assert.equal(store.setLastPath(dir), true);
  const v1 = store.getVersion();
  assert.equal(store.setLastPath(dir), false);
  assert.equal(store.getVersion(), v1);

  const reloaded = createStateStore(stateFile);
  assert.equal(reloaded.getState().lastPath.toLowerCase(), dir.toLowerCase());
});

test('createStateStore caps recentDirs at 12 and syncs external file changes including same-ms size changes', async (t) => {
  assert.equal(MAX_RECENT_DIRS, 12);
  const dir = useTempDir(t);
  const stateFile = path.join(dir, 'state.json');
  const subdirs = [];
  for (let i = 0; i < 14; i += 1) {
    const sub = path.join(dir, `d${i}`);
    fs.mkdirSync(sub);
    subdirs.push(sub);
  }

  const storeA = createStateStore(stateFile);
  for (const sub of subdirs) {
    await storeA.recordRecentDir(sub);
  }
  assert.equal(storeA.getState().recentDirs.length, 12);
  assert.equal(storeA.getState().recentDirs[0].toLowerCase(), subdirs[13].toLowerCase());
  assert.equal(storeA.getState().recentDirs[11].toLowerCase(), subdirs[2].toLowerCase());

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
  assert.equal(await storeA.recordRecentDir(subdirs[13]), true);
  assert.equal(storeA.getState().recentDirs[0].toLowerCase(), subdirs[13].toLowerCase());
});

test('createStateStore recovers gracefully from corrupt JSON and strips unknown legacy keys', (t) => {
  const dir = useTempDir(t);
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
});

test('version sees external deletion and failed writes leave the last committed state', (t) => {
  const dir = useTempDir(t);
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
});

test('json-store reclaims legacy dead-PID lock cleanly and never deletes another holder live lock on release', (t) => {
  const dir = useTempDir(t);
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
});

test('json-store retries transient EBUSY/EPERM errors during lock release and stale reclaim cleanup', (t) => {
  const dir = useTempDir(t);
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
});

test('json-store acquireFileLock bounds transient EPERM/EBUSY lock-stat errors within lockTimeoutMs without spinning', (t) => {
  const dir = useTempDir(t);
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
});

test('json-store reclaims stale lock files and always removes lock after mutate', (t) => {
  const dir = useTempDir(t);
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
});

test('json-store fails closed on live lock timeout, reclaims dead-PID lock promptly, retries EBUSY, and detects same-size same-mtime replacement', (t) => {
  const dir = useTempDir(t);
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
});

test('json-store backs up malformed/non-object JSON before overwrite, tolerates UTF-8 BOM, and caps backup retention', (t) => {
  const corruptCases = [
    { name: 'truncated-json', raw: '{"showHidden": true, "pinnedPaths": ["D:\\\\a"' },
    { name: 'empty-file', raw: '' },
    { name: 'json-array', raw: '["unexpected", "array"]' },
    { name: 'json-null', raw: 'null' },
    { name: 'json-primitive', raw: '42' },
  ];

  for (const tc of corruptCases) {
    const dir = useTempDir(t);
    const stateFile = path.join(dir, 'state.json');
    fs.writeFileSync(stateFile, tc.raw, 'utf8');

    const store = createStateStore(stateFile);
    assert.equal(store.getState().showHidden, false, `${tc.name}: read falls back to default`);
    assert.deepEqual(
      fs.readdirSync(dir).filter((f) => f.includes('.corrupt.')),
      [],
      `${tc.name}: read-only access must not create backup files`
    );

    // No-op mutate must leave original corrupt file untouched without creating stray backups.
    store.mutate(() => false);
    assert.equal(fs.readFileSync(stateFile, 'utf8'), tc.raw, `${tc.name}: no-op mutate must not overwrite disk`);
    assert.deepEqual(
      fs.readdirSync(dir).filter((f) => f.includes('.corrupt.')),
      [],
      `${tc.name}: no-op mutate must not create backups`
    );

    // First real write preserves exact corrupt bytes into a .corrupt backup before overwriting.
    store.mutate((draft) => {
      draft.showHidden = true;
      return true;
    });
    const backupsAfterFirstWrite = fs.readdirSync(dir).filter((f) => f.startsWith('state.json.corrupt.'));
    assert.equal(backupsAfterFirstWrite.length, 1, `${tc.name}: expected 1 corrupt backup`);
    assert.equal(
      fs.readFileSync(path.join(dir, backupsAfterFirstWrite[0]), 'utf8'),
      tc.raw,
      `${tc.name}: backup must match exact original corrupt bytes`
    );
    assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).showHidden, true);

    // Subsequent valid write must not produce another backup.
    store.mutate((draft) => {
      draft.showHidden = false;
      return true;
    });
    assert.equal(
      fs.readdirSync(dir).filter((f) => f.startsWith('state.json.corrupt.')).length,
      1,
      `${tc.name}: subsequent valid writes must not create extra backups`
    );
  }

  // Mid-session external corruption preserves in-memory state AND backs up corrupt disk bytes.
  const midDir = useTempDir(t);
  const pinnedSub = path.join(midDir, 'fav');
  fs.mkdirSync(pinnedSub);
  const midFile = path.join(midDir, 'state.json');
  const midStore = createStateStore(midFile);
  midStore.mutate((draft) => {
    draft.pinnedPaths = [pinnedSub];
    return true;
  });
  const brokenHandEdit = '{"pinnedPaths": ["D:\\\\fav",]}';
  fs.writeFileSync(midFile, brokenHandEdit, 'utf8');
  const future = new Date(Date.now() + 3000);
  fs.utimesSync(midFile, future, future);

  midStore.mutate((draft) => {
    draft.showHidden = true;
    return true;
  });
  const midBackups = fs.readdirSync(midDir).filter((f) => f.startsWith('state.json.corrupt.'));
  assert.equal(midBackups.length, 1);
  assert.equal(fs.readFileSync(path.join(midDir, midBackups[0]), 'utf8'), brokenHandEdit);
  assert.equal(midStore.getState().pinnedPaths.length, 1, 'valid in-memory state must survive mid-session disk corruption');
  assert.equal(midStore.getState().showHidden, true);

  // Valid UTF-8 BOM JSON (e.g., Windows Notepad / PowerShell 5.1 Set-Content -Encoding UTF8) loads cleanly.
  const bomDir = useTempDir(t);
  const bomFile = path.join(bomDir, 'state.json');
  fs.writeFileSync(bomFile, '\ufeff' + JSON.stringify({ showHidden: true, diffWrap: false }), 'utf8');
  const bomStore = createStateStore(bomFile);
  assert.equal(bomStore.getState().showHidden, true);
  assert.equal(bomStore.getState().diffWrap, false);
  bomStore.mutate((draft) => {
    draft.diffWrap = true;
    return true;
  });
  assert.deepEqual(
    fs.readdirSync(bomDir).filter((f) => f.includes('.corrupt.')),
    [],
    'valid UTF-8 BOM JSON must not trigger corrupt backup'
  );

  // Backup retention cap prunes oldest backups when repeated corruption happens.
  const capDir = useTempDir(t);
  const capFile = path.join(capDir, 'cap.json');
  const capStore = createJsonStore({
    filePath: capFile,
    logTag: 'cap-test',
    createDefault: () => ({ n: 0 }),
    sanitize: (d) => ({ n: Number(d?.n) || 0 }),
    maxCorruptBackups: 3,
  });
  for (let i = 1; i <= 5; i += 1) {
    fs.writeFileSync(capFile, `{broken-${i}`, 'utf8');
    const ts = new Date(Date.now() + i * 5000);
    fs.utimesSync(capFile, ts, ts);
    capStore.mutate((draft) => {
      draft.n = i;
      return true;
    });
  }
  const retained = fs.readdirSync(capDir).filter((f) => f.startsWith('cap.json.corrupt.'));
  assert.equal(retained.length, 3, 'corrupt backups must be capped at maxCorruptBackups');

  // Fresh backup of a corrupt file carrying an older source mtime must never be immediately pruned away.
  const ancientPayload = '{ancient-corrupt-payload';
  fs.writeFileSync(capFile, ancientPayload, 'utf8');
  const ancientTime = new Date(Date.now() - 24 * 3600 * 1000);
  fs.utimesSync(capFile, ancientTime, ancientTime);
  capStore.mutate((draft) => {
    draft.n = 99;
    return true;
  });
  const retainedAfterAncient = fs.readdirSync(capDir).filter((f) => f.startsWith('cap.json.corrupt.'));
  assert.equal(retainedAfterAncient.length, 3);
  assert.ok(
    retainedAfterAncient.some((f) => fs.readFileSync(path.join(capDir, f), 'utf8') === ancientPayload),
    'latest corrupt backup must survive pruning even when source file carried an older mtime'
  );
});

test('json-store mutateAsync serializes concurrent writes, syncs external edits, and reclaims dead-PID locks asynchronously', async (t) => {
  const dir = useTempDir(t);
  const filePath = path.join(dir, 'async-store.json');
  const lockPath = `${filePath}.lock`;
  const store = createJsonStore({
    filePath,
    logTag: 'async-test',
    createDefault: () => ({ count: 0, order: [], external: '' }),
    sanitize: (v) => ({
      count: Number(v?.count) || 0,
      order: Array.isArray(v?.order) ? v.order.map(String) : [],
      external: typeof v?.external === 'string' ? v.external : '',
    }),
    lockTimeoutMs: 500,
    staleLockMs: 5000,
  });

  // 1) Concurrent mutateAsync calls queue serially in FIFO order with no lost updates.
  const results = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      store.mutateAsync(async (draft) => {
        await new Promise((r) => setTimeout(r, i % 2 === 0 ? 12 : 4));
        draft.count += 1;
        draft.order.push(`op-${i}`);
        return true;
      })
    )
  );
  assert.equal(results.every((r) => r.changed === true), true);
  assert.equal(store.getData().count, 6);
  assert.deepEqual(store.getData().order, ['op-0', 'op-1', 'op-2', 'op-3', 'op-4', 'op-5']);
  assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')).order, ['op-0', 'op-1', 'op-2', 'op-3', 'op-4', 'op-5']);
  assert.equal(fs.existsSync(lockPath), false);

  // 2) External disk modification is synced before mutateAsync updater runs.
  const externalPayload = { ...store.getData(), external: 'from-other-process' };
  fs.writeFileSync(filePath, JSON.stringify(externalPayload, null, 2), 'utf8');
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(filePath, future, future);

  const syncedRes = await store.mutateAsync((draft) => {
    draft.count += 10;
    return true;
  });
  assert.equal(syncedRes.changed, true);
  assert.equal(syncedRes.data.external, 'from-other-process');
  assert.equal(syncedRes.data.count, 16);

  // 3) Dead-PID lock is reclaimed asynchronously without waiting for staleLockMs.
  const deadPid = [2147483000, 999999, 888888].find((pid) => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (err) {
      return err?.code === 'ESRCH';
    }
  });
  assert.ok(deadPid, 'expected an unused PID for async dead-lock test');
  fs.writeFileSync(lockPath, `${deadPid}:${Date.now()}:abcdef123456`, 'utf8');
  const started = Date.now();
  const reclaimed = await store.mutateAsync((draft) => {
    draft.count += 1;
    return true;
  });
  assert.ok(Date.now() - started < 500, 'dead-PID lock must be reclaimed promptly in mutateAsync');
  assert.equal(reclaimed.data.count, 17);
  assert.equal(fs.existsSync(lockPath), false);

  // 4) stateStore.mutateAsync and setLastPathAsync return expected data / changed values.
  const stateFile = path.join(dir, 'state.json');
  const stateStore = createStateStore(stateFile);
  const updatedState = await stateStore.mutateAsync((draft) => {
    draft.showHidden = true;
    return true;
  });
  assert.equal(updatedState.showHidden, true);
  assert.equal(await stateStore.setLastPathAsync(dir), true);
  assert.equal(await stateStore.setLastPathAsync(dir), false);
  assert.equal(stateStore.getState().lastPath.toLowerCase(), dir.toLowerCase());
});

test('json-store mutateAsync does not block the event loop while waiting on lock and fast-fails sync mutate while asyncLockHeld', async (t) => {
  const dir = useTempDir(t);
  const filePath = path.join(dir, 'nonblocking.json');
  const lockPath = `${filePath}.lock`;
  const store = createJsonStore({
    filePath,
    logTag: 'nonblock-test',
    createDefault: () => ({ count: 0 }),
    sanitize: (v) => ({ count: Number(v?.count) || 0 }),
    lockTimeoutMs: 800,
    staleLockMs: 5000,
  });

  // 1) While mutateAsync waits on a live external lock, timers keep firing (no Atomics.wait stall)
  //    and releasing the lock from a timer lets mutateAsync complete cleanly.
  fs.writeFileSync(lockPath, `${process.pid}:${Date.now()}:abcdef012345`, 'utf8');
  let ticksDuringWait = 0;
  const interval = setInterval(() => {
    ticksDuringWait += 1;
  }, 10);
  const releaseTimer = setTimeout(() => {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // Already removed.
    }
  }, 55);
  try {
    const res = await store.mutateAsync((draft) => {
      draft.count = 1;
      return true;
    });
    assert.equal(res.changed, true);
    assert.equal(res.data.count, 1);
    assert.ok(ticksDuringWait >= 2, `expected event-loop timers to keep firing while waiting on lock, got ${ticksDuringWait}`);
  } finally {
    clearInterval(interval);
    clearTimeout(releaseTimer);
  }

  // 2) Calling synchronous mutate() while mutateAsync() holds the lock must fast-fail immediately without deadlocking.
  let notifyEntered;
  let releaseUpdater;
  const entered = new Promise((resolve) => { notifyEntered = resolve; });
  const gate = new Promise((resolve) => { releaseUpdater = resolve; });

  const asyncWrite = store.mutateAsync(async (draft) => {
    notifyEntered();
    await gate;
    draft.count = 2;
    return true;
  });

  await entered;
  const startedFastFail = Date.now();
  assert.throws(
    () => store.mutate((draft) => { draft.count = 99; return true; }),
    /mutateAsync/
  );
  assert.ok(Date.now() - startedFastFail < 150, 'sync mutate() must fast-fail instead of spinning to lockTimeoutMs');

  // Another store instance targeting the same file in the same process also fast-fails instead of deadlocking.
  const peerStore = createJsonStore({
    filePath,
    logTag: 'peer-test',
    createDefault: () => ({ count: 0 }),
    sanitize: (v) => ({ count: Number(v?.count) || 0 }),
    lockTimeoutMs: 800,
    staleLockMs: 5000,
  });
  const peerStarted = Date.now();
  assert.throws(
    () => peerStore.mutate((draft) => { draft.count = 88; return true; }),
    /mutateAsync/
  );
  assert.ok(Date.now() - peerStarted < 150);

  releaseUpdater();
  const finished = await asyncWrite;
  assert.equal(finished.data.count, 2);

  // After mutateAsync releases the lock, synchronous mutate() works normally again.
  const afterSync = store.mutate((draft) => {
    draft.count = 3;
    return true;
  });
  assert.equal(afterSync.data.count, 3);
  assert.equal(fs.existsSync(lockPath), false);
});

test('state store defaults, clamps, persists, and backward-compatibly migrates v4 view/preview prefs', (t) => {
  assert.deepEqual([...VALID_BROWSER_VIEW_MODES].sort(), ['grid', 'list']);
  assert.equal(MIN_PREVIEW_PANE_WIDTH, 260);
  assert.equal(MAX_PREVIEW_PANE_WIDTH, 720);
  assert.equal(DEFAULT_PREVIEW_PANE_WIDTH, 380);

  // clampPreviewPaneWidth bounds finite numbers and falls back to 380 for non-finite/non-number inputs.
  assert.equal(clampPreviewPaneWidth(100), 260);
  assert.equal(clampPreviewPaneWidth(260), 260);
  assert.equal(clampPreviewPaneWidth(412.6), 413);
  assert.equal(clampPreviewPaneWidth(720), 720);
  assert.equal(clampPreviewPaneWidth(999), 720);
  for (const invalid of [NaN, Infinity, -Infinity, '400', null, undefined, {}, true]) {
    assert.equal(clampPreviewPaneWidth(invalid), 380);
  }

  const dir = useTempDir(t);
  const stateFile = path.join(dir, 'state.json');

  // Fresh store exposes all 4 new default preferences.
  const fresh = createStateStore(stateFile);
  assert.equal(fresh.getState().groupByDir, false);
  assert.equal(fresh.getState().browserViewMode, 'list');
  assert.equal(fresh.getState().previewPaneOpen, true);
  assert.equal(fresh.getState().previewPaneWidth, 380);

  // Legacy state.json without the 4 new keys loads backward-compatibly with safe defaults.
  fs.writeFileSync(
    stateFile,
    JSON.stringify({ showHidden: true, sortBy: 'mtime', diffWrap: false }),
    'utf8'
  );
  const migrated = createStateStore(stateFile);
  assert.equal(migrated.getState().showHidden, true);
  assert.equal(migrated.getState().sortBy, 'mtime');
  assert.equal(migrated.getState().diffWrap, false);
  assert.equal(migrated.getState().groupByDir, false);
  assert.equal(migrated.getState().browserViewMode, 'list');
  assert.equal(migrated.getState().previewPaneOpen, true);
  assert.equal(migrated.getState().previewPaneWidth, 380);

  // Persist valid updates and reload from disk.
  migrated.mutate((draft) => {
    draft.groupByDir = true;
    draft.browserViewMode = 'grid';
    draft.previewPaneOpen = false;
    draft.previewPaneWidth = 512;
    return true;
  });
  const reloaded = createStateStore(stateFile);
  assert.equal(reloaded.getState().groupByDir, true);
  assert.equal(reloaded.getState().browserViewMode, 'grid');
  assert.equal(reloaded.getState().previewPaneOpen, false);
  assert.equal(reloaded.getState().previewPaneWidth, 512);

  // Out-of-range or invalid on-disk values are sanitized cleanly on load.
  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      groupByDir: 1,
      browserViewMode: 'columns',
      previewPaneOpen: 'yes',
      previewPaneWidth: 9999,
    }),
    'utf8'
  );
  const sanitized = createStateStore(stateFile);
  assert.equal(sanitized.getState().groupByDir, true);
  assert.equal(sanitized.getState().browserViewMode, 'list');
  assert.equal(sanitized.getState().previewPaneOpen, true);
  assert.equal(sanitized.getState().previewPaneWidth, 720);

  fs.writeFileSync(stateFile, JSON.stringify({ previewPaneWidth: 'not-a-number' }), 'utf8');
  assert.equal(createStateStore(stateFile).getState().previewPaneWidth, 380);
});
