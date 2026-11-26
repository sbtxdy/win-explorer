import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
