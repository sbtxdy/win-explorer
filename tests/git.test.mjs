import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { TARGETS } from '../scripts/build-ui.mjs';
import {
  GitError,
  annotateItemsWithGit,
  assertGitRef,
  collectWorkingChanges,
  listGitChanges,
  parseNumstat,
  parsePorcelainV2,
  parseRawAndNumstat,
  parseUnifiedDiff,
  readGitDiff,
} from '../server/git.mjs';
import { buildInlineItems } from '../server/inline-card.mjs';
import { resetRemoteProbeState } from '../server/paths.mjs';
import { createToolHandler } from '../server/tools/index.mjs';
import { createPageSandbox } from './helpers/dom-sandbox.mjs';
import { emitToolResult, flush, reply } from './helpers/ui-host.mjs';
import { makeTempDir, useTempDir } from './helpers/fixtures.mjs';
import { SAMPLE_DRIVES } from './helpers/tool-harness.mjs';

const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
})();

test('git parsers handle porcelain v2, -z numstat renames and unified diffs', () => {
  const status = parsePorcelainV2([
    '# branch.head main',
    '1 .M N... 100644 100644 100644 abc abc src/a b.js',
    '2 R. N... 100644 100644 100644 abc abc R100 new.js', 'old.js',
    'u UU N... 100644 100644 100644 100644 a b c conflict.txt',
    '? 新文件.txt',
    '',
  ].join('\0'));
  assert.equal(status.branch, 'main');
  assert.deepEqual(status.entries.map((e) => [e.type, e.xy, e.rel, e.oldRel]), [
    ['changed', '.M', 'src/a b.js', undefined],
    ['renamed', 'R.', 'new.js', 'old.js'],
    ['conflict', 'UU', 'conflict.txt', undefined],
    ['untracked', '??', '新文件.txt', undefined],
  ]);

  const stats = parseNumstat(['1\t2\t', 'old.js', 'new.js', '-\t-\timg.png', ''].join('\0'));
  assert.deepEqual(stats.get('new.js'), { added: 1, deleted: 2, binary: false });
  assert.equal(stats.get('img.png').binary, true);

  const diffText = [
    'diff --git a/x b/x', 'index 1..2 100644', '--- a/x', '+++ b/x',
    '@@ -1,2 +1,2 @@', ' keep', '-old', '+new', '\\ No newline at end of file', '',
  ].join('\n');
  const diff = parseUnifiedDiff(diffText);
  assert.equal(diff.hunks.length, 1);
  assert.deepEqual(diff.hunks[0].lines.map((l) => l.t), [' ', '-', '+', '\\']);
  assert.deepEqual(diff.hunks[0].lines.slice(0, 3).map((l) => [l.o ?? null, l.n ?? null, l.s]),
    [[1, 1, 'keep'], [2, null, 'old'], [null, 2, 'new']]);
  assert.equal(parseUnifiedDiff(diffText, { maxLines: 2 }).truncated, true);
  assert.equal(parseUnifiedDiff('Binary files a/x and b/x differ\n').binary, true);

  for (const ok of ['HEAD~3', 'main...HEAD', 'origin/main', 'v1.0^', '功能/中文分支', 'release/v4.0', 'my.lockfile', 'a'.repeat(200)]) {
    assertGitRef(ok);
  }
  for (const bad of [
    '--output=x',
    'a b',
    '-p',
    '',
    'a\tb',
    'a\nb',
    'a\x00b',
    'a\x1fb',
    'a\x7fb',
    'a?b',
    'a*b',
    'a[b',
    'a\\b',
    'a//b',
    '//main',
    '.lock',
    'foo.lock',
    'a/.lock/b',
    'a/branch.lock/sub',
    'refs/heads/main.lock',
    'a'.repeat(201),
  ]) {
    assert.throws(() => assertGitRef(bad), /比较基准格式无效/);
  }
});

test('git list mode, auto annotation, diffs and range compare on a real repo', { skip: !hasGit && 'git not installed' }, async () => {
  const dir = makeTempDir('win-explorer-git-');
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args,
  ], { cwd: dir, stdio: 'pipe', windowsHide: true });
  const handler = createToolHandler({});
  try {
    git('init', '-q');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\n');
    fs.writeFileSync(path.join(dir, 'old.txt'), 'rename me\n');
    fs.writeFileSync(path.join(dir, 'clean.txt'), 'same\n');
    git('add', '.');
    git('commit', '-qm', 'init');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n2\nthree\n');
    git('mv', 'old.txt', 'new.txt');
    fs.writeFileSync(path.join(dir, 'u.txt'), 'hi\n');

    const card = await buildInlineItems({ git: dir });
    assert.equal(card.sourceMode, 'git');
    assert.match(card.title, /^Git 改动：/);
    const byName = Object.fromEntries(card.items.map((it) => [it.name, it]));
    assert.deepEqual(Object.keys(byName).sort(), ['a.txt', 'new.txt', 'u.txt']);
    assert.equal(byName['a.txt'].status.key, 'modified');
    assert.equal(byName['a.txt'].note, '未暂存');
    assert.deepEqual([byName['a.txt'].git.added, byName['a.txt'].git.deleted], [2, 1]);
    assert.equal(byName['new.txt'].status.key, 'renamed');
    assert.match(byName['new.txt'].note, /old\.txt/);
    assert.equal(byName['u.txt'].status.label, '未跟踪');

    const listed = await buildInlineItems({ items: [
      { path: path.join(dir, 'a.txt') },
      { path: path.join(dir, 'u.txt'), status: 'generated', note: '模型备注' },
      { path: path.join(dir, 'clean.txt') },
    ] });
    assert.deepEqual(listed.items.map((it) => it.status?.key ?? null), ['modified', 'generated', null]);
    assert.deepEqual(listed.items.map((it) => it.note ?? null), ['未暂存', '模型备注', null]);
    assert.equal(listed.items[2].git, null);

    const diff = await handler('get_git_diff', { path: path.join(dir, 'a.txt') });
    assert.ok(!diff.isError, diff.content?.[0]?.text);
    const section = diff.structuredContent.sections[0];
    assert.equal(section.label, '未暂存');
    assert.ok(section.hunks[0].lines.some((l) => l.t === '+' && l.s === '2'));
    assert.ok(section.hunks[0].lines.some((l) => l.t === '-' && l.s === 'two'));

    const untracked = await handler('get_git_diff', { path: path.join(dir, 'u.txt') });
    assert.ok(untracked.structuredContent.sections[0].hunks[0].lines.some((l) => l.t === '+' && l.s === 'hi'));
    const clean = await handler('get_git_diff', { path: path.join(dir, 'clean.txt') });
    assert.deepEqual(clean.structuredContent.sections, []);
    const badBase = await handler('get_git_diff', { path: path.join(dir, 'a.txt'), base: '--output=x' });
    assert.equal(badBase.isError, true);
    assert.match(badBase.content[0].text, /比较基准格式无效/);

    git('add', '-A');
    git('commit', '-qm', 'second');
    const rescan = await handler('refresh_inline_files', { mode: 'git', git: dir });
    assert.equal(rescan.structuredContent.mode, 'git');
    assert.deepEqual(rescan.structuredContent.items, []);

    const range = await buildInlineItems({ git: dir, gitBase: 'HEAD~1' });
    assert.match(range.title, /HEAD~1/);
    const rangeByName = Object.fromEntries(range.items.map((it) => [it.name, it]));
    assert.equal(rangeByName['a.txt'].status.key, 'modified');
    assert.equal(rangeByName['u.txt'].status.key, 'added');
    assert.equal(rangeByName['a.txt'].git.base, 'HEAD~1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('inline card shows diffstat, toggles red/green diff panel and reloads it on git rescan', async () => {
  const env = createPageSandbox(TARGETS.find((target) => target.name === 'inline'));
  const respond = (request, result) => reply(env, request.id, result);
  const gitInfo = { root: 'D:/repo', scope: 'D:/repo', branch: 'main' };
  const fileA = {
    name: 'a.txt', path: 'D:/repo/a.txt', exists: true, size: 3, relativePath: 'a.txt',
    status: { key: 'modified', label: '修改' }, statusFromGit: true, note: '未暂存', noteFromGit: true,
    git: { root: 'D:/repo', rel: 'a.txt', added: 2, deleted: 1, note: '未暂存' },
  };
  emitToolResult(env, {
    sourceMode: 'git', sourceDir: 'D:/repo', git: gitInfo, maxVisible: 5, items: [fileA],
  });
  respond(env.posted[0], { hostCapabilities: {} });
  await flush();
  const list = env.elements.get('list');
  assert.equal(list.querySelector('.diffstat').textContent, '+2−1');

  const diffButton = () => list.querySelector('[data-row-action="diff"]');
  assert.equal(diffButton().textContent, '差异');
  diffButton().click();
  const diffCalls = () => env.posted.filter((m) => m.params?.name === 'get_git_diff');
  assert.equal(diffCalls().length, 1);
  const plain = (value) => JSON.parse(JSON.stringify(value));
  assert.deepEqual(plain(diffCalls()[0].params.arguments), { path: 'D:/repo/a.txt' });
  assert.equal(list.querySelector('.diff-note').textContent, '正在读取差异…');

  const diffResult = { structuredContent: { sections: [{
    label: '未暂存', added: 2, deleted: 1, binary: false, truncated: false,
    hunks: [{ header: '@@ -1,2 +1,3 @@', lines: [
      { t: ' ', o: 1, n: 1, s: 'one' }, { t: '-', o: 2, s: 'two' }, { t: '+', n: 2, s: '2' },
    ] }],
  }] } };
  respond(diffCalls()[0], diffResult);
  await flush();
  const lines = list.querySelectorAll('.diff-line');
  assert.deepEqual(plain(lines.map((l) => l.className)), ['diff-line ctx', 'diff-line del', 'diff-line add']);
  assert.equal(lines[2].querySelector('.diff-code').textContent, '+2');
  assert.equal(list.querySelector('.diff-hunk').textContent, '@@ -1,2 +1,3 @@');
  assert.equal(diffButton().textContent, '收起');
  assert.equal(diffButton().getAttribute('aria-expanded'), 'true');

  env.elements.get('btn-refresh').click();
  const refresh = env.posted.find((m) => m.params?.name === 'refresh_inline_files');
  assert.deepEqual(plain(refresh.params.arguments), { mode: 'git', git: 'D:/repo' });
  respond(refresh, { structuredContent: {
    mode: 'git', sourceDir: 'D:/repo', git: gitInfo, totalCount: 1,
    items: [{ ...fileA, git: { ...fileA.git, added: 5 } }],
  } });
  await flush();
  assert.equal(list.querySelector('.diffstat').textContent, '+5−1');
  assert.equal(diffCalls().length, 2);
  respond(diffCalls()[1], diffResult);
  await flush();
  assert.equal(list.querySelectorAll('.diff-line').length, 3);

  diffButton().click();
  assert.equal(list.querySelector('.diff-panel'), null);
  assert.equal(diffButton().textContent, '差异');
});

test('state store and buildInlineItems persist diffWrap preference and default legacy state to true', async () => {
  const os = await import('node:os');
  const { createStateStore } = await import('../server/state.mjs');
  const { handleUpdateBrowserPrefs } = await import('../server/tools/browser-tools.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'win-explorer-diffwrap-'));
  try {
    const stateFile = path.join(tmp, 'state.json');
    // Legacy state file without diffWrap must default to true.
    fs.writeFileSync(stateFile, JSON.stringify({ showHidden: true }), 'utf8');
    const store = createStateStore(stateFile);
    assert.equal(store.getState().diffWrap, true);

    const res = await handleUpdateBrowserPrefs(
      { diffWrap: false },
      {
        stateStore: store,
        shell: {},
        browserService: { getQuickRoots: async () => [], clearInvalidPins: async () => 0 },
      }
    );
    assert.equal(res.structuredContent.prefs.diffWrap, false);
    assert.equal(store.getState().diffWrap, false);

    // Reloading from disk preserves diffWrap: false.
    const reloaded = createStateStore(stateFile);
    assert.equal(reloaded.getState().diffWrap, false);

    // buildInlineItems forwards persisted diffWrap into payload.
    const f = path.join(tmp, 'sample.txt');
    fs.writeFileSync(f, 'hi\n', 'utf8');
    const card = await buildInlineItems({ paths: [f] }, reloaded);
    assert.equal(card.diffWrap, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildInlineItems forwards persisted groupByDir preference and preserves same-file multi-line items', async (t) => {
  const { createStateStore } = await import('../server/state.mjs');
  const { handleUpdateBrowserPrefs } = await import('../server/tools/browser-tools.mjs');
  const tmp = useTempDir(t, 'win-explorer-inline-groupbydir-');
  const stateFile = path.join(tmp, 'state.json');

  // Legacy state file without groupByDir must default to false.
  fs.writeFileSync(stateFile, JSON.stringify({ showHidden: false }), 'utf8');
  const store = createStateStore(stateFile);
  assert.equal(store.getState().groupByDir, false);

  const res = await handleUpdateBrowserPrefs(
    { groupByDir: true },
    {
      stateStore: store,
      shell: {},
      browserService: { getQuickRoots: async () => [], clearInvalidPins: async () => 0 },
    }
  );
  assert.equal(res.structuredContent.prefs.groupByDir, true);
  assert.equal(store.getState().groupByDir, true);

  const reloaded = createStateStore(stateFile);
  assert.equal(reloaded.getState().groupByDir, true);

  const targetFile = path.join(tmp, 'app.js');
  fs.writeFileSync(targetFile, 'line1\nline2\n', 'utf8');

  // List mode forwards groupByDir and keeps distinct line bookmarks on the same file while deduping identical locations.
  const listCard = await buildInlineItems(
    {
      items: [
        { path: `${targetFile}#L10`, note: '顶部入口' },
        { path: `${targetFile}#L85`, note: '底部出口' },
        { path: targetFile, line: 85, note: '重复85' },
        { path: targetFile, line: 120, note: '第三处' },
      ],
    },
    reloaded
  );
  assert.equal(listCard.groupByDir, true);
  assert.equal(listCard.items.length, 3);
  assert.deepEqual(
    listCard.items.map((it) => [it.location, it.note]),
    [
      ['L10', '顶部入口'],
      ['L85', '底部出口'],
      ['L120', '第三处'],
    ]
  );

  // Directory mode also forwards groupByDir.
  const dirCard = await buildInlineItems({ directory: tmp }, reloaded);
  assert.equal(dirCard.groupByDir, true);

  // Git mode also forwards groupByDir when git is available.
  if (hasGit) {
    const repoDir = path.join(tmp, 'repo');
    fs.mkdirSync(repoDir);
    const git = createTestRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'v1\n', 'utf8');
    git('add', '.');
    git('commit', '-qm', 'init');
    fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'v2\n', 'utf8');
    const gitCard = await buildInlineItems({ git: repoDir }, reloaded);
    assert.equal(gitCard.groupByDir, true);
  }
});

function createTestRepo(dir) {
  const git = (...args) => execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args],
    { cwd: dir, stdio: 'pipe', windowsHide: true }
  );
  git('init', '-q');
  return git;
}

test('git pathspecs match case-insensitively on Windows across listGitChanges, annotateItemsWithGit, and readGitDiff', {
  skip: (!hasGit && 'git not installed') || (process.platform !== 'win32' && 'Windows case-insensitive pathspec test'),
}, async (t) => {
  const dir = useTempDir(t, 'win-explorer-git-icase-');
  const git = createTestRepo(dir);

  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), 'Title\nold line\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'App.js'), 'export const v = 1;\nconsole.log(v);\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'clean.txt'), 'unchanged\n', 'utf8');
  git('add', '.');
  git('commit', '-qm', 'initial');

  fs.writeFileSync(path.join(dir, 'README.md'), 'Title\nnew line\nextra line\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'App.js'), 'export const v = 2;\nexport const w = 3;\nconsole.log(v, w);\n', 'utf8');

  // 1. listGitChanges with lowercase 'src', uppercase 'SRC', and lowercase 'readme.md'.
  for (const dirVariant of ['src', 'SRC']) {
    const res = await listGitChanges(path.join(dir, dirVariant));
    assert.equal(res.items.length, 1, `expected 1 change under ${dirVariant}`);
    assert.equal(res.items[0].git.rel, 'src/App.js');
    assert.ok(res.items[0].git.added > 0, `${dirVariant} must report non-zero added`);
    assert.ok(res.items[0].git.deleted > 0, `${dirVariant} must report non-zero deleted`);
  }

  const readmeList = await listGitChanges(path.join(dir, 'readme.md'));
  assert.equal(readmeList.items.length, 1);
  assert.equal(readmeList.items[0].git.rel, 'README.md');
  assert.ok(readmeList.items[0].git.added > 0);
  assert.ok(readmeList.items[0].git.deleted > 0);

  // 2. annotateItemsWithGit with mismatched-case paths still annotates status and added/deleted.
  const annotated = await annotateItemsWithGit([
    { path: path.join(dir, 'readme.md') },
    { path: path.join(dir, 'SRC', 'app.js') },
    { path: path.join(dir, 'CLEAN.TXT') },
  ]);
  assert.ok(annotated[0].git, 'readme.md must be annotated');
  assert.equal(annotated[0].git.badge.key, 'modified');
  assert.ok(annotated[0].git.added > 0 && annotated[0].git.deleted > 0);
  assert.ok(annotated[1].git, 'SRC/app.js must be annotated');
  assert.equal(annotated[1].git.badge.key, 'modified');
  assert.ok(annotated[1].git.added > 0 && annotated[1].git.deleted > 0);
  assert.equal(annotated[2].git, null);

  // 3. readGitDiff with mismatched-case file paths returns non-empty sections.
  const appDiff = await readGitDiff({ path: path.join(dir, 'SRC', 'app.js') });
  assert.equal(appDiff.clean, false);
  assert.ok(appDiff.sections.length > 0);
  assert.ok(appDiff.sections[0].hunks.length > 0);

  const readmeDiff = await readGitDiff({ path: path.join(dir, 'readme.md') });
  assert.equal(readmeDiff.clean, false);
  assert.ok(readmeDiff.sections.length > 0);

  // 4. readGitDiff with base: 'HEAD' on an unmodified file returns clean: true and empty sections.
  const cleanBaseDiff = await readGitDiff({ path: path.join(dir, 'clean.txt'), base: 'HEAD' });
  assert.equal(cleanBaseDiff.clean, true);
  assert.equal(cleanBaseDiff.sections.length, 0);
});

test('listGitChanges and readGitDiff throw GitError ETIMEDOUT on slow remote stat/lstat instead of hanging', async (t) => {
  t.after(() => resetRemoteProbeState());
  resetRemoteProbeState();

  const origStat = fsPromises.stat;
  const origLstat = fsPromises.lstat;

  // 1. Slow stat on remote mapped drive -> listGitChanges throws ETIMEDOUT.
  const slowStatPath = 'Z:\\offline-git-stat\\repo';
  const statMock1 = t.mock.method(fsPromises, 'stat', async (p, ...rest) => {
    if (String(p).toLowerCase() === slowStatPath.toLowerCase()) {
      await new Promise((r) => setTimeout(r, 200));
    }
    return origStat.call(fsPromises, p, ...rest);
  });

  const t0 = Date.now();
  await assert.rejects(
    () => listGitChanges(slowStatPath, { knownDrives: SAMPLE_DRIVES, remoteTimeoutMs: 40 }),
    (err) => err instanceof GitError && err.code === 'ETIMEDOUT'
  );
  assert.ok(Date.now() - t0 < 1500, 'listGitChanges slow stat must time out promptly');
  statMock1.mock.restore();

  // 2. Fast stat (directory) + slow .git lstat -> listGitChanges throws ETIMEDOUT.
  resetRemoteProbeState();
  const slowLstatRepo = 'Z:\\offline-git-lstat\\repo';
  const slowGitMarker = path.win32.join(slowLstatRepo, '.git').toLowerCase();
  const statMock2 = t.mock.method(fsPromises, 'stat', async (p, ...rest) => {
    if (String(p).toLowerCase() === slowLstatRepo.toLowerCase()) {
      return { isDirectory: () => true };
    }
    return origStat.call(fsPromises, p, ...rest);
  });
  const lstatMock2 = t.mock.method(fsPromises, 'lstat', async (p, ...rest) => {
    if (String(p).toLowerCase() === slowGitMarker) {
      await new Promise((r) => setTimeout(r, 200));
    }
    return origLstat.call(fsPromises, p, ...rest);
  });

  await assert.rejects(
    () => listGitChanges(slowLstatRepo, { knownDrives: SAMPLE_DRIVES, remoteTimeoutMs: 40 }),
    (err) => err instanceof GitError && err.code === 'ETIMEDOUT'
  );
  statMock2.mock.restore();
  lstatMock2.mock.restore();

  // 3. Slow stat on remote UNC path -> readGitDiff throws ETIMEDOUT.
  resetRemoteProbeState();
  const slowUncFile = '\\\\offline-git-nas\\share\\app.js';
  const statMock3 = t.mock.method(fsPromises, 'stat', async (p, ...rest) => {
    if (String(p).toLowerCase() === slowUncFile.toLowerCase()) {
      await new Promise((r) => setTimeout(r, 200));
    }
    return origStat.call(fsPromises, p, ...rest);
  });

  await assert.rejects(
    () => readGitDiff({ path: slowUncFile, knownDrives: SAMPLE_DRIVES, remoteTimeoutMs: 40 }),
    (err) => err instanceof GitError && err.code === 'ETIMEDOUT'
  );
  statMock3.mock.restore();
});

test('git handles real merge conflicts (@@@ combined diff), Chinese/bracket filenames, and dual staged+unstaged large diff budgets', {
  skip: !hasGit && 'git not installed',
}, async (t) => {
  // 1. Real merge conflict -> listGitChanges marks conflict & readGitDiff parses @@@ combined diff.
  const conflictDir = useTempDir(t, 'win-explorer-git-conflict-');
  const gitC = createTestRepo(conflictDir);
  const conflictFile = path.join(conflictDir, 'conflict.txt');
  fs.writeFileSync(conflictFile, 'base-line\n', 'utf8');
  gitC('add', '.');
  gitC('commit', '-qm', 'base');

  gitC('checkout', '-qb', 'feature');
  fs.writeFileSync(conflictFile, 'feature-change\n', 'utf8');
  gitC('commit', '-aqm', 'feature');

  gitC('checkout', '-q', '-');
  fs.writeFileSync(conflictFile, 'main-change\n', 'utf8');
  gitC('commit', '-aqm', 'main');

  let mergeFailed = false;
  try {
    gitC('merge', 'feature');
  } catch {
    mergeFailed = true;
  }
  assert.equal(mergeFailed, true, 'merge must produce a real conflict');

  const conflictList = await listGitChanges(conflictDir);
  const conflictItem = conflictList.items.find((it) => it.git.rel === 'conflict.txt');
  assert.ok(conflictItem, 'conflict.txt must appear in listGitChanges');
  assert.equal(conflictItem.status.key, 'conflict');
  assert.equal(conflictItem.git.stage, 'conflict');

  const conflictDiff = await readGitDiff({ path: conflictFile });
  assert.equal(conflictDiff.clean, false);
  assert.equal(conflictDiff.sections.length, 1);
  assert.equal(conflictDiff.sections[0].label, '冲突');
  assert.ok(conflictDiff.sections[0].hunks.length >= 1);
  assert.ok(
    conflictDiff.sections[0].hunks[0].header.startsWith('@@@'),
    `expected combined diff @@@ header, got: ${conflictDiff.sections[0].hunks[0].header}`
  );
  const conflictTexts = conflictDiff.sections[0].hunks[0].lines.map((l) => l.s);
  assert.ok(conflictTexts.some((s) => s.includes('main-change')), 'combined diff must include ours side');
  assert.ok(conflictTexts.some((s) => s.includes('feature-change')), 'combined diff must include theirs side');

  // 2. Chinese + brackets + spaces filename: [draft] 报告 (1).md.
  const specialDir = useTempDir(t, 'win-explorer-git-special-');
  const gitS = createTestRepo(specialDir);
  const specialName = '[draft] 报告 (1).md';
  const specialPath = path.join(specialDir, specialName);
  fs.writeFileSync(specialPath, '标题\n旧内容\n', 'utf8');
  gitS('add', '.');
  gitS('commit', '-qm', 'add special');
  fs.writeFileSync(specialPath, '标题\n新中文内容\n补充一行\n', 'utf8');

  const specialList = await listGitChanges(specialPath);
  assert.equal(specialList.items.length, 1);
  assert.equal(specialList.items[0].name, specialName);
  assert.equal(specialList.items[0].status.key, 'modified');
  assert.equal(specialList.items[0].git.added, 2);
  assert.equal(specialList.items[0].git.deleted, 1);

  const specialAnnotated = await annotateItemsWithGit([{ path: specialPath }]);
  assert.ok(specialAnnotated[0].git);
  assert.equal(specialAnnotated[0].git.added, 2);
  assert.equal(specialAnnotated[0].git.deleted, 1);

  const specialDiff = await readGitDiff({ path: specialPath });
  assert.equal(specialDiff.clean, false);
  assert.equal(specialDiff.sections.length, 1);
  assert.ok(specialDiff.sections[0].hunks[0].lines.some((l) => l.t === '-' && l.s === '旧内容'));
  assert.ok(specialDiff.sections[0].hunks[0].lines.some((l) => l.t === '+' && l.s === '新中文内容'));

  // 3. Dual staged + unstaged large diffs: stage === 'partial' and guaranteed 1000-line floor per section.
  const budgetDir = useTempDir(t, 'win-explorer-git-budget-');
  const gitB = createTestRepo(budgetDir);

  // 3a. Staged has 1200 lines alongside unstaged changes -> staged is capped at 1000 lines and unstaged is guaranteed to display.
  const splitFile = path.join(budgetDir, 'split.txt');
  fs.writeFileSync(splitFile, 'seed\n', 'utf8');
  gitB('add', 'split.txt');
  gitB('commit', '-qm', 'seed split');

  const stagedLines = ['seed', ...Array.from({ length: 1200 }, (_, i) => `staged-${i}`)];
  fs.writeFileSync(splitFile, `${stagedLines.join('\n')}\n`, 'utf8');
  gitB('add', 'split.txt');
  fs.writeFileSync(splitFile, `${[...stagedLines, 'extra-unstaged-1', 'extra-unstaged-2'].join('\n')}\n`, 'utf8');

  const partialList = await listGitChanges(splitFile);
  assert.equal(partialList.items.length, 1);
  assert.equal(partialList.items[0].git.stage, 'partial');
  assert.equal(partialList.items[0].note, '部分暂存');

  const splitDiff = await readGitDiff({ path: splitFile });
  assert.equal(splitDiff.clean, false);
  assert.equal(splitDiff.sections.length, 2);
  assert.equal(splitDiff.sections[0].label, '已暂存');
  assert.equal(splitDiff.sections[0].truncated, true);
  assert.ok(splitDiff.sections[0].added > 0 && splitDiff.sections[0].added <= 1000);
  assert.equal(splitDiff.sections[1].label, '未暂存');
  assert.equal(splitDiff.sections[1].truncated, false);
  assert.equal(splitDiff.sections[1].added, 2);
  const unstagedTexts = splitDiff.sections[1].hunks[0].lines.map((l) => l.s);
  assert.ok(unstagedTexts.includes('extra-unstaged-1'));
  assert.ok(unstagedTexts.includes('extra-unstaged-2'));

  // 3b. Both staged (>2000) and unstaged (>1000) overflow -> staged capped at 1000 and unstaged gets >=1000 then truncates.
  const overflowFile = path.join(budgetDir, 'overflow.txt');
  fs.writeFileSync(overflowFile, 'seed\n', 'utf8');
  gitB('add', 'overflow.txt');
  gitB('commit', '-qm', 'seed overflow');

  const hugeStaged = ['seed', ...Array.from({ length: 2200 }, (_, i) => `big-staged-${i}`)];
  fs.writeFileSync(overflowFile, `${hugeStaged.join('\n')}\n`, 'utf8');
  gitB('add', 'overflow.txt');
  const hugeBoth = [...hugeStaged, ...Array.from({ length: 1200 }, (_, i) => `big-unstaged-${i}`)];
  fs.writeFileSync(overflowFile, `${hugeBoth.join('\n')}\n`, 'utf8');

  const overflowDiff = await readGitDiff({ path: overflowFile });
  assert.equal(overflowDiff.clean, false);
  assert.equal(overflowDiff.sections.length, 2);
  assert.equal(overflowDiff.sections[0].label, '已暂存');
  assert.equal(overflowDiff.sections[0].truncated, true);
  assert.ok(overflowDiff.sections[0].added > 0 && overflowDiff.sections[0].added <= 1000);
  assert.equal(overflowDiff.sections[1].label, '未暂存');
  assert.equal(overflowDiff.sections[1].truncated, true);
  assert.ok(overflowDiff.sections[1].hunks.length >= 1, 'unstaged section must receive guaranteed 1000-line floor');
  assert.ok(overflowDiff.sections[1].added > 0 && overflowDiff.sections[1].added <= 1000);

  // 3c. Single staged-only section still receives the full 2000-line budget.
  const stagedOnlyFile = path.join(budgetDir, 'staged-only.txt');
  fs.writeFileSync(stagedOnlyFile, 'seed\n', 'utf8');
  gitB('add', 'staged-only.txt');
  gitB('commit', '-qm', 'seed staged-only');
  fs.writeFileSync(
    stagedOnlyFile,
    `${['seed', ...Array.from({ length: 1500 }, (_, i) => `only-staged-${i}`)].join('\n')}\n`,
    'utf8'
  );
  gitB('add', 'staged-only.txt');
  const singleDiff = await readGitDiff({ path: stagedOnlyFile });
  assert.equal(singleDiff.sections.length, 1);
  assert.equal(singleDiff.sections[0].label, '已暂存');
  assert.equal(singleDiff.sections[0].truncated, false);
  assert.equal(singleDiff.sections[0].added, 1500);
});

test('parseUnifiedDiff preserves combined diff prefixes/oldNo and empty context lines, and parsePorcelainV2 drops truncated tails', () => {
  // 1. Standard unified diff with bare empty line "" inside hunk must not truncate following lines.
  const unifiedWithBlank = [
    'diff --git a/a.txt b/a.txt',
    '--- a/a.txt',
    '+++ b/a.txt',
    '@@ -1,4 +1,4 @@',
    ' line1',
    '',
    '-old3',
    '+new3',
    ' line4',
    '',
  ].join('\n');
  const unified = parseUnifiedDiff(unifiedWithBlank);
  assert.equal(unified.hunks.length, 1);
  assert.deepEqual(
    unified.hunks[0].lines.map((l) => [l.t, l.o ?? null, l.n ?? null, l.s]),
    [
      [' ', 1, 1, 'line1'],
      [' ', 2, 2, ''],
      ['-', 3, null, 'old3'],
      ['+', null, 3, 'new3'],
      [' ', 4, 4, 'line4'],
    ]
  );

  // 2. Combined diff (@@@, width=2): preserve full column prefix `p`, do not increment oldNo on parent-2 delete ` -`,
  //    advance oldNo on parent-1 kept line ` +`, and keep parsing across empty context lines `""`.
  const combinedText = [
    'diff --cc f.txt',
    '@@@ -1,5 -1,5 +1,6 @@@',
    '  ctx1',
    '',
    '- delP1',
    ' -delP2',
    '--delBoth',
    ' +fromP1',
    '+ fromP2',
    '++marker',
    '  after',
    '',
  ].join('\n');
  const combined = parseUnifiedDiff(combinedText);
  assert.equal(combined.hunks.length, 1);
  assert.deepEqual(
    combined.hunks[0].lines.map((l) => [l.t, l.p, l.o ?? null, l.n ?? null, l.s]),
    [
      [' ', '  ', 1, 1, 'ctx1'],
      [' ', '  ', 2, 2, ''],
      ['-', '- ', 3, null, 'delP1'],
      ['-', ' -', null, null, 'delP2'],
      ['-', '--', 4, null, 'delBoth'],
      ['+', ' +', 5, 3, 'fromP1'],
      ['+', '+ ', null, 4, 'fromP2'],
      ['+', '++', null, 5, 'marker'],
      [' ', '  ', 6, 6, 'after'],
    ]
  );

  // 3. Truncated porcelain v2 and numstat -z outputs discard incomplete trailing records and incomplete rename pairs.
  const truncStatus = parsePorcelainV2(
    ['# branch.head main', '1 .M N... 100644 100644 100644 a b ok.js', '? partial-no-nul'].join('\0'),
    { truncated: true }
  );
  assert.equal(truncStatus.branch, 'main');
  assert.deepEqual(truncStatus.entries.map((e) => e.rel), ['ok.js']);

  const truncRenamePair = parsePorcelainV2(
    ['1 .M N... 100644 100644 100644 a b ok.js', '2 R. N... 100644 100644 100644 a b R100 new.js', ''].join('\0'),
    { truncated: true }
  );
  assert.deepEqual(truncRenamePair.entries.map((e) => e.rel), ['ok.js']);

  const truncNumstat = parseNumstat(['3\t1\tok.js', '5\t2\tpartial'].join('\0'), { truncated: true });
  assert.deepEqual(truncNumstat.get('ok.js'), { added: 3, deleted: 1, binary: false });
  assert.equal(truncNumstat.has('partial'), false);
});

test('git handles truncated UTF-8 Chinese diffs without mojibake, UTF-16 untracked files, Chinese LANG binary diffs, and ..env root files', {
  skip: !hasGit && 'git not installed',
}, async (t) => {
  const dir = useTempDir(t, 'win-explorer-git-wp3-');
  const git = createTestRepo(dir);

  // 1. Root-level ..env / ..notes.md filenames must not be rejected by toRel.
  const dotDotEnv = path.join(dir, '..env');
  const dotDotNotes = path.join(dir, '..notes.md');
  const cleanFile = path.join(dir, 'clean.txt');
  const cnBinFile = path.join(dir, '图片测试.bin');
  const trackedBigFile = path.join(dir, 'big-cn-tracked.txt');
  fs.writeFileSync(dotDotEnv, 'API=1\n', 'utf8');
  fs.writeFileSync(cleanFile, 'same\n', 'utf8');
  fs.writeFileSync(cnBinFile, Buffer.from([0x00, 0x01, 0x02, 0x03]));
  fs.writeFileSync(trackedBigFile, '标题\n', 'utf8');
  git('add', '.');
  git('commit', '-qm', 'init');

  fs.writeFileSync(dotDotEnv, 'API=2\n', 'utf8');
  fs.writeFileSync(dotDotNotes, 'note1\nnote2\n', 'utf8');

  const dotEnvList = await listGitChanges(dotDotEnv);
  assert.equal(dotEnvList.items.length, 1);
  assert.equal(dotEnvList.items[0].git.rel, '..env');

  const dotEnvDiff = await readGitDiff({ path: dotDotEnv });
  assert.equal(dotEnvDiff.rel, '..env');
  assert.equal(dotEnvDiff.clean, false);
  assert.ok(dotEnvDiff.sections[0].hunks[0].lines.some((l) => l.t === '+' && l.s === 'API=2'));

  const dotAnnotated = await annotateItemsWithGit([{ path: dotDotEnv }, { path: dotDotNotes }]);
  assert.equal(dotAnnotated[0].git?.rel, '..env');
  assert.equal(dotAnnotated[1].git?.rel, '..notes.md');
  assert.equal(dotAnnotated[1].git?.added, 2);

  // 2. readGitDiff must not blind-fallback to changes[0] when target path is clean but oldPath is modified.
  const cleanWithModifiedOld = await readGitDiff({ path: cleanFile, oldPath: dotDotEnv });
  assert.equal(cleanWithModifiedOld.clean, true);
  assert.deepEqual(cleanWithModifiedOld.sections, []);

  // 3. UTF-16LE & UTF-16BE untracked files must be decoded as text (line counts + diff), while real binary stays binary.
  const utf16LePath = path.join(dir, 'utf16le.txt');
  const utf16BePath = path.join(dir, 'utf16be.txt');
  const realBinUntracked = path.join(dir, 'raw.bin');
  fs.writeFileSync(
    utf16LePath,
    Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('第一行\r\n第二行\r\n第三行\r\n', 'utf16le')])
  );
  const beBody = Buffer.from('甲行\n乙行\n', 'utf16le').swap16();
  fs.writeFileSync(utf16BePath, Buffer.concat([Buffer.from([0xfe, 0xff]), beBody]));
  fs.writeFileSync(realBinUntracked, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));

  const utf16List = await listGitChanges(dir);
  const byRel = Object.fromEntries(utf16List.items.map((it) => [it.git.rel, it]));
  assert.equal(byRel['utf16le.txt'].git.binary, undefined);
  assert.equal(byRel['utf16le.txt'].git.added, 3);
  assert.equal(byRel['utf16be.txt'].git.binary, undefined);
  assert.equal(byRel['utf16be.txt'].git.added, 2);
  assert.equal(byRel['raw.bin'].git.binary, true);

  const utf16LeDiff = await readGitDiff({ path: utf16LePath });
  assert.equal(utf16LeDiff.sections[0].binary, false);
  assert.deepEqual(utf16LeDiff.sections[0].hunks[0].lines.map((l) => l.s), ['第一行', '第二行', '第三行']);

  const utf16BeDiff = await readGitDiff({ path: utf16BePath });
  assert.equal(utf16BeDiff.sections[0].binary, false);
  assert.deepEqual(utf16BeDiff.sections[0].hunks[0].lines.map((l) => l.s), ['甲行', '乙行']);

  const rawBinDiff = await readGitDiff({ path: realBinUntracked });
  assert.equal(rawBinDiff.sections[0].binary, true);

  // 4. Truncated 1 MiB UTF-8 Chinese untracked file (cut mid-3-byte char) must stay valid UTF-8, not GB18030 mojibake.
  const untrackedBigPath = path.join(dir, 'big-cn-untracked.txt');
  const untrackedPrefix = Buffer.from('首行中文校验!\n', 'utf8'); // 20 bytes -> (1 MiB - 20) % 3 === 2, cutting mid-'中'
  const untrackedRepeat = Buffer.from('中'.repeat(350000), 'utf8');
  const untrackedBuf = Buffer.concat([untrackedPrefix, untrackedRepeat]);
  assert.equal(untrackedBuf[1024 * 1024] & 0xc0, 0x80, '1 MiB cut must split a multi-byte UTF-8 char');
  fs.writeFileSync(untrackedBigPath, untrackedBuf);

  const bigUntrackedDiff = await readGitDiff({ path: untrackedBigPath });
  assert.equal(bigUntrackedDiff.sections[0].binary, false);
  assert.equal(bigUntrackedDiff.sections[0].truncated, true);
  assert.equal(bigUntrackedDiff.sections[0].hunks[0].lines[0].s, '首行中文校验!');
  assert.ok(bigUntrackedDiff.sections[0].hunks[0].lines[1].s.startsWith('中'.repeat(100)));

  // 5. Truncated 2 MiB UTF-8 Chinese tracked git diff (cut mid-3-byte char) must stay valid UTF-8.
  const payloadTail = '中'.repeat(720000); // > 2 MiB
  let splitMidChar = false;
  for (let pad = 0; pad < 3; pad += 1) {
    fs.writeFileSync(trackedBigFile, `标题\n中文头部校验${'x'.repeat(pad)}\n${payloadTail}\n`, 'utf8');
    const rawDiffBuf = execFileSync(
      'git',
      ['-c', 'core.quotepath=false', '-c', 'color.ui=false', 'diff', '--no-color', '--no-ext-diff', '-M', '-U3', '--', 'big-cn-tracked.txt'],
      { cwd: dir, stdio: 'pipe', windowsHide: true, maxBuffer: 4 * 1024 * 1024 }
    );
    if (rawDiffBuf.length > 2 * 1024 * 1024 && (rawDiffBuf[2 * 1024 * 1024] & 0xc0) === 0x80) {
      splitMidChar = true;
      break;
    }
  }
  assert.equal(splitMidChar, true, '2 MiB diff cut must split a multi-byte UTF-8 char');
  const bigTrackedDiff = await readGitDiff({ path: trackedBigFile });
  assert.equal(bigTrackedDiff.sections[0].binary, false);
  assert.equal(bigTrackedDiff.sections[0].truncated, true);
  const trackedLines = bigTrackedDiff.sections[0].hunks[0].lines.map((l) => l.s);
  assert.ok(trackedLines.some((s) => s.startsWith('中文头部校验')), 'tracked diff must decode as UTF-8, not GB18030');
  assert.ok(trackedLines.some((s) => s.startsWith('中'.repeat(100))));

  // 6. Chinese LANG/LANGUAGE env vars must not break binary diff detection or Chinese filenames.
  fs.writeFileSync(cnBinFile, Buffer.from([0x00, 0x01, 0x02, 0x04, 0x05]));
  const prevLang = process.env.LANG;
  const prevLanguage = process.env.LANGUAGE;
  process.env.LANG = 'zh_CN.UTF-8';
  process.env.LANGUAGE = 'zh_CN';
  try {
    const cnBinList = await listGitChanges(cnBinFile);
    assert.equal(cnBinList.items.length, 1);
    assert.equal(cnBinList.items[0].name, '图片测试.bin');
    assert.equal(cnBinList.items[0].git.binary, true);

    const cnBinDiff = await readGitDiff({ path: cnBinFile });
    assert.equal(cnBinDiff.clean, false);
    assert.equal(cnBinDiff.sections.length, 1);
    assert.equal(cnBinDiff.sections[0].binary, true);
  } finally {
    if (prevLang === undefined) delete process.env.LANG;
    else process.env.LANG = prevLang;
    if (prevLanguage === undefined) delete process.env.LANGUAGE;
    else process.env.LANGUAGE = prevLanguage;
  }
});

test('git prioritizes conflicts before 200-item cap, counts untracked lines only for displayed entries, and supports single-file git cards & branch refresh', {
  skip: !hasGit && 'git not installed',
}, async (t) => {
  const dir = useTempDir(t, 'win-explorer-git-priority-');
  const git = createTestRepo(dir);
  const conflictFile = path.join(dir, 'zzz-conflict.txt');
  const siblingFile = path.join(dir, 'other.txt');
  fs.writeFileSync(conflictFile, 'base\n', 'utf8');
  fs.writeFileSync(siblingFile, 'seed\n', 'utf8');
  git('add', '.');
  git('commit', '-qm', 'base');

  git('checkout', '-qb', 'feat');
  fs.writeFileSync(conflictFile, 'feat-side\n', 'utf8');
  git('commit', '-aqm', 'feat');

  git('checkout', '-q', '-');
  fs.writeFileSync(conflictFile, 'main-side\n', 'utf8');
  git('commit', '-aqm', 'main');

  let mergeFailed = false;
  try {
    git('merge', 'feat');
  } catch {
    mergeFailed = true;
  }
  assert.equal(mergeFailed, true);

  // Add 205 untracked files alphabetically before zzz-conflict.txt.
  for (let i = 0; i < 205; i += 1) {
    fs.writeFileSync(path.join(dir, `a-${String(i).padStart(3, '0')}.txt`), `line-${i}\n`, 'utf8');
  }

  const origReadFile = fsPromises.readFile;
  const readTargets = [];
  const readMock = t.mock.method(fsPromises, 'readFile', (p, ...rest) => {
    readTargets.push(String(p));
    return origReadFile.call(fsPromises, p, ...rest);
  });

  const listed = await listGitChanges(dir);
  readMock.mock.restore();

  assert.equal(listed.totalCount, 206);
  assert.equal(listed.items.length, 200);
  assert.equal(listed.omittedCount, 6);
  assert.equal(listed.items[0].git.rel, 'zzz-conflict.txt');
  assert.equal(listed.items[0].status.key, 'conflict');
  assert.equal(listed.items[1].git.added, 1);
  // Untracked line counting must only read the 199 displayed untracked files, never all 205.
  assert.equal(readTargets.length, 199);

  // annotateItemsWithGit still counts lines only for matched untracked entries.
  const annTargets = [];
  const annReadMock = t.mock.method(fsPromises, 'readFile', (p, ...rest) => {
    annTargets.push(String(p));
    return origReadFile.call(fsPromises, p, ...rest);
  });
  const targetA = path.join(dir, 'a-000.txt');
  const targetB = path.join(dir, 'a-204.txt');
  const annotated = await annotateItemsWithGit([{ path: targetA }, { path: targetB }]);
  annReadMock.mock.restore();
  assert.equal(annotated[0].git?.added, 1);
  assert.equal(annotated[1].git?.added, 1);
  assert.equal(annTargets.length, 2);

  // Resolve conflict so we can test single-file buildInlineItems({ git: singleFile }) + recentDirs + branch refresh.
  git('merge', '--abort');
  fs.writeFileSync(siblingFile, 'changed-sibling\n', 'utf8');
  const recordedDirs = [];
  const fakeStore = {
    getState: () => ({ diffWrap: true }),
    recordRecentDir: async (d) => { recordedDirs.push(d); },
  };
  const singleFileCard = await buildInlineItems({ git: siblingFile }, fakeStore);
  assert.equal(singleFileCard.sourceMode, 'git');
  assert.equal(singleFileCard.items.length, 1);
  assert.equal(singleFileCard.items[0].git.rel, 'other.txt');
  assert.equal(singleFileCard.git.scope.toLowerCase(), siblingFile.toLowerCase());
  assert.equal(recordedDirs.length, 1);
  assert.equal(recordedDirs[0].toLowerCase(), dir.toLowerCase());

  // refresh_inline_files(mode: 'git') returns updated git.branch after branch switch.
  const handler = createToolHandler({ stateStore: fakeStore });
  git('checkout', '-qb', 'branch-refresh-test');
  const refreshed = await handler('refresh_inline_files', { mode: 'git', git: siblingFile });
  assert.equal(refreshed.structuredContent.mode, 'git');
  assert.equal(refreshed.structuredContent.git.branch, 'branch-refresh-test');
  assert.equal(refreshed.structuredContent.items.length, 1);
});

test('parseRawAndNumstat parses add/modify/delete, R100 renames, binary stats, and safely drops truncated tails', () => {
  const combined = [
    ':000000 100644 0000000 1111111 A', 'added.txt',
    ':100644 100644 1111111 2222222 M', 'mod.txt',
    ':100644 000000 2222222 0000000 D', 'gone.txt',
    ':100644 100644 3333333 3333333 R100', 'old name.js', 'new name.js',
    ':100644 100644 4444444 5555555 C095', 'src.js', 'copy.js',
    ':100644 100644 6666666 7777777 M', 'logo.png',
    '5\t0\tadded.txt',
    '3\t2\tmod.txt',
    '0\t4\tgone.txt',
    '1\t1\t', 'old name.js', 'new name.js',
    '2\t0\t', 'src.js', 'copy.js',
    '-\t-\tlogo.png',
    '',
  ].join('\0');

  const parsed = parseRawAndNumstat(combined);
  assert.deepEqual(parsed.entries, [
    { letter: 'A', oldRel: null, rel: 'added.txt' },
    { letter: 'M', oldRel: null, rel: 'mod.txt' },
    { letter: 'D', oldRel: null, rel: 'gone.txt' },
    { letter: 'R', oldRel: 'old name.js', rel: 'new name.js' },
    { letter: 'C', oldRel: 'src.js', rel: 'copy.js' },
    { letter: 'M', oldRel: null, rel: 'logo.png' },
  ]);
  assert.deepEqual(parsed.stats.get('added.txt'), { added: 5, deleted: 0, binary: false });
  assert.deepEqual(parsed.stats.get('mod.txt'), { added: 3, deleted: 2, binary: false });
  assert.deepEqual(parsed.stats.get('gone.txt'), { added: 0, deleted: 4, binary: false });
  assert.deepEqual(parsed.stats.get('new name.js'), { added: 1, deleted: 1, binary: false });
  assert.deepEqual(parsed.stats.get('copy.js'), { added: 2, deleted: 0, binary: false });
  assert.deepEqual(parsed.stats.get('logo.png'), { added: 0, deleted: 0, binary: true });

  // Truncated in --raw right at R100\0old\0 (both with and without trailing NUL) safely drops tail.
  const truncRawWithNul = parseRawAndNumstat(
    [':100644 100644 a b M', 'ok.txt', ':100644 100644 a b R100', 'old.js', ''].join('\0'),
    { truncated: true }
  );
  assert.deepEqual(truncRawWithNul.entries, [{ letter: 'M', oldRel: null, rel: 'ok.txt' }]);
  assert.equal(truncRawWithNul.stats.size, 0);

  const truncRawNoNul = parseRawAndNumstat(
    [':100644 100644 a b M', 'ok.txt', ':100644 100644 a b R100', 'old.js'].join('\0'),
    { truncated: true }
  );
  assert.deepEqual(truncRawNoNul.entries, [{ letter: 'M', oldRel: null, rel: 'ok.txt' }]);

  // Truncated in --numstat right inside rename pair drops only the incomplete stat.
  const truncNumstatRename = parseRawAndNumstat(
    [
      ':100644 100644 a b M', 'ok.txt',
      ':100644 100644 c d R100', 'old.js', 'new.js',
      '4\t1\tok.txt',
      '1\t2\t', 'old.js', '',
    ].join('\0'),
    { truncated: true }
  );
  assert.equal(truncNumstatRename.entries.length, 2);
  assert.deepEqual(truncNumstatRename.stats.get('ok.txt'), { added: 4, deleted: 1, binary: false });
  assert.equal(truncNumstatRename.stats.has('new.js'), false);
});

test('listGitChanges range compare returns stats/rename/binary and concurrent annotateItemsWithGit + listGitChanges preserves branch', {
  skip: !hasGit && 'git not installed',
}, async (t) => {
  const dir = useTempDir(t, 'win-explorer-git-range-inflight-');
  const git = createTestRepo(dir);

  fs.writeFileSync(path.join(dir, 'edit.txt'), 'line1\nline2\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'old-name.txt'), 'rename body 1\nrename body 2\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'deleted.txt'), 'bye1\nbye2\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'img.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
  // Add 41 clean tracked files so annotateItemsWithGit(manyItems) exceeds PATHSPEC_MAX_COUNT (40) and uses pathspecs=null.
  for (let i = 0; i < 41; i += 1) {
    fs.writeFileSync(path.join(dir, `clean-${String(i).padStart(2, '0')}.txt`), `c-${i}\n`, 'utf8');
  }
  git('add', '.');
  git('commit', '-qm', 'base');

  fs.writeFileSync(path.join(dir, 'edit.txt'), 'line1\nline2-mod\nline3\n', 'utf8');
  git('mv', 'old-name.txt', 'new-name.txt');
  fs.rmSync(path.join(dir, 'deleted.txt'));
  fs.writeFileSync(path.join(dir, 'img.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02, 0x03]));
  fs.writeFileSync(path.join(dir, 'added.txt'), 'a1\na2\na3\n', 'utf8');
  git('add', '-A');
  git('commit', '-qm', 'range-changes');

  const [rangeA, rangeB] = await Promise.all([
    listGitChanges(dir, { base: 'HEAD~1' }),
    listGitChanges(dir, { base: 'HEAD~1' }),
  ]);
  for (const range of [rangeA, rangeB]) {
    const byRel = Object.fromEntries(range.items.map((it) => [it.git.rel, it]));
    assert.deepEqual(Object.keys(byRel).sort(), ['added.txt', 'deleted.txt', 'edit.txt', 'img.bin', 'new-name.txt']);
    assert.equal(byRel['edit.txt'].status.key, 'modified');
    assert.equal(byRel['edit.txt'].git.added, 2);
    assert.equal(byRel['edit.txt'].git.deleted, 1);
    assert.equal(byRel['edit.txt'].git.base, 'HEAD~1');

    assert.equal(byRel['new-name.txt'].status.key, 'renamed');
    assert.equal(byRel['new-name.txt'].git.oldRel, 'old-name.txt');
    assert.equal(byRel['new-name.txt'].git.added, 0);
    assert.equal(byRel['new-name.txt'].git.deleted, 0);
    assert.match(byRel['new-name.txt'].note, /old-name\.txt/);

    assert.equal(byRel['img.bin'].status.key, 'modified');
    assert.equal(byRel['img.bin'].git.binary, true);

    assert.equal(byRel['added.txt'].status.key, 'added');
    assert.equal(byRel['added.txt'].git.added, 3);
    assert.equal(byRel['added.txt'].git.deleted, 0);

    assert.equal(byRel['deleted.txt'].status.key, 'deleted');
    assert.equal(byRel['deleted.txt'].git.added, 0);
    assert.equal(byRel['deleted.txt'].git.deleted, 2);
  }

  // Concurrent annotateItemsWithGit (branch=false, pathspecs=null) + listGitChanges (branch=true, pathspecs=null)
  // must NOT share an in-flight key that drops branch.
  const expectedBranch = git('rev-parse', '--abbrev-ref', 'HEAD').toString('utf8').trim();
  fs.writeFileSync(path.join(dir, 'edit.txt'), 'line1\nline2-dirty\nline3\nline4\n', 'utf8');
  const buildManyItems = () => [
    { path: path.join(dir, 'edit.txt') },
    ...Array.from({ length: 41 }, (_, i) => ({ path: path.join(dir, `clean-${String(i).padStart(2, '0')}.txt`) })),
  ];

  const [annFirst, listSecond] = await Promise.all([
    annotateItemsWithGit(buildManyItems()),
    listGitChanges(dir),
  ]);
  assert.equal(listSecond.branch, expectedBranch);
  assert.equal(annFirst[0].git?.badge.key, 'modified');
  assert.equal(annFirst[0].git?.added, 2);
  assert.equal(annFirst[0].git?.deleted, 1);

  const [listFirst, annSecond] = await Promise.all([
    listGitChanges(dir),
    annotateItemsWithGit(buildManyItems()),
  ]);
  assert.equal(listFirst.branch, expectedBranch);
  assert.equal(annSecond[0].git?.badge.key, 'modified');
});

test('parsePorcelainV2 parses oid/ahead/behind and detached HEAD, and parseUnifiedDiff applies 2000-char line cap', () => {
  const withUpstream = parsePorcelainV2([
    '# branch.oid 0123456789abcdef0123456789abcdef01234567',
    '# branch.head 功能/中文分支',
    '# branch.upstream origin/功能/中文分支',
    '# branch.ab +4 -2',
    '',
  ].join('\0'));
  assert.equal(withUpstream.branch, '功能/中文分支');
  assert.equal(withUpstream.oid, '0123456');
  assert.equal(withUpstream.ahead, 4);
  assert.equal(withUpstream.behind, 2);

  const syncedZero = parsePorcelainV2([
    '# branch.oid abcdef1234567890abcdef1234567890abcdef12',
    '# branch.head main',
    '# branch.ab +0 -0',
    '',
  ].join('\0'));
  assert.equal(syncedZero.oid, 'abcdef1');
  assert.equal(syncedZero.ahead, 0);
  assert.equal(syncedZero.behind, 0);

  const detached = parsePorcelainV2([
    '# branch.oid fedcba9876543210fedcba9876543210fedcba98',
    '# branch.head (detached)',
    '',
  ].join('\0'));
  assert.equal(detached.branch, '(detached)');
  assert.equal(detached.oid, 'fedcba9');
  assert.equal(detached.ahead, null);
  assert.equal(detached.behind, null);

  const unborn = parsePorcelainV2([
    '# branch.oid (initial)',
    '# branch.head main',
    '',
  ].join('\0'));
  assert.equal(unborn.branch, 'main');
  assert.equal(unborn.oid, null);
  assert.equal(unborn.ahead, null);
  assert.equal(unborn.behind, null);

  const line1500 = 'a'.repeat(1500);
  const line2100 = 'b'.repeat(2100);
  const diff = parseUnifiedDiff([
    'diff --git a/long.txt b/long.txt',
    '--- a/long.txt',
    '+++ b/long.txt',
    '@@ -0,0 +1,2 @@',
    `+${line1500}`,
    `+${line2100}`,
    '',
  ].join('\n'));
  assert.equal(diff.hunks[0].lines[0].s, line1500);
  assert.equal(diff.hunks[0].lines[0].s.length, 1500);
  assert.equal(diff.hunks[0].lines[1].s, `${'b'.repeat(2000)}…`);
  assert.equal(diff.hunks[0].lines[1].s.length, 2001);
});

test('git supports Chinese branches, oid/ahead/behind propagation, 2000-char untracked lines, ETIMEDOUT fallback, and concurrent untracked shallow-copy isolation', {
  skip: !hasGit && 'git not installed',
}, async (t) => {
  const remoteDir = useTempDir(t, 'win-explorer-git-remote-');
  const dir = useTempDir(t, 'win-explorer-git-wp2a3-');
  execFileSync('git', ['init', '--bare', '-q'], { cwd: remoteDir, stdio: 'pipe', windowsHide: true });
  const git = createTestRepo(dir);

  fs.writeFileSync(path.join(dir, 'tracked.txt'), 'init\n', 'utf8');
  git('add', '.');
  git('commit', '-qm', 'init');
  git('checkout', '-qb', '功能/中文分支');
  git('remote', 'add', 'origin', remoteDir);
  git('push', '-qu', 'origin', '功能/中文分支');

  // 1 commit ahead of upstream.
  fs.writeFileSync(path.join(dir, 'tracked.txt'), 'ahead-1\n', 'utf8');
  git('commit', '-aqm', 'ahead commit');
  const shortOid = git('rev-parse', '--short=7', 'HEAD').toString('utf8').trim();

  // Working change + untracked file with 1500-char & 2100-char lines.
  fs.writeFileSync(path.join(dir, 'tracked.txt'), 'ahead-1\nworking-edit\n', 'utf8');
  const longUntracked = path.join(dir, 'long-lines.txt');
  fs.writeFileSync(longUntracked, `${'x'.repeat(1500)}\n${'y'.repeat(2100)}\nthird\n`, 'utf8');

  const listed = await listGitChanges(dir);
  assert.equal(listed.branch, '功能/中文分支');
  assert.equal(listed.oid, shortOid);
  assert.equal(listed.ahead, 1);
  assert.equal(listed.behind, 0);
  const trackedItem = listed.items.find((it) => it.git.rel === 'tracked.txt');
  assert.equal(trackedItem.git.oid, shortOid);
  assert.equal(trackedItem.git.ahead, 1);
  assert.equal(trackedItem.git.behind, 0);

  const inlineCard = await buildInlineItems({ git: dir });
  assert.equal(inlineCard.git.branch, '功能/中文分支');
  assert.equal(inlineCard.git.oid, shortOid);
  assert.equal(inlineCard.git.ahead, 1);
  assert.equal(inlineCard.git.behind, 0);

  // Chinese branch name works as gitBase too.
  const rangeSameBranch = await buildInlineItems({ git: dir, gitBase: '功能/中文分支' });
  assert.equal(rangeSameBranch.sourceMode, 'git');
  assert.equal(rangeSameBranch.git.base, '功能/中文分支');

  // Untracked diff respects 2000-char line cap (1500 intact, 2100 clipped to 2000 + '…').
  const untrackedDiff = await readGitDiff({ path: longUntracked });
  assert.equal(untrackedDiff.sections[0].hunks[0].lines[0].s, 'x'.repeat(1500));
  assert.equal(untrackedDiff.sections[0].hunks[0].lines[1].s, `${'y'.repeat(2000)}…`);

  // Concurrent working-tree queries with untracked files must return isolated shallow copies of change objects.
  const [resA, resB] = await Promise.all([
    collectWorkingChanges(dir, { countUntracked: true }).then((res) => {
      const target = res.changes.find((c) => c.rel === 'long-lines.txt');
      assert.ok(target);
      assert.equal(target.added, 3);
      target.added = 99999;
      target.note = 'mutated-by-first';
      target.rel = 'polluted.txt';
      return res;
    }),
    collectWorkingChanges(dir, { countUntracked: true }),
  ]);
  const bTarget = resB.changes.find((c) => c.rel === 'long-lines.txt');
  assert.ok(bTarget, 'second concurrent caller must not see mutated rel');
  assert.equal(bTarget.added, 3, 'second concurrent caller must not see mutated added count');
  assert.equal(bTarget.note, null, 'second concurrent caller must not see mutated note');
  assert.notStrictEqual(resA.changes[0], resB.changes[0]);

  // collectWorkingChanges degrades from --untracked-files=all to --untracked-files=normal on ETIMEDOUT.
  const realNormalStatus = git('status', '--porcelain=v2', '-z', '--untracked-files=normal', '--branch');
  const origSpawn = childProcess.spawn;
  const statusModes = [];
  const spawnMock = t.mock.method(childProcess, 'spawn', (cmd, args, opts) => {
    if (cmd === 'git' && Array.isArray(args)) {
      if (args.includes('status')) {
        const modeArg = args.find((a) => a.startsWith('--untracked-files='));
        if (modeArg) statusModes.push(modeArg);
        const fakeChild = new EventEmitter();
        fakeChild.stdout = new EventEmitter();
        fakeChild.stderr = new EventEmitter();
        if (modeArg === '--untracked-files=all') {
          fakeChild.kill = () => {
            queueMicrotask(() => fakeChild.emit('close', null));
          };
          return fakeChild;
        }
        if (modeArg === '--untracked-files=normal') {
          fakeChild.kill = () => {};
          queueMicrotask(() => {
            fakeChild.stdout.emit('data', realNormalStatus);
            fakeChild.emit('close', 0);
          });
          return fakeChild;
        }
      }
      if (args.includes('diff')) {
        const fakeDiff = new EventEmitter();
        fakeDiff.stdout = new EventEmitter();
        fakeDiff.stderr = new EventEmitter();
        fakeDiff.kill = () => {};
        queueMicrotask(() => fakeDiff.emit('close', 0));
        return fakeDiff;
      }
    }
    return origSpawn.call(childProcess, cmd, args, opts);
  });

  const degraded = await collectWorkingChanges(dir, { branch: true, timeoutMs: 40 });
  spawnMock.mock.restore();
  assert.deepEqual(statusModes, ['--untracked-files=all', '--untracked-files=normal']);
  assert.equal(degraded.branch, '功能/中文分支');
  assert.equal(degraded.oid, shortOid);
  assert.ok(degraded.changes.some((c) => c.rel === 'tracked.txt'));

  // Non-ETIMEDOUT failure on first status must rethrow directly without retrying --untracked-files=normal.
  const errorModes = [];
  const errSpawnMock = t.mock.method(childProcess, 'spawn', (cmd, args, opts) => {
    if (cmd === 'git' && Array.isArray(args)) {
      if (args.includes('status')) {
        const modeArg = args.find((a) => a.startsWith('--untracked-files='));
        if (modeArg) errorModes.push(modeArg);
        const fakeChild = new EventEmitter();
        fakeChild.stdout = new EventEmitter();
        fakeChild.stderr = new EventEmitter();
        fakeChild.kill = () => {};
        queueMicrotask(() => {
          fakeChild.stderr.emit('data', Buffer.from('fatal: not a git repository\n'));
          fakeChild.emit('close', 128);
        });
        return fakeChild;
      }
      if (args.includes('diff')) {
        const fakeDiff = new EventEmitter();
        fakeDiff.stdout = new EventEmitter();
        fakeDiff.stderr = new EventEmitter();
        fakeDiff.kill = () => {};
        queueMicrotask(() => fakeDiff.emit('close', 0));
        return fakeDiff;
      }
    }
    return origSpawn.call(childProcess, cmd, args, opts);
  });

  await assert.rejects(
    () => collectWorkingChanges(dir, { branch: true, timeoutMs: 200 }),
    (err) => err instanceof GitError && err.code === 'EGIT'
  );
  errSpawnMock.mock.restore();
  assert.deepEqual(errorModes, ['--untracked-files=all']);
});
