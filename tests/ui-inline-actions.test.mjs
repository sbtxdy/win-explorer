import test from 'node:test';
import assert from 'node:assert/strict';
import { answerInitialize, createBrowserSandbox, createPageSandbox, createTimedPageSandbox, emitToolResult, flush, getTarget, reply } from './helpers/ui-inline-harness.mjs';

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
  const btnAttachAll = env.elements.get('btn-attach-all');
  btnAttachAll.focus();
  assert.strictEqual(env.sandbox.document.activeElement, btnAttachAll);
  env.emitWindowEvent('keydown', { key: 'ArrowDown', target: btnAttachAll, preventDefault() {} });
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

  btnAttachAll.focus();
  env.emitWindowEvent('keydown', { key: 'ArrowUp', target: btnAttachAll, preventDefault() {} });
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
  assert.equal(env.elements.get('list').classList.contains('has-checked'), true);
  assert.equal(btnTabs(refreshedRows[0]).every((t) => t === -1), true);
  assert.equal(btnTabs(refreshedRows[1]).every((t) => t === 0), true, 'checked mode must keep .row.selected action buttons Tab-focusable');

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
  assert.equal(env.elements.get('btn-attach-all').textContent, '引用到对话 (1)');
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
  assert.equal(el('btn-attach-all').textContent, '引用到对话 (1)');
  assert.equal(el('btn-copy-files').textContent, '复制文件 (1)');
  assert.equal(el('btn-copy-all').textContent, '复制路径 (1)');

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
  assert.equal(el('btn-attach-all').textContent, '引用到对话 (筛选)');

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
  assert.equal(el('btn-copy-files').textContent, '复制文件 (1)');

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

test('inline image row context menu and lightbox expose copy-image-pixels action calling copy_image_to_clipboard', async () => {
  const env = createPageSandbox(getTarget('inline'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const items = [
    { name: 'photo.png', path: 'D:\\repo\\photo.png', exists: true, isDirectory: false, size: 2048, ext: '.png', fileUri: 'file:///D:/repo/photo.png' },
    { name: 'missing.png', path: 'D:\\repo\\missing.png', exists: false, isDirectory: false, size: 0, ext: '.png' },
    { name: 'notes.md', path: 'D:\\repo\\notes.md', exists: true, isDirectory: false, size: 120, ext: '.md', fileUri: 'file:///D:/repo/notes.md' },
  ];
  emitToolResult(env, { title: '图片复制测试', sourceDir: 'D:\\repo', maxVisible: 5, items });

  const rows = el('list').querySelectorAll('.row');
  const getMenuLabels = () => el('ctx-menu').querySelectorAll('.ctx-item').map((b) => b.children[0].textContent);

  // Non-image row must NOT show 复制图片.
  rows[2].dispatch('contextmenu', { clientX: 12, clientY: 12 });
  assert.equal(getMenuLabels().includes('复制图片'), false);
  env.emitWindowEvent('keydown', { key: 'Escape' });

  // Missing image row must NOT show 复制图片.
  rows[1].dispatch('contextmenu', { clientX: 12, clientY: 12 });
  assert.equal(getMenuLabels().includes('复制图片'), false);
  env.emitWindowEvent('keydown', { key: 'Escape' });

  // Existing image row shows 复制图片 and calls copy_image_to_clipboard.
  rows[0].dispatch('contextmenu', { clientX: 12, clientY: 12 });
  assert.equal(getMenuLabels().includes('复制图片'), true);
  const copyPixelsItem = el('ctx-menu')
    .querySelectorAll('.ctx-item')
    .find((b) => b.children[0].textContent === '复制图片');
  assert.ok(copyPixelsItem);
  assert.equal(copyPixelsItem.querySelector('.ctx-item-ico')?.dataset?.icon, 'image');
  copyPixelsItem.click();

  const copyImgReq1 = env.posted.filter((m) => m.params?.name === 'copy_image_to_clipboard').at(-1);
  assert.ok(copyImgReq1, 'clicking 复制图片 must call copy_image_to_clipboard');
  assert.equal(copyImgReq1.params.arguments.path, 'D:\\repo\\photo.png');
  reply(env, copyImgReq1.id, {
    structuredContent: { ok: true, path: 'D:\\repo\\photo.png', width: 800, height: 600, formats: ['PNG', 'DIB'] },
  });
  await flush();
  assert.equal(el('status-bar').classList.contains('show'), true);
  assert.equal(el('status-bar').classList.contains('error'), false);

  // Open inline image lightbox -> 复制图片 button calls copy_image_to_clipboard and flashes copied state.
  rows[0].querySelector('.row-thumb-btn').click();
  assert.equal(el('inline-img-lightbox').open, true);
  const previewReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  if (previewReq) {
    reply(env, previewReq.id, {
      structuredContent: { preview: { kind: 'image', dataUrl: 'data:image/png;base64,AA==', width: 800, height: 600 } },
    });
    await flush();
  }

  const lbCopyImgBtn = el('inline-img-lightbox').querySelector('.inline-lb-copy-img-btn');
  assert.ok(lbCopyImgBtn, 'inline image lightbox must render 复制图片 button');
  assert.equal(lbCopyImgBtn.textContent, '复制图片');
  assert.equal(lbCopyImgBtn.title, '复制图片到剪贴板');
  lbCopyImgBtn.click();

  const copyImgReq2 = env.posted.filter((m) => m.params?.name === 'copy_image_to_clipboard').at(-1);
  assert.ok(copyImgReq2 && copyImgReq2.id !== copyImgReq1.id);
  assert.equal(copyImgReq2.params.arguments.path, 'D:\\repo\\photo.png');
  reply(env, copyImgReq2.id, {
    structuredContent: { ok: true, path: 'D:\\repo\\photo.png', width: 800, height: 600, formats: ['PNG', 'DIB'] },
  });
  await flush();
  assert.equal(lbCopyImgBtn.classList.contains('is-copied'), true);
});

test('inline multi-select same-dir reveal calls reveal_in_explorer with path and paths while single or cross-dir stays single-path', async () => {
  const env = createPageSandbox(getTarget('inline'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const items = [
    { name: 'a.png', path: 'D:\\repo\\img\\a.png', exists: true, isDirectory: false, size: 100, ext: '.png' },
    { name: 'b.png', path: 'D:\\repo\\img\\b.png', exists: true, isDirectory: false, size: 200, ext: '.png' },
    { name: 'c.txt', path: 'D:\\repo\\other\\c.txt', exists: true, isDirectory: false, size: 50, ext: '.txt' },
    { name: 'gone.png', path: 'D:\\repo\\img\\gone.png', exists: false, isDirectory: false, size: 0, ext: '.png' },
  ];
  emitToolResult(env, { title: '多选定位测试', sourceDir: 'D:\\repo', maxVisible: 5, items });

  const revealSelectedBtn = el('card').querySelector('.btn-reveal-selected');
  assert.ok(revealSelectedBtn, 'inline header must mount batch reveal button');
  assert.equal(revealSelectedBtn.style.display, 'none');

  const rows = () => el('list').querySelectorAll('.row');

  // 1) Single checked item keeps single-item reveal unchanged.
  rows()[0].querySelector('.row-check').checked = true;
  rows()[0].querySelector('.row-check').dispatch('change');
  assert.equal(revealSelectedBtn.style.display, 'none');

  rows()[0].dispatch('contextmenu', { clientX: 10, clientY: 10 });
  const singleRevealBtn = el('ctx-menu').querySelectorAll('.ctx-bar-btn').find((b) => b.textContent === '定位');
  assert.ok(singleRevealBtn);
  singleRevealBtn.click();
  const revealReq1 = env.posted.filter((m) => m.params?.name === 'reveal_in_explorer').at(-1);
  assert.ok(revealReq1);
  assert.equal(revealReq1.params.arguments.path, 'D:\\repo\\img\\a.png');
  assert.equal(revealReq1.params.arguments.paths, undefined);
  reply(env, revealReq1.id, { structuredContent: { ok: true } });
  await flush();

  // 2) Two checked existing items in the same parent dir enable batch reveal and upgrade context-menu reveal.
  rows()[1].querySelector('.row-check').checked = true;
  rows()[1].querySelector('.row-check').dispatch('change');
  assert.equal(revealSelectedBtn.style.display, 'inline-flex');
  assert.equal(revealSelectedBtn.textContent, '定位 (2)');

  revealSelectedBtn.click();
  const revealReq2 = env.posted.filter((m) => m.params?.name === 'reveal_in_explorer').at(-1);
  assert.ok(revealReq2 && revealReq2.id !== revealReq1.id);
  assert.equal(revealReq2.params.arguments.path, 'D:\\repo\\img\\a.png');
  assert.deepEqual(Array.from(revealReq2.params.arguments.paths || []), [
    'D:\\repo\\img\\a.png',
    'D:\\repo\\img\\b.png',
  ]);
  reply(env, revealReq2.id, { structuredContent: { ok: true } });
  await flush();

  rows()[0].dispatch('contextmenu', { clientX: 10, clientY: 10 });
  const multiRevealBtn = el('ctx-menu').querySelectorAll('.ctx-bar-btn').find((b) => b.textContent === '定位');
  assert.ok(multiRevealBtn);
  multiRevealBtn.click();
  const revealReq3 = env.posted.filter((m) => m.params?.name === 'reveal_in_explorer').at(-1);
  assert.ok(revealReq3 && revealReq3.id !== revealReq2.id);
  assert.equal(revealReq3.params.arguments.path, 'D:\\repo\\img\\a.png');
  assert.deepEqual(Array.from(revealReq3.params.arguments.paths || []), [
    'D:\\repo\\img\\a.png',
    'D:\\repo\\img\\b.png',
  ]);
  reply(env, revealReq3.id, { structuredContent: { ok: true } });
  await flush();

  // 3) Adding a third checked item in a different directory hides batch reveal and falls back to single-path reveal.
  rows()[2].querySelector('.row-check').checked = true;
  rows()[2].querySelector('.row-check').dispatch('change');
  assert.equal(revealSelectedBtn.style.display, 'none');

  rows()[0].dispatch('contextmenu', { clientX: 10, clientY: 10 });
  const fallbackRevealBtn = el('ctx-menu').querySelectorAll('.ctx-bar-btn').find((b) => b.textContent === '定位');
  assert.ok(fallbackRevealBtn);
  fallbackRevealBtn.click();
  const revealReq4 = env.posted.filter((m) => m.params?.name === 'reveal_in_explorer').at(-1);
  assert.ok(revealReq4 && revealReq4.id !== revealReq3.id);
  assert.equal(revealReq4.params.arguments.path, 'D:\\repo\\img\\a.png');
  assert.equal(revealReq4.params.arguments.paths, undefined);
  reply(env, revealReq4.id, { structuredContent: { ok: true } });
  await flush();
});

test('inline lightbox renders .svg via svgDataUrl, hides copy-image on .svg/.webp, and isolates window keyboard shortcuts (#12-P1-1, #12-P1-4, #10-3)', async () => {
  const env = createPageSandbox(getTarget('inline'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const items = [
    {
      name: 'icon.svg',
      path: 'D:\\repo\\icon.svg',
      exists: true,
      isDirectory: false,
      size: 320,
      ext: '.svg',
      fileUri: 'file:///D:/repo/icon.svg',
      git: { stage: 'unstaged', added: 2, deleted: 0 },
    },
    {
      name: 'photo.webp',
      path: 'D:\\repo\\photo.webp',
      exists: true,
      isDirectory: false,
      size: 1024,
      ext: '.webp',
      fileUri: 'file:///D:/repo/photo.webp',
    },
    {
      name: 'shot.png',
      path: 'D:\\repo\\shot.png',
      exists: true,
      isDirectory: false,
      size: 2048,
      ext: '.png',
      fileUri: 'file:///D:/repo/shot.png',
    },
  ];
  emitToolResult(env, {
    title: 'Git 改动：repo@main',
    sourceMode: 'git',
    sourceDir: 'D:\\repo',
    git: { root: 'D:\\repo', scope: 'D:\\repo', branch: 'main' },
    maxVisible: 5,
    items,
  });

  const rows = () => el('list').querySelectorAll('.row');
  const getMenuLabels = () => el('ctx-menu').querySelectorAll('.ctx-item').map((b) => b.children[0].textContent);

  // 1) Context menu omits 复制图片 for .svg and .webp, includes it for .png (#10-3).
  rows()[0].dispatch('contextmenu', { clientX: 10, clientY: 10 });
  assert.equal(getMenuLabels().includes('复制图片'), false);
  env.emitWindowEvent('keydown', { key: 'Escape' });

  rows()[1].dispatch('contextmenu', { clientX: 10, clientY: 10 });
  assert.equal(getMenuLabels().includes('复制图片'), false);
  env.emitWindowEvent('keydown', { key: 'Escape' });

  rows()[2].dispatch('contextmenu', { clientX: 10, clientY: 10 });
  assert.equal(getMenuLabels().includes('复制图片'), true);
  env.emitWindowEvent('keydown', { key: 'Escape' });

  // 2) Check row 0 and select it before opening lightbox on icon.svg.
  rows()[0].dispatch('click');
  rows()[0].querySelector('.row-check').checked = true;
  rows()[0].querySelector('.row-check').dispatch('change');
  assert.equal(rows()[0].querySelector('.row-check').checked, true);

  rows()[0].querySelector('.row-thumb-btn').click();
  const lightbox = el('inline-img-lightbox');
  assert.equal(lightbox.open, true);

  // Copy-image button is hidden for .svg and clicking it is a no-op (#10-3).
  const lbCopyImgBtn = lightbox.querySelector('.inline-lb-copy-img-btn');
  assert.equal(lbCopyImgBtn.style.display, 'none');
  const copyImgBefore = env.posted.filter((m) => m.params?.name === 'copy_image_to_clipboard').length;
  lbCopyImgBtn.click();
  assert.equal(env.posted.filter((m) => m.params?.name === 'copy_image_to_clipboard').length, copyImgBefore);

  // Reply with server's SVG structured preview -> renders cleanly via svgDataUrl (#12-P1-4).
  const svgReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  assert.equal(svgReq.params.arguments.path, 'D:\\repo\\icon.svg');
  const svgUrl = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciPjwvc3ZnPg==';
  reply(env, svgReq.id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'text', structuredFormat: 'svg', text: '<svg></svg>', svgDataUrl: svgUrl },
    },
  });
  await flush();
  assert.equal(el('inline-lb-img').src, svgUrl);
  assert.equal(el('inline-lb-img').style.display, 'block');
  assert.equal(el('inline-lb-loading').style.display, 'none');

  // 3) While #inline-img-lightbox is open, window shortcuts must NOT fire underneath (#12-P1-1).
  const postedBeforeKeys = env.posted.length;
  let escPrevented = false;
  env.emitWindowEvent('keydown', {
    key: 'Escape',
    target: lightbox,
    preventDefault() {
      escPrevented = true;
    },
  });
  assert.equal(escPrevented, false, 'Escape must reach native dialog closedby="any" without preventDefault');
  assert.equal(rows()[0].querySelector('.row-check').checked, true, 'Escape must not clear background selection');

  for (const evt of [
    { key: 'F5' },
    { key: 'f', ctrlKey: true },
    { key: 'a', ctrlKey: true },
    { key: 'ArrowDown' },
    { key: 's' },
    { key: 'u' },
    { key: 'd' },
    { key: 'g' },
    { key: 'w' },
    { key: ' ' },
    { key: 'Enter' },
  ]) {
    let prevented = false;
    env.emitWindowEvent('keydown', {
      ...evt,
      target: lightbox,
      preventDefault() {
        prevented = true;
      },
    });
    assert.equal(prevented, false, `key "${evt.key}" must not be intercepted while inline lightbox is open`);
  }
  assert.equal(env.posted.length, postedBeforeKeys, 'no background RPC should fire while inline lightbox is open');
  assert.equal(el('filter-bar').style.display, 'none');
  assert.equal(el('btn-group-dir').getAttribute('aria-pressed'), 'false');

  // 4) Close lightbox -> .webp hides copy-image button, .png restores it (#10-3).
  el('btn-inline-lb-close').click();
  assert.equal(lightbox.open, false);

  rows()[1].querySelector('.row-thumb-btn').click();
  assert.equal(lbCopyImgBtn.style.display, 'none', '.webp inline lightbox must hide copy-image button');
  el('btn-inline-lb-close').click();

  rows()[2].querySelector('.row-thumb-btn').click();
  assert.equal(lbCopyImgBtn.style.display, '', '.png inline lightbox must show copy-image button');
  el('btn-inline-lb-close').click();
});

test('inline image lightbox routes success and error feedback to #inline-lb-status instead of occluded #status-bar and clears on timer/close (P2-20)', async () => {
  const { env, timers } = createTimedPageSandbox('inline');
  const el = (id) => env.elements.get(id);
  const ariaNotes = [];
  env.sandbox.document.ariaNotify = (text, opts) => ariaNotes.push({ text, priority: opts?.priority });

  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const items = [
    {
      name: 'diagram.png',
      path: 'D:\\repo\\diagram.png',
      exists: true,
      isDirectory: false,
      size: 4096,
      ext: '.png',
      fileUri: 'file:///D:/repo/diagram.png',
    },
  ];
  emitToolResult(env, { title: '灯箱反馈测试', sourceDir: 'D:\\repo', maxVisible: 5, items });

  const statusBar = el('status-bar');
  const lbStatus = el('inline-lb-status');
  assert.ok(lbStatus, 'inline lightbox must expose #inline-lb-status');
  assert.equal(lbStatus.getAttribute('role'), 'status');
  assert.equal(lbStatus.textContent, '');

  // Open lightbox.
  el('list').querySelector('.row-thumb-btn').click();
  assert.equal(el('inline-img-lightbox').open, true);
  const previewReq = env.posted.findLast((m) => m.params?.name === 'preview_file_content');
  if (previewReq) {
    reply(env, previewReq.id, {
      structuredContent: { preview: { kind: 'image', dataUrl: 'data:image/png;base64,AA==', width: 640, height: 480 } },
    });
    await flush();
  }

  // 1) Success action inside lightbox renders into #inline-lb-status, NOT occluded #status-bar.
  el('btn-inline-lb-reveal').click();
  const revealReq = env.posted.findLast((m) => m.params?.name === 'reveal_in_explorer');
  assert.ok(revealReq);
  reply(env, revealReq.id, { structuredContent: { ok: true } });
  await flush();

  assert.match(lbStatus.textContent, /已在资源管理器中定位：diagram\.png/);
  assert.equal(lbStatus.classList.contains('is-error'), false);
  assert.equal(lbStatus.getAttribute('aria-live'), 'off');
  assert.equal(ariaNotes.at(-1)?.priority, 'normal');
  assert.equal(statusBar.classList.contains('show'), false, 'lightbox action must not write into occluded #status-bar');
  assert.equal(statusBar.textContent, '');

  const okTimer = timers.findLast((t) => t.ms === 3200 && !t.cleared);
  assert.ok(okTimer, 'normal lightbox status must schedule 3200ms auto-clear timer');
  okTimer.fn();
  assert.equal(lbStatus.textContent, '');
  assert.equal(lbStatus.title, '');

  // 2) Error action inside lightbox renders into #inline-lb-status with .is-error and 4500ms auto-clear.
  el('btn-inline-lb-open').click();
  const openReq = env.posted.findLast((m) => m.params?.name === 'open_in_system');
  assert.ok(openReq);
  reply(env, openReq.id, { isError: true, content: [{ type: 'text', text: '找不到关联程序' }] });
  await flush();

  assert.match(lbStatus.textContent, /找不到关联程序/);
  assert.equal(lbStatus.classList.contains('is-error'), true);
  assert.equal(ariaNotes.at(-1)?.priority, 'high');
  assert.equal(statusBar.classList.contains('show'), false);

  const errTimer = timers.findLast((t) => t.ms === 4500 && !t.cleared);
  assert.ok(errTimer, 'error lightbox status must schedule 4500ms auto-clear timer');
  errTimer.fn();
  assert.equal(lbStatus.textContent, '');
  assert.equal(lbStatus.classList.contains('is-error'), false);

  // 3) Copy path inside lightbox shows feedback in #inline-lb-status, and closing lightbox clears it immediately.
  el('btn-inline-lb-copy').click();
  const copyReq = env.posted.findLast((m) => m.params?.name === 'copy_text_to_clipboard');
  if (copyReq) {
    reply(env, copyReq.id, { structuredContent: { ok: true } });
  }
  await flush();
  assert.match(lbStatus.textContent, /已复制完整路径/);
  assert.equal(statusBar.classList.contains('show'), false);

  el('btn-inline-lb-close').click();
  assert.equal(el('inline-img-lightbox').open, false);
  assert.equal(lbStatus.textContent, '', 'closing inline lightbox must clear #inline-lb-status');
  assert.equal(lbStatus.classList.contains('is-error'), false);

  // 4) After closing lightbox, main list actions still route back to #status-bar.
  el('btn-copy-all').click();
  const copyAllReq = env.posted.findLast((m) => m.params?.name === 'copy_text_to_clipboard');
  if (copyAllReq) {
    reply(env, copyAllReq.id, { structuredContent: { ok: true } });
  }
  await flush();
  assert.equal(statusBar.classList.contains('show'), true);
  assert.match(statusBar.textContent, /已复制 1 条完整路径/);
  assert.equal(lbStatus.textContent, '');
});

test('inline context menu omits removed 在文件浏览器中定位 entry', async () => {
  const env = createPageSandbox(getTarget('inline'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    title: 'Git 改动：demo@main',
    sourceDir: 'D:\\repo',
    sourceMode: 'git',
    items: [
      {
        name: 'app.mjs',
        path: 'D:\\repo\\app.mjs',
        relativePath: 'app.mjs',
        parentDir: 'D:\\repo',
        parentExists: true,
        isDirectory: false,
        exists: true,
        ext: '.mjs',
        size: 120,
        fileUri: 'file:///D:/repo/app.mjs',
      },
    ],
  });
  await flush();

  const row = el('list').querySelector('.row');
  row.dispatch('contextmenu', { clientX: 12, clientY: 12 });
  const items = Array.from(el('ctx-menu').querySelectorAll('.ctx-item'));
  assert.equal(
    items.some((btn) => btn.textContent.includes('在文件浏览器中定位')),
    false,
    'context menu must not expose removed 在文件浏览器中定位 entry'
  );
});

test('inline checked mode keeps has-checked synced across collapsed dir groups, flashes #btn-attach-all, and restores focus on status-bar undo', async () => {
  const env = createPageSandbox(getTarget('inline'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    title: '分组勾选与撤销焦点',
    sourceDir: 'D:\\repo',
    groupByDir: true,
    maxVisible: 5,
    items: [
      { name: 'a.js', path: 'D:\\repo\\server\\a.js', relativePath: 'server/a.js', exists: true, size: 10, ext: '.js' },
      { name: 'b.js', path: 'D:\\repo\\ui\\b.js', relativePath: 'ui/b.js', exists: true, size: 10, ext: '.js' },
      { name: 'c.js', path: 'D:\\repo\\ui\\c.js', relativePath: 'ui/c.js', exists: true, size: 10, ext: '.js' },
      { name: 'd.js', path: 'D:\\repo\\ui\\d.js', relativePath: 'ui/d.js', exists: true, size: 10, ext: '.js' },
      { name: 'e.js', path: 'D:\\repo\\ui\\e.js', relativePath: 'ui/e.js', exists: true, size: 10, ext: '.js' },
      { name: 'f.js', path: 'D:\\repo\\ui\\f.js', relativePath: 'ui/f.js', exists: true, size: 10, ext: '.js' },
    ],
  });

  // 1) Check server/a.js, collapse server/ group, select ui/b.js -> #list.has-checked stays true AND ui/b.js actions remain Tab-focusable.
  const serverRow = el('list').querySelector('.row');
  serverRow.querySelector('.row-check').checked = true;
  serverRow.querySelector('.row-check').dispatch('change');
  el('list').querySelector('.dir-group-toggle').click();
  assert.equal(el('list').classList.contains('has-checked'), true, 'collapsed group checked item must keep .list.has-checked');
  const uiRow = el('list').querySelector('.row');
  uiRow.dispatch('click');
  assert.equal(
    Array.from(uiRow.querySelectorAll('.actions button')).every((b) => b.tabIndex === 0),
    true,
    'selected row action buttons stay Tab-focusable in checked mode'
  );

  // 2) #btn-attach-all passes triggerEl -> dedupes same-snapshot in-flight double-click and flashes .is-copied on success.
  const btnAttach = el('btn-attach-all');
  const attachCountBefore = env.posted.filter((m) => m.method === 'ui/update-model-context').length;
  btnAttach.click();
  btnAttach.click();
  assert.equal(
    env.posted.filter((m) => m.method === 'ui/update-model-context').length,
    attachCountBefore + 1,
    'same-snapshot in-flight double click on #btn-attach-all must be deduped'
  );
  const attachReq = env.posted.filter((m) => m.method === 'ui/update-model-context').at(-1);
  assert.ok(attachReq);
  reply(env, attachReq.id, {});
  await flush();
  assert.equal(btnAttach.classList.contains('is-copied'), true, '#btn-attach-all must receive triggerEl checkmark flash');

  // 3) Status-bar Undo after clear-check and after collapse restores focus to #list instead of body.
  el('btn-clear-check').click();
  const undoClearBtn = el('status-bar').querySelector('.status-bar-action');
  assert.ok(undoClearBtn);
  undoClearBtn.focus();
  undoClearBtn.click();
  assert.strictEqual(env.sandbox.document.activeElement, el('list'), 'clear-check undo must restore focus to #list');

  // Expand then collapse with checked item -> click collapse Undo -> focus returns to #list.
  el('collapse-bar').click();
  const lastRow = el('list').querySelectorAll('.row').at(-1);
  lastRow.querySelector('.row-check').checked = true;
  lastRow.querySelector('.row-check').dispatch('change');
  el('collapse-bar').click();
  const undoCollapseBtn = el('status-bar').querySelector('.status-bar-action');
  assert.ok(undoCollapseBtn);
  undoCollapseBtn.focus();
  undoCollapseBtn.click();
  assert.strictEqual(env.sandbox.document.activeElement, el('list'), 'collapse undo must restore focus to #list');
});

test('inline lightbox handles errors/onerror with retry, invalidates thumb cache by mtimeMs & refresh, and waits for exit animation before resetMenuHeight', async () => {
  const env = createPageSandbox(getTarget('inline'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    title: '图片灯箱体验回归',
    sourceDir: 'D:\\repo',
    items: [
      { name: 'pic.png', path: 'D:\\repo\\pic.png', exists: true, size: 1024, ext: '.png', mtimeMs: 1000 },
    ],
  });

  // Trigger thumbnail fetch by opening lightbox once with cached thumb via refresh/mtime check.
  const thumbReq1 = env.posted.find((m) => m.params?.name === 'get_image_thumbnails');
  if (thumbReq1) {
    reply(env, thumbReq1.id, { structuredContent: { thumbnails: { 'D:\\repo\\pic.png': 'data:image/jpeg;base64,OLD=' } } });
    await flush();
  }
  const thumbBtn = el('list').querySelector('.row-thumb-btn');
  assert.ok(thumbBtn);
  assert.equal(el('list').querySelector('.row-thumb-img').dataset.thumbKey, 'd:\\repo\\pic.png\u00001000');

  // 1) Open lightbox -> preview_file_content fails with raw error -> hides blurry thumb, shows humanized error + Retry.
  thumbBtn.focus();
  thumbBtn.click();
  assert.equal(el('inline-img-lightbox').open, true);
  const previewReq1 = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  reply(env, previewReq1.id, { isError: true, content: [{ type: 'text', text: 'EACCES: permission denied' }] });
  await flush();
  assert.equal(el('inline-lb-img').style.display, 'none', 'failed preview must hide blurry fallback thumbnail');
  assert.equal(el('inline-lb-loading').classList.contains('is-error'), true);
  assert.match(el('inline-lb-loading').textContent, /权限不足/);
  const retryBtn = el('inline-lb-loading').querySelector('.inline-lb-retry-btn');
  assert.ok(retryBtn, 'failed lightbox must expose 重试 button');

  // Clicking 重试 reloads HD preview cleanly.
  retryBtn.click();
  const previewReq2 = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  assert.notEqual(previewReq2.id, previewReq1.id);
  reply(env, previewReq2.id, {
    structuredContent: { preview: { kind: 'image', dataUrl: 'data:image/png;base64,GOOD=', width: 640, height: 480 } },
  });
  await flush();
  assert.equal(el('inline-lb-img').style.display, 'block');
  assert.equal(el('inline-lb-loading').style.display, 'none');

  // 2) Img decode error (onerror) hides image and renders error + Retry.
  el('inline-lb-img').dispatch('error');
  assert.equal(el('inline-lb-img').style.display, 'none');
  assert.equal(el('inline-lb-loading').classList.contains('is-error'), true);
  assert.ok(el('inline-lb-loading').querySelector('.inline-lb-retry-btn'));

  // 3) Closing lightbox waits for exit animation before resetting height, and skips reset if ctxMenu is open.
  let finishAnim;
  const animPromise = new Promise((r) => { finishAnim = r; });
  el('inline-img-lightbox').getAnimations = () => [{ playState: 'running', finished: animPromise }];
  const sizesBeforeClose = env.posted.filter((m) => m.method === 'ui/notifications/size-changed').length;
  el('btn-inline-lb-close').click();
  assert.equal(el('inline-img-lightbox').open, false);
  assert.equal(
    env.posted.filter((m) => m.method === 'ui/notifications/size-changed').length,
    sizesBeforeClose,
    'resetMenuHeight must wait until lightbox exit animation completes'
  );
  assert.strictEqual(env.sandbox.document.activeElement, thumbBtn, 'closing lightbox restores focus to trigger');

  finishAnim();
  await flush();
  await flush();
  assert.ok(
    env.posted.filter((m) => m.method === 'ui/notifications/size-changed').length > sizesBeforeClose,
    'resetMenuHeight fires after exit animation finishes'
  );

  // 4) Refresh with updated mtimeMs invalidates thumb cache key and clears stale cached thumbnail.
  el('btn-refresh').click();
  const refreshThumbReq = env.posted.filter((m) => m.params?.name === 'refresh_inline_files').at(-1);
  reply(env, refreshThumbReq.id, {
    structuredContent: {
      items: [
        { name: 'pic.png', path: 'D:\\repo\\pic.png', exists: true, size: 2048, ext: '.png', mtimeMs: 2000 },
      ],
    },
  });
  await flush();
  assert.equal(el('list').querySelector('.row-thumb-img').dataset.thumbKey, 'd:\\repo\\pic.png\u00002000');
  assert.equal(el('list').querySelector('.row-thumb-img').classList.contains('is-loaded'), false, 'mtimeMs change + refresh must bypass stale thumb cache');
});
