import test from 'node:test';
import assert from 'node:assert/strict';
import { answerInitialize, createPageSandbox, createTimedPageSandbox, emitToolResult, flush, getTarget, installManualTimers, reply } from './helpers/ui-browser-harness.mjs';

test('browser action dialog shows inline validation errors, Quick Look promotes popover toast + ariaNotify, and trash toast reflects count/skipped', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const { timers } = installManualTimers(env);

  let popoverOpen = false;
  const popoverOps = [];
  const toastEl = env.elements.get('toast');
  toastEl.matches = (sel) => sel === ':popover-open' && popoverOpen;
  toastEl.showPopover = () => {
    popoverOpen = true;
    popoverOps.push('show');
  };
  toastEl.hidePopover = () => {
    popoverOpen = false;
    popoverOps.push('hide');
  };
  const ariaAnnouncements = [];
  env.sandbox.document.ariaNotify = (msg, opts) => {
    ariaAnnouncements.push({ msg, opts });
  };

  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const entries = [
    { name: 'a.txt', path: 'D:\\repo\\a.txt', isDirectory: false, size: 10, mtimeMs: 100, ext: '.txt' },
    { name: 'b.txt', path: 'D:\\repo\\b.txt', isDirectory: false, size: 20, mtimeMs: 200, ext: '.txt' },
  ];
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries,
      totalCount: 2,
      truncated: false,
    },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });

  // 1) New folder dialog empty name & server error render inline inside #action-dialog-error (not outer #toast).
  env.elements.get('btn-new-folder').click();
  const inputEl = env.elements.get('action-dialog-input');
  const errEl = env.elements.get('action-dialog-error');
  assert.equal(env.elements.get('action-dialog').open, true);
  assert.equal(inputEl.getAttribute('aria-invalid'), 'false');
  assert.equal(inputEl.getAttribute('aria-describedby'), null);

  inputEl.value = '   ';
  env.elements.get('btn-action-confirm').click();
  assert.equal(errEl.style.display, 'block');
  assert.match(errEl.textContent, /不能为空/);
  assert.equal(inputEl.getAttribute('aria-invalid'), 'true');
  assert.equal(inputEl.getAttribute('aria-describedby'), 'action-dialog-error');
  assert.equal(popoverOps.length, 0, 'new folder validation error must stay inside modal dialog');

  // Typing clears inline error.
  inputEl.value = 'bad:name';
  inputEl.dispatch('input');
  assert.equal(errEl.style.display, 'none');
  assert.equal(inputEl.getAttribute('aria-invalid'), 'false');
  assert.equal(inputEl.getAttribute('aria-describedby'), null);

  // Server failure shows inline error inside dialog and keeps dialog open.
  env.elements.get('btn-action-confirm').click();
  const mkdirReq = env.posted.filter((m) => m.params?.name === 'create_directory').at(-1);
  reply(env, mkdirReq.id, { isError: true, content: [{ type: 'text', text: '名称不能包含非法字符' }] });
  await flush();
  assert.equal(env.elements.get('action-dialog').open, true);
  assert.equal(errEl.style.display, 'block');
  assert.match(errEl.textContent, /非法字符/);
  assert.equal(inputEl.getAttribute('aria-invalid'), 'true');
  assert.equal(popoverOps.length, 0);

  env.elements.get('btn-action-cancel').click();
  assert.equal(env.elements.get('action-dialog').open, false);
  assert.equal(errEl.style.display, 'none');

  // 2) Quick Look open + Copy Path promotes popover toast above modal and calls ariaNotify.
  const rows = env.elements.get('list-container').querySelectorAll('.file-row');
  rows[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ' });
  assert.equal(env.elements.get('quick-look-dialog').open, true);

  env.elements.get('btn-ql-copy').click();
  const copyReq = env.posted.filter((m) => m.params?.name === 'copy_text_to_clipboard').at(-1);
  reply(env, copyReq.id, { structuredContent: { ok: true } });
  await flush();
  assert.equal(popoverOpen, true);
  assert.deepEqual(popoverOps, ['show']);
  assert.equal(ariaAnnouncements.length, 1);
  assert.match(ariaAnnouncements[0].msg, /已复制完整路径/);

  // Re-triggering toast while already popover-open hides then re-shows to stay atop the Top Layer.
  env.elements.get('btn-ql-copy').click();
  const copyReq2 = env.posted.filter((m) => m.params?.name === 'copy_text_to_clipboard').at(-1);
  reply(env, copyReq2.id, { structuredContent: { ok: true } });
  await flush();
  assert.deepEqual(popoverOps, ['show', 'hide', 'show']);

  // Firing the toast dismissal timer hides the popover cleanly (skip shorter copied-button failsafe timers).
  const toastDismissTimer = timers.findLast((t) => !t.cleared && t.ms >= 1800);
  assert.ok(toastDismissTimer, 'toast auto-dismiss timer must be scheduled');
  toastDismissTimer.fn();
  assert.equal(popoverOpen, false);
  env.elements.get('btn-ql-close').click();

  // 3) Trash result with count=0, skipped=2 must report error toast instead of "已将 2 项移入回收站".
  rows[0].dispatch('click');
  rows[1].dispatch('click', { shiftKey: true });
  env.elements.get('btn-batch-trash').click();
  env.elements.get('btn-action-confirm').click();
  const trashReq0 = env.posted.filter((m) => m.params?.name === 'trash_entries').at(-1);
  reply(env, trashReq0.id, { structuredContent: { ok: true, count: 0, skipped: 2, paths: [] } });
  await flush();
  assert.equal(toastEl.classList.contains('error'), true);
  assert.match(toastEl.textContent, /没有项目被移入回收站.*跳过 2 个失效路径/);

  // Partial trash (count=1, skipped=1) includes skipped count in non-error toast.
  const listReqAfter0 = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  reply(env, listReqAfter0.id, {
    structuredContent: {
      mode: 'directory',
      listing: {
        currentPath: 'D:\\repo',
        parentPath: 'D:\\',
        breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
        entries,
        totalCount: 2,
        truncated: false,
      },
    },
  });
  await flush();

  const freshRows = env.elements.get('list-container').querySelectorAll('.file-row');
  freshRows[0].dispatch('click');
  freshRows[1].dispatch('click', { shiftKey: true });
  env.elements.get('btn-batch-trash').click();
  env.elements.get('btn-action-confirm').click();
  const trashReq1 = env.posted.filter((m) => m.params?.name === 'trash_entries').at(-1);
  reply(env, trashReq1.id, { structuredContent: { ok: true, count: 1, skipped: 1, paths: ['D:\\repo\\a.txt'] } });
  await flush();
  assert.equal(toastEl.classList.contains('error'), false);
  assert.match(toastEl.textContent, /已移入回收站（跳过 1 个失效路径）/);

  // 4) Opening Quick Look or action dialogs while #ctx-menu is open closes #ctx-menu so Escape is never hijacked.
  const ctxMenuEl = env.elements.get('ctx-menu');
  freshRows[0].dispatch('contextmenu', { clientX: 20, clientY: 20 });
  assert.equal(ctxMenuEl.classList.contains('open'), true);
  // Click the inline "预览" button (without aux-pane capability -> opens Quick Look via stopPropagation handler).
  const qlBtn = freshRows[0].querySelector('.mini-btn.preview');
  assert.ok(qlBtn);
  qlBtn.click();
  assert.equal(env.elements.get('quick-look-dialog').open, true);
  assert.equal(ctxMenuEl.classList.contains('open'), false);
  env.elements.get('btn-ql-close').click();

  freshRows[0].dispatch('contextmenu', { clientX: 20, clientY: 20 });
  assert.equal(ctxMenuEl.classList.contains('open'), true);
  env.elements.get('btn-new-folder').click();
  assert.equal(env.elements.get('action-dialog').open, true);
  assert.equal(ctxMenuEl.classList.contains('open'), false);
  env.elements.get('btn-action-cancel').click();
});

test('browser action dialog guards async close/reopen races and search-input Escape clears filter with IME guard', async () => {
  const env = createPageSandbox(getTarget('browser'));
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const entries = [
    { name: 'a.txt', path: 'D:\\repo\\a.txt', isDirectory: false, size: 10, mtimeMs: 100, ext: '.txt' },
    { name: 'b.txt', path: 'D:\\repo\\b.txt', isDirectory: false, size: 20, mtimeMs: 200, ext: '.txt' },
  ];
  const makeListingPayload = (list = entries) => ({
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries: list,
      totalCount: list.length,
      truncated: false,
    },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  emitToolResult(env, makeListingPayload());

  const actionDialog = env.elements.get('action-dialog');
  const confirmBtn = env.elements.get('btn-action-confirm');
  const cancelBtn = env.elements.get('btn-action-cancel');
  const inputEl = env.elements.get('action-dialog-input');
  const errEl = env.elements.get('action-dialog-error');
  const toastEl = env.elements.get('toast');

  // 1) Reopening action dialog while post-create loadDirectory is still in flight must NOT leave confirm disabled,
  //    and finishing the stale loadDirectory must NOT unlock an actively submitting second dialog.
  env.elements.get('btn-new-folder').click();
  inputEl.value = 'folder-1';
  confirmBtn.click();
  assert.equal(confirmBtn.disabled, true);
  const mkdirReq1 = env.posted.filter((m) => m.params?.name === 'create_directory').at(-1);
  reply(env, mkdirReq1.id, { structuredContent: { ok: true, path: 'D:\\repo\\folder-1' } });
  await flush();
  assert.equal(actionDialog.open, false);
  assert.equal(confirmBtn.disabled, false);

  const slowListReq = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  assert.ok(slowListReq);

  // Immediately reopen new folder dialog before slowListReq completes.
  env.elements.get('btn-new-folder').click();
  assert.equal(actionDialog.open, true);
  assert.equal(confirmBtn.disabled, false);
  inputEl.value = 'folder-2';
  confirmBtn.click();
  assert.equal(confirmBtn.disabled, true);
  const mkdirReq2 = env.posted.filter((m) => m.params?.name === 'create_directory').at(-1);
  assert.notEqual(mkdirReq2.id, mkdirReq1.id);

  // Stale loadDirectory finishes while mkdirReq2 is still in flight -> confirm button must stay disabled.
  reply(env, slowListReq.id, { structuredContent: makeListingPayload() });
  await flush();
  assert.equal(confirmBtn.disabled, true, 'stale loadDirectory must not unlock an active second submission');

  // 2) While mkdirReq2 is in flight, user Cancel / Escape must be blocked to prevent fake-cancel;
  //    if dialog is closed programmatically, stale mkdir failure must NOT pollute the reopened Trash dialog.
  assert.equal(cancelBtn.disabled, true);
  assert.equal(actionDialog.getAttribute('closedby'), 'none');
  assert.equal(actionDialog.getAttribute('aria-busy'), 'true');
  cancelBtn.click();
  assert.equal(actionDialog.open, true, 'clicking Cancel while in flight must not fake-cancel mutation');
  let cancelPrevented = false;
  actionDialog.dispatch('cancel', { preventDefault() { cancelPrevented = true; } });
  assert.equal(cancelPrevented, true, 'Escape cancel while in flight must be prevented');
  actionDialog.close();
  assert.equal(actionDialog.open, false);
  assert.equal(confirmBtn.disabled, false);

  const rows = env.elements.get('list-container').querySelectorAll('.file-row');
  rows[0].dispatch('click');
  env.elements.get('btn-batch-trash').click();
  assert.equal(actionDialog.open, true);
  assert.equal(inputEl.style.display, 'none');
  assert.strictEqual(env.sandbox.document.activeElement, cancelBtn);

  reply(env, mkdirReq2.id, { isError: true, content: [{ type: 'text', text: '磁盘已满' }] });
  await flush();
  assert.equal(actionDialog.open, true, 'stale create_directory error must not close the new Trash dialog');
  assert.equal(errEl.style.display, 'none', 'stale create_directory error must not pollute the new Trash dialog');
  assert.notStrictEqual(env.sandbox.document.activeElement, inputEl, 'hidden input must not steal focus');
  assert.match(toastEl.textContent, /新建文件夹失败：磁盘已满/);

  // 3) Submit Trash -> Cancel is blocked while in flight; on programmatic close & reopening New Folder dialog,
  //    stale trash_entries success must NOT close the New Folder dialog or wipe the user's new selection on b.txt.
  confirmBtn.click();
  const trashReq = env.posted.filter((m) => m.params?.name === 'trash_entries').at(-1);
  assert.equal(cancelBtn.disabled, true);
  cancelBtn.click();
  assert.equal(actionDialog.open, true, 'clicking Cancel while trash_entries is in flight must stay locked');
  actionDialog.close();
  rows[1].dispatch('click');
  env.elements.get('btn-new-folder').click();
  assert.equal(actionDialog.open, true);

  reply(env, trashReq.id, { structuredContent: { ok: true, count: 1, skipped: 0, paths: ['D:\\repo\\a.txt'] } });
  await flush();
  assert.equal(actionDialog.open, true, 'stale trash_entries completion must not close the reopened New Folder dialog');
  const postTrashListReq = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  reply(env, postTrashListReq.id, { structuredContent: makeListingPayload([entries[1]]) });
  await flush();
  const remainingRows = env.elements.get('list-container').querySelectorAll('.file-row');
  assert.equal(remainingRows.length, 1);
  assert.equal(remainingRows[0].classList.contains('selected'), true, 'new selection on b.txt must survive stale trash completion');
  cancelBtn.click();

  // 4) #search-input Escape clears filter with IME guard and triggers reload in directory & artifacts modes.
  const searchInput = env.elements.get('search-input');
  const clearSearchBtn = env.elements.get('btn-clear-search');
  const listCallsBefore = env.posted.filter((m) => m.params?.name === 'list_directory').length;

  // Empty search input Escape does nothing.
  searchInput.dispatch('keydown', { key: 'Escape' });
  assert.equal(env.posted.filter((m) => m.params?.name === 'list_directory').length, listCallsBefore);

  searchInput.value = 'notes';
  searchInput.dispatch('input');
  assert.equal(clearSearchBtn.style.display, 'inline-flex');

  // IME composing Escape must NOT clear search query.
  searchInput.dispatch('keydown', { key: 'Escape', isComposing: true });
  assert.equal(searchInput.value, 'notes');
  searchInput.dispatch('keydown', { key: 'Escape', keyCode: 229 });
  assert.equal(searchInput.value, 'notes');
  assert.equal(env.posted.filter((m) => m.params?.name === 'list_directory').length, listCallsBefore);

  // Normal Escape clears query, hides clear button, and reloads directory with empty query.
  searchInput.dispatch('keydown', { key: 'Escape' });
  assert.equal(searchInput.value, '');
  assert.equal(clearSearchBtn.style.display, 'none');
  const listAfterEsc = env.posted.filter((m) => m.params?.name === 'list_directory');
  assert.equal(listAfterEsc.length, listCallsBefore + 1);
  assert.equal(listAfterEsc.at(-1).params.arguments.query, '');
});

test('browser inline rename guards navigation/tab-switch and concurrent F2 races', async () => {
  const env = createPageSandbox(getTarget('browser'));
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const entries = [
    { name: 'a.txt', path: 'D:\\repo\\a.txt', isDirectory: false, size: 10, mtimeMs: 100, ext: '.txt' },
    { name: 'b.txt', path: 'D:\\repo\\b.txt', isDirectory: false, size: 20, mtimeMs: 200, ext: '.txt' },
    { name: 'sub', path: 'D:\\repo\\sub', isDirectory: true, size: 0, mtimeMs: 300, ext: '' },
  ];
  const makeListing = (currentPath = 'D:\\repo', list = entries) => ({
    mode: 'directory',
    listing: {
      currentPath,
      parentPath: currentPath === 'D:\\repo' ? 'D:\\' : 'D:\\repo',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries: list,
      totalCount: list.length,
      truncated: false,
    },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });

  emitToolResult(env, makeListing());

  const listEl = env.elements.get('list-container');
  const toastEl = env.elements.get('toast');
  const listCalls = () => env.posted.filter((m) => m.params?.name === 'list_directory');
  const renameCalls = () => env.posted.filter((m) => m.params?.name === 'rename_entry');

  // 1) Committing inline rename disables input immediately; switching to Artifacts tab while in flight must NOT
  //    be hijacked or cancelled when rename_entry resolves.
  listEl.querySelectorAll('.file-row')[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: 'F2', preventDefault() {} });
  const input1 = listEl.querySelector('.inline-rename-input');
  assert.ok(input1);
  assert.equal(input1.getAttribute('autocomplete'), 'off');
  assert.equal(input1.getAttribute('spellcheck'), 'false');
  input1.value = 'a1.txt';
  input1.dispatch('keydown', { key: 'Enter', preventDefault() {}, stopPropagation() {} });
  assert.equal(input1.disabled, true, 'committing rename must disable the input while RPC is in flight');
  assert.equal(renameCalls().length, 1);
  const renameReq1 = renameCalls().at(-1);

  const listCountBeforeArt = listCalls().length;
  env.elements.get('tab-artifacts').click();
  const artReq = env.posted.filter((m) => m.params?.name === 'get_recent_artifacts').at(-1);
  assert.ok(artReq);

  // rename_entry resolves while get_recent_artifacts is still in flight -> must NOT call list_directory.
  reply(env, renameReq1.id, { structuredContent: { ok: true, oldPath: 'D:\\repo\\a.txt', newPath: 'D:\\repo\\a1.txt', name: 'a1.txt' } });
  await flush();
  assert.equal(listCalls().length, listCountBeforeArt, 'rename completion must not cancel in-flight tab switch');
  assert.match(toastEl.textContent, /已重命名为：a1\.txt/);

  reply(env, artReq.id, { structuredContent: { mode: 'artifacts', artifacts: { items: [] } } });
  await flush();
  assert.equal(env.elements.get('tab-artifacts').classList.contains('active'), true);

  // Return to D:\repo directory view.
  env.elements.get('tab-dir').click();
  reply(env, listCalls().at(-1).id, { structuredContent: makeListing() });
  await flush();

  // 2) Navigating into a subdirectory while rename_entry is in flight must NOT pull the user back on completion.
  listEl.querySelectorAll('.file-row')[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: 'F2', preventDefault() {} });
  const input2 = listEl.querySelector('.inline-rename-input');
  input2.value = 'a2.txt';
  input2.dispatch('keydown', { key: 'Enter', preventDefault() {}, stopPropagation() {} });
  const renameReq2 = renameCalls().at(-1);

  listEl.querySelectorAll('.file-row')[2].dispatch('dblclick');
  const subListReq = listCalls().at(-1);
  assert.equal(subListReq.params.arguments.path, 'D:\\repo\\sub');
  reply(env, subListReq.id, { structuredContent: makeListing('D:\\repo\\sub', []) });
  await flush();

  const listCountInSub = listCalls().length;
  reply(env, renameReq2.id, { structuredContent: { ok: true, oldPath: 'D:\\repo\\a.txt', newPath: 'D:\\repo\\a2.txt', name: 'a2.txt' } });
  await flush();
  assert.equal(listCalls().length, listCountInSub, 'rename completion must not reload previous directory after navigating away');

  // Navigate back to D:\repo.
  env.elements.get('btn-up').click();
  reply(env, listCalls().at(-1).id, { structuredContent: makeListing() });
  await flush();

  // 3) Concurrent F2 on another row while first rename is in flight:
  //    a) First rename failure must NOT clobber the second row's active rename input.
  listEl.querySelectorAll('.file-row')[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: 'F2', preventDefault() {} });
  const input3 = listEl.querySelector('.inline-rename-input');
  input3.value = 'a3.txt';
  input3.dispatch('keydown', { key: 'Enter', preventDefault() {}, stopPropagation() {} });
  const renameReq3 = renameCalls().at(-1);

  listEl.querySelectorAll('.file-row')[1].dispatch('click');
  env.emitWindowEvent('keydown', { key: 'F2', preventDefault() {} });
  const bInput = listEl.querySelector('.inline-rename-input');
  assert.ok(bInput);
  assert.equal(bInput.disabled, false);
  bInput.value = 'b-editing.txt';

  reply(env, renameReq3.id, { isError: true, content: [{ type: 'text', text: '文件被占用' }] });
  await flush();
  assert.strictEqual(
    listEl.querySelector('.inline-rename-input'),
    bInput,
    'failed prior rename must not re-render and wipe the active second rename input'
  );
  assert.equal(bInput.value, 'b-editing.txt');
  assert.equal(toastEl.classList.contains('error'), true);

  //    b) First rename success while second row is actively editing must defer directory reload until second rename closes.
  bInput.dispatch('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} });
  listEl.querySelectorAll('.file-row')[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: 'F2', preventDefault() {} });
  const input4 = listEl.querySelector('.inline-rename-input');
  input4.value = 'a4.txt';
  input4.dispatch('keydown', { key: 'Enter', preventDefault() {}, stopPropagation() {} });
  const renameReq4 = renameCalls().at(-1);

  listEl.querySelectorAll('.file-row')[1].dispatch('click');
  env.emitWindowEvent('keydown', { key: 'F2', preventDefault() {} });
  const bInput2 = listEl.querySelector('.inline-rename-input');
  bInput2.value = 'b-still-typing.txt';

  const listCountBeforeDeferred = listCalls().length;
  reply(env, renameReq4.id, { structuredContent: { ok: true, oldPath: 'D:\\repo\\a.txt', newPath: 'D:\\repo\\a4.txt', name: 'a4.txt' } });
  await flush();
  assert.equal(listCalls().length, listCountBeforeDeferred, 'must not trigger loadDirectory while another inline rename is active');
  assert.strictEqual(listEl.querySelector('.inline-rename-input'), bInput2);
  assert.equal(bInput2.value, 'b-still-typing.txt');

  // Cancelling the second rename flushes the deferred directory refresh cleanly.
  bInput2.dispatch('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(listCalls().length, listCountBeforeDeferred + 1);
  reply(env, listCalls().at(-1).id, {
    structuredContent: makeListing('D:\\repo', [
      { name: 'a4.txt', path: 'D:\\repo\\a4.txt', isDirectory: false, size: 10, mtimeMs: 100, ext: '.txt' },
      entries[1],
      entries[2],
    ]),
  });
  await flush();

  // 4) Normal inline rename still reloads directory, highlights renamed entry, and restores focus to list-container.
  listEl.querySelectorAll('.file-row')[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: 'F2', preventDefault() {} });
  const input5 = listEl.querySelector('.inline-rename-input');
  input5.value = 'a5.txt';
  env.sandbox.document.activeElement = env.sandbox.document.body;
  input5.dispatch('keydown', { key: 'Enter', preventDefault() {}, stopPropagation() {} });
  const renameReq5 = renameCalls().at(-1);
  reply(env, renameReq5.id, { structuredContent: { ok: true, oldPath: 'D:\\repo\\a4.txt', newPath: 'D:\\repo\\a5.txt', name: 'a5.txt' } });
  await flush();
  reply(env, listCalls().at(-1).id, {
    structuredContent: makeListing('D:\\repo', [
      { name: 'a5.txt', path: 'D:\\repo\\a5.txt', isDirectory: false, size: 10, mtimeMs: 100, ext: '.txt' },
      entries[1],
      entries[2],
    ]),
  });
  await flush();
  assert.equal(listEl.querySelector('.file-row.selected')?.dataset.path, 'D:\\repo\\a5.txt');
  assert.strictEqual(env.sandbox.document.activeElement, listEl);
});

test('browser Shift+F10 scrolls offscreen selected row into view and clamps negative context menu top coordinate', async () => {
  const env = createPageSandbox(getTarget('browser'));
  answerInitialize(env, { updateModelContext: {} }, { theme: 'dark' });
  await flush();

  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries: [{ name: 'readme.md', path: 'D:\\repo\\readme.md', isDirectory: false, size: 100, mtimeMs: 1000, ext: '.md' }],
      totalCount: 1,
      truncated: false,
    },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [], sortBy: 'name', sortDir: 'asc' },
  });
  await flush();

  const listEl = env.elements.get('list-container');
  env.emitWindowEvent('keydown', { key: 'ArrowDown', target: listEl, preventDefault() {} });
  const row = listEl.querySelector('.file-row');
  let scrolledArgs = null;
  row.scrollIntoView = (opts) => { scrolledArgs = opts; };
  row.getBoundingClientRect = () => ({ left: 10, top: -210, right: 360, bottom: -180, width: 350, height: 30 });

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
});

test('browser card uses 25s trash timeout, restores cache/row-action focus, announces arrow nav, and supports Shift+F10 on root chips', async () => {
  const target = getTarget('browser');
  const env = createPageSandbox(target, { loadScripts: false });
  const timerDurations = [];
  const ariaNotes = [];
  env.sandbox.document.ariaNotify = (text, opts) => ariaNotes.push({ text, opts });
  const origSetTimeout = env.sandbox.setTimeout;
  env.sandbox.setTimeout = (fn, ms) => {
    timerDurations.push(ms);
    return origSetTimeout(fn, ms);
  };
  for (const relPath of target.sharedScripts) env.loadScript(relPath);
  env.loadScriptsTogether(target.pageScripts);

  answerInitialize(env, { openFile: {}, updateModelContext: {} });
  await flush();

  const basePayload = {
    mode: 'directory',
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: ['D:\\missing-pin'], sortBy: 'name', sortDir: 'asc' },
    roots: [
      { label: 'Work', path: 'D:\\work', category: 'pinned' },
      { label: 'Broken', path: 'D:\\missing-pin', category: 'pinned-invalid' },
    ],
    listing: {
      currentPath: 'D:\\work',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:', path: 'D:\\' }, { name: 'work', path: 'D:\\work' }],
      entries: [
        { name: 'docs', path: 'D:\\work\\docs', isDirectory: true, size: 0, mtimeMs: 1700000000000 },
        { name: 'notes.md', path: 'D:\\work\\notes.md', isDirectory: false, size: 512, mtimeMs: 1700000000000, ext: '.md', fileUri: 'file:///D:/work/notes.md' },
      ],
      totalCount: 2,
      truncated: false,
    },
  };
  emitToolResult(env, basePayload);

  // 1) ArrowDown / Shift+ArrowDown announce current row & multi-selection via ariaNotify.
  env.emitWindowEvent('keydown', { key: 'ArrowDown', preventDefault() {} });
  env.emitWindowEvent('keydown', { key: 'ArrowDown', shiftKey: true, preventDefault() {} });
  assert.equal(ariaNotes.length, 2);
  assert.match(ariaNotes[0].text, /docs，文件夹，第 1 \/ 2 项/);
  assert.match(ariaNotes[1].text, /notes\.md，文件，已选 2 项，第 2 \/ 2 项/);

  // 2) Focus a row action button and refresh directory -> focus stays on the matching row action button.
  const rows = env.elements.get('list-container').querySelectorAll('.file-row');
  rows[1].dispatch('click');
  const openBtn = Array.from(rows[1].querySelectorAll('.row-actions button')).find(
    (b) => b.dataset.rowAction === 'open'
  );
  assert.ok(openBtn);
  openBtn.focus();
  assert.strictEqual(env.sandbox.document.activeElement, openBtn);

  env.emitWindowEvent('keydown', { key: 'F5', preventDefault() {} });
  const refreshReq = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  assert.ok(refreshReq);
  reply(env, refreshReq.id, { structuredContent: basePayload });
  await flush();
  const refreshedRows = env.elements.get('list-container').querySelectorAll('.file-row');
  const nextOpenBtn = Array.from(refreshedRows[1].querySelectorAll('.row-actions button')).find(
    (b) => b.dataset.rowAction === 'open'
  );
  assert.strictEqual(env.sandbox.document.activeElement, nextOpenBtn);

  // 3) trash_entries uses 25000ms timeout (> server 20000ms recycle_items timeout).
  timerDurations.length = 0;
  refreshedRows[1].dispatch('click');
  env.elements.get('btn-batch-trash').click();
  env.elements.get('btn-action-confirm').click();
  assert.equal(timerDurations.includes(25000), true, 'trash_entries must pass timeoutMs: 25000');
  const trashReq = env.posted.filter((m) => m.params?.name === 'trash_entries').at(-1);
  reply(env, trashReq.id, { structuredContent: { count: 1, skipped: 0 } });
  await flush();
  const reloadAfterTrash = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  reply(env, reloadAfterTrash.id, {
    structuredContent: {
      ...basePayload,
      listing: { ...basePayload.listing, entries: [], totalCount: 0 },
    },
  });
  await flush();

  // 4) Shift+F10 on a focused .root-chip works even when current directory is empty, and Escape restores focus.
  const chips = env.elements.get('roots-bar').querySelectorAll('.root-chip');
  assert.equal(chips.length, 2);
  chips[1].focus();
  env.emitWindowEvent('keydown', { key: 'F10', shiftKey: true, target: chips[1], preventDefault() {} });
  const ctxMenu = env.elements.get('ctx-menu');
  assert.equal(ctxMenu.classList.contains('open'), true);
  assert.match(ctxMenu.textContent, /移除此失效收藏/);
  const firstMenuItem = ctxMenu.querySelector('.ctx-menuitem');
  assert.equal(firstMenuItem.classList.contains('active'), true);
  env.emitWindowEvent('keydown', { key: 'Escape', preventDefault() {} });
  assert.equal(ctxMenu.classList.contains('open'), false);
  assert.strictEqual(env.sandbox.document.activeElement, chips[1]);

  // 5) cleanPastedCache restores focus to btn-clean-cache (or btn-prefs when drawer closes mid-flight).
  env.elements.get('btn-prefs').click();
  const statsReq = env.posted.filter((m) => m.params?.name === 'manage_pasted_cache').at(-1);
  if (statsReq) {
    reply(env, statsReq.id, { structuredContent: { unreferencedCount: 1 } });
    await flush();
  }
  const btnCleanCache = env.elements.get('btn-clean-cache');
  btnCleanCache.focus();
  btnCleanCache.click();
  const pruneReq = env.posted.filter((m) => m.params?.name === 'manage_pasted_cache' && m.params?.arguments?.action === 'prune').at(-1);
  assert.ok(pruneReq);
  reply(env, pruneReq.id, { structuredContent: { removed: 1, freedBytes: 1024 } });
  await flush();
  const postStatsReq = env.posted.filter((m) => m.params?.name === 'manage_pasted_cache' && m.params?.arguments?.action === 'stats').at(-1);
  if (postStatsReq) {
    reply(env, postStatsReq.id, { structuredContent: { unreferencedCount: 0 } });
    await flush();
  }
  assert.equal(btnCleanCache.disabled, true, 'button disables when unreferenced cache reaches 0');
  assert.notStrictEqual(env.sandbox.document.activeElement, env.sandbox.document.body, 'focus must fall back inside prefs bar when clean button disables');
  assert.equal(env.elements.get('prefs-bar').contains(env.sandbox.document.activeElement), true);
});

test('browser card Shift+F10/ContextMenu targets focused file row even without selection', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const copied = [];
  env.sandbox.navigator.clipboard = {
    async writeText(text) {
      copied.push(text);
    },
  };

  answerInitialize(env, { openFile: {}, updateModelContext: {} });
  await flush();

  const entries = [
    { name: 'first.txt', path: 'D:\\demo\\first.txt', isDirectory: false, size: 12, mtimeMs: 1700000000000, ext: '.txt', fileUri: 'file:///D:/demo/first.txt' },
    { name: 'second.txt', path: 'D:\\demo\\second.txt', isDirectory: false, size: 24, mtimeMs: 1700000000000, ext: '.txt', fileUri: 'file:///D:/demo/second.txt' },
  ];
  emitToolResult(env, {
    mode: 'directory',
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [], sortBy: 'name', sortDir: 'asc' },
    roots: [{ name: 'D:', path: 'D:\\', category: 'drive', isPinned: false }],
    listing: {
      currentPath: 'D:\\demo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'demo', path: 'D:\\demo' }],
      entries,
      totalCount: 2,
      filteredCount: 2,
    },
  });

  const rows = env.elements.get('list-container').querySelectorAll('.file-row');
  assert.equal(rows.length, 2);
  const firstRowBtn = rows[0].querySelector('.row-actions button');
  const secondRowBtn = rows[1].querySelector('.row-actions button');
  assert.ok(firstRowBtn && secondRowBtn);

  // 1) With no row selected, Shift+F10 on focused row-action button opens menu for row 0.
  firstRowBtn.focus();
  env.emitWindowEvent('keydown', { key: 'F10', shiftKey: true, target: firstRowBtn, preventDefault() {} });
  const ctxMenu = env.elements.get('ctx-menu');
  assert.equal(ctxMenu.classList.contains('open'), true);
  Array.from(ctxMenu.querySelectorAll('.ctx-menuitem')).find((b) => b.textContent.includes('复制完整路径')).click();
  await flush();
  assert.equal(copied.at(-1), 'D:\\demo\\first.txt');

  // 2) With row 0 selected, ContextMenu on focused row 1 button opens menu for row 1.
  rows[0].dispatch('click');
  secondRowBtn.focus();
  env.emitWindowEvent('keydown', { key: 'ContextMenu', target: secondRowBtn, preventDefault() {} });
  assert.equal(ctxMenu.classList.contains('open'), true);
  Array.from(ctxMenu.querySelectorAll('.ctx-menuitem')).find((b) => b.textContent.includes('复制完整路径')).click();
  await flush();
  assert.equal(copied.at(-1), 'D:\\demo\\second.txt');
});

test('browser inline rename blur and unchanged Enter restore only the renamed row without detaching sibling rows', async () => {
  const env = createPageSandbox(getTarget('browser'));
  answerInitialize(env, { openFile: {}, updateModelContext: {} });
  await flush();

  const entries = [
    { name: 'alpha.txt', path: 'D:\\demo\\alpha.txt', isDirectory: false, size: 10, mtimeMs: 1700000000000, ext: '.txt' },
    { name: 'beta.txt', path: 'D:\\demo\\beta.txt', isDirectory: false, size: 20, mtimeMs: 1700000000000, ext: '.txt' },
  ];
  emitToolResult(env, {
    mode: 'directory',
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [], sortBy: 'name', sortDir: 'asc' },
    roots: [],
    listing: {
      currentPath: 'D:\\demo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'demo', path: 'D:\\demo' }],
      entries,
      totalCount: 2,
      filteredCount: 2,
    },
  });

  const listEl = env.elements.get('list-container');
  const initialRows = listEl.querySelectorAll('.file-row');
  initialRows[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: 'F2', preventDefault() {} });

  const renameRows = listEl.querySelectorAll('.file-row');
  const renameInput = renameRows[0].querySelector('.inline-rename-input');
  const siblingRowBeforeBlur = renameRows[1];
  assert.ok(renameInput, 'first row should enter inline rename mode');

  // Simulate mousedown(beta) -> blur(renameInput) -> click(beta): sibling row must remain the exact same connected DOM node.
  renameInput.dispatch('blur');
  const rowsAfterBlur = listEl.querySelectorAll('.file-row');
  assert.strictEqual(rowsAfterBlur[1], siblingRowBeforeBlur, 'blur cancel must not destroy sibling rows');
  assert.equal(siblingRowBeforeBlur.isConnected, true);
  assert.equal(rowsAfterBlur[0].querySelector('.inline-rename-input'), null);
  assert.equal(rowsAfterBlur[0].querySelector('.file-name')?.textContent, 'alpha.txt');
  siblingRowBeforeBlur.dispatch('click');
  assert.equal(siblingRowBeforeBlur.classList.contains('selected'), true);

  // Enter with unchanged name must also restore only the renamed row in-place.
  env.emitWindowEvent('keydown', { key: 'F2', preventDefault() {} });
  const rowsDuringSecondRename = listEl.querySelectorAll('.file-row');
  const firstRowBeforeEnter = rowsDuringSecondRename[0];
  const secondInput = rowsDuringSecondRename[1].querySelector('.inline-rename-input');
  assert.ok(secondInput);
  secondInput.dispatch('keydown', { key: 'Enter', preventDefault() {}, stopPropagation() {} });
  await flush();
  const rowsAfterEnter = listEl.querySelectorAll('.file-row');
  assert.strictEqual(rowsAfterEnter[0], firstRowBeforeEnter, 'unchanged Enter commit must preserve sibling rows');
  assert.equal(rowsAfterEnter[1].querySelector('.inline-rename-input'), null);
  assert.equal(rowsAfterEnter[1].querySelector('.file-name')?.textContent, 'beta.txt');
});

test('browser UX upgrades: undoable rename/unpin/batch-clear toasts, dynamic hint strip, pending action labels, and Quick Look retry', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const { timers } = installManualTimers(env);
  answerInitialize(env, { message: {}, updateModelContext: {} }, { theme: 'dark' });
  await flush();

  const el = (id) => env.elements.get(id);
  const listing = {
    currentPath: 'D:\\repo',
    parentPath: 'D:\\',
    breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
    entries: [
      { name: 'alpha.md', path: 'D:\\repo\\alpha.md', isDirectory: false, exists: true, size: 10, mtimeMs: 100, ext: '.md' },
      { name: 'beta.md', path: 'D:\\repo\\beta.md', isDirectory: false, exists: true, size: 20, mtimeMs: 100, ext: '.md' },
    ],
    totalCount: 2,
    truncated: false,
  };
  emitToolResult(env, {
    mode: 'directory',
    listing,
    roots: [{ label: 'repo', path: 'D:\\repo', category: 'pinned', badge: '收藏' }],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: ['D:\\repo'], sortBy: 'name', sortDir: 'asc' },
  });

  // 1) Concise hint strip hides boilerplate at 0 selection and omits redundant count when multi-selected.
  assert.equal(el('hint-text').textContent, '');
  assert.equal(el('hint-text').style.display, 'none');
  el('sel-folder-dbl').value = 'reveal';
  el('sel-folder-dbl').dispatch('change');
  assert.equal(el('hint-text').textContent, '');
  const prefReq = env.posted.filter((m) => m.params?.name === 'update_browser_prefs').at(-1);
  reply(env, prefReq.id, { structuredContent: { prefs: { folderDoubleClick: 'reveal' } } });
  await flush();

  // 2) Multi-select clear offers 1-click Undo toast with hover pause.
  const rows = el('list-container').querySelectorAll('.file-row');
  rows[0].dispatch('click');
  assert.match(el('hint-text').textContent, /F2 重命名/);
  rows[1].dispatch('click', { ctrlKey: true });
  assert.equal(el('hint-text').textContent.includes('已选 2 项'), false, 'multi-select hint must not duplicate batch-bar count');
  assert.match(el('hint-text').textContent, /Delete 回收站/);
  el('btn-batch-clear').click();
  assert.equal(el('batch-bar').style.display, 'none');
  const toastEl = el('toast');
  const undoClearBtn = toastEl.querySelector('.toast-action');
  assert.ok(undoClearBtn, 'clearing multi-selection must show Undo button in toast');
  const toastTimerBeforeHover = timers.at(-1);
  toastEl.dispatch('pointerenter');
  assert.equal(toastTimerBeforeHover.cleared, true, 'hovering toast must pause auto-dismiss');
  // New toast while hovered must refresh remaining duration instead of reusing stale remainder.
  el('btn-batch-clear').click();
  toastEl.dispatch('pointerleave');
  undoClearBtn.click();
  assert.equal(el('batch-bar').style.display, 'flex', 'clicking Undo must restore multi-selection');
  assert.equal(toastEl.inert, true, 'dismissed toast must be inert');
  assert.equal(toastEl.querySelector('.toast-action'), null, 'dismissed toast must drop expired Undo button');

  // Focusing Undo button then replacing toast with plain message must NOT deadlock toastFocused.
  el('btn-batch-clear').click();
  const focusedUndoBtn = toastEl.querySelector('.toast-action');
  assert.ok(focusedUndoBtn);
  focusedUndoBtn.focus();
  toastEl.dispatch('focusin');
  el('btn-open-current').click();
  const openDirReq = env.posted.filter((m) => m.params?.name === 'open_folder_in_explorer').at(-1);
  assert.ok(openDirReq);
  reply(env, openDirReq.id, { isError: true, content: [{ type: 'text', text: '无法打开' }] });
  await flush();
  const replacementTimer = timers.at(-1);
  assert.ok(replacementTimer && !replacementTimer.cleared, 'replacing focused undo toast must schedule auto-dismiss');
  replacementTimer.fn();
  assert.equal(toastEl.classList.contains('show'), false);
  // Restore multi-selection for subsequent assertions.
  rows[0].dispatch('click');
  rows[1].dispatch('click', { ctrlKey: true });

  // 3) Unpin offers Undo toast that re-pins.
  el('btn-pin').click();
  const unpinReq = env.posted.filter((m) => m.params?.name === 'update_browser_prefs').at(-1);
  assert.equal(unpinReq.params.arguments.unpinPath, 'D:\\repo');
  reply(env, unpinReq.id, { structuredContent: { roots: [], prefs: { pinnedPaths: [] } } });
  await flush();
  const undoPinBtn = toastEl.querySelector('.toast-action');
  assert.ok(undoPinBtn, 'unpin must offer Undo button');
  undoPinBtn.click();
  const repinReq = env.posted.filter((m) => m.params?.name === 'update_browser_prefs').at(-1);
  assert.equal(repinReq.params.arguments.pinPath, 'D:\\repo');
  reply(env, repinReq.id, { structuredContent: { roots: [{ label: 'repo', path: 'D:\\repo', category: 'pinned' }], prefs: { pinnedPaths: ['D:\\repo'] } } });
  await flush();

  // 4) Inline rename offers Undo toast that renames back to original name.
  rows[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: 'F2' });
  const renInput = el('list-container').querySelector('.inline-rename-input');
  renInput.value = 'renamed.md';
  renInput.dispatch('keydown', { key: 'Enter' });
  const renReq = env.posted.filter((m) => m.params?.name === 'rename_entry').at(-1);
  reply(env, renReq.id, { structuredContent: { ok: true, newPath: 'D:\\repo\\renamed.md' } });
  await flush();
  const dirAfterRen = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  reply(env, dirAfterRen.id, { structuredContent: { listing } });
  await flush();
  const undoRenBtn = toastEl.querySelector('.toast-action');
  assert.ok(undoRenBtn, 'rename must offer Undo button');
  undoRenBtn.click();
  const undoRenReq = env.posted.filter((m) => m.params?.name === 'rename_entry').at(-1);
  assert.equal(undoRenReq.params.arguments.path, 'D:\\repo\\renamed.md');
  assert.equal(undoRenReq.params.arguments.newName, 'alpha.md');
  reply(env, undoRenReq.id, { structuredContent: { ok: true, newPath: 'D:\\repo\\alpha.md' } });
  await flush();

  // 5) Action dialog uses solid primary/danger classes and pending labels while in-flight.
  el('btn-new-folder').click();
  assert.ok(el('btn-action-confirm').classList.contains('solid-primary'));
  el('action-dialog-input').value = 'new-sub';
  el('btn-action-confirm').click();
  assert.equal(el('btn-action-confirm').textContent, '创建中…');
  const mkReq = env.posted.filter((m) => m.params?.name === 'create_directory').at(-1);
  reply(env, mkReq.id, { structuredContent: { ok: true, path: 'D:\\repo\\new-sub' } });
  await flush();
  assert.equal(el('btn-action-confirm').textContent, '创建');

  // 6) Quick Look tool error renders a Retry button that re-invokes preview_file_content.
  const latestRows = el('list-container').querySelectorAll('.file-row');
  latestRows[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ' });
  const prevReq1 = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  reply(env, prevReq1.id, { isError: true, content: [{ type: 'text', text: '磁盘繁忙' }] });
  await flush();
  const retryBtn = el('ql-body').querySelector('.empty-actions button');
  assert.ok(retryBtn && retryBtn.textContent === '重试');
  const countBeforeRetry = env.posted.filter((m) => m.params?.name === 'preview_file_content').length;
  retryBtn.click();
  assert.equal(env.posted.filter((m) => m.params?.name === 'preview_file_content').length, countBeforeRetry + 1);
});

test('browser blocks keyboard fallthrough onto submitting inline rename while allowing rename switch to another row', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const a = { name: 'a.txt', path: 'D:\\repo\\a.txt', exists: true, isDirectory: false, size: 10, ext: '.txt', mtimeMs: 100 };
  const b = { name: 'b.txt', path: 'D:\\repo\\b.txt', exists: true, isDirectory: false, size: 20, ext: '.txt', mtimeMs: 200 };
  const listing = {
    currentPath: 'D:\\repo',
    parentPath: 'D:\\',
    breadcrumbs: [{ name: 'D:', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
    entries: [a, b],
    totalCount: 2,
    truncated: false,
  };
  emitToolResult(env, {
    mode: 'directory',
    listing,
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });

  const listEl = el('list-container');
  listEl.querySelectorAll('.file-row')[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: 'F2', target: listEl, preventDefault() {} });
  const renInput = listEl.querySelector('.inline-rename-input');
  assert.ok(renInput);
  assert.strictEqual(env.sandbox.document.activeElement, renInput);

  // Submit rename with Enter -> input becomes disabled, causing browser focus to drop to document.body.
  renInput.value = 'a-new.txt';
  renInput.dispatch('keydown', { key: 'Enter', preventDefault() {}, stopPropagation() {} });
  assert.equal(renInput.disabled, true);
  assert.strictEqual(env.sandbox.document.activeElement, env.sandbox.document.body);
  const renameReq = env.posted.filter((m) => m.params?.name === 'rename_entry').at(-1);
  assert.ok(renameReq);

  const postedCountBeforeKeys = env.posted.length;
  // While rename_entry is in-flight, Delete / Enter / Space / F2 / Ctrl+C targeting a.txt must all be blocked.
  env.emitWindowEvent('keydown', { key: 'Delete', target: env.sandbox.document.body, preventDefault() {} });
  assert.equal(el('action-dialog').open, false, 'Delete must not open trash dialog during in-flight rename');

  env.emitWindowEvent('keydown', { key: ' ', target: env.sandbox.document.body, preventDefault() {} });
  assert.equal(el('quick-look-dialog').open, false, 'Space must not open Quick Look during in-flight rename');

  env.emitWindowEvent('keydown', { key: 'Enter', target: env.sandbox.document.body, preventDefault() {} });
  env.emitWindowEvent('keydown', { key: 'F2', target: env.sandbox.document.body, preventDefault() {} });
  env.emitWindowEvent('keydown', { key: 'c', ctrlKey: true, target: env.sandbox.document.body, preventDefault() {} });
  assert.equal(env.posted.length, postedCountBeforeKeys, 'Enter/F2/Ctrl+C must not fire RPCs on submitting rename row');
  assert.strictEqual(listEl.querySelector('.inline-rename-input'), renInput);

  // Even multi-selection including submitting a.txt must still block Delete.
  listEl.querySelectorAll('.file-row')[1].dispatch('click', { ctrlKey: true });
  env.emitWindowEvent('keydown', { key: 'Delete', target: listEl, preventDefault() {} });
  assert.equal(el('action-dialog').open, false, 'Delete on multi-selection touching submitting rename must be blocked');

  // Manually selecting another row b.txt (excluding a.txt) and pressing F2 still starts rename on b.txt.
  listEl.querySelectorAll('.file-row')[1].dispatch('click');
  env.emitWindowEvent('keydown', { key: 'F2', target: listEl, preventDefault() {} });
  const bRenameInput = listEl.querySelector('.inline-rename-input');
  assert.ok(bRenameInput && bRenameInput !== renInput);
  assert.equal(bRenameInput.value, 'b.txt');
  assert.equal(bRenameInput.disabled, false);

  // When earlier rename_entry for a.txt settles, it must not clobber active rename input on b.txt.
  reply(env, renameReq.id, { structuredContent: { ok: true, newPath: 'D:\\repo\\a-new.txt' } });
  await flush();
  assert.strictEqual(listEl.querySelector('.inline-rename-input'), bRenameInput);
});

test('browser UX upgrades: pre-block non-recycle trash, folder warning, rename keep-input on error, manual path re-edit, recursive reset, Quick Look nav & binary fallback recovery', async () => {
  const env = createPageSandbox(getTarget('browser'));
  answerInitialize(env, { updateModelContext: {}, openFile: {} });
  await flush();

  const el = (id) => env.elements.get(id);
  const folderItem = { name: 'src', path: 'D:\\repo\\src', isDirectory: true, size: 0, mtimeMs: 100, ext: '' };
  const file1 = { name: 'a.txt', path: 'D:\\repo\\a.txt', isDirectory: false, size: 10, mtimeMs: 101, ext: '.txt' };
  const file2 = { name: 'b.pdf', path: 'D:\\repo\\b.pdf', isDirectory: false, size: 20, mtimeMs: 102, ext: '.pdf' };
  const file3 = { name: 'c.db', path: 'D:\\repo\\c.db', isDirectory: false, size: 30, mtimeMs: 103, ext: '.db' };
  const file4 = { name: 'd.zip', path: 'D:\\repo\\d.zip', isDirectory: false, size: 40, mtimeMs: 104, ext: '.zip' };
  const file5 = { name: 'e.mp4', path: 'D:\\repo\\e.mp4', isDirectory: false, size: 50, mtimeMs: 105, ext: '.mp4' };

  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries: [folderItem, file1, file2, file3, file4, file5],
      totalCount: 6,
      truncated: false,
    },
    roots: [
      { label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘' },
      { label: 'Z: NAS', path: 'Z:\\', category: 'drive-network', badge: '网络' },
    ],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });

  // 1) Folder trash confirmation warns explicitly about folder and its entire contents.
  const rows = el('list-container').querySelectorAll('.file-row');
  rows[0].dispatch('click');
  el('btn-batch-trash').click();
  assert.equal(el('action-dialog').open, true);
  assert.match(el('action-dialog-desc').textContent, /文件夹「src」及其全部内容/);
  el('btn-action-cancel').click();

  // 2) F2 inline rename failure keeps input open with typed value selected so user does not lose text.
  rows[1].dispatch('click');
  env.emitWindowEvent('keydown', { key: 'F2', target: el('list-container'), preventDefault() {} });
  const renameInput = el('list-container').querySelector('.inline-rename-input');
  assert.ok(renameInput);
  renameInput.value = 'conflict-name.txt';
  renameInput.dispatch('keydown', { key: 'Enter', preventDefault() {}, stopPropagation() {} });
  const renameReq = env.posted.filter((m) => m.params?.name === 'rename_entry').at(-1);
  reply(env, renameReq.id, { isError: true, content: [{ type: 'text', text: '目标名称已存在' }] });
  await flush();
  const stillOpenInput = el('list-container').querySelector('.inline-rename-input');
  assert.ok(stillOpenInput, 'rename input must stay open after server error');
  assert.equal(stillOpenInput.value, 'conflict-name.txt');
  assert.equal(stillOpenInput.disabled, false);
  stillOpenInput.dispatch('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} });

  // 3) Manual path error toast provides "重新编辑" action restoring the failed path into #path-input.
  el('btn-edit-path').click();
  el('path-input').value = 'D:\\repo\\typo-dir';
  el('path-input').dispatch('keydown', { key: 'Enter', preventDefault() {} });
  const badPathReq = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  reply(env, badPathReq.id, { isError: true, content: [{ type: 'text', text: '路径不存在' }] });
  await flush();
  const reEditBtn = el('toast').querySelector('.toast-action');
  assert.equal(reEditBtn?.textContent, '重新编辑');
  reEditBtn.click();
  assert.equal(el('path-input').value, 'D:\\repo\\typo-dir');
  el('path-input').dispatch('keydown', { key: 'Escape', preventDefault() {} });

  // 4) Clearing search resets recursiveSearch to false so recursive scan never lingers silently.
  el('btn-recursive').click();
  assert.equal(el('btn-recursive').getAttribute('aria-pressed'), 'true');
  el('search-input').value = 'abc';
  el('search-input').dispatch('input');
  el('btn-clear-search').click();
  assert.equal(el('btn-recursive').getAttribute('aria-pressed'), 'false');
  const clearListReq = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  if (clearListReq) {
    reply(env, clearListReq.id, {
      structuredContent: {
        mode: 'directory',
        listing: {
          currentPath: 'D:\\repo',
          parentPath: 'D:\\',
          breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
          entries: [folderItem, file1, file2, file3, file4, file5],
          totalCount: 6,
          truncated: false,
        },
      },
    });
    await flush();
  }

  // 5) Folder double-click preference change shows saved feedback toast.
  el('sel-folder-dbl').value = 'reveal';
  el('sel-folder-dbl').dispatch('change');
  const prefReq = env.posted.filter((m) => m.params?.name === 'update_browser_prefs').at(-1);
  assert.ok(prefReq);
  reply(env, prefReq.id, { structuredContent: { prefs: { folderDoubleClick: 'reveal', showHidden: false, pinnedPaths: [] } } });
  await flush();
  assert.match(el('toast').textContent, /双击文件夹偏好已保存/);

  // 6) Quick Look header prev/next switcher + Alt+ArrowDown + text EOF hides "读取下一段".
  el('list-container').querySelectorAll('.file-row')[1].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container'), preventDefault() {} });
  assert.equal(el('quick-look-dialog').open, true);
  assert.equal(el('ql-nav-group').style.display, 'inline-flex');
  assert.equal(el('ql-nav-pos').textContent, '2 / 6');
  const txtReq1 = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  reply(env, txtReq1.id, {
    structuredContent: {
      preview: { kind: 'text', text: 'chunk1', lineCount: 1, truncated: true, nextCursor: 'page-2', bytesRead: 6, meta: file1 },
    },
  });
  await flush();
  const moreBtn = el('ql-body').querySelector('.ql-text-next');
  assert.ok(moreBtn);
  moreBtn.focus();
  moreBtn.click();
  await flush();
  const txtReq2 = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  assert.notEqual(txtReq2.id, txtReq1.id);
  reply(env, txtReq2.id, {
    structuredContent: {
      preview: { kind: 'text', text: 'chunk2', lineCount: 1, truncated: false, nextCursor: null, bytesRead: 10, meta: file1 },
    },
  });
  await flush();
  assert.equal(moreBtn.style.display, 'none', 'load-more button must hide after reaching EOF');
  assert.notStrictEqual(env.sandbox.document.activeElement, moreBtn, 'focus must move off hidden EOF load-more button');
  assert.notStrictEqual(env.sandbox.document.activeElement, env.sandbox.document.body, 'EOF focus recovery must stay inside Quick Look');

  // Alt+] advances Quick Look to b.pdf (3 / 6) via preview_file_content, with error Retry -> binary fallback.
  el('quick-look-dialog').dispatch('keydown', { key: ']', code: 'BracketRight', altKey: true, preventDefault() {}, stopPropagation() {} });
  assert.equal(el('ql-nav-pos').textContent, '3 / 6');
  const pdfReq1 = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  assert.equal(pdfReq1.params.arguments.path, file2.path);
  reply(env, pdfReq1.id, { isError: true, content: [{ type: 'text', text: '文件读取超时' }] });
  await flush();
  const retryBtn = el('ql-body').querySelector('.empty-actions button');
  assert.equal(retryBtn?.textContent, '重试');
  retryBtn.click();
  const pdfReq2 = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  assert.notEqual(pdfReq2.id, pdfReq1.id);
  assert.equal(pdfReq2.params.arguments.path, file2.path);
  reply(env, pdfReq2.id, {
    structuredContent: {
      preview: {
        kind: 'binary',
        reason: '二进制文件暂不支持内置预览，可使用系统默认程序打开',
        meta: file2,
      },
    },
  });
  await flush();
  assert.match(el('ql-body').querySelector('.ql-placeholder')?.textContent || '', /二进制文件暂不支持内置预览/);

  // Next items -> c.db (4 / 6), d.zip (5 / 6), e.mp4 (6 / 6) all route through preview_file_content binary fallback.
  el('btn-ql-next').click();
  assert.equal(el('ql-nav-pos').textContent, '4 / 6');
  const dbReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  assert.equal(dbReq.params.arguments.path, file3.path);
  reply(env, dbReq.id, {
    structuredContent: {
      preview: { kind: 'binary', reason: '二进制文件暂不支持内置预览', meta: file3 },
    },
  });
  await flush();
  assert.match(el('ql-body').querySelector('.ql-placeholder')?.textContent || '', /二进制文件暂不支持内置预览/);

  el('btn-ql-next').click();
  assert.equal(el('ql-nav-pos').textContent, '5 / 6');
  const zipReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  assert.equal(zipReq.params.arguments.path, file4.path);
  reply(env, zipReq.id, {
    structuredContent: {
      preview: { kind: 'binary', reason: '二进制文件暂不支持内置预览', meta: file4 },
    },
  });
  await flush();
  assert.match(el('ql-body').querySelector('.ql-placeholder')?.textContent || '', /二进制文件暂不支持内置预览/);

  el('btn-ql-next').click();
  assert.equal(el('ql-nav-pos').textContent, '6 / 6');
  const mp4Req = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  assert.equal(mp4Req.params.arguments.path, file5.path);
  reply(env, mp4Req.id, {
    structuredContent: {
      preview: { kind: 'binary', reason: '二进制文件暂不支持内置预览', meta: file5 },
    },
  });
  await flush();
  assert.match(el('ql-body').querySelector('.ql-placeholder')?.textContent || '', /二进制文件暂不支持内置预览/);

  const openCountBefore = env.posted.filter((m) => m.params?.name === 'open_in_system').length;
  el('btn-ql-open').click();
  const openReqs = env.posted.filter((m) => m.params?.name === 'open_in_system');
  assert.equal(openReqs.length, openCountBefore + 1);
  assert.equal(openReqs.at(-1).params.arguments.path, file5.path);
  reply(env, openReqs.at(-1).id, { structuredContent: { ok: true } });
  await flush();
  el('btn-ql-close').click();

  const removedTools = new Set([
    'inspect_pdf_file',
    'render_pdf_page',
    'inspect_sqlite_file',
    'list_archive_entries',
    'read_archive_entry',
    'prepare_media_stream',
    'revoke_media_stream',
  ]);
  assert.equal(
    env.posted.some((m) => removedTools.has(m.params?.name)),
    false,
    'removed heavy preview tools must never be called'
  );

  // 7) P0-3: Network drive / UNC entries disable batch trash and block Trash modal upfront without showing misleading dialog.
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'Z:\\share',
      parentPath: 'Z:\\',
      breadcrumbs: [{ name: 'Z:\\', path: 'Z:\\' }, { name: 'share', path: 'Z:\\share' }],
      entries: [
        { name: 'remote1.txt', path: 'Z:\\share\\remote1.txt', isDirectory: false, size: 10, mtimeMs: 100, ext: '.txt' },
        { name: 'remote2.txt', path: 'Z:\\share\\remote2.txt', isDirectory: false, size: 20, mtimeMs: 101, ext: '.txt' },
      ],
      totalCount: 2,
      truncated: false,
    },
    roots: [{ label: 'Z: NAS', path: 'Z:\\', category: 'drive-network', badge: '网络' }],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  const netRows = el('list-container').querySelectorAll('.file-row');
  netRows[0].dispatch('click');
  netRows[1].dispatch('click', { shiftKey: true });
  assert.equal(el('batch-bar').style.display, 'flex');
  assert.equal(el('btn-batch-trash').disabled, true);
  env.emitWindowEvent('keydown', { key: 'Delete', target: el('list-container'), preventDefault() {} });
  assert.equal(el('action-dialog').open, false, 'network path must never open misleading recycle confirmation dialog');
  assert.match(el('toast').textContent, /网络驱动器不支持安全移入回收站/);
});

test('Batch 3C browser: new file, cut/paste, compress ZIP, compare 2 files, Alt+Enter properties, editor pref, blank context menu', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} }, { theme: 'dark' });
  await flush();

  const fileA = { name: 'a.js', path: 'D:\\work\\a.js', isDirectory: false, size: 1200, mtimeMs: 1000, ext: '.js' };
  const fileB = { name: 'b.js', path: 'D:\\work\\b.js', isDirectory: false, size: 2400, mtimeMs: 2000, ext: '.js' };
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\work',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'work', path: 'D:\\work' }],
      entries: [fileA, fileB],
      totalCount: 2,
      truncated: false,
    },
    roots: [{ label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘' }],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [], editorApp: 'auto' },
  });
  await flush();

  // 1) New file button opens action dialog and submits create_file
  el('btn-new-file').click();
  assert.equal(el('action-dialog').open, true);
  el('action-dialog-input').value = 'notes.md';
  el('btn-action-confirm').click();
  const createReq = env.posted.findLast((m) => m.params?.name === 'create_file');
  assert.equal(createReq.params.arguments.name, 'notes.md');
  reply(env, createReq.id, { structuredContent: { ok: true, path: 'D:\\work\\notes.md', name: 'notes.md' } });
  await flush();
  const reloadAfterCreate = env.posted.findLast((m) => m.params?.name === 'list_directory');
  reply(env, reloadAfterCreate.id, {
    structuredContent: {
      mode: 'directory',
      listing: {
        currentPath: 'D:\\work',
        parentPath: 'D:\\',
        breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'work', path: 'D:\\work' }],
        entries: [fileA, fileB],
        totalCount: 2,
        truncated: false,
      },
    },
  });
  await flush();

  // 2) Select first row -> Ctrl+X cuts (sets cut:true and .is-cut), Alt+Enter opens properties, Ctrl+V pastes
  const rows = el('list-container').querySelectorAll('.file-row');
  rows[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: 'x', ctrlKey: true, target: el('list-container'), preventDefault() {} });
  const cutReq = env.posted.findLast((m) => m.params?.name === 'copy_file_to_clipboard');
  assert.equal(cutReq.params.arguments.cut, true);
  reply(env, cutReq.id, { structuredContent: { ok: true, count: 1, effect: 'move' } });
  await flush();
  assert.equal(el('list-container').querySelectorAll('.file-row')[0].classList.contains('is-cut'), true);

  env.emitWindowEvent('keydown', { key: 'Enter', altKey: true, target: el('list-container'), preventDefault() {} });
  const propReq = env.posted.findLast((m) => m.params?.name === 'show_properties');
  assert.equal(propReq.params.arguments.path, 'D:\\work\\a.js');
  reply(env, propReq.id, { structuredContent: { ok: true } });
  await flush();

  env.emitWindowEvent('keydown', { key: 'v', ctrlKey: true, target: el('list-container'), preventDefault() {} });
  const pasteReq = env.posted.findLast((m) => m.params?.name === 'paste_entries');
  assert.equal(pasteReq.params.arguments.destDir, 'D:\\work');
  reply(env, pasteReq.id, { structuredContent: { ok: true, mode: 'move', count: 1, highlightPath: 'D:\\work\\a.js' } });
  await flush();
  const reloadAfterPaste = env.posted.findLast((m) => m.params?.name === 'list_directory');
  reply(env, reloadAfterPaste.id, {
    structuredContent: {
      mode: 'directory',
      listing: {
        currentPath: 'D:\\work',
        parentPath: 'D:\\',
        breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'work', path: 'D:\\work' }],
        entries: [fileA, fileB],
        totalCount: 2,
        truncated: false,
      },
    },
  });
  await flush();
  assert.equal(el('list-container').querySelectorAll('.file-row')[0].classList.contains('is-cut'), false);

  // 3) Select 2 files -> batch bar shows Compare & ZIP buttons and triggers compare_files / compress_to_zip
  const rows2 = el('list-container').querySelectorAll('.file-row');
  rows2[0].dispatch('click');
  rows2[1].dispatch('click', { ctrlKey: true });
  assert.equal(el('btn-batch-compare').style.display, 'inline-flex');
  assert.equal(el('btn-batch-zip').style.display, 'inline-flex');

  el('btn-batch-compare').click();
  const cmpReq = env.posted.findLast((m) => m.params?.name === 'compare_files');
  assert.equal(cmpReq.params.arguments.leftPath, 'D:\\work\\a.js');
  assert.equal(cmpReq.params.arguments.rightPath, 'D:\\work\\b.js');
  reply(env, cmpReq.id, { structuredContent: { ok: true, label: 'VS Code' } });
  await flush();

  el('btn-batch-zip').click();
  const zipReq = env.posted.findLast((m) => m.params?.name === 'compress_to_zip');
  assert.equal(zipReq.params.arguments.destDir, 'D:\\work');
  reply(env, zipReq.id, { structuredContent: { ok: true, name: 'work.zip', path: 'D:\\work\\work.zip', entryCount: 2 } });
  await flush();

  // 4) Editor preference dropdown persists editorApp
  el('sel-editor-app').value = 'vscode';
  el('sel-editor-app').dispatch('change');
  const prefReq = env.posted.findLast((m) => m.params?.name === 'update_browser_prefs');
  assert.equal(prefReq.params.arguments.editorApp, 'vscode');
  reply(env, prefReq.id, { structuredContent: { prefs: { editorApp: 'vscode' } } });
  await flush();

  // 5) Blank list context menu opens folder actions
  el('list-container').dispatch('contextmenu', { target: el('list-container'), clientX: 20, clientY: 20, preventDefault() {}, stopPropagation() {} });
  assert.equal(el('ctx-menu').classList.contains('open'), true);
  assert.ok(el('ctx-menu').textContent.includes('新建文件'));
  assert.ok(el('ctx-menu').textContent.includes('粘贴'));

  // 6) Ctrl+V also triggers paste_entries in an empty directory
  env.elements.get('ctx-menu').classList.remove('open');
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\empty-dir',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:', path: 'D:\\' }, { name: 'empty-dir', path: 'D:\\empty-dir' }],
      entries: [],
      totalCount: 0,
      truncated: false,
    },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [], sortBy: 'name', sortDir: 'asc', editorApp: 'vscode' },
  });
  await flush();
  const beforeEmptyPaste = env.posted.filter((m) => m.params?.name === 'paste_entries').length;
  env.emitWindowEvent('keydown', { key: 'v', ctrlKey: true, target: el('list-container'), preventDefault() {} });
  await flush();
  const afterEmptyPaste = env.posted.filter((m) => m.params?.name === 'paste_entries');
  assert.equal(afterEmptyPaste.length, beforeEmptyPaste + 1, 'Ctrl+V in empty dir must trigger paste_entries');
  assert.equal(afterEmptyPaste.at(-1).params.arguments.destDir, 'D:\\empty-dir');
});

test('Batch 3 UX tail: ZIP+copy, clipboard image paste, same-dir revealMany, and toast open-conversation action', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {}, message: {}, openLink: {} }, { theme: 'dark' });
  await flush();

  const fileA = { name: 'a.txt', path: 'D:\\work\\a.txt', isDirectory: false, exists: true, size: 100, mtimeMs: 1000, ext: '.txt' };
  const fileB = { name: 'b.txt', path: 'D:\\work\\b.txt', isDirectory: false, exists: true, size: 200, mtimeMs: 2000, ext: '.txt' };
  const makeDirPayload = (entries = [fileA, fileB]) => ({
    mode: 'directory',
    listing: {
      currentPath: 'D:\\work',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'work', path: 'D:\\work' }],
      entries,
      totalCount: entries.length,
      truncated: false,
    },
    roots: [{ label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘' }],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  emitToolResult(env, makeDirPayload());
  await flush();

  // 1) Multi-select same-dir items -> batch bar shows ZIP+copy & revealMany, context menu exposes both.
  const rows = el('list-container').querySelectorAll('.file-row');
  rows[0].dispatch('click');
  rows[1].dispatch('click', { ctrlKey: true });
  assert.equal(el('btn-batch-zip-copy').style.display, 'inline-flex');
  assert.equal(el('btn-batch-reveal').style.display, 'inline-flex');

  // Batch bar "打包并复制" sends compress_to_zip with copyToClipboard: true, reloads & highlights .zip.
  el('btn-batch-zip-copy').click();
  const zipCopyReq = env.posted.findLast((m) => m.params?.name === 'compress_to_zip');
  assert.deepEqual([...zipCopyReq.params.arguments.paths], ['D:\\work\\a.txt', 'D:\\work\\b.txt']);
  assert.equal(zipCopyReq.params.arguments.destDir, 'D:\\work');
  assert.equal(zipCopyReq.params.arguments.copyToClipboard, true);
  reply(env, zipCopyReq.id, {
    structuredContent: {
      ok: true,
      name: 'work.zip',
      path: 'D:\\work\\work.zip',
      entryCount: 2,
      copiedToClipboard: true,
    },
  });
  await flush();
  assert.match(el('toast').textContent, /已打包生成 work\.zip.*并复制到剪贴板/);
  assert.equal(el('toast').classList.contains('error'), false);
  const zipFile = { name: 'work.zip', path: 'D:\\work\\work.zip', isDirectory: false, exists: true, size: 512, mtimeMs: 3000, ext: '.zip' };
  const reloadAfterZip = env.posted.findLast((m) => m.params?.name === 'list_directory');
  reply(env, reloadAfterZip.id, { structuredContent: makeDirPayload([fileA, fileB, zipFile]) });
  await flush();
  assert.equal(el('list-container').querySelector('.file-row.selected')?.dataset.path, 'D:\\work\\work.zip');

  // Fallback error toast when copiedToClipboard === false (triggered via multi-select context menu).
  const rows2 = el('list-container').querySelectorAll('.file-row');
  rows2[0].dispatch('click');
  rows2[1].dispatch('click', { ctrlKey: true });
  rows2[0].dispatch('contextmenu', { clientX: 24, clientY: 24, preventDefault() {}, stopPropagation() {} });
  const zipCopyMenuItem = Array.from(el('ctx-menu').querySelectorAll('.ctx-menuitem')).find((b) =>
    b.textContent.includes('打包为 ZIP 并复制到剪贴板')
  );
  assert.ok(zipCopyMenuItem, 'multi-select context menu must expose ZIP+copy item');
  zipCopyMenuItem.click();
  const zipCopyReq2 = env.posted.findLast((m) => m.params?.name === 'compress_to_zip');
  assert.equal(zipCopyReq2.params.arguments.copyToClipboard, true);
  reply(env, zipCopyReq2.id, {
    structuredContent: {
      ok: true,
      name: 'work-2.zip',
      path: 'D:\\work\\work-2.zip',
      entryCount: 2,
      copiedToClipboard: false,
    },
  });
  await flush();
  assert.match(el('toast').textContent, /复制到剪贴板失败/);
  assert.equal(el('toast').classList.contains('error'), true);
  const reloadAfterZip2 = env.posted.findLast((m) => m.params?.name === 'list_directory');
  reply(env, reloadAfterZip2.id, { structuredContent: makeDirPayload([fileA, fileB]) });
  await flush();

  // 2) Same-dir multi-select "在资源管理器中定位" calls reveal_in_explorer with paths[].
  const rows3 = el('list-container').querySelectorAll('.file-row');
  rows3[0].dispatch('click');
  rows3[1].dispatch('click', { ctrlKey: true });
  el('btn-batch-reveal').click();
  const revealManyReq = env.posted.findLast((m) => m.params?.name === 'reveal_in_explorer');
  assert.equal(revealManyReq.params.arguments.path, 'D:\\work\\a.txt');
  assert.deepEqual([...revealManyReq.params.arguments.paths], ['D:\\work\\a.txt', 'D:\\work\\b.txt']);
  reply(env, revealManyReq.id, { structuredContent: { ok: true, count: 2 } });
  await flush();
  assert.match(el('toast').textContent, /已在资源管理器中定位 2 项/);

  // Multi-select items from different parent directories hide #btn-batch-reveal.
  const crossDirEntries = [
    { name: 'one.txt', path: 'D:\\work\\sub1\\one.txt', relativePath: 'sub1\\one.txt', isDirectory: false, exists: true, size: 10, mtimeMs: 100, ext: '.txt' },
    { name: 'two.txt', path: 'D:\\work\\sub2\\two.txt', relativePath: 'sub2\\two.txt', isDirectory: false, exists: true, size: 20, mtimeMs: 200, ext: '.txt' },
  ];
  emitToolResult(env, makeDirPayload(crossDirEntries));
  const crossRows = el('list-container').querySelectorAll('.file-row');
  crossRows[0].dispatch('click');
  crossRows[1].dispatch('click', { ctrlKey: true });
  assert.equal(el('btn-batch-reveal').style.display, 'none');

  // 3) Ctrl+V paste_entries returning mode: 'image' clears cut state, shows image toast, reloads & highlights pasted PNG.
  emitToolResult(env, makeDirPayload([fileA, fileB]));
  const rows4 = el('list-container').querySelectorAll('.file-row');
  rows4[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: 'x', ctrlKey: true, target: el('list-container'), preventDefault() {} });
  const cutReq = env.posted.findLast((m) => m.params?.name === 'copy_file_to_clipboard');
  reply(env, cutReq.id, { structuredContent: { ok: true, count: 1, effect: 'move' } });
  await flush();
  assert.equal(el('list-container').querySelectorAll('.file-row')[0].classList.contains('is-cut'), true);

  env.emitWindowEvent('keydown', { key: 'v', ctrlKey: true, target: el('list-container'), preventDefault() {} });
  const pasteImgReq = env.posted.findLast((m) => m.params?.name === 'paste_entries');
  assert.equal(pasteImgReq.params.arguments.destDir, 'D:\\work');
  const pastedPng = {
    name: 'pasted-20261215-160000.png',
    path: 'D:\\work\\pasted-20261215-160000.png',
    isDirectory: false,
    exists: true,
    size: 4096,
    mtimeMs: 4000,
    ext: '.png',
  };
  reply(env, pasteImgReq.id, {
    structuredContent: {
      ok: true,
      mode: 'image',
      name: pastedPng.name,
      highlightPath: pastedPng.path,
    },
  });
  await flush();
  assert.match(el('toast').textContent, /已将剪贴板图片保存为 pasted-20261215-160000\.png/);
  const reloadAfterPasteImg = env.posted.findLast((m) => m.params?.name === 'list_directory');
  reply(env, reloadAfterPasteImg.id, { structuredContent: makeDirPayload([fileA, fileB, pastedPng]) });
  await flush();
  assert.equal(el('list-container').querySelectorAll('.file-row')[0].classList.contains('is-cut'), false);
  assert.equal(el('list-container').querySelector('.file-row.selected')?.dataset.path, pastedPng.path);

  // 4) New conversation toast shows "打开会话" action button when host supports openLink & returns conversationId.
  const rows5 = el('list-container').querySelectorAll('.file-row');
  rows5[0].dispatch('click');
  rows5[1].dispatch('click', { ctrlKey: true });
  el('btn-batch-chat').click();
  const chatReq = env.posted.findLast((m) => m.method === 'ui/message');
  reply(env, chatReq.id, {
    _meta: { 'com.google.antigravity/message': { conversationId: 'conv-abc12345-xyz' } },
  });
  await flush();
  const openConvBtn = el('toast').querySelector('.toast-action');
  assert.ok(openConvBtn, 'toast must show 打开会话 action button when openLink is supported');
  assert.equal(openConvBtn.textContent, '打开会话');
  openConvBtn.click();
  const openLinkReq = env.posted.findLast((m) => m.method === 'ui/open-link');
  assert.equal(openLinkReq?.params?.url, 'conversation://conv-abc12345-xyz');
  reply(env, openLinkReq.id, {});
  await flush();

  // Without openLink capability, plain toast renders without .toast-action.
  const envNoLink = createPageSandbox(getTarget('browser'));
  answerInitialize(envNoLink, { message: {} }, { theme: 'light' });
  await flush();
  emitToolResult(envNoLink, makeDirPayload([fileA, fileB]));
  const rowsNoLink = envNoLink.elements.get('list-container').querySelectorAll('.file-row');
  rowsNoLink[0].dispatch('click');
  rowsNoLink[1].dispatch('click', { ctrlKey: true });
  envNoLink.elements.get('btn-batch-chat').click();
  const chatReqNoLink = envNoLink.posted.findLast((m) => m.method === 'ui/message');
  reply(envNoLink, chatReqNoLink.id, {
    _meta: { 'com.google.antigravity/message': { conversationId: 'conv-no-link-1' } },
  });
  await flush();
  assert.equal(envNoLink.elements.get('toast').querySelector('.toast-action'), null);
  assert.match(envNoLink.elements.get('toast').textContent, /新开后台对话/);
});

test('browser blocks trashing files on optical drives (光驱 / cdrom) while allowing fixed drives (P2-15)', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const roots = [
    { label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘', driveType: 'fixed' },
    { label: 'E: Win11_ISO', path: 'E:\\', category: 'drive', badge: '光驱' },
    { label: 'F: DVD', path: 'F:\\', category: 'drive', driveType: 'cdrom' },
  ];

  // 1) Optical drive identified by Chinese badge '光驱' must block recycle on batch bar & Delete shortcut.
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'E:\\sources',
      parentPath: 'E:\\',
      breadcrumbs: [{ name: 'E:\\', path: 'E:\\' }, { name: 'sources', path: 'E:\\sources' }],
      entries: [
        { name: 'boot.wim', path: 'E:\\sources\\boot.wim', isDirectory: false, size: 1024, mtimeMs: 100, ext: '.wim' },
        { name: 'install.esd', path: 'E:\\sources\\install.esd', isDirectory: false, size: 2048, mtimeMs: 101, ext: '.esd' },
      ],
      totalCount: 2,
      truncated: false,
    },
    roots,
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  await flush();

  const opticalRows = el('list-container').querySelectorAll('.file-row');
  opticalRows[0].dispatch('click');
  opticalRows[1].dispatch('click', { shiftKey: true });
  assert.equal(el('batch-bar').style.display, 'flex');
  assert.equal(el('btn-batch-trash').disabled, true, '光驱 drive must disable batch trash button');
  assert.match(el('btn-batch-trash').title, /非本地固定磁盘不支持安全移入回收站/);

  const trashBefore = env.posted.filter((m) => m.params?.name === 'trash_entries').length;
  env.emitWindowEvent('keydown', { key: 'Delete', target: el('list-container'), preventDefault() {} });
  assert.equal(el('action-dialog').open, false, 'optical drive must never open recycle confirmation dialog');
  assert.match(el('toast').textContent, /非本地固定磁盘不支持安全移入回收站/);
  assert.equal(env.posted.filter((m) => m.params?.name === 'trash_entries').length, trashBefore);

  // 2) Optical drive identified by driveType: 'cdrom' (without Chinese badge) is also blocked.
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'F:\\disc',
      parentPath: 'F:\\',
      breadcrumbs: [{ name: 'F:\\', path: 'F:\\' }, { name: 'disc', path: 'F:\\disc' }],
      entries: [
        { name: 'track01.wav', path: 'F:\\disc\\track01.wav', isDirectory: false, size: 512, mtimeMs: 100, ext: '.wav' },
      ],
      totalCount: 1,
      truncated: false,
    },
    roots,
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  await flush();
  el('list-container').querySelectorAll('.file-row')[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: 'Delete', target: el('list-container'), preventDefault() {} });
  assert.equal(el('action-dialog').open, false, 'cdrom driveType must never open recycle confirmation dialog');
  assert.match(el('toast').textContent, /非本地固定磁盘不支持安全移入回收站/);

  // 3) Fixed drive D:\ continues to allow opening the recycle confirmation dialog.
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\work',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'work', path: 'D:\\work' }],
      entries: [
        { name: 'draft.txt', path: 'D:\\work\\draft.txt', isDirectory: false, size: 128, mtimeMs: 100, ext: '.txt' },
      ],
      totalCount: 1,
      truncated: false,
    },
    roots,
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  await flush();
  el('list-container').querySelectorAll('.file-row')[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: 'Delete', target: el('list-container'), preventDefault() {} });
  assert.equal(el('action-dialog').open, true, 'fixed drive must still allow opening recycle confirmation dialog');
  el('btn-action-cancel').click();
});

test('browser UX Step 1 fileops: partial trash failure error toast, paste pending feedback + aria-disabled, Enter vs dblclick folder semantics, and neutral action dialog', async () => {
  const { env, clock } = createTimedPageSandbox('browser');
  answerInitialize(env, { updateModelContext: {}, message: {} });
  await flush();

  const el = (id) => env.elements.get(id);

  // 1) M1: static action-dialog defaults are neutral before first open.
  assert.equal(el('action-dialog-input').getAttribute('aria-label'), '名称');
  assert.equal(el('btn-action-confirm').textContent.trim(), '确定');

  const dirItem = { name: 'docs', path: 'D:\\repo\\docs', isDirectory: true, exists: true, mtimeMs: 100 };
  const fileA = { name: 'ok.txt', path: 'D:\\repo\\ok.txt', isDirectory: false, exists: true, size: 10, mtimeMs: 100 };
  const fileB = { name: 'locked.docx', path: 'D:\\repo\\locked.docx', isDirectory: false, exists: true, size: 20, mtimeMs: 200 };
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries: [dirItem, fileA, fileB],
      totalCount: 3,
      truncated: false,
    },
    roots: [{ label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘', driveType: 'fixed' }],
    prefs: { showHidden: false, folderDoubleClick: 'reveal', pinnedPaths: [] },
  });
  await flush();

  // 2) M3: in directory mode with folderDoubleClick: 'reveal', Enter still enters folder while mouse dblclick reveals.
  const rows = el('list-container').querySelectorAll('.file-row');
  rows[0].dispatch('click');
  rows[0].dispatch('dblclick');
  const revealReq = env.posted.findLast((m) => m.params?.name === 'reveal_in_explorer');
  assert.equal(revealReq?.params?.arguments?.path, dirItem.path);
  reply(env, revealReq.id, { structuredContent: { ok: true } });
  await flush();

  const listBeforeEnter = env.posted.filter((m) => m.params?.name === 'list_directory').length;
  env.emitWindowEvent('keydown', { key: 'Enter', target: el('list-container'), preventDefault() {} });
  const enterListReqs = env.posted.filter((m) => m.params?.name === 'list_directory').slice(listBeforeEnter);
  assert.equal(enterListReqs.length, 1, 'Enter on directory must enter folder regardless of folderDoubleClick pref');
  assert.equal(enterListReqs[0].params.arguments.path, dirItem.path);
  reply(env, enterListReqs[0].id, { isError: true, content: [{ type: 'text', text: 'EACCES: permission denied' }] });
  await flush();
  assert.match(el('toast').textContent, /权限不足/);

  // 3) H1: batch trash partial failure shows ERROR toast with counts & locking processes (never success).
  rows[1].dispatch('click');
  rows[2].dispatch('click', { ctrlKey: true });
  el('btn-batch-trash').click();
  assert.equal(el('action-dialog').open, true);
  el('btn-action-confirm').click();
  const trashReq = env.posted.findLast((m) => m.params?.name === 'trash_entries');
  reply(env, trashReq.id, {
    content: [{ type: 'text', text: '已将 1 项移入回收站，另有 1 项失败（可能被 WINWORD.EXE (PID 4321) 占用）' }],
    structuredContent: {
      ok: true,
      count: 1,
      skipped: 0,
      failed: [fileB.path],
      lockingProcesses: [{ name: 'WINWORD.EXE', pid: 4321 }],
    },
  });
  await flush();
  assert.equal(el('toast').classList.contains('error'), true, 'partial trash failure must display error toast');
  assert.match(el('toast').textContent, /1 项失败/);
  assert.match(el('toast').textContent, /WINWORD\.EXE/);

  // Answer the post-trash refresh.
  const postTrashRefresh = env.posted.findLast((m) => m.params?.name === 'list_directory');
  reply(env, postTrashRefresh.id, {
    structuredContent: {
      mode: 'directory',
      listing: {
        currentPath: 'D:\\repo',
        parentPath: 'D:\\',
        breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
        entries: [dirItem, fileB],
        totalCount: 2,
        truncated: false,
      },
    },
  });
  await flush();

  // 4) H12 + M2: pasteIntoCurrentDir uses aria-disabled (not disabled), shows 220ms pending toast, and handles busy Ctrl+V.
  const btnPaste = el('btn-paste');
  btnPaste.focus();
  env.emitWindowEvent('keydown', { key: 'v', ctrlKey: true, target: el('list-container'), preventDefault() {} });
  assert.equal(btnPaste.getAttribute('aria-disabled'), 'true');
  assert.equal(btnPaste.disabled, false, '#btn-paste must use aria-disabled instead of disabled to preserve focus');
  const pasteReq = env.posted.findLast((m) => m.params?.name === 'paste_entries');
  assert.ok(pasteReq);

  const pendingTimer = clock.active().find((t) => t.ms === 220);
  assert.ok(pendingTimer, 'paste must schedule 220ms pending toast timer');
  clock.runNext((t) => t.ms === 220);
  assert.equal(el('toast').textContent, '正在粘贴…');

  // Repeat Ctrl+V while busy must inform user without sending duplicate RPC.
  const pasteCallsBeforeRepeat = env.posted.filter((m) => m.params?.name === 'paste_entries').length;
  env.emitWindowEvent('keydown', { key: 'v', ctrlKey: true, target: el('list-container'), preventDefault() {} });
  assert.equal(env.posted.filter((m) => m.params?.name === 'paste_entries').length, pasteCallsBeforeRepeat);
  assert.equal(el('toast').textContent, '正在粘贴，请稍候…');

  reply(env, pasteReq.id, { structuredContent: { ok: true, count: 1, mode: 'copy', createdPaths: ['D:\\repo\\new.txt'] } });
  await flush();
  const postPasteRefresh = env.posted.findLast((m) => m.params?.name === 'list_directory');
  reply(env, postPasteRefresh.id, {
    structuredContent: {
      mode: 'directory',
      listing: {
        currentPath: 'D:\\repo',
        parentPath: 'D:\\',
        breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
        entries: [dirItem, fileB, { name: 'new.txt', path: 'D:\\repo\\new.txt', isDirectory: false, exists: true, size: 5, mtimeMs: 300 }],
        totalCount: 3,
        truncated: false,
      },
    },
  });
  await flush();
  assert.equal(btnPaste.getAttribute('aria-disabled'), null);

  // 5) M2: batch ZIP buttons use aria-disabled="true" while busy (not .disabled).
  const curRows = el('list-container').querySelectorAll('.file-row');
  curRows[1].dispatch('click');
  curRows[2].dispatch('click', { ctrlKey: true });
  el('btn-batch-zip').click();
  assert.equal(el('btn-batch-zip').getAttribute('aria-disabled'), 'true');
  assert.equal(el('btn-batch-zip').disabled, false);
  assert.equal(el('btn-batch-zip-copy').getAttribute('aria-disabled'), 'true');
  const zipReq = env.posted.findLast((m) => m.params?.name === 'compress_to_zip');
  reply(env, zipReq.id, { structuredContent: { ok: true, zipPath: 'D:\\repo\\archive.zip', zipName: 'archive.zip', count: 2 } });
  await flush();
  const postZipRefresh = env.posted.findLast((m) => m.params?.name === 'list_directory');
  reply(env, postZipRefresh.id, {
    structuredContent: {
      mode: 'directory',
      listing: {
        currentPath: 'D:\\repo',
        parentPath: 'D:\\',
        breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
        entries: [dirItem, fileB],
        totalCount: 2,
        truncated: false,
      },
    },
  });
  await flush();
  assert.equal(el('btn-batch-zip').getAttribute('aria-disabled'), null);
});
