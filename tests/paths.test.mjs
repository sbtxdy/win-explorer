import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildBreadcrumbs,
  clearRemoteNegativeCache,
  computeCommonDir,
  computeRelativePath,
  dedupePaths,
  inspectFilePathAsync,
  isFsRoot,
  isHiddenName,
  isInternalArtifactFile,
  isWslPath,
  normalizePathValue,
  parsePathReferenceLexical,
  pathExistsAsync,
  pathKey,
  probeEntryMetadata,
  readEntryMetadata,
  resetRemoteProbeState,
  resolvePathAsync,
  runRemoteIo,
  samePath,
  TIMEOUT_SENTINEL,
  toSafeFileUri,
} from '../server/paths.mjs';
import { makeTempDir, useTempDir } from './helpers/fixtures.mjs';

test('normalizePathValue and samePath handle Windows casing and trailing slashes', () => {
  assert.equal(normalizePathValue('d:\\foo\\bar\\'), 'D:\\foo\\bar');
  assert.equal(normalizePathValue('d:\\'), 'D:\\');
  assert.equal(samePath('d:\\Demo\\File.txt', 'D:\\demo\\file.txt'), true);
  assert.equal(samePath('D:\\Demo\\A', 'D:\\Demo\\B'), false);
  const longExtUnc = `\\\\?\\unc\\srv\\share\\${'a'.repeat(260)}`;
  assert.equal(normalizePathValue(longExtUnc).startsWith('\\\\?\\UNC\\srv\\share\\'), true);
});

test('resolvePathAsync supports quotes, file:// URIs, Git Bash paths, tilde, baseDir, and bare drive letters', async () => {
  assert.equal((await resolvePathAsync('"d:\\work\\file.txt"')).path, 'D:\\work\\file.txt');
  assert.equal((await resolvePathAsync("'d:\\work\\file.txt'")).path, 'D:\\work\\file.txt');
  assert.equal((await resolvePathAsync('/d/work/demo')).path, 'D:\\work\\demo');
  assert.equal((await resolvePathAsync('/d')).path, 'D:\\');
  assert.equal((await resolvePathAsync('d:')).path, 'D:\\');
  assert.equal((await resolvePathAsync('file:///D:/work/hello%20world.txt')).path, 'D:\\work\\hello world.txt');
  assert.equal((await resolvePathAsync('FILE:///D:/work/upper.txt#L10-L20')).path, 'D:\\work\\upper.txt');
  assert.equal((await resolvePathAsync('server/tools/index.mjs', 'D:\\repo')).path, 'D:\\repo\\server\\tools\\index.mjs');
  assert.equal((await resolvePathAsync('D:\\other\\x.mjs', 'D:\\repo')).path, 'D:\\other\\x.mjs');
  assert.equal((await resolvePathAsync('~')).path, normalizePathValue(os.homedir()));
  assert.equal(
    (await resolvePathAsync('~/sub/item.md')).path,
    normalizePathValue(path.join(os.homedir(), 'sub', 'item.md'))
  );

  // Tolerate line/range suffixes only when stripped path exists on disk unless allowMissing is set.
  const tmpDir = makeTempDir('win-explorer-expand-');
  try {
    const targetFile = path.join(tmpDir, 'demo.mjs');
    fs.writeFileSync(targetFile, 'export {}\n', 'utf8');
    const fromHome = path.relative(os.homedir(), targetFile);
    if (!path.isAbsolute(fromHome)) {
      assert.equal(samePath((await resolvePathAsync('~/' + fromHome + '#L10')).path, targetFile), true);
    }
    assert.equal(samePath((await resolvePathAsync(`${targetFile}#L10-L20`)).path, targetFile), true);
    assert.equal(samePath((await resolvePathAsync(`${targetFile}:45:10`)).path, targetFile), true);
    assert.equal(samePath((await resolvePathAsync('demo.mjs#L5', tmpDir)).path, targetFile), true);
    const literal = path.join(tmpDir, 'actual#L7');
    fs.writeFileSync(literal, 'real file');
    const literalRes = await resolvePathAsync(literal, null, { allowMissing: true });
    assert.deepEqual({ path: literalRes.path, location: literalRes.location }, { path: literal, location: null });
    const quotedRes = await resolvePathAsync('"demo.mjs:45:10"', tmpDir, { allowMissing: true });
    assert.deepEqual({ path: quotedRes.path, location: quotedRes.location }, {
      path: targetFile, location: 'L45:10',
    });
    const missingAllow = await resolvePathAsync('a#L2-5', tmpDir, { allowMissing: true });
    assert.deepEqual({ path: missingAllow.path, location: missingAllow.location }, {
      path: path.join(tmpDir, 'a'), location: 'L2-L5',
    });
    const uriRes = await resolvePathAsync('file:///D:/space%20file.mjs#L3', null, { allowMissing: true });
    assert.deepEqual({ path: uriRes.path, location: uriRes.location }, {
      path: 'D:\\space file.mjs', location: 'L3',
    });
    assert.equal((await resolvePathAsync(path.join(tmpDir, 'missing.mjs:10'))).path.endsWith('missing.mjs:10'), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('dedupePaths removes Windows case duplicates and respects maxLen', () => {
  const res = dedupePaths(['d:\\a\\b', 'D:\\A\\B\\', 'd:\\c', 'd:\\d'], 2);
  assert.deepEqual(res, ['D:\\a\\b', 'D:\\c']);
});

test('buildBreadcrumbs splits Windows path from drive root to leaf', () => {
  const crumbs = buildBreadcrumbs('D:\\proj\\src\\ui');
  assert.deepEqual(
    crumbs.map((c) => c.name),
    ['D:\\', 'proj', 'src', 'ui']
  );
  assert.equal(crumbs[0].path, 'D:\\');
  assert.equal(crumbs[3].path, 'D:\\proj\\src\\ui');
});

test('computeCommonDir finds shared ancestor and handles cross-drive or root edge cases', () => {
  assert.equal(
    computeCommonDir(['D:\\repo\\server\\a.mjs', 'D:\\repo\\ui\\b.js']),
    'D:\\repo'
  );
  assert.equal(
    computeCommonDir(['D:\\repo\\server', 'C:\\Users\\me\\docs']),
    'D:\\repo\\server'
  );
  assert.equal(
    computeCommonDir(['C:\\Users\\me\\proj', 'C:\\Windows\\System32']),
    'C:\\Users\\me\\proj'
  );
  assert.equal(computeCommonDir(['D:\\', 'd:\\']), 'D:\\');
});

test('computeRelativePath computes clean relative paths inside baseDir and allows ..-prefixed filenames', () => {
  assert.equal(computeRelativePath('D:\\repo\\ui\\shared\\rpc.js', 'D:\\repo'), 'ui\\shared\\rpc.js');
  assert.equal(computeRelativePath('D:\\repo\\..env', 'D:\\repo'), '..env');
  assert.equal(computeRelativePath('D:\\repo\\...notes.md', 'D:\\repo'), '...notes.md');
  assert.equal(computeRelativePath('D:\\repo-2\\a.txt', 'D:\\repo'), null);
  assert.equal(computeRelativePath('C:\\other\\file.txt', 'D:\\repo'), null);
});

test('inspectFilePathAsync probes file, directory, and missing path metadata cleanly', async (t) => {
  const dir = useTempDir(t, 'win-explorer-inspect-');
  const file = path.join(dir, 'demo.md');
  fs.writeFileSync(file, '# hi', 'utf8');

  const fileMeta = await inspectFilePathAsync(file);
  assert.equal(fileMeta.exists, true);
  assert.equal(fileMeta.isDirectory, false);
  assert.equal(fileMeta.ext, '.md');
  assert.equal(fileMeta.parentExists, true);
  assert.ok(fileMeta.fileUri?.startsWith('file:///'));

  const dirMeta = await inspectFilePathAsync(dir);
  assert.equal(dirMeta.exists, true);
  assert.equal(dirMeta.isDirectory, true);
  assert.equal(dirMeta.ext, '');

  const missingMeta = await inspectFilePathAsync(path.join(dir, 'nope.txt'));
  assert.equal(missingMeta.exists, false);
  assert.equal(missingMeta.parentExists, true);
});

test('isHiddenName and isInternalArtifactFile filter hidden and resolved snapshots', () => {
  assert.equal(isHiddenName('.git'), true);
  assert.equal(isHiddenName('desktop.ini'), true);
  assert.equal(isHiddenName('~$report.docx'), true);
  assert.equal(isHiddenName('README.md'), false);

  assert.equal(isInternalArtifactFile('plan.md.metadata.json'), true);
  assert.equal(isInternalArtifactFile('plan.md.resolved'), true);
  assert.equal(isInternalArtifactFile('plan.md.resolved.0'), true);
  assert.equal(isInternalArtifactFile('plan.md.resolved.12'), true);
  assert.equal(isInternalArtifactFile('.system_generated'), true);
  assert.equal(isInternalArtifactFile('walkthrough.md'), false);
});

test('inspectFilePathAsync and resolvePathAsync probe asynchronously and honor timeout without sync stat/lstat', async (t) => {
  const dir = makeTempDir('win-explorer-inspect-async-');
  try {
    const file = path.join(dir, 'demo.ts');
    fs.writeFileSync(file, 'export const ok = true;\n', 'utf8');

    const syncHits = [];
    t.mock.method(fs, 'lstatSync', (target) => {
      syncHits.push(['lstatSync', String(target)]);
      throw new Error('unexpected sync lstat');
    });
    t.mock.method(fs, 'statSync', (target) => {
      syncHits.push(['statSync', String(target)]);
      throw new Error('unexpected sync stat');
    });

    const resolved = await resolvePathAsync('demo.ts#L5-L9', dir, { allowMissing: true });
    assert.equal(samePath(resolved.path, file), true);
    assert.equal(resolved.location, 'L5-L9');
    assert.equal(resolved.exists, true);

    const missingLoc = await resolvePathAsync('removed.ts#L3', dir, { allowMissing: true });
    assert.equal(samePath(missingLoc.path, path.join(dir, 'removed.ts')), true);
    assert.equal(missingLoc.location, 'L3');
    assert.equal(missingLoc.exists, false);

    const meta = await inspectFilePathAsync(file);
    assert.equal(meta.exists, true);
    assert.equal(meta.parentExists, true);
    assert.equal(meta.ext, '.ts');

    const origAsyncLstat = fs.promises.lstat;
    const origAsyncStat = fs.promises.stat;
    const remoteProbes = [];
    t.mock.method(fs.promises, 'lstat', (target, ...rest) => {
      if (String(target).startsWith('\\\\offline-nas')) {
        remoteProbes.push(['lstat', String(target)]);
        return new Promise(() => {});
      }
      return origAsyncLstat(target, ...rest);
    });
    t.mock.method(fs.promises, 'stat', (target, ...rest) => {
      if (String(target).startsWith('\\\\offline-nas')) {
        remoteProbes.push(['stat', String(target)]);
        return new Promise(() => {});
      }
      return origAsyncStat(target, ...rest);
    });

    const started = Date.now();
    const timedOut = await inspectFilePathAsync('\\\\offline-nas\\share\\report.pdf', { timeoutMs: 40 });
    assert.equal(timedOut.exists, false);
    assert.equal(timedOut.parentExists, false);
    assert.equal(timedOut.name, 'report.pdf');
    assert.ok(Date.now() - started < 1000, 'timeoutMs should bound stalled remote probes');
    assert.deepEqual(
      remoteProbes,
      [['lstat', '\\\\offline-nas\\share\\report.pdf']],
      'timed-out inspectFilePathAsync must short-circuit and skip parentDir stat'
    );

    remoteProbes.length = 0;
    resetRemoteProbeState();
    const refStarted = Date.now();
    const timedOutRef = await resolvePathAsync('\\\\offline-nas\\share\\report.pdf#L10', null, {
      allowMissing: true,
      timeoutMs: 40,
    });
    assert.equal(timedOutRef.path, '\\\\offline-nas\\share\\report.pdf');
    assert.equal(timedOutRef.location, 'L10');
    assert.equal(timedOutRef.exists, false);
    assert.equal(timedOutRef.timedOut, true);
    assert.ok(Date.now() - refStarted < 1000);
    assert.deepEqual(
      remoteProbes,
      [['lstat', '\\\\offline-nas\\share\\report.pdf#L10']],
      'timed-out resolvePathAsync must short-circuit without a second stalled probe'
    );

    // Passing timedOut: true to inspectFilePathAsync must skip all filesystem probes.
    remoteProbes.length = 0;
    const presetTimedOut = await inspectFilePathAsync('\\\\offline-nas\\share\\report.pdf', {
      timeoutMs: 40,
      timedOut: true,
    });
    assert.equal(presetTimedOut.exists, false);
    assert.equal(presetTimedOut.parentExists, false);
    assert.equal(presetTimedOut.name, 'report.pdf');
    assert.equal(presetTimedOut.ext, '.pdf');
    assert.deepEqual(remoteProbes, []);
    assert.deepEqual(syncHits, []);
  } finally {
    resetRemoteProbeState();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readEntryMetadata bounds stalled symlink target stat and remote directory/preview I/O timeouts', async (t) => {
  const { readEntryMetadata, withTimeout, TIMEOUT_SENTINEL } = await import('../server/paths.mjs');
  const { readDirectoryEntries } = await import('../server/fs-browse.mjs');
  const { readImagePreviewDataUrl, readQuickLookPreview } = await import('../server/file-preview.mjs');

  // 1) Stalled symlink target stat in a local directory must degrade to broken link within symlinkTimeoutMs.
  const origLstat = fs.promises.lstat;
  const origStat = fs.promises.stat;
  t.mock.method(fs.promises, 'lstat', (target, ...rest) => {
    if (String(target) === 'C:\\local\\offline-link') {
      return Promise.resolve({
        isSymbolicLink: () => true,
        isDirectory: () => false,
        size: 0,
        mtimeMs: 123,
      });
    }
    if (String(target) === '\\\\offline-nas\\share\\photo.png') {
      return Promise.resolve({
        isSymbolicLink: () => false,
        isDirectory: () => false,
        size: 1024,
        mtimeMs: 123,
      });
    }
    if (String(target) === '\\\\offline-nas\\share\\notes.txt') {
      return Promise.resolve({
        isSymbolicLink: () => false,
        isDirectory: () => false,
        size: 256,
        mtimeMs: 123,
      });
    }
    return origLstat(target, ...rest);
  });
  t.mock.method(fs.promises, 'stat', (target, ...rest) => {
    if (String(target) === 'C:\\local\\offline-link') {
      return new Promise(() => {});
    }
    return origStat(target, ...rest);
  });

  const startedLink = Date.now();
  const linkMeta = await readEntryMetadata('C:\\local\\offline-link', null, { symlinkTimeoutMs: 40 });
  assert.equal(linkMeta.exists, true);
  assert.equal(linkMeta.isSymlink, true);
  assert.equal(linkMeta.isBrokenLink, true);
  assert.ok(Date.now() - startedLink < 1000);

  // 2) Stalled remote readdir/readFile/open must time out cleanly without unhandled rejections.
  const origReaddir = fs.promises.readdir;
  const origReadFile = fs.promises.readFile;
  const origOpen = fs.promises.open;
  let delayedHandleClosed = false;
  let resolveDelayedOpen;
  t.mock.method(fs.promises, 'readdir', (target, ...rest) => {
    if (String(target).startsWith('\\\\offline-nas')) {
      return new Promise(() => {});
    }
    return origReaddir(target, ...rest);
  });
  t.mock.method(fs.promises, 'readFile', (target, ...rest) => {
    if (String(target).startsWith('\\\\offline-nas')) {
      return new Promise(() => {});
    }
    return origReadFile(target, ...rest);
  });
  t.mock.method(fs.promises, 'open', (target, ...rest) => {
    if (String(target).startsWith('\\\\offline-nas')) {
      return new Promise((resolve) => {
        resolveDelayedOpen = resolve;
      });
    }
    return origOpen(target, ...rest);
  });

  await assert.rejects(
    readDirectoryEntries('\\\\offline-nas\\share', { remoteTimeoutMs: 40 }),
    /读取目录超时/
  );

  resetRemoteProbeState();
  const imgRes = await readImagePreviewDataUrl('\\\\offline-nas\\share\\photo.png', {
    maxDim: 1200,
    remoteTimeoutMs: 40,
  });
  assert.equal(imgRes.ok, false);
  assert.match(imgRes.error, /超时/);

  resetRemoteProbeState();
  const qlRes = await readQuickLookPreview('\\\\offline-nas\\share\\notes.txt', {
    remoteTimeoutMs: 40,
  });
  assert.equal(qlRes.ok, true);
  assert.equal(qlRes.preview.kind, 'binary');
  assert.match(qlRes.preview.reason, /超时/);
  // Resolving the delayed handle after timeout must auto-close it.
  resolveDelayedOpen({ close: async () => { delayedHandleClosed = true; } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(delayedHandleClosed, true);

  // 3) withTimeout swallows late rejection after timeout instead of crashing with unhandledRejection.
  let lateReject;
  const latePromise = new Promise((_, reject) => { lateReject = reject; });
  const timed = await withTimeout(latePromise, 20, TIMEOUT_SENTINEL);
  assert.equal(timed, TIMEOUT_SENTINEL);
  lateReject(new Error('late smb failure'));
  await new Promise((r) => setTimeout(r, 10));
  resetRemoteProbeState();
});

test('resolvePathAsync literalOnly prevents stripping #L/:line suffixes onto sibling entries', async (t) => {
  const tmpDir = useTempDir(t, 'win-explorer-literal-only-');
  const sibling = path.join(tmpDir, 'spec');
  fs.writeFileSync(sibling, 'real sibling', 'utf8');
  const missingRef = `${sibling}#L1`;

  const strippedRes = await resolvePathAsync(missingRef);
  assert.equal(strippedRes.exists, true);
  assert.equal(samePath(strippedRes.path, sibling), true);
  assert.equal(strippedRes.location, 'L1');

  const literalRes = await resolvePathAsync(missingRef, null, { literalOnly: true });
  assert.equal(literalRes.exists, false);
  assert.equal(samePath(literalRes.path, missingRef), true);
  assert.equal(literalRes.location, null);

  fs.writeFileSync(missingRef, 'literal file', 'utf8');
  const existingLiteral = await resolvePathAsync(missingRef, null, { literalOnly: true });
  assert.equal(existingLiteral.exists, true);
  assert.equal(samePath(existingLiteral.path, missingRef), true);
  assert.equal(existingLiteral.location, null);
});

test('normalizePathValue and resolvePathAsync handle Windows extended paths and unencoded percent in file URIs', async () => {
  assert.equal(normalizePathValue('\\\\?\\c:\\'), 'C:\\');
  assert.equal(normalizePathValue('\\\\?\\c:\\work\\demo\\'), 'C:\\work\\demo');
  assert.equal(normalizePathValue('\\\\?\\UNC\\fileserver\\share\\docs\\'), '\\\\fileserver\\share\\docs');
  assert.equal(normalizePathValue('\\\\?\\Volume{1234-5678}\\sub'), '\\\\?\\Volume{1234-5678}\\sub');
  const longSuffix = 'a'.repeat(260);
  assert.equal(normalizePathValue(`\\\\?\\c:\\${longSuffix}\\`), `\\\\?\\C:\\${longSuffix}`);

  assert.equal((await resolvePathAsync('\\\\?\\d:\\work\\file.txt')).path, 'D:\\work\\file.txt');
  assert.equal((await resolvePathAsync('file:///D:/work/100%_report.txt')).path, 'D:\\work\\100%_report.txt');
  assert.equal((await resolvePathAsync('file:///D:/work/my%20100%_report.txt')).path, 'D:\\work\\my 100%_report.txt');
  assert.equal(
    (await resolvePathAsync('file://fileserver/share/100%_report.txt')).path,
    '\\\\fileserver\\share\\100%_report.txt'
  );
  const pctWithLine = await resolvePathAsync('file:///D:/work/100%_report.txt#L10-L20', null, { allowMissing: true });
  assert.deepEqual({ path: pctWithLine.path, location: pctWithLine.location }, {
    path: 'D:\\work\\100%_report.txt',
    location: 'L10-L20',
  });
});

test('remote probes enforce per-root and global concurrency limits, short-TTL negative cache, bypassRemoteCache, and symlink parentDir timeout', async (t) => {
  resetRemoteProbeState();
  const dir = makeTempDir('win-explorer-remote-guard-');
  try {
    const localFile = path.join(dir, 'local-ok.txt');
    fs.writeFileSync(localFile, 'local', 'utf8');

    const origLstat = fs.promises.lstat;
    const origStat = fs.promises.stat;
    const remoteCalls = [];
    const stalledResolvers = [];

    t.mock.method(fs.promises, 'lstat', (target, ...rest) => {
      const s = String(target);
      if (s.startsWith('\\\\nas-')) {
        remoteCalls.push(s);
        return new Promise((resolve) => {
          stalledResolvers.push(() => resolve({ isSymbolicLink: () => false, isDirectory: () => false, size: 7, mtimeMs: 100 }));
        });
      }
      if (samePath(s, path.join(dir, 'offline-parent-link'))) {
        return Promise.resolve({ isSymbolicLink: () => true, isDirectory: () => false, size: 0, mtimeMs: 100 });
      }
      if (samePath(s, path.join(dir, 'offline-parent-link', 'missing.txt'))) {
        return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      }
      return origLstat(target, ...rest);
    });
    t.mock.method(fs.promises, 'stat', (target, ...rest) => {
      if (samePath(String(target), path.join(dir, 'offline-parent-link'))) {
        return new Promise(() => {});
      }
      return origStat(target, ...rest);
    });

    // 1) Dispatch 6 concurrent probes across 4 distinct offline shares: global in-flight stays <= 2 (leaving >= 2 libuv slots).
    const batch = await Promise.all([
      inspectFilePathAsync('\\\\nas-1\\share\\a.txt', { timeoutMs: 40 }),
      inspectFilePathAsync('\\\\nas-1\\share\\b.txt', { timeoutMs: 40 }),
      inspectFilePathAsync('\\\\nas-2\\share\\c.txt', { timeoutMs: 40 }),
      inspectFilePathAsync('\\\\nas-3\\share\\d.txt', { timeoutMs: 40 }),
      inspectFilePathAsync('\\\\nas-4\\share\\e.txt', { timeoutMs: 40 }),
      inspectFilePathAsync('\\\\nas-2\\share\\f.txt', { timeoutMs: 40 }),
    ]);
    assert.equal(batch.every((it) => !it.exists && !it.parentExists), true);
    assert.ok(remoteCalls.length <= 2, `expected at most 2 concurrent remote lstats, got ${remoteCalls.length}`);

    // 2) Local probes (isRemote: false) must remain completely unblocked even while 2 remote slots are stalled.
    const localRes = await probeEntryMetadata(localFile, null, { ioTimeoutMs: 500, isRemote: false });
    assert.equal(localRes.timedOut, false);
    assert.equal(localRes.metadata.exists, true);

    // 3) Negative cache short-circuits repeat probes to the timed-out root with 0 lstat calls; bypassRemoteCache retries after slot settles.
    const callsBeforeCached = remoteCalls.length;
    const cachedStart = Date.now();
    const cachedRes = await inspectFilePathAsync('\\\\nas-1\\share\\another.txt', { timeoutMs: 300 });
    assert.equal(cachedRes.exists, false);
    assert.equal(remoteCalls.length, callsBeforeCached, 'negative cache should short-circuit repeat remote root probe');
    assert.ok(Date.now() - cachedStart < 100);

    // Settle stalled OS calls (simulating SMB recovery), verify negative cache still shields passive probe, while bypassRemoteCache succeeds.
    while (stalledResolvers.length > 0) stalledResolvers.shift()();
    await new Promise((r) => setImmediate(r));
    const stillCached = await inspectFilePathAsync('\\\\nas-1\\share\\recovered.txt', { timeoutMs: 300 });
    assert.equal(stillCached.exists, false);
    assert.equal(remoteCalls.length, callsBeforeCached);

    // Bypass cache triggers fresh probe immediately when network recovers.
    const bypassPromise = inspectFilePathAsync('\\\\nas-1\\share\\recovered.txt', {
      timeoutMs: 300,
      bypassRemoteCache: true,
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(remoteCalls.length, callsBeforeCached + 1);
    while (stalledResolvers.length > 0) stalledResolvers.shift()();
    const bypassRes = await bypassPromise;
    assert.equal(bypassRes.exists, true);

    // 4) Local missing file whose parentDir is a symlink to an offline share must respect symlinkTimeoutMs (never hang).
    const parentStarted = Date.now();
    const childMeta = await inspectFilePathAsync(path.join(dir, 'offline-parent-link', 'missing.txt'));
    assert.equal(childMeta.exists, false);
    assert.equal(childMeta.parentExists, false);
    assert.ok(Date.now() - parentStarted < 2500, 'missing child under stalled parent symlink must settle within symlinkTimeoutMs');
  } finally {
    resetRemoteProbeState();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runRemoteIo holds per-root slot across timeout, isolates refresh_inline_files, and guards preview I/O', async (t) => {
  resetRemoteProbeState();
  const { runRemoteIo, TIMEOUT_SENTINEL } = await import('../server/paths.mjs');
  const { readImagePreviewDataUrl } = await import('../server/file-preview.mjs');
  const { createToolHandler } = await import('../server/tools/index.mjs');
  try {
    // 1) Timed-out root keeps its per-root slot until OS call settles; healthy root completion must not wake a 2nd offline call.
    const startedOps = [];
    let settleOfflineA;
    let settleHealthy1;
    const pOfflineA = runRemoteIo('\\\\nas-off\\share\\a.txt', 40, () => {
      startedOps.push('offline:a');
      return new Promise((resolve) => { settleOfflineA = () => resolve('late-a'); });
    });
    const pOfflineB = runRemoteIo('\\\\nas-off\\share\\b.txt', 250, () => {
      startedOps.push('offline:b');
      return new Promise(() => {});
    });
    const pHealthy1 = runRemoteIo('\\\\nas-ok1\\share\\ok.txt', 250, () => {
      startedOps.push('healthy1:ok');
      return new Promise((resolve) => { settleHealthy1 = () => resolve('ok1'); });
    });

    assert.equal(await pOfflineA, TIMEOUT_SENTINEL);
    // Queued non-bypass waiter for the timed-out root must fast-fail immediately without invoking fn().
    assert.equal(await pOfflineB, TIMEOUT_SENTINEL);
    assert.deepEqual(startedOps, ['offline:a', 'healthy1:ok']);

    // Settling healthy1 frees 1 global slot for healthy2 while offline:a still holds its per-root slot.
    settleHealthy1();
    assert.equal(await pHealthy1, 'ok1');
    const healthy2Res = await runRemoteIo('\\\\nas-ok2\\share\\ok.txt', 250, () => {
      startedOps.push('healthy2:ok');
      return Promise.resolve('ok2');
    });
    assert.equal(healthy2Res, 'ok2');
    // Even a bypassRemoteCache probe on the still-stalled offline root must not launch a 2nd concurrent OS call.
    const bypassWhileStalled = await runRemoteIo(
      '\\\\nas-off\\share\\c.txt',
      40,
      () => {
        startedOps.push('offline:c');
        return Promise.resolve('c');
      },
      { bypassRemoteCache: true }
    );
    assert.equal(bypassWhileStalled, TIMEOUT_SENTINEL);
    assert.equal(startedOps.includes('offline:b'), false);
    assert.equal(startedOps.includes('offline:c'), false);

    settleOfflineA();
    await new Promise((r) => setImmediate(r));
    resetRemoteProbeState();

    // 2) refresh_inline_files clears negative cache once per root (not bypass per item), so 17 offline items trigger only 1 lstat.
    const origLstat = fs.promises.lstat;
    const offlineLstats = [];
    const offlineResolvers = [];
    let offlineHealthy = false;
    t.mock.method(fs.promises, 'lstat', (target, ...rest) => {
      const s = String(target);
      if (s.startsWith('\\\\nas-batch-off\\')) {
        offlineLstats.push(s);
        if (offlineHealthy) {
          return Promise.resolve({ isSymbolicLink: () => false, isDirectory: () => false, size: 12, mtimeMs: 100 });
        }
        return new Promise((resolve) => {
          offlineResolvers.push(() => resolve({ isSymbolicLink: () => false, isDirectory: () => false, size: 12, mtimeMs: 100 }));
        });
      }
      if (s.startsWith('\\\\nas-batch-ok\\')) {
        return Promise.resolve({ isSymbolicLink: () => false, isDirectory: () => false, size: 42, mtimeMs: 200 });
      }
      return origLstat(target, ...rest);
    });

    const handle = createToolHandler({
      shell: { warmUp() {}, getDrives: async () => [], getCachedDrives: () => [] },
    });
    const batchPaths = [
      ...Array.from({ length: 17 }, (_, i) => `\\\\nas-batch-off\\share\\f${i}.txt`),
      '\\\\nas-batch-ok\\share\\good.txt',
    ];
    const refreshRes = await handle('refresh_inline_files', { paths: batchPaths });
    assert.equal(offlineLstats.length, 1, `expected 1 lstat for offline root across 17 items, got ${offlineLstats.length}`);
    const okEntry = refreshRes.structuredContent.items.find((it) => it.name === 'good.txt');
    assert.equal(okEntry?.exists, true);

    // After the stalled call settles and share recovers, a new refresh_inline_files clears negative cache once and succeeds.
    while (offlineResolvers.length > 0) offlineResolvers.shift()();
    await new Promise((r) => setImmediate(r));
    offlineHealthy = true;
    const recoveredRes = await handle('refresh_inline_files', {
      paths: ['\\\\nas-batch-off\\share\\f0.txt'],
    });
    assert.equal(recoveredRes.structuredContent.items[0]?.exists, true);
    resetRemoteProbeState();

    // 3) readImagePreviewDataUrl routes remote readFile through runRemoteIo (global cap 2 + negative cache).
    const origReadFile = fs.promises.readFile;
    const readFileCalls = [];
    t.mock.method(fs.promises, 'readFile', (target, ...rest) => {
      const s = String(target);
      if (s.startsWith('\\\\nas-img-')) {
        readFileCalls.push(s);
        return new Promise(() => {});
      }
      return origReadFile(target, ...rest);
    });
    const fakeMeta = { exists: true, isDirectory: false, isBrokenLink: false, size: 128 };
    const imgBatch = await Promise.all([
      readImagePreviewDataUrl('\\\\nas-img-1\\share\\a.png', { remoteTimeoutMs: 40, prefetchedMeta: fakeMeta }),
      readImagePreviewDataUrl('\\\\nas-img-2\\share\\a.png', { remoteTimeoutMs: 40, prefetchedMeta: fakeMeta }),
      readImagePreviewDataUrl('\\\\nas-img-3\\share\\a.png', { remoteTimeoutMs: 40, prefetchedMeta: fakeMeta }),
      readImagePreviewDataUrl('\\\\nas-img-4\\share\\a.png', { remoteTimeoutMs: 40, prefetchedMeta: fakeMeta }),
    ]);
    assert.equal(imgBatch.every((r) => !r.ok && /超时/.test(r.error)), true);
    assert.ok(readFileCalls.length <= 2, `expected <= 2 concurrent remote readFiles, got ${readFileCalls.length}`);

    const callsBeforeRepeat = readFileCalls.length;
    const repeatImg = await readImagePreviewDataUrl('\\\\nas-img-1\\share\\b.png', {
      remoteTimeoutMs: 200,
      prefetchedMeta: fakeMeta,
    });
    assert.equal(repeatImg.ok, false);
    assert.equal(readFileCalls.length, callsBeforeRepeat, 'negative cache must short-circuit repeat remote image reads');
    resetRemoteProbeState();

    // 4) P1-1: When a stalled per-root probe still holds its slot after negative cache clears/expires,
    //    slot-acquisition timeout re-arms negative cache and fails同根 waiters so multi-batch probes don't stall per batch.
    const { clearRemoteNegativeCache, mapWithConcurrency } = await import('../server/paths.mjs');
    let releaseStalled;
    const stalled = runRemoteIo('\\\\nas-rearm\\share\\stuck.txt', 35, () =>
      new Promise((resolve) => { releaseStalled = () => resolve('late'); })
    );
    assert.equal(await stalled, TIMEOUT_SENTINEL);
    // Simulate negative cache expiry / user refresh clearing the cache while stuck.txt still holds per-root slot.
    clearRemoteNegativeCache('\\\\nas-rearm\\share\\stuck.txt');
    const t0 = Date.now();
    const paths48 = Array.from({ length: 48 }, (_, i) => `\\\\nas-rearm\\share\\p${i}.txt`);
    const batchOut = await mapWithConcurrency(paths48, 16, (p) =>
      runRemoteIo(p, 60, () => Promise.resolve('should-not-run'))
    );
    const elapsed = Date.now() - t0;
    assert.equal(batchOut.every((v) => v === TIMEOUT_SENTINEL), true);
    assert.ok(elapsed < 160, `expected single timeout window across 3 batches, took ${elapsed}ms`);
    releaseStalled();
    await new Promise((r) => setImmediate(r));
  } finally {
    resetRemoteProbeState();
  }
});

test('formatFsError translates common POSIX error codes into actionable Chinese messages', async () => {
  const { formatFsError } = await import('../server/paths.mjs');
  assert.match(formatFsError({ code: 'EACCES', message: 'EACCES: permission denied' }), /没有访问或写入权限/);
  assert.match(formatFsError({ code: 'EBUSY', message: 'EBUSY: resource busy' }), /正被其他程序占用/);
  assert.match(formatFsError({ code: 'ENOENT', message: 'ENOENT: no such file' }), /路径不存在或已被移除/);
  assert.match(formatFsError({ code: 'ENOSPC', message: 'ENOSPC: no space left' }), /磁盘空间不足/);
  assert.equal(formatFsError({ message: '自定义错误原因' }), '自定义错误原因');
});

test('isHiddenName restricts root-only Windows system items to filesystem roots while keeping cross-dir junk hidden', () => {
  assert.equal(isHiddenName('recovery', 'D:\\repo\\src'), false);
  assert.equal(isHiddenName('Recovery', 'C:\\'), true);
  assert.equal(isHiddenName('$RECYCLE.BIN', 'D:\\'), true);
  assert.equal(isHiddenName('$RECYCLE.BIN', 'D:\\repo'), false);
  assert.equal(isHiddenName('System Volume Information', 'C:\\'), true);
  assert.equal(isHiddenName('pagefile.sys', 'C:\\'), true);
  assert.equal(isHiddenName('hiberfil.sys', 'D:\\repo'), false);
  assert.equal(isHiddenName('bootmgr', 'C:\\'), true);
  assert.equal(isHiddenName('bootmgr', 'D:\\repo'), false);
  assert.equal(isHiddenName('recovery'), false);
  assert.equal(isHiddenName('desktop.ini', 'D:\\repo\\src'), true);
  assert.equal(isHiddenName('Thumbs.db', 'D:\\repo\\src'), true);
});

test('extended >=260 paths, Volume GUID roots, device namespaces, drive-relative paths, and NTFS ADS boundaries', async (t) => {
  const longSeg = 'a'.repeat(260);
  const plainLong = `C:\\repo\\${longSeg}\\file.txt`;
  const extLong = `\\\\?\\C:\\repo\\${longSeg}\\file.txt`;
  const plainUncLong = `\\\\srv\\share\\proj\\${longSeg}\\file.txt`;
  const extUncLong = `\\\\?\\UNC\\srv\\share\\proj\\${longSeg}\\file.txt`;

  // normalizePathValue retains \\?\ / \\?\UNC\ for >=260 paths, while logical helpers unify them.
  assert.equal(normalizePathValue(extLong), extLong);
  assert.equal(normalizePathValue(extUncLong), extUncLong);
  assert.equal(pathKey(extLong), pathKey(plainLong));
  assert.equal(samePath(extLong, plainLong), true);
  assert.equal(pathKey(extUncLong), pathKey(plainUncLong));
  assert.equal(samePath(extUncLong, plainUncLong), true);

  const extUri = toSafeFileUri(extLong);
  assert.ok(extUri && extUri.startsWith('file:///C:/repo/'));
  const extUncUri = toSafeFileUri(extUncLong);
  assert.ok(extUncUri && extUncUri.startsWith('file://srv/share/proj/'));

  assert.equal(computeCommonDir([extLong, 'C:\\repo\\short\\x.txt']), 'C:\\repo');
  assert.equal(computeCommonDir([extUncLong, '\\\\srv\\share\\proj\\short\\x.txt']), '\\\\srv\\share\\proj');
  assert.equal(computeRelativePath(extLong, 'C:\\repo'), `${longSeg}\\file.txt`);
  assert.equal(computeRelativePath(extUncLong, '\\\\srv\\share\\proj'), `${longSeg}\\file.txt`);

  // Protect \\?\Volume{GUID}\ trailing backslash from being stripped into a raw volume device.
  assert.equal(normalizePathValue('\\\\?\\Volume{1234-5678}\\'), '\\\\?\\Volume{1234-5678}\\');
  assert.equal(normalizePathValue('\\\\?\\Volume{1234-5678}\\sub\\'), '\\\\?\\Volume{1234-5678}\\sub');
  assert.equal(normalizePathValue('\\\\?\\C:\\foo'), 'C:\\foo');
  assert.equal(normalizePathValue('\\\\?\\C:'), 'C:\\');
  assert.equal(normalizePathValue('//?/C:/foo'), 'C:\\foo');
  assert.equal(normalizePathValue('\\\\?\\UNC\\server\\share\\a'), '\\\\server\\share\\a');
  assert.equal(isFsRoot('\\\\?\\Volume{1234-5678}\\'), true);
  assert.equal(isFsRoot('\\\\?\\Volume{1234-5678}\\sub'), false);

  // Reject Win32 device namespace, NT extended device paths, and drive-relative paths.
  for (const bad of [
    '\\\\.\\pipe\\demo',
    '\\\\.\\PhysicalDrive0',
    '//./pipe/demo',
    '\\\\?\\PIPE\\foo',
    '//?/pipe/foo',
    '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\Windows',
    '\\\\?\\PhysicalDrive0',
    '\\\\?\\CON',
    '\\\\?\\NUL',
    '\\\\?\\',
    '\\\\?',
    '//?/',
    '\\\\?\\UNC\\',
    '\\\\?\\UNC\\?\\PIPE\\foo',
    `\\\\?\\UNC\\?\\PIPE\\${longSeg}`,
    `\\\\?\\UNC\\.\\pipe\\${longSeg}`,
    '\\\\?\\C:foo',
    'D:foo',
    'd:sub\\a.txt',
  ]) {
    assert.equal(normalizePathValue(bad), '', `normalizePathValue must reject ${bad}`);
    assert.equal(toSafeFileUri(bad), null, `toSafeFileUri must return null for ${bad}`);
    const resolved = await resolvePathAsync(bad, 'D:\\repo');
    assert.equal(resolved.path, '');
    assert.equal(resolved.exists, false);
  }
  assert.equal(samePath('\\\\.\\pipe\\a', '\\\\.\\pipe\\b'), false);

  // Reject NTFS ADS non-drive colons while preserving :line / #L extraction.
  const dir = useTempDir(t, 'win-explorer-ads-');
  const file = path.join(dir, 'sample.txt');
  fs.writeFileSync(file, 'hello', 'utf8');

  for (const ads of [`${file}::$DATA`, `${file}:Zone.Identifier`, `${file}:evil:45`]) {
    const res = await resolvePathAsync(ads);
    assert.equal(res.path, '', `ADS must be rejected: ${ads}`);
    assert.equal(res.exists, false);
    const resAllowMissing = await resolvePathAsync(ads, null, { allowMissing: true });
    assert.equal(resAllowMissing.path, '');
    assert.equal(resAllowMissing.exists, false);
  }
  const lineColon = await resolvePathAsync(`${file}:45`);
  assert.equal(samePath(lineColon.path, file), true);
  assert.equal(lineColon.location, 'L45');
  assert.equal(lineColon.exists, true);
  const lineHash = await resolvePathAsync(`${file}#L10`);
  assert.equal(samePath(lineHash.path, file), true);
  assert.equal(lineHash.location, 'L10');
  assert.equal(lineHash.exists, true);
  const literalColon = await resolvePathAsync(`${file}:45`, null, { literalOnly: true });
  assert.equal(literalColon.exists, false);
});

test('remote probes and local symlink stats share one global slow-I/O cap of 2 and guard bare UNC hosts', async (t) => {
  resetRemoteProbeState();
  try {
    const origLstat = fs.promises.lstat;
    const origStat = fs.promises.stat;
    let activeSlowOps = 0;
    let peakSlowOps = 0;
    const started = [];
    const resolvers = [];

    t.mock.method(fs.promises, 'lstat', (target, ...rest) => {
      const s = String(target);
      if (s === 'C:\\local\\shared-link-1' || s === 'C:\\local\\shared-link-2') {
        return Promise.resolve({ isSymbolicLink: () => true, isDirectory: () => false, size: 0, mtimeMs: 1 });
      }
      return origLstat(target, ...rest);
    });
    t.mock.method(fs.promises, 'stat', (target, ...rest) => {
      const s = String(target);
      if (s === 'C:\\local\\shared-link-1' || s === 'C:\\local\\shared-link-2') {
        started.push(`symlink:${s}`);
        activeSlowOps += 1;
        peakSlowOps = Math.max(peakSlowOps, activeSlowOps);
        return new Promise((resolve) => {
          resolvers.push(() => {
            activeSlowOps -= 1;
            resolve({ isSymbolicLink: () => false, isDirectory: false, size: 1, mtimeMs: 1 });
          });
        });
      }
      return origStat(target, ...rest);
    });

    const pRemote1 = runRemoteIo('\\\\nas-shared-1\\share\\a.txt', 80, () => {
      started.push('remote:1');
      activeSlowOps += 1;
      peakSlowOps = Math.max(peakSlowOps, activeSlowOps);
      return new Promise((resolve) => {
        resolvers.push(() => {
          activeSlowOps -= 1;
          resolve('ok-1');
        });
      });
    });
    const pLink1 = readEntryMetadata('C:\\local\\shared-link-1', null, { symlinkTimeoutMs: 80 });
    // Yield so pLink1 finishes lstat and occupies the 2nd shared slow-I/O slot before dispatching more ops.
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(started, ['remote:1', 'symlink:C:\\local\\shared-link-1']);

    const pLink2 = readEntryMetadata('C:\\local\\shared-link-2', null, { symlinkTimeoutMs: 40 });
    const pRemote2 = runRemoteIo('\\\\nas-shared-2\\share\\b.txt', 40, () => {
      started.push('remote:2');
      activeSlowOps += 1;
      peakSlowOps = Math.max(peakSlowOps, activeSlowOps);
      return Promise.resolve('ok-2');
    });

    const [r1, l1, l2, r2] = await Promise.all([pRemote1, pLink1, pLink2, pRemote2]);
    assert.equal(r1, TIMEOUT_SENTINEL);
    assert.equal(l1.isBrokenLink, true);
    assert.equal(l2.isBrokenLink, true);
    assert.equal(r2, TIMEOUT_SENTINEL);
    assert.equal(peakSlowOps, 2, `combined remote + symlink slow I/O must stay <= 2, got ${peakSlowOps}`);
    assert.deepEqual(started, ['remote:1', 'symlink:C:\\local\\shared-link-1']);

    // Release stalled slots and verify nas-shared-2 was not falsely poisoned in negative cache.
    while (resolvers.length > 0) resolvers.shift()();
    await new Promise((r) => setImmediate(r));
    const healthyAfterDrain = await runRemoteIo('\\\\nas-shared-2\\share\\b.txt', 100, () => Promise.resolve('ok-2'));
    assert.equal(healthyAfterDrain, 'ok-2');

    // Bare UNC host (\\bare-nas) gets unc-host:\\bare-nas per-root gating and negative cache.
    resetRemoteProbeState();
    let releaseBare;
    let bareCalls = 0;
    const pBare1 = runRemoteIo('\\\\bare-nas', 40, () => {
      bareCalls += 1;
      return new Promise((resolve) => { releaseBare = () => resolve('bare-ok'); });
    });
    const pBare2 = runRemoteIo('\\\\bare-nas\\', 150, () => {
      bareCalls += 1;
      return Promise.resolve('should-not-run');
    });
    assert.equal(await pBare1, TIMEOUT_SENTINEL);
    assert.equal(await pBare2, TIMEOUT_SENTINEL);
    assert.equal(bareCalls, 1);

    releaseBare();
    await new Promise((r) => setImmediate(r));
    // Negative cache still short-circuits until cleared.
    assert.equal(await runRemoteIo('\\\\bare-nas', 150, () => { bareCalls += 1; return Promise.resolve('cached'); }), TIMEOUT_SENTINEL);
    assert.equal(bareCalls, 1);
    clearRemoteNegativeCache('\\\\bare-nas');
    assert.equal(await runRemoteIo('\\\\bare-nas', 150, () => { bareCalls += 1; return Promise.resolve('recovered'); }), 'recovered');
    assert.equal(bareCalls, 2);
  } finally {
    resetRemoteProbeState();
  }
});

test('pathExistsAsync preserves false fallback by default and throws access errors when throwOnAccessError is enabled', async (t) => {
  const origLstat = fs.promises.lstat;
  t.mock.method(fs.promises, 'lstat', (target, ...rest) => {
    const s = String(target);
    if (s === 'C:\\mock\\enoent.txt') {
      return Promise.reject(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    }
    if (s === 'C:\\mock\\busy.txt') {
      return Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' }));
    }
    if (s === 'C:\\mock\\perm.txt') {
      return Promise.reject(Object.assign(new Error('denied'), { code: 'EPERM' }));
    }
    return origLstat(target, ...rest);
  });

  assert.equal(await pathExistsAsync('C:\\mock\\enoent.txt'), false);
  assert.equal(await pathExistsAsync('C:\\mock\\busy.txt'), false);
  assert.equal(await pathExistsAsync('C:\\mock\\perm.txt'), false);
  assert.equal(await pathExistsAsync('C:\\mock\\enoent.txt', { throwOnAccessError: true }), false);
  await assert.rejects(
    () => pathExistsAsync('C:\\mock\\busy.txt', { throwOnAccessError: true }),
    { code: 'EBUSY' }
  );
  await assert.rejects(
    () => pathExistsAsync('C:\\mock\\perm.txt', { throwOnAccessError: true }),
    { code: 'EPERM' }
  );
});

test('isWslPath, WSL /mnt/<drive> mapping, #L..C.. and compiler (line,col) anchors work accurately', async (t) => {
  // 1) isWslPath distinguishes WSL UNC paths (including extended \\?\UNC\ and forward-slash forms) from ordinary UNC/local paths.
  for (const wslSample of [
    '\\\\wsl.localhost\\Ubuntu\\home',
    '\\\\WSL.LOCALHOST\\Ubuntu-22.04\\proj',
    '\\\\wsl.localhost',
    '\\\\wsl$\\Ubuntu\\x',
    '\\\\WSL$',
    '\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home',
    '\\\\?\\unc\\wsl$\\Ubuntu\\x',
    '//wsl.localhost/Ubuntu/home',
    '//wsl$/Ubuntu/x',
    '//?/UNC/wsl.localhost/Ubuntu/home',
  ]) {
    assert.equal(isWslPath(wslSample), true, `expected isWslPath true for ${wslSample}`);
  }
  for (const nonWslSample of [
    '\\\\fileserver\\share\\docs',
    '\\\\?\\UNC\\fileserver\\share\\docs',
    '\\\\wsl.localhost.evil\\share',
    '\\\\wsl$fake\\share',
    '\\\\wsl\\Ubuntu',
    'C:\\wsl.localhost\\home',
    '',
    null,
  ]) {
    assert.equal(isWslPath(nonWslSample), false, `expected isWslPath false for ${String(nonWslSample)}`);
  }

  // 2) WSL /mnt/<drive>/... paths map to Windows drive roots without misclassifying /mnt/wsl/...
  assert.equal((await resolvePathAsync('/mnt/d/work/a.ts')).path, 'D:\\work\\a.ts');
  assert.equal((await resolvePathAsync('/mnt/c')).path, 'C:\\');
  assert.equal((await resolvePathAsync('/mnt/c/')).path, 'C:\\');
  assert.equal((await resolvePathAsync('/MNT/e/Sub/File.txt')).path, 'E:\\Sub\\File.txt');
  const mntWsl = parsePathReferenceLexical('/mnt/wsl/docker-desktop');
  assert.equal(/^W:/i.test(mntWsl.literal), false, '/mnt/wsl/... must not be converted to W:\\');
  assert.equal(mntWsl.literal.toLowerCase().endsWith('\\mnt\\wsl\\docker-desktop'), true);

  // 3) #L10C5, #L10C5-L12C8, compiler-style file.ts(12,5) / file.ts(12), and false-positive guards.
  const dir = useTempDir(t, 'win-explorer-loc-anchors-');
  const appFile = path.join(dir, 'app.ts');
  const reportFile = path.join(dir, 'report (1).pdf');
  const literalParenFile = path.join(dir, 'literal.ts(12,5)');
  fs.writeFileSync(appFile, 'export const x = 1;\n', 'utf8');
  fs.writeFileSync(reportFile, '%PDF-1.4\n', 'utf8');
  fs.writeFileSync(literalParenFile, 'literal file\n', 'utf8');

  const lcSingle = await resolvePathAsync(`${appFile}#L10C5`);
  assert.equal(samePath(lcSingle.path, appFile), true);
  assert.equal(lcSingle.location, 'L10:5');
  assert.equal(lcSingle.exists, true);

  const lcRange = await resolvePathAsync(`${appFile}#L10C5-L12C8`);
  assert.equal(samePath(lcRange.path, appFile), true);
  assert.equal(lcRange.location, 'L10:5-L12:8');
  assert.equal(lcRange.exists, true);

  const lcUri = await resolvePathAsync('file:///D:/work/app.ts#L10C5-L12C8', null, { allowMissing: true });
  assert.deepEqual({ path: lcUri.path, location: lcUri.location }, {
    path: 'D:\\work\\app.ts',
    location: 'L10:5-L12:8',
  });

  const parenLineCol = await resolvePathAsync(`${appFile}(12,5)`);
  assert.equal(samePath(parenLineCol.path, appFile), true);
  assert.equal(parenLineCol.location, 'L12:5');
  assert.equal(parenLineCol.exists, true);

  const parenLineOnly = await resolvePathAsync(`${appFile}(12)`);
  assert.equal(samePath(parenLineOnly.path, appFile), true);
  assert.equal(parenLineOnly.location, 'L12');
  assert.equal(parenLineOnly.exists, true);

  const parenRelative = await resolvePathAsync('app.ts(12,5)', dir);
  assert.equal(samePath(parenRelative.path, appFile), true);
  assert.equal(parenRelative.location, 'L12:5');
  assert.equal(parenRelative.exists, true);

  // Real literal filename matching compiler-style pattern still wins over stripped path.
  const literalParenRes = await resolvePathAsync(literalParenFile);
  assert.equal(samePath(literalParenRes.path, literalParenFile), true);
  assert.equal(literalParenRes.location, null);
  assert.equal(literalParenRes.exists, true);

  // Filenames like "report (1).pdf", space before '(', or extensionless names must not be stripped.
  const reportLex = parsePathReferenceLexical(reportFile);
  assert.equal(reportLex.stripped, null);
  assert.equal(reportLex.location, null);
  const reportRes = await resolvePathAsync(reportFile);
  assert.equal(samePath(reportRes.path, reportFile), true);
  assert.equal(reportRes.location, null);
  assert.equal(reportRes.exists, true);

  for (const noStrip of ['report (1).pdf', 'report.pdf (1)', 'D:\\repo\\item(12)', 'D:\\repo\\.hidden(12)']) {
    const lex = parsePathReferenceLexical(noStrip);
    assert.equal(lex.stripped, null, `must not strip ${noStrip}`);
    assert.equal(lex.location, null, `must not parse location from ${noStrip}`);
  }
});

test('normalizePathValue and dedupePaths trim outer whitespace while preserving internal spaces and rejecting blanks (P2-7)', () => {
  // Leading/trailing whitespace must not turn absolute paths into cwd-relative paths.
  assert.equal(normalizePathValue('  C:\\Windows  '), 'C:\\Windows');
  assert.equal(normalizePathValue('\t c:\\windows\\ \r\n'), 'C:\\windows');
  assert.equal(normalizePathValue('  d:\\  '), 'D:\\');
  assert.equal(normalizePathValue('  \\\\?\\c:\\work\\demo\\  '), 'C:\\work\\demo');
  assert.equal(normalizePathValue('  \\\\?\\UNC\\fileserver\\share\\docs\\  '), '\\\\fileserver\\share\\docs');
  assert.equal(normalizePathValue('  \\\\?\\Volume{1234-5678}  '), '\\\\?\\Volume{1234-5678}\\');

  // Empty and whitespace-only strings return empty string (and null URI).
  for (const blank of ['', '   ', '\t\r\n', null, undefined]) {
    assert.equal(normalizePathValue(blank), '');
    assert.equal(pathKey(blank), '');
    assert.equal(toSafeFileUri(blank), null);
  }
  assert.equal(samePath('   ', '   '), false);

  // Rejected paths with outer whitespace remain rejected.
  for (const bad of ['  \\\\.\\pipe\\demo  ', '  \\\\?\\PIPE\\foo  ', '  D:foo  ']) {
    assert.equal(normalizePathValue(bad), '');
  }

  // Legitimate paths with internal spaces and directory-internal leading spaces stay intact.
  assert.equal(normalizePathValue('C:\\Program Files\\My App\\hello world.txt'), 'C:\\Program Files\\My App\\hello world.txt');
  assert.equal(normalizePathValue('  C:\\Program Files\\My App\\  '), 'C:\\Program Files\\My App');
  assert.equal(normalizePathValue('C:\\dir\\ leading space.txt'), 'C:\\dir\\ leading space.txt');
  assert.equal(samePath('  d:\\Demo\\My File.txt  ', 'D:\\demo\\my file.txt'), true);

  // dedupePaths trims and deduplicates without cwd-prefix corruption.
  assert.deepEqual(dedupePaths(['  C:\\Windows  ']), ['C:\\Windows']);
  assert.deepEqual(
    dedupePaths(['  C:\\Windows  ', 'c:\\windows\\', '   ', '\t', '  C:\\Program Files\\App\\  ', '  \\\\.\\pipe\\x  ']),
    ['C:\\Windows', 'C:\\Program Files\\App']
  );
});

test('inspectFilePathAsync with isRemote:false bounds timeout without touching remoteNegativeCache (P2-1)', async (t) => {
  t.after(() => resetRemoteProbeState());
  resetRemoteProbeState();

  const tmpDir = useTempDir(t, 'win-explorer-local-timeout-');
  const slowLocal = path.join(tmpDir, 'slow.txt');
  const fastLocal = path.join(tmpDir, 'fast.txt');
  fs.writeFileSync(slowLocal, 'slow', 'utf8');
  fs.writeFileSync(fastLocal, 'fast', 'utf8');

  const origLstat = fs.promises.lstat;
  let fastLstatCalls = 0;
  t.mock.method(fs.promises, 'lstat', (target, ...rest) => {
    const s = String(target);
    if (samePath(s, slowLocal)) {
      return new Promise(() => {});
    }
    if (samePath(s, fastLocal)) {
      fastLstatCalls += 1;
    }
    return origLstat.call(fs.promises, target, ...rest);
  });

  const timedOut = await inspectFilePathAsync(slowLocal, { timeoutMs: 35, isRemote: false });
  assert.equal(timedOut.exists, false);
  assert.equal(timedOut.parentExists, false);

  // Because isRemote:false bypassed runRemoteIo, the drive root must NOT be poisoned in remoteNegativeCache.
  let probeRan = false;
  const probeVal = await runRemoteIo(fastLocal, 200, () => {
    probeRan = true;
    return Promise.resolve('ok');
  });
  assert.equal(probeVal, 'ok');
  assert.equal(probeRan, true);

  const fastMeta = await inspectFilePathAsync(fastLocal, { timeoutMs: 200, isRemote: false });
  assert.equal(fastMeta.exists, true);
  assert.equal(fastLstatCalls, 1);
});
