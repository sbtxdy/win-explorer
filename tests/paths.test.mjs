import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildBreadcrumbs,
  computeCommonDir,
  computeRelativePath,
  dedupePaths,
  inspectFilePathAsync,
  isHiddenName,
  isInternalArtifactFile,
  normalizePathValue,
  resolvePathAsync,
  samePath,
} from '../server/paths.mjs';

test('normalizePathValue and samePath handle Windows casing and trailing slashes', () => {
  assert.equal(normalizePathValue('d:\\foo\\bar\\'), 'D:\\foo\\bar');
  assert.equal(normalizePathValue('d:\\'), 'D:\\');
  assert.equal(samePath('d:\\Demo\\File.txt', 'D:\\demo\\file.txt'), true);
  assert.equal(samePath('D:\\Demo\\A', 'D:\\Demo\\B'), false);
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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'win-explorer-expand-'));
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

test('inspectFilePathAsync probes file, directory, and missing path metadata cleanly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'win-explorer-inspect-'));
  try {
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
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'win-explorer-inspect-async-'));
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
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
