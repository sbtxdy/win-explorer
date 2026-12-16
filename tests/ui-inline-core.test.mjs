import test from 'node:test';
import assert from 'node:assert/strict';
import { answerInitialize, createPageSandbox, createTimedPageSandbox, emitHostContext, emitToolResult, emitToolResultParams, flush, getTarget, reply } from './helpers/ui-inline-harness.mjs';

test('inline card updates header labels, pushes stateless context, and preserves empty-filter UI invariants', async () => {
  const env = createPageSandbox(getTarget('inline'));

  answerInitialize(env, { updateModelContext: {} });
  await Promise.resolve();

  const items = Array.from({ length: 10 }, (_, i) => ({
    name: `file-${i}.mjs`,
    path: `D:\\repo\\file-${i}.mjs`,
    relativePath: `file-${i}.mjs`,
    exists: true,
    isDirectory: false,
    size: 100,
    ext: '.mjs',
    fileUri: `file:///D:/repo/file-${i}.mjs`,
  }));
  emitToolResult(env, {
    title: '10 files',
    sourceDir: 'D:\\repo',
    maxVisible: 10,
    items,
  });

  const filterBar = env.elements.get('filter-bar');
  const filterInput = env.elements.get('filter-input');
  const collapseBar = env.elements.get('collapse-bar');
  const btnCopyFiles = env.elements.get('btn-copy-files');
  const btnAttachAll = env.elements.get('btn-attach-all');

  assert.equal(filterBar.style.display, 'flex');
  assert.equal(collapseBar.classList.contains('show'), false);
  assert.equal(btnCopyFiles.textContent, '复制文件');
  assert.equal(btnAttachAll.textContent, '引用到对话');

  // Matching filter updates header button scope text to "筛选" while keeping WCAG 2.5.3 contiguous visible labels.
  filterInput.value = 'file-1';
  filterInput.dispatch('input');
  assert.equal(btnCopyFiles.textContent, '复制文件 (筛选)');
  assert.equal(btnAttachAll.textContent, '引用到对话 (筛选)');

  // Non-matching filter keeps collapse bar hidden and filter bar visible.
  filterInput.value = 'no-such-file-xyz';
  filterInput.dispatch('input');
  assert.equal(collapseBar.classList.contains('show'), false);
  assert.equal(filterBar.style.display, 'flex');

  // Stateless attach sends only the filtered scope without adding stale attached pills or badges.
  filterInput.value = 'file-1';
  filterInput.dispatch('input');
  btnAttachAll.dispatch('click');
  const attachReq = env.posted.find((m) => m.method === 'ui/update-model-context');
  assert.ok(attachReq);
  assert.ok(attachReq.params.content[0].text.includes('file-1.mjs'));
  reply(env, attachReq.id, {});
  await flush();
  assert.equal(env.elements.get('btn-clear-attached'), undefined);
  assert.equal(env.elements.get('list').querySelector('.attached-tag'), null);

  filterInput.value = 'file-2';
  filterInput.dispatch('input');
  btnAttachAll.dispatch('click');
  const secondAttachReq = env.posted.filter((m) => m.method === 'ui/update-model-context')[1];
  assert.ok(secondAttachReq.params.content[0].text.includes('file-2.mjs'));
  assert.equal(secondAttachReq.params.content[0].text.includes('file-1.mjs'), false);
  reply(env, secondAttachReq.id, {});
  await flush();

  // Natural height measurement expands past clamped 100vh viewport while respecting 480px list cap.
  env.elements.get('card').scrollHeight = 220;
  env.elements.get('list').clientHeight = 140;
  env.elements.get('list').scrollHeight = 900;
  emitHostContext(env, { containerDimensions: { maxHeight: 700 } });
  const lastSize = env.posted.filter((m) => m.method === 'ui/notifications/size-changed').at(-1);
  assert.equal(lastSize.params.height, 560);

  // Tall viewport opens context menu with top quick-action bar without expanding iframe height.
  env.sandbox.window.innerHeight = 260;
  const sizeCountBeforeTallMenu = env.posted.filter((m) => m.method === 'ui/notifications/size-changed').length;
  env.elements.get('list').querySelector('.row').dispatch('contextmenu', { clientX: 20, clientY: 20 });
  const barBtns = env.elements.get('ctx-menu').querySelectorAll('.ctx-bar-btn').map((b) => b.textContent);
  assert.deepEqual(barBtns, ['定位', '侧栏打开', '打开', '终端']);
  assert.equal(env.posted.filter((m) => m.method === 'ui/notifications/size-changed').length, sizeCountBeforeTallMenu);
  env.emitWindowEvent('keydown', { key: 'Escape' });

  // Clear filter so multiple rows exist, then verify short-viewport expansion persists across consecutive right-clicks and resets on close.
  assert.equal(env.elements.get('hint-badge'), undefined);
  filterInput.value = '';
  filterInput.dispatch('input');
  env.elements.get('card').scrollHeight = 96;
  env.elements.get('list').clientHeight = 50;
  env.elements.get('list').scrollHeight = 50;
  env.sandbox.window.innerHeight = 96;
  const rows = env.elements.get('list').querySelectorAll('.row');
  assert.ok(rows.length >= 2);
  rows[0].dispatch('contextmenu', { clientX: 20, clientY: 20 });
  const expandedSize = env.posted.filter((m) => m.method === 'ui/notifications/size-changed').at(-1);
  assert.ok(expandedSize.params.height >= 196);

  // Host has now expanded the iframe; right-clicking another row directly must not emit a premature 96px shrink.
  env.sandbox.window.innerHeight = expandedSize.params.height;
  const sizeCountBeforeSwitch = env.posted.filter((m) => m.method === 'ui/notifications/size-changed').length;
  rows[1].dispatch('contextmenu', { clientX: 20, clientY: 50 });
  const emittedDuringSwitch = env.posted
    .filter((m) => m.method === 'ui/notifications/size-changed')
    .slice(sizeCountBeforeSwitch);
  assert.equal(emittedDuringSwitch.some((m) => m.params.height < expandedSize.params.height), false);

  env.emitWindowEvent('keydown', { key: 'Escape' });
  const resetSize = env.posted.filter((m) => m.method === 'ui/notifications/size-changed').at(-1);
  assert.equal(resetSize.params.height, 96);

  // Attaching an item preserves list scroll position instead of jumping back to top.
  env.elements.get('list').scrollTop = 180;
  btnAttachAll.dispatch('click');
  const preserveReq = env.posted.filter((m) => m.method === 'ui/update-model-context').at(-1);
  reply(env, preserveReq.id, {});
  await flush();
  assert.equal(env.elements.get('list').scrollTop, 180);

  // Double-clicking a row action button must not trigger outer row dblclick reveal; double-clicking the row itself still does.
  const firstRow = env.elements.get('list').querySelector('.row');
  const previewBtn = firstRow.querySelector('.mini-btn.preview');
  const revealCountBefore = env.posted.filter((m) => m.params?.name === 'reveal_in_explorer').length;
  firstRow.dispatch('dblclick', { target: previewBtn });
  assert.equal(env.posted.filter((m) => m.params?.name === 'reveal_in_explorer').length, revealCountBefore);
  firstRow.dispatch('dblclick');
  assert.equal(env.posted.filter((m) => m.params?.name === 'reveal_in_explorer').length, revealCountBefore + 1);
});

test('inline card renders tool-result isError and reports size instead of staying stuck loading', async () => {
  const env = createPageSandbox(getTarget('inline'));
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const sizeBefore = env.posted.filter((m) => m.method === 'ui/notifications/size-changed').length;
  env.elements.get('card').scrollHeight = 132;
  emitToolResultParams(env, {
    isError: true,
    content: [{ type: 'text', text: '路径不存在：D:\\missing' }],
  });

  const emptyEl = env.elements.get('list').querySelector('.empty');
  assert.ok(emptyEl);
  assert.equal(emptyEl.querySelector('.empty-msg')?.textContent, '加载失败：路径不存在：D:\\missing');
  assert.equal(emptyEl.querySelector('.empty-actions button')?.textContent, '重试');
  assert.ok(env.posted.filter((m) => m.method === 'ui/notifications/size-changed').length > sizeBefore);
});

test('inline card preserves early tool-result isError across rpc.connect without triggering recovery', async () => {
  const { env, timers: scheduled } = createTimedPageSandbox('inline');

  const initMsg = env.posted.find((m) => m.method === 'ui/initialize');
  assert.ok(initMsg);
  emitToolResultParams(env, {
    isError: true,
    content: [{ type: 'text', text: '路径不存在：Z:\\missing' }],
  });
  assert.equal(env.elements.get('list').querySelector('.empty .empty-msg')?.textContent, '加载失败：路径不存在：Z:\\missing');

  env.elements.get('card').scrollHeight = 128;
  reply(env, initMsg.id, { hostCapabilities: { updateModelContext: {} }, hostContext: { theme: 'light' } });
  await flush();

  assert.equal(
    env.elements.get('list').querySelector('.empty .empty-msg')?.textContent,
    '加载失败：路径不存在：Z:\\missing',
    'rpc.connect completion must not overwrite an early error state with empty-list text'
  );
  assert.equal(
    scheduled.some((item) => !item.cleared && item.ms === 1200),
    false,
    'early isError tool-result must not schedule bootstrap recovery'
  );
  assert.ok(env.posted.some((m) => m.method === 'ui/notifications/size-changed'));
});

test('inline card rescans artifacts mode even when empty and preserves refresh button focus', async () => {
  const env = createPageSandbox(getTarget('inline'));
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    title: '最近 Antigravity 产出文件',
    sourceDir: 'C:\\brain',
    sourceMode: 'artifacts',
    maxVisible: 5,
    items: [],
  });

  const btnRefresh = env.elements.get('btn-refresh');
  const btnOpenDir = env.elements.get('btn-open-dir');
  const sourceDirBar = env.elements.get('source-dir-bar');
  assert.equal(btnRefresh.style.display, 'inline-flex');
  assert.equal(sourceDirBar.style.display, 'flex');
  assert.equal(btnOpenDir.style.display, 'none', '#btn-open-dir must hide when #source-dir-bar is visible');
  assert.match(btnRefresh.title, /最近 Antigravity 产出/);

  // 1) Refreshing empty artifacts mode calls refresh_inline_files({ mode: 'artifacts' }) and restores focus to btn-refresh.
  btnRefresh.focus();
  assert.strictEqual(env.sandbox.document.activeElement, btnRefresh);
  btnRefresh.click();
  assert.equal(btnRefresh.disabled, true);
  assert.strictEqual(env.sandbox.document.activeElement, env.sandbox.document.body);

  const req1 = env.posted.filter((m) => m.params?.name === 'refresh_inline_files').at(-1);
  assert.deepEqual({ ...req1.params.arguments }, { mode: 'artifacts' });
  reply(env, req1.id, {
    structuredContent: {
      mode: 'artifacts',
      sourceDir: 'C:\\brain',
      items: [
        { name: 'plan.md', path: 'C:\\brain\\c1\\plan.md', relativePath: 'plan.md', exists: true, size: 42, ext: '.md' },
        { name: 'diff.txt', path: 'C:\\brain\\c1\\diff.txt', relativePath: 'diff.txt', exists: true, size: 88, ext: '.txt' },
      ],
    },
  });
  await flush();

  assert.equal(btnRefresh.disabled, false);
  assert.equal(env.elements.get('list').querySelectorAll('.row').length, 2);
  assert.strictEqual(
    env.sandbox.document.activeElement,
    btnRefresh,
    'refresh completion must restore focus to btn-refresh when it had focus before disabling'
  );

  // 2) Failed refresh also restores focus to btn-refresh instead of leaving it on body.
  btnRefresh.click();
  const req2 = env.posted.filter((m) => m.params?.name === 'refresh_inline_files').at(-1);
  reply(env, req2.id, { isError: true, content: [{ type: 'text', text: '扫描失败' }] });
  await flush();
  assert.equal(btnRefresh.disabled, false);
  assert.strictEqual(env.sandbox.document.activeElement, btnRefresh);

  // 3) If user moves focus elsewhere while refresh is in flight, completion must not steal focus back.
  btnRefresh.click();
  sourceDirBar.focus();
  assert.strictEqual(env.sandbox.document.activeElement, sourceDirBar);
  const req3 = env.posted.filter((m) => m.params?.name === 'refresh_inline_files').at(-1);
  reply(env, req3.id, {
    structuredContent: {
      mode: 'artifacts',
      sourceDir: 'C:\\brain',
      items: [
        { name: 'plan.md', path: 'C:\\brain\\c1\\plan.md', relativePath: 'plan.md', exists: true, size: 42, ext: '.md' },
      ],
    },
  });
  await flush();
  assert.strictEqual(env.sandbox.document.activeElement, sourceDirBar);
});

test('inline card keeps filter bar visible after refresh shrinks items to <=8 with active filter query', async () => {
  const env = createPageSandbox(getTarget('inline'));
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const makeItems = (count) =>
    Array.from({ length: count }, (_, i) => ({
      name: `item-${i + 1}.js`,
      path: `D:\\proj\\item-${i + 1}.js`,
      relativePath: `item-${i + 1}.js`,
      exists: true,
      size: 100,
      ext: '.js',
    }));

  emitToolResult(env, {
    title: '目录：proj',
    sourceMode: 'directory',
    sourceDir: 'D:\\proj',
    sourceDirectory: 'D:\\proj',
    maxVisible: 10,
    items: makeItems(10),
  });

  // With 10 items expanded, apply a filter query that will match 0 items after refresh shrinks to 3.
  const filterBar = env.elements.get('filter-bar');
  const filterInput = env.elements.get('filter-input');
  const clearFilterBtn = env.elements.get('btn-clear-filter');
  assert.equal(filterBar.style.display, 'flex');

  filterInput.value = 'item-10';
  filterInput.dispatch('input');
  assert.equal(env.elements.get('list').querySelectorAll('.row').length, 1);

  // Refresh directory -> shrinks from 10 items to 3 items.
  env.elements.get('btn-refresh').click();
  const refreshReq = env.posted.find((m) => m.params?.name === 'refresh_inline_files');
  assert.ok(refreshReq);
  reply(env, refreshReq.id, {
    structuredContent: {
      mode: 'directory',
      items: makeItems(3),
    },
  });
  await flush();

  assert.equal(filterBar.style.display, 'flex', 'filter bar must stay visible while filterQuery is active');
  assert.equal(filterBar.classList.contains('visible'), true);
  assert.equal(env.elements.get('list').querySelectorAll('.row').length, 0);

  // Clearing filter via clear button restores all 3 items, hides filter bar, and recovers focus.
  clearFilterBtn.focus();
  clearFilterBtn.click();
  assert.equal(filterBar.style.display, 'none');
  assert.equal(filterBar.classList.contains('visible'), false);
  assert.equal(env.elements.get('list').querySelectorAll('.row').length, 3);
  assert.strictEqual(env.sandbox.document.activeElement, env.elements.get('btn-refresh'));
});

test('inline card surfaces server truncation and omitted counts on initial payload and directory rescan', async () => {
  const env = createPageSandbox(getTarget('inline'));
  answerInitialize(env, {});
  await flush();

  const sampleItems = [
    { name: 'a.txt', path: 'D:\\big\\a.txt', exists: true, isDirectory: false, size: 10, ext: '.txt' },
    { name: 'b.txt', path: 'D:\\big\\b.txt', exists: true, isDirectory: false, size: 20, ext: '.txt' },
  ];

  // 1) Directory mode with truncated + totalCount + omittedCount.
  emitToolResult(env, {
    title: '目录：big',
    sourceMode: 'directory',
    sourceDir: 'D:\\big',
    sourceDirectory: 'D:\\big',
    items: sampleItems,
    truncated: true,
    totalCount: 120,
    omittedCount: 118,
  });
  const countPill = env.elements.get('count-pill');
  const statusBar = env.elements.get('status-bar');
  assert.equal(countPill.textContent, '2 / 120（省略 118）');
  assert.match(countPill.title, /目录共 120 项.*省略 118 项/);

  // 2) Directory rescan updates truncation pill and status text.
  env.elements.get('btn-refresh').click();
  const refreshReq1 = env.posted.filter((m) => m.params?.name === 'refresh_inline_files').at(-1);
  assert.ok(refreshReq1);
  reply(env, refreshReq1.id, {
    structuredContent: {
      mode: 'directory',
      sourceDir: 'D:\\big',
      items: sampleItems,
      truncated: true,
      totalCount: 95,
      omittedCount: 93,
    },
  });
  await flush();
  assert.equal(countPill.textContent, '2 / 95（省略 93）');
  assert.match(statusBar.textContent, /共 95 项.*省略 93 项/);

  // 3) Directory rescan without truncation reverts cleanly to standard count/toast wording.
  env.elements.get('btn-refresh').click();
  const refreshReq2 = env.posted.filter((m) => m.params?.name === 'refresh_inline_files').at(-1);
  reply(env, refreshReq2.id, {
    structuredContent: {
      mode: 'directory',
      sourceDir: 'D:\\big',
      items: sampleItems,
    },
  });
  await flush();
  assert.equal(countPill.textContent, '共 2 个');
  assert.equal(countPill.title, '');
  assert.equal(statusBar.textContent, '已重新扫描目录（共 2 项）');

  // 4) List mode with omittedCount (no totalCount) displays omitted count clearly.
  emitToolResult(env, {
    title: '批量文件',
    sourceMode: 'list',
    items: sampleItems,
    truncated: true,
    omittedCount: 5,
  });
  assert.equal(countPill.textContent, '共 2 个（省略 5）');
  assert.match(countPill.title, /另省略 5 项/);
});

test('inline card keeps bootstrap recovery when tool-result lacks structuredContent, guards CSS-hidden focus, badges broken symlinks, and formats UNC markdown links', async () => {
  const { env, timers } = createTimedPageSandbox('inline');

  // P1-4: formatMarkdownLink fallback formats standard & extended UNC paths with two slashes (not four).
  const { formatMarkdownLink, focusIfAvailable } = env.sandbox.window.WinExplorerUtils;
  assert.equal(
    formatMarkdownLink({ path: '\\\\nas-server\\team share\\report (1).md' }),
    '[report (1).md](file://nas-server/team%20share/report%20%281%29.md)'
  );
  assert.equal(
    formatMarkdownLink({ path: '\\\\?\\UNC\\nas-server\\share\\a.txt' }),
    '[a.txt](file://nas-server/share/a.txt)'
  );
  assert.equal(
    formatMarkdownLink({ path: '\\\\?\\D:\\repo\\a.txt' }),
    '[a.txt](file:///D:/repo/a.txt)'
  );

  // P0-4: tool-result without structuredContent must NOT cancel bootstrap recovery.
  answerInitialize(env, { updateModelContext: {} }, { theme: 'dark' });
  await flush();
  env.emitWindowMessage({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-input',
    params: { arguments: { paths: ['D:\\repo\\broken.lnk', 'D:\\repo\\ok.txt'], title: '恢复卡片' } },
  });
  emitToolResultParams(env, { content: [{ type: 'text', text: 'text-only replay' }] });
  const recoveryTimer = timers.find((t) => t.ms === 2500 && !t.cleared);
  assert.ok(recoveryTimer, 'missing structuredContent must keep bootstrap recovery scheduled');

  recoveryTimer.fn();
  const recoveryReq = env.posted.find((m) => m.params?.name === 'show_files_inline');
  assert.ok(recoveryReq, 'bootstrap recovery should invoke show_files_inline');
  reply(env, recoveryReq.id, {
    structuredContent: {
      title: '恢复卡片',
      sourceDir: 'D:\\repo',
      items: [
        {
          name: 'broken.lnk',
          path: 'D:\\repo\\broken.lnk',
          exists: true,
          isBrokenLink: true,
          isDirectory: false,
          ext: '.lnk',
        },
        {
          name: 'ok.txt',
          path: 'D:\\repo\\ok.txt',
          exists: true,
          isDirectory: false,
          size: 42,
          ext: '.txt',
          fileUri: 'file:///D:/repo/ok.txt',
        },
      ],
    },
  });
  await flush();

  const listEl = env.elements.get('list');
  const rows = listEl.querySelectorAll('.row');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].querySelector('.missing-tag')?.textContent, '失效链接');

  // P1-5: Arrow selection sets aria-current="true" on active row only.
  env.emitWindowEvent('keydown', { key: 'ArrowDown' });
  assert.equal(rows[0].getAttribute('aria-current'), 'true');
  assert.equal(rows[1].getAttribute('aria-current'), null);
  env.emitWindowEvent('keydown', { key: 'ArrowDown' });
  assert.equal(rows[0].getAttribute('aria-current'), null);
  assert.equal(rows[1].getAttribute('aria-current'), 'true');

  // P1-3: All scoped header buttons keep visible text as a contiguous substring of accessible name in checked state too.
  let metaAPrevented = false;
  env.emitWindowEvent('keydown', { key: 'a', metaKey: true, preventDefault() { metaAPrevented = true; } });
  assert.equal(metaAPrevented, false, 'Meta+A alone must not trigger Ctrl+A');
  assert.equal(rows.every((r) => !r.querySelector('.row-check')?.checked), true);
  env.emitWindowEvent('keydown', { key: 'a', ctrlKey: true });
  for (const id of ['btn-attach-all', 'btn-copy-files', 'btn-copy-all']) {
    const btn = env.elements.get(id);
    const visibleOnly = btn.children
      .filter((ch) => !ch.classList?.contains('hdr-btn-scope'))
      .map((ch) => ch.textContent)
      .join('');
    assert.ok(
      visibleOnly && btn.textContent.includes(visibleOnly),
      `${id} visible "${visibleOnly}" must be a contiguous substring of "${btn.textContent}"`
    );
  }

  // P0-3: focusIfAvailable returns false when element fails checkVisibility (CSS visibility:hidden / @container display:none).
  const hiddenBtn = env.sandbox.document.createElement('button');
  hiddenBtn.checkVisibility = () => false;
  assert.equal(focusIfAvailable(hiddenBtn), false);
  assert.notEqual(env.sandbox.document.activeElement, hiddenBtn);

  // When all row action buttons become CSS-hidden (e.g., Ctrl+A multi-select), render() falls back to row checkbox or list instead of body.
  env.emitWindowEvent('keydown', { key: 'a', ctrlKey: true }); // uncheck all
  const freshRows = listEl.querySelectorAll('.row');
  const revealBtn = freshRows[1].querySelector('.actions button');
  revealBtn.focus();
  assert.strictEqual(env.sandbox.document.activeElement, revealBtn);
  const origCreate = env.sandbox.document.createElement;
  env.sandbox.document.createElement = (tag) => {
    const node = origCreate(tag);
    if (String(tag).toLowerCase() === 'button') {
      node.checkVisibility = () => !node.dataset?.rowAction;
    }
    return node;
  };
  try {
    env.emitWindowEvent('keydown', { key: 'a', ctrlKey: true });
  } finally {
    env.sandbox.document.createElement = origCreate;
  }
  assert.notEqual(env.sandbox.document.activeElement, env.sandbox.document.body);
  assert.equal(
    env.sandbox.document.activeElement.classList.contains('row-check') || env.sandbox.document.activeElement === listEl,
    true,
    'focus should fall back to visible row checkbox or list container when .actions is CSS-hidden'
  );
});

test('inline UX polish: single-file label denoise, persistent filter-indicator & collapse-chevron nodes, Ctrl+F focus, empty reset, and slow-refresh aria-busy', async () => {
  const { env, timers } = createTimedPageSandbox('inline');

  answerInitialize(env, { updateModelContext: {} });
  await flush();

  // 1) Single-file and multi-file cards omit redundant "（全部）" scope suffix.
  emitToolResult(env, {
    title: '单文件',
    items: [{ name: 'only.ts', path: 'D:\\repo\\only.ts', exists: true, size: 12, ext: '.ts' }],
  });
  assert.equal(env.elements.get('btn-attach-all').textContent, '引用到对话');
  assert.equal(env.elements.get('btn-copy-all').textContent, '复制路径');

  // 2) Multi-file card with >maxVisible items & statuses preserves .collapse-chevron and .filter-indicator DOM nodes across updates.
  const manyItems = Array.from({ length: 10 }, (_, i) => ({
    name: `file-${i}.ts`,
    path: `D:\\repo\\file-${i}.ts`,
    exists: true,
    size: 100 + i,
    ext: '.ts',
    status: i % 2 === 0 ? { key: 'added', label: '新增' } : { key: 'modified', label: '修改' },
  }));
  emitToolResult(env, { title: '多文件', maxVisible: 5, items: manyItems });
  assert.equal(env.elements.get('btn-copy-all').textContent, '复制路径');

  const collapseBar = env.elements.get('collapse-bar');
  const chevBefore = collapseBar.querySelector('.collapse-chevron');
  assert.ok(chevBefore);
  collapseBar.click();
  const chevAfter = collapseBar.querySelector('.collapse-chevron');
  assert.strictEqual(chevAfter, chevBefore, '.collapse-chevron must stay mounted so rotation transitions cleanly');
  assert.equal(collapseBar.getAttribute('aria-expanded'), 'true');

  const statusFilters = env.elements.get('status-filters');
  const indicatorBefore = statusFilters.querySelector('.filter-indicator');
  assert.ok(indicatorBefore);
  const addedChip = Array.from(statusFilters.querySelectorAll('.filter-chip')).find((c) =>
    c.textContent.includes('新增')
  );
  assert.ok(addedChip);
  addedChip.click();
  const indicatorAfter = statusFilters.querySelector('.filter-indicator');
  assert.strictEqual(indicatorAfter, indicatorBefore, '.filter-indicator must stay mounted so slide transitions cleanly');

  // 3) Ctrl+F focuses filter input (while Ctrl+Shift+F is left untouched); unmatched filter offers reset button that restores items.
  const filterInput = env.elements.get('filter-input');
  let shiftFPrevented = false;
  env.emitWindowEvent('keydown', { key: 'f', ctrlKey: true, shiftKey: true, target: env.elements.get('list'), preventDefault() { shiftFPrevented = true; } });
  assert.equal(shiftFPrevented, false, 'Ctrl+Shift+F must not be hijacked');
  let metaFPrevented = false;
  env.emitWindowEvent('keydown', { key: 'f', metaKey: true, target: env.elements.get('list'), preventDefault() { metaFPrevented = true; } });
  assert.equal(metaFPrevented, false, 'Meta+F alone must not trigger Ctrl+F');
  assert.notStrictEqual(env.sandbox.document.activeElement, filterInput);
  env.emitWindowEvent('keydown', { key: 'f', ctrlKey: true, target: env.elements.get('list') });
  assert.strictEqual(env.sandbox.document.activeElement, filterInput);

  filterInput.value = 'no-such-file-xyz';
  filterInput.dispatch('input');
  const resetBtn = env.elements.get('list').querySelector('.empty-actions button');
  assert.ok(resetBtn, 'empty filter state must render a reset action button');
  resetBtn.click();
  assert.equal(filterInput.value, '');
  assert.equal(env.elements.get('list').querySelectorAll('.row').length, 10);

  // 4) Slow refresh toggles aria-busy and swaps is-spin-once -> is-spinning at 160ms.
  const listEl = env.elements.get('list');
  const btnRefresh = env.elements.get('btn-refresh');
  btnRefresh.click();
  assert.equal(listEl.getAttribute('aria-busy'), 'true');
  assert.equal(btnRefresh.classList.contains('is-spin-once'), true);
  const slowTimer = timers.findLast((t) => t.ms === 160 && !t.cleared);
  assert.ok(slowTimer);
  slowTimer.fn();
  assert.equal(btnRefresh.classList.contains('is-spin-once'), false);
  assert.equal(btnRefresh.classList.contains('is-spinning'), true);

  const refreshReq = env.posted.filter((m) => m.params?.name === 'refresh_inline_files').at(-1);
  reply(env, refreshReq.id, { structuredContent: { items: manyItems } });
  await flush();
  assert.equal(listEl.getAttribute('aria-busy'), null);
  assert.equal(btnRefresh.classList.contains('is-spinning'), false);
});

test('inline capability race, status filter and refresh preserve user selections', async () => {
  const env = createPageSandbox(getTarget('inline'));
  const items = Array.from({ length: 12 }, (_, index) => ({
    name: 'file-' + index, path: 'D:/repo/file-' + index, exists: true, size: 1,
    location: 'L10-L25', note: 'review', relativePath: 'file-' + index,
    status: index % 2 ? { key: 'added', label: '新增' } : { key: 'modified', label: '修改' },
  }));
  emitToolResult(env, { items, sourceDir: 'D:/repo', maxVisible: 5 });
  reply(env, env.posted[0].id, { hostCapabilities: { updateModelContext: {} } });
  await flush();
  const el = (id) => env.elements.get(id);
  assert.equal(el('btn-attach-all').style.display, 'inline-flex');
  el('collapse-bar').click();
  const filterBtns = el('status-filters').querySelectorAll('button');
  assert.equal(filterBtns[0].textContent, '全部 (12)');
  const modified = filterBtns.find((b) => b.textContent.includes('修改'));
  assert.match(modified.textContent, /6/);
  modified.click();
  assert.equal(el('list').querySelectorAll('.row').length, 6);
  el('status-filters').querySelectorAll('button')[0].click();
  assert.equal(el('list').querySelectorAll('.row').length, 12);
  el('status-filters').querySelectorAll('button').find((b) => b.textContent.includes('修改')).click();
  assert.equal(el('list').querySelectorAll('.row').length, 6);
  el('filter-input').value = 'file-0';
  el('filter-input').dispatch('input');
  el('btn-attach-all').click();
  const attachReq = env.posted.find((m) => m.method === 'ui/update-model-context');
  assert.ok(attachReq.params.content[0].text.includes('file-0'));
  reply(env, attachReq.id, {});
  await flush();
  el('btn-refresh').click();
  const refresh = env.posted.find((m) => m.params?.name === 'refresh_inline_files');
  assert.equal(refresh.params.arguments.paths.length, 12);
  reply(env, refresh.id, { structuredContent: { items: items.map(({ path }) => ({ path, exists: false, size: 0 })) } });
  await flush();
  assert.equal(el('list').querySelectorAll('.row').length, 1);
  assert.match(el('list').querySelector('.sub').textContent, /L10-L25/);
  assert.match(el('list').querySelector('.sub').textContent, /review/);
  assert.equal(el('list').querySelector('.attached-tag'), null);
  assert.equal(el('list').querySelector('.missing-tag').textContent, '不存在');
  assert.equal(el('count-pill').textContent, '1 / 12');

  // Single uniform status across all items hides redundant status filter strip.
  emitToolResult(env, {
    items: Array.from({ length: 10 }, (_, index) => ({
      name: 'same-' + index, path: 'D:/repo/same-' + index, exists: true, size: 1,
      status: { key: 'modified', label: '修改' },
    })),
    maxVisible: 10,
  });
  assert.equal(el('status-filters').style.display, 'none');
});

test('inline card preserves user state on identical onToolResult replay and resets on a new payload', async () => {
  const env = createPageSandbox(getTarget('inline'));
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const makeItems = () =>
    Array.from({ length: 7 }, (_, i) => ({
      name: `mod-${i}.js`,
      path: `D:\\repo\\mod-${i}.js`,
      exists: true,
      size: 120 + i,
      ext: '.js',
      status: { key: 'modified', label: '修改' },
      git: { added: 2, deleted: 1, binary: false },
    }));
  const payload = {
    title: 'Git 重放保态',
    sourceMode: 'git',
    git: { root: 'D:\\repo', scope: 'D:\\repo' },
    maxVisible: 5,
    items: makeItems(),
  };
  emitToolResult(env, payload);

  const el = (id) => env.elements.get(id);
  // Expand list, check mod-0.js, open its diff, and apply filter.
  el('collapse-bar').click();
  el('list').querySelector('.row-check').dispatch('change');
  el('list').querySelector('.mini-btn.diff').click();
  const diffReq = env.posted.filter((m) => m.params?.name === 'get_git_diff').at(-1);
  reply(env, diffReq.id, {
    structuredContent: {
      sections: [{
        label: '未暂存',
        added: 2,
        deleted: 1,
        binary: false,
        hunks: [{ header: '@@ -1 +1 @@', lines: [{ t: '+', o: null, n: 1, s: 'kept()' }] }],
      }],
    },
  });
  await flush();

  env.emitWindowEvent('keydown', { key: 'f', ctrlKey: true, target: el('list') });
  el('filter-input').value = 'mod-0';
  el('filter-input').dispatch('input');
  assert.equal(el('list').querySelectorAll('.row').length, 1);
  assert.equal(el('list').querySelector('.row-check').checked, true);
  assert.ok(el('list').querySelector('.diff-panel'));

  // Replaying an identical payload must keep expand, check, filter, and open diff intact.
  const diffCallsBeforeReplay = env.posted.filter((m) => m.params?.name === 'get_git_diff').length;
  emitToolResult(env, { ...payload, items: makeItems() });
  assert.equal(el('collapse-bar').getAttribute('aria-expanded'), 'true');
  assert.equal(el('filter-input').value, 'mod-0');
  assert.equal(el('list').querySelectorAll('.row').length, 1);
  assert.equal(el('list').querySelector('.row-check').checked, true);
  assert.ok(el('list').querySelector('.diff-panel'));
  assert.match(el('list').querySelector('.diff-panel').textContent, /kept\(\)/);
  assert.equal(env.posted.filter((m) => m.params?.name === 'get_git_diff').length, diffCallsBeforeReplay);

  // Receiving a genuinely different item set resets stale filter, checks, and diffs cleanly.
  emitToolResult(env, {
    title: '新文件列表',
    sourceMode: 'git',
    git: { root: 'D:\\repo', scope: 'D:\\repo' },
    maxVisible: 5,
    items: [
      { name: 'fresh-a.js', path: 'D:\\repo\\fresh-a.js', exists: true, size: 50, ext: '.js', status: { key: 'added', label: '新增' }, git: { added: 5, deleted: 0, binary: false } },
      { name: 'fresh-b.js', path: 'D:\\repo\\fresh-b.js', exists: true, size: 60, ext: '.js', status: { key: 'modified', label: '修改' }, git: { added: 1, deleted: 1, binary: false } },
    ],
  });
  assert.equal(el('filter-input').value, '');
  assert.equal(el('list').querySelectorAll('.row').length, 2);
  assert.equal(el('list').querySelectorAll('.row').some((r) => r.querySelector('.row-check').checked), false);
  assert.equal(el('list').querySelector('.diff-panel'), null);
  assert.equal(el('count-pill').textContent, '共 2 个');
});

test('inline card auto-resets stale statusFilter to all after refresh removes that status', async () => {
  const env = createPageSandbox(getTarget('inline'));
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const addedItem = {
    name: 'new.js',
    path: 'D:\\repo\\new.js',
    exists: true,
    size: 40,
    ext: '.js',
    status: { key: 'added', label: '新增' },
    git: { added: 4, deleted: 0, binary: false },
  };
  const modItemA = {
    name: 'mod-a.js',
    path: 'D:\\repo\\mod-a.js',
    exists: true,
    size: 80,
    ext: '.js',
    status: { key: 'modified', label: '修改' },
    git: { added: 2, deleted: 1, binary: false },
  };
  const modItemB = {
    name: 'mod-b.js',
    path: 'D:\\repo\\mod-b.js',
    exists: true,
    size: 90,
    ext: '.js',
    status: { key: 'modified', label: '修改' },
    git: { added: 1, deleted: 1, binary: false },
  };
  const delItem = {
    name: 'old.js',
    path: 'D:\\repo\\old.js',
    exists: false,
    size: 0,
    ext: '.js',
    status: { key: 'deleted', label: '删除' },
    git: { added: 0, deleted: 5, binary: false },
  };

  emitToolResult(env, {
    title: '状态筛选自动复位',
    sourceMode: 'git',
    git: { root: 'D:\\repo', scope: 'D:\\repo' },
    maxVisible: 10,
    items: [addedItem, modItemA, modItemB],
  });

  const el = (id) => env.elements.get(id);
  // Case 1: filter to "新增", then refresh returns only "修改" items (chip strip hides completely).
  const addedChip1 = el('status-filters').querySelectorAll('button').find((b) => b.textContent.includes('新增'));
  assert.ok(addedChip1);
  addedChip1.click();
  assert.equal(el('list').querySelectorAll('.row').length, 1);

  el('btn-refresh').click();
  const req1 = env.posted.filter((m) => m.params?.name === 'refresh_inline_files').at(-1);
  reply(env, req1.id, { structuredContent: { mode: 'git', items: [modItemA, modItemB] } });
  await flush();

  assert.equal(el('status-filters').style.display, 'none');
  assert.equal(el('list').querySelectorAll('.row').length, 2, 'must show all modified rows instead of dead empty list');
  assert.equal(el('count-pill').textContent, '共 2 个');

  // Case 2: multi-status strip stays visible after refresh, but selected "新增" status drops to 0.
  emitToolResult(env, {
    title: '状态筛选多态复位',
    sourceMode: 'git',
    git: { root: 'D:\\repo', scope: 'D:\\repo' },
    maxVisible: 10,
    items: [addedItem, modItemA, delItem],
  });
  const addedChip2 = el('status-filters').querySelectorAll('button').find((b) => b.textContent.includes('新增'));
  addedChip2.click();
  assert.equal(el('list').querySelectorAll('.row').length, 1);

  el('btn-refresh').click();
  const req2 = env.posted.filter((m) => m.params?.name === 'refresh_inline_files').at(-1);
  reply(env, req2.id, { structuredContent: { mode: 'git', items: [modItemA, delItem] } });
  await flush();

  assert.equal(el('status-filters').style.display, 'flex');
  const allChip = el('status-filters').querySelectorAll('button')[0];
  assert.equal(allChip.getAttribute('aria-pressed'), 'true');
  assert.equal(el('list').querySelectorAll('.row').length, 2);
});

test('inline card groups multi-directory files with collapsible tree, tri-state group checks, git sums, and G shortcut', async () => {
  const env = createPageSandbox(getTarget('inline'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  // Single-directory payload hides the group toggle button.
  emitToolResult(env, {
    title: 'Single dir',
    sourceDir: 'D:\\repo',
    maxVisible: 5,
    items: [
      { name: 'a.js', path: 'D:\\repo\\a.js', relativePath: 'a.js', exists: true, isDirectory: false, size: 10 },
      { name: 'b.js', path: 'D:\\repo\\b.js', relativePath: 'b.js', exists: true, isDirectory: false, size: 20 },
    ],
  });
  assert.equal(el('btn-group-dir').style.display, 'none');

  // Multi-directory collapsed payload shows group toggle; clicking it auto-expands and groups by directory.
  const multiItems = [
    { name: 'README.md', path: 'D:\\repo\\README.md', relativePath: 'README.md', exists: true, isDirectory: false, size: 50, git: { added: 3, deleted: 1 } },
    { name: 'index.mjs', path: 'D:\\repo\\server\\index.mjs', relativePath: 'server\\index.mjs', exists: true, isDirectory: false, size: 120, git: { added: 10, deleted: 2 } },
    { name: 'media.mjs', path: 'D:\\repo\\server\\media.mjs', relativePath: 'server\\media.mjs', exists: true, isDirectory: false, size: 220, note: '新增路由', git: { added: 25, deleted: 4 } },
    { name: 'render.js', path: 'D:\\repo\\ui\\inline\\render.js', relativePath: 'ui\\inline\\render.js', exists: true, isDirectory: false, size: 300, location: 'L42', git: { added: 8, deleted: 0 } },
    { name: 'events.js', path: 'D:\\repo\\ui\\inline\\events.js', relativePath: 'ui\\inline\\events.js', exists: true, isDirectory: false, size: 180 },
    { name: 'state.js', path: 'D:\\repo\\ui\\inline\\state.js', relativePath: 'ui\\inline\\state.js', exists: true, isDirectory: false, size: 190 },
  ];
  emitToolResult(env, {
    title: 'Multi dir',
    sourceDir: 'D:\\repo',
    sourceMode: 'git',
    git: { root: 'D:\\repo', scope: 'D:\\repo', branch: 'main' },
    maxVisible: 5,
    items: multiItems,
  });

  const btnGroup = el('btn-group-dir');
  assert.equal(btnGroup.style.display, 'inline-flex');
  assert.equal(btnGroup.getAttribute('aria-pressed'), 'false');
  assert.equal(el('list').querySelectorAll('.row').length, 5, 'starts collapsed to maxVisible=5');

  btnGroup.click();
  assert.equal(btnGroup.getAttribute('aria-pressed'), 'true');
  const groups = el('list').querySelectorAll('.dir-group');
  assert.equal(groups.length, 3);
  assert.deepEqual(
    groups.map((g) => g.querySelector('.dir-group-name')?.textContent),
    ['根目录', 'server/', 'ui/inline/']
  );
  assert.deepEqual(
    groups.map((g) => g.querySelector('.dir-group-count')?.textContent),
    ['1', '2', '3']
  );
  // Server group aggregates git +35 -6.
  assert.equal(groups[1].querySelector('.dir-group-git .add')?.textContent, '+35');
  assert.equal(groups[1].querySelector('.dir-group-git .del')?.textContent, '−6');
  // Grouped row omits redundant directory prefix when no note/location exists, and keeps note/location when present.
  const serverRows = groups[1].querySelectorAll('.row');
  assert.equal(serverRows[0].querySelector('.sub'), null);
  assert.equal(serverRows[1].querySelector('.sub')?.textContent, '新增路由');
  assert.equal(groups[2].querySelectorAll('.row')[0].querySelector('.sub')?.textContent, ':L42');

  // Tri-state group checkbox: check 1 of 2 items in server/ -> indeterminate; click group checkbox -> checks all; click again -> clears.
  const serverGroupCheck = groups[1].querySelector('.group-check');
  serverRows[0].querySelector('.row-check').dispatch('change');
  assert.equal(serverGroupCheck.checked, false);
  assert.equal(serverGroupCheck.indeterminate, true);
  assert.equal(el('count-pill').textContent, '已选 1 / 6');

  serverGroupCheck.dispatch('change');
  assert.equal(serverGroupCheck.checked, true);
  assert.equal(serverGroupCheck.indeterminate, false);
  assert.equal(el('count-pill').textContent, '已选 2 / 6');

  serverGroupCheck.dispatch('change');
  assert.equal(serverGroupCheck.checked, false);
  assert.equal(serverGroupCheck.indeterminate, false);
  assert.equal(el('count-pill').textContent, '共 6 个');

  // Collapse server/ group -> hides its rows and ArrowDown skips straight from README.md to ui/inline/render.js.
  const serverToggle = groups[1].querySelector('.dir-group-toggle');
  serverToggle.click();
  const updatedGroups = el('list').querySelectorAll('.dir-group');
  assert.equal(updatedGroups[1].classList.contains('is-collapsed'), true);
  assert.equal(updatedGroups[1].querySelector('.dir-group-toggle')?.getAttribute('aria-expanded'), 'false');
  assert.equal(el('list').querySelectorAll('.row').length, 4);

  env.emitWindowEvent('keydown', { key: 'ArrowDown', target: el('list'), preventDefault() {} });
  assert.equal(el('list').querySelector('.row.selected')?.dataset.path, 'D:\\repo\\README.md');
  env.emitWindowEvent('keydown', { key: 'ArrowDown', target: el('list'), preventDefault() {} });
  assert.equal(el('list').querySelector('.row.selected')?.dataset.path, 'D:\\repo\\ui\\inline\\render.js');

  // Keyboard G toggles back to flat list with status notice.
  env.emitWindowEvent('keydown', { key: 'g', target: el('list'), preventDefault() {} });
  assert.equal(btnGroup.getAttribute('aria-pressed'), 'false');
  assert.equal(el('list').querySelectorAll('.dir-group').length, 0);
  assert.equal(el('list').querySelectorAll('.row').length, 6);
  assert.match(el('status-bar').textContent, /平铺列表/);

  // Hidden diff inside a collapsed directory group must NOT swallow Escape or trigger immediate get_git_diff on refresh.
  btnGroup.click();
  const srvGroupForDiff = el('list').querySelectorAll('.dir-group').find((g) => g.dataset.groupKey === 'server');
  srvGroupForDiff.querySelector('.dir-group-toggle').click(); // expand server/
  const srvFirstRow = el('list').querySelectorAll('.dir-group').find((g) => g.dataset.groupKey === 'server').querySelector('.row');
  srvFirstRow.querySelector('button.diffstat').click();
  const openDiffReq = env.posted.filter((m) => m.params?.name === 'get_git_diff').at(-1);
  assert.equal(openDiffReq?.params?.arguments?.path, 'D:\\repo\\server\\index.mjs');
  reply(env, openDiffReq.id, {
    structuredContent: {
      sections: [{ label: '未暂存', added: 1, deleted: 0, binary: false, hunks: [{ header: '@@ -1 +1 @@', lines: [{ t: '+', o: null, n: 1, s: 'ok' }] }] }],
    },
  });
  await flush();
  assert.ok(el('list').querySelector('.diff-panel'));

  // Collapse server/ group so its diff is hidden, then set a filter query and press Escape -> clears filter instead of closing hidden diff.
  el('list').querySelectorAll('.dir-group').find((g) => g.dataset.groupKey === 'server').querySelector('.dir-group-toggle').click();
  assert.equal(el('list').querySelector('.diff-panel'), null);
  el('filter-input').value = 'README';
  el('filter-input').dispatch('input');
  env.emitWindowEvent('keydown', { key: 'Escape', target: el('list'), preventDefault() {} });
  assert.equal(el('filter-input').value, '', 'Escape must clear active filter instead of targeting diff hidden in collapsed group');

  // Refresh while server/ is collapsed defers get_git_diff until the group is expanded again.
  const diffCountBeforeRefresh = env.posted.filter((m) => m.params?.name === 'get_git_diff').length;
  el('btn-refresh').click();
  const refreshReq = env.posted.filter((m) => m.params?.name === 'refresh_inline_files').at(-1);
  reply(env, refreshReq.id, { structuredContent: { mode: 'git', items: multiItems } });
  await flush();
  assert.equal(env.posted.filter((m) => m.params?.name === 'get_git_diff').length, diffCountBeforeRefresh, 'hidden collapsed-group diff must stay stale until revealed');

  el('list').querySelectorAll('.dir-group').find((g) => g.dataset.groupKey === 'server').querySelector('.dir-group-toggle').click();
  assert.equal(env.posted.filter((m) => m.params?.name === 'get_git_diff').length, diffCountBeforeRefresh + 1, 'expanding collapsed group reloads stale diff');
});

test('inline card renders git meta pill, clickable source dir bar, persisted groupByDir, toggle-all-diffs, and batch new chat', async () => {
  const env = createPageSandbox(getTarget('inline'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {}, message: {} });
  await flush();

  const items = [
    { name: 'a.js', path: 'D:\\work\\proj\\src\\a.js', relativePath: 'src\\a.js', exists: true, size: 100, ext: '.js', git: { added: 2, deleted: 1 } },
    { name: 'b.js', path: 'D:\\work\\proj\\src\\b.js', relativePath: 'src\\b.js', exists: true, size: 110, ext: '.js', git: { added: 3, deleted: 0 } },
    { name: 'c.js', path: 'D:\\work\\proj\\lib\\c.js', relativePath: 'lib\\c.js', exists: true, size: 120, ext: '.js', git: { added: 1, deleted: 2 } },
    { name: 'd.js', path: 'D:\\work\\proj\\lib\\d.js', relativePath: 'lib\\d.js', exists: true, size: 130, ext: '.js', git: { added: 4, deleted: 1 } },
    { name: 'e.js', path: 'D:\\work\\proj\\lib\\e.js', relativePath: 'lib\\e.js', exists: true, size: 140, ext: '.js' },
  ];
  emitToolResult(env, {
    title: 'Git 改动：proj',
    sourceDir: 'D:\\work\\proj',
    sourceMode: 'git',
    groupByDir: true,
    maxVisible: 3,
    git: {
      root: 'D:\\work\\proj',
      scope: 'D:\\work\\proj',
      branch: '(detached)',
      oid: 'abcdef1234567890',
      ahead: 3,
      behind: 1,
    },
    items,
  });

  // 1) #git-meta-pill shows @shortOid, ↑ahead, ↓behind.
  const gitMeta = el('git-meta-pill');
  assert.equal(gitMeta.style.display, 'inline-flex');
  assert.match(gitMeta.textContent, /@abcdef1/);
  assert.match(gitMeta.textContent, /↑3/);
  assert.match(gitMeta.textContent, /↓1/);

  // 2) #source-dir-bar displays sourceDir and opens folder on click.
  const sourceDirBar = el('source-dir-bar');
  assert.equal(sourceDirBar.style.display, 'flex');
  assert.equal(sourceDirBar.title, 'D:\\work\\proj');
  assert.equal(sourceDirBar.textContent, 'D:\\work\\proj');
  sourceDirBar.click();
  const openDirReq = env.posted.filter((m) => m.params?.name === 'open_folder_in_explorer').at(-1);
  assert.equal(openDirReq?.params?.arguments?.path, 'D:\\work\\proj');
  reply(env, openDirReq.id, { structuredContent: { ok: true } });

  // 3) Persisted groupByDir: true groups visible items WITHOUT auto-expanding past maxVisible=3.
  const btnGroup = el('btn-group-dir');
  assert.equal(btnGroup.getAttribute('aria-pressed'), 'true');
  assert.equal(el('list').querySelectorAll('.dir-group').length, 2);
  assert.equal(el('list').querySelectorAll('.row').length, 3, 'persisted groupByDir must keep collapsed cap');

  // Manual toggle persists groupByDir via update_browser_prefs (and turning on auto-expands).
  btnGroup.click();
  assert.equal(btnGroup.getAttribute('aria-pressed'), 'false');
  let prefReq = env.posted.filter((m) => m.params?.name === 'update_browser_prefs').at(-1);
  assert.equal(prefReq?.params?.arguments?.groupByDir, false);
  reply(env, prefReq.id, { structuredContent: { ok: true } });
  await flush();

  btnGroup.click();
  assert.equal(btnGroup.getAttribute('aria-pressed'), 'true');
  assert.equal(el('list').querySelectorAll('.row').length, 5, 'manual group toggle expands full list');
  prefReq = env.posted.filter((m) => m.params?.name === 'update_browser_prefs').at(-1);
  assert.equal(prefReq?.params?.arguments?.groupByDir, true);
  reply(env, prefReq.id, { structuredContent: { ok: true } });
  await flush();

  // 4) #btn-toggle-all-diffs expands all visible diffable items (4) and collapses them in one click.
  const btnToggleAll = el('btn-toggle-all-diffs');
  assert.equal(btnToggleAll.style.display, 'inline-flex');
  assert.equal(btnToggleAll.textContent, '展开差异');
  const diffsBefore = env.posted.filter((m) => m.params?.name === 'get_git_diff').length;
  btnToggleAll.click();
  const openedReqs = env.posted.filter((m) => m.params?.name === 'get_git_diff').slice(diffsBefore);
  assert.equal(openedReqs.length, 4);
  for (const r of openedReqs) reply(env, r.id, { structuredContent: { sections: [] } });
  await flush();
  assert.equal(btnToggleAll.textContent, '收起差异');
  assert.equal(btnToggleAll.getAttribute('aria-pressed'), 'true');
  assert.equal(el('list').querySelectorAll('.diff-panel').length, 4);

  btnToggleAll.click();
  assert.equal(el('list').querySelectorAll('.diff-panel').length, 0);
  assert.equal(btnToggleAll.textContent, '展开差异');
  assert.equal(btnToggleAll.getAttribute('aria-pressed'), 'false');

  // 5) #btn-chat-selected shows when >= 2 visible rows are checked and caps.message is true, then starts batch chat.
  const btnChat = el('btn-chat-selected');
  assert.equal(btnChat.style.display, 'none');
  const rows = el('list').querySelectorAll('.row');
  rows[0].querySelector('.row-check').checked = true;
  rows[0].querySelector('.row-check').dispatch('change');
  assert.equal(btnChat.style.display, 'none', '1 checked item must not show batch chat button');
  rows[1].querySelector('.row-check').checked = true;
  rows[1].querySelector('.row-check').dispatch('change');
  assert.equal(btnChat.style.display, 'inline-flex');
  assert.equal(btnChat.textContent, '新开对话');

  btnChat.click();
  const msgReq = env.posted.filter((m) => m.method === 'ui/message').at(-1);
  assert.ok(msgReq, 'clicking #btn-chat-selected must send ui/message');
  assert.equal(msgReq.params?._meta?.['com.google.antigravity/message']?.target, 'new');
  assert.ok(msgReq.params.content[0].text.includes('a.js'));
  assert.ok(msgReq.params.content[0].text.includes('b.js'));

  // 6) #btn-toggle-all-diffs caps batch expansion at 10 items, and empty git meta hides #git-meta-pill.
  // Answer background preloaded list_git_commits so all 8 RPC concurrency slots are free for batch diff test.
  for (const commitReq of env.posted.filter((m) => m.params?.name === 'list_git_commits')) {
    reply(env, commitReq.id, { structuredContent: { commits: [] } });
  }
  await flush();
  const twelveItems = Array.from({ length: 12 }, (_, i) => ({
    name: `m-${i}.js`,
    path: `D:\\work\\proj\\m-${i}.js`,
    exists: true,
    size: 50,
    ext: '.js',
    git: { added: 1, deleted: 0, binary: false },
  }));
  emitToolResult(env, {
    title: '12 差异上限',
    sourceDir: 'D:\\work\\proj',
    sourceMode: 'git',
    maxVisible: 12,
    git: { root: 'D:\\work\\proj', scope: 'D:\\work\\proj', branch: 'main', oid: '1234567', ahead: 0, behind: 0 },
    items: twelveItems,
  });
  assert.equal(el('git-meta-pill').style.display, 'none', 'non-detached HEAD with 0 ahead/behind hides #git-meta-pill');
  const diffsBeforeCap = env.posted.filter((m) => m.params?.name === 'get_git_diff').length;
  el('btn-toggle-all-diffs').click();
  assert.equal(el('list').querySelectorAll('.diff-panel').length, 10, 'expand-all diffs must cap open panels at 10');
  const firstWave = env.posted.filter((m) => m.params?.name === 'get_git_diff').slice(diffsBeforeCap);
  assert.equal(firstWave.length, 8, 'RPC concurrency limiter dispatches first 8 immediately');
  reply(env, firstWave[0].id, { structuredContent: { sections: [] } });
  reply(env, firstWave[1].id, { structuredContent: { sections: [] } });
  await flush();
  const cappedReqs = env.posted.filter((m) => m.params?.name === 'get_git_diff').slice(diffsBeforeCap);
  assert.equal(cappedReqs.length, 10, 'expand-all diffs must cap total queued requests at 10 (never 12)');
});

test('inline header overflow menu, #btn-chat-selected existingUnique guard, 0-item filter clear, empty rescan busy state, and concise row.title', async () => {
  const env = createPageSandbox(getTarget('inline'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {}, message: {} });
  await flush();

  emitToolResult(env, {
    title: '工具栏瘦身测试',
    sourceDir: 'D:\\repo',
    sourceMode: 'directory',
    sourceDirectory: 'D:\\repo',
    maxVisible: 10,
    items: [
      { name: 'a.ts', path: 'D:\\repo\\src\\a.ts', relativePath: 'src/a.ts', exists: true, size: 100, ext: '.ts', mtimeMs: 1700000000000 },
      { name: 'a.ts', path: 'D:\\repo\\src\\a.ts', relativePath: 'src/a.ts', exists: true, size: 100, ext: '.ts', location: 'L10' },
      { name: 'gone.ts', path: 'D:\\repo\\docs\\gone.ts', relativePath: 'docs/gone.ts', exists: false, size: 0, ext: '.ts' },
      { name: 'b.ts', path: 'D:\\repo\\docs\\b.ts', relativePath: 'docs/b.ts', exists: true, size: 200, ext: '.ts' },
      { name: 'c.ts', path: 'D:\\repo\\docs\\c.ts', relativePath: 'docs/c.ts', exists: true, size: 50, ext: '.ts' },
      { name: 'd.ts', path: 'D:\\repo\\docs\\d.ts', relativePath: 'docs/d.ts', exists: true, size: 50, ext: '.ts' },
      { name: 'e.ts', path: 'D:\\repo\\docs\\e.ts', relativePath: 'docs/e.ts', exists: true, size: 50, ext: '.ts' },
      { name: 'f.ts', path: 'D:\\repo\\docs\\f.ts', relativePath: 'docs/f.ts', exists: true, size: 50, ext: '.ts' },
      { name: 'g.ts', path: 'D:\\repo\\docs\\g.ts', relativePath: 'docs/g.ts', exists: true, size: 50, ext: '.ts' },
    ],
  });

  // 1) Concise row.title drops repetitive interaction guide boilerplate.
  const firstRow = el('list').querySelectorAll('.row')[0];
  assert.equal(firstRow.title.includes('双击在资源管理器定位'), false);
  assert.equal(firstRow.title.includes('右键更多操作'), false);

  // 2) #btn-open-dir hidden when #source-dir-bar visible; #btn-more-actions opens popover menu & coordinates height.
  assert.equal(el('source-dir-bar').style.display, 'flex');
  assert.equal(el('btn-open-dir').style.display, 'none');
  const btnMore = el('btn-more-actions');
  const moreMenu = el('inline-more-menu');
  assert.equal(btnMore.style.display, 'inline-flex');
  assert.equal(moreMenu.inert, true);

  env.sandbox.window.innerHeight = 90;
  env.elements.get('card').scrollHeight = 90;
  const sizesBefore = env.posted.filter((m) => m.method === 'ui/notifications/size-changed').length;
  btnMore.click();
  assert.equal(moreMenu.classList.contains('open'), true);
  assert.equal(moreMenu.inert, false);
  assert.equal(btnMore.getAttribute('aria-expanded'), 'true');
  assert.ok(env.posted.filter((m) => m.method === 'ui/notifications/size-changed').length > sizesBefore, 'short card expands for more menu');

  // ArrowDown focuses first visible menu item, Escape closes menu and restores focus to #btn-more-actions.
  env.emitWindowEvent('keydown', { key: 'ArrowDown', preventDefault() {} });
  assert.equal(moreMenu.contains(env.sandbox.document.activeElement), true);
  env.emitWindowEvent('keydown', { key: 'Escape', preventDefault() {} });
  assert.equal(moreMenu.classList.contains('open'), false);
  assert.equal(moreMenu.inert, true);
  assert.equal(btnMore.getAttribute('aria-expanded'), 'false');
  assert.strictEqual(env.sandbox.document.activeElement, btnMore);

  // Keyboard click (detail: 0) on #btn-more-actions focuses first visible menu item, and Tab restores focus to trigger before closing.
  btnMore.dispatch('click', { detail: 0, stopPropagation() {} });
  assert.equal(moreMenu.classList.contains('open'), true);
  assert.equal(moreMenu.contains(env.sandbox.document.activeElement), true, 'keyboard click on #btn-more-actions must focus first visible menu item');
  env.emitWindowEvent('keydown', { key: 'Tab', preventDefault() {} });
  assert.equal(moreMenu.classList.contains('open'), false);
  assert.strictEqual(env.sandbox.document.activeElement, btnMore, 'Tab from #inline-more-menu must hand focus back to #btn-more-actions instead of document.body');

  // Activating a menu item that triggers full render() (#btn-group-dir) must not lose focus to document.body.
  btnMore.dispatch('click', { detail: 0, stopPropagation() {} });
  const btnGroupDir = el('btn-group-dir');
  btnGroupDir.focus();
  btnGroupDir.click();
  assert.equal(moreMenu.classList.contains('open'), false);
  assert.strictEqual(env.sandbox.document.activeElement, btnMore, 'clicking #btn-group-dir inside overflow menu must preserve focus on #btn-more-actions');

  // Fallback when showPopover is absent: still opens with .open class and closes on item click.
  const origShowPopover = moreMenu.showPopover;
  moreMenu.showPopover = undefined;
  try {
    btnMore.click();
    assert.equal(moreMenu.classList.contains('open'), true);
    el('btn-copy-all').click();
    assert.equal(moreMenu.classList.contains('open'), false, 'clicking menu item auto-closes overflow menu');
    const copyReq = env.posted.filter((m) => m.params?.name === 'copy_text_to_clipboard').at(-1);
    if (copyReq) reply(env, copyReq.id, { structuredContent: { ok: true } });
    await flush();
  } finally {
    moreMenu.showPopover = origShowPopover;
  }

  // 3) #btn-chat-selected requires existingUniqueCount >= 2 (duplicate bookmarks / missing files don't qualify).
  const rows = () => el('list').querySelectorAll('.row');
  rows()[0].querySelector('.row-check').checked = true;
  rows()[0].querySelector('.row-check').dispatch('change');
  rows()[1].querySelector('.row-check').checked = true;
  rows()[1].querySelector('.row-check').dispatch('change');
  assert.equal(el('btn-chat-selected').style.display, 'none', 'two bookmarks on same file (1 unique path) must hide #btn-chat-selected');
  rows()[2].querySelector('.row-check').checked = true;
  rows()[2].querySelector('.row-check').dispatch('change');
  assert.equal(el('btn-chat-selected').style.display, 'none', 'adding missing file still leaves 1 existing unique file');
  rows()[3].querySelector('.row-check').checked = true;
  rows()[3].querySelector('.row-check').dispatch('change');
  assert.equal(el('btn-chat-selected').style.display, 'inline-flex', '2 existing unique files reveal #btn-chat-selected');

  // 4) refreshFiles returning 0 items clears residual filterQuery and hides #btn-more-actions; empty rescan sets busy state & rescues focus.
  el('filter-input').value = 'a.ts';
  el('filter-input').dispatch('input');
  el('btn-refresh').click();
  const refreshEmptyReq = env.posted.filter((m) => m.params?.name === 'refresh_inline_files').at(-1);
  reply(env, refreshEmptyReq.id, { structuredContent: { mode: 'directory', sourceDir: 'D:\\repo', items: [] } });
  await flush();
  assert.equal(el('filter-input').value, '', '0-item refresh must clear residual filterQuery');
  assert.equal(btnMore.style.display, 'none', '#btn-more-actions must hide when menu has 0 visible items');

  const rescanBtn = el('list').querySelectorAll('button').find((b) => b.textContent === '重新扫描');
  assert.ok(rescanBtn, 'empty directory state must expose 重新扫描 button');
  rescanBtn.focus();
  rescanBtn.click();
  assert.equal(rescanBtn.disabled, true);
  assert.equal(rescanBtn.textContent, '正在扫描…');
  const rescanReq = env.posted.filter((m) => m.params?.name === 'refresh_inline_files').at(-1);
  reply(env, rescanReq.id, {
    structuredContent: {
      mode: 'directory',
      sourceDir: 'D:\\repo',
      items: [{ name: 'fresh.ts', path: 'D:\\repo\\fresh.ts', exists: true, size: 12, ext: '.ts' }],
    },
  });
  await flush();
  assert.equal(el('list').querySelectorAll('.row').length, 1);
  assert.strictEqual(env.sandbox.document.activeElement, el('list'), 'empty rescan completion must rescue lost focus to #list');
});

test('inline async race guard (onToolResult invalidates bootstrap recovery, manual retry works), status-filter focus rescue, and humanized errors', async () => {
  const { env, timers } = createTimedPageSandbox('inline');
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  // Trigger bootstrap recovery timer -> dispatches show_files_inline.
  const recoveryTimer = timers.find((t) => !t.cleared && t.ms === 1200);
  assert.ok(recoveryTimer);
  recoveryTimer.fn();
  const staleBootstrapReq = env.posted.find((m) => m.params?.name === 'show_files_inline');
  assert.ok(staleBootstrapReq);

  // Before bootstrap resolves, host delivers tool-result error with technical noise -> humanized & increments inlineLoadSeq.
  emitToolResultParams(env, {
    isError: true,
    content: [{ type: 'text', text: 'EACCES: permission denied, scandir D:\\secret' }],
  });
  assert.match(el('list').textContent, /权限不足/);
  assert.equal(el('list').textContent.includes('EACCES'), false);

  // Late bootstrap response must be ignored because onToolResult incremented inlineLoadSeq and set receivedInitial.
  reply(env, staleBootstrapReq.id, {
    structuredContent: {
      title: '过期数据',
      items: [{ name: 'stale.ts', path: 'D:\\repo\\stale.ts', exists: true, size: 10, ext: '.ts' }],
    },
  });
  await flush();
  assert.equal(el('list').querySelectorAll('.row').length, 0, 'late bootstrap response must not overwrite onToolResult error state');

  // Manual retry button explicitly bypasses !state.receivedInitial guard and rescues focus to #list.
  const retryBtn = el('list').querySelector('button');
  assert.ok(retryBtn);
  retryBtn.focus();
  retryBtn.click();
  assert.strictEqual(env.sandbox.document.activeElement, el('list'), 'clicking empty retry must rescue focus to #list');
  const retryReq = env.posted.filter((m) => m.params?.name === 'show_files_inline').at(-1);
  assert.notEqual(retryReq.id, staleBootstrapReq.id);
  reply(env, retryReq.id, {
    structuredContent: {
      title: '重试成功',
      sourceDir: 'D:\\repo',
      sourceMode: 'git',
      git: { root: 'D:\\repo', scope: 'D:\\repo', branch: 'main' },
      maxVisible: 10,
      items: [
        { name: 'a.ts', path: 'D:\\repo\\a.ts', exists: true, size: 10, ext: '.ts', status: { key: 'added', label: '新增' } },
        { name: 'b.ts', path: 'D:\\repo\\b.ts', exists: true, size: 10, ext: '.ts', status: { key: 'modified', label: '修改' } },
      ],
    },
  });
  await flush();
  assert.equal(el('list').querySelectorAll('.row').length, 2);

  // Focus a status filter chip, then refresh so only 1 status remains -> chip hides and focus is rescued from body.
  const chips = el('status-filters').querySelectorAll('.filter-chip');
  assert.ok(chips.length >= 2);
  chips[1].focus();
  assert.strictEqual(env.sandbox.document.activeElement, chips[1]);
  el('btn-refresh').click();
  const refreshReq = env.posted.filter((m) => m.params?.name === 'refresh_inline_files').at(-1);
  reply(env, refreshReq.id, {
    structuredContent: {
      mode: 'git',
      git: { root: 'D:\\repo', scope: 'D:\\repo', branch: 'main' },
      items: [
        { name: 'a.ts', path: 'D:\\repo\\a.ts', exists: true, size: 10, ext: '.ts', status: { key: 'added', label: '新增' } },
      ],
    },
  });
  await flush();
  assert.equal(el('status-filters').style.display, 'none');
  assert.notEqual(env.sandbox.document.activeElement, env.sandbox.document.body, 'hiding focused status-filter chip must rescue focus');
});
