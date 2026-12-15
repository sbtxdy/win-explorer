import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserSandbox, createPageSandbox } from './helpers/dom-sandbox.mjs';
import { answerInitialize, createTimedPageSandbox, emitHostContext, emitToolResult, emitToolResultParams, flush, getTarget, reply } from './helpers/ui-host.mjs';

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
  assert.equal(btnCopyFiles.textContent, '复制文件（全部）');
  assert.equal(btnAttachAll.textContent, '引用（全部）');

  // Matching filter updates header button scope text to "筛选" while keeping WCAG 2.5.3 contiguous visible labels.
  filterInput.value = 'file-1';
  filterInput.dispatch('input');
  assert.equal(btnCopyFiles.textContent, '复制文件（筛选）');
  assert.equal(btnAttachAll.textContent, '引用（筛选）');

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
  assert.deepEqual(barBtns, ['定位', '预览', '打开', '终端']);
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

test('inline card restores keyboard focus to status filter chip after re-render', async () => {
  const env = createPageSandbox(getTarget('inline'));
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const items = Array.from({ length: 10 }, (_, i) => ({
    name: `file-${i}.mjs`,
    path: `D:\\repo\\file-${i}.mjs`,
    relativePath: `file-${i}.mjs`,
    exists: true,
    isDirectory: false,
    size: 100,
    ext: '.mjs',
    status: i % 2 === 0 ? { key: 'added', label: '新增' } : { key: 'modified', label: '修改' },
    fileUri: `file:///D:/repo/file-${i}.mjs`,
  }));
  emitToolResult(env, { title: '状态筛选', sourceDir: 'D:\\repo', maxVisible: 10, items });

  const rowIcons = env.elements.get('list').querySelectorAll('.icon');
  assert.equal(rowIcons.length, 10);
  assert.equal(rowIcons.every((icon) => icon.getAttribute('aria-hidden') === 'true'), true);

  const filters = env.elements.get('status-filters');
  const addedChipBefore = filters.querySelectorAll('.filter-chip').find((b) => b.textContent.startsWith('新增'));
  assert.ok(addedChipBefore);
  addedChipBefore.focus();
  assert.strictEqual(env.sandbox.document.activeElement, addedChipBefore);

  addedChipBefore.click();
  const addedChipAfter = filters.querySelectorAll('.filter-chip').find((b) => b.textContent.startsWith('新增'));
  assert.ok(addedChipAfter);
  assert.strictEqual(addedChipAfter, addedChipBefore, 'toggling status filter chip must reuse DOM node so press/transition is preserved');
  assert.equal(addedChipAfter.getAttribute('aria-pressed'), 'true');
  assert.strictEqual(
    env.sandbox.document.activeElement,
    addedChipAfter,
    'toggling status filter chip must preserve keyboard focus on the matching chip'
  );

  // Toggling the same chip off also keeps focus on it instead of dropping to body.
  addedChipAfter.click();
  const addedChipReset = filters.querySelectorAll('.filter-chip').find((b) => b.textContent.startsWith('新增'));
  assert.equal(addedChipReset.getAttribute('aria-pressed'), 'false');
  assert.strictEqual(env.sandbox.document.activeElement, addedChipReset);

  // Clicking filter clear button clears text and returns keyboard focus to filter-input.
  const filterInput = env.elements.get('filter-input');
  const clearFilterBtn = env.elements.get('btn-clear-filter');
  filterInput.value = 'file-2';
  filterInput.dispatch('input');
  clearFilterBtn.focus();
  clearFilterBtn.click();
  assert.equal(filterInput.value, '');
  assert.equal(clearFilterBtn.style.display, 'none');
  assert.strictEqual(env.sandbox.document.activeElement, filterInput);

  // P1-3: clearing checkbox selection via btn-clear-check transfers focus instead of dropping to body.
  const firstChk = env.elements.get('list').querySelector('.row-check');
  assert.ok(firstChk);
  firstChk.checked = true;
  firstChk.dispatch('change');
  const btnClearCheck = env.elements.get('btn-clear-check');
  assert.equal(btnClearCheck.style.display, 'inline-flex');
  btnClearCheck.focus();
  btnClearCheck.click();
  assert.equal(btnClearCheck.style.display, 'none');
  assert.strictEqual(env.sandbox.document.activeElement, env.elements.get('btn-attach-all'));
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
  assert.equal(btnRefresh.style.display, 'inline-flex');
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
  btnOpenDir.focus();
  assert.strictEqual(env.sandbox.document.activeElement, btnOpenDir);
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
  assert.strictEqual(env.sandbox.document.activeElement, btnOpenDir);
});

test('inline card supports Ctrl+C for checkbox-only selection and returns focus to list on Arrow navigation', async () => {
  const env = createPageSandbox(getTarget('inline'));
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const items = Array.from({ length: 6 }, (_, i) => ({
    name: `item-${i}.ts`,
    path: `D:\\proj\\item-${i}.ts`,
    relativePath: `item-${i}.ts`,
    exists: true,
    isDirectory: false,
    size: 50 + i,
    ext: '.ts',
    fileUri: `file:///D:/proj/item-${i}.ts`,
  }));
  emitToolResult(env, { title: '多选与焦点回归', sourceDir: 'D:\\proj', maxVisible: 5, items });

  const listEl = env.elements.get('list');
  const collapseBar = env.elements.get('collapse-bar');
  const copyCalls = () => env.posted.filter((m) => m.params?.name === 'copy_text_to_clipboard');

  // 1) With nothing checked and nothing selected, Ctrl+C is a no-op and does not prevent default.
  let idleCopyPrevented = false;
  env.emitWindowEvent('keydown', {
    key: 'c',
    ctrlKey: true,
    target: listEl,
    preventDefault() { idleCopyPrevented = true; },
  });
  assert.equal(idleCopyPrevented, false);
  assert.equal(copyCalls().length, 0);

  // 2) Checking checkboxes directly (without clicking any row to set selectedPath) still lets Ctrl+C copy checked paths.
  const checks = listEl.querySelectorAll('.row-check');
  checks[0].checked = true;
  checks[0].dispatch('change');
  listEl.querySelectorAll('.row-check')[2].checked = true;
  listEl.querySelectorAll('.row-check')[2].dispatch('change');

  let checkedCopyPrevented = false;
  env.emitWindowEvent('keydown', {
    key: 'c',
    ctrlKey: true,
    target: listEl.querySelectorAll('.row-check')[2],
    preventDefault() { checkedCopyPrevented = true; },
  });
  assert.equal(checkedCopyPrevented, true);
  assert.equal(copyCalls().length, 1);
  assert.equal(copyCalls()[0].params.arguments.text, 'D:\\proj\\item-0.ts\nD:\\proj\\item-2.ts');

  // 3) Expanding via collapse-bar then pressing ArrowDown moves focus back to #list so Enter/Space operate on the row, not collapse-bar.
  collapseBar.focus();
  collapseBar.click();
  assert.equal(collapseBar.getAttribute('aria-expanded'), 'true');
  assert.strictEqual(env.sandbox.document.activeElement, collapseBar);

  env.emitWindowEvent('keydown', { key: 'ArrowDown', target: collapseBar, preventDefault() {} });
  assert.strictEqual(
    env.sandbox.document.activeElement,
    listEl,
    'ArrowDown must return keyboard focus from collapse-bar back to #list'
  );
  assert.equal(listEl.querySelector('.row.selected')?.dataset.path, 'D:\\proj\\item-0.ts');

  let enterPrevented = false;
  const revealCountBefore = env.posted.filter((m) => m.params?.name === 'reveal_in_explorer').length;
  env.emitWindowEvent('keydown', {
    key: 'Enter',
    target: env.sandbox.document.activeElement,
    preventDefault() { enterPrevented = true; },
  });
  assert.equal(enterPrevented, true);
  assert.equal(env.posted.filter((m) => m.params?.name === 'reveal_in_explorer').length, revealCountBefore + 1);
  assert.equal(collapseBar.getAttribute('aria-expanded'), 'true', 'Enter must not re-collapse the expanded list');

  // ArrowUp from a focused header button also returns focus to #list and Space toggles checkbox on the selected row.
  const btnCopyAll = env.elements.get('btn-copy-all');
  btnCopyAll.focus();
  assert.strictEqual(env.sandbox.document.activeElement, btnCopyAll);
  env.emitWindowEvent('keydown', { key: 'ArrowDown', target: btnCopyAll, preventDefault() {} });
  assert.strictEqual(env.sandbox.document.activeElement, listEl);
  assert.equal(listEl.querySelector('.row.selected')?.dataset.path, 'D:\\proj\\item-1.ts');

  let spacePrevented = false;
  env.emitWindowEvent('keydown', {
    key: ' ',
    target: env.sandbox.document.activeElement,
    preventDefault() { spacePrevented = true; },
  });
  assert.equal(spacePrevented, true);
  assert.equal(listEl.querySelectorAll('.row-check')[1].checked, true);

  btnCopyAll.focus();
  env.emitWindowEvent('keydown', { key: 'ArrowUp', target: btnCopyAll, preventDefault() {} });
  assert.strictEqual(env.sandbox.document.activeElement, listEl);
  assert.equal(listEl.querySelector('.row.selected')?.dataset.path, 'D:\\proj\\item-0.ts');
});

test('inline card filter input ignores Escape while IME is composing and clears on normal Escape', async () => {
  const env = createPageSandbox(getTarget('inline'));
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const items = Array.from({ length: 10 }, (_, i) => ({
    name: `doc-${i}.md`,
    path: `D:\\docs\\doc-${i}.md`,
    relativePath: `doc-${i}.md`,
    exists: true,
    isDirectory: false,
    size: 64,
    ext: '.md',
    fileUri: `file:///D:/docs/doc-${i}.md`,
  }));
  emitToolResult(env, { title: 'IME筛选', sourceDir: 'D:\\docs', maxVisible: 10, items });

  const filterInput = env.elements.get('filter-input');
  const clearFilterBtn = env.elements.get('btn-clear-filter');
  filterInput.value = 'doc-3';
  filterInput.dispatch('input');
  assert.equal(clearFilterBtn.style.display, 'inline-flex');
  assert.equal(env.elements.get('list').querySelectorAll('.row').length, 1);

  let composingPrevented = false;
  env.emitWindowEvent('keydown', {
    key: 'Escape',
    isComposing: true,
    target: filterInput,
    preventDefault() { composingPrevented = true; },
  });
  assert.equal(composingPrevented, false);
  assert.equal(filterInput.value, 'doc-3');
  assert.equal(clearFilterBtn.style.display, 'inline-flex');
  assert.equal(env.elements.get('list').querySelectorAll('.row').length, 1);

  let legacyImePrevented = false;
  env.emitWindowEvent('keydown', {
    key: 'Escape',
    keyCode: 229,
    target: filterInput,
    preventDefault() { legacyImePrevented = true; },
  });
  assert.equal(legacyImePrevented, false);
  assert.equal(filterInput.value, 'doc-3');
  assert.equal(clearFilterBtn.style.display, 'inline-flex');

  let normalPrevented = false;
  env.emitWindowEvent('keydown', {
    key: 'Escape',
    isComposing: false,
    keyCode: 27,
    target: filterInput,
    preventDefault() { normalPrevented = true; },
  });
  assert.equal(normalPrevented, true);
  assert.equal(filterInput.value, '');
  assert.equal(clearFilterBtn.style.display, 'none');
  assert.equal(env.elements.get('list').querySelectorAll('.row').length, 10);
});

test('inline card Shift+F10 scrolls offscreen row into view and clamps negative context menu top coordinate', async () => {
  const env = createPageSandbox(getTarget('inline'));
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    title: '键盘菜单测试',
    sourceDir: 'D:\\docs',
    maxVisible: 5,
    items: [{ name: 'a.md', path: 'D:\\docs\\a.md', exists: true, size: 12, ext: '.md' }],
  });

  const listEl = env.elements.get('list');
  env.emitWindowEvent('keydown', { key: 'ArrowDown', target: listEl, preventDefault() {} });
  const row = listEl.querySelector('.row');
  let scrolledArgs = null;
  row.scrollIntoView = (opts) => { scrolledArgs = opts; };
  row.getBoundingClientRect = () => ({ left: 10, top: -220, right: 300, bottom: -190, width: 290, height: 30 });

  env.emitWindowEvent('keydown', {
    key: 'F10',
    shiftKey: true,
    target: listEl,
    preventDefault() {},
  });

  const menuEl = env.elements.get('ctx-menu');
  assert.equal(scrolledArgs?.block, 'nearest');
  assert.equal(menuEl.classList.contains('open'), true);
  assert.ok(parseInt(menuEl.style.top, 10) >= 6, `menu top must be clamped >= 6px, got ${menuEl.style.top}`);
  assert.ok(menuEl.getAttribute('aria-label'));
  const seps = menuEl.querySelectorAll('.ctx-sep');
  assert.ok(seps.length > 0);
  for (const sep of seps) {
    assert.equal(sep.getAttribute('role'), 'separator');
  }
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

test('inline card roves row action tabIndex only onto single selected row and clears status text on hide', async () => {
  const { env, timers } = createTimedPageSandbox('inline');

  answerInitialize(env, { updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    title: 'Tab 停靠点回归',
    maxVisible: 5,
    items: [
      { name: 'a.js', path: 'D:\\repo\\a.js', exists: true, isDirectory: false, size: 10, ext: '.js', fileUri: 'file:///D:/repo/a.js' },
      { name: 'b.js', path: 'D:\\repo\\b.js', exists: true, isDirectory: false, size: 12, ext: '.js', fileUri: 'file:///D:/repo/b.js' },
    ],
  });

  const rows = env.elements.get('list').querySelectorAll('.row');
  const btnTabs = (row) => Array.from(row.querySelectorAll('.actions button')).map((b) => b.tabIndex);
  assert.equal(btnTabs(rows[0]).every((t) => t === -1), true);
  assert.equal(btnTabs(rows[1]).every((t) => t === -1), true);

  rows[1].dispatch('click');
  assert.equal(btnTabs(rows[0]).every((t) => t === -1), true);
  assert.equal(btnTabs(rows[1]).every((t) => t === 0), true);

  const chk = rows[0].querySelector('.row-check');
  chk.checked = true;
  chk.dispatch('change');
  const refreshedRows = env.elements.get('list').querySelectorAll('.row');
  assert.equal(btnTabs(refreshedRows[0]).every((t) => t === -1), true);
  assert.equal(btnTabs(refreshedRows[1]).every((t) => t === -1), true);

  // Status bar clears textContent when auto-hiding so live region re-announces identical future messages.
  env.elements.get('btn-copy-all').click();
  const copyReq = env.posted.filter((m) => m.params?.name === 'copy_text_to_clipboard').at(-1);
  if (copyReq) {
    reply(env, copyReq.id, { structuredContent: { ok: true } });
  }
  await flush();
  const statusEl = env.elements.get('status-bar');
  assert.equal(statusEl.classList.contains('show'), true);
  assert.ok(statusEl.textContent.length > 0);
  const hideTimer = timers.filter((t) => t.ms === 2800).at(-1);
  assert.ok(hideTimer);
  hideTimer.fn();
  assert.equal(statusEl.classList.contains('show'), false);
  assert.equal(statusEl.textContent, '');
});

test('inline card renders directory size placeholder, restores row-action focus across rerenders, and announces arrow navigation', async () => {
  const env = createPageSandbox(getTarget('inline'));
  const ariaNotes = [];
  env.sandbox.document.ariaNotify = (text, opts) => ariaNotes.push({ text, opts });

  answerInitialize(env, { openFile: {}, updateModelContext: {} });
  await flush();

  const items = [
    { name: 'src', path: 'D:\\repo\\src', exists: true, isDirectory: true, mtimeMs: 1700000000000, status: { key: 'modified', label: '修改' } },
    { name: 'app.js', path: 'D:\\repo\\app.js', exists: true, isDirectory: false, size: 1024, mtimeMs: 1700000000000, ext: '.js', fileUri: 'file:///D:/repo/app.js' },
    { name: 'broken-dir', path: 'D:\\repo\\broken-dir', exists: true, isDirectory: true, isBrokenLink: true, mtimeMs: 1700000000000 },
  ];
  emitToolResult(env, { title: '列对齐与焦点回归', maxVisible: 5, items });

  const rows = env.elements.get('list').querySelectorAll('.row');
  const dirSize = rows[0].querySelector('.size');
  assert.ok(dirSize, 'existing non-broken directory row should include a .size placeholder for wide-column alignment');
  assert.equal(dirSize.textContent, '');
  assert.equal(dirSize.getAttribute('aria-hidden'), 'true');
  assert.equal(rows[1].querySelector('.size')?.textContent, '1.0 KB');
  assert.equal(rows[2].querySelector('.size'), null, 'broken symlink directory should not emit a .size placeholder');

  // ArrowDown / ArrowUp announce selected row via document.ariaNotify.
  env.emitWindowEvent('keydown', { key: 'ArrowDown', preventDefault() {} });
  env.emitWindowEvent('keydown', { key: 'ArrowDown', preventDefault() {} });
  env.emitWindowEvent('keydown', { key: 'ArrowUp', preventDefault() {} });
  assert.equal(ariaNotes.length, 3);
  assert.match(ariaNotes[0].text, /src，修改，第 1 \/ 3 项/);
  assert.match(ariaNotes[1].text, /app\.js，第 2 \/ 3 项/);
  assert.match(ariaNotes[2].text, /src，修改，第 1 \/ 3 项/);

  // Focus a row action button on app.js, trigger refresh rerender, and confirm focus stays on the same action button.
  rows[1].dispatch('click');
  const previewBtn = Array.from(rows[1].querySelectorAll('.actions button')).find(
    (b) => b.dataset.rowAction === 'preview'
  );
  assert.ok(previewBtn);
  previewBtn.focus();
  assert.strictEqual(env.sandbox.document.activeElement, previewBtn);

  env.elements.get('btn-refresh').click();
  const refreshReq = env.posted.filter((m) => m.params?.name === 'refresh_inline_files').at(-1);
  assert.ok(refreshReq);
  reply(env, refreshReq.id, {
    structuredContent: {
      items: items.map((it) => (it.name === 'app.js' ? { ...it, size: 2048 } : it)),
    },
  });
  await flush();

  const nextRows = env.elements.get('list').querySelectorAll('.row');
  const nextPreviewBtn = Array.from(nextRows[1].querySelectorAll('.actions button')).find(
    (b) => b.dataset.rowAction === 'preview'
  );
  assert.strictEqual(env.sandbox.document.activeElement, nextPreviewBtn);
});

test('inline card Shift+F10/ContextMenu targets focused row and formatMarkdownLink escapes parentheses', async () => {
  const env = createPageSandbox(getTarget('inline'));
  const copied = [];
  env.sandbox.navigator.clipboard = {
    async writeText(text) {
      copied.push(text);
    },
  };

  answerInitialize(env, { openFile: {}, updateModelContext: {} });
  await flush();

  const items = [
    {
      name: 'report (1).pdf',
      path: 'C:\\Program Files (x86)\\report (1).pdf',
      exists: true,
      isDirectory: false,
      size: 512,
      ext: '.pdf',
      fileUri: 'file:///C:/Program%20Files%20(x86)/report%20(1).pdf',
    },
    {
      name: 'second.txt',
      path: 'D:\\repo\\second.txt',
      exists: true,
      isDirectory: false,
      size: 64,
      ext: '.txt',
      fileUri: 'file:///D:/repo/second.txt',
    },
  ];
  emitToolResult(env, { title: '焦点菜单与链接转义', maxVisible: 5, items });

  const rows = env.elements.get('list').querySelectorAll('.row');
  const check2 = rows[1].querySelector('.row-check');
  assert.ok(check2);
  check2.focus();

  // 1) Shift+F10 on focused row checkbox works even when no row is selected.
  env.emitWindowEvent('keydown', { key: 'F10', shiftKey: true, target: check2, preventDefault() {} });
  const ctxMenu = env.elements.get('ctx-menu');
  assert.equal(ctxMenu.classList.contains('open'), true);
  const copyPathBtn = Array.from(ctxMenu.querySelectorAll('.ctx-menuitem')).find((b) =>
    b.textContent.includes('复制完整路径')
  );
  assert.ok(copyPathBtn);
  copyPathBtn.click();
  await flush();
  assert.equal(copied.at(-1), 'D:\\repo\\second.txt');

  // 2) Even when row 0 is selected, ContextMenu on row 1's checkbox targets row 1 rather than row 0.
  rows[0].dispatch('click');
  check2.focus();
  env.emitWindowEvent('keydown', { key: 'ContextMenu', target: check2, preventDefault() {} });
  assert.equal(ctxMenu.classList.contains('open'), true);
  const copyPathBtn2 = Array.from(ctxMenu.querySelectorAll('.ctx-menuitem')).find((b) =>
    b.textContent.includes('复制完整路径')
  );
  copyPathBtn2.click();
  await flush();
  assert.equal(copied.at(-1), 'D:\\repo\\second.txt');

  // 3) Markdown link formatter escapes parentheses in both fileUri and fallback path modes.
  const { formatMarkdownLink } = env.sandbox.window.WinExplorerUtils;
  assert.equal(
    formatMarkdownLink({ ...items[0], location: 'L10' }),
    '[report (1).pdf](file:///C:/Program%20Files%20%28x86%29/report%20%281%29.pdf#L10)'
  );
  assert.equal(
    formatMarkdownLink({ name: 'a [1].md', path: 'C:\\dir (a)\\a [1].md' }),
    '[a \\[1\\].md](file:///C:/dir%20%28a%29/a%20%5B1%5D.md)'
  );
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

  // 1) Single-file card drops redundant "（全部）" scope suffix.
  emitToolResult(env, {
    title: '单文件',
    items: [{ name: 'only.ts', path: 'D:\\repo\\only.ts', exists: true, size: 12, ext: '.ts' }],
  });
  assert.equal(env.elements.get('btn-attach-all').textContent, '引用');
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
  assert.equal(env.elements.get('btn-copy-all').textContent, '复制路径（全部）');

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

test('inline card offers line-ref and Markdown link copy, shows status chips for mixed statuses, and keyboard-checks rows for attach', async () => {
  const env = createPageSandbox(getTarget('inline'));
  answerInitialize(env, { updateModelContext: {}, message: {} });
  await flush();

  const items = [
    { name: 'a.ts', path: 'D:\\repo\\a.ts', relativePath: 'a.ts', location: 'L10-L25', exists: true, size: 100, mtimeMs: Date.now() - 60000, ext: '.ts', fileUri: 'file:///D:/repo/a.ts', status: { key: 'added', label: '新增' } },
    { name: 'b.ts', path: 'D:\\repo\\b.ts', relativePath: 'b.ts', location: null, exists: true, size: 200, mtimeMs: Date.now() - 120000, ext: '.ts', fileUri: 'file:///D:/repo/b.ts', status: { key: 'modified', label: '修改' } },
    { name: 'c.ts', path: 'D:\\repo\\c.ts', relativePath: 'c.ts', location: null, exists: true, size: 300, mtimeMs: Date.now() - 180000, ext: '.ts', fileUri: 'file:///D:/repo/c.ts', status: { key: 'modified', label: '修改' } },
    { name: 'd.ts', path: 'D:\\repo\\d.ts', relativePath: 'd.ts', location: null, exists: false, size: 0, mtimeMs: 0, ext: '.ts', fileUri: 'file:///D:/repo/d.ts', status: { key: 'deleted', label: '删除' } },
  ];
  emitToolResult(env, { title: '4 文件混合状态', sourceDir: 'D:\\repo', maxVisible: 5, items });

  // Status filter chips show even for <= 8 items when expanded and mixed statuses exist.
  assert.equal(env.elements.get('status-filters').style.display, 'flex');
  assert.equal(env.elements.get('filter-bar').style.display, 'none');

  // Right-click item with location includes line-ref copy & Markdown link copy.
  const rows = env.elements.get('list').querySelectorAll('.row');
  assert.ok(rows[0].querySelector('.mtime'), 'mtime element should render');
  rows[0].dispatch('contextmenu', { clientX: 10, clientY: 10 });
  const menuLabels = env.elements.get('ctx-menu').querySelectorAll('.ctx-item').map((b) => b.children[0].textContent);
  assert.ok(menuLabels.includes('复制路径（含行号）'));
  assert.ok(menuLabels.includes('复制 Markdown 链接'));
  env.emitWindowEvent('keydown', { key: 'Escape' });

  // Right-click selected row 0 (a.ts); ArrowDown moves to row 1 (b.ts), ArrowUp moves back to row 0, Space checks a.ts!
  env.emitWindowEvent('keydown', { key: 'ArrowDown' });
  env.emitWindowEvent('keydown', { key: 'ArrowUp' });
  env.emitWindowEvent('keydown', { key: ' ' });
  assert.equal(env.elements.get('btn-attach-all').textContent, '引用（已选 1）');
  assert.equal(env.elements.get('btn-clear-check').style.display, 'inline-flex');

  env.elements.get('btn-attach-all').click();
  const attachReq = env.posted.find((m) => m.method === 'ui/update-model-context');
  assert.ok(attachReq.params.content[0].text.includes('D:\\repo\\a.ts#L10-L25'));
});

test('inline checkbox focus survives re-render', async () => {
  const env = createPageSandbox(getTarget('inline'));
  answerInitialize(env, { updateModelContext: {} });
  await flush();
  emitToolResult(env, {
    title: '焦点测试',
    sourceDir: 'D:\\repo',
    maxVisible: 5,
    items: [
      { name: 'a.ts', path: 'D:\\repo\\a.ts', exists: true, size: 10, ext: '.ts' },
      { name: 'b.ts', path: 'D:\\repo\\b.ts', exists: true, size: 20, ext: '.ts' },
    ],
  });
  const firstCheck = env.elements.get('list').querySelector('.row-check');
  firstCheck.focus();
  assert.strictEqual(env.sandbox.document.activeElement, firstCheck);
  firstCheck.dispatch('change');
  const reRenderedCheck = env.elements.get('list').querySelector('.row-check');
  assert.strictEqual(reRenderedCheck, firstCheck, 'toggling checkbox must update in-place without recreating input DOM');
  assert.strictEqual(env.sandbox.document.activeElement, reRenderedCheck, 'checkbox focus must survive re-render');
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

test('inline card leaves checkbox Space/Enter native, calls open_in_system from menu, and disconnects all ResizeObservers on teardown', async () => {
  const target = getTarget('inline');
  const env = createPageSandbox(target, { loadScripts: false });
  let created = 0;
  let disconnected = 0;
  env.sandbox.ResizeObserver = class {
    constructor() {
      created += 1;
      this._disconnected = false;
    }
    observe() {}
    disconnect() {
      if (!this._disconnected) {
        this._disconnected = true;
        disconnected += 1;
      }
    }
  };
  for (const relPath of target.sharedScripts) env.loadScript(relPath);
  env.loadScriptsTogether(target.pageScripts);

  answerInitialize(env, { updateModelContext: {} });
  await flush();
  emitToolResult(env, {
    title: '复选框与卸载保护',
    items: [
      { name: 'a.txt', path: 'D:\\repo\\a.txt', exists: true, size: 10, ext: '.txt' },
      { name: 'b.txt', path: 'D:\\repo\\b.txt', exists: true, size: 12, ext: '.txt' },
    ],
  });

  const rows = env.elements.get('list').querySelectorAll('.row');
  rows[0].dispatch('click');
  const secondCheck = rows[1].querySelector('.row-check');
  let spacePrevented = false;
  env.emitWindowEvent('keydown', { key: ' ', target: secondCheck, preventDefault() { spacePrevented = true; } });
  assert.equal(spacePrevented, false, 'Space on row checkbox must not be intercepted by list shortcut');
  assert.equal(rows[0].querySelector('.row-check').checked, false, 'selected row must not toggle when checkbox is focused');

  let enterPrevented = false;
  env.emitWindowEvent('keydown', { key: 'Enter', target: secondCheck, preventDefault() { enterPrevented = true; } });
  assert.equal(enterPrevented, false, 'Enter on row checkbox must not trigger row openDefault');
  assert.equal(env.posted.some((m) => m.params?.name === 'open_in_system'), false);
  assert.equal(env.posted.some((m) => m.params?.name === 'reveal_in_explorer'), false);

  // Positive control: Enter on list triggers reveal_in_explorer, and context-menu "打开" triggers open_in_system.
  env.emitWindowEvent('keydown', { key: 'Enter', target: env.elements.get('list'), preventDefault() {} });
  const revealReq = env.posted.find((m) => m.params?.name === 'reveal_in_explorer');
  assert.ok(revealReq, 'Enter on selected row must call reveal_in_explorer');
  assert.equal(revealReq.params.arguments.path, 'D:\\repo\\a.txt');
  reply(env, revealReq.id, { structuredContent: { ok: true } });
  await flush();

  rows[0].dispatch('contextmenu', { clientX: 12, clientY: 12 });
  const openBtn = env.elements.get('ctx-menu').querySelectorAll('.ctx-bar-btn').find((b) => b.textContent === '打开');
  assert.ok(openBtn, 'context menu must expose "打开" action');
  openBtn.click();
  const openReq = env.posted.find((m) => m.params?.name === 'open_in_system');
  assert.ok(openReq, 'clicking "打开" in context menu must call open_in_system');
  assert.equal(openReq.params.arguments.path, 'D:\\repo\\a.txt');
  reply(env, openReq.id, { structuredContent: { ok: true, mode: 'default' } });
  await flush();

  env.emitWindowMessage({ jsonrpc: '2.0', id: 999, method: 'ui/resource-teardown', params: {} });
  await flush();
  assert.ok(created >= 2, `expected at least 2 ResizeObservers (sizeReporter + statusFilters), got ${created}`);
  assert.equal(disconnected, created, 'every ResizeObserver must disconnect on teardown');
});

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

test('inline card isolates hidden checked items across filter, Ctrl+A, Ctrl+C, and collapse', async () => {
  const env = createPageSandbox(getTarget('inline'));
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const names = [
    'alpha.mjs', 'beta-1.mjs', 'beta-2.mjs', 'gamma.mjs', 'delta.mjs',
    'epsilon.mjs', 'theta.mjs', 'omega.mjs', 'zeta.mjs',
  ];
  const items = names.map((name) => ({
    name,
    path: `D:\\repo\\${name}`,
    relativePath: name,
    exists: true,
    isDirectory: false,
    size: 100,
    ext: '.mjs',
    fileUri: `file:///D:/repo/${name}`,
  }));
  emitToolResult(env, {
    title: '隐形勾选作用域隔离',
    sourceDir: 'D:\\repo',
    maxVisible: 5,
    items,
  });

  const el = (id) => env.elements.get(id);
  // Expand all 9 items so filter bar is visible and both index 0 and index 8 can be checked.
  el('collapse-bar').click();
  const initialRows = el('list').querySelectorAll('.row');
  assert.equal(initialRows.length, 9);
  initialRows[0].querySelector('.row-check').dispatch('change'); // alpha.mjs
  el('list').querySelectorAll('.row')[8].querySelector('.row-check').dispatch('change'); // zeta.mjs
  assert.equal(el('count-pill').textContent, '已选 2 / 9');

  // (a) Filter down to only alpha.mjs (zeta.mjs is checked but hidden):
  // header counts, attach, copy-files, copy-paths, and Ctrl+C must export ONLY visible checked alpha.mjs.
  el('filter-input').value = 'alpha';
  el('filter-input').dispatch('input');
  assert.equal(el('count-pill').textContent, '已选 1 / 9');
  assert.equal(el('btn-attach-all').textContent, '引用（已选 1）');
  assert.equal(el('btn-copy-files').textContent, '复制文件（已选 1）');
  assert.equal(el('btn-copy-all').textContent, '复制路径（已选 1）');

  el('btn-attach-all').click();
  const attachReq = env.posted.filter((m) => m.method === 'ui/update-model-context').at(-1);
  assert.ok(attachReq.params.content[0].text.includes('alpha.mjs'));
  assert.equal(attachReq.params.content[0].text.includes('zeta.mjs'), false);
  reply(env, attachReq.id, {});
  await flush();

  el('btn-copy-files').click();
  const copyFilesReq = env.posted.filter((m) => m.params?.name === 'copy_file_to_clipboard').at(-1);
  assert.deepEqual(Array.from(copyFilesReq.params.arguments.paths), ['D:\\repo\\alpha.mjs']);
  reply(env, copyFilesReq.id, { structuredContent: { count: 1 } });
  await flush();

  el('btn-copy-all').click();
  const copyPathsReq = env.posted.filter((m) => m.params?.name === 'copy_text_to_clipboard').at(-1);
  assert.equal(copyPathsReq.params.arguments.text, 'D:\\repo\\alpha.mjs');
  reply(env, copyPathsReq.id, { structuredContent: { ok: true } });
  await flush();

  env.emitWindowEvent('keydown', { key: 'c', ctrlKey: true, target: el('list'), preventDefault() {} });
  const ctrlCReq = env.posted.filter((m) => m.params?.name === 'copy_text_to_clipboard').at(-1);
  assert.notEqual(ctrlCReq.id, copyPathsReq.id);
  assert.equal(ctrlCReq.params.arguments.text, 'D:\\repo\\alpha.mjs');
  reply(env, ctrlCReq.id, { structuredContent: { ok: true } });
  await flush();

  // Filter to non-checked rows ("beta") -> hidden checked rows must not hijack export scope or count.
  el('filter-input').value = 'beta';
  el('filter-input').dispatch('input');
  assert.equal(el('count-pill').textContent, '2 / 9');
  assert.equal(el('btn-clear-check').style.display, 'none');
  assert.equal(el('btn-attach-all').textContent, '引用（筛选）');

  // (b) Ctrl+A selects ONLY currently visible filtered rows (beta-1.mjs & beta-2.mjs).
  env.emitWindowEvent('keydown', { key: 'a', ctrlKey: true, target: el('list'), preventDefault() {} });
  assert.equal(el('count-pill').textContent, '已选 2 / 9');
  el('filter-input').value = '';
  el('filter-input').dispatch('input');
  const checkedAfterCtrlA = el('list')
    .querySelectorAll('.row')
    .filter((r) => r.querySelector('.row-check').checked)
    .map((r) => r.dataset.path);
  assert.deepEqual(checkedAfterCtrlA, ['D:\\repo\\beta-1.mjs', 'D:\\repo\\beta-2.mjs']);

  // (c) Collapsing the list prunes checked rows beyond maxVisible so they are neither exported nor resurrected on re-expand.
  el('btn-clear-check').click();
  el('list').querySelectorAll('.row')[0].querySelector('.row-check').dispatch('change'); // alpha.mjs (visible when collapsed)
  el('list').querySelectorAll('.row')[8].querySelector('.row-check').dispatch('change'); // zeta.mjs (hidden when collapsed)
  assert.equal(el('count-pill').textContent, '已选 2 / 9');
  el('collapse-bar').click();
  assert.equal(el('list').querySelectorAll('.row').length, 5);
  assert.equal(el('count-pill').textContent, '已选 1 / 9');

  el('btn-copy-all').click();
  const collapsedCopyReq = env.posted.filter((m) => m.params?.name === 'copy_text_to_clipboard').at(-1);
  assert.equal(collapsedCopyReq.params.arguments.text, 'D:\\repo\\alpha.mjs');
  reply(env, collapsedCopyReq.id, { structuredContent: { ok: true } });
  await flush();

  el('collapse-bar').click();
  const checkedAfterReexpand = el('list')
    .querySelectorAll('.row')
    .filter((r) => r.querySelector('.row-check').checked)
    .map((r) => r.dataset.path);
  assert.deepEqual(checkedAfterReexpand, ['D:\\repo\\alpha.mjs']);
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

  assert.match(el('collapse-bar').textContent, /展开其余 4 项（含 1 处冲突 · 共 7 项）/);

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

test('inline card passes through .diff-body keys, guards IME single keys, and closes <=8 forceShowFilter on Escape', async () => {
  const env = createPageSandbox(getTarget('inline'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const items = [
    {
      name: 'a.js',
      path: 'D:\\repo\\src\\a.js',
      relativePath: 'src\\a.js',
      exists: true,
      isDirectory: false,
      size: 100,
      ext: '.js',
      git: { added: 2, deleted: 0, binary: false },
    },
    {
      name: 'b.js',
      path: 'D:\\repo\\lib\\b.js',
      relativePath: 'lib\\b.js',
      exists: true,
      isDirectory: false,
      size: 110,
      ext: '.js',
    },
    {
      name: 'c.js',
      path: 'D:\\repo\\src\\c.js',
      relativePath: 'src\\c.js',
      exists: true,
      isDirectory: false,
      size: 120,
      ext: '.js',
    },
    {
      name: 'd.js',
      path: 'D:\\repo\\lib\\d.js',
      relativePath: 'lib\\d.js',
      exists: true,
      isDirectory: false,
      size: 130,
      ext: '.js',
    },
  ];
  emitToolResult(env, {
    title: '快捷键与搜索框退出回归',
    sourceDir: 'D:\\repo',
    sourceMode: 'git',
    git: { root: 'D:\\repo', scope: 'D:\\repo', branch: 'main' },
    maxVisible: 5,
    items,
  });

  const listEl = el('list');
  const filterBar = el('filter-bar');
  const filterInput = el('filter-input');

  // Select row 0 and open its diff panel.
  listEl.querySelectorAll('.row')[0].dispatch('click');
  listEl.querySelectorAll('.row')[0].querySelector('.mini-btn.diff').click();
  const diffReq = env.posted.filter((m) => m.params?.name === 'get_git_diff').at(-1);
  reply(env, diffReq.id, {
    structuredContent: {
      sections: [{ label: '未暂存', added: 2, deleted: 0, binary: false, hunks: [{ header: '@@ -1 +1 @@', lines: [{ t: '+', o: null, n: 1, s: 'const x = 1;' }] }] }],
    },
  });
  await flush();

  const diffCode = listEl.querySelector('.diff-body .diff-code');
  assert.ok(diffCode);

  // Inside .diff-body: Ctrl+A, ArrowDown, ArrowUp, Space, Enter must pass through untouched.
  for (const keyEvt of [
    { key: 'a', ctrlKey: true },
    { key: 'ArrowDown' },
    { key: 'ArrowUp' },
    { key: ' ' },
    { key: 'Enter' },
  ]) {
    let prevented = false;
    env.emitWindowEvent('keydown', {
      ...keyEvt,
      target: diffCode,
      preventDefault() { prevented = true; },
    });
    assert.equal(prevented, false, `${keyEvt.key} inside .diff-body must not be hijacked`);
  }
  assert.equal(listEl.querySelectorAll('.row-check').some((c) => c.checked), false);
  assert.equal(listEl.querySelector('.row.selected')?.dataset.path, 'D:\\repo\\src\\a.js');
  assert.equal(env.posted.some((m) => m.params?.name === 'reveal_in_explorer'), false);

  // Ctrl+Shift+A on #list must not hijack multi-select either.
  let shiftAPrevented = false;
  env.emitWindowEvent('keydown', {
    key: 'a',
    ctrlKey: true,
    shiftKey: true,
    target: listEl,
    preventDefault() { shiftAPrevented = true; },
  });
  assert.equal(shiftAPrevented, false);

  // Inside .diff-body: W and Escape still work as non-conflicting shortcuts.
  let wPrevented = false;
  env.emitWindowEvent('keydown', { key: 'w', target: diffCode, preventDefault() { wPrevented = true; } });
  assert.equal(wPrevented, true);
  assert.equal(listEl.querySelector('.diff-panel').classList.contains('is-wrap'), false);

  // IME composing must guard single-key shortcuts g / w / d / Space globally.
  for (const imeEvt of [
    { key: 'g', isComposing: true },
    { key: 'w', isComposing: true },
    { key: 'd', keyCode: 229 },
    { key: ' ', isComposing: true },
  ]) {
    let prevented = false;
    env.emitWindowEvent('keydown', {
      ...imeEvt,
      target: listEl,
      preventDefault() { prevented = true; },
    });
    assert.equal(prevented, false, `IME composing must block ${imeEvt.key}`);
  }
  assert.equal(el('btn-group-dir').getAttribute('aria-pressed'), 'false');
  assert.equal(listEl.querySelector('.diff-panel').classList.contains('is-wrap'), false);
  assert.ok(listEl.querySelector('.diff-panel'));
  assert.equal(listEl.querySelectorAll('.row-check').some((c) => c.checked), false);

  let escDiffPrevented = false;
  env.emitWindowEvent('keydown', { key: 'Escape', target: diffCode, preventDefault() { escDiffPrevented = true; } });
  assert.equal(escDiffPrevented, true);
  assert.equal(listEl.querySelector('.diff-panel'), null);

  // For <= 8 items: Ctrl+F opens filter bar, first Escape clears query, second Escape on empty input closes forceShowFilter.
  assert.equal(filterBar.style.display, 'none');
  env.emitWindowEvent('keydown', { key: 'f', ctrlKey: true, target: listEl });
  assert.equal(filterBar.style.display, 'flex');
  assert.strictEqual(env.sandbox.document.activeElement, filterInput);

  filterInput.value = 'a';
  filterInput.dispatch('input');
  env.emitWindowEvent('keydown', { key: 'Escape', target: filterInput });
  assert.equal(filterInput.value, '');
  assert.equal(filterBar.style.display, 'flex', 'clearing non-empty query keeps filter bar open');
  assert.strictEqual(env.sandbox.document.activeElement, filterInput);

  env.emitWindowEvent('keydown', { key: 'Escape', target: filterInput });
  assert.equal(filterBar.style.display, 'none', 'Escape on empty filter input closes forceShowFilter when items <= 8');
  assert.strictEqual(env.sandbox.document.activeElement, listEl);

  // Re-open with Ctrl+F, move focus to #list, and press Escape on #list -> also closes forceShowFilter.
  env.emitWindowEvent('keydown', { key: 'f', ctrlKey: true, target: listEl });
  assert.equal(filterBar.style.display, 'flex');
  listEl.focus();
  env.emitWindowEvent('keydown', { key: 'Escape', target: listEl });
  assert.equal(filterBar.style.display, 'none', 'Escape on #list closes empty forceShowFilter when items <= 8');
});

test('context-menu uses pixel maxHeight on expand, converges height on click/switch, and cleans up listeners on destroy and teardown', async () => {
  const env = createBrowserSandbox(['menu', 'list']);
  env.loadScript('ui/shared/rpc.js');
  env.loadScript('ui/shared/actions.js');
  env.loadScript('ui/shared/context-menu.js');

  const menuEl = env.elements.get('menu');
  const listEl = env.elements.get('list');
  const expandCalls = [];
  const eventOrder = [];
  const teardownCbs = [];
  let closeCalls = 0;

  const menu = env.sandbox.window.WinExplorerMenu.createContextMenu({
    menuEl,
    scrollContainer: listEl,
    rowSelector: '.row',
    getMaxHeight: () => 500,
    onExpandHeight: (h) => {
      expandCalls.push(h);
      return h;
    },
    onClose: () => {
      closeCalls += 1;
      eventOrder.push('onClose');
    },
    onTeardown: (cb) => teardownCbs.push(cb),
  });

  assert.equal(teardownCbs.length, 1);
  assert.equal(env.getDocumentListeners('click').length, 1);
  assert.equal(env.getDocumentListeners('contextmenu').length, 1);

  // 1) Expanded open sets pixel maxHeight based on target height rather than stale 100vh calc().
  env.sandbox.window.innerHeight = 96;
  menuEl.offsetWidth = 210;
  menuEl.offsetHeight = 220;
  menuEl.getBoundingClientRect = () => ({ width: 210, height: 220, left: 0, top: 0, bottom: 220 });
  const entries = [
    { label: '执行动作', action: () => eventOrder.push('action') },
  ];
  menu.open(10, 40, entries);
  assert.deepEqual(expandCalls, [236]);
  assert.equal(menuEl.style.maxHeight, '220px');

  // 2) Switching directly to a shorter menu converges height via onExpandHeight instead of locking tall whitespace.
  env.sandbox.window.innerHeight = 236;
  menuEl.offsetHeight = 140;
  menuEl.getBoundingClientRect = () => ({ width: 210, height: 140, left: 0, top: 0, bottom: 140 });
  menu.open(10, 40, entries);
  assert.deepEqual(expandCalls, [236, 156]);
  assert.equal(menuEl.style.maxHeight, '140px');

  // 3) Clicking a menu item calls onClose synchronously BEFORE action() even when CSS exit animations exist.
  menuEl.getAnimations = () => [{ finished: new Promise(() => {}) }];
  menuEl.querySelector('.ctx-menuitem').click();
  assert.deepEqual(eventOrder, ['onClose', 'action']);
  assert.equal(menu.isOpen(), false);

  // 4) destroy() closes menu, detaches document/window/scroll listeners, and blocks reopening.
  env.sandbox.window.innerHeight = 96;
  menu.open(10, 40, entries);
  assert.equal(menu.isOpen(), true);
  const closeBeforeDestroy = closeCalls;
  menu.destroy();
  menu.destroy(); // idempotent
  assert.equal(menu.isOpen(), false);
  assert.equal(closeCalls, closeBeforeDestroy + 1);
  assert.equal(env.getDocumentListeners('click').length, 0);
  assert.equal(env.getDocumentListeners('contextmenu').length, 0);

  menu.open(10, 40, entries);
  assert.equal(menu.isOpen(), false, 'destroyed context menu must ignore subsequent open() calls');
  env.emitWindowEvent('blur');
  listEl.dispatch('scroll');
  env.emitDocumentEvent('click', { target: env.sandbox.document.body });
  assert.equal(closeCalls, closeBeforeDestroy + 1);

  // 5) Full inline page teardown unbinds both context-menu document listeners and global window keydown listener.
  const inlineEnv = createPageSandbox(getTarget('inline'));
  answerInitialize(inlineEnv, { updateModelContext: {} });
  await flush();
  emitToolResult(inlineEnv, {
    title: '卸载清理测试',
    items: [
      { name: 'x.js', path: 'D:\\repo\\x.js', exists: true, size: 10, ext: '.js' },
      { name: 'y.js', path: 'D:\\repo\\y.js', exists: true, size: 20, ext: '.js' },
    ],
  });
  assert.equal(inlineEnv.getDocumentListeners('click').length, 1);
  assert.equal(inlineEnv.getDocumentListeners('contextmenu').length, 1);

  inlineEnv.emitWindowMessage({ jsonrpc: '2.0', id: 1001, method: 'ui/resource-teardown', params: {} });
  await flush();
  assert.equal(inlineEnv.getDocumentListeners('click').length, 0);
  assert.equal(inlineEnv.getDocumentListeners('contextmenu').length, 0);

  const postedBeforePostTeardownKey = inlineEnv.posted.length;
  inlineEnv.emitWindowEvent('keydown', { key: 'F5', target: inlineEnv.elements.get('list') });
  inlineEnv.emitWindowEvent('keydown', { key: 'f', ctrlKey: true, target: inlineEnv.elements.get('list') });
  assert.equal(inlineEnv.posted.length, postedBeforePostTeardownKey, 'window keydown listener must be detached on teardown');
  assert.equal(inlineEnv.elements.get('filter-bar').style.display, 'none');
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

test('inline card isolates same-file multi-line bookmarks across check, arrow nav, diff panels, copy, and refresh', async () => {
  const env = createPageSandbox(getTarget('inline'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const items = [
    {
      name: 'a.js',
      path: 'D:\\repo\\a.js',
      relativePath: 'a.js',
      location: 'L10',
      note: '入口函数',
      exists: true,
      isDirectory: false,
      size: 100,
      ext: '.js',
      status: { key: 'modified', label: '修改' },
      git: { added: 3, deleted: 1, binary: false },
    },
    {
      name: 'a.js',
      path: 'D:\\repo\\a.js',
      relativePath: 'a.js',
      location: 'L85',
      note: '出口清理',
      exists: true,
      isDirectory: false,
      size: 100,
      ext: '.js',
      status: { key: 'modified', label: '修改' },
      git: { added: 3, deleted: 1, binary: false },
    },
    {
      name: 'b.js',
      path: 'D:\\repo\\b.js',
      relativePath: 'b.js',
      exists: true,
      isDirectory: false,
      size: 50,
      ext: '.js',
    },
  ];
  emitToolResult(env, { title: '同文件多行号', sourceDir: 'D:\\repo', maxVisible: 5, items });

  const listEl = el('list');
  const rows = listEl.querySelectorAll('.row');
  assert.equal(rows.length, 3);
  assert.equal(rows[0].dataset.path, 'D:\\repo\\a.js');
  assert.equal(rows[1].dataset.path, 'D:\\repo\\a.js');
  assert.equal(rows[0].dataset.itemKey, 'd:\\repo\\a.js\0L10');
  assert.equal(rows[1].dataset.itemKey, 'd:\\repo\\a.js\0L85');
  assert.equal(el('git-summary-stat').textContent, '+3−1', 'same-file bookmarks must not double-count git summary stats');

  // Independent checkbox toggling: check only #L85.
  rows[1].querySelector('.row-check').checked = true;
  rows[1].querySelector('.row-check').dispatch('change');
  assert.equal(rows[0].querySelector('.row-check').checked, false);
  assert.equal(rows[1].querySelector('.row-check').checked, true);
  assert.equal(el('count-pill').textContent, '已选 1 / 3');

  // Check #L10 too -> copy-files dedupes to 1 path while copy-all keeps both #L10 and #L85.
  rows[0].querySelector('.row-check').checked = true;
  rows[0].querySelector('.row-check').dispatch('change');
  assert.equal(el('count-pill').textContent, '已选 2 / 3');
  assert.equal(el('btn-copy-files').textContent, '复制文件（已选 1）');

  el('btn-copy-files').click();
  const copyFilesReq = env.posted.filter((m) => m.params?.name === 'copy_file_to_clipboard').at(-1);
  assert.deepEqual(Array.from(copyFilesReq.params.arguments.paths), ['D:\\repo\\a.js']);
  reply(env, copyFilesReq.id, { structuredContent: { count: 1 } });
  await flush();

  el('btn-copy-all').click();
  const copyPathsReq = env.posted.filter((m) => m.params?.name === 'copy_text_to_clipboard').at(-1);
  assert.equal(copyPathsReq.params.arguments.text, 'D:\\repo\\a.js#L10\nD:\\repo\\a.js#L85');
  reply(env, copyPathsReq.id, { structuredContent: { ok: true } });
  await flush();

  // ArrowDown / ArrowUp move cleanly across a.js#L10 -> a.js#L85 -> b.js -> a.js#L85.
  env.emitWindowEvent('keydown', { key: 'ArrowDown', target: listEl, preventDefault() {} });
  assert.equal(listEl.querySelector('.row.selected')?.dataset.itemKey, 'd:\\repo\\a.js\0L10');
  env.emitWindowEvent('keydown', { key: 'ArrowDown', target: listEl, preventDefault() {} });
  assert.equal(listEl.querySelector('.row.selected')?.dataset.itemKey, 'd:\\repo\\a.js\0L85');
  env.emitWindowEvent('keydown', { key: 'ArrowDown', target: listEl, preventDefault() {} });
  assert.equal(listEl.querySelector('.row.selected')?.dataset.itemKey, 'd:\\repo\\b.js');
  env.emitWindowEvent('keydown', { key: 'ArrowUp', target: listEl, preventDefault() {} });
  assert.equal(listEl.querySelector('.row.selected')?.dataset.itemKey, 'd:\\repo\\a.js\0L85');

  // Independent diff panels per bookmark row.
  listEl.querySelectorAll('.row')[1].querySelector('.mini-btn.diff').click();
  const diffReq1 = env.posted.filter((m) => m.params?.name === 'get_git_diff').at(-1);
  reply(env, diffReq1.id, {
    structuredContent: {
      sections: [{ label: '未暂存', added: 1, deleted: 0, binary: false, hunks: [{ header: '@@ -85 +85 @@', lines: [{ t: '+', o: null, n: 85, s: 'cleanup()' }] }] }],
    },
  });
  await flush();
  assert.equal(listEl.querySelectorAll('.diff-panel').length, 1);
  assert.equal(listEl.querySelector('.diff-panel').dataset.diffFor, 'd:\\repo\\a.js\0L85');
  assert.equal(listEl.querySelectorAll('.row')[0].classList.contains('diff-open'), false);
  assert.equal(listEl.querySelectorAll('.row')[1].classList.contains('diff-open'), true);

  listEl.querySelectorAll('.row')[0].querySelector('.mini-btn.diff').click();
  const diffReq2 = env.posted.filter((m) => m.params?.name === 'get_git_diff').at(-1);
  reply(env, diffReq2.id, {
    structuredContent: {
      sections: [{ label: '未暂存', added: 1, deleted: 0, binary: false, hunks: [{ header: '@@ -10 +10 @@', lines: [{ t: '+', o: null, n: 10, s: 'init()' }] }] }],
    },
  });
  await flush();
  assert.deepEqual(
    listEl.querySelectorAll('.diff-panel').map((p) => p.dataset.diffFor),
    ['d:\\repo\\a.js\0L10', 'd:\\repo\\a.js\0L85']
  );

  // Refresh sends deduplicated paths and merges metadata into both bookmarks while preserving location/note.
  el('btn-refresh').click();
  const refreshReq = env.posted.filter((m) => m.params?.name === 'refresh_inline_files').at(-1);
  assert.deepEqual(Array.from(refreshReq.params.arguments.paths), ['D:\\repo\\a.js', 'D:\\repo\\b.js']);
  reply(env, refreshReq.id, {
    structuredContent: {
      items: [
        { name: 'a.js', path: 'D:\\repo\\a.js', exists: true, size: 256, ext: '.js', git: { added: 4, deleted: 1, binary: false } },
        { name: 'b.js', path: 'D:\\repo\\b.js', exists: true, size: 64, ext: '.js', git: null },
      ],
    },
  });
  await flush();
  const updatedRows = listEl.querySelectorAll('.row');
  assert.equal(updatedRows[0].querySelector('.size').textContent, '256 B');
  assert.equal(updatedRows[1].querySelector('.size').textContent, '256 B');
  assert.match(updatedRows[0].querySelector('.sub').textContent, /入口函数.*L10/);
  assert.match(updatedRows[1].querySelector('.sub').textContent, /出口清理.*L85/);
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
