import test from 'node:test';
import assert from 'node:assert/strict';
import { answerInitialize, createPageSandbox, createTimedPageSandbox, emitToolResult, flush, getTarget, installManualTimers, reply } from './helpers/ui-browser-harness.mjs';

test('browser scrolls on Shift+Arrow range selection, omits invalid aria-selected on rows, restores focus, and refreshes on trash error', async () => {
  const env = createPageSandbox(getTarget('browser'));
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const entries = [
    { name: 'a.txt', path: 'D:\\repo\\a.txt', exists: true, isDirectory: false, ext: '.txt', size: 10 },
    { name: 'b.txt', path: 'D:\\repo\\b.txt', exists: true, isDirectory: false, ext: '.txt', size: 20 },
    { name: 'c.txt', path: 'D:\\repo\\c.txt', exists: true, isDirectory: false, ext: '.txt', size: 30 },
  ];
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries,
      totalCount: 3,
      truncated: false,
    },
    roots: [
      { label: 'repo', path: 'D:\\repo', category: 'workspace', badge: '工作区' },
      { label: '反重力产出 (brain)', path: 'C:\\brain', category: 'artifacts', badge: '产物' },
    ],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: ['C:\\brain'] },
  });

  const listEl = env.elements.get('list-container');
  const rows = listEl.querySelectorAll('.file-row');
  assert.equal(rows.length, 3);
  // P1-3: .file-row has no option/row ARIA role, so it must not carry aria-selected.
  assert.equal(rows.every((r) => r.getAttribute('aria-selected') === null), true);

  // P0-2: Shift+ArrowDown / Shift+ArrowUp range selection must scroll matched row into view.
  const scrolled = [];
  for (const r of rows) {
    r.scrollIntoView = (opts) => scrolled.push({ path: r.dataset.path, opts });
  }
  rows[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: 'ArrowDown', shiftKey: true, preventDefault() {} });
  assert.equal(rows[1].classList.contains('selected'), true);
  assert.equal(rows[1].getAttribute('aria-selected'), null);
  assert.equal(scrolled.at(-1)?.path, 'D:\\repo\\b.txt');
  assert.equal(scrolled.at(-1)?.opts?.block, 'nearest');

  env.emitWindowEvent('keydown', { key: 'ArrowDown', shiftKey: true, preventDefault() {} });
  assert.equal(rows[2].classList.contains('selected'), true);
  assert.equal(scrolled.at(-1)?.path, 'D:\\repo\\c.txt');
  assert.equal(scrolled.at(-1)?.opts?.block, 'nearest');

  env.emitWindowEvent('keydown', { key: 'ArrowUp', shiftKey: true, preventDefault() {} });
  assert.equal(scrolled.at(-1)?.path, 'D:\\repo\\b.txt');
  assert.equal(scrolled.at(-1)?.opts?.block, 'nearest');

  // P1-3: btn-batch-clear hiding batch-bar returns focus to list-container.
  const btnBatchClear = env.elements.get('btn-batch-clear');
  btnBatchClear.focus();
  assert.strictEqual(env.sandbox.document.activeElement, btnBatchClear);
  btnBatchClear.click();
  assert.equal(env.elements.get('batch-bar').style.display, 'none');
  assert.strictEqual(env.sandbox.document.activeElement, listEl);

  // P1-3: path-input Escape returns focus to btn-edit-path; Enter returns focus to list-container.
  const btnEditPath = env.elements.get('btn-edit-path');
  const pathInput = env.elements.get('path-input');
  btnEditPath.click();
  assert.strictEqual(env.sandbox.document.activeElement, pathInput);
  pathInput.dispatch('keydown', { key: 'Escape', preventDefault() {} });
  assert.equal(pathInput.style.display, 'none');
  assert.strictEqual(env.sandbox.document.activeElement, btnEditPath);

  btnEditPath.click();
  pathInput.value = 'D:\\repo';
  pathInput.dispatch('keydown', { key: 'Enter', preventDefault() {} });
  assert.equal(pathInput.style.display, 'none');
  assert.strictEqual(env.sandbox.document.activeElement, listEl);
  const navReq = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  reply(env, navReq.id, {
    structuredContent: {
      mode: 'directory',
      listing: {
        currentPath: 'D:\\repo',
        parentPath: 'D:\\',
        breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
        entries,
        totalCount: 3,
        truncated: false,
      },
      roots: [
        { label: 'repo', path: 'D:\\repo', category: 'workspace', badge: '工作区' },
        { label: '反重力产出 (brain)', path: 'C:\\brain', category: 'artifacts', badge: '产物' },
      ],
      prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: ['C:\\brain'] },
    },
  });
  await flush();

  // P1-5: pinned artifacts root still exposes "取消收藏此目录" in its context menu.
  const rootChips = env.elements.get('roots-bar').querySelectorAll('.root-chip');
  const artChip = rootChips.find((c) => c.textContent.includes('brain'));
  assert.ok(artChip);
  artChip.dispatch('contextmenu', { clientX: 20, clientY: 20, preventDefault() {}, stopPropagation() {} });
  const menuText = env.elements.get('ctx-menu').textContent;
  assert.match(menuText, /取消收藏此目录/);
  env.emitWindowEvent('keydown', { key: 'Escape', preventDefault() {} });

  // P1-5 & P1-3: batch trash failure closes dialog, refreshes directory, and keeps focus on list-container.
  const freshRows = listEl.querySelectorAll('.file-row');
  freshRows[0].dispatch('click');
  freshRows[1].dispatch('click', { shiftKey: true });
  env.elements.get('btn-batch-trash').click();
  assert.strictEqual(
    env.sandbox.document.activeElement,
    env.elements.get('btn-action-cancel'),
    'destructive trash confirm dialog must focus the safe Cancel button by default'
  );
  const listCallsBefore = env.posted.filter((m) => m.params?.name === 'list_directory').length;
  env.elements.get('btn-action-confirm').click();
  const trashReq = env.posted.filter((m) => m.params?.name === 'trash_entries').at(-1);
  assert.ok(trashReq);
  reply(env, trashReq.id, { isError: true, content: [{ type: 'text', text: 'b.txt 正在被占用' }] });
  await flush();
  assert.equal(env.elements.get('action-dialog').open, false);
  assert.equal(env.posted.filter((m) => m.params?.name === 'list_directory').length, listCallsBefore + 1);
  const refreshReq = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  reply(env, refreshReq.id, {
    structuredContent: {
      mode: 'directory',
      listing: {
        currentPath: 'D:\\repo',
        parentPath: 'D:\\',
        breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
        entries: [entries[1], entries[2]],
        totalCount: 2,
        truncated: false,
      },
    },
  });
  await flush();
  assert.equal(listEl.querySelectorAll('.file-row').length, 2);
  assert.strictEqual(env.sandbox.document.activeElement, listEl);
});

test('browser pref persistence ignores stale out-of-order responses and isolates concurrent keys', async () => {
  const env = createPageSandbox(getTarget('browser'));
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }],
      entries: [],
      totalCount: 0,
      truncated: false,
    },
    roots: [],
    prefs: {
      showHidden: false,
      folderDoubleClick: 'enter',
      terminalApp: 'auto',
      wtMode: 'new_tab',
      pinnedPaths: [],
    },
  });

  const selTerm = env.elements.get('sel-terminal-app');
  const chkHidden = env.elements.get('chk-hidden');

  // 1) Rapid same-key switches: slower first response must not overwrite newer second response.
  selTerm.value = 'gitbash';
  selTerm.dispatch('change');
  selTerm.value = 'pwsh';
  selTerm.dispatch('change');

  const prefReqs = env.posted.filter((m) => m.params?.name === 'update_browser_prefs');
  assert.equal(prefReqs.length, 2);
  reply(env, prefReqs[1].id, { structuredContent: { prefs: { terminalApp: 'pwsh', wtMode: 'new_tab', showHidden: false } } });
  await flush();
  assert.equal(selTerm.value, 'pwsh');

  reply(env, prefReqs[0].id, { structuredContent: { prefs: { terminalApp: 'gitbash', wtMode: 'new_tab', showHidden: false } } });
  await flush();
  assert.equal(selTerm.value, 'pwsh', 'stale terminalApp response must not clobber newer value');

  // 2) Concurrent distinct keys: resolving terminalApp with old showHidden must not clobber in-flight chkHidden, and failure rolls back cleanly.
  selTerm.value = 'wt';
  selTerm.dispatch('change');
  chkHidden.checked = true;
  chkHidden.dispatch('change');

  const reqTerm = env.posted.filter((m) => m.params?.name === 'update_browser_prefs').at(-2);
  const reqHidden = env.posted.filter((m) => m.params?.name === 'update_browser_prefs').at(-1);
  reply(env, reqTerm.id, { structuredContent: { prefs: { terminalApp: 'wt', wtMode: 'new_tab', showHidden: false } } });
  await flush();
  assert.equal(selTerm.value, 'wt');
  assert.equal(chkHidden.checked, true, 'unrelated pref response must not overwrite in-flight showHidden toggle');

  reply(env, reqHidden.id, { isError: true, content: [{ type: 'text', text: '磁盘只读' }] });
  await flush();
  assert.equal(chkHidden.checked, false, 'failed showHidden save must roll back to baseline false');
});

test('browser preserves shortcuts after partial selection deletion and returns focus to list on Arrow navigation', async () => {
  const env = createPageSandbox(getTarget('browser'));
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const makeListing = (entries) => ({
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries,
      totalCount: entries.length,
      truncated: false,
    },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });

  const a = { name: 'a.txt', path: 'D:\\repo\\a.txt', isDirectory: false, size: 10, mtimeMs: 100, ext: '.txt' };
  const b = { name: 'b.txt', path: 'D:\\repo\\b.txt', isDirectory: false, size: 20, mtimeMs: 200, ext: '.txt' };
  const c = { name: 'c.txt', path: 'D:\\repo\\c.txt', isDirectory: false, size: 30, mtimeMs: 300, ext: '.txt' };

  emitToolResult(env, makeListing([a, b, c]));

  const listEl = env.elements.get('list-container');
  const copyCalls = () => env.posted.filter((m) => m.params?.name === 'copy_text_to_clipboard');

  // 1) Multi-select a.txt + b.txt (making b.txt the active selectedPath), then refresh with b.txt externally removed.
  const rows = listEl.querySelectorAll('.file-row');
  rows[0].dispatch('click');
  rows[1].dispatch('click', { metaKey: true });
  assert.equal(env.elements.get('batch-bar').style.display, 'none', 'Meta+Click alone must not multi-select');
  rows[0].dispatch('click');
  rows[1].dispatch('click', { ctrlKey: true });
  assert.equal(env.elements.get('batch-bar').style.display, 'flex');

  env.elements.get('btn-refresh').click();
  const refreshReq = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  reply(env, refreshReq.id, { structuredContent: makeListing([a, c]) });
  await flush();

  // Surviving selected item a.txt must become selectedPath so Ctrl+C and Delete stay responsive.
  let metaCopyPrevented = false;
  env.emitWindowEvent('keydown', {
    key: 'c',
    metaKey: true,
    target: listEl,
    preventDefault() { metaCopyPrevented = true; },
  });
  assert.equal(metaCopyPrevented, false, 'Meta+C alone must not trigger Ctrl+C');
  assert.equal(copyCalls().length, 0);

  let copyPrevented = false;
  env.emitWindowEvent('keydown', {
    key: 'c',
    ctrlKey: true,
    target: listEl,
    preventDefault() { copyPrevented = true; },
  });
  assert.equal(copyPrevented, true);
  assert.equal(copyCalls().length, 1);
  assert.equal(copyCalls()[0].params.arguments.text, 'D:\\repo\\a.txt');

  env.emitWindowEvent('keydown', { key: 'Delete', target: listEl, preventDefault() {} });
  assert.equal(env.elements.get('action-dialog').open, true);
  assert.match(env.elements.get('action-dialog-desc').textContent, /a\.txt/);
  env.elements.get('btn-action-cancel').click();
  assert.equal(env.elements.get('action-dialog').open, false);

  // 2) Focus on a row mini-btn or batch-bar button + ArrowDown/ArrowUp must return focus to list-container.
  const row0RevealBtn = listEl.querySelectorAll('.file-row')[0].querySelector('.mini-btn');
  assert.ok(row0RevealBtn);
  row0RevealBtn.focus();
  assert.strictEqual(env.sandbox.document.activeElement, row0RevealBtn);

  env.emitWindowEvent('keydown', { key: 'ArrowDown', target: row0RevealBtn, preventDefault() {} });
  assert.strictEqual(
    env.sandbox.document.activeElement,
    listEl,
    'ArrowDown must move focus from row action button back to list-container'
  );
  assert.equal(listEl.querySelector('.file-row.selected')?.dataset.path, 'D:\\repo\\c.txt');

  // Pressing Space now opens Quick Look on c.txt instead of activating row0RevealBtn.
  let spacePrevented = false;
  env.emitWindowEvent('keydown', {
    key: ' ',
    target: env.sandbox.document.activeElement,
    preventDefault() { spacePrevented = true; },
  });
  assert.equal(spacePrevented, true);
  assert.equal(env.elements.get('quick-look-dialog').open, true);
  assert.equal(env.elements.get('ql-title').textContent, 'c.txt');

  // Closing Quick Look before preview_file_content rejects must ignore the stale error cleanly.
  const qlReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  env.elements.get('btn-ql-close').click();
  assert.equal(env.elements.get('quick-look-dialog').open, false);
  env.elements.get('ql-body').replaceChildren();
  reply(env, qlReq.id, { isError: true, content: [{ type: 'text', text: 'stale preview failure' }] });
  await flush();
  assert.equal(env.elements.get('ql-body').children.length, 0);

  // Shift+ArrowUp from focused batch toolbar button also moves focus to list-container.
  const rowsForBatch = listEl.querySelectorAll('.file-row');
  rowsForBatch[0].dispatch('click');
  rowsForBatch[1].dispatch('click', { ctrlKey: true });
  assert.equal(env.elements.get('batch-bar').style.display, 'flex');
  const btnBatchTrash = env.elements.get('btn-batch-trash');
  btnBatchTrash.focus();
  assert.strictEqual(env.sandbox.document.activeElement, btnBatchTrash);
  env.emitWindowEvent('keydown', { key: 'ArrowUp', shiftKey: true, target: btnBatchTrash, preventDefault() {} });
  assert.strictEqual(env.sandbox.document.activeElement, listEl);
});

test('browser preserves error toast class during exit, sets breadcrumb semantics, roves tab/row-action tabIndex, guards clean cache and missing conversationId', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const { timers } = installManualTimers(env);

  const toastEl = env.elements.get('toast');
  let popoverOpen = false;
  toastEl.matches = (sel) => sel === ':popover-open' && popoverOpen;
  toastEl.showPopover = () => {
    popoverOpen = true;
  };
  toastEl.hidePopover = () => {
    popoverOpen = false;
  };

  answerInitialize(env, { message: {}, updateModelContext: {} }, { theme: 'dark' });
  await flush();

  // Tablist starts with roving tabIndex 0 / -1 and breadcrumbs has navigation landmark.
  const tabDir = env.elements.get('tab-dir');
  const tabArtifacts = env.elements.get('tab-artifacts');
  const breadcrumbsEl = env.elements.get('breadcrumbs');
  assert.equal(tabDir.tabIndex, 0);
  assert.equal(tabArtifacts.tabIndex, -1);
  assert.equal(breadcrumbsEl.getAttribute('role'), 'navigation');

  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo\\nested',
      parentPath: 'D:\\repo',
      breadcrumbs: [
        { name: 'D:\\', path: 'D:\\' },
        { name: 'repo', path: 'D:\\repo' },
        { name: 'nested', path: 'D:\\repo\\nested' },
      ],
      entries: [
        { name: 'alpha.md', path: 'D:\\repo\\nested\\alpha.md', isDirectory: false, size: 10, mtimeMs: 1000, ext: '.md' },
        { name: 'beta.md', path: 'D:\\repo\\nested\\beta.md', isDirectory: false, size: 20, mtimeMs: 1000, ext: '.md' },
        { name: 'gamma.md', path: 'D:\\repo\\nested\\gamma.md', isDirectory: false, size: 30, mtimeMs: 1000, ext: '.md' },
      ],
      totalCount: 3,
      truncated: false,
    },
    roots: [],
    prefs: {
      showHidden: false,
      folderDoubleClick: 'enter',
      pinnedPaths: [],
      sortBy: 'name',
      sortDir: 'asc',
      terminalApp: 'auto',
      wtMode: 'new_tab',
    },
  });
  await flush();

  // Last breadcrumb carries aria-current="page".
  const crumbs = breadcrumbsEl.querySelectorAll('.crumb-btn');
  assert.equal(crumbs.length, 3);
  assert.equal(crumbs[0].getAttribute('aria-current'), null);
  assert.equal(crumbs[2].getAttribute('aria-current'), 'page');

  // Row-action buttons carry disambiguated aria-labels and avoid Tab-stop explosion.
  const rows = env.elements.get('list-container').querySelectorAll('.file-row');
  const rowBtnTabs = (row) => row.querySelectorAll('.row-actions button').map((b) => b.tabIndex);
  assert.ok(rows[0].querySelectorAll('.row-actions button')[0].getAttribute('aria-label').includes('alpha.md'));
  assert.equal(rowBtnTabs(rows[0]).every((t) => t === 0), true, 'first row actions focusable when nothing selected');
  assert.equal(rowBtnTabs(rows[1]).every((t) => t === -1), true);
  assert.equal(rowBtnTabs(rows[2]).every((t) => t === -1), true);

  // Single selection exposes only selected row actions to Tab order.
  rows[1].dispatch('click');
  assert.equal(rowBtnTabs(rows[0]).every((t) => t === -1), true);
  assert.equal(rowBtnTabs(rows[1]).every((t) => t === 0), true);
  assert.equal(rowBtnTabs(rows[2]).every((t) => t === -1), true);

  // Multi-selection removes all row actions from Tab order so Tab goes straight to batch-bar.
  rows[2].dispatch('click', { ctrlKey: true });
  assert.equal(rowBtnTabs(rows[0]).every((t) => t === -1), true);
  assert.equal(rowBtnTabs(rows[1]).every((t) => t === -1), true);
  assert.equal(rowBtnTabs(rows[2]).every((t) => t === -1), true);

  // cleanPastedCache disables button while in-flight to prevent double-click duplicate prune calls.
  const btnClean = env.elements.get('btn-clean-cache');
  btnClean.click();
  btnClean.click();
  const pruneReqs = env.posted.filter((m) => m.params?.name === 'manage_pasted_cache' && m.params?.arguments?.action === 'prune');
  assert.equal(pruneReqs.length, 1);
  assert.equal(btnClean.disabled, true);
  reply(env, pruneReqs[0].id, { isError: true, content: [{ type: 'text', text: '磁盘繁忙' }] });
  await flush();
  assert.equal(btnClean.disabled, false);

  // Error toast keeps .error class while fading out so exit transition does not flash neutral background.
  assert.equal(toastEl.classList.contains('error'), true);
  assert.equal(toastEl.classList.contains('show'), true);
  timers.at(-1).fn();
  assert.equal(popoverOpen, false);
  assert.equal(toastEl.classList.contains('show'), false);
  assert.equal(toastEl.classList.contains('error'), true);

  // Switching to artifacts via ArrowRight updates roving tabIndex and tolerates missing conversationId.
  tabDir.dispatch('keydown', { key: 'ArrowRight' });
  assert.equal(tabDir.tabIndex, -1);
  assert.equal(tabArtifacts.tabIndex, 0);
  const artReq = env.posted.filter((m) => m.params?.name === 'get_recent_artifacts').at(-1);
  reply(env, artReq.id, {
    structuredContent: {
      mode: 'artifacts',
      artifacts: {
        items: [{ name: 'orphan.md', path: 'D:\\brain\\orphan.md', relativePath: 'orphan.md', isDirectory: false, size: 5, mtimeMs: 1000 }],
      },
      roots: [],
    },
  });
  await flush();
  const artRows = env.elements.get('list-container').querySelectorAll('.file-row');
  assert.equal(artRows.length, 1);
  assert.equal(artRows[0].querySelector('.file-sub').textContent, 'orphan.md');
});

test('browser UX polish: auto folder naming, breadcrumb click edit, Escape prefs, Ctrl+F search, Quick Look Space guards, slow-load aria-busy, and ctx-menu inert', async () => {
  const { env, timers } = createTimedPageSandbox('browser');

  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const makeDir = (dirPath, entries) => ({
    mode: 'directory',
    listing: {
      currentPath: dirPath,
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: dirPath.slice(3), path: dirPath }],
      entries,
      totalCount: entries.length,
      filteredCount: entries.length,
      truncated: false,
    },
    roots: [{ label: 'demo', path: dirPath, category: 'pinned' }],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [dirPath], sortBy: 'name', sortDir: 'asc' },
  });

  emitToolResult(env, makeDir('D:\\demo', [
    { name: '新建文件夹', path: 'D:\\demo\\新建文件夹', isDirectory: true, size: 0, mtimeMs: 1700000000000 },
    { name: 'notes.txt', path: 'D:\\demo\\notes.txt', isDirectory: false, ext: '.txt', size: 128, mtimeMs: 1700000000000 },
  ]));
  await flush();

  // 1) New folder auto-increments colliding default name.
  env.elements.get('btn-new-folder').click();
  assert.equal(env.elements.get('action-dialog-input').value, '新建文件夹 (2)');
  env.elements.get('btn-action-cancel').click();

  // 2) Clicking blank area inside breadcrumbs enters path edit mode.
  const breadcrumbs = env.elements.get('breadcrumbs');
  const pathInput = env.elements.get('path-input');
  breadcrumbs.dispatch('click', { target: breadcrumbs });
  assert.equal(pathInput.style.display, 'block');
  pathInput.dispatch('keydown', { key: 'Escape' });
  assert.equal(pathInput.style.display, 'none');

  // 3) Escape closes open prefs drawer; Ctrl+F focuses search; recursive toggle updates placeholder.
  const btnPrefs = env.elements.get('btn-prefs');
  const prefsBar = env.elements.get('prefs-bar');
  btnPrefs.click();
  assert.equal(prefsBar.classList.contains('open'), true);
  env.emitWindowEvent('keydown', { key: 'Escape', target: env.elements.get('list-container') });
  assert.equal(prefsBar.classList.contains('open'), false);

  const searchInput = env.elements.get('search-input');
  let shiftFPrevented = false;
  env.emitWindowEvent('keydown', { key: 'f', ctrlKey: true, shiftKey: true, target: env.elements.get('list-container'), preventDefault() { shiftFPrevented = true; } });
  assert.equal(shiftFPrevented, false, 'Ctrl+Shift+F must not be hijacked');
  let metaFPrevented = false;
  env.emitWindowEvent('keydown', { key: 'f', metaKey: true, target: env.elements.get('list-container'), preventDefault() { metaFPrevented = true; } });
  assert.equal(metaFPrevented, false, 'Meta+F alone must not trigger Ctrl+F');
  assert.notStrictEqual(env.sandbox.document.activeElement, searchInput);
  env.emitWindowEvent('keydown', { key: 'f', ctrlKey: true, target: env.elements.get('list-container') });
  assert.strictEqual(env.sandbox.document.activeElement, searchInput);

  env.elements.get('btn-recursive').click();
  assert.match(searchInput.placeholder, /当前目录及子目录/);

  // 4) Quick Look Space guard ignores repeat & Shift+Space, preserves scrollable ql-body paging, and closes cleanly on fresh Space.
  const rows = env.elements.get('list-container').querySelectorAll('.file-row');
  rows[1].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: env.elements.get('list-container') });
  const qlDialog = env.elements.get('quick-look-dialog');
  assert.equal(qlDialog.open, true);

  qlDialog.dispatch('keydown', { key: ' ', repeat: true, target: qlDialog });
  assert.equal(qlDialog.open, true, 'repeat Space must not immediately close Quick Look');

  qlDialog.dispatch('keydown', { key: ' ', shiftKey: true, target: qlDialog });
  assert.equal(qlDialog.open, true, 'Shift+Space must not close Quick Look');

  const qlBody = env.elements.get('ql-body');
  qlBody.scrollHeight = 800;
  qlBody.clientHeight = 200;
  qlDialog.dispatch('keydown', { key: ' ', target: qlBody });
  assert.equal(qlDialog.open, true, 'Space inside scrollable ql-body must preserve scrolling');

  let stopped = false;
  qlDialog.dispatch('keydown', { key: ' ', target: qlDialog, stopPropagation() { stopped = true; } });
  assert.equal(stopped, true);
  assert.equal(qlDialog.open, false);

  // 5) Slow refresh sets aria-busy, swaps is-spin-once -> is-spinning at 160ms, and clears on response.
  const listEl = env.elements.get('list-container');
  const btnRefresh = env.elements.get('btn-refresh');
  const loadingBar = env.elements.get('loading-bar');
  btnRefresh.click();
  assert.equal(listEl.getAttribute('aria-busy'), 'true');
  assert.equal(btnRefresh.classList.contains('is-spin-once'), true);
  const slowTimer = timers.findLast((t) => t.ms === 160 && !t.cleared);
  assert.ok(slowTimer);
  slowTimer.fn();
  assert.equal(loadingBar.classList.contains('active'), true);
  assert.equal(btnRefresh.classList.contains('is-spin-once'), false);
  assert.equal(btnRefresh.classList.contains('is-spinning'), true);

  const listReq = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  reply(env, listReq.id, { structuredContent: makeDir('D:\\demo', []) });
  await flush();
  assert.equal(listEl.getAttribute('aria-busy'), null);
  assert.equal(loadingBar.classList.contains('active'), false);
  assert.equal(btnRefresh.classList.contains('is-spinning'), false);

  // 6) Context menu marks inert on close and ignores stale clicks; flashButtonCopied under reduced motion clears via cancellable timer.
  const ctxMenuEl = env.elements.get('ctx-menu');
  assert.equal(ctxMenuEl.inert, true);
  const rootChip = env.elements.get('roots-bar').querySelector('.root-chip');
  if (rootChip) {
    rootChip.dispatch('contextmenu', { clientX: 20, clientY: 20 });
    assert.equal(ctxMenuEl.inert, false);
    env.emitWindowEvent('keydown', { key: 'Escape' });
    assert.equal(ctxMenuEl.inert, true);
  }

  env.sandbox.window.matchMedia = () => ({ matches: true });
  const { flashButtonCopied } = env.sandbox.window.WinExplorerUtils;
  flashButtonCopied(btnRefresh);
  assert.equal(btnRefresh.classList.contains('is-copied'), true);
  const firstCopiedTimer = timers.findLast((t) => t.ms === 1150 && !t.cleared);
  assert.ok(firstCopiedTimer);
  flashButtonCopied(btnRefresh);
  assert.equal(firstCopiedTimer.cleared, true, 're-triggering flashButtonCopied must cancel prior timer');
  const secondCopiedTimer = timers.findLast((t) => t.ms === 1150 && !t.cleared);
  secondCopiedTimer.fn();
  assert.equal(btnRefresh.classList.contains('is-copied'), false);
});

test('browser search, sort, refresh, and showHidden honor in-flight viewIntent instead of reverting to stale state', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const { timers } = installManualTimers(env);
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const makeDirPayload = (dirPath, names) => ({
    mode: 'directory',
    listing: {
      currentPath: dirPath,
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:', path: 'D:\\' }, { name: dirPath.split('\\').pop(), path: dirPath }],
      entries: names.map((name) => ({
        name,
        path: `${dirPath}\\${name}`,
        isDirectory: !name.includes('.'),
        size: 16,
        mtimeMs: 1000,
        ext: name.includes('.') ? `.${name.split('.').pop()}` : '',
      })),
      totalCount: names.length,
      truncated: false,
    },
    roots: [{ label: 'slow-b', path: 'D:\\slow-b', category: 'pinned', badge: '收藏' }],
    prefs: { showHidden: false, sortBy: 'name', sortDir: 'asc' },
  });

  emitToolResult(env, makeDirPayload('D:\\slow-a', ['a.md', 'sub']));
  await flush();

  const listCalls = () => env.posted.filter((m) => m.params?.name === 'list_directory');
  const artCalls = () => env.posted.filter((m) => m.params?.name === 'get_recent_artifacts');

  // 1) Click Artifacts tab (in-flight; state.mode is still 'directory'), then immediately type a search query.
  env.elements.get('tab-artifacts').click();
  assert.equal(artCalls().length, 1);
  const listCountBefore = listCalls().length;

  const searchInput = env.elements.get('search-input');
  searchInput.value = 'plan';
  searchInput.dispatch('input');
  timers.findLast((t) => t.ms === 160 && !t.cleared).fn();

  assert.equal(listCalls().length, listCountBefore, 'searching during in-flight artifacts switch must not call list_directory');
  assert.equal(artCalls().length, 2);
  assert.equal(artCalls().at(-1).params.arguments.query, 'plan');

  // Refreshing and toggling showHidden during in-flight artifacts switch must stay on artifacts and not revert to directory.
  env.elements.get('btn-refresh').click();
  assert.equal(listCalls().length, listCountBefore);
  assert.equal(artCalls().length, 3);
  assert.equal(artCalls().at(-1).params.arguments.forceRefresh, true);
  assert.equal(artCalls().at(-1).params.arguments.query, 'plan');

  const chkHidden = env.elements.get('chk-hidden');
  chkHidden.checked = true;
  chkHidden.dispatch('change');
  const prefReq = env.posted.filter((m) => m.params?.name === 'update_browser_prefs').at(-1);
  reply(env, prefReq.id, { structuredContent: { prefs: { showHidden: true, sortBy: 'name', sortDir: 'asc' } } });
  await flush();
  assert.equal(listCalls().length, listCountBefore, 'showHidden change during in-flight artifacts load must not cancel artifacts');

  // Final artifacts response arrives and preserves the user's in-flight search query (also drain superseded requests).
  for (const stale of artCalls().slice(0, -1)) {
    reply(env, stale.id, { structuredContent: { mode: 'artifacts', artifacts: { items: [] } } });
  }
  reply(env, artCalls().at(-1).id, {
    structuredContent: {
      mode: 'artifacts',
      artifacts: { items: [{ name: 'plan.md', path: 'D:\\plan.md', exists: true, isDirectory: false }] },
    },
  });
  await flush();
  assert.equal(searchInput.value, 'plan', 'in-flight search query must not be cleared on artifacts arrival');
  assert.equal(env.elements.get('tab-artifacts').classList.contains('active'), true);

  // 2) Switch back to directory D:\slow-a, then start navigating to slow directory D:\slow-b (in-flight).
  env.elements.get('tab-dir').click();
  reply(env, listCalls().at(-1).id, { structuredContent: makeDirPayload('D:\\slow-a', ['a.md']) });
  await flush();

  const slowBChip = Array.from(env.elements.get('roots-bar').querySelectorAll('.root-chip')).find((c) =>
    c.textContent.includes('slow-b')
  );
  assert.ok(slowBChip);
  slowBChip.click();
  assert.equal(listCalls().at(-1).params.arguments.path, 'D:\\slow-b');

  // While D:\slow-b is still loading (state.currentPath is still D:\slow-a), change sort and then search.
  const selSort = env.elements.get('sel-sort');
  selSort.value = 'mtime:desc';
  selSort.dispatch('change');
  assert.equal(listCalls().at(-1).params.arguments.path, 'D:\\slow-b', 'sort during slow nav must target viewIntent.path');
  assert.equal(listCalls().at(-1).params.arguments.sortBy, 'mtime');

  searchInput.value = 'report';
  searchInput.dispatch('input');
  timers.findLast((t) => t.ms === 160 && !t.cleared).fn();
  const reqSearchB = listCalls().at(-1);
  assert.equal(reqSearchB.params.arguments.path, 'D:\\slow-b', 'search during slow nav must target viewIntent.path');
  assert.equal(reqSearchB.params.arguments.query, 'report');

  for (const stale of listCalls().slice(-3, -1)) {
    reply(env, stale.id, { structuredContent: makeDirPayload('D:\\slow-b', []) });
  }
  reply(env, reqSearchB.id, { structuredContent: makeDirPayload('D:\\slow-b', ['report.md']) });
  await flush();
  assert.equal(env.elements.get('btn-back').disabled, false, 'history entry for D:\\slow-b must be preserved across in-flight search');

  // 3) Navigating back (historyIdx=0) and pressing F5 while in-flight must target D:\slow-a and still update historyIdx.
  env.elements.get('btn-back').click();
  const reqBack = listCalls().at(-1);
  assert.equal(reqBack.params.arguments.path, 'D:\\slow-a');
  env.emitWindowEvent('keydown', { key: 'F5', target: env.elements.get('list-container'), preventDefault() {} });
  const reqF5Back = listCalls().at(-1);
  assert.equal(reqF5Back.params.arguments.path, 'D:\\slow-a');
  assert.equal(reqF5Back.params.arguments.forceRefresh, true);
  reply(env, reqBack.id, { structuredContent: makeDirPayload('D:\\slow-a', []) });
  reply(env, reqF5Back.id, { structuredContent: makeDirPayload('D:\\slow-a', ['a.md']) });
  await flush();
  assert.equal(env.elements.get('btn-forward').disabled, false, 'historyIdx must still advance on F5 during in-flight history nav');
});

test('browser global view offers Quick Look, invalid-pin unpin menu, Shift range batch bar, and F2 rename', async () => {
  const env = createPageSandbox(getTarget('browser'));
  // Connect as global view (no conversation capabilities -> canPreview() === false).
  answerInitialize(env, {}, { theme: 'dark' });
  await flush();

  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries: [
        { name: 'alpha.md', path: 'D:\\repo\\alpha.md', isDirectory: false, size: 50, mtimeMs: 100, ext: '.md', fileUri: 'file:///D:/repo/alpha.md' },
        { name: 'beta.ts', path: 'D:\\repo\\beta.ts', isDirectory: false, size: 80, mtimeMs: 200, ext: '.ts', fileUri: 'file:///D:/repo/beta.ts' },
        { name: 'gamma.json', path: 'D:\\repo\\gamma.json', isDirectory: false, size: 90, mtimeMs: 300, ext: '.json', fileUri: 'file:///D:/repo/gamma.json' },
      ],
      totalCount: 3,
      truncated: false,
    },
    roots: [
      { label: 'D: Work', path: 'D:\\', category: 'drive', badge: '磁盘' },
      { label: 'gone', path: 'D:\\gone', category: 'pinned-invalid', badge: '已失效' },
    ],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: ['D:\\gone'], sortBy: 'name', sortDir: 'asc', terminalApp: 'auto', wtMode: 'new_tab' },
  });

  // In global view (canPreview() === false), Preview button still renders and opens built-in Quick Look!
  const rows = env.elements.get('list-container').querySelectorAll('.file-row');
  const previewBtn = rows[0].querySelector('.mini-btn.preview');
  assert.ok(previewBtn, 'global view must show Quick Look preview button');
  previewBtn.click();
  assert.equal(env.elements.get('quick-look-dialog').open, true);
  const qlReq = env.posted.find((m) => m.params?.name === 'preview_file_content');
  assert.ok(qlReq);
  reply(env, qlReq.id, { structuredContent: { ok: true, preview: { kind: 'text', meta: { name: 'alpha.md', path: 'D:\\repo\\alpha.md', size: 50 }, text: '# Alpha', lineCount: 1 } } });
  await flush();
  assert.ok(env.elements.get('ql-body').querySelector('code').textContent.includes('# Alpha'));
  env.elements.get('btn-ql-close').click();
  assert.equal(env.elements.get('quick-look-dialog').open, false);

  // Quick root chip right-click on invalid pin offers unpin.
  const chips = env.elements.get('roots-bar').querySelectorAll('.root-chip');
  chips[1].dispatch('contextmenu', { clientX: 5, clientY: 5 });
  const rootMenu = env.elements.get('ctx-menu').querySelectorAll('.ctx-item').map((b) => b.children[0].textContent);
  assert.ok(rootMenu.includes('移除此失效收藏'));
  env.emitWindowEvent('keydown', { key: 'Escape' });

  // Shift+Click selects range and displays floating batch toolbar.
  rows[0].dispatch('click');
  rows[2].dispatch('click', { shiftKey: true });
  assert.equal(env.elements.get('batch-bar').style.display, 'flex');
  assert.equal(env.elements.get('batch-count').textContent, '已选 3 项');

  // F2 triggers inline rename input on active selected row.
  rows[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: 'F2' });
  const renameInput = env.elements.get('list-container').querySelector('.inline-rename-input');
  assert.ok(renameInput);
  assert.equal(renameInput.value, 'alpha.md');
});

test('browser Quick Look skips cache scan, batch roving tabindex recovers after mode switch, rename Escape restores list focus, and action dialog ignores repeated Enter', async () => {
  const env = createPageSandbox(getTarget('browser'));
  assert.equal(env.elements.get('btn-sort-dir'), undefined);
  assert.equal(env.elements.get('ql-cache-text'), undefined);
  assert.equal(env.elements.get('btn-ql-clean-cache'), undefined);

  answerInitialize(env, { updateModelContext: {} });
  await flush();
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries: [
        { name: 'a.md', path: 'D:\\repo\\a.md', isDirectory: false, size: 10, mtimeMs: 100, ext: '.md' },
        { name: 'b.md', path: 'D:\\repo\\b.md', isDirectory: false, size: 20, mtimeMs: 200, ext: '.md' },
      ],
      totalCount: 2,
      truncated: false,
    },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [], sortBy: 'name', sortDir: 'asc' },
  });

  // Quick Look must NOT call manage_pasted_cache.
  const bRows = env.elements.get('list-container').querySelectorAll('.file-row');
  bRows[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ' });
  assert.equal(env.elements.get('quick-look-dialog').open, true);
  assert.equal(env.posted.filter((m) => m.params?.name === 'manage_pasted_cache').length, 0);
  env.elements.get('btn-ql-close').click();

  // Select 2 items -> batch bar roving tabindex keeps single tab stop (0 on first visible, -1 on others).
  const batchIds = ['btn-batch-attach', 'btn-batch-copy-files', 'btn-batch-copy-paths', 'btn-batch-trash', 'btn-batch-select-all', 'btn-batch-clear'];
  const getVisibleBatch = () => batchIds.map((id) => env.elements.get(id)).filter((b) => b && b.style.display !== 'none');
  bRows[1].dispatch('click', { shiftKey: true });
  assert.equal(getVisibleBatch().filter((b) => b.tabIndex === 0).length, 1);

  // Move roving active tab stop to btn-batch-trash, then switch to artifacts mode where btn-batch-trash hides.
  const btnTrash = env.elements.get('btn-batch-trash');
  btnTrash.focus();
  env.elements.get('batch-bar').dispatch('focusin', { target: btnTrash });
  assert.equal(btnTrash.tabIndex, 0);

  env.elements.get('tab-artifacts').click();
  const artReq = env.posted.find((m) => m.params?.name === 'get_recent_artifacts');
  reply(env, artReq.id, {
    structuredContent: {
      mode: 'artifacts',
      artifacts: {
        items: [
          { name: 'r1.md', path: 'C:\\brain\\c1\\r1.md', conversationId: 'c1', relativePath: 'r1.md', isDirectory: false, size: 10, mtimeMs: 10 },
          { name: 'r2.md', path: 'C:\\brain\\c1\\r2.md', conversationId: 'c1', relativePath: 'r2.md', isDirectory: false, size: 20, mtimeMs: 20 },
        ],
      },
      roots: [],
    },
  });
  await flush();
  const artRows = env.elements.get('list-container').querySelectorAll('.file-row');
  artRows[0].dispatch('click');
  artRows[1].dispatch('click', { shiftKey: true });
  assert.equal(btnTrash.style.display, 'none');
  assert.equal(getVisibleBatch().filter((b) => b.tabIndex === 0).length, 1, 'visible batch toolbar button must regain tabIndex=0');

  // Switch back to directory mode, test Escape on inline rename returns focus to list-container.
  env.elements.get('tab-dir').click();
  const dirReq = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  reply(env, dirReq.id, {
    structuredContent: {
      mode: 'directory',
      listing: {
        currentPath: 'D:\\repo',
        parentPath: 'D:\\',
        breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
        entries: [{ name: 'a.md', path: 'D:\\repo\\a.md', isDirectory: false, size: 10, mtimeMs: 100, ext: '.md' }],
        totalCount: 1,
        truncated: false,
      },
      roots: [],
    },
  });
  await flush();
  env.elements.get('list-container').querySelector('.file-row').dispatch('click');
  env.emitWindowEvent('keydown', { key: 'F2' });
  const renInput = env.elements.get('list-container').querySelector('.inline-rename-input');
  renInput.dispatch('keydown', { key: 'Escape' });
  assert.strictEqual(env.sandbox.document.activeElement, env.elements.get('list-container'));

  // Action Dialog rapid Enter while disabled must not send duplicate create_directory.
  env.elements.get('btn-new-folder').click();
  env.elements.get('action-dialog-input').value = 'sub-a';
  env.elements.get('action-dialog-input').dispatch('keydown', { key: 'Enter' });
  env.elements.get('action-dialog-input').dispatch('keydown', { key: 'Enter' });
  assert.equal(env.posted.filter((m) => m.params?.name === 'create_directory').length, 1);
});

test('browser pushes stateless context attachments and clears invalid pins on demand', async () => {
  const env = createPageSandbox(getTarget('browser'));
  reply(env, env.posted[0].id, { hostCapabilities: { updateModelContext: {} } });
  await flush();
  const el = (id) => env.elements.get(id);
  const itemA = { path: 'D:/repo/file-a', name: 'file-a', isDirectory: false };
  const itemB = { path: 'D:/repo/file-b', name: 'file-b', isDirectory: false };
  emitToolResult(env, { mode: 'directory', listing: { currentPath: 'D:/repo', entries: [itemA, itemB] },
    roots: [{ path: 'D:/gone', label: 'gone', category: 'pinned-invalid', badge: '已失效' }] });
  const rows = el('list-container').querySelectorAll('.file-row');
  rows[0].dispatch('contextmenu', { clientX: 1, clientY: 1 });
  el('ctx-menu').querySelectorAll('.ctx-item').find((b) => b.children[0].textContent === '引用到对话').click();
  const firstAttach = env.posted.find((m) => m.method === 'ui/update-model-context');
  assert.ok(firstAttach.params.content[0].text.includes('D:/repo/file-a'));
  reply(env, firstAttach.id, {});
  await flush();
  assert.equal(el('list-container').querySelector('.attached-tag'), null);
  assert.equal(el('btn-clear-attached'), undefined);

  // Attaching another file sends only the new file (never resurrecting prior items), and re-opening menu on file-a still offers single-click attach.
  rows[1].dispatch('contextmenu', { clientX: 1, clientY: 1 });
  el('ctx-menu').querySelectorAll('.ctx-item').find((b) => b.children[0].textContent === '引用到对话').click();
  const secondAttach = env.posted.filter((m) => m.method === 'ui/update-model-context').at(-1);
  assert.ok(secondAttach.params.content[0].text.includes('D:/repo/file-b'));
  assert.equal(secondAttach.params.content[0].text.includes('D:/repo/file-a'), false);
  reply(env, secondAttach.id, {});
  await flush();

  rows[0].dispatch('contextmenu', { clientX: 1, clientY: 1 });
  assert.ok(el('ctx-menu').querySelectorAll('.ctx-item').some((b) => b.children[0].textContent === '引用到对话'));
  assert.match(el('btn-clear-invalid-pins').textContent, /1/);
  el('btn-clear-invalid-pins').click();
  const clean = env.posted.find((m) => m.params?.name === 'update_browser_prefs');
  assert.equal(clean.params.arguments.clearInvalidPins, true);
  reply(env, clean.id, { structuredContent: { removedPins: 1, roots: [], prefs: { pinnedPaths: [] } } });
  await flush();
  assert.equal(el('btn-clear-invalid-pins').style.display, 'none');
});

test('browser prevents ghost selection when highlightPath is excluded by active filter', async () => {
  const { env, clock } = createTimedPageSandbox('browser');
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const foo = { name: 'foo.txt', path: 'D:\\repo\\foo.txt', exists: true, isDirectory: false, size: 10, ext: '.txt', mtimeMs: 100 };
  const bar = { name: 'bar', path: 'D:\\repo\\bar', exists: true, isDirectory: true, size: 0, mtimeMs: 200 };
  const other = { name: 'other.txt', path: 'D:\\repo\\other.txt', exists: true, isDirectory: false, size: 20, ext: '.txt', mtimeMs: 150 };
  const makeListing = (entries) => ({
    currentPath: 'D:\\repo',
    parentPath: 'D:\\',
    breadcrumbs: [{ name: 'D:', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
    entries,
    totalCount: entries.length,
    truncated: false,
  });

  emitToolResult(env, {
    mode: 'directory',
    listing: makeListing([foo, other]),
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });

  // Apply filter "foo" so only foo.txt is visible.
  el('search-input').value = 'foo';
  el('search-input').dispatch('input');
  clock.flushAll((t) => t.ms === 160);
  const filterReq = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  assert.equal(filterReq.params.arguments.query, 'foo');
  reply(env, filterReq.id, { structuredContent: { listing: makeListing([foo]) } });
  await flush();
  assert.equal(el('list-container').querySelectorAll('.file-row').length, 1);

  // Create folder "bar" that does NOT match filter "foo"; backend returns path D:\repo\bar as highlightPath,
  // and subsequent filtered list_directory only returns [foo].
  el('btn-new-folder').click();
  el('action-dialog-input').value = 'bar';
  el('btn-action-confirm').click();
  const mkdirReq = env.posted.filter((m) => m.params?.name === 'create_directory').at(-1);
  reply(env, mkdirReq.id, { structuredContent: { ok: true, path: 'D:\\repo\\bar' } });
  await flush();

  const reloadReq = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  assert.equal(reloadReq.params.arguments.query, 'foo');
  reply(env, reloadReq.id, { structuredContent: { listing: makeListing([foo]) } });
  await flush();

  // Hidden highlightPath must NOT enter selectedPaths, and Delete must NOT trigger trash dialog.
  assert.equal(el('list-container').querySelectorAll('.file-row.selected').length, 0);
  env.emitWindowEvent('keydown', { key: 'Delete', target: el('list-container'), preventDefault() {} });
  assert.equal(el('action-dialog').open, false, 'ghost highlightPath must not be deletable while filtered');

  // Clearing filter shows bar alongside foo.txt -> bar must STILL not appear selected!
  el('btn-clear-search').click();
  const clearReq = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  assert.equal(clearReq.params.arguments.query, '');
  reply(env, clearReq.id, { structuredContent: { listing: makeListing([bar, foo, other]) } });
  await flush();
  assert.equal(
    el('list-container').querySelectorAll('.file-row.selected').length,
    0,
    'clearing filter must not resurrect ghost selection for previously hidden highlightPath'
  );
  env.emitWindowEvent('keydown', { key: 'Delete', target: el('list-container'), preventDefault() {} });
  assert.equal(el('action-dialog').open, false);

  // Positive control: when highlightPath IS present in visible entries, it selects normally.
  emitToolResult(env, {
    mode: 'directory',
    highlightPath: 'D:\\repo\\bar',
    listing: makeListing([bar, foo, other]),
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  assert.equal(el('list-container').querySelector('.file-row.selected')?.dataset.path, 'D:\\repo\\bar');
});

test('browser unbinds global window keydown listener on ui/resource-teardown (P2-14)', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const fileA = { name: 'notes.txt', path: 'D:\\repo\\notes.txt', isDirectory: false, ext: '.txt', size: 64, exists: true };
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries: [fileA],
      totalCount: 1,
      truncated: false,
    },
    roots: [{ label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘' }],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  await flush();

  // Select row and verify global window keydown works BEFORE teardown (Ctrl+F focuses search-input).
  const listEl = el('list-container');
  listEl.querySelectorAll('.file-row')[0].dispatch('click');
  listEl.focus();
  let ctrlFBeforePrevented = false;
  env.emitWindowEvent('keydown', {
    key: 'f',
    ctrlKey: true,
    target: listEl,
    preventDefault() { ctrlFBeforePrevented = true; },
  });
  assert.equal(ctrlFBeforePrevented, true, 'Ctrl+F should be handled before teardown');
  assert.strictEqual(env.sandbox.document.activeElement, el('search-input'));

  // Emit host ui/resource-teardown and verify ack.
  listEl.focus();
  const postedBeforeTeardown = env.posted.length;
  env.emitWindowMessage({ jsonrpc: '2.0', id: 888, method: 'ui/resource-teardown', params: {} });
  await flush();
  const ack = env.posted.slice(postedBeforeTeardown).find((m) => m.id === 888);
  assert.ok(ack, 'browser must acknowledge ui/resource-teardown');

  // After teardown, global window keydown must be unbound: Ctrl+F, F5, Space, and Delete must all be no-ops.
  const postedAfterAck = env.posted.length;
  let preventedAfter = false;
  const markPrevented = () => { preventedAfter = true; };

  env.emitWindowEvent('keydown', { key: 'f', ctrlKey: true, target: listEl, preventDefault: markPrevented });
  assert.equal(preventedAfter, false, 'Ctrl+F must not be handled after teardown');
  assert.strictEqual(env.sandbox.document.activeElement, listEl, 'focus must not jump to search-input after teardown');

  env.emitWindowEvent('keydown', { key: 'F5', target: listEl, preventDefault: markPrevented });
  env.emitWindowEvent('keydown', { key: ' ', target: listEl, preventDefault: markPrevented });
  env.emitWindowEvent('keydown', { key: 'Delete', target: listEl, preventDefault: markPrevented });
  await flush();

  assert.equal(preventedAfter, false, 'F5/Space/Delete must not call preventDefault after teardown');
  assert.equal(el('quick-look-dialog').open, false, 'Space must not open Quick Look after teardown');
  assert.equal(el('action-dialog').open, false, 'Delete must not open trash dialog after teardown');
  assert.equal(env.posted.length, postedAfterAck, 'no new RPC calls may be triggered by keydown after teardown');
});

test('browser UX Step 1: batch-more popover & dynamic offset, invalid pin toast, chk-internal rollback, prefs-bar tab scoping, and prefEpoch guard', async () => {
  const env = createPageSandbox(getTarget('browser'));
  answerInitialize(env, { updateModelContext: {}, message: {} });
  await flush();

  const el = (id) => env.elements.get(id);
  const itemA = { name: 'a.txt', path: 'D:\\repo\\a.txt', isDirectory: false, exists: true, size: 10, mtimeMs: 100 };
  const itemB = { name: 'b.txt', path: 'D:\\repo\\b.txt', isDirectory: false, exists: true, size: 20, mtimeMs: 200 };
  const ghost1 = { name: 'gone1.txt', path: 'D:\\repo\\gone1.txt', isDirectory: false, exists: false, size: 0, mtimeMs: 10 };
  const ghost2 = { name: 'gone2.txt', path: 'D:\\repo\\gone2.txt', isDirectory: false, exists: false, size: 0, mtimeMs: 20 };

  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries: [itemA, itemB, ghost1, ghost2],
      totalCount: 4,
      truncated: false,
    },
    roots: [
      { label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘' },
      { label: 'gone-dir', path: 'D:\\missing-pin', category: 'pinned-invalid', badge: '已失效' },
    ],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: ['D:\\missing-pin'] },
  });
  await flush();

  // 1) H7 + M6: batch-bar exposes 5 top-level actions, overflow popover houses secondary IDs, and --batch-bar-offset tracks offsetHeight.
  const batchBar = el('batch-bar');
  const moreMenu = el('batch-more-menu');
  const btnMore = el('btn-batch-more');
  batchBar.offsetHeight = 44;
  const rows = el('list-container').querySelectorAll('.file-row');
  rows[0].dispatch('click');
  rows[1].dispatch('click', { ctrlKey: true });

  assert.equal(batchBar.style.display, 'flex');
  assert.equal(el('app').style.getPropertyValue('--batch-bar-offset'), '68px');
  assert.equal(env.sandbox.document.body.style.getPropertyValue('--batch-bar-offset'), '68px');
  assert.equal(el('btn-batch-reveal').textContent.trim(), '定位');
  assert.equal(el('btn-batch-chat').style.display, 'inline-flex');
  assert.equal(moreMenu.contains(el('btn-batch-chat')), true);
  assert.equal(moreMenu.contains(el('btn-batch-zip')), true);
  assert.equal(moreMenu.contains(el('btn-batch-select-all')), true);

  btnMore.click();
  assert.equal(btnMore.getAttribute('aria-expanded'), 'true');
  assert.equal(moreMenu.matches(':popover-open') || moreMenu.classList.contains('open'), true);
  moreMenu.dispatch('keydown', { key: 'ArrowDown', preventDefault() {}, stopPropagation() {} });
  assert.strictEqual(env.sandbox.document.activeElement, el('btn-batch-chat'));
  moreMenu.dispatch('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(btnMore.getAttribute('aria-expanded'), 'false');
  assert.strictEqual(env.sandbox.document.activeElement, btnMore);

  // Mouse click (detail: 1) opens menu while focus stays on #btn-batch-more; pressing Tab must close the menu.
  btnMore.focus();
  btnMore.dispatch('click', { detail: 1, stopPropagation() {} });
  assert.equal(btnMore.getAttribute('aria-expanded'), 'true');
  btnMore.dispatch('keydown', { key: 'Tab', preventDefault() {}, stopPropagation() {} });
  assert.equal(btnMore.getAttribute('aria-expanded'), 'false', 'Tab from #btn-batch-more must dismiss open #batch-more-menu');

  // Clicking an item in #batch-more-menu auto-closes the menu.
  btnMore.click();
  el('btn-batch-select-all').click();
  assert.equal(btnMore.getAttribute('aria-expanded'), 'false');

  // When only non-existing items are selected, #btn-batch-chat is hidden.
  rows[2].dispatch('click');
  rows[3].dispatch('click', { ctrlKey: true });
  assert.equal(el('btn-batch-chat').style.display, 'none');

  // Clearing selection removes --batch-bar-offset.
  el('btn-batch-clear').click();
  assert.equal(el('app').style.getPropertyValue('--batch-bar-offset'), '');

  // 2) M5: clicking or pressing Enter on invalid pinned root chip opens toast with "移除收藏" button.
  const invalidChip = el('roots-bar').querySelector('.root-chip.invalid');
  assert.ok(invalidChip);
  invalidChip.click();
  assert.match(el('toast').textContent, /收藏目录已失效/);
  const removePinAction = el('toast').querySelector('.toast-action');
  assert.equal(removePinAction?.textContent, '移除收藏');
  invalidChip.dispatch('keydown', { key: 'Enter', preventDefault() {}, stopPropagation() {} });
  const removePinAction2 = el('toast').querySelector('.toast-action');
  assert.equal(removePinAction2?.textContent, '移除收藏');
  removePinAction2.click();
  const unpinReq = env.posted.findLast((m) => m.params?.name === 'update_browser_prefs');
  assert.equal(unpinReq.params.arguments.unpinPath, 'D:\\missing-pin');
  reply(env, unpinReq.id, { structuredContent: { roots: [{ label: 'D:', path: 'D:\\', category: 'drive' }], prefs: { pinnedPaths: [] } } });
  await flush();

  // 3) M10: prefEpoch prevents an older slow list_directory response from overwriting a newly saved pref.
  el('btn-refresh').click();
  const slowListReq = env.posted.findLast((m) => m.params?.name === 'list_directory');
  el('sel-folder-dbl').value = 'reveal';
  el('sel-folder-dbl').dispatch('change');
  const prefSaveReq = env.posted.findLast((m) => m.params?.name === 'update_browser_prefs');
  reply(env, prefSaveReq.id, { structuredContent: { prefs: { folderDoubleClick: 'reveal' } } });
  await flush();
  assert.equal(el('sel-folder-dbl').value, 'reveal');
  // Now the older slow list_directory returns stale folderDoubleClick: 'enter'.
  reply(env, slowListReq.id, {
    structuredContent: {
      mode: 'directory',
      listing: {
        currentPath: 'D:\\repo',
        parentPath: 'D:\\',
        breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
        entries: [itemA, itemB],
        totalCount: 2,
        truncated: false,
      },
      prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
    },
  });
  await flush();
  assert.equal(el('sel-folder-dbl').value, 'reveal', 'stale list_directory prefs must not overwrite newer saved pref');

  // 4) M3: Artifacts tab hides directory-only prefs (#wrap-hidden, #wrap-folder-dbl) and rolls back chk-internal on failure.
  assert.equal(el('wrap-hidden').style.display, 'inline-flex');
  assert.equal(el('wrap-folder-dbl').style.display, 'inline-flex');
  el('tab-artifacts').click();
  const artReq1 = env.posted.findLast((m) => m.params?.name === 'get_recent_artifacts');
  reply(env, artReq1.id, {
    structuredContent: {
      mode: 'artifacts',
      artifacts: { items: [{ name: 'plan.md', path: 'D:\\art\\plan.md', isDirectory: false, exists: true, mtimeMs: 100 }], conversations: [] },
    },
  });
  await flush();
  assert.equal(el('wrap-hidden').style.display, 'none');
  assert.equal(el('wrap-folder-dbl').style.display, 'none');
  assert.equal(el('wrap-internal').style.display, 'inline-flex');

  el('chk-internal').checked = true;
  el('chk-internal').dispatch('change');
  const artReq2 = env.posted.findLast((m) => m.params?.name === 'get_recent_artifacts');
  assert.equal(artReq2.params.arguments.includeInternal, true);
  reply(env, artReq2.id, { isError: true, content: [{ type: 'text', text: 'EACCES: permission denied' }] });
  await flush();
  assert.equal(el('chk-internal').checked, false, 'failed loadArtifacts must roll back chk-internal');
  assert.match(el('toast').textContent, /权限不足/);
});
