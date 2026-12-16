import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectRecentArtifacts } from '../server/artifacts.mjs';
import {
  createBrowserService,
  findDriveByPath,
  getDefaultPathCandidatesAsync,
  isRemoteOrNetworkPath,
  normalizeEntryLocation,
  readDefaultDirectory,
  readDirectoryEntries,
  resolveEntryListWithMeta,
  resolveExplicitPath,
  resolveUniquePathEntries,
} from '../server/fs-browse.mjs';
import { buildInlineItems, normalizeStatusBadge } from '../server/inline-card.mjs';
import { resetRemoteProbeState, samePath } from '../server/paths.mjs';
import { createStateStore } from '../server/state.mjs';
import { BROWSER_TOOLS, handleUpdateBrowserPrefs } from '../server/tools/browser-tools.mjs';
import { resolveBatchExistingPaths, resolveDrivesForPaths } from '../server/tools/common.mjs';
import { SHELL_TOOLS } from '../server/tools/shell-tools.mjs';
import { makeTempDir, useTempDir } from './helpers/fixtures.mjs';

test('resolveExplicitPath throws on missing path and highlights file path', async (t) => {
  const dir = useTempDir(t);
  const file = path.join(dir, 'hello.txt');
  fs.writeFileSync(file, 'hi', 'utf8');

  const resDir = await resolveExplicitPath(dir);
  assert.equal(samePath(resDir.dirPath, dir), true);
  assert.equal(resDir.highlightPath, null);

  const resFile = await resolveExplicitPath(file);
  assert.equal(samePath(resFile.dirPath, dir), true);
  assert.equal(samePath(resFile.highlightPath, file), true);

  await assert.rejects(() => resolveExplicitPath(path.join(dir, 'nope.txt')), /路径不存在/);
});

test('readDirectoryEntries filters hidden files, sorts directories first, and applies query', async (t) => {
  const dir = useTempDir(t);
  fs.mkdirSync(path.join(dir, 'z-folder'));
  fs.writeFileSync(path.join(dir, '.hidden'), 'x', 'utf8');
  fs.writeFileSync(path.join(dir, 'a.txt'), '12345', 'utf8');
  fs.writeFileSync(path.join(dir, 'b.md'), '1', 'utf8');

  const listing = await readDirectoryEntries(dir, { showHidden: false });
  assert.deepEqual(listing.entries.map((e) => e.name), ['z-folder', 'a.txt', 'b.md']);

  const withHidden = await readDirectoryEntries(dir, { showHidden: true });
  assert.ok(withHidden.entries.some((e) => e.name === '.hidden'));

  const filtered = await readDirectoryEntries(dir, { query: 'b.m' });
  assert.deepEqual(filtered.entries.map((e) => e.name), ['b.md']);
});

test('collectRecentArtifacts excludes .metadata.json and .resolved* snapshots by default', async (t) => {
  const brain = useTempDir(t);
  const conv = path.join(brain, 'conv-1234');
  fs.mkdirSync(conv);
  fs.writeFileSync(path.join(conv, 'plan.md'), '# Plan', 'utf8');
  fs.writeFileSync(path.join(conv, 'plan.md.metadata.json'), '{}', 'utf8');
  fs.writeFileSync(path.join(conv, 'plan.md.resolved'), '# Old', 'utf8');
  fs.writeFileSync(path.join(conv, 'plan.md.resolved.0'), '# Older', 'utf8');
  fs.mkdirSync(path.join(conv, '.system_generated'));
  fs.writeFileSync(path.join(conv, '.system_generated', 'log.txt'), 'secret', 'utf8');

  for (const name of ['node_modules', '__pycache__', '.git']) {
    fs.mkdirSync(path.join(conv, name));
    fs.writeFileSync(path.join(conv, name, 'noise.txt'), 'noise');
  }
  const clean = await collectRecentArtifacts({ brainDirOverride: brain, includeInternal: false });
  assert.deepEqual(clean.items.map((i) => i.name), ['plan.md']);

  const all = await collectRecentArtifacts({ brainDirOverride: brain, includeInternal: true });
  assert.ok(all.items.every((i) => i.name !== 'noise.txt'));
  assert.ok(all.items.every((i) => i.name !== 'log.txt'));
  assert.ok(all.items.some((i) => i.name === 'plan.md.resolved.0'));
  assert.ok(all.items.some((i) => i.name === 'plan.md.metadata.json'));
});

test('buildInlineItems supports rich items, dedupes before 200 cap, computes common sourceDir, and tracks parentExists', async (t) => {
  const dir = useTempDir(t);
  const subA = path.join(dir, 'server');
  const subB = path.join(dir, 'ui');
  fs.mkdirSync(subA);
  fs.mkdirSync(subB);
  const f1 = path.join(subA, 'a.mjs');
  const f2 = path.join(subB, 'b.js');
  const deleted = path.join(subA, 'gone.mjs');
  fs.writeFileSync(f1, 'a', 'utf8');
  fs.writeFileSync(f2, 'b', 'utf8');

  const card = await buildInlineItems({
    title: '本次改动',
    items: [
      { path: f1, status: 'added', note: '核心模块' },
      { path: f2, status: 'modified' },
      { path: deleted, status: 'deleted' },
    ],
    paths: [f1], // duplicate should be ignored
  });

  assert.equal(card.items.length, 3);
  assert.equal(samePath(card.sourceDir, dir), true);
  assert.deepEqual(card.items[0].status, { key: 'added', label: '新增' });
  assert.equal(card.items[0].note, '核心模块');
  assert.equal(card.items[2].exists, false);
  assert.equal(card.items[2].parentExists, true);
  assert.ok(card.items[0].relativePath.endsWith('a.mjs'));

  // Dedupe happens BEFORE 200 cap.
  const dupes = Array.from({ length: 210 }, () => f1).concat([f2]);
  const deduped = await buildInlineItems({ paths: dupes });
  assert.equal(deduped.items.length, 2);

  assert.deepEqual(normalizeStatusBadge('自定义标签'), { key: 'custom', label: '自定义标签' });

  // baseDir resolves relative paths and preserves repo-relative display even for nested single files.
  const withBase = await buildInlineItems({
    baseDir: dir,
    items: [{ path: 'server/a.mjs', status: 'modified' }],
  });
  assert.equal(samePath(withBase.sourceDir, dir), true);
  assert.equal(samePath(withBase.items[0].path, f1), true);
  assert.equal(withBase.items[0].relativePath.replace(/\\/g, '/'), 'server/a.mjs');

  // Non-empty blank-only paths must reject cleanly with an error instead of falling through to brain artifacts or rendering a ghost card; explicit empty paths: [] still returns an empty list.
  const blankOnly = await buildInlineItems({ paths: ['   ', ''] });
  assert.ok(typeof blankOnly.error === 'string' && blankOnly.error.length > 0);
  assert.equal(blankOnly.items, undefined);
  const emptyList = await buildInlineItems({ paths: [] });
  assert.equal(emptyList.items.length, 0);
});

test('collectRecentArtifacts reports true totalConversations and expands scan cap when searching', async (t) => {
  const brain = useTempDir(t);
  const now = Date.now();
  for (let i = 0; i < 25; i += 1) {
    const conv = path.join(brain, `conv-${String(i).padStart(2, '0')}`);
    fs.mkdirSync(conv);
    const fileName = i === 24 ? 'needle-oldest.md' : 'note.md';
    const filePath = path.join(conv, fileName);
    fs.writeFileSync(filePath, `# ${i}`, 'utf8');
    const ts = new Date(now - i * 60_000);
    fs.utimesSync(filePath, ts, ts);
    fs.utimesSync(conv, ts, ts);
  }
  const res = await collectRecentArtifacts({ brainDirOverride: brain });
  assert.equal(res.totalConversations, 25);
  assert.equal(res.items.length, 20);

  const oldest = path.join(brain, 'conv-24');
  const activeFile = path.join(oldest, 'needle-oldest.md');
  const future = new Date(now + 10000);
  fs.utimesSync(activeFile, future, future);
  const refreshed = await collectRecentArtifacts({ brainDirOverride: brain, forceRefresh: true });
  assert.ok(refreshed.items.some((item) => samePath(item.path, activeFile)));

  const searchRes = await collectRecentArtifacts({ brainDirOverride: brain, query: 'needle-oldest' });
  assert.equal(searchRes.items.length, 1);
  assert.equal(searchRes.items[0].name, 'needle-oldest.md');
});

test('isRemoteOrNetworkPath skips UNC and mapped network drives in default candidates', async () => {
  const drives = [
    { letter: 'C', path: 'C:\\', driveType: 'fixed' },
    { letter: 'Z', path: 'Z:\\', driveType: 'network' },
  ];
  assert.equal(isRemoteOrNetworkPath('\\\\fileserver\\share\\docs', drives), true);
  assert.equal(isRemoteOrNetworkPath('Z:\\team\\notes', drives), true);
  assert.equal(isRemoteOrNetworkPath('C:\\Users', drives), false);

  const candidates = await getDefaultPathCandidatesAsync(
    { lastPath: 'Z:\\offline\\share', recentDirs: ['\\\\server\\offline'] },
    drives
  );
  assert.equal(candidates.some((p) => p.toUpperCase().startsWith('Z:\\')), false);
  assert.equal(candidates.some((p) => p.startsWith('\\\\')), false);
});

test('directory metadata requests yield and stay within the 32-entry concurrency limit', async (t) => {
  const dir = useTempDir(t);
  for (let i = 0; i < 65; i++) fs.writeFileSync(path.join(dir, 'item-' + i), '');
  let active = 0;
  let peak = 0;
  const lstat = fs.promises.lstat;
  t.mock.method(fs.promises, 'lstat', async (...args) => {
    peak = Math.max(peak, ++active);
    try {
      await new Promise((resolve) => setImmediate(resolve));
      return await lstat(...args);
    } finally {
      active -= 1;
    }
  });
  const listing = await readDirectoryEntries(dir, { limit: 10, sortBy: 'mtime' });
  assert.ok(peak > 1 && peak <= 32);
  assert.equal(listing.entries.length, 10);
  assert.equal(listing.totalCount, 65);
  assert.equal(listing.truncated, true);
});

test('quick roots see external pins immediately and cleanup preserves recreated and network pins', async (t) => {
  const dir = useTempDir(t);
  const stateFile = path.join(dir, 'state.json');
  const stateStore = createStateStore(stateFile);
  const browserService = createBrowserService({ stateStore, getDrives: async () => [] });
  await browserService.getQuickRoots();
  const restored = path.join(dir, 'restored');
  const missing = path.join(dir, 'missing');
  const remote = '\\\\offline\\share';
  fs.writeFileSync(stateFile, JSON.stringify({ pinnedPaths: [restored, missing, remote] }));
  const roots = await browserService.getQuickRoots();
  assert.deepEqual(roots.filter((r) => r.category === 'pinned-invalid').map((r) => r.path),
    [restored, missing]);
  fs.mkdirSync(restored);
  const result = await handleUpdateBrowserPrefs({ clearInvalidPins: true }, { browserService, stateStore });
  assert.equal(result.structuredContent.removedPins, 1);
  assert.deepEqual(result.structuredContent.prefs.pinnedPaths, [restored, remote]);
  assert.ok(result.structuredContent.roots.some((r) => r.path === restored && r.category === 'pinned'));
});

test('partial fallback drives skip unprobed drive letters without fs.statSync, avoid 10s root cache, and readDefaultDirectory awaits getDrives', async (t) => {
  const dir = useTempDir(t);
  const partialDrives = [{ letter: 'C', path: 'C:\\', driveType: 'fixed' }];
  Object.defineProperty(partialDrives, 'partial', { value: true });
  const fullDrives = [
    { letter: 'C', path: 'C:\\', driveType: 'fixed' },
    { letter: 'Z', path: 'Z:\\', driveType: 'network' },
  ];

  assert.equal(isRemoteOrNetworkPath('Z:\\offline\\share', partialDrives), true);
  assert.equal(isRemoteOrNetworkPath('C:\\Users', partialDrives), false);

  const stateFile = path.join(dir, 'state.json');
  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      lastPath: 'Z:\\offline\\last',
      recentDirs: ['Z:\\offline\\recent'],
      pinnedPaths: ['Z:\\offline\\pin'],
    }),
    'utf8'
  );
  const stateStore = createStateStore(stateFile);
  let driveCalls = 0;
  const browserService = createBrowserService({
    stateStore,
    getDrives: async () => {
      driveCalls += 1;
      return driveCalls === 1 ? partialDrives : fullDrives;
    },
  });

  const statSync = fs.statSync;
  const statTargets = [];
  t.mock.method(fs, 'statSync', (target, ...rest) => {
    statTargets.push(String(target));
    return statSync(target, ...rest);
  });

  // Cold readDefaultDirectory awaits getDrives (call #1 -> partialDrives) and must never stat Z:\.
  const listing = await browserService.readDefaultDirectory(null, { limit: 20 });
  assert.equal(driveCalls, 1);
  assert.equal(listing.currentPath.toUpperCase().startsWith('Z:\\'), false);
  assert.equal(statTargets.some((p) => p.toUpperCase().startsWith('Z:')), false);

  // Next getQuickRoots sees fallback wasn't cached for 10s and immediately promotes to fullDrives.
  let partialAgain = 0;
  const partialService = createBrowserService({
    stateStore,
    getDrives: async () => {
      partialAgain += 1;
      return partialAgain === 1 ? partialDrives : fullDrives;
    },
  });
  const degradedRoots = await partialService.getQuickRoots();
  assert.equal(partialAgain, 1);
  assert.ok(degradedRoots.some((r) => r.path === 'Z:\\offline\\pin' && r.category === 'pinned'));
  assert.equal(degradedRoots.some((r) => r.category === 'pinned-invalid'), false);
  assert.equal(statTargets.some((p) => p.toUpperCase().startsWith('Z:')), false);

  const recoveredRoots = await partialService.getQuickRoots();
  assert.equal(partialAgain, 2);
  assert.ok(recoveredRoots.some((r) => r.path === 'Z:\\' && r.category === 'drive-network'));
});

test('resolveExplicitPath probes UNC and offline network paths asynchronously without sync stat/lstat', async (t) => {
  const syncHits = [];
  const asyncHits = [];
  t.mock.method(fs, 'statSync', (target) => {
    syncHits.push(['statSync', String(target)]);
    throw Object.assign(new Error('unexpected sync stat'), { code: 'ENOENT' });
  });
  t.mock.method(fs, 'lstatSync', (target) => {
    syncHits.push(['lstatSync', String(target)]);
    throw Object.assign(new Error('unexpected sync lstat'), { code: 'ENOENT' });
  });
  t.mock.method(fs.promises, 'lstat', async (target) => {
    asyncHits.push(String(target));
    throw Object.assign(new Error('offline'), { code: 'ENOENT' });
  });

  await assert.rejects(() => resolveExplicitPath('\\\\offline-nas\\share'), /路径不存在/);
  await assert.rejects(() => resolveExplicitPath('Z:\\offline-dir'), /路径不存在/);
  await assert.rejects(() => resolveExplicitPath('Z:\\offline-dir\\file.ts:10'), /路径不存在/);

  assert.deepEqual(syncHits, []);
  assert.ok(asyncHits.some((p) => p.startsWith('\\\\offline-nas\\share')));
  assert.ok(asyncHits.some((p) => p.toUpperCase().startsWith('Z:\\OFFLINE-DIR')));
});

test('resolveExplicitPath and readDefaultDirectory bound hanging UNC and mapped network probes', async (t) => {
  const dir = makeTempDir();
  try {
    const drives = [
      { letter: 'C', path: 'C:\\', driveType: 'fixed' },
      { letter: 'Z', path: 'Z:\\', driveType: 'network' },
    ];
    const origAsyncLstat = fs.promises.lstat;
    t.mock.method(fs.promises, 'lstat', (target, ...rest) => {
      const s = String(target);
      if (s.startsWith('\\\\offline-nas') || s.toUpperCase().startsWith('Z:')) {
        return new Promise(() => {});
      }
      return origAsyncLstat(target, ...rest);
    });

    const started = Date.now();
    await assert.rejects(
      () => resolveExplicitPath('\\\\offline-nas\\share', { knownDrives: drives, remoteTimeoutMs: 40 }),
      /路径不存在/
    );
    await assert.rejects(
      () => resolveExplicitPath('Z:\\offline-dir\\file.ts:10', { knownDrives: drives, remoteTimeoutMs: 40 }),
      /路径不存在/
    );
    const listing = await readDefaultDirectory(
      { lastPath: dir, recentDirs: [] },
      'Z:\\offline-dir',
      { remoteTimeoutMs: 40 },
      drives
    );
    assert.equal(samePath(listing.currentPath, dir), true);
    assert.ok(Date.now() - started < 1500, 'bounded remote probes should settle quickly without hanging');
  } finally {
    resetRemoteProbeState();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('getQuickRoots prioritizes explicit pinnedPaths over recentDirs so pinned recent folders display as pinned', async (t) => {
  const dir = useTempDir(t);
  const pinnedAndRecent = path.join(dir, 'shared-dir');
  const recentOnly = path.join(dir, 'recent-only');
  fs.mkdirSync(pinnedAndRecent);
  fs.mkdirSync(recentOnly);

  const stateStore = createStateStore(path.join(dir, 'state.json'));
  stateStore.mutate((draft) => {
    draft.recentDirs = [pinnedAndRecent, recentOnly];
    draft.pinnedPaths = [pinnedAndRecent];
    return true;
  });

  const browserService = createBrowserService({ stateStore, getDrives: async () => [] });
  const roots = await browserService.getQuickRoots(true);
  const sharedRoot = roots.find((r) => samePath(r.path, pinnedAndRecent));
  const recentRoot = roots.find((r) => samePath(r.path, recentOnly));
  assert.ok(sharedRoot);
  assert.ok(recentRoot);
  assert.equal(sharedRoot.category, 'pinned');
  assert.equal(sharedRoot.badge, '收藏');
  assert.equal(recentRoot.category, 'recent-dir');
  assert.ok(roots.indexOf(sharedRoot) < roots.indexOf(recentRoot));
});

test('recursive remote directory search reads root only once and grants fresh metadata budget after scan', async (t) => {
  const dir = useTempDir(t);
  const subA = path.join(dir, 'sub-a');
  const subB = path.join(dir, 'sub-b');
  fs.mkdirSync(subA);
  fs.mkdirSync(subB);
  const target = path.join(subB, 'report-match.txt');
  fs.writeFileSync(target, 'hello remote metadata', 'utf8');

  const rootDrive = path.parse(dir).root.replace(/\\$/, '').replace(/:$/, '').toUpperCase();
  const fakeRemoteDrives = [{ letter: rootDrive, path: `${rootDrive}:\\`, driveType: 'network' }];

  const origReaddir = fs.promises.readdir;
  let rootReadCount = 0;
  t.mock.method(fs.promises, 'readdir', async (targetDir, opts) => {
    if (samePath(String(targetDir), dir)) {
      rootReadCount += 1;
    } else if (samePath(String(targetDir), subA) || samePath(String(targetDir), subB)) {
      // Two slow subdirs consume ~120ms (> remoteTimeoutMs 90ms) while each single readdir succeeds;
      // metadata phase must still start with a fresh budget so size & mtimeMs are populated.
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    return origReaddir(targetDir, opts);
  });

  const listing = await readDirectoryEntries(dir, {
    query: 'report-match',
    recursive: true,
    knownDrives: fakeRemoteDrives,
    remoteTimeoutMs: 90,
    timeBudgetMs: 500,
  });

  assert.equal(rootReadCount, 1, 'recursive search must not call readdir on rootDir twice');
  assert.equal(listing.entries.length, 1);
  assert.equal(listing.entries[0].name, 'report-match.txt');
  assert.ok(listing.entries[0].mtimeMs > 0, 'remote recursive match must retain non-zero size');
});

test('getQuickRoots, readDefaultDirectory, and clearInvalidPins avoid fs.statSync, bound hanging local symlinks, and probe outside state lock', async (t) => {
  const dir = useTempDir(t);
  const validDir = path.join(dir, 'valid-dir');
  const missingPin = path.join(dir, 'missing-pin');
  const hangingLink = path.join(dir, 'nas-link');
  fs.mkdirSync(validDir);

  const stateFile = path.join(dir, 'state.json');
  const lockFile = `${stateFile}.lock`;
  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      lastPath: hangingLink,
      recentDirs: [hangingLink, validDir],
      pinnedPaths: [hangingLink, validDir, missingPin],
    }),
    'utf8'
  );
  const stateStore = createStateStore(stateFile);
  const browserService = createBrowserService({
    stateStore,
    getDrives: async () => [],
    symlinkTimeoutMs: 40,
  });

  const isStoreInternalPath = (s) => samePath(s, stateFile) || samePath(s, lockFile) || s.endsWith('.tmp');
  const syncStatHits = [];
  const origStatSync = fs.statSync;
  t.mock.method(fs, 'statSync', (target, ...rest) => {
    const s = String(target);
    if (!isStoreInternalPath(s)) {
      syncStatHits.push(s);
    }
    return origStatSync(target, ...rest);
  });

  let probedWhileLocked = false;
  const origLstat = fs.promises.lstat;
  const origStat = fs.promises.stat;
  t.mock.method(fs.promises, 'lstat', (target, ...rest) => {
    const s = String(target);
    if (fs.existsSync(lockFile) && !isStoreInternalPath(s)) probedWhileLocked = true;
    if (samePath(s, hangingLink)) {
      return Promise.resolve({
        isSymbolicLink: () => true,
        isDirectory: () => false,
        size: 0,
        mtimeMs: 1000,
      });
    }
    return origLstat(target, ...rest);
  });
  t.mock.method(fs.promises, 'stat', (target, ...rest) => {
    const s = String(target);
    if (fs.existsSync(lockFile) && !isStoreInternalPath(s)) probedWhileLocked = true;
    if (samePath(s, hangingLink)) {
      return new Promise(() => {});
    }
    return origStat(target, ...rest);
  });

  const started = Date.now();
  const roots = await browserService.getQuickRoots(true);
  const hangingRoot = roots.find((r) => samePath(r.path, hangingLink));
  assert.ok(hangingRoot, 'timed-out symlink pin must remain visible as pinned');
  assert.equal(hangingRoot.category, 'pinned');
  assert.ok(roots.some((r) => samePath(r.path, missingPin) && r.category === 'pinned-invalid'));

  const removed = await browserService.clearInvalidPins();
  assert.equal(removed, 1);
  assert.deepEqual(stateStore.getState().pinnedPaths, [hangingLink, validDir]);
  assert.equal(probedWhileLocked, false, 'clearInvalidPins must not probe filesystem while holding state.json.lock');

  const listing = await browserService.readDefaultDirectory(null, { limit: 20 });
  assert.equal(samePath(listing.currentPath, hangingLink), false);
  assert.deepEqual(syncStatHits, [], 'getQuickRoots, clearInvalidPins, and readDefaultDirectory must not call fs.statSync on browse paths');
  assert.ok(Date.now() - started < 1500, 'hanging local symlinks must settle promptly within symlinkTimeoutMs');
});

test('readDefaultDirectory with requestedDirVerified skips re-probing target and fallback candidates until needed', async (t) => {
  const dir = useTempDir(t);
  const targetDir = path.join(dir, 'target');
  const fallbackDir = path.join(dir, 'fallback');
  fs.mkdirSync(targetDir);
  fs.mkdirSync(fallbackDir);
  fs.writeFileSync(path.join(targetDir, 'ok.txt'), 'ok', 'utf8');
  fs.writeFileSync(path.join(fallbackDir, 'fb.txt'), 'fb', 'utf8');

  const probed = [];
  const origLstat = fs.promises.lstat;
  t.mock.method(fs.promises, 'lstat', (p, ...rest) => {
    probed.push(String(p));
    return origLstat(p, ...rest);
  });

  const listing = await readDefaultDirectory(
    { lastPath: fallbackDir, recentDirs: [] },
    targetDir,
    { requestedDirVerified: true },
    []
  );
  assert.equal(samePath(listing.currentPath, targetDir), true);
  assert.equal(probed.some((p) => samePath(p, targetDir)), false, 'verified target dir should not be re-lstat probed');
  assert.equal(probed.some((p) => samePath(p, fallbackDir)), false, 'fallback candidates should stay lazy when primary dir succeeds');

  const goneDir = path.join(dir, 'vanished-after-verify');
  const fallbackListing = await readDefaultDirectory(
    { lastPath: fallbackDir, recentDirs: [] },
    goneDir,
    { requestedDirVerified: true },
    []
  );
  assert.equal(samePath(fallbackListing.currentPath, fallbackDir), true);
});

test('resolveDrivesForPaths probes relative, tilde, and file://Z:/ paths while skipping empty/UNC inputs', async () => {
  let driveCalls = 0;
  const fakeShell = {
    getCachedDrives: () => [],
    getDrives: async () => {
      driveCalls += 1;
      return [{ letter: 'Z', path: 'Z:\\', driveType: 'network' }];
    },
  };

  assert.deepEqual(await resolveDrivesForPaths([], fakeShell), []);
  assert.deepEqual(await resolveDrivesForPaths(['\\\\nas\\share\\a.txt'], fakeShell), []);
  assert.equal(driveCalls, 0);

  for (const sample of ['relative/file.txt', '~/docs/a.md', 'file://Z:/share/a.txt']) {
    const drives = await resolveDrivesForPaths([sample], fakeShell);
    assert.equal(drives.length, 1, `expected mapped drive probe for ${sample}`);
  }
  assert.equal(driveCalls, 3);
});

test('buildInlineItems reuses probed metadata for #L references without redundant lstat and bounds local recursive readdir', async (t) => {
  const dir = useTempDir(t);
  const targetFile = path.join(dir, 'code.mjs');
  fs.writeFileSync(targetFile, 'export const ok = true;\n', 'utf8');
  const slowSub = path.join(dir, 'cloud-sub');
  fs.mkdirSync(slowSub);

  const lstatCounts = new Map();
  const origLstat = fs.promises.lstat;
  t.mock.method(fs.promises, 'lstat', (p, ...rest) => {
    const key = String(p).toLowerCase();
    lstatCounts.set(key, (lstatCounts.get(key) || 0) + 1);
    return origLstat(p, ...rest);
  });

  const card = await buildInlineItems({ paths: [`${targetFile}#L1-L2`] });
  assert.equal(card.items.length, 1);
  assert.equal(card.items[0].location, 'L1-L2');
  assert.equal(card.items[0].exists, true);
  assert.equal(
    lstatCounts.get(targetFile.toLowerCase()),
    1,
    'resolved #L file should reuse metadata instead of calling lstat twice'
  );

  const origReaddir = fs.promises.readdir;
  t.mock.method(fs.promises, 'readdir', (p, ...rest) => {
    if (samePath(String(p), slowSub)) {
      return new Promise(() => {});
    }
    return origReaddir(p, ...rest);
  });

  const started = Date.now();
  const listing = await readDirectoryEntries(dir, {
    query: 'code',
    recursive: true,
    timeBudgetMs: 220,
    remoteTimeoutMs: 0,
  });
  assert.equal(listing.searchTimedOut, true, 'local hanging cloud subdir must respect recursive timeBudgetMs');
  assert.ok(Date.now() - started < 1500, 'local recursive search must not hang past timeBudgetMs');
});

test('findDriveByPath, isRemoteOrNetworkPath, and resolveDrivesForPaths handle Windows extended paths accurately', async () => {
  const drives = [
    { letter: 'C', path: 'C:\\', driveType: 'fixed' },
    { letter: 'E', path: 'E:\\', driveType: 'removable' },
    { letter: 'Z', path: 'Z:\\', driveType: 'network' },
  ];
  assert.equal(findDriveByPath('\\\\?\\c:\\work\\doc.txt', drives)?.driveType, 'fixed');
  assert.equal(findDriveByPath('\\\\?\\e:\\usb\\doc.txt', drives)?.driveType, 'removable');
  assert.equal(findDriveByPath('\\\\?\\UNC\\srv\\share\\doc.txt', drives), null);

  assert.equal(isRemoteOrNetworkPath('\\\\?\\C:\\work\\doc.txt', drives), false);
  assert.equal(isRemoteOrNetworkPath(`\\\\?\\C:\\${'a'.repeat(260)}`, drives), false);
  assert.equal(isRemoteOrNetworkPath('\\\\?\\Z:\\mapped\\doc.txt', drives), true);
  assert.equal(isRemoteOrNetworkPath('\\\\?\\UNC\\srv\\share\\doc.txt', drives), true);

  let driveCalls = 0;
  const fakeShell = {
    async getDrives() {
      driveCalls += 1;
      return drives;
    },
  };
  const resolvedForExtDrive = await resolveDrivesForPaths(['\\\\?\\Z:\\mapped\\secret.txt'], fakeShell);
  assert.equal(resolvedForExtDrive.length, 3);
  assert.equal(driveCalls, 1);

  const resolvedForExtUnc = await resolveDrivesForPaths(['\\\\?\\UNC\\srv\\share\\a.txt'], fakeShell);
  assert.equal(resolvedForExtUnc.length, 0);
  assert.equal(driveCalls, 1);
});

test('readDirectoryEntries serializes remote metadata reads and skips tail lstat without poisoning remoteNegativeCache', async (t) => {
  const dir = makeTempDir();
  resetRemoteProbeState();
  try {
    for (let i = 0; i < 12; i += 1) {
      fs.writeFileSync(path.join(dir, `item-${String(i).padStart(2, '0')}.txt`), `payload-${i}`, 'utf8');
    }
    const rootDrive = path.parse(dir).root.replace(/\\$/, '').replace(/:$/, '').toUpperCase();
    const fakeRemoteDrives = [{ letter: rootDrive, path: `${rootDrive}:\\`, driveType: 'network' }];

    let activeLstats = 0;
    let maxConcurrentLstats = 0;
    let lstatCalls = 0;
    const origLstat = fs.promises.lstat;
    t.mock.method(fs.promises, 'lstat', async (target, ...rest) => {
      const targetStr = String(target);
      if (targetStr.toLowerCase().startsWith(dir.toLowerCase()) && !samePath(targetStr, dir)) {
        lstatCalls += 1;
        activeLstats += 1;
        maxConcurrentLstats = Math.max(maxConcurrentLstats, activeLstats);
        try {
          await new Promise((resolve) => setTimeout(resolve, 25));
          return await origLstat(target, ...rest);
        } finally {
          activeLstats -= 1;
        }
      }
      return origLstat(target, ...rest);
    });

    const listing = await readDirectoryEntries(dir, {
      knownDrives: fakeRemoteDrives,
      remoteTimeoutMs: 180,
    });

    assert.equal(listing.entries.length, 12);
    assert.equal(maxConcurrentLstats, 1, 'remote metadata scan must match REMOTE_PER_ROOT_MAX_CONCURRENCY = 1');
    assert.ok(lstatCalls > 0 && lstatCalls < 12, `tail budget should gracefully skip remaining lstats (got ${lstatCalls}/12)`);
    assert.ok(listing.entries.some((e) => e.mtimeMs > 0), 'head entries must retain full metadata');
    assert.ok(listing.entries.some((e) => e.mtimeMs === 0), 'tail entries should degrade to dirent fallback');

    // Immediately probing the same remote root afterwards must succeed (proving remoteNegativeCache was NOT poisoned).
    const probed = await resolveExplicitPath(dir, {
      knownDrives: fakeRemoteDrives,
      remoteTimeoutMs: 500,
    });
    assert.equal(samePath(probed.dirPath, dir), true);
  } finally {
    resetRemoteProbeState();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('remote recursive timeBudgetMs truncation and high-latency metadata slices do not poison remoteNegativeCache', async (t) => {
  const dir = makeTempDir();
  resetRemoteProbeState();
  try {
    for (let i = 0; i < 10; i += 1) {
      const sub = path.join(dir, `sub-${String(i).padStart(2, '0')}`);
      fs.mkdirSync(sub);
      fs.writeFileSync(path.join(sub, `hit-${i}.txt`), `remote-content-${i}`, 'utf8');
    }
    const rootDrive = path.parse(dir).root.replace(/\\$/, '').replace(/:$/, '').toUpperCase();
    const fakeRemoteDrives = [{ letter: rootDrive, path: `${rootDrive}:\\`, driveType: 'network' }];

    // 1) Recursive scan hits timeBudgetMs (250ms < remoteTimeoutMs 1000ms) on a slow healthy remote root.
    const origReaddir = fs.promises.readdir;
    t.mock.method(fs.promises, 'readdir', async (targetDir, opts) => {
      if (!samePath(String(targetDir), dir)) {
        await new Promise((resolve) => setTimeout(resolve, 45));
      }
      return origReaddir(targetDir, opts);
    });

    const listing = await readDirectoryEntries(dir, {
      query: 'hit-',
      recursive: true,
      knownDrives: fakeRemoteDrives,
      remoteTimeoutMs: 1000,
      timeBudgetMs: 250,
    });

    assert.equal(listing.searchTimedOut, true, 'recursive search should hit timeBudgetMs');
    assert.ok(listing.entries.length > 0, 'recursive search should return matches found before budget');
    assert.equal(
      listing.entries.every((e) => e.mtimeMs > 0),
      true,
      'all matches must retain real metadata instead of hitting a poisoned negative cache'
    );

    const probedAfterRecursive = await resolveExplicitPath(dir, {
      knownDrives: fakeRemoteDrives,
      remoteTimeoutMs: 500,
    });
    assert.equal(samePath(probedAfterRecursive.dirPath, dir), true);

    // 2) High-latency healthy lstat exceeding a budget-truncated metadata slice (> minTailBudgetMs) must not poison negative cache.
    const metaDir = path.join(dir, 'sub-00');
    for (let i = 0; i < 4; i += 1) {
      fs.writeFileSync(path.join(metaDir, `wan-${i}.txt`), `wan-${i}`, 'utf8');
    }
    const origLstat = fs.promises.lstat;
    let slowLstatIndex = 0;
    t.mock.method(fs.promises, 'lstat', async (target, ...rest) => {
      const s = String(target);
      if (s.toLowerCase().startsWith(metaDir.toLowerCase()) && !samePath(s, metaDir)) {
        slowLstatIndex += 1;
        // Entry 1 finishes in 100ms (< 260ms budget); Entry 2 takes 210ms (> ~160ms remaining slice, > 65ms minTailBudgetMs).
        await new Promise((resolve) => setTimeout(resolve, slowLstatIndex === 1 ? 100 : 210));
      }
      return origLstat(target, ...rest);
    });

    const metaListing = await readDirectoryEntries(metaDir, {
      knownDrives: fakeRemoteDrives,
      remoteTimeoutMs: 260,
    });
    assert.ok(metaListing.entries.some((e) => e.mtimeMs > 0), 'first entry should finish within full budget');
    assert.ok(metaListing.entries.some((e) => e.mtimeMs === 0), 'slow subsequent slice should gracefully degrade');

    // Wait briefly for the healthy slow lstat to finish releasing its per-root slot, then verify negative cache is clean.
    await new Promise((resolve) => setTimeout(resolve, 120));
    const probedAfterMetaSlice = await resolveExplicitPath(metaDir, {
      knownDrives: fakeRemoteDrives,
      remoteTimeoutMs: 500,
    });
    assert.equal(samePath(probedAfterMetaSlice.dirPath, metaDir), true);
  } finally {
    resetRemoteProbeState();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readDirectoryEntries with sortBy name/ext sorts before lstat and only stats visible limit entries', async (t) => {
  const dir = useTempDir(t);
  fs.mkdirSync(path.join(dir, 'dir-b'));
  fs.mkdirSync(path.join(dir, 'dir-a'));
  for (let i = 0; i < 65; i += 1) {
    const ext = i % 2 === 0 ? '.md' : '.txt';
    fs.writeFileSync(path.join(dir, `file-${String(i).padStart(2, '0')}${ext}`), `body-${i}`, 'utf8');
  }

  let lstatCalls = 0;
  const origLstat = fs.promises.lstat;
  t.mock.method(fs.promises, 'lstat', async (target, ...rest) => {
    const s = String(target);
    if (s.toLowerCase().startsWith(dir.toLowerCase()) && !samePath(s, dir)) {
      lstatCalls += 1;
    }
    return origLstat(target, ...rest);
  });

  const byName = await readDirectoryEntries(dir, { limit: 10, sortBy: 'name', sortDir: 'asc' });
  assert.equal(byName.totalCount, 67);
  assert.equal(byName.truncated, true);
  assert.equal(byName.entries.length, 10);
  assert.equal(lstatCalls, 10, 'sortBy=name must only lstat the top limit entries');
  assert.equal(byName.entries[0].name, 'dir-a');
  assert.equal(byName.entries[1].name, 'dir-b');
  assert.equal(byName.entries[2].name, 'file-00.md');
  assert.ok(byName.entries[2].size > 0);

  lstatCalls = 0;
  const byExt = await readDirectoryEntries(dir, { limit: 10, sortBy: 'ext', sortDir: 'asc' });
  assert.equal(byExt.totalCount, 67);
  assert.equal(byExt.truncated, true);
  assert.equal(byExt.entries.length, 10);
  assert.equal(lstatCalls, 10, 'sortBy=ext must only lstat the top limit entries');
  assert.equal(byExt.entries[0].isDirectory, true);
  assert.equal(byExt.entries[1].isDirectory, true);
  assert.equal(byExt.entries[2].ext, '.md');
});

test('collectRecentArtifacts runs fully asynchronously without sync stat/readdir calls', async (t) => {
  const brain = useTempDir(t, 'win-explorer-brain-');
  const conv = path.join(brain, 'conv-async');
  fs.mkdirSync(path.join(conv, 'scratch'), { recursive: true });
  fs.writeFileSync(path.join(conv, 'report.md'), '# async', 'utf8');
  fs.writeFileSync(path.join(conv, 'scratch', 'helper.js'), 'export {}', 'utf8');

  const syncHits = [];
  t.mock.method(fs, 'statSync', (target) => {
    syncHits.push(['statSync', String(target)]);
    throw new Error('unexpected statSync');
  });
  t.mock.method(fs, 'readdirSync', (target) => {
    syncHits.push(['readdirSync', String(target)]);
    throw new Error('unexpected readdirSync');
  });

  const res = await collectRecentArtifacts({ brainDirOverride: brain, forceRefresh: true });
  assert.equal(syncHits.length, 0);
  assert.equal(res.totalConversations, 1);
  assert.equal(res.items.length, 2);
});

test('readDirectoryEntries keeps src/recovery visible in non-root directories in both flat and recursive listing', async (t) => {
  const dir = useTempDir(t, 'win-explorer-recovery-');
  const srcRecovery = path.join(dir, 'src', 'recovery');
  fs.mkdirSync(srcRecovery, { recursive: true });
  fs.writeFileSync(path.join(srcRecovery, 'restore.mjs'), 'export {}\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'desktop.ini'), '[.ShellClassInfo]\n', 'utf8');

  const srcListing = await readDirectoryEntries(path.join(dir, 'src'), { showHidden: false });
  assert.deepEqual(srcListing.entries.map((e) => e.name), ['recovery']);

  const recursiveListing = await readDirectoryEntries(dir, {
    query: 'restore',
    recursive: true,
    showHidden: false,
  });
  assert.equal(recursiveListing.entries.length, 1);
  assert.equal(recursiveListing.entries[0].name, 'restore.mjs');
});

test('getQuickRoots hits cache across lastPath and UI pref updates, and invalidates on pinnedPaths or recentDirs changes', async (t) => {
  const dir = useTempDir(t, 'win-explorer-roots-cache-');
  const subA = path.join(dir, 'sub-a');
  const subB = path.join(dir, 'sub-b');
  fs.mkdirSync(subA);
  fs.mkdirSync(subB);

  const stateStore = createStateStore(path.join(dir, 'state.json'));
  let driveCalls = 0;
  const browserService = createBrowserService({
    stateStore,
    getDrives: async () => {
      driveCalls += 1;
      return [{ letter: 'C', path: 'C:\\', driveType: 'fixed' }];
    },
  });

  const first = await browserService.getQuickRoots(false);
  assert.equal(driveCalls, 1);

  stateStore.setLastPath(subA);
  stateStore.mutate((draft) => {
    draft.showHidden = true;
    draft.sortBy = 'mtime';
    draft.diffWrap = false;
    return true;
  });

  const cached = await browserService.getQuickRoots(false);
  assert.equal(driveCalls, 1, 'lastPath and UI pref updates must not bust getQuickRoots cache');
  assert.equal(cached, first);

  stateStore.mutate((draft) => {
    draft.pinnedPaths = [subA];
    return true;
  });
  const afterPin = await browserService.getQuickRoots(false);
  assert.equal(driveCalls, 2, 'pinnedPaths change must invalidate getQuickRoots cache');
  assert.ok(afterPin.some((r) => samePath(r.path, subA) && r.category === 'pinned'));

  await stateStore.recordRecentDir(subB, { verified: true });
  const afterRecent = await browserService.getQuickRoots(false);
  assert.equal(driveCalls, 3, 'recentDirs change must invalidate getQuickRoots cache');
  assert.ok(afterRecent.some((r) => samePath(r.path, subB) && r.category === 'recent-dir'));
});

test('rename_entry guards TOCTOU access errors and NTFS case-sensitive collisions without blocking normal case-only rename', async (t) => {
  const dir = useTempDir(t, 'win-explorer-rename-safety-');
  const src = path.join(dir, 'foo.txt');
  fs.writeFileSync(src, 'original', 'utf8');
  const renameTool = BROWSER_TOOLS.find((tool) => tool.schema.name === 'rename_entry');
  const shell = { getDrives: async () => [{ letter: path.parse(dir).root[0], path: path.parse(dir).root, driveType: 'fixed' }] };

  // 1) Access error during target existence check must fail cleanly and never invoke fs.promises.rename.
  const lockedTarget = path.join(dir, 'locked.txt');
  let renameCalled = false;
  const origLstat = fs.promises.lstat;
  const origRename = fs.promises.rename;
  t.mock.method(fs.promises, 'lstat', (target, ...rest) => {
    if (samePath(String(target), lockedTarget)) {
      return Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' }));
    }
    return origLstat(target, ...rest);
  });
  t.mock.method(fs.promises, 'rename', (...args) => {
    renameCalled = true;
    return origRename(...args);
  });

  const busyRes = await renameTool.handler({ path: src, newName: 'locked.txt' }, { shell });
  assert.equal(busyRes.isError, true);
  assert.match(busyRes.content[0].text, /占用/);
  assert.equal(renameCalled, false);

  // 2) Case-only rename in a case-sensitive NTFS directory where both foo.txt and FOO.txt exist must be blocked.
  const origReaddir = fs.promises.readdir;
  const readdirMock = t.mock.method(fs.promises, 'readdir', (target, ...rest) => {
    if (samePath(String(target), dir)) {
      return Promise.resolve(['foo.txt', 'FOO.txt']);
    }
    return origReaddir(target, ...rest);
  });
  const collisionRes = await renameTool.handler({ path: src, newName: 'FOO.txt' }, { shell });
  assert.equal(collisionRes.isError, true);
  assert.match(collisionRes.content[0].text, /目标名称已存在/);
  assert.equal(renameCalled, false);
  readdirMock.mock.restore();

  // 3) Normal single-file case-only rename foo.txt -> Foo.txt succeeds.
  const normalCaseRes = await renameTool.handler({ path: src, newName: 'Foo.txt' }, { shell });
  assert.equal(normalCaseRes.isError, undefined);
  assert.equal(renameCalled, true);
  assert.equal(normalCaseRes.structuredContent.name, 'Foo.txt');
});

test('trash_entries enforces MAX_TRASH_BATCH and blocks protected system/user root dirs while allowing child files', async (t) => {
  const dir = useTempDir(t, 'win-explorer-trash-safety-');
  const childFile = path.join(dir, 'disposable.txt');
  fs.writeFileSync(childFile, 'bye', 'utf8');
  const trashTool = BROWSER_TOOLS.find((tool) => tool.schema.name === 'trash_entries');
  let recycled = [];
  const shell = {
    getDrives: async () => [{ letter: 'C', path: 'C:\\', driveType: 'fixed' }, { letter: 'D', path: 'D:\\', driveType: 'fixed' }],
    moveToRecycleBin: async (paths) => {
      recycled = paths;
      return { count: paths.length, paths, skipped: 0 };
    },
  };

  // Batch > 200 rejected before recycle bin call.
  const oversized = Array.from({ length: 201 }, (_, i) => path.join(dir, `f-${i}.txt`));
  const batchRes = await trashTool.handler({ paths: oversized }, { shell });
  assert.equal(batchRes.isError, true);
  assert.match(batchRes.content[0].text, /200/);
  assert.equal(recycled.length, 0);

  // Protected roots blocked.
  const protectedSamples = [
    os.homedir(),
    path.join(os.homedir(), '.gemini'),
    process.env.SystemRoot || 'C:\\Windows',
    process.env.ProgramFiles || 'C:\\Program Files',
    process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
    process.env.ProgramData || 'C:\\ProgramData',
  ];
  for (const rootPath of protectedSamples) {
    const blocked = await trashTool.handler({ paths: [rootPath] }, { shell });
    assert.equal(blocked.isError, true, `trash_entries must block protected root: ${rootPath}`);
    assert.equal(recycled.length, 0);
  }

  // Regular child file under temp dir (inside homedir on Windows) is still allowed.
  const okRes = await trashTool.handler({ paths: [childFile] }, { shell });
  assert.equal(okRes.isError, undefined);
  assert.equal(recycled.length, 1);
  assert.equal(samePath(recycled[0], childFile), true);
});

test('resolveBatchExistingPaths and copy_file_to_clipboard skip broken symlinks only when requested, and read-only tools declare annotations', async (t) => {
  const dir = useTempDir(t, 'win-explorer-broken-link-');
  const validFile = path.join(dir, 'ok.txt');
  const brokenLink = path.join(dir, 'dangling.link');
  fs.writeFileSync(validFile, 'ok', 'utf8');

  const origLstat = fs.promises.lstat;
  const origStat = fs.promises.stat;
  t.mock.method(fs.promises, 'lstat', (target, ...rest) => {
    if (samePath(String(target), brokenLink)) {
      return Promise.resolve({ isSymbolicLink: () => true, isDirectory: () => false, size: 0, mtimeMs: 100 });
    }
    return origLstat(target, ...rest);
  });
  t.mock.method(fs.promises, 'stat', (target, ...rest) => {
    if (samePath(String(target), brokenLink)) {
      return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    }
    return origStat(target, ...rest);
  });

  // Default (used by trash_entries): broken symlinks stay resolvable so users can delete them.
  const keepBroken = await resolveBatchExistingPaths({ paths: [validFile, brokenLink] }, { knownDrives: [], literalOnly: true });
  assert.equal(keepBroken.ok, true);
  assert.equal(keepBroken.paths.length, 2);
  assert.equal(keepBroken.skipped, 0);

  // skipBrokenLinks: true (used by copy_file_to_clipboard): skips broken symlinks.
  const copiedPaths = [];
  const copyTool = SHELL_TOOLS.find((tool) => tool.schema.name === 'copy_file_to_clipboard');
  const shell = {
    getDrives: async () => [],
    copyFilesToSystemClipboard: async (paths) => {
      copiedPaths.push(...paths);
      return { paths, count: paths.length, skipped: 0 };
    },
  };
  const mixedCopy = await copyTool.handler({ paths: [validFile, brokenLink] }, { shell });
  assert.equal(mixedCopy.isError, undefined);
  assert.deepEqual(copiedPaths.map((p) => path.basename(p)), ['ok.txt']);
  assert.equal(mixedCopy.structuredContent.skipped, 1);

  const onlyBrokenCopy = await copyTool.handler({ paths: [brokenLink] }, { shell });
  assert.equal(onlyBrokenCopy.isError, true);

  // Read-only annotations present on open_explorer_browser and reveal_in_explorer.
  const expectedAnnotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
  const openBrowserTool = BROWSER_TOOLS.find((tool) => tool.schema.name === 'open_explorer_browser');
  const revealTool = SHELL_TOOLS.find((tool) => tool.schema.name === 'reveal_in_explorer');
  assert.deepEqual(openBrowserTool?.schema.annotations, expectedAnnotations);
  assert.deepEqual(revealTool?.schema.annotations, expectedAnnotations);
});

test('recursive search skips build/cache dirs while flat listing keeps them, and concurrent BFS prioritizes shallow layers with strict maxMatches cap', async (t) => {
  const dir = useTempDir(t, 'win-explorer-bfs-ignore-');
  for (const sub of ['dist', 'build', '.next', '.venv', 'src']) {
    fs.mkdirSync(path.join(dir, sub));
  }
  fs.writeFileSync(path.join(dir, 'dist', 'needle-dist.js'), 'bundle', 'utf8');
  fs.writeFileSync(path.join(dir, 'build', 'needle-build.js'), 'built', 'utf8');
  fs.writeFileSync(path.join(dir, '.next', 'needle-next.js'), 'next', 'utf8');
  fs.writeFileSync(path.join(dir, '.venv', 'needle-venv.py'), 'venv', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'needle-src.js'), 'source', 'utf8');

  // Flat directory listing must still show dist/build (and .next/.venv when showHidden is true).
  const flat = await readDirectoryEntries(dir, { showHidden: false });
  assert.deepEqual(flat.entries.map((e) => e.name), ['build', 'dist', 'src']);
  const flatHidden = await readDirectoryEntries(dir, { showHidden: true });
  assert.deepEqual(flatHidden.entries.map((e) => e.name), ['.next', '.venv', 'build', 'dist', 'src']);

  // Recursive search automatically skips dist/build/.next/.venv.
  const rec = await readDirectoryEntries(dir, { query: 'needle-', recursive: true, showHidden: true });
  assert.deepEqual(rec.entries.map((e) => e.name), ['needle-src.js']);

  // Concurrent BFS: shallow match in zzz-shallow (depth 1) beats 2500 deep matches under aaa-deep (depth 2),
  // stays within concurrency <= 6, and caps matches strictly at maxMatches = 1600.
  const bfsDir = useTempDir(t, 'win-explorer-bfs-cap-');
  fs.mkdirSync(path.join(bfsDir, 'aaa-deep'));
  for (let i = 0; i < 8; i += 1) {
    fs.mkdirSync(path.join(bfsDir, `sub-${i}`));
  }
  fs.mkdirSync(path.join(bfsDir, 'zzz-shallow'));

  const makeDirent = (name, isDir) => ({
    name,
    isDirectory: () => isDir,
    isSymbolicLink: () => false,
    isFile: () => !isDir,
  });

  const deepRoot = path.join(bfsDir, 'aaa-deep');
  const shallowRoot = path.join(bfsDir, 'zzz-shallow');
  const batchDirs = Array.from({ length: 5 }, (_, i) => path.join(deepRoot, `batch-${i}`));
  const origReaddir = fs.promises.readdir;
  const origLstat = fs.promises.lstat;
  let active = 0;
  let peak = 0;

  t.mock.method(fs.promises, 'readdir', async (target, opts) => {
    const s = String(target);
    if (s.toLowerCase().startsWith(bfsDir.toLowerCase()) && !samePath(s, bfsDir)) {
      active += 1;
      peak = Math.max(peak, active);
      try {
        await new Promise((resolve) => setImmediate(resolve));
        if (samePath(s, deepRoot)) {
          return batchDirs.map((b) => makeDirent(path.basename(b), true));
        }
        const batchIdx = batchDirs.findIndex((b) => samePath(s, b));
        if (batchIdx >= 0) {
          return Array.from({ length: 500 }, (_, i) =>
            makeDirent(`needle-deep-${batchIdx}-${String(i).padStart(3, '0')}.txt`, false)
          );
        }
        if (samePath(s, shallowRoot)) {
          return [makeDirent('00-needle-shallow.txt', false)];
        }
        return [];
      } finally {
        active -= 1;
      }
    }
    return origReaddir(target, opts);
  });

  t.mock.method(fs.promises, 'lstat', async (target, ...rest) => {
    const s = String(target);
    if (s.toLowerCase().startsWith(bfsDir.toLowerCase()) && !samePath(s, bfsDir)) {
      return {
        isDirectory: () => false,
        isSymbolicLink: () => false,
        size: 16,
        mtimeMs: 1_700_000_000_000,
      };
    }
    return origLstat(target, ...rest);
  });

  const bfsListing = await readDirectoryEntries(bfsDir, {
    query: 'needle-',
    recursive: true,
    limit: 800,
    maxDepth: 4,
  });
  assert.ok(peak > 1 && peak <= 6, `expected local recursive BFS concurrency in (1, 6], got ${peak}`);
  assert.equal(bfsListing.totalCount, 1600, 'concurrent BFS must cap matches strictly at maxMatches=1600');
  assert.equal(bfsListing.entries.length, 800);
  assert.equal(bfsListing.truncated, true);
  assert.equal(
    bfsListing.entries[0].name,
    '00-needle-shallow.txt',
    'BFS must capture shallow depth-1 matches before deeper layers exhaust maxMatches'
  );
});

test('collectRecentArtifacts uses two-stage scan for >45 conversations and upgrades refined cache range on query', async (t) => {
  const brain = useTempDir(t, 'win-explorer-brain-2stage-');
  const now = Date.now();
  const totalConvs = 55;
  for (let i = 0; i < totalConvs; i += 1) {
    const conv = path.join(brain, `conv-${String(i).padStart(2, '0')}`);
    fs.mkdirSync(conv);
    const notePath = path.join(conv, 'note.md');
    fs.writeFileSync(notePath, `# conv ${i}`, 'utf8');
    const ts = new Date(now - (i + 1) * 60_000);
    fs.utimesSync(notePath, ts, ts);
    if (i === 50) {
      const needlePath = path.join(conv, 'late-active-needle.md');
      fs.writeFileSync(needlePath, '# updated inside older dir', 'utf8');
      const future = new Date(now + 30_000);
      fs.utimesSync(needlePath, future, future);
    }
    fs.utimesSync(conv, ts, ts);
  }

  const readdirCounts = new Map();
  const origReaddir = fs.promises.readdir;
  t.mock.method(fs.promises, 'readdir', (target, opts) => {
    const key = path.resolve(String(target)).toLowerCase();
    readdirCounts.set(key, (readdirCounts.get(key) || 0) + 1);
    return origReaddir(target, opts);
  });

  const brainKey = path.resolve(brain).toLowerCase();
  const convKey = (i) => path.resolve(path.join(brain, `conv-${String(i).padStart(2, '0')}`)).toLowerCase();

  // Stage 1 + Stage 2 (default convCap=20 -> refineCap=40): exact totalConversations=55, tail [40..54] untouched.
  const first = await collectRecentArtifacts({ brainDirOverride: brain, forceRefresh: true });
  assert.equal(first.totalConversations, totalConvs);
  assert.equal(first.items.length, 20);
  for (let i = 40; i < totalConvs; i += 1) {
    assert.equal(readdirCounts.get(convKey(i)) || 0, 0, `conv-${i} outside initial refineCap=40 must not be readdir-refined`);
  }
  for (let i = 0; i < 40; i += 1) {
    assert.ok((readdirCounts.get(convKey(i)) || 0) >= 1, `conv-${i} within initial refineCap=40 must be refined`);
  }

  // Switching to query (convCap=80 -> refineCap=160 capped at 55) hits 5s cache and refines ONLY [40..54].
  readdirCounts.clear();
  const searched = await collectRecentArtifacts({ brainDirOverride: brain, query: 'late-active-needle' });
  assert.equal(searched.totalConversations, totalConvs);
  assert.equal(searched.items.length, 1);
  assert.equal(searched.items[0].name, 'late-active-needle.md');
  assert.equal(searched.items[0].conversationId, 'conv-50');
  assert.equal(readdirCounts.get(brainKey) || 0, 0, 'query cache upgrade must reuse conversationCache without re-scanning brainDir');
  for (let i = 0; i < 40; i += 1) {
    assert.equal(readdirCounts.get(convKey(i)), 1, `conv-${i} already refined must only be walked once, not re-refined`);
  }
  for (let i = 40; i < totalConvs; i += 1) {
    assert.equal(readdirCounts.get(convKey(i)), 2, `conv-${i} must be refined once during upgrade and walked once`);
  }

  // Subsequent default call within TTL reuses the upgraded cache and reflects conv-50 promoted to top.
  readdirCounts.clear();
  const afterUpgrade = await collectRecentArtifacts({ brainDirOverride: brain });
  assert.equal(afterUpgrade.totalConversations, totalConvs);
  assert.equal(readdirCounts.get(brainKey) || 0, 0);
  assert.ok(afterUpgrade.items.some((item) => item.name === 'late-active-needle.md'));
});

test('list_directory and update_browser_prefs skip redundant getQuickRoots when roots are unaffected', async (t) => {
  const dir = useTempDir(t, 'win-explorer-skip-roots-');
  const subDir = path.join(dir, 'sub');
  fs.mkdirSync(subDir);
  fs.writeFileSync(path.join(subDir, 'a.txt'), 'a', 'utf8');

  const stateStore = createStateStore(path.join(dir, 'state.json'));
  const baseService = createBrowserService({ stateStore, getDrives: async () => [] });
  const rootsCalls = [];
  const browserService = {
    ...baseService,
    getQuickRoots: async (forceRefresh = false) => {
      rootsCalls.push(Boolean(forceRefresh));
      return baseService.getQuickRoots(forceRefresh);
    },
  };
  const shell = { getDrives: async () => [], getCachedDrives: () => [] };
  const listTool = BROWSER_TOOLS.find((tool) => tool.schema.name === 'list_directory');

  // Explicit path without forceRefresh skips getQuickRoots and omits roots field.
  const navRes = await listTool.handler({ path: subDir, sortBy: 'name', sortDir: 'asc' }, { stateStore, shell, browserService });
  assert.equal(navRes.isError, undefined);
  assert.equal(rootsCalls.length, 0);
  assert.equal('roots' in navRes.structuredContent, false);

  // forceRefresh: true recomputes and returns roots.
  const refreshRes = await listTool.handler({ path: subDir, forceRefresh: true }, { stateStore, shell, browserService });
  assert.deepEqual(rootsCalls, [true]);
  assert.equal(Array.isArray(refreshRes.structuredContent.roots), true);

  // Missing/blank path falls back to default dir and includes roots.
  const defaultRes = await listTool.handler({}, { stateStore, shell, browserService });
  assert.deepEqual(rootsCalls, [true, false]);
  assert.equal(Array.isArray(defaultRes.structuredContent.roots), true);

  // Pure preference changes skip getQuickRoots and omit roots field.
  rootsCalls.length = 0;
  const prefRes = await handleUpdateBrowserPrefs(
    {
      showHidden: true,
      sortBy: 'mtime',
      sortDir: 'desc',
      folderDoubleClick: 'reveal',
      terminalApp: 'wt',
      wtMode: 'new_window',
      diffWrap: false,
    },
    { stateStore, shell, browserService }
  );
  assert.equal(prefRes.isError, undefined);
  assert.equal(rootsCalls.length, 0);
  assert.equal('roots' in prefRes.structuredContent, false);

  // Pin / unpin / clearInvalidPins recompute and return roots.
  const pinRes = await handleUpdateBrowserPrefs({ pinPath: subDir }, { stateStore, shell, browserService });
  assert.deepEqual(rootsCalls, [false]);
  assert.equal(Array.isArray(pinRes.structuredContent.roots), true);

  const unpinRes = await handleUpdateBrowserPrefs({ unpinPath: subDir }, { stateStore, shell, browserService });
  assert.deepEqual(rootsCalls, [false, false]);
  assert.equal(Array.isArray(unpinRes.structuredContent.roots), true);

  const clearRes = await handleUpdateBrowserPrefs({ clearInvalidPins: true }, { stateStore, shell, browserService });
  assert.deepEqual(rootsCalls, [false, false, false]);
  assert.equal(Array.isArray(clearRes.structuredContent.roots), true);
});

test('WSL2 paths support allowWsl, local-level listing concurrency with cold-start timeout, and recentDirs', async (t) => {
  t.after(() => resetRemoteProbeState());
  resetRemoteProbeState();

  const drives = [
    { letter: 'C', path: 'C:\\', driveType: 'fixed' },
    { letter: 'Z', path: 'Z:\\', driveType: 'network' },
  ];

  // 1) Default allowWsl=false treats WSL UNC as remote (recycle/cold-start guard); allowWsl=true allows WSL2 only.
  for (const wslPath of [
    '\\\\wsl.localhost\\Ubuntu\\home',
    '\\\\wsl$\\Ubuntu\\x',
    '\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home',
  ]) {
    assert.equal(isRemoteOrNetworkPath(wslPath, drives), true);
    assert.equal(isRemoteOrNetworkPath(wslPath, drives, { allowWsl: true }), false);
  }
  assert.equal(isRemoteOrNetworkPath('\\\\fileserver\\share\\docs', drives, { allowWsl: true }), true);
  assert.equal(isRemoteOrNetworkPath('\\\\?\\UNC\\fileserver\\share\\docs', drives, { allowWsl: true }), true);
  assert.equal(isRemoteOrNetworkPath('Z:\\team\\notes', drives, { allowWsl: true }), true);

  // 2) WSL2 directory listing enjoys local-level metadata concurrency (> 1, <= 32) while preserving cold-start readdir timeout.
  const wslProj = '\\\\wsl.localhost\\Ubuntu\\proj';
  const wslStopped = '\\\\wsl.localhost\\Stopped\\proj';
  const wslGone = '\\\\wsl.localhost\\Ubuntu\\gone';
  const makeDirent = (name, isDir = false) => ({
    name,
    isDirectory: () => isDir,
    isSymbolicLink: () => false,
    isFile: () => !isDir,
  });

  const origReaddir = fs.promises.readdir;
  const origLstat = fs.promises.lstat;
  let activeWslLstats = 0;
  let peakWslLstats = 0;
  const offlineProbes = [];

  t.mock.method(fs.promises, 'readdir', (target, opts) => {
    const s = String(target);
    if (samePath(s, wslProj)) {
      return Promise.resolve(Array.from({ length: 40 }, (_, i) => makeDirent(`f-${String(i).padStart(2, '0')}.txt`)));
    }
    if (samePath(s, wslStopped)) {
      return new Promise(() => {});
    }
    return origReaddir(target, opts);
  });

  t.mock.method(fs.promises, 'lstat', async (target, ...rest) => {
    const s = String(target);
    if (s.toLowerCase().startsWith('\\\\server\\offline')) {
      offlineProbes.push(s);
      throw Object.assign(new Error('offline'), { code: 'ENOENT' });
    }
    if (samePath(s, wslProj)) {
      return { isDirectory: () => true, isSymbolicLink: () => false, size: 0, mtimeMs: 1_700_000_000_000 };
    }
    if (samePath(s, wslGone)) {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }
    if (s.toLowerCase().startsWith(`${wslProj.toLowerCase()}\\`)) {
      activeWslLstats += 1;
      peakWslLstats = Math.max(peakWslLstats, activeWslLstats);
      try {
        await new Promise((resolve) => setImmediate(resolve));
        return { isDirectory: () => false, isSymbolicLink: () => false, size: 64, mtimeMs: 1_700_000_000_123 };
      } finally {
        activeWslLstats -= 1;
      }
    }
    return origLstat(target, ...rest);
  });

  const wslListing = await readDirectoryEntries(wslProj, { sortBy: 'mtime', remoteTimeoutMs: 500 });
  assert.equal(wslListing.entries.length, 40);
  assert.ok(peakWslLstats > 1 && peakWslLstats <= 32, `expected WSL2 listing concurrency in (1, 32], got ${peakWslLstats}`);
  assert.ok(wslListing.entries.every((e) => e.mtimeMs > 0));

  await assert.rejects(
    () => readDirectoryEntries(wslStopped, { remoteTimeoutMs: 40 }),
    /读取目录超时/
  );

  // 3) WSL2 recentDirs are admitted into default candidates and getQuickRoots while ordinary UNC remains skipped.
  const candidates = await getDefaultPathCandidatesAsync(
    { recentDirs: [wslProj, '\\\\server\\offline'] },
    drives
  );
  assert.equal(candidates.some((p) => samePath(p, wslProj)), true);
  assert.equal(candidates.some((p) => p.toLowerCase().startsWith('\\\\server\\offline')), false);
  assert.deepEqual(offlineProbes, []);

  const dir = useTempDir(t, 'win-explorer-wsl-roots-');
  const stateStore = createStateStore(path.join(dir, 'state.json'));
  stateStore.mutate((draft) => {
    draft.recentDirs = [wslProj, wslGone];
    return true;
  });
  const browserService = createBrowserService({ stateStore, getDrives: async () => drives });
  const roots = await browserService.getQuickRoots(true);
  assert.ok(roots.some((r) => samePath(r.path, wslProj) && r.category === 'recent-dir' && r.badge === '最近'));
  assert.equal(roots.some((r) => samePath(r.path, wslGone)), false);
});

test('getQuickRoots consumes drives.knownFolders with fallback and assigns 光驱 badge to cdrom drives', async (t) => {
  const dir = useTempDir(t, 'win-explorer-known-cdrom-');
  const customDesktop = path.join(dir, 'CustomDesktop');
  const customDownloads = path.join(dir, 'CustomDownloads');
  const missingDocs = path.join(dir, 'MissingDocuments');
  fs.mkdirSync(customDesktop);
  fs.mkdirSync(customDownloads);

  const home = os.homedir();
  const homeDesktop = path.join(home, 'Desktop');
  const homeDownloads = path.join(home, 'Downloads');
  const homeDocuments = path.join(home, 'Documents');

  const drives = [
    { letter: 'C', path: 'C:\\', driveType: 'fixed' },
    { letter: 'E', path: 'E:\\', driveType: 'cdrom', label: 'Win11_ISO' },
  ];
  drives.knownFolders = {
    desktop: customDesktop,
    downloads: customDownloads,
    documents: missingDocs,
  };

  const origLstat = fs.promises.lstat;
  const probedHomeFolders = [];
  t.mock.method(fs.promises, 'lstat', (target, ...rest) => {
    const s = String(target);
    if (samePath(s, homeDesktop) || samePath(s, homeDownloads) || samePath(s, homeDocuments)) {
      probedHomeFolders.push(s);
    }
    if (samePath(s, homeDocuments) || samePath(s, 'E:\\')) {
      return Promise.resolve({
        isDirectory: () => true,
        isSymbolicLink: () => false,
        size: 0,
        mtimeMs: 1_700_000_000_000,
      });
    }
    return origLstat(target, ...rest);
  });

  const stateStore = createStateStore(path.join(dir, 'state.json'));
  const browserService = createBrowserService({ stateStore, getDrives: async () => drives });
  const roots = await browserService.getQuickRoots(true);

  const desktopRoot = roots.find((r) => r.label === '桌面');
  const downloadsRoot = roots.find((r) => r.label === '下载');
  const documentsRoot = roots.find((r) => r.label === '文档');
  const cdromRoot = roots.find((r) => samePath(r.path, 'E:\\'));

  assert.ok(desktopRoot && samePath(desktopRoot.path, customDesktop) && desktopRoot.category === 'system');
  assert.ok(downloadsRoot && samePath(downloadsRoot.path, customDownloads) && downloadsRoot.category === 'system');
  assert.ok(documentsRoot && samePath(documentsRoot.path, homeDocuments) && documentsRoot.category === 'system');
  assert.equal(probedHomeFolders.some((p) => samePath(p, homeDesktop)), false, 'valid knownFolders.desktop must skip fallback probe');
  assert.equal(probedHomeFolders.some((p) => samePath(p, homeDownloads)), false, 'valid knownFolders.downloads must skip fallback probe');
  assert.equal(probedHomeFolders.some((p) => samePath(p, homeDocuments)), true, 'invalid knownFolders.documents must fall back to resolveUserFolderAsync');

  assert.deepEqual(cdromRoot, {
    label: 'E: Win11_ISO',
    path: 'E:\\',
    category: 'drive',
    badge: '光驱',
  });
  assert.equal(isRemoteOrNetworkPath('E:\\setup.exe', drives), false);
});

test('resolveUniquePathEntries and resolveEntryListWithMeta support dedupeWithLocation without breaking default path-only dedupe', async (t) => {
  assert.equal(normalizeEntryLocation('#L10'), 'L10');
  assert.equal(normalizeEntryLocation('  l10  '), 'L10');
  assert.equal(normalizeEntryLocation('#l10:5-l12:8'), 'L10:5-L12:8');
  assert.equal(normalizeEntryLocation('   '), '');
  assert.equal(normalizeEntryLocation('#'), '');
  assert.equal(normalizeEntryLocation(null), '');

  const dir = useTempDir(t, 'win-explorer-loc-dedupe-');
  const fileA = path.join(dir, 'a.js');
  const fileLiteralHash = path.join(dir, 'a.js#L9');
  fs.writeFileSync(fileA, 'line1\nline2\n', 'utf8');
  fs.writeFileSync(fileLiteralHash, 'literal filename with #L9\n', 'utf8');

  const getLoc = (entry) => (entry && typeof entry === 'object' && entry.line ? `L${entry.line}` : '');

  // 1) Default dedupeWithLocation=false preserves legacy path-only deduplication.
  const legacy = await resolveUniquePathEntries([`${fileA}#L10`, `${fileA}#L85`]);
  assert.equal(legacy.entries.length, 1);
  assert.equal(legacy.entries[0].location, 'L10');

  // 2) dedupeWithLocation=true retains distinct lines on the same file (both #L suffix and { line } objects).
  const multiLines = await resolveEntryListWithMeta(
    [
      { path: fileA, line: 10 },
      { path: fileA, line: 85 },
      `${fileA}#L120`,
    ],
    {
      dedupeWithLocation: true,
      getLocation: getLoc,
      mapItem: (meta, resolvedEntry) => ({
        ...meta,
        location: resolvedEntry.location || (resolvedEntry.entry?.line ? `L${resolvedEntry.entry.line}` : null),
      }),
    }
  );
  assert.equal(multiLines.items.length, 3);
  assert.deepEqual(multiLines.items.map((it) => it.location), ['L10', 'L85', 'L120']);

  // 3) #L10 and { path, line: 10 } merge into 1 entry in either order.
  const mergedA = await resolveUniquePathEntries(
    [`${fileA}#L10`, { path: fileA, line: 10 }, `${fileA}#l10`],
    { dedupeWithLocation: true, getLocation: getLoc }
  );
  assert.equal(mergedA.entries.length, 1);
  assert.equal(mergedA.entries[0].location, 'L10');

  const mergedB = await resolveUniquePathEntries(
    [{ path: fileA, line: 10 }, `${fileA}#L10`],
    { dedupeWithLocation: true, getLocation: getLoc }
  );
  assert.equal(mergedB.entries.length, 1);
  assert.equal(mergedB.entries[0].entry.line, 10);

  // 4) Literal on-disk filename "a.js#L9" never collides with ({ path: "a.js", line: 9 }).
  const isolated = await resolveEntryListWithMeta(
    [
      fileLiteralHash,
      { path: fileA, line: 9 },
    ],
    {
      dedupeWithLocation: true,
      getLocation: getLoc,
      mapItem: (meta, resolvedEntry) => ({
        ...meta,
        location: resolvedEntry.location || (resolvedEntry.entry?.line ? `L${resolvedEntry.entry.line}` : null),
      }),
    }
  );
  assert.equal(isolated.items.length, 2);
  assert.equal(samePath(isolated.items[0].path, fileLiteralHash), true);
  assert.equal(isolated.items[0].location, null);
  assert.equal(samePath(isolated.items[1].path, fileA), true);
  assert.equal(isolated.items[1].location, 'L9');

  // 5) Overflow counting past maxLen accurately deduplicates location-scoped entries.
  const capped = await resolveUniquePathEntries(
    [
      `${fileA}#L1`,
      `${fileA}#L2`,
      `${fileA}#L1`,
      { path: fileA, line: 2 },
      `${fileA}#L3`,
      `${fileA}#L4`,
      { path: fileA, line: 3 },
      `${fileA}#l4`,
    ],
    {
      maxLen: 2,
      dedupeWithLocation: true,
      getLocation: getLoc,
    }
  );
  assert.equal(capped.entries.length, 2);
  assert.equal(capped.truncated, true);
  assert.equal(capped.omittedCount, 2);
});

test('collectRecentArtifacts extracts metadata summaries, Markdown H1 / HTML title semantics, categories, and conversation groups', async (t) => {
  const brain = useTempDir(t, 'win-explorer-art-sem-');
  const convA = path.join(brain, 'aaaaaaaa-1111-2222-3333-444444444444');
  const convB = path.join(brain, 'bbbbbbbb-1111-2222-3333-444444444444');
  fs.mkdirSync(path.join(convA, 'scratch'), { recursive: true });
  fs.mkdirSync(convB, { recursive: true });

  const planMd = path.join(convA, 'implementation_plan.md');
  fs.writeFileSync(
    planMd,
    '---\nauthor: test\n---\n\n# Batch 3A **架构设计**\n\n正文内容\n',
    'utf8'
  );
  fs.writeFileSync(
    `${planMd}.metadata.json`,
    JSON.stringify({
      ArtifactType: 'ARTIFACT_TYPE_IMPLEMENTATION_PLAN',
      Summary: '实现大日志 Tail、编码切换与最近产出语义化。',
    }),
    'utf8'
  );

  const chartHtml = path.join(convA, 'report.html');
  fs.writeFileSync(chartHtml, '<!doctype html><html><head><title>性能 &amp; 对比报告</title></head><body>ok</body></html>', 'utf8');

  const scratchTxt = path.join(convA, 'scratch', 'tmp.md');
  fs.writeFileSync(scratchTxt, '# 临时草稿\n', 'utf8');

  const shotPng = path.join(convB, 'preview.png');
  fs.writeFileSync(shotPng, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const res = await collectRecentArtifacts({ brainDirOverride: brain, forceRefresh: true });
  assert.equal(res.items.length, 4);
  assert.equal(Array.isArray(res.conversations), true);
  assert.equal(res.conversations.length, 2);

  const byName = new Map(res.items.map((it) => [it.name, it]));
  const planItem = byName.get('implementation_plan.md');
  assert.equal(planItem.title, 'Batch 3A 架构设计');
  assert.equal(planItem.summary, '实现大日志 Tail、编码切换与最近产出语义化。');
  assert.equal(planItem.artifactType, 'ARTIFACT_TYPE_IMPLEMENTATION_PLAN');
  assert.equal(planItem.artifactCategory, 'doc');
  assert.equal(planItem.conversationTitle, 'Batch 3A 架构设计');

  const htmlItem = byName.get('report.html');
  assert.equal(htmlItem.title, '性能 & 对比报告');
  assert.equal(htmlItem.artifactCategory, 'html');
  assert.equal(htmlItem.conversationTitle, 'Batch 3A 架构设计');

  const scratchItem = byName.get('tmp.md');
  assert.equal(scratchItem.artifactCategory, 'scratch');

  const imgItem = byName.get('preview.png');
  assert.equal(imgItem.artifactCategory, 'image');
  assert.equal(imgItem.conversationTitle, 'bbbbbbbb');
});

test('readDirectoryEntries supports offset/limit pagination with hasMore, truncated, and windowed pre-lstat', async (t) => {
  const dir = useTempDir(t, 'win-explorer-page-');
  for (let i = 0; i < 25; i += 1) {
    fs.writeFileSync(path.join(dir, `file-${String(i).padStart(2, '0')}.txt`), `body-${i}`, 'utf8');
  }

  let lstatCalls = 0;
  const origLstat = fs.promises.lstat;
  t.mock.method(fs.promises, 'lstat', async (target, ...rest) => {
    const s = String(target);
    if (s.toLowerCase().startsWith(dir.toLowerCase()) && !samePath(s, dir)) {
      lstatCalls += 1;
    }
    return origLstat(target, ...rest);
  });

  // Page 1: [0, 10)
  const p1 = await readDirectoryEntries(dir, { sortBy: 'name', sortDir: 'asc', offset: 0, limit: 10 });
  assert.equal(p1.totalCount, 25);
  assert.equal(p1.offset, 0);
  assert.equal(p1.limit, 10);
  assert.equal(p1.hasMore, true);
  assert.equal(p1.truncated, true);
  assert.equal(p1.entries.length, 10);
  assert.equal(p1.entries[0].name, 'file-00.txt');
  assert.equal(p1.entries[9].name, 'file-09.txt');
  assert.equal(lstatCalls, 10, 'page 1 must only lstat the [0, 10) window');

  // Page 2: [10, 20)
  lstatCalls = 0;
  const p2 = await readDirectoryEntries(dir, { sortBy: 'name', sortDir: 'asc', offset: 10, limit: 10 });
  assert.equal(p2.totalCount, 25);
  assert.equal(p2.offset, 10);
  assert.equal(p2.limit, 10);
  assert.equal(p2.hasMore, true);
  assert.equal(p2.truncated, true);
  assert.equal(p2.entries.length, 10);
  assert.equal(p2.entries[0].name, 'file-10.txt');
  assert.equal(p2.entries[9].name, 'file-19.txt');
  assert.equal(lstatCalls, 10, 'page 2 must only lstat the [10, 20) window');

  // Page 3 (tail): [20, 25)
  lstatCalls = 0;
  const p3 = await readDirectoryEntries(dir, { sortBy: 'name', sortDir: 'asc', offset: 20, limit: 10 });
  assert.equal(p3.totalCount, 25);
  assert.equal(p3.offset, 20);
  assert.equal(p3.limit, 10);
  assert.equal(p3.hasMore, false);
  assert.equal(p3.truncated, false);
  assert.equal(p3.entries.length, 5);
  assert.equal(p3.entries[0].name, 'file-20.txt');
  assert.equal(p3.entries[4].name, 'file-24.txt');
  assert.equal(lstatCalls, 5, 'tail page must only lstat remaining 5 entries');

  // Past end: offset >= totalCount returns [] with 0 lstats
  lstatCalls = 0;
  const pastEnd = await readDirectoryEntries(dir, { sortBy: 'name', offset: 100, limit: 10 });
  assert.equal(pastEnd.totalCount, 25);
  assert.equal(pastEnd.offset, 100);
  assert.equal(pastEnd.hasMore, false);
  assert.equal(pastEnd.truncated, false);
  assert.deepEqual(pastEnd.entries, []);
  assert.equal(lstatCalls, 0);

  // sortBy=size pagination + clamping edge cases
  const bySizePage = await readDirectoryEntries(dir, { sortBy: 'size', offset: -5, limit: 99999 });
  assert.equal(bySizePage.offset, 0);
  assert.equal(bySizePage.limit, 5000);
  assert.equal(bySizePage.hasMore, false);
  assert.equal(bySizePage.entries.length, 25);

  const clampedMin = await readDirectoryEntries(dir, { sortBy: 'size', offset: 5, limit: 0 });
  assert.equal(clampedMin.offset, 5);
  assert.equal(clampedMin.limit, 1);
  assert.equal(clampedMin.entries.length, 1);
  assert.equal(clampedMin.hasMore, true);
});

test('Batch 4B: readDirectoryEntries uses listDirectoryFast with zero lstat calls and falls back cleanly on error or remote/recursive', async (t) => {
  const dir = useTempDir(t, 'win-explorer-fast-dir-');
  fs.writeFileSync(path.join(dir, 'fallback-only.txt'), 'fallback', 'utf8');

  let lstatCalls = 0;
  let readdirCalls = 0;
  const origLstat = fs.promises.lstat;
  const origReaddir = fs.promises.readdir;
  t.mock.method(fs.promises, 'lstat', async (...args) => {
    lstatCalls += 1;
    return origLstat(...args);
  });
  t.mock.method(fs.promises, 'readdir', async (...args) => {
    readdirCalls += 1;
    return origReaddir(...args);
  });

  const fastCalls = [];
  const fakeFastList = async (targetDir, opts) => {
    fastCalls.push([targetDir, opts]);
    return [
      { name: 'z-folder', isDirectory: true, isHidden: false, isSystem: false, size: 0, mtimeMs: 1000, isSymlink: false, reparseTag: 0, isCloudPlaceholder: false },
      { name: 'a-folder', isDirectory: true, isHidden: false, isSystem: false, size: 0, mtimeMs: 2000, isSymlink: false, reparseTag: 0, isCloudPlaceholder: false },
      { name: 'small.txt', isDirectory: false, isHidden: false, isSystem: false, size: 10, mtimeMs: 3000, isSymlink: false, reparseTag: 0, isCloudPlaceholder: false },
      { name: 'big.md', isDirectory: false, isHidden: false, isSystem: false, size: 5000, mtimeMs: 4000, isSymlink: false, reparseTag: 0, isCloudPlaceholder: true },
      { name: '.env', isDirectory: false, isHidden: true, isSystem: false, size: 42, mtimeMs: 5000, isSymlink: false, reparseTag: 0, isCloudPlaceholder: false },
      { name: 'ntfs-sys.dat', isDirectory: false, isHidden: false, isSystem: true, size: 99, mtimeMs: 6000, isSymlink: false, reparseTag: 0, isCloudPlaceholder: false },
      { name: 'desktop.ini', isDirectory: false, isHidden: false, isSystem: false, size: 12, mtimeMs: 7000, isSymlink: false, reparseTag: 0, isCloudPlaceholder: false },
    ];
  };

  // 1) Local non-recursive listing uses fast path with ZERO lstat & ZERO readdir calls!
  const visible = await readDirectoryEntries(dir, {
    showHidden: false,
    sortBy: 'size',
    sortDir: 'desc',
    listDirectoryFast: fakeFastList,
  });
  assert.equal(lstatCalls, 0, 'fast path must perform zero fs.promises.lstat calls');
  assert.equal(readdirCalls, 0, 'fast path must perform zero fs.promises.readdir calls');
  assert.equal(fastCalls.length, 1);
  assert.deepEqual(fastCalls[0][1], { includeHidden: false });
  assert.deepEqual(
    visible.entries.map((e) => e.name),
    ['z-folder', 'a-folder', 'big.md', 'small.txt']
  );
  assert.equal(visible.entries[2].size, 5000);
  assert.equal(visible.entries[2].isCloudPlaceholder, true);
  assert.equal(visible.entries[3].ext, '.txt');
  assert.equal(visible.totalCount, 4);

  // 2) showHidden=true + query + pagination on fast path.
  const paged = await readDirectoryEntries(dir, {
    showHidden: true,
    sortBy: 'name',
    sortDir: 'asc',
    offset: 1,
    limit: 2,
    listDirectoryFast: fakeFastList,
  });
  assert.equal(lstatCalls, 0);
  assert.equal(paged.totalCount, 7);
  assert.equal(paged.entries.length, 2);
  assert.equal(paged.hasMore, true);
  assert.equal(paged.truncated, true);

  const queried = await readDirectoryEntries(dir, {
    showHidden: true,
    query: 'big',
    listDirectoryFast: fakeFastList,
  });
  assert.deepEqual(queried.entries.map((e) => e.name), ['big.md']);

  // 3) createBrowserService forwards listDirectoryFast cleanly.
  const stateStore = createStateStore(path.join(dir, 'state.json'));
  const browserService = createBrowserService({
    stateStore,
    getDrives: async () => [{ letter: path.parse(dir).root[0], path: path.parse(dir).root, driveType: 'fixed' }],
    getCachedDrives: () => [{ letter: path.parse(dir).root[0], path: path.parse(dir).root, driveType: 'fixed' }],
    listDirectoryFast: fakeFastList,
  });
  const svcListing = await browserService.readDirectoryEntries(dir, { showHidden: false });
  assert.equal(lstatCalls, 0);
  assert.equal(svcListing.totalCount, 4);

  // 4) Graceful fallback to Node readdir + lstat when listDirectoryFast returns null (cold/warming/busy) or rejects.
  let nullFallbackCalls = 0;
  const coldFallback = await readDirectoryEntries(dir, {
    showHidden: false,
    listDirectoryFast: async () => {
      nullFallbackCalls += 1;
      return null;
    },
  });
  assert.equal(nullFallbackCalls, 1);
  assert.equal(readdirCalls, 1, 'null return from cold listDirectoryFast must immediately fall back to fs.promises.readdir');
  assert.ok(lstatCalls >= 1, 'null fallback must stat entries via Node fs.promises.lstat');
  assert.ok(coldFallback.entries.some((e) => e.name === 'fallback-only.txt'));

  const readdirBeforeThrow = readdirCalls;
  const lstatBeforeThrow = lstatCalls;
  const fallback = await readDirectoryEntries(dir, {
    showHidden: false,
    listDirectoryFast: async () => {
      throw new Error('Win32 fast list timeout');
    },
  });
  assert.ok(readdirCalls > readdirBeforeThrow, 'fallback must invoke fs.promises.readdir');
  assert.ok(lstatCalls > lstatBeforeThrow, 'fallback must invoke fs.promises.lstat');
  assert.ok(fallback.entries.some((e) => e.name === 'fallback-only.txt'));

  // 5) Remote paths and recursive searches bypass listDirectoryFast.
  const callsBeforeSkip = fastCalls.length;
  const rootLetter = path.parse(dir).root[0].toUpperCase();
  const remoteDrives = [{ letter: rootLetter, path: `${rootLetter}:\\`, driveType: 'network' }];
  await readDirectoryEntries(dir, {
    knownDrives: remoteDrives,
    listDirectoryFast: fakeFastList,
  });
  await readDirectoryEntries(dir, {
    query: 'fallback',
    recursive: true,
    listDirectoryFast: fakeFastList,
  });
  assert.equal(fastCalls.length, callsBeforeSkip, 'remote and recursive listings must skip listDirectoryFast');
});

test('readDirectoryEntries resolves symlinks in listDirectoryFast while keeping regular entries zero-lstat', async (t) => {
  const dir = useTempDir(t, 'win-explorer-fast-symlink-');
  const realDirTarget = path.join(dir, 'target-dir');
  fs.mkdirSync(realDirTarget);
  const dirJunction = path.join(dir, 'dir-link');
  fs.symlinkSync(realDirTarget, dirJunction, 'junction');

  const brokenDirTarget = path.join(dir, 'missing-dir-target');
  fs.mkdirSync(brokenDirTarget);
  const brokenLink = path.join(dir, 'broken-link');
  fs.symlinkSync(brokenDirTarget, brokenLink, 'junction');
  fs.rmdirSync(brokenDirTarget);

  const fileLink = path.join(dir, 'file-link.txt');
  const probedPaths = [];
  const origLstat = fs.promises.lstat;
  const origStat = fs.promises.stat;
  t.mock.method(fs.promises, 'lstat', async (p, ...rest) => {
    probedPaths.push(String(p));
    if (samePath(String(p), fileLink)) {
      return {
        isSymbolicLink: () => true,
        isDirectory: () => false,
        size: 0,
        mtimeMs: 1700000100000,
      };
    }
    return origLstat.call(fs.promises, p, ...rest);
  });
  t.mock.method(fs.promises, 'stat', async (p, ...rest) => {
    if (samePath(String(p), fileLink)) {
      return {
        isSymbolicLink: () => false,
        isDirectory: () => false,
        size: 4096,
        mtimeMs: 1700000200000,
      };
    }
    return origStat.call(fs.promises, p, ...rest);
  });

  const listing = await readDirectoryEntries(dir, {
    showHidden: false,
    listDirectoryFast: async () => [
      { name: 'regular.txt', isDirectory: false, isHidden: false, isSystem: false, size: 123, mtimeMs: 1000, isSymlink: false, reparseTag: 0, isCloudPlaceholder: false },
      { name: 'file-link.txt', isDirectory: false, isHidden: false, isSystem: false, size: 0, mtimeMs: 2000, isSymlink: true, reparseTag: 0xa000000c, isCloudPlaceholder: false },
      { name: 'dir-link', isDirectory: true, isHidden: false, isSystem: false, size: 0, mtimeMs: 3000, isSymlink: true, reparseTag: 0xa0000003, isCloudPlaceholder: false },
      { name: 'broken-link', isDirectory: true, isHidden: false, isSystem: false, size: 0, mtimeMs: 4000, isSymlink: true, reparseTag: 0xa0000003, isCloudPlaceholder: false },
    ],
  });

  assert.equal(
    probedPaths.some((p) => p.toLowerCase().endsWith('regular.txt')),
    false,
    'regular non-symlink entries in listDirectoryFast must remain zero-lstat'
  );
  assert.equal(probedPaths.length, 3, 'only the 3 symlink entries should be probed');

  const byName = new Map(listing.entries.map((e) => [e.name, e]));
  const regular = byName.get('regular.txt');
  const fileSym = byName.get('file-link.txt');
  const dirSym = byName.get('dir-link');
  const brokenSym = byName.get('broken-link');

  assert.equal(regular.size, 123);
  assert.equal(regular.isBrokenLink, false);
  assert.ok(regular.fileUri);

  assert.equal(fileSym.isSymlink, true);
  assert.equal(fileSym.isDirectory, false);
  assert.equal(fileSym.isBrokenLink, false);
  assert.equal(fileSym.size, 4096, 'file symlink must resolve real target size instead of 0');
  assert.ok(fileSym.fileUri);

  assert.equal(dirSym.isSymlink, true);
  assert.equal(dirSym.isDirectory, true);
  assert.equal(dirSym.isBrokenLink, false);
  assert.equal(dirSym.size, 0);
  assert.equal(dirSym.ext, '');
  assert.ok(dirSym.fileUri);

  assert.equal(brokenSym.isSymlink, true);
  assert.equal(brokenSym.isBrokenLink, true);
  assert.equal(brokenSym.fileUri, null, 'broken symlink must omit fileUri (null)');
});

test('readDirectoryEntries integrates runFastFileSearch (es/rg) with pagination, hidden filtering, and BFS fallback', async (t) => {
  const dir = useTempDir(t, 'win-explorer-fast-search-');
  const subA = path.join(dir, 'alpha');
  const subB = path.join(dir, 'beta');
  const hiddenDir = path.join(dir, '.secret');
  fs.mkdirSync(subA);
  fs.mkdirSync(subB);
  fs.mkdirSync(hiddenDir);

  const f1 = path.join(subA, 'match-01.txt');
  const f2 = path.join(subA, 'match-02.txt');
  const f3 = path.join(subB, 'match-03.txt');
  const fHidden = path.join(hiddenDir, 'match-hidden.txt');
  const fMissing = path.join(subB, 'match-deleted.txt');
  fs.writeFileSync(f1, '1', 'utf8');
  fs.writeFileSync(f2, '12', 'utf8');
  fs.writeFileSync(f3, '123', 'utf8');
  fs.writeFileSync(fHidden, 'secret', 'utf8');

  const searchCalls = [];
  const fakeRgSearch = async (targetDir, q, opts) => {
    searchCalls.push([targetDir, q, opts]);
    return {
      ok: true,
      engine: 'rg',
      paths: [f3, f1, f2, fHidden, fMissing],
    };
  };

  // 1) Local recursive search uses runFastFileSearch, filters hidden + missing, sorts & paginates, reports searchEngine.
  const page1 = await readDirectoryEntries(dir, {
    query: 'match',
    recursive: true,
    showHidden: false,
    sortBy: 'name',
    sortDir: 'asc',
    offset: 0,
    limit: 2,
    runFastFileSearch: fakeRgSearch,
  });
  assert.equal(searchCalls.length, 1);
  assert.equal(samePath(searchCalls[0][0], dir), true);
  assert.equal(searchCalls[0][1], 'match');
  assert.deepEqual(searchCalls[0][2], { includeHidden: false, maxMatches: 800, timeoutMs: 2000 });
  assert.equal(page1.recursive, true);
  assert.equal(page1.searchEngine, 'rg');
  assert.equal(page1.totalCount, 3);
  assert.equal(page1.hasMore, true);
  assert.deepEqual(page1.entries.map((e) => e.name), ['match-01.txt', 'match-02.txt']);

  const page2 = await readDirectoryEntries(dir, {
    query: 'match',
    recursive: true,
    showHidden: true,
    sortBy: 'size',
    sortDir: 'desc',
    offset: 0,
    limit: 2,
    runFastFileSearch: async () => ({
      ok: true,
      engine: 'es',
      paths: [f1, f2, f3, fHidden],
    }),
  });
  assert.equal(page2.searchEngine, 'es');
  assert.equal(page2.totalCount, 4);
  assert.equal(page2.hasMore, true);
  assert.deepEqual(page2.entries.map((e) => e.name), ['match-hidden.txt', 'match-03.txt']);

  // 2) createBrowserService forwards runFastFileSearch cleanly.
  const stateStore = createStateStore(path.join(dir, 'state.json'));
  const browserService = createBrowserService({
    stateStore,
    getDrives: async () => [{ letter: path.parse(dir).root[0], path: path.parse(dir).root, driveType: 'fixed' }],
    getCachedDrives: () => [{ letter: path.parse(dir).root[0], path: path.parse(dir).root, driveType: 'fixed' }],
    runFastFileSearch: fakeRgSearch,
  });
  const svcRes = await browserService.readDirectoryEntries(dir, { query: 'match', recursive: true });
  assert.equal(svcRes.searchEngine, 'rg');
  assert.equal(svcRes.totalCount, 3);

  // 3) Graceful fallback to BFS when runFastFileSearch returns ok:false or throws.
  const failRes = await readDirectoryEntries(dir, {
    query: 'match',
    recursive: true,
    runFastFileSearch: async () => ({ ok: false, error: 'es unavailable' }),
  });
  assert.equal(failRes.searchEngine, undefined);
  assert.equal(failRes.totalCount, 3);

  const throwRes = await readDirectoryEntries(dir, {
    query: 'match',
    recursive: true,
    runFastFileSearch: async () => {
      throw new Error('spawn ENOENT');
    },
  });
  assert.equal(throwRes.searchEngine, undefined);
  assert.equal(throwRes.totalCount, 3);

  // 4) Remote paths bypass runFastFileSearch and fall back to BFS.
  const callsBeforeRemote = searchCalls.length;
  const rootLetter = path.parse(dir).root[0].toUpperCase();
  const remoteDrives = [{ letter: rootLetter, path: `${rootLetter}:\\`, driveType: 'network' }];
  const remoteRes = await readDirectoryEntries(dir, {
    query: 'match',
    recursive: true,
    knownDrives: remoteDrives,
    runFastFileSearch: fakeRgSearch,
  });
  assert.equal(searchCalls.length, callsBeforeRemote, 'remote directories must skip runFastFileSearch');
  assert.equal(remoteRes.searchEngine, undefined);
  assert.equal(remoteRes.totalCount, 3);

  // 5) Truncation from runFastFileSearch propagates to truncated/searchTruncated without falsely reporting searchTimedOut.
  const truncRes = await readDirectoryEntries(dir, {
    query: 'match',
    recursive: true,
    offset: 0,
    limit: 50,
    runFastFileSearch: async () => ({
      ok: true,
      engine: 'es',
      paths: [f1, f2],
      truncated: true,
      timedOut: false,
    }),
  });
  assert.equal(truncRes.searchEngine, 'es');
  assert.equal(truncRes.totalCount, 2);
  assert.equal(truncRes.entries.length, 2);
  assert.equal(truncRes.hasMore, false);
  assert.equal(truncRes.truncated, true);
  assert.equal(truncRes.searchTruncated, true);
  assert.equal(truncRes.searchTimedOut, false);

  // 5b) Real timeout from runFastFileSearch sets searchTimedOut=true independently.
  const timeoutRes = await readDirectoryEntries(dir, {
    query: 'match',
    recursive: true,
    offset: 0,
    limit: 50,
    runFastFileSearch: async () => ({
      ok: true,
      engine: 'rg',
      paths: [f1],
      truncated: false,
      timedOut: true,
    }),
  });
  assert.equal(timeoutRes.searchTimedOut, true);
  assert.equal(timeoutRes.searchTruncated, undefined);

  // 6) When es.exe returns a truncated set completely saturated by hidden dirs, fall back to BFS instead of returning 0.
  const saturatedRes = await readDirectoryEntries(dir, {
    query: 'match',
    recursive: true,
    showHidden: false,
    runFastFileSearch: async () => ({
      ok: true,
      engine: 'es',
      paths: [fHidden],
      truncated: true,
    }),
  });
  assert.equal(saturatedRes.searchEngine, undefined);
  assert.equal(saturatedRes.totalCount, 3);
  assert.deepEqual(saturatedRes.entries.map((e) => e.name), ['match-01.txt', 'match-02.txt', 'match-03.txt']);
});
