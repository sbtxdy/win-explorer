import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { collectRecentArtifacts } from '../server/artifacts.mjs';
import {
  createBrowserService,
  findDriveByPath,
  getDefaultPathCandidatesAsync,
  isRemoteOrNetworkPath,
  readDefaultDirectory,
  readDirectoryEntries,
  resolveExplicitPath,
} from '../server/fs-browse.mjs';
import { buildInlineItems, normalizeStatusBadge } from '../server/inline-card.mjs';
import { resetRemoteProbeState, samePath } from '../server/paths.mjs';
import { createStateStore } from '../server/state.mjs';
import { handleUpdateBrowserPrefs } from '../server/tools/browser-tools.mjs';
import { resolveDrivesForPaths } from '../server/tools/common.mjs';
import { makeTempDir } from './helpers/fixtures.mjs';

test('resolveExplicitPath throws on missing path and highlights file path', async () => {
  const dir = makeTempDir();
  try {
    const file = path.join(dir, 'hello.txt');
    fs.writeFileSync(file, 'hi', 'utf8');

    const resDir = await resolveExplicitPath(dir);
    assert.equal(samePath(resDir.dirPath, dir), true);
    assert.equal(resDir.highlightPath, null);

    const resFile = await resolveExplicitPath(file);
    assert.equal(samePath(resFile.dirPath, dir), true);
    assert.equal(samePath(resFile.highlightPath, file), true);

    await assert.rejects(() => resolveExplicitPath(path.join(dir, 'nope.txt')), /路径不存在/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readDirectoryEntries filters hidden files, sorts directories first, and applies query', async () => {
  const dir = makeTempDir();
  try {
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
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('collectRecentArtifacts excludes .metadata.json and .resolved* snapshots by default', async () => {
  const brain = makeTempDir();
  try {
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
  } finally {
    fs.rmSync(brain, { recursive: true, force: true });
  }
});

test('buildInlineItems supports rich items, dedupes before 200 cap, computes common sourceDir, and tracks parentExists', async () => {
  const dir = makeTempDir();
  try {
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

    // Explicitly passing blank-only paths must return an empty card, not fall through to brain artifacts.
    const blankOnly = await buildInlineItems({ paths: ['   ', ''] });
    assert.equal(blankOnly.items.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('collectRecentArtifacts reports true totalConversations and expands scan cap when searching', async () => {
  const brain = makeTempDir();
  try {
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
  } finally {
    fs.rmSync(brain, { recursive: true, force: true });
  }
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
  const dir = makeTempDir();
  try {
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
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('quick roots see external pins immediately and cleanup preserves recreated and network pins', async () => {
  const dir = makeTempDir();
  try {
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
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('partial fallback drives skip unprobed drive letters without fs.statSync, avoid 10s root cache, and readDefaultDirectory awaits getDrives', async (t) => {
  const dir = makeTempDir();
  try {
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
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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

test('getQuickRoots prioritizes explicit pinnedPaths over recentDirs so pinned recent folders display as pinned', async () => {
  const dir = makeTempDir();
  try {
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
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('recursive remote directory search reads root only once and grants fresh metadata budget after scan', async (t) => {
  const dir = makeTempDir();
  try {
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
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('getQuickRoots, readDefaultDirectory, and clearInvalidPins avoid fs.statSync, bound hanging local symlinks, and probe outside state lock', async (t) => {
  const dir = makeTempDir();
  try {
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

    const syncStatHits = [];
    const origStatSync = fs.statSync;
    t.mock.method(fs, 'statSync', (target, ...rest) => {
      const s = String(target);
      if (!samePath(s, stateFile) && !samePath(s, lockFile) && !s.endsWith('.tmp')) {
        syncStatHits.push(s);
      }
      return origStatSync(target, ...rest);
    });

    let probedWhileLocked = false;
    const origLstat = fs.promises.lstat;
    const origStat = fs.promises.stat;
    t.mock.method(fs.promises, 'lstat', (target, ...rest) => {
      if (fs.existsSync(lockFile)) probedWhileLocked = true;
      if (samePath(String(target), hangingLink)) {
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
      if (fs.existsSync(lockFile)) probedWhileLocked = true;
      if (samePath(String(target), hangingLink)) {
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
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readDefaultDirectory with requestedDirVerified skips re-probing target and fallback candidates until needed', async (t) => {
  const dir = makeTempDir();
  try {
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
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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
  const dir = makeTempDir();
  try {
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
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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
  const dir = makeTempDir();
  try {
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
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('collectRecentArtifacts runs fully asynchronously without sync stat/readdir calls', async (t) => {
  const brain = makeTempDir('win-explorer-brain-');
  try {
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
  } finally {
    fs.rmSync(brain, { recursive: true, force: true });
  }
});
