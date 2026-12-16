import test from 'node:test';
import assert from 'node:assert/strict';
import { answerInitialize, createPageSandbox, emitHostContext, emitToolResult, emitToolResultParams, flush, getTarget, reply } from './helpers/ui-inline-harness.mjs';

test('inline UX upgrades: collapsed Ctrl+F auto-expands, F5 refreshes, clear-check offers undo, git summary & diff retry/close render', async () => {
  const env = createPageSandbox(getTarget('inline'));
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const items = Array.from({ length: 10 }, (_, i) => ({
    name: `mod-${i}.js`,
    path: `D:\\repo\\mod-${i}.js`,
    exists: true,
    size: 120 + i,
    ext: '.js',
    status: { key: 'modified', label: '修改' },
    git: { added: 3, deleted: 1, binary: false },
  }));
  emitToolResult(env, {
    title: 'Git 改动',
    sourceMode: 'git',
    git: { root: 'D:\\repo', scope: 'D:\\repo' },
    maxVisible: 5,
    items,
  });

  // 1) Aggregate git diff stat renders in header (+30 −10).
  const gitStat = env.elements.get('git-summary-stat');
  assert.equal(gitStat.style.display, 'inline-flex');
  assert.match(gitStat.textContent, /\+30/);
  assert.match(gitStat.textContent, /−10/);

  // 2) Ctrl+F on collapsed card auto-expands and focuses filter input.
  assert.equal(env.elements.get('filter-bar').style.display, 'none');
  env.emitWindowEvent('keydown', { key: 'f', ctrlKey: true, target: env.elements.get('list') });
  assert.equal(env.elements.get('filter-bar').style.display, 'flex');
  assert.strictEqual(env.sandbox.document.activeElement, env.elements.get('filter-input'));

  // 3) Empty filter Escape returns focus to list; Ctrl+F & F5 inside filter input are intercepted cleanly.
  env.emitWindowEvent('keydown', { key: 'f', ctrlKey: true, target: env.elements.get('filter-input') });
  assert.strictEqual(env.sandbox.document.activeElement, env.elements.get('filter-input'));
  env.emitWindowEvent('keydown', { key: 'Escape', target: env.elements.get('filter-input') });
  assert.strictEqual(env.sandbox.document.activeElement, env.elements.get('list'));
  env.emitWindowEvent('keydown', { key: 'F5', target: env.elements.get('list') });
  const refreshReq = env.posted.filter((m) => m.params?.name === 'refresh_inline_files').at(-1);
  assert.ok(refreshReq, 'F5 must trigger refresh_inline_files');
  reply(env, refreshReq.id, { structuredContent: { mode: 'git', items } });
  await flush();

  // 4) Clear checked selection offers Undo in status bar and restores selection.
  const firstChk = env.elements.get('list').querySelector('.row-check');
  firstChk.checked = true;
  firstChk.dispatch('change');
  env.elements.get('btn-clear-check').click();
  assert.equal(env.elements.get('list').querySelector('.row-check').checked, false);
  const undoBtn = env.elements.get('status-bar').querySelector('.status-bar-action');
  assert.ok(undoBtn && undoBtn.textContent === '撤销');
  undoBtn.click();
  assert.equal(env.elements.get('list').querySelector('.row-check').checked, true);

  // 5) Diff panel error offers Retry, and loaded diff panel offers header Collapse button.
  env.elements.get('list').querySelector('.mini-btn.diff').click();
  const diffReq1 = env.posted.filter((m) => m.params?.name === 'get_git_diff').at(-1);
  reply(env, diffReq1.id, { isError: true, content: [{ type: 'text', text: 'git 忙' }] });
  await flush();
  const diffRetryBtn = env.elements.get('list').querySelector('.diff-panel .diff-note.is-error button');
  assert.ok(diffRetryBtn && diffRetryBtn.textContent === '重试');
  diffRetryBtn.click();
  const diffReq2 = env.posted.filter((m) => m.params?.name === 'get_git_diff').at(-1);
  assert.notEqual(diffReq2.id, diffReq1.id);
  reply(env, diffReq2.id, {
    structuredContent: {
      sections: [{ label: '未暂存', added: 1, deleted: 0, binary: false, hunks: [{ header: '@@ -1 +1 @@', lines: [{ t: '+', o: null, n: 1, s: 'ok' }] }] }],
    },
  });
  await flush();
  const closeDiffBtn = env.elements.get('list').querySelector('.diff-panel .diff-close-btn');
  assert.ok(closeDiffBtn && closeDiffBtn.textContent === '收起');
  closeDiffBtn.click();
  assert.equal(env.elements.get('list').querySelector('.diff-panel'), null);
});

test('inline git diff defaults to auto-wrap with persistent manual toggle, W shortcut, binary suppression, and Escape collapse', async () => {
  const env = createPageSandbox(getTarget('inline'));
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const items = [
    {
      name: 'long.js',
      path: 'D:\\repo\\long.js',
      exists: true,
      size: 200,
      ext: '.js',
      status: { key: 'modified', label: '修改' },
      git: { added: 1, deleted: 0, binary: false },
    },
    {
      name: 'logo.png',
      path: 'D:\\repo\\logo.png',
      exists: true,
      size: 400,
      ext: '.png',
      status: { key: 'added', label: '新增' },
      git: { added: 0, deleted: 0, binary: true },
    },
  ];
  emitToolResult(env, {
    title: 'Git 换行测试',
    sourceMode: 'git',
    git: { root: 'D:\\repo', scope: 'D:\\repo' },
    maxVisible: 5,
    items,
  });

  // 1) Text diff defaults to wrapped (is-wrap + aria-pressed="true") and wraps lines in .diff-content.
  const listEl = env.elements.get('list');
  const rows = listEl.querySelectorAll('.row');
  rows[0].querySelector('.mini-btn.diff').click();
  const req1 = env.posted.filter((m) => m.params?.name === 'get_git_diff').at(-1);
  reply(env, req1.id, {
    structuredContent: {
      sections: [{
        label: '未暂存',
        added: 1,
        deleted: 0,
        binary: false,
        hunks: [{ header: '@@ -1 +1 @@', lines: [{ t: '+', o: null, n: 1, s: 'const longLine = "abc";' }] }],
      }],
    },
  });
  await flush();

  const panel = listEl.querySelector('.diff-panel');
  const wrapBtn = panel.querySelector('.diff-wrap-btn');
  assert.ok(panel.classList.contains('is-wrap'), 'diff panel must default to auto-wrap');
  assert.ok(panel.querySelector('.diff-content'), 'diff lines must be wrapped inside .diff-content');
  assert.ok(wrapBtn && wrapBtn.getAttribute('aria-pressed') === 'true');

  // 2) Clicking manual toggle switches in-place without rebuilding panel, and persists via update_browser_prefs.
  wrapBtn.click();
  assert.equal(panel.classList.contains('is-wrap'), false);
  assert.equal(wrapBtn.getAttribute('aria-pressed'), 'false');
  assert.strictEqual(listEl.querySelector('.diff-panel'), panel, 'toggling wrap must update panel in place');
  const prefReq = env.posted.filter((m) => m.params?.name === 'update_browser_prefs').at(-1);
  assert.ok(prefReq);
  assert.equal(prefReq.params.arguments.diffWrap, false);

  // 3) Pressing W toggles wrap back ON.
  env.emitWindowEvent('keydown', { key: 'w', target: listEl, preventDefault() {} });
  assert.equal(panel.classList.contains('is-wrap'), true);
  assert.equal(wrapBtn.getAttribute('aria-pressed'), 'true');

  // 4) Binary diff hides redundant wrap toggle button.
  listEl.querySelectorAll('.row')[1].querySelector('.mini-btn.diff').click();
  const req2 = env.posted.filter((m) => m.params?.name === 'get_git_diff').at(-1);
  reply(env, req2.id, {
    structuredContent: {
      sections: [{ label: '未暂存', added: 0, deleted: 0, binary: true, hunks: [] }],
    },
  });
  await flush();
  const panels = listEl.querySelectorAll('.diff-panel');
  assert.equal(panels.length, 2);
  assert.equal(panels[1].querySelector('.diff-wrap-btn'), null, 'binary diff must not show useless wrap toggle');

  // 5) Escape progressively collapses open diff panels when nothing is checked.
  env.emitWindowEvent('keydown', { key: 'Escape', target: listEl, preventDefault() {} });
  assert.equal(listEl.querySelectorAll('.diff-panel').length, 1);

  // 6) Server payload diffWrap: false starts unwrapped.
  emitToolResult(env, {
    title: '初始不换行',
    sourceMode: 'git',
    diffWrap: false,
    git: { root: 'D:\\repo', scope: 'D:\\repo' },
    maxVisible: 5,
    items: [items[0]],
  });
  listEl.querySelector('.mini-btn.diff').click();
  const req3 = env.posted.filter((m) => m.params?.name === 'get_git_diff').at(-1);
  reply(env, req3.id, {
    structuredContent: {
      sections: [{
        label: '未暂存',
        added: 1,
        deleted: 0,
        binary: false,
        hunks: [{ header: '@@ -1 +1 @@', lines: [{ t: '+', o: null, n: 1, s: 'hello' }] }],
      }],
    },
  });
  await flush();
  const unwrappedPanel = listEl.querySelector('.diff-panel');
  assert.equal(unwrappedPanel.classList.contains('is-wrap'), false);
  assert.equal(unwrappedPanel.querySelector('.diff-wrap-btn')?.getAttribute('aria-pressed'), 'false');
});

test('inline diff collapse and list collapse never FLIP #collapse-bar outside the card viewport', async () => {
  const env = createPageSandbox(getTarget('inline'));
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const items = Array.from({ length: 8 }, (_, i) => ({
    name: `f-${i}.js`,
    path: `D:\\repo\\f-${i}.js`,
    exists: true,
    size: 100 + i,
    ext: '.js',
    status: { key: 'modified', label: '修改' },
    git: { added: 2, deleted: 1, binary: false },
  }));
  emitToolResult(env, {
    title: 'Collapse FLIP 边界测试',
    sourceMode: 'git',
    git: { root: 'D:\\repo', scope: 'D:\\repo' },
    maxVisible: 5,
    items,
  });

  const flippedNodes = [];
  const origPlayFlip = env.sandbox.window.WinExplorerMotion.playFlip;
  env.sandbox.window.WinExplorerMotion.playFlip = (prevRects, elements, opts) => {
    const targets = elements ? Array.from(elements) : Array.from(prevRects.keys());
    flippedNodes.push(...targets);
    return origPlayFlip(prevRects, elements, opts);
  };

  const listEl = env.elements.get('list');
  const collapseBar = env.elements.get('collapse-bar');

  // Open then close diff on first row.
  listEl.querySelector('.mini-btn.diff').click();
  const req = env.posted.filter((m) => m.params?.name === 'get_git_diff').at(-1);
  reply(env, req.id, {
    structuredContent: {
      sections: [{
        label: '未暂存',
        added: 2,
        deleted: 1,
        binary: false,
        hunks: [{ header: '@@ -1 +1 @@', lines: [{ t: '+', o: null, n: 1, s: 'ok' }] }],
      }],
    },
  });
  await flush();
  listEl.querySelector('.diff-close-btn').click();

  // Expand then collapse list.
  collapseBar.click();
  collapseBar.click();

  assert.equal(flippedNodes.includes(collapseBar), false, '#collapse-bar must never be passed to playFlip');
});

test('inline card does not let hidden open diffs swallow Escape or trigger redundant get_git_diff on refresh', async () => {
  const env = createPageSandbox(getTarget('inline'));
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const items = [
    {
      name: 'alpha.js',
      path: 'D:\\repo\\alpha.js',
      exists: true,
      size: 100,
      ext: '.js',
      status: { key: 'modified', label: '修改' },
      git: { added: 2, deleted: 0, binary: false },
    },
    {
      name: 'beta.js',
      path: 'D:\\repo\\beta.js',
      exists: true,
      size: 120,
      ext: '.js',
      status: { key: 'modified', label: '修改' },
      git: { added: 1, deleted: 1, binary: false },
    },
  ];
  emitToolResult(env, {
    title: '隐藏 Diff 回归',
    sourceMode: 'git',
    git: { root: 'D:\\repo', scope: 'D:\\repo' },
    maxVisible: 10,
    items,
  });

  const el = (id) => env.elements.get(id);
  const sampleDiff = {
    structuredContent: {
      sections: [{
        label: '未暂存',
        added: 1,
        deleted: 0,
        binary: false,
        hunks: [{ header: '@@ -1 +1 @@', lines: [{ t: '+', o: null, n: 1, s: 'ok' }] }],
      }],
    },
  };

  // Open diff on alpha.js, then filter to "beta" so alpha.js and its diff are hidden.
  el('list').querySelectorAll('.row')[0].querySelector('.mini-btn.diff').click();
  const reqAlpha = env.posted.filter((m) => m.params?.name === 'get_git_diff').at(-1);
  reply(env, reqAlpha.id, sampleDiff);
  await flush();
  assert.equal(el('list').querySelectorAll('.diff-panel').length, 1);

  env.emitWindowEvent('keydown', { key: 'f', ctrlKey: true, target: el('list') });
  el('filter-input').value = 'beta';
  el('filter-input').dispatch('input');
  assert.equal(el('list').querySelectorAll('.row').length, 1);
  assert.equal(el('list').querySelector('.diff-panel'), null);

  // (a) Pressing Escape on list must clear active filter instead of silently swallowing the key to close hidden diff.
  env.emitWindowEvent('keydown', { key: 'Escape', target: el('list'), preventDefault() {} });
  assert.equal(el('filter-input').value, '');
  assert.equal(el('list').querySelectorAll('.row').length, 2);
  assert.equal(el('list').querySelectorAll('.diff-panel').length, 1, 'hidden diff must still be open after Escape cleared filter');

  // (b) Re-filter to "beta" (hiding alpha.js's open diff) and also open beta.js's visible diff;
  // refreshing must reload ONLY visible beta.js and must NOT request get_git_diff for hidden alpha.js.
  el('filter-input').value = 'beta';
  el('filter-input').dispatch('input');
  el('list').querySelector('.row .mini-btn.diff').click();
  const reqBeta = env.posted.filter((m) => m.params?.name === 'get_git_diff').at(-1);
  assert.equal(reqBeta.params.arguments.path, 'D:\\repo\\beta.js');
  reply(env, reqBeta.id, sampleDiff);
  await flush();

  const diffCountBeforeRefresh = env.posted.filter((m) => m.params?.name === 'get_git_diff').length;
  el('btn-refresh').click();
  const refreshReq = env.posted.filter((m) => m.params?.name === 'refresh_inline_files').at(-1);
  reply(env, refreshReq.id, { structuredContent: { mode: 'git', items } });
  await flush();

  const diffReqsAfterRefresh = env.posted
    .filter((m) => m.params?.name === 'get_git_diff')
    .slice(diffCountBeforeRefresh);
  assert.deepEqual(
    diffReqsAfterRefresh.map((m) => m.params.arguments.path),
    ['D:\\repo\\beta.js'],
    'refresh must reload only visible open diffs and skip hidden filtered-out diffs'
  );

  // (c) Once the filter is cleared and alpha.js becomes visible again, its stale diff must auto-reload
  // and render fresh post-refresh hunks rather than stale pre-refresh content.
  const diffCountBeforeReveal = env.posted.filter((m) => m.params?.name === 'get_git_diff').length;
  el('filter-input').value = '';
  el('filter-input').dispatch('input');
  const diffReqsOnReveal = env.posted
    .filter((m) => m.params?.name === 'get_git_diff')
    .slice(diffCountBeforeReveal);
  assert.deepEqual(
    diffReqsOnReveal.map((m) => m.params.arguments.path),
    ['D:\\repo\\alpha.js'],
    'revealing a previously hidden diff after refresh must automatically fetch fresh diff'
  );
  reply(env, diffReqsOnReveal[0].id, {
    structuredContent: {
      sections: [{
        label: '未暂存',
        added: 1,
        deleted: 0,
        binary: false,
        hunks: [{ header: '@@ -1 +1 @@', lines: [{ t: '+', o: null, n: 1, s: 'fresh-after-refresh' }] }],
      }],
    },
  });
  await flush();
  const alphaPanel = Array.from(el('list').querySelectorAll('.diff-panel')).find(
    (p) => p.dataset?.diffFor === 'd:\\repo\\alpha.js'
  );
  assert.ok(alphaPanel);
  assert.match(alphaPanel.textContent, /fresh-after-refresh/);
});

test('inline card reloads stale diff on status-filter reveal, cancels pre-refresh in-flight hidden diff, and keeps list gitBase across clean refreshes', async () => {
  // 1) Hidden diff under status filter: pre-refresh in-flight diff must be ignored, and switching back to All reloads fresh diff.
  const env = createPageSandbox(getTarget('inline'));
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const items = [
    {
      name: 'new-file.js',
      path: 'D:\\repo\\new-file.js',
      exists: true,
      size: 100,
      ext: '.js',
      status: { key: 'added', label: '新增' },
      git: { added: 5, deleted: 0, binary: false },
    },
    {
      name: 'f3.js',
      path: 'D:\\repo\\f3.js',
      exists: true,
      size: 100,
      ext: '.js',
      status: { key: 'modified', label: '修改' },
      git: { added: 1, deleted: 0, binary: false },
    },
  ];
  emitToolResult(env, {
    title: '状态筛选隐藏 Diff 回归',
    sourceMode: 'git',
    git: { root: 'D:\\repo', scope: 'D:\\repo' },
    maxVisible: 5,
    items,
  });

  const el = (id) => env.elements.get(id);
  // Open diff on f3.js (leave its request in-flight), switch status filter to '新增' so f3.js is hidden, then refresh.
  el('list').querySelectorAll('.row')[1].querySelector('.mini-btn.diff').click();
  const staleInFlightReq = env.posted.filter((m) => m.params?.name === 'get_git_diff').at(-1);
  assert.equal(staleInFlightReq.params.arguments.path, 'D:\\repo\\f3.js');

  const addedChip = Array.from(el('status-filters').querySelectorAll('.filter-chip')).find((b) => b.textContent.includes('新增'));
  assert.ok(addedChip);
  addedChip.click();
  assert.equal(el('list').querySelectorAll('.row').length, 1);

  el('btn-refresh').click();
  const refreshReq = env.posted.filter((m) => m.params?.name === 'refresh_inline_files').at(-1);
  reply(env, refreshReq.id, { structuredContent: { mode: 'git', items } });
  await flush();

  // Late pre-refresh reply arrives while f3.js is still hidden -> must be ignored due to bumped token.
  reply(env, staleInFlightReq.id, {
    structuredContent: {
      sections: [{
        label: '未暂存',
        added: 1,
        deleted: 0,
        binary: false,
        hunks: [{ header: '@@ -1 +1 @@', lines: [{ t: '+', o: null, n: 1, s: 'stale-old-reply' }] }],
      }],
    },
  });
  await flush();

  const countBeforeReveal = env.posted.filter((m) => m.params?.name === 'get_git_diff').length;
  const allChip = Array.from(el('status-filters').querySelectorAll('.filter-chip')).find((b) => b.textContent.includes('全部'));
  assert.ok(allChip);
  allChip.click();
  const reloadReqs = env.posted.filter((m) => m.params?.name === 'get_git_diff').slice(countBeforeReveal);
  assert.deepEqual(reloadReqs.map((m) => m.params.arguments.path), ['D:\\repo\\f3.js']);
  reply(env, reloadReqs[0].id, {
    structuredContent: {
      sections: [{
        label: '未暂存',
        added: 1,
        deleted: 0,
        binary: false,
        hunks: [{ header: '@@ -1 +1 @@', lines: [{ t: '+', o: null, n: 1, s: 'fresh-after-reveal' }] }],
      }],
    },
  });
  await flush();
  const f3Panel = Array.from(el('list').querySelectorAll('.diff-panel')).find(
    (p) => p.dataset?.diffFor === 'd:\\repo\\f3.js'
  );
  assert.ok(f3Panel);
  assert.match(f3Panel.textContent, /fresh-after-reveal/);
  assert.equal(f3Panel.textContent.includes('stale-old-reply'), false);

  // 2) list mode with gitBase retains gitBase even when items initially have no git diff and across clean -> dirty refreshes.
  const listEnv = createPageSandbox(getTarget('inline'));
  answerInitialize(listEnv, { updateModelContext: {} });
  await flush();
  emitToolResult(listEnv, {
    title: '清单 gitBase 保持',
    sourceMode: 'list',
    gitBase: 'HEAD~3',
    items: [{ name: 'clean.js', path: 'D:\\repo\\clean.js', exists: true, size: 50, ext: '.js' }],
  });

  listEnv.elements.get('btn-refresh').click();
  const listRef1 = listEnv.posted.filter((m) => m.params?.name === 'refresh_inline_files').at(-1);
  assert.equal(listRef1.params.arguments.gitBase, 'HEAD~3');
  reply(listEnv, listRef1.id, {
    structuredContent: {
      items: [{
        name: 'clean.js',
        path: 'D:\\repo\\clean.js',
        exists: true,
        size: 60,
        ext: '.js',
        git: { added: 2, deleted: 0, binary: false, base: 'HEAD~3', badge: { key: 'modified', label: '修改' } },
      }],
    },
  });
  await flush();

  // Refresh back to clean (git: null), then refresh again -> gitBase must STILL be HEAD~3.
  listEnv.elements.get('btn-refresh').click();
  const listRef2 = listEnv.posted.filter((m) => m.params?.name === 'refresh_inline_files').at(-1);
  assert.equal(listRef2.params.arguments.gitBase, 'HEAD~3');
  reply(listEnv, listRef2.id, {
    structuredContent: {
      items: [{ name: 'clean.js', path: 'D:\\repo\\clean.js', exists: true, size: 50, ext: '.js', git: null }],
    },
  });
  await flush();

  listEnv.elements.get('btn-refresh').click();
  const listRef3 = listEnv.posted.filter((m) => m.params?.name === 'refresh_inline_files').at(-1);
  assert.equal(listRef3.params.arguments.gitBase, 'HEAD~3');
});

test('inline UX upgrades: clickable diffstat, Shift+Click range check, collapse/Ctrl+A undo, conflict summary, wrap toast, and error retry', async () => {
  const env = createPageSandbox(getTarget('inline'));
  answerInitialize(env, { updateModelContext: {}, openFile: {} });
  await flush();

  const el = (id) => env.elements.get(id);
  // 1) Tool error includes inline Retry button that re-calls show_files_inline.
  emitToolResultParams(env, { isError: true, content: [{ type: 'text', text: '读取失败' }] });
  const retryBtn = el('list').querySelector('.empty .empty-actions button');
  assert.equal(retryBtn?.textContent, '重试');
  retryBtn.click();
  const retryReq = env.posted.filter((m) => m.params?.name === 'show_files_inline').at(-1);
  assert.ok(retryReq);

  // 2) Collapsed git list with hidden conflicts surfaces conflict count & accurate item unit; clicking diffstat toggles git diff.
  const items = Array.from({ length: 7 }, (_, i) => ({
    name: i === 6 ? 'conflict.js' : `f${i}.js`,
    path: `D:\\repo\\${i === 6 ? 'conflict.js' : `f${i}.js`}`,
    exists: true,
    isDirectory: i === 5,
    size: i === 5 ? 0 : 120,
    ext: i === 5 ? '' : '.js',
    status: i === 6
      ? { key: 'conflict', label: '冲突' }
      : i === 5
        ? null
        : { key: 'modified', label: '修改' },
    git: i === 5
      ? null
      : {
          added: 4,
          deleted: 1,
          binary: false,
          badge: i === 6 ? { key: 'conflict', label: '冲突' } : { key: 'modified', label: '修改' },
        },
  }));
  emitToolResult(env, {
    title: 'Git 体验回归',
    sourceMode: 'git',
    sourceDir: 'D:\\repo',
    maxVisible: 3,
    items,
  });

  assert.match(el('collapse-bar').textContent, /展开其余 4 项（含 1 处冲突）/);
  assert.equal(el('collapse-bar').textContent.includes('共 7 项'), false, 'collapse bar must omit redundant total count');

  // Click .diffstat directly on row 0 -> fetches get_git_diff without hovering for the trailing diff button.
  const diffstatBtn = el('list').querySelector('.row .diffstat');
  assert.equal(diffstatBtn?.tagName, 'BUTTON');
  diffstatBtn.click();
  const diffReq = env.posted.filter((m) => m.params?.name === 'get_git_diff').at(-1);
  assert.equal(diffReq?.params?.arguments?.path, 'D:\\repo\\f0.js');
  reply(env, diffReq.id, {
    structuredContent: {
      sections: [{
        label: '未暂存',
        added: 4,
        deleted: 1,
        binary: false,
        hunks: [{ header: '@@ -1 +1 @@', lines: [{ t: '+', o: null, n: 1, s: 'hello' }] }],
      }],
    },
  });
  await flush();
  assert.ok(el('list').querySelector('.diff-panel'));

  // Keyboard W toggles wrap and announces visible status toast.
  env.emitWindowEvent('keydown', { key: 'w', target: el('list'), preventDefault() {} });
  assert.match(el('status-bar').textContent, /横向滚动|自动换行/);

  // 3) Expand, Shift+Click range check rows 0..4, then collapse -> offers Undo restoring expansion & checked items.
  el('collapse-bar').click();
  const expandedRows = el('list').querySelectorAll('.row');
  expandedRows[0].querySelector('.row-check').dispatch('change');
  expandedRows[4].dispatch('click', { shiftKey: true, preventDefault() {} });
  assert.equal(el('count-pill').textContent, '已选 5 / 7');

  el('collapse-bar').click();
  assert.equal(el('count-pill').textContent, '已选 3 / 7');
  const collapseUndo = el('status-bar').querySelector('.status-bar-action');
  assert.equal(collapseUndo?.textContent, '撤销');
  collapseUndo.click();
  assert.equal(el('list').querySelectorAll('.row').length, 7);
  assert.equal(el('count-pill').textContent, '已选 5 / 7');

  // 4) Ctrl+A select all -> second Ctrl+A clears with Undo toast.
  env.emitWindowEvent('keydown', { key: 'a', ctrlKey: true, target: el('list'), preventDefault() {} });
  assert.equal(el('count-pill').textContent, '已选 7 / 7');
  env.emitWindowEvent('keydown', { key: 'a', ctrlKey: true, target: el('list'), preventDefault() {} });
  assert.equal(el('count-pill').textContent, '共 7 个');
  const ctrlAUndo = el('status-bar').querySelector('.status-bar-action');
  assert.equal(ctrlAUndo?.textContent, '撤销');
  ctrlAUndo.click();
  assert.equal(el('count-pill').textContent, '已选 7 / 7');
});

test('inline card preserves .diff-body scroll positions and diff panel button focus across rerenders', async () => {
  const env = createPageSandbox(getTarget('inline'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const items = [
    {
      name: 'a.js',
      path: 'D:\\repo\\a.js',
      exists: true,
      isDirectory: false,
      size: 120,
      ext: '.js',
      status: { key: 'modified', label: '修改' },
      git: { added: 3, deleted: 1, binary: false },
    },
    {
      name: 'b.js',
      path: 'D:\\repo\\b.js',
      exists: true,
      isDirectory: false,
      size: 140,
      ext: '.js',
      status: { key: 'modified', label: '修改' },
      git: { added: 2, deleted: 0, binary: false },
    },
  ];
  emitToolResult(env, {
    title: 'Diff 滚动与焦点回归',
    sourceMode: 'git',
    git: { root: 'D:\\repo', scope: 'D:\\repo', branch: 'main' },
    maxVisible: 5,
    items,
  });

  const listEl = el('list');
  listEl.querySelectorAll('.row')[0].querySelector('.mini-btn.diff').click();
  const reqA = env.posted.filter((m) => m.params?.name === 'get_git_diff').at(-1);
  reply(env, reqA.id, {
    structuredContent: {
      sections: [
        {
          label: '已暂存',
          added: 2,
          deleted: 0,
          binary: false,
          hunks: [{ header: '@@ -1 +1,2 @@', lines: [{ t: '+', o: null, n: 1, s: 'stagedLine()' }] }],
        },
        {
          label: '未暂存',
          added: 1,
          deleted: 1,
          binary: false,
          hunks: [{ header: '@@ -5 +5 @@', lines: [{ t: '+', o: null, n: 5, s: 'unstagedLine()' }] }],
        },
      ],
    },
  });
  await flush();

  const findPanel = (targetPath) =>
    Array.from(listEl.querySelectorAll('.diff-panel')).find((p) => p.dataset?.diffFor === targetPath.toLowerCase());

  const panelA = findPanel('D:\\repo\\a.js');
  assert.ok(panelA);
  const bodiesBefore = panelA.querySelectorAll('.diff-body');
  assert.equal(bodiesBefore.length, 2);
  bodiesBefore[0].scrollTop = 120;
  bodiesBefore[0].scrollLeft = 24;
  bodiesBefore[1].scrollTop = 64;
  bodiesBefore[1].scrollLeft = 10;

  // Focus .diff-wrap-btn, trigger rerender by opening b.js diff -> scroll positions and wrap button focus survive.
  const wrapBtnBefore = panelA.querySelector('.diff-wrap-btn');
  assert.ok(wrapBtnBefore);
  wrapBtnBefore.focus();
  assert.strictEqual(env.sandbox.document.activeElement, wrapBtnBefore);

  listEl.querySelectorAll('.row')[1].querySelector('.mini-btn.diff').click();
  const panelAAfterOpenB = findPanel('D:\\repo\\a.js');
  const bodiesAfterOpenB = panelAAfterOpenB.querySelectorAll('.diff-body');
  assert.equal(bodiesAfterOpenB[0].scrollTop, 120);
  assert.equal(bodiesAfterOpenB[0].scrollLeft, 24);
  assert.equal(bodiesAfterOpenB[1].scrollTop, 64);
  assert.equal(bodiesAfterOpenB[1].scrollLeft, 10);
  assert.strictEqual(env.sandbox.document.activeElement, panelAAfterOpenB.querySelector('.diff-wrap-btn'));

  // Focus .diff-close-btn, let b.js diff fail (rerender) -> close button focus and a.js scroll positions survive.
  const closeBtnA = panelAAfterOpenB.querySelector('.diff-close-btn');
  closeBtnA.focus();
  const reqB = env.posted.filter((m) => m.params?.name === 'get_git_diff').at(-1);
  reply(env, reqB.id, { isError: true, content: [{ type: 'text', text: 'git 忙' }] });
  await flush();

  const panelAAfterErr = findPanel('D:\\repo\\a.js');
  assert.strictEqual(env.sandbox.document.activeElement, panelAAfterErr.querySelector('.diff-close-btn'));
  assert.equal(panelAAfterErr.querySelectorAll('.diff-body')[0].scrollTop, 120);
  assert.equal(panelAAfterErr.querySelectorAll('.diff-body')[1].scrollTop, 64);

  // Focus .diff-retry-btn on b.js error panel, close a.js diff (rerender) -> retry button keeps focus instead of dropping to #list.
  const panelB = findPanel('D:\\repo\\b.js');
  const retryBtnB = panelB?.querySelector('.diff-retry-btn');
  assert.ok(retryBtnB, 'error diff panel retry button must carry .diff-retry-btn');
  retryBtnB.focus();
  assert.strictEqual(env.sandbox.document.activeElement, retryBtnB);

  panelAAfterErr.querySelector('.diff-close-btn').click();
  const freshRetryBtnB = findPanel('D:\\repo\\b.js')?.querySelector('.diff-retry-btn');
  assert.ok(freshRetryBtnB);
  assert.strictEqual(
    env.sandbox.document.activeElement,
    freshRetryBtnB,
    'focus on .diff-retry-btn must be restored across rerenders rather than falling back to #list'
  );
});

test('inline card refresh reloads open diffs in one render without collapsing height and syncs default git branch title', async () => {
  const env = createPageSandbox(getTarget('inline'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const items = [
    {
      name: 'a.js',
      path: 'D:\\work\\my-repo\\a.js',
      exists: true,
      isDirectory: false,
      size: 100,
      ext: '.js',
      status: { key: 'modified', label: '修改' },
      git: { added: 2, deleted: 1, binary: false, base: 'HEAD~2' },
    },
    {
      name: 'b.js',
      path: 'D:\\work\\my-repo\\b.js',
      exists: true,
      isDirectory: false,
      size: 150,
      ext: '.js',
      status: { key: 'modified', label: '修改' },
      git: { added: 4, deleted: 2, binary: false, base: 'HEAD~2' },
    },
  ];
  emitToolResult(env, {
    title: 'Git 改动：my-repo@main（对比 HEAD~2）',
    sourceMode: 'git',
    git: { root: 'D:\\work\\my-repo', scope: 'D:\\work\\my-repo', base: 'HEAD~2', branch: 'main' },
    maxVisible: 5,
    items,
  });

  const listEl = el('list');
  const findPanel = (targetPath) =>
    Array.from(listEl.querySelectorAll('.diff-panel')).find((p) => p.dataset?.diffFor === targetPath.toLowerCase());

  // Open both diffs and populate ready content.
  listEl.querySelectorAll('.row')[0].querySelector('.mini-btn.diff').click();
  const reqA1 = env.posted.filter((m) => m.params?.name === 'get_git_diff').at(-1);
  reply(env, reqA1.id, {
    structuredContent: {
      sections: [{ label: '未暂存', added: 2, deleted: 1, binary: false, hunks: [{ header: '@@ -1 +1 @@', lines: [{ t: '+', o: null, n: 1, s: 'old-a' }] }] }],
    },
  });
  await flush();

  listEl.querySelectorAll('.row')[1].querySelector('.mini-btn.diff').click();
  const reqB1 = env.posted.filter((m) => m.params?.name === 'get_git_diff').at(-1);
  reply(env, reqB1.id, {
    structuredContent: {
      sections: [{ label: '未暂存', added: 4, deleted: 2, binary: false, hunks: [{ header: '@@ -1 +1 @@', lines: [{ t: '+', o: null, n: 1, s: 'old-b' }] }] }],
    },
  });
  await flush();

  findPanel('D:\\work\\my-repo\\a.js').querySelector('.diff-body').scrollTop = 44;
  const bodyB = findPanel('D:\\work\\my-repo\\b.js').querySelector('.diff-body');
  bodyB.scrollTop = 88;
  bodyB.scrollLeft = 12;

  // Instrument replaceChildren to ensure refresh + reloadOpenDiffs merges into 1 render (not N+1).
  let replaceCount = 0;
  const origReplace = listEl.replaceChildren.bind(listEl);
  listEl.replaceChildren = (...nodes) => {
    replaceCount += 1;
    return origReplace(...nodes);
  };

  const diffCountBefore = env.posted.filter((m) => m.params?.name === 'get_git_diff').length;
  el('btn-refresh').click();
  const refreshReq1 = env.posted.filter((m) => m.params?.name === 'refresh_inline_files').at(-1);
  reply(env, refreshReq1.id, {
    structuredContent: {
      mode: 'git',
      git: { root: 'D:\\work\\my-repo', scope: 'D:\\work\\my-repo', base: 'HEAD~2', branch: 'feat/p0-fix' },
      items,
    },
  });
  await flush();

  assert.equal(replaceCount, 1, 'refreshFiles + reloadOpenDiffs must merge into a single render without N+1 storm');
  assert.equal(el('title').textContent, 'Git 改动：my-repo@feat/p0-fix（对比 HEAD~2）');

  // While get_git_diff is in flight, both panels retain previous diff content and mark .is-refreshing instead of collapsing to loading note.
  const panelARefreshing = findPanel('D:\\work\\my-repo\\a.js');
  const panelBRefreshing = findPanel('D:\\work\\my-repo\\b.js');
  assert.ok(panelARefreshing && panelBRefreshing);
  assert.equal(panelARefreshing.classList.contains('is-refreshing'), true);
  assert.equal(panelBRefreshing.classList.contains('is-refreshing'), true);
  assert.match(panelARefreshing.textContent, /old-a/);
  assert.match(panelBRefreshing.textContent, /old-b/);
  assert.equal(panelARefreshing.textContent.includes('正在读取差异'), false);
  assert.equal(panelBRefreshing.textContent.includes('正在读取差异'), false);
  assert.equal(panelARefreshing.querySelector('.diff-body').scrollTop, 44);
  assert.equal(panelBRefreshing.querySelector('.diff-body').scrollTop, 88);
  assert.equal(panelBRefreshing.querySelector('.diff-body').scrollLeft, 12);

  const parallelDiffReqs = env.posted.filter((m) => m.params?.name === 'get_git_diff').slice(diffCountBefore);
  assert.equal(parallelDiffReqs.length, 2, 'all visible open diffs must issue get_git_diff in parallel');

  // Resolve only a.js -> a.js updates and keeps scrollTop, while b.js stays refreshing with its scroll preserved.
  const reqA2 = parallelDiffReqs.find((m) => m.params.arguments.path === 'D:\\work\\my-repo\\a.js');
  const reqB2 = parallelDiffReqs.find((m) => m.params.arguments.path === 'D:\\work\\my-repo\\b.js');
  reply(env, reqA2.id, {
    structuredContent: {
      sections: [{ label: '未暂存', added: 3, deleted: 1, binary: false, hunks: [{ header: '@@ -1 +1 @@', lines: [{ t: '+', o: null, n: 1, s: 'fresh-a' }] }] }],
    },
  });
  await flush();

  assert.equal(findPanel('D:\\work\\my-repo\\a.js').classList.contains('is-refreshing'), false);
  assert.match(findPanel('D:\\work\\my-repo\\a.js').textContent, /fresh-a/);
  assert.equal(findPanel('D:\\work\\my-repo\\a.js').querySelector('.diff-body').scrollTop, 44);
  assert.equal(findPanel('D:\\work\\my-repo\\b.js').classList.contains('is-refreshing'), true);
  assert.equal(findPanel('D:\\work\\my-repo\\b.js').querySelector('.diff-body').scrollTop, 88);
  assert.equal(findPanel('D:\\work\\my-repo\\b.js').querySelector('.diff-body').scrollLeft, 12);

  reply(env, reqB2.id, {
    structuredContent: {
      sections: [{ label: '未暂存', added: 5, deleted: 2, binary: false, hunks: [{ header: '@@ -1 +1 @@', lines: [{ t: '+', o: null, n: 1, s: 'fresh-b' }] }] }],
    },
  });
  await flush();
  assert.equal(findPanel('D:\\work\\my-repo\\b.js').classList.contains('is-refreshing'), false);
  assert.match(findPanel('D:\\work\\my-repo\\b.js').textContent, /fresh-b/);
  assert.equal(findPanel('D:\\work\\my-repo\\b.js').querySelector('.diff-body').scrollTop, 88);

  // Detached HEAD strips @branch cleanly from default title.
  el('btn-refresh').click();
  const refreshReq2 = env.posted.filter((m) => m.params?.name === 'refresh_inline_files').at(-1);
  reply(env, refreshReq2.id, {
    structuredContent: {
      mode: 'git',
      git: { root: 'D:\\work\\my-repo', scope: 'D:\\work\\my-repo', base: 'HEAD~2', branch: '(detached)' },
      items,
    },
  });
  await flush();
  assert.equal(el('title').textContent, 'Git 改动：my-repo（对比 HEAD~2）');

  // Custom non-default title must never be overwritten on git refresh.
  emitToolResult(env, {
    title: '自定义审查列表',
    sourceMode: 'git',
    git: { root: 'D:\\work\\my-repo', scope: 'D:\\work\\my-repo', branch: 'main' },
    maxVisible: 5,
    items,
  });
  el('btn-refresh').click();
  const refreshReq3 = env.posted.filter((m) => m.params?.name === 'refresh_inline_files').at(-1);
  reply(env, refreshReq3.id, {
    structuredContent: {
      mode: 'git',
      git: { root: 'D:\\work\\my-repo', scope: 'D:\\work\\my-repo', branch: 'other-branch' },
      items,
    },
  });
  await flush();
  assert.equal(el('title').textContent, '自定义审查列表');
});

test('inline card dynamically expands height cap when a diff panel is open and resets on close', async () => {
  const env = createPageSandbox(getTarget('inline'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    title: 'Diff 动态高度',
    sourceMode: 'git',
    sourceDir: 'D:\\repo',
    git: { root: 'D:\\repo', scope: 'D:\\repo', branch: 'main' },
    maxVisible: 5,
    items: [
      {
        name: 'a.js',
        path: 'D:\\repo\\a.js',
        exists: true,
        size: 120,
        ext: '.js',
        status: { key: 'modified', label: '修改' },
        git: { added: 10, deleted: 2, binary: false },
      },
    ],
  });

  el('card').scrollHeight = 220;
  el('list').clientHeight = 140;
  el('list').scrollHeight = 900;
  emitHostContext(env, { containerDimensions: { maxHeight: 700 } });
  const closedHeight = env.posted.filter((m) => m.method === 'ui/notifications/size-changed').at(-1).params.height;
  assert.equal(closedHeight, 560);
  assert.equal(el('card').classList.contains('has-open-diff'), false);

  el('list').querySelector('.mini-btn.diff').click();
  const diffReq = env.posted.filter((m) => m.params?.name === 'get_git_diff').at(-1);
  reply(env, diffReq.id, {
    structuredContent: {
      sections: [{
        label: '未暂存',
        added: 1,
        deleted: 0,
        binary: false,
        hunks: [{ header: '@@ -1 +1 @@', lines: [{ t: '+', o: null, n: 1, s: 'hello' }] }],
      }],
    },
  });
  await flush();

  assert.equal(el('card').classList.contains('has-open-diff'), true);
  // maxH=700 -> min(640, max(480, 700 - 120)) = 580 -> 220 + (580 - 140) = 660.
  const openHeight700 = env.posted.filter((m) => m.method === 'ui/notifications/size-changed').at(-1).params.height;
  assert.equal(openHeight700, 660);

  // maxH=800 -> min(640, max(480, 800 - 120)) = 640 -> 220 + (640 - 140) = 720.
  emitHostContext(env, { containerDimensions: { maxHeight: 800 } });
  const openHeight800 = env.posted.filter((m) => m.method === 'ui/notifications/size-changed').at(-1).params.height;
  assert.equal(openHeight800, 720);

  // Closing the diff removes .has-open-diff and restores the 480px list cap.
  el('list').querySelector('.diff-close-btn').click();
  assert.equal(el('card').classList.contains('has-open-diff'), false);
  const restoredHeight = env.posted.filter((m) => m.method === 'ui/notifications/size-changed').at(-1).params.height;
  assert.equal(restoredHeight, 560);
});

test('inline diff renders word-level marks with intact textContent, copies full diff/single hunk, and copies line refs on line-number click', async () => {
  const env = createPageSandbox(getTarget('inline'));
  const el = (id) => env.elements.get(id);
  const copied = [];
  env.sandbox.navigator.clipboard = {
    async writeText(text) {
      copied.push(text);
    },
  };
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    title: 'Diff 词级高亮与复制',
    sourceMode: 'git',
    sourceDir: 'D:\\repo',
    git: { root: 'D:\\repo', scope: 'D:\\repo', branch: 'main' },
    maxVisible: 5,
    items: [
      {
        name: 'app.js',
        path: 'D:\\repo\\app.js',
        exists: true,
        size: 320,
        ext: '.js',
        status: { key: 'modified', label: '修改' },
        git: { added: 3, deleted: 3, binary: false },
      },
    ],
  });

  const listEl = el('list');
  listEl.querySelector('.mini-btn.diff').click();
  const diffReq = env.posted.filter((m) => m.params?.name === 'get_git_diff').at(-1);
  const longA = `const longVal = "${'a'.repeat(1005)}";`;
  const longB = `const longVal = "${'b'.repeat(1005)}";`;
  reply(env, diffReq.id, {
    structuredContent: {
      sections: [
        {
          label: '未暂存',
          added: 3,
          deleted: 3,
          binary: false,
          hunks: [
            {
              header: '@@ -9,3 +9,3 @@',
              lines: [
                { t: ' ', o: 9, n: 9, s: 'function run() {' },
                { t: '-', o: 10, n: null, s: 'const count = oldValue + 1;' },
                { t: '+', o: null, n: 10, s: 'const count = newValue + 1;' },
              ],
            },
            {
              header: '@@ -20,2 +20,1 @@',
              lines: [
                { t: '-', o: 20, n: null, s: 'legacyCall();' },
                { t: '-', o: 21, n: null, s: longA },
                { t: '+', o: null, n: 20, s: longB },
              ],
            },
          ],
        },
      ],
    },
  });
  await flush();

  const lines = listEl.querySelectorAll('.diff-line');
  assert.equal(lines.length, 6);

  // Word-level <mark> highlights only the changed token while keeping .diff-code.textContent 100% byte-identical.
  const delMark = lines[1].querySelector('mark.diff-word-del');
  const addMark = lines[2].querySelector('mark.diff-word-add');
  assert.equal(delMark?.textContent, 'oldValue');
  assert.equal(addMark?.textContent, 'newValue');
  assert.equal(lines[1].querySelector('.diff-code').textContent, '-const count = oldValue + 1;');
  assert.equal(lines[2].querySelector('.diff-code').textContent, '+const count = newValue + 1;');

  // Unpaired / >1000-char lines skip <mark> while keeping intact textContent.
  assert.equal(lines[4].querySelector('mark'), null);
  assert.equal(lines[5].querySelector('mark'), null);
  assert.equal(lines[5].querySelector('.diff-code').textContent, `+${longB}`);

  // Hunk row preserves exact .diff-hunk.textContent alongside .diff-hunk-copy.
  const hunks = listEl.querySelectorAll('.diff-hunk');
  assert.equal(hunks[0].textContent, '@@ -9,3 +9,3 @@');
  assert.equal(hunks[1].textContent, '@@ -20,2 +20,1 @@');

  // Copy full diff button.
  listEl.querySelector('.diff-copy-btn').click();
  await flush();
  assert.ok(copied.at(-1).includes('@@ -9,3 +9,3 @@'));
  assert.ok(copied.at(-1).includes('@@ -20,2 +20,1 @@'));
  assert.ok(copied.at(-1).includes('+const count = newValue + 1;'));

  // Copy single hunk button copies only that hunk.
  listEl.querySelectorAll('.diff-hunk-copy')[0].click();
  await flush();
  assert.equal(
    copied.at(-1),
    ['@@ -9,3 +9,3 @@', ' function run() {', '-const count = oldValue + 1;', '+const count = newValue + 1;'].join('\n')
  );

  // Clickable .diff-ln copies path#L<n> (context uses line.n, added uses line.n, deleted uses line.o).
  const ctxLn = lines[0].querySelector('.diff-ln.is-copyable');
  assert.equal(ctxLn?.title, '点击复制路径与行号');
  ctxLn.click();
  await flush();
  assert.equal(copied.at(-1), 'D:\\repo\\app.js#L9');

  lines[2].querySelector('.diff-ln.is-copyable').click();
  await flush();
  assert.equal(copied.at(-1), 'D:\\repo\\app.js#L10');

  lines[3].querySelector('.diff-ln.is-copyable').click();
  await flush();
  assert.equal(copied.at(-1), 'D:\\repo\\app.js#L20');
});

test('inline combined-diff (@@@) preserves multi-column line.p prefixes in render, wrap indent, and copy actions', async () => {
  const env = createPageSandbox(getTarget('inline'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {}, message: {} }, { theme: 'dark' });
  await flush();

  let copiedText = '';
  env.sandbox.navigator.clipboard = {
    writeText: async (text) => { copiedText = text; },
  };

  const item = {
    name: 'conflict.js',
    path: 'D:\\work\\proj\\conflict.js',
    exists: true,
    size: 128,
    ext: '.js',
    git: { added: 2, deleted: 1, binary: false, status: 'UU' },
  };
  emitToolResult(env, {
    title: '合并冲突测试',
    sourceDir: 'D:\\work\\proj',
    sourceMode: 'git',
    diffWrap: true,
    maxVisible: 5,
    git: { root: 'D:\\work\\proj', scope: 'D:\\work\\proj', branch: 'main' },
    items: [item],
  });

  const diffBtn = el('list').querySelector('.mini-btn.diff');
  diffBtn.click();
  const req = env.posted.filter((m) => m.params?.name === 'get_git_diff').at(-1);
  reply(env, req.id, {
    structuredContent: {
      sections: [
        {
          label: '冲突差异',
          binary: false,
          hunks: [
            {
              header: '@@@ -1,2 -1,2 +1,3 @@@',
              lines: [
                { t: ' ', p: '  ', o: 1, n: 1, s: 'const base = 1;' },
                { t: '+', p: '+ ', o: null, n: 2, s: 'const ours = 2;' },
                { t: '+', p: ' +', o: null, n: 3, s: 'const theirs = 3;' },
              ],
            },
          ],
        },
      ],
    },
  });
  await flush();

  const codes = el('list').querySelectorAll('.diff-line .diff-code');
  assert.deepEqual(
    codes.map((n) => n.textContent),
    ['  const base = 1;', '+ const ours = 2;', ' +const theirs = 3;']
  );
  assert.equal(codes[1].style.getPropertyValue('--diff-prefix-ch'), '2ch');

  el('list').querySelector('.diff-hunk-copy').click();
  await flush();
  assert.equal(
    copiedText,
    '@@@ -1,2 -1,2 +1,3 @@@\n  const base = 1;\n+ const ours = 2;\n +const theirs = 3;'
  );
});

test('Batch 3B inline card: tri-state select-all, git stage/unstage, commit base selector, image lightbox, and diff resource_link', async () => {
  const env = createPageSandbox(getTarget('inline'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const imgItem = {
    name: 'banner.png',
    path: 'D:\\repo\\banner.png',
    exists: true,
    size: 4096,
    ext: '.png',
    status: { key: 'modified', label: '修改' },
    git: { stage: 'unstaged', added: 0, deleted: 0, binary: true },
    resourceLink: { type: 'resource_link', uri: 'win-explorer://file/img1', name: 'banner.png', mimeType: 'image/png' },
  };
  const jsItem = {
    name: 'index.js',
    path: 'D:\\repo\\index.js',
    exists: true,
    size: 512,
    ext: '.js',
    status: { key: 'modified', label: '修改' },
    git: { stage: 'staged', added: 4, deleted: 1, binary: false },
    resourceLink: { type: 'resource_link', uri: 'win-explorer://file/js1', name: 'index.js', mimeType: 'text/javascript' },
  };

  emitToolResult(env, {
    title: 'Git 改动：repo@main',
    sourceMode: 'git',
    sourceDir: 'D:\\repo',
    git: { root: 'D:\\repo', scope: 'D:\\repo', branch: 'main' },
    maxVisible: 10,
    items: [imgItem, jsItem],
  });
  await flush();

  // 1) Tri-state select-all checkbox
  const chkAll = el('chk-select-all');
  assert.equal(chkAll.style.display, 'inline-flex');
  assert.equal(chkAll.checked, false);
  assert.equal(chkAll.indeterminate, false);

  // Check first item -> indeterminate + stage button appears
  const firstCheck = el('list').querySelector('.row-check');
  firstCheck.checked = true;
  firstCheck.dispatch('change');
  assert.equal(chkAll.indeterminate, true);
  assert.equal(el('btn-stage-selected').style.display, 'inline-flex');
  assert.equal(el('btn-unstage-selected').style.display, 'none');

  // Click stage button -> calls git_stage_file({ action: 'stage' })
  el('btn-stage-selected').click();
  const stageReq = env.posted.findLast((m) => m.params?.name === 'git_stage_file');
  assert.equal(stageReq.params.arguments.action, 'stage');
  assert.deepEqual(Array.from(stageReq.params.arguments.paths), ['D:\\repo\\banner.png']);
  reply(env, stageReq.id, { structuredContent: { ok: true, action: 'stage', count: 1 } });
  await flush();
  const refreshAfterStage = env.posted.findLast((m) => m.params?.name === 'refresh_inline_files');
  reply(env, refreshAfterStage.id, {
    structuredContent: {
      mode: 'git',
      git: { root: 'D:\\repo', scope: 'D:\\repo', branch: 'main' },
      items: [{ ...imgItem, git: { ...imgItem.git, stage: 'staged' } }, jsItem],
    },
  });
  await flush();

  // Select all via header checkbox -> checked = true, attach carries resource_links synchronously
  chkAll.checked = true;
  chkAll.dispatch('change');
  assert.equal(chkAll.checked, true);
  assert.equal(chkAll.indeterminate, false);
  el('btn-attach-all').click();
  const ctxReq = env.posted.findLast((m) => m.method === 'ui/update-model-context');
  assert.equal(ctxReq.params.content.length, 3);
  assert.equal(ctxReq.params.content[1].type, 'resource_link');
  assert.equal(ctxReq.params.content[2].uri, 'win-explorer://file/js1');
  reply(env, ctxReq.id, {});
  await flush();

  // 2) Commit base dropdown lazy-loads list_git_commits and switches gitBase
  const baseSel = el('git-base-select');
  assert.equal(baseSel.style.display, 'inline-block');
  baseSel.dispatch('focus');
  const commitsReq = env.posted.findLast((m) => m.params?.name === 'list_git_commits');
  assert.equal(commitsReq.params.arguments.limit, 10);
  reply(env, commitsReq.id, {
    structuredContent: {
      commits: [{ hash: 'abcdef1234567', shortHash: 'abcdef1', subject: 'feat: batch 3b', author: 'dev', timestampMs: 1700000000000 }],
    },
  });
  await flush();
  baseSel.value = 'abcdef1';
  baseSel.dispatch('change');
  const refreshBaseReq = env.posted.findLast((m) => m.params?.name === 'refresh_inline_files');
  assert.equal(refreshBaseReq.params.arguments.gitBase, 'abcdef1');
  reply(env, refreshBaseReq.id, {
    structuredContent: {
      mode: 'git',
      git: { root: 'D:\\repo', scope: 'D:\\repo', branch: 'main', base: 'abcdef1' },
      items: [imgItem, jsItem],
    },
  });
  await flush();
  assert.ok(el('title').textContent.includes('对比 abcdef1'));

  // 3) Image row thumbnail button opens inline lightbox and requests preview_file_content
  const thumbBtn = el('list').querySelector('.row-thumb-btn');
  assert.ok(thumbBtn);
  thumbBtn.click();
  assert.equal(el('inline-img-lightbox').open, true);
  const imgPrevReq = env.posted.findLast((m) => m.params?.name === 'preview_file_content');
  assert.equal(imgPrevReq.params.arguments.path, 'D:\\repo\\banner.png');
  reply(env, imgPrevReq.id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'image', dataUrl: 'data:image/png;base64,AAAA', width: 100, height: 50 },
    },
  });
  await flush();
  assert.equal(el('inline-lb-img').src, 'data:image/png;base64,AAAA');
  el('btn-inline-lb-close').click();
  assert.equal(el('inline-img-lightbox').open, false);
});

test('inline switchGitBase avoids superseded rollback race, rolls back confirmed base on real error, and locks select during staging (#12-P1-3)', async () => {
  const env = createPageSandbox(getTarget('inline'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const itemHead = {
    name: 'a.js',
    path: 'D:\\repo\\a.js',
    exists: true,
    size: 100,
    ext: '.js',
    status: { key: 'modified', label: '修改' },
    git: { stage: 'unstaged', added: 1, deleted: 0 },
  };
  const itemC = {
    name: 'c.js',
    path: 'D:\\repo\\c.js',
    exists: true,
    size: 200,
    ext: '.js',
    status: { key: 'added', label: '新增' },
    git: { base: 'bbbb222', added: 5, deleted: 0 },
  };

  emitToolResult(env, {
    title: 'Git 改动：repo@main',
    sourceMode: 'git',
    sourceDir: 'D:\\repo',
    git: { root: 'D:\\repo', scope: 'D:\\repo', branch: 'main' },
    maxVisible: 5,
    items: [itemHead],
  });

  const baseSel = el('git-base-select');
  baseSel.dispatch('focus');
  const commitsReq = env.posted.findLast((m) => m.params?.name === 'list_git_commits');
  reply(env, commitsReq.id, {
    structuredContent: {
      commits: [
        { hash: 'aaaa1110000', shortHash: 'aaaa111', subject: 'commit B' },
        { hash: 'bbbb2220000', shortHash: 'bbbb222', subject: 'commit C' },
        { hash: 'cccc3330000', shortHash: 'cccc333', subject: 'commit D' },
        { hash: 'dddd4440000', shortHash: 'dddd444', subject: 'commit E' },
      ],
    },
  });
  await flush();

  // 1) Staging disables #git-base-select while in flight and re-enables afterwards.
  const rows0 = el('list').querySelectorAll('.row');
  rows0[0].querySelector('.row-check').checked = true;
  rows0[0].querySelector('.row-check').dispatch('change');
  el('btn-stage-selected').click();
  assert.equal(baseSel.disabled, true, '#git-base-select must be disabled while stagingBusy');
  const stageReq = env.posted.findLast((m) => m.params?.name === 'git_stage_file');
  reply(env, stageReq.id, { structuredContent: { ok: true, action: 'stage', count: 1 } });
  await flush();
  const afterStageRefresh = env.posted.findLast((m) => m.params?.name === 'refresh_inline_files');
  reply(env, afterStageRefresh.id, {
    structuredContent: { mode: 'git', git: { root: 'D:\\repo', scope: 'D:\\repo', branch: 'main' }, items: [itemHead] },
  });
  await flush();
  assert.equal(baseSel.disabled, false);

  // 2) Rapid base switch HEAD -> aaaa111 -> bbbb222: bbbb222 resolves first, late aaaa111 must NOT clobber state.
  baseSel.value = 'aaaa111';
  baseSel.dispatch('change');
  const reqB = env.posted.findLast((m) => m.params?.name === 'refresh_inline_files');
  assert.equal(reqB.params.arguments.gitBase, 'aaaa111');

  baseSel.value = 'bbbb222';
  baseSel.dispatch('change');
  const reqC = env.posted.findLast((m) => m.params?.name === 'refresh_inline_files');
  assert.equal(reqC.params.arguments.gitBase, 'bbbb222');

  // Resolve C first.
  reply(env, reqC.id, {
    structuredContent: {
      mode: 'git',
      git: { root: 'D:\\repo', scope: 'D:\\repo', branch: 'main', base: 'bbbb222' },
      items: [itemC],
    },
  });
  await flush();
  assert.equal(baseSel.value, 'bbbb222');
  assert.ok(el('title').textContent.includes('对比 bbbb222'));
  assert.ok(el('list').textContent.includes('c.js'));

  // Now resolve stale B -> superseded refresh must NOT trigger rollback to HEAD.
  reply(env, reqB.id, {
    structuredContent: {
      mode: 'git',
      git: { root: 'D:\\repo', scope: 'D:\\repo', branch: 'main', base: 'aaaa111' },
      items: [itemHead],
    },
  });
  await flush();
  assert.equal(baseSel.value, 'bbbb222', 'superseded switchGitBase must not clobber gitBase back to prev');
  assert.ok(el('title').textContent.includes('对比 bbbb222'), 'superseded switchGitBase must not clobber title');
  assert.ok(el('list').textContent.includes('c.js'));

  // 3) Rapid switch bbbb222 -> cccc333 -> dddd444 where cccc333 errors late and dddd444 genuinely errors -> rolls back to last confirmed bbbb222.
  baseSel.value = 'cccc333';
  baseSel.dispatch('change');
  const reqD = env.posted.findLast((m) => m.params?.name === 'refresh_inline_files');
  assert.equal(reqD.params.arguments.gitBase, 'cccc333');

  baseSel.value = 'dddd444';
  baseSel.dispatch('change');
  const reqE = env.posted.findLast((m) => m.params?.name === 'refresh_inline_files');
  assert.equal(reqE.params.arguments.gitBase, 'dddd444');

  reply(env, reqD.id, { isError: true, content: [{ type: 'text', text: 'stale error' }] });
  await flush();
  assert.equal(baseSel.value, 'dddd444', 'superseded error must not trigger rollback');

  reply(env, reqE.id, { isError: true, content: [{ type: 'text', text: 'bad revision dddd444' }] });
  await flush();
  assert.equal(baseSel.value, 'bbbb222', 'real error on latest switch must roll back to last confirmed gitBase');
  assert.ok(el('title').textContent.includes('对比 bbbb222'));
});

test('inline git preload error feedback, atomic switchGitBase preserving open diffs, teardown guard, and 0-byte untracked diff note', async () => {
  const env = createPageSandbox(getTarget('inline'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    title: 'Git 改动：repo@main',
    sourceDir: 'D:\\repo',
    sourceMode: 'git',
    git: { root: 'D:\\repo', scope: 'D:\\repo', branch: 'main' },
    maxVisible: 5,
    items: [
      { name: 'a.js', path: 'D:\\repo\\a.js', exists: true, size: 120, ext: '.js', git: { stage: 'unstaged', added: 2, deleted: 1 } },
      { name: 'empty.txt', path: 'D:\\repo\\empty.txt', exists: true, size: 0, ext: '.txt', status: { key: 'untracked', label: '未跟踪' }, git: { stage: 'untracked', added: 0, deleted: 0 } },
    ],
  });
  await flush();

  // 1) Git mode preloads recent 10 commits after initial render; failure surfaces placeholder option instead of silent swallow.
  const preloadReq = env.posted.findLast((m) => m.params?.name === 'list_git_commits');
  assert.ok(preloadReq, 'git mode must preload list_git_commits after initial render');
  assert.equal(preloadReq.params.arguments.limit, 10);
  reply(env, preloadReq.id, { isError: true, content: [{ type: 'text', text: 'git log exited with code 128' }] });
  await flush();
  const baseSel = el('git-base-select');
  const errOpt = baseSel.querySelectorAll('option').find((o) => o.textContent.includes('未能读取最近提交'));
  assert.ok(errOpt && errOpt.disabled, 'failed preload must render disabled 未能读取最近提交 option');

  // Re-focusing retries commit loading and replaces error placeholder on success.
  baseSel.dispatch('focus');
  const retryCommitsReq = env.posted.findLast((m) => m.params?.name === 'list_git_commits');
  assert.notEqual(retryCommitsReq.id, preloadReq.id);
  reply(env, retryCommitsReq.id, {
    structuredContent: { commits: [{ hash: 'deadbeef1234', shortHash: 'deadbee', subject: 'fix: test' }] },
  });
  await flush();
  assert.ok(baseSel.querySelectorAll('option').some((o) => o.value === 'deadbee'));
  assert.equal(baseSel.querySelectorAll('option').some((o) => o.textContent.includes('未能读取最近提交')), false);

  // 2) Open diffs on both rows: 0-byte untracked file gets accurate empty-file message.
  const rows = () => el('list').querySelectorAll('.row');
  rows()[0].querySelector('.mini-btn.diff').click();
  const diffReq0 = env.posted.findLast((m) => m.params?.name === 'get_git_diff');
  reply(env, diffReq0.id, {
    structuredContent: {
      sections: [{ label: '未暂存', added: 1, deleted: 0, binary: false, hunks: [{ header: '@@ -1 +1 @@', lines: [{ t: '+', o: null, n: 1, s: 'const x = 1;' }] }] }],
    },
  });
  rows()[1].querySelector('.mini-btn.diff').click();
  const diffReq1 = env.posted.findLast((m) => m.params?.name === 'get_git_diff');
  reply(env, diffReq1.id, {
    structuredContent: {
      sections: [{ label: '未跟踪的新文件', added: 0, deleted: 0, binary: false, truncated: false, hunks: [] }],
    },
  });
  await flush();
  const emptyPanel = el('list').querySelectorAll('.diff-panel')[1];
  assert.ok(emptyPanel.textContent.includes('当前为空文件，尚无文本内容'));

  // 3) Atomic switchGitBase: keeps open diffs intact during request and on failure (with humanized error).
  baseSel.value = 'deadbee';
  baseSel.dispatch('change');
  assert.equal(baseSel.disabled, true, 'select must be disabled while switchGitBase is in flight');
  assert.equal(baseSel.getAttribute('aria-busy'), 'true');
  assert.equal(el('list').querySelectorAll('.diff-panel').length, 2, 'in-flight switchGitBase must not drop open diffs');
  const switchReq = env.posted.findLast((m) => m.params?.name === 'refresh_inline_files');
  reply(env, switchReq.id, { isError: true, content: [{ type: 'text', text: 'git diff exited with code 128' }] });
  await flush();
  assert.equal(baseSel.disabled, false);
  assert.equal(baseSel.value, '');
  assert.equal(el('list').querySelectorAll('.diff-panel').length, 2, 'failed switchGitBase must preserve previously open diffs');
  assert.equal(el('status-bar').textContent.includes('exited with code 128'), false, 'raw git error must be humanized');

  // 4) fetchDiffForToken checks !state.disposed: teardown before diff reply causes late reply to be ignored.
  rows()[0].querySelector('.mini-btn.diff').click(); // close row 0
  rows()[0].querySelector('.mini-btn.diff').click(); // re-open row 0 -> new in-flight get_git_diff
  const lateDiffReq = env.posted.findLast((m) => m.params?.name === 'get_git_diff');
  env.emitWindowMessage({ jsonrpc: '2.0', id: 777, method: 'ui/resource-teardown', params: {} });
  await flush();
  const panelsAtTeardown = el('list').querySelectorAll('.diff-panel').length;
  reply(env, lateDiffReq.id, {
    structuredContent: { sections: [{ label: '未暂存', added: 9, deleted: 0, binary: false, hunks: [] }] },
  });
  await flush();
  assert.equal(el('list').querySelectorAll('.diff-panel').length, panelsAtTeardown, 'disposed card must ignore late get_git_diff');
});

test('inline diff-body tabindex, diff-panel/selection shortcut passthrough, D targets focused panel, diff button focus restore, and staging aria-disabled focus handoff', async () => {
  const env = createPageSandbox(getTarget('inline'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    title: 'Diff 焦点与暂存无损交接',
    sourceDir: 'D:\\repo',
    sourceMode: 'git',
    git: { root: 'D:\\repo', scope: 'D:\\repo', branch: 'main' },
    maxVisible: 5,
    items: [
      { name: 'a.js', path: 'D:\\repo\\a.js', exists: true, size: 100, ext: '.js', git: { stage: 'unstaged', added: 2, deleted: 0 } },
      { name: 'b.js', path: 'D:\\repo\\b.js', exists: true, size: 100, ext: '.js', git: { stage: 'unstaged', added: 3, deleted: 1 } },
    ],
  });

  // Open both diffs.
  const rows = () => el('list').querySelectorAll('.row');
  rows()[0].querySelector('.mini-btn.diff').click();
  const d0 = env.posted.findLast((m) => m.params?.name === 'get_git_diff');
  reply(env, d0.id, {
    structuredContent: {
      sections: [{ label: '未暂存', added: 1, deleted: 0, binary: false, hunks: [{ header: '@@ -1 +1 @@', lines: [{ t: '+', o: null, n: 1, s: 'lineA()' }] }] }],
    },
  });
  rows()[1].querySelector('.mini-btn.diff').click();
  const d1 = env.posted.findLast((m) => m.params?.name === 'get_git_diff');
  reply(env, d1.id, {
    structuredContent: {
      sections: [{ label: '未暂存', added: 1, deleted: 0, binary: false, hunks: [{ header: '@@ -10 +10 @@', lines: [{ t: '+', o: null, n: 10, s: 'lineB()' }] }] }],
    },
  });
  await flush();

  const panels = () => el('list').querySelectorAll('.diff-panel');
  assert.equal(panels().length, 2);
  assert.equal(panels()[0].querySelector('.diff-body').tabIndex, -1, '.diff-body must have tabIndex = -1');

  // 1) Ctrl+A / ArrowDown / ArrowUp are passed through when focus or window.getSelection() anchor is inside .diff-panel.
  const panel0WrapBtn = panels()[0].querySelector('.diff-wrap-btn');
  panel0WrapBtn.focus();
  let ctrlAPrevented = false;
  let arrowPrevented = false;
  env.emitWindowEvent('keydown', { key: 'a', ctrlKey: true, target: panel0WrapBtn, preventDefault() { ctrlAPrevented = true; } });
  env.emitWindowEvent('keydown', { key: 'ArrowDown', target: panel0WrapBtn, preventDefault() { arrowPrevented = true; } });
  assert.equal(ctrlAPrevented, false, 'Ctrl+A inside .diff-panel must not be hijacked');
  assert.equal(arrowPrevented, false, 'ArrowDown inside .diff-panel must not be hijacked');

  const diffCodeNode = panels()[0].querySelector('.diff-code');
  el('list').focus();
  env.sandbox.window.getSelection = () => ({ anchorNode: diffCodeNode, focusNode: diffCodeNode, toString: () => 'lineA()' });
  let selCtrlAPrevented = false;
  let selArrowPrevented = false;
  env.emitWindowEvent('keydown', { key: 'a', ctrlKey: true, target: el('list'), preventDefault() { selCtrlAPrevented = true; } });
  env.emitWindowEvent('keydown', { key: 'ArrowUp', target: el('list'), preventDefault() { selArrowPrevented = true; } });
  assert.equal(selCtrlAPrevented, false, 'Ctrl+A with selection anchor in .diff-panel must not be hijacked');
  assert.equal(selArrowPrevented, false, 'ArrowUp with selection anchor in .diff-panel must not be hijacked');
  env.sandbox.window.getSelection = () => ({ anchorNode: null, focusNode: null, toString: () => '' });

  // 2) focusedDiffBtn preserves .diff-attach-btn and .diff-hunk-copy across re-renders (e.g., W toggle).
  const attachBtn0 = panels()[0].querySelector('.diff-attach-btn');
  assert.ok(attachBtn0);
  attachBtn0.focus();
  env.emitWindowEvent('keydown', { key: 'w', target: attachBtn0, preventDefault() {} });
  assert.strictEqual(env.sandbox.document.activeElement, panels()[0].querySelector('.diff-attach-btn'));

  const hunkCopyBtn0 = panels()[0].querySelector('.diff-hunk-copy');
  assert.ok(hunkCopyBtn0);
  hunkCopyBtn0.focus();
  env.emitWindowEvent('keydown', { key: 'w', target: hunkCopyBtn0, preventDefault() {} });
  assert.strictEqual(env.sandbox.document.activeElement, panels()[0].querySelector('.diff-hunk-copy'));

  // 3) D key prioritizes focused .diff-panel (row 1) over selected row (row 0).
  rows()[0].dispatch('click');
  const panel1Body = panels()[1].querySelector('.diff-body');
  panel1Body.focus();
  let dPrevented = false;
  env.emitWindowEvent('keydown', { key: 'd', target: panel1Body, preventDefault() { dPrevented = true; } });
  assert.equal(dPrevented, true);
  assert.equal(panels().length, 1);
  assert.equal(panels()[0].dataset.diffFor, 'd:\\repo\\a.js', 'D must close focused panel (b.js), leaving a.js open');

  // 4) #btn-stage-selected uses aria-disabled during stagingBusy and hands focus to #btn-unstage-selected after hiding.
  rows()[0].querySelector('.row-check').checked = true;
  rows()[0].querySelector('.row-check').dispatch('change');
  const btnStage = el('btn-stage-selected');
  const btnUnstage = el('btn-unstage-selected');
  assert.equal(btnStage.style.display, 'inline-flex');
  btnStage.focus();
  btnStage.click();
  assert.equal(btnStage.disabled, false, 'staging busy must use aria-disabled instead of disabled to keep focus');
  assert.equal(btnStage.getAttribute('aria-disabled'), 'true');
  assert.strictEqual(env.sandbox.document.activeElement, btnStage);

  // Double-click while stagingBusy must be blocked by logical lock.
  const stageCallsDuringBusy = env.posted.filter((m) => m.params?.name === 'git_stage_file').length;
  btnStage.click();
  assert.equal(env.posted.filter((m) => m.params?.name === 'git_stage_file').length, stageCallsDuringBusy);

  const stageReq = env.posted.findLast((m) => m.params?.name === 'git_stage_file');
  reply(env, stageReq.id, { structuredContent: { ok: true } });
  await flush();
  const afterStageRefresh = env.posted.findLast((m) => m.params?.name === 'refresh_inline_files');
  reply(env, afterStageRefresh.id, {
    structuredContent: {
      mode: 'git',
      git: { root: 'D:\\repo', scope: 'D:\\repo', branch: 'main' },
      items: [
        { name: 'a.js', path: 'D:\\repo\\a.js', exists: true, size: 100, ext: '.js', git: { stage: 'staged', added: 2, deleted: 0 } },
        { name: 'b.js', path: 'D:\\repo\\b.js', exists: true, size: 100, ext: '.js', git: { stage: 'unstaged', added: 3, deleted: 1 } },
      ],
    },
  });
  await flush();
  assert.equal(btnStage.style.display, 'none');
  assert.equal(btnUnstage.style.display, 'inline-flex');
  assert.strictEqual(env.sandbox.document.activeElement, btnUnstage, 'focus must hand off cleanly to #btn-unstage-selected after staging hides #btn-stage-selected');

  // 5) Concurrent refreshFiles (F5 / #btn-refresh) during switchGitBase must be skipped so stale base cannot overwrite new base.
  const baseSel = el('git-base-select');
  baseSel.value = 'HEAD~1';
  baseSel.dispatch('change');
  const switchReqsBefore = env.posted.filter((m) => m.params?.name === 'refresh_inline_files').length;
  el('btn-refresh').click();
  env.emitWindowEvent('keydown', { key: 'F5', preventDefault() {} });
  assert.equal(
    env.posted.filter((m) => m.params?.name === 'refresh_inline_files').length,
    switchReqsBefore,
    'refreshFiles must skip while gitBaseSwitching is active'
  );
  const switchReq = env.posted.findLast((m) => m.params?.name === 'refresh_inline_files');
  reply(env, switchReq.id, {
    structuredContent: {
      mode: 'git',
      git: { root: 'D:\\repo', scope: 'D:\\repo', branch: 'main', base: 'HEAD~1' },
      items: [
        { name: 'a.js', path: 'D:\\repo\\a.js', exists: true, size: 100, ext: '.js', git: { stage: 'unstaged', added: 1, deleted: 0 } },
      ],
    },
  });
  await flush();
  assert.equal(el('list').getAttribute('aria-busy'), null, 'switchGitBase completion must clear aria-busy');
  assert.equal(baseSel.disabled, false);
});
