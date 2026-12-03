import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { TARGETS } from '../scripts/build-ui.mjs';
import { assertGitRef, parseNumstat, parsePorcelainV2, parseUnifiedDiff } from '../server/git.mjs';
import { buildInlineItems } from '../server/inline-card.mjs';
import { createToolHandler } from '../server/tools/index.mjs';
import { createPageSandbox } from './helpers/dom-sandbox.mjs';
import { emitToolResult, flush, reply } from './helpers/ui-host.mjs';
import { makeTempDir } from './helpers/fixtures.mjs';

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

  for (const ok of ['HEAD~3', 'main...HEAD', 'origin/main', 'v1.0^']) assertGitRef(ok);
  for (const bad of ['--output=x', 'a b', '-p']) assert.throws(() => assertGitRef(bad), /比较基准格式无效/);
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
