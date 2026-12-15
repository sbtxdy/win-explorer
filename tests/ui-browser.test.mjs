import test from 'node:test';
import assert from 'node:assert/strict';
import { createPageSandbox, installIntersectionObserver, installResizeObserver } from './helpers/dom-sandbox.mjs';
import { answerInitialize, createTimedPageSandbox, emitHostContext, emitToolResult, emitToolResultParams, flush, getTarget, installManualTimers, reply } from './helpers/ui-host.mjs';

test('browser view reports inline height from list content, resets sort on new tool-result, and protects history index on error', async () => {
  const env = createPageSandbox(getTarget('browser'));
  env.sandbox.document.documentElement.scrollHeight = 460;
  env.elements.get('app').clientHeight = 460;
  env.elements.get('list-container').clientHeight = 290;
  env.elements.get('list-container').scrollHeight = 640;

  answerInitialize(env, { message: {}, updateModelContext: {} }, { theme: 'dark', containerDimensions: { maxHeight: 720 } });
  await flush();

  // Real inline measurement: chrome(170) + listScroll(640) + 4 = 814 -> clamped to maxHeight 720.
  const sizeEvents = () => env.posted.filter((m) => m.method === 'ui/notifications/size-changed');
  assert.equal(sizeEvents().length, 1);
  assert.equal(sizeEvents()[0].params.height, 720);

  emitHostContext(env, { containerDimensions: { maxHeight: 800 } });
  assert.equal(sizeEvents().length, 2);
  assert.equal(sizeEvents()[1].params.height, 800);

  // Typing a search query & changing sort then receiving a fresh tool-result clears search and resets sort.
  const searchInput = env.elements.get('search-input');
  const selSort = env.elements.get('sel-sort');
  searchInput.value = 'old-filter';
  searchInput.dispatch('input');
  selSort.value = 'mtime:desc';
  selSort.dispatch('change');

  emitToolResult(env, {
    mode: 'directory',
    listing: { currentPath: 'D:\\repo\\a', parentPath: 'D:\\repo', breadcrumbs: [], entries: [], totalCount: 0, truncated: false },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  assert.equal(searchInput.value, '');
  assert.equal(selSort.value, 'name:asc');

  // Push second dir into history via root click -> then click Back and fail RPC -> historyIdx must NOT shift!
  emitToolResult(env, {
    mode: 'directory',
    listing: { currentPath: 'D:\\repo\\b', parentPath: 'D:\\repo', breadcrumbs: [], entries: [], totalCount: 0, truncated: false },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  const btnBack = env.elements.get('btn-back');
  const btnForward = env.elements.get('btn-forward');
  assert.equal(btnBack.disabled, false);
  assert.equal(btnForward.disabled, true);

  btnBack.dispatch('click');
  const backReq = env.posted.filter((m) => m.method === 'tools/call' && m.params.name === 'list_directory').pop();
  reply(env, backReq.id, { isError: true, content: [{ type: 'text', text: '目录已删除' }] });
  await flush();
  assert.equal(btnForward.disabled, true, 'Failed history navigation must not advance forward pointer');
});

test('browser restores breadcrumbs after invalid manual path, cancels stale search debounce on navigation, and toasts missingRequestedPath', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const { timers } = installManualTimers(env);

  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  // Delivering missingRequestedPath surfaces a clear fallback toast.
  emitToolResult(env, {
    mode: 'directory',
    missingRequestedPath: 'D:\\repo\\gone-dir',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries: [],
      totalCount: 0,
      truncated: false,
    },
    roots: [{ label: 'C:', path: 'C:\\', category: 'drive', badge: '磁盘' }],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  assert.match(env.elements.get('toast').textContent, /gone-dir/);
  assert.equal(env.elements.get('toast').classList.contains('error'), true);

  // IME composition Enter/Escape on pathInput must not submit or exit edit mode.
  env.elements.get('btn-edit-path').click();
  const pathInput = env.elements.get('path-input');
  const breadcrumbs = env.elements.get('breadcrumbs');
  assert.equal(pathInput.style.display, 'block');
  pathInput.value = 'D:\\中文候选';
  const listCountBeforeIme = env.posted.filter((m) => m.params?.name === 'list_directory').length;
  pathInput.dispatch('keydown', { key: 'Enter', isComposing: true });
  pathInput.dispatch('keydown', { key: 'Enter', keyCode: 229 });
  assert.equal(pathInput.style.display, 'block');
  assert.equal(env.posted.filter((m) => m.params?.name === 'list_directory').length, listCountBeforeIme);

  // Manual path edit + invalid path Enter must immediately restore breadcrumbs instead of freezing pathInput.
  pathInput.value = 'Z:\\definitely-missing';
  pathInput.dispatch('keydown', { key: 'Enter' });
  assert.equal(pathInput.style.display, 'none');
  assert.equal(breadcrumbs.style.display, 'flex');

  const badPathReq = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  reply(env, badPathReq.id, { isError: true, content: [{ type: 'text', text: '路径不存在：Z:\\definitely-missing' }] });
  await flush();
  assert.equal(pathInput.style.display, 'none');
  assert.equal(breadcrumbs.style.display, 'flex');

  // Typing a search query then jumping to another root within 160ms must cancel the pending debounce timer.
  const searchInput = env.elements.get('search-input');
  searchInput.value = 'needle';
  searchInput.dispatch('input');
  const searchTimerEntry = timers.find((t) => t.ms === 160 && !t.cleared);
  assert.ok(searchTimerEntry, 'search input should schedule 160ms debounce timer');

  const rootBtn = env.elements.get('roots-bar').querySelector('.root-chip');
  rootBtn.click();
  assert.equal(searchTimerEntry.cleared, true, 'directory navigation must cancel pending search debounce timer');
  const listCalls = env.posted.filter((m) => m.params?.name === 'list_directory');
  assert.equal(listCalls.at(-1).params.arguments.path, 'C:\\');
  assert.equal(listCalls.at(-1).params.arguments.query, '');
});

test('browser shrinks inline height when moving to a short directory and preserves scrollTop on attach rerender', async () => {
  const env = createPageSandbox(getTarget('browser'));
  answerInitialize(env, { message: {}, updateModelContext: {} }, { theme: 'light', containerDimensions: { maxHeight: 800 } });
  await flush();

  // Simulate tall 800px iframe after visiting a large directory.
  env.sandbox.document.documentElement.scrollHeight = 800;
  env.elements.get('app').clientHeight = 800;
  env.elements.get('list-container').clientHeight = 630;
  env.elements.get('list-container').scrollHeight = 630;

  // Deliver a directory with 2 files and realistic Chromium offsetTop/offsetHeight smaller than 630px viewport.
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo\\small',
      parentPath: 'D:\\repo',
      breadcrumbs: [{ name: 'D:', path: 'D:\\' }],
      entries: [
        { name: 'a.txt', path: 'D:\\repo\\small\\a.txt', isDirectory: false, size: 10, mtimeMs: 1 },
        { name: 'b.txt', path: 'D:\\repo\\small\\b.txt', isDirectory: false, size: 20, mtimeMs: 2 },
      ],
      totalCount: 2,
      truncated: false,
    },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });

  const rows = env.elements.get('list-container').querySelectorAll('.file-row');
  rows[0].offsetTop = 4;
  rows[0].offsetHeight = 36;
  rows[1].offsetTop = 40;
  rows[1].offsetHeight = 36;

  // Trigger size re-report: chrome(170) + content(88) + 4 = 262 -> clamped to minHeight 460 (NOT stuck at 800!).
  emitHostContext(env, { containerDimensions: { maxHeight: 800 } });
  const lastSize = env.posted.filter((m) => m.method === 'ui/notifications/size-changed').at(-1);
  assert.equal(lastSize.params.height, 460);

  // Scroll down, attach a file via context menu -> sends path statelessly and preserves scrollTop.
  env.elements.get('list-container').scrollTop = 240;
  rows[0].dispatch('contextmenu', { clientX: 10, clientY: 10 });
  env.elements.get('ctx-menu').querySelectorAll('.ctx-item').find((b) => b.children[0].textContent === '引用到当前对话').click();
  const attachReq = env.posted.find((m) => m.method === 'ui/update-model-context');
  assert.ok(attachReq.params.content[0].text.includes('a.txt'));
  reply(env, attachReq.id, {});
  await flush();
  assert.equal(env.elements.get('list-container').querySelector('.attached-tag'), null);
  assert.equal(env.elements.get('list-container').scrollTop, 240);

  // Navigating to a different directory resets scrollTop to 0.
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo\\other',
      parentPath: 'D:\\repo',
      breadcrumbs: [],
      entries: [{ name: 'c.txt', path: 'D:\\repo\\other\\c.txt', isDirectory: false, size: 5, mtimeMs: 3 }],
      totalCount: 1,
      truncated: false,
    },
  });
  assert.equal(env.elements.get('list-container').scrollTop, 0);
});

test('browser does not deadlock directory tab when switching from artifacts to an offline/invalid root fails', async () => {
  const env = createPageSandbox(getTarget('browser'));
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    mode: 'artifacts',
    listing: null,
    artifacts: { items: [] },
    roots: [
      { label: 'Z:', path: 'Z:\\', category: 'drive-network', badge: '网络' },
      { label: 'C:', path: 'C:\\', category: 'drive', badge: '磁盘' },
    ],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });

  assert.equal(env.elements.get('tab-artifacts').classList.contains('active'), true);
  assert.equal(env.elements.get('tab-dir').classList.contains('active'), false);
  assert.equal(env.elements.get('path-row').style.display, 'none');

  // Click offline Z: chip -> list_directory fails -> must remain in artifacts mode without deadlocking tab-dir.
  const chips = env.elements.get('roots-bar').querySelectorAll('.root-chip');
  chips[0].click();
  const zReq = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  assert.equal(zReq.params.arguments.path, 'Z:\\');
  reply(env, zReq.id, { isError: true, content: [{ type: 'text', text: '路径不存在：Z:\\' }] });
  await flush();

  assert.equal(env.elements.get('tab-artifacts').classList.contains('active'), true);
  assert.equal(env.elements.get('tab-dir').classList.contains('active'), false);
  assert.equal(env.elements.get('path-row').style.display, 'none');
  assert.equal(env.elements.get('toast').classList.contains('error'), true);

  // Clicking "目录浏览" tab must still trigger list_directory (not deadlocked) and transition only on success.
  const countBeforeTabDir = env.posted.filter((m) => m.params?.name === 'list_directory').length;
  env.elements.get('tab-dir').click();
  const dirCalls = env.posted.filter((m) => m.params?.name === 'list_directory');
  assert.equal(dirCalls.length, countBeforeTabDir + 1);
  reply(env, dirCalls.at(-1).id, {
    structuredContent: {
      listing: {
        currentPath: 'C:\\Users',
        parentPath: 'C:\\',
        breadcrumbs: [{ name: 'C:', path: 'C:\\' }, { name: 'Users', path: 'C:\\Users' }],
        entries: [],
        totalCount: 0,
        truncated: false,
      },
      roots: [
        { label: 'Z:', path: 'Z:\\', category: 'drive-network', badge: '网络' },
        { label: 'C:', path: 'C:\\', category: 'drive', badge: '磁盘' },
      ],
    },
  });
  await flush();

  assert.equal(env.elements.get('tab-dir').classList.contains('active'), true);
  assert.equal(env.elements.get('tab-artifacts').classList.contains('active'), false);
  assert.equal(env.elements.get('path-row').style.display, 'flex');
});

test('browser commits artifacts tab only on success and ignores row dblclick originating from action buttons', async () => {
  const env = createPageSandbox(getTarget('browser'));
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries: [{ name: 'notes.md', path: 'D:\\repo\\notes.md', isDirectory: false, size: 42, mtimeMs: 10, fileUri: 'file:///D:/repo/notes.md' }],
      totalCount: 1,
      truncated: false,
    },
    roots: [{ label: 'Z:', path: 'Z:\\', category: 'drive-network', badge: '网络' }],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });

  // Button dblclick must not bubble to row reveal, whereas direct row dblclick still reveals.
  const row = env.elements.get('list-container').querySelector('.file-row');
  const rowBtn = row.querySelector('.mini-btn.preview');
  const revealCountBefore = env.posted.filter((m) => m.params?.name === 'reveal_in_explorer').length;
  row.dispatch('dblclick', { target: rowBtn });
  assert.equal(env.posted.filter((m) => m.params?.name === 'reveal_in_explorer').length, revealCountBefore);
  row.dispatch('dblclick');
  assert.equal(env.posted.filter((m) => m.params?.name === 'reveal_in_explorer').length, revealCountBefore + 1);

  // Typing a directory query then clicking "最近产出" must keep directory view & query intact until RPC succeeds.
  const searchInput = env.elements.get('search-input');
  searchInput.value = 'notes';
  searchInput.dispatch('input');
  env.elements.get('tab-artifacts').click();
  const artCalls = () => env.posted.filter((m) => m.params?.name === 'get_recent_artifacts');
  assert.equal(artCalls().length, 1);
  assert.equal(artCalls()[0].params.arguments.query, '');
  assert.equal(env.elements.get('tab-dir').classList.contains('active'), true);
  assert.equal(env.elements.get('tab-artifacts').classList.contains('active'), false);
  assert.equal(searchInput.value, 'notes');
  assert.equal(env.elements.get('list-container').querySelector('.empty-state'), null);

  // If get_recent_artifacts fails, stay in directory mode without deadlocking tab-artifacts.
  reply(env, artCalls()[0].id, { isError: true, content: [{ type: 'text', text: '扫描超时' }] });
  await flush();
  assert.equal(env.elements.get('tab-dir').classList.contains('active'), true);
  assert.equal(env.elements.get('tab-artifacts').classList.contains('active'), false);
  assert.equal(searchInput.value, 'notes');

  // Retrying tab-artifacts while concurrently clicking an offline drive chip that supersedes & fails also avoids deadlock.
  env.elements.get('tab-artifacts').click();
  assert.equal(artCalls().length, 2);
  env.elements.get('roots-bar').querySelector('.root-chip').click();
  const zReq = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  reply(env, zReq.id, { isError: true, content: [{ type: 'text', text: '路径不存在：Z:\\' }] });
  await flush();
  assert.equal(env.elements.get('tab-dir').classList.contains('active'), true);
  assert.equal(env.elements.get('tab-artifacts').classList.contains('active'), false);

  // Successful tab-artifacts switches mode, clears directory search query, and renders artifacts.
  env.elements.get('tab-artifacts').click();
  assert.equal(artCalls().length, 3);
  reply(env, artCalls()[2].id, {
    structuredContent: {
      mode: 'artifacts',
      artifacts: {
        items: [{ name: 'plan.md', path: 'C:\\brain\\12345678\\plan.md', conversationId: '12345678-abcd', relativePath: 'plan.md', isDirectory: false, size: 88, mtimeMs: 20 }],
      },
      roots: [],
    },
  });
  await flush();
  assert.equal(env.elements.get('tab-artifacts').classList.contains('active'), true);
  assert.equal(env.elements.get('tab-dir').classList.contains('active'), false);
  assert.equal(searchInput.value, '');
  assert.equal(env.elements.get('list-container').querySelectorAll('.file-row').length, 1);
});

test('browser renders tool-result isError and lets Enter activate focused buttons instead of hijacking reveal', async () => {
  const errEnv = createPageSandbox(getTarget('browser'));
  answerInitialize(errEnv, { message: {} }, { theme: 'dark' });
  await flush();

  const sizeBefore = errEnv.posted.filter((m) => m.method === 'ui/notifications/size-changed').length;
  errEnv.elements.get('app').clientHeight = 520;
  errEnv.elements.get('list-container').clientHeight = 320;
  errEnv.elements.get('list-container').scrollHeight = 360;
  emitToolResultParams(errEnv, {
    isError: true,
    content: [{ type: 'text', text: '读取目录失败：EACCES' }],
  });
  const emptyState = errEnv.elements.get('list-container').querySelector('.empty-state');
  assert.ok(emptyState);
  assert.equal(emptyState.querySelector('.empty-msg')?.textContent, '加载失败：读取目录失败：EACCES');
  assert.equal(emptyState.querySelector('.empty-actions button')?.textContent, '重试');
  assert.ok(errEnv.posted.filter((m) => m.method === 'ui/notifications/size-changed').length > sizeBefore);

  // Focused <button> or child inside <button> must not be intercepted by global Enter shortcut.
  const env = createPageSandbox(getTarget('browser'));
  answerInitialize(env, { message: {} });
  await flush();

  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries: [{ name: 'notes.md', path: 'D:\\repo\\notes.md', isDirectory: false, size: 42, mtimeMs: 10 }],
      totalCount: 1,
      truncated: false,
    },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });

  // Select the row via ArrowDown first.
  env.emitWindowEvent('keydown', { key: 'ArrowDown' });
  const reveals = () => env.posted.filter((m) => m.params?.name === 'reveal_in_explorer').length;
  assert.equal(reveals(), 0);

  // Press Enter on a <button> target (and on a child <span> inside <button>): neither prevents default nor triggers reveal.
  let prevented = false;
  env.emitWindowEvent('keydown', {
    key: 'Enter',
    target: { tagName: 'BUTTON' },
    preventDefault() { prevented = true; },
  });
  assert.equal(prevented, false);
  assert.equal(reveals(), 0);

  const crumbBtn = env.elements.get('breadcrumbs').querySelector('.crumb-btn');
  const innerSpan = env.sandbox.document.createElement('span');
  crumbBtn.appendChild(innerSpan);
  env.emitWindowEvent('keydown', {
    key: 'Enter',
    target: innerSpan,
    preventDefault() { prevented = true; },
  });
  assert.equal(prevented, false);
  assert.equal(reveals(), 0);

  // Press Enter on list container still triggers reveal for selected file.
  let listPrevented = false;
  env.emitWindowEvent('keydown', {
    key: 'Enter',
    target: env.elements.get('list-container'),
    preventDefault() { listPrevented = true; },
  });
  assert.equal(listPrevented, true);
  assert.equal(reveals(), 1);

  // ARIA state synchronization: tab aria-selected + arrow key navigation, prefs aria-expanded, pin aria-pressed.
  const tabDir = env.elements.get('tab-dir');
  const tabArtifacts = env.elements.get('tab-artifacts');
  const btnPrefs = env.elements.get('btn-prefs');
  const btnPin = env.elements.get('btn-pin');
  assert.equal(tabDir.getAttribute('aria-selected'), 'true');
  assert.equal(tabArtifacts.getAttribute('aria-selected'), 'false');
  assert.equal(btnPin.getAttribute('aria-pressed'), 'false');

  btnPrefs.click();
  assert.equal(btnPrefs.getAttribute('aria-expanded'), 'true');
  const cacheStatsReq = env.posted.find((m) => m.params?.name === 'manage_pasted_cache');
  assert.ok(cacheStatsReq);
  reply(env, cacheStatsReq.id, { structuredContent: { ok: true, totalCount: 1, unreferencedCount: 1, unreferencedBytes: 128 } });
  await flush();
  assert.equal(env.elements.get('btn-clean-cache').textContent, '清理截图缓存 (1)');
  btnPrefs.click();
  assert.equal(btnPrefs.getAttribute('aria-expanded'), 'false');

  // Alt+ArrowLeft / Alt+ArrowRight on focused tab must NOT switch tabs or block history navigation.
  tabDir.focus();
  let altPrevented = false;
  let altStopped = false;
  tabDir.dispatch('keydown', {
    key: 'ArrowLeft',
    altKey: true,
    preventDefault() { altPrevented = true; },
    stopPropagation() { altStopped = true; },
  });
  assert.equal(altPrevented, false);
  assert.equal(altStopped, false);
  assert.strictEqual(env.sandbox.document.activeElement, tabDir);
  assert.equal(env.posted.filter((m) => m.params?.name === 'get_recent_artifacts').length, 0);

  // Navigate to a second directory so history back works via Alt+ArrowLeft while focused on tab-dir.
  env.elements.get('btn-up').click();
  const upReq = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  assert.ok(upReq);
  reply(env, upReq.id, {
    structuredContent: {
      mode: 'directory',
      listing: {
        currentPath: 'D:\\',
        parentPath: null,
        breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }],
        entries: [],
        totalCount: 0,
        truncated: false,
      },
      roots: [],
    },
  });
  await flush();

  tabDir.focus();
  const listCallsBeforeAlt = env.posted.filter((m) => m.params?.name === 'list_directory').length;
  tabDir.dispatch('keydown', { key: 'ArrowLeft', altKey: true });
  env.emitWindowEvent('keydown', { key: 'ArrowLeft', altKey: true, target: tabDir });
  assert.equal(env.posted.filter((m) => m.params?.name === 'get_recent_artifacts').length, 0);
  const backReq = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  assert.equal(env.posted.filter((m) => m.params?.name === 'list_directory').length, listCallsBeforeAlt + 1);
  assert.equal(backReq.params.arguments.path, 'D:\\repo');

  // Clicking search clear button clears query and returns focus to search-input.
  const searchInput = env.elements.get('search-input');
  const btnClearSearch = env.elements.get('btn-clear-search');
  searchInput.value = 'notes';
  searchInput.dispatch('input');
  btnClearSearch.focus();
  btnClearSearch.click();
  assert.equal(searchInput.value, '');
  assert.equal(btnClearSearch.style.display, 'none');
  assert.strictEqual(env.sandbox.document.activeElement, searchInput);

  // Plain ArrowRight on tab-dir switches focus & active tab and stops propagation.
  let tabArrowStopped = false;
  tabDir.dispatch('keydown', {
    key: 'ArrowRight',
    stopPropagation() { tabArrowStopped = true; },
  });
  assert.equal(tabArrowStopped, true);
  assert.strictEqual(env.sandbox.document.activeElement, tabArtifacts);
  const artReq = env.posted.find((m) => m.params?.name === 'get_recent_artifacts');
  assert.ok(artReq);
  reply(env, artReq.id, {
    structuredContent: {
      mode: 'artifacts',
      artifacts: {
        items: [
          { name: 'a.md', path: 'C:\\brain\\conv1\\a.md', conversationId: 'conv1', relativePath: 'a.md', isDirectory: false, size: 10, mtimeMs: 20 },
          { name: 'b.md', path: 'C:\\brain\\conv1\\b.md', conversationId: 'conv1', relativePath: 'b.md', isDirectory: false, size: 10, mtimeMs: 10 },
        ],
      },
      roots: [],
    },
  });
  await flush();
  assert.equal(tabDir.getAttribute('aria-selected'), 'false');
  assert.equal(tabArtifacts.getAttribute('aria-selected'), 'true');

  // Decorative icons in browser list are aria-hidden; Alt/Ctrl/Meta+Arrow keys must NOT move selection in artifacts tab.
  const artIcons = env.elements.get('list-container').querySelectorAll('.file-icon');
  assert.equal(artIcons.length, 2);
  assert.equal(artIcons.every((icon) => icon.getAttribute('aria-hidden') === 'true'), true);

  env.emitWindowEvent('keydown', { key: 'ArrowDown' });
  env.emitWindowEvent('keydown', { key: 'ArrowDown' });
  assert.equal(env.elements.get('list-container').querySelector('.file-row.selected')?.dataset.path, 'C:\\brain\\conv1\\b.md');

  for (const mod of [{ altKey: true }, { ctrlKey: true }, { metaKey: true }]) {
    let modPrevented = false;
    env.emitWindowEvent('keydown', { key: 'ArrowUp', ...mod, preventDefault() { modPrevented = true; } });
    assert.equal(modPrevented, false);
    assert.equal(env.elements.get('list-container').querySelector('.file-row.selected')?.dataset.path, 'C:\\brain\\conv1\\b.md');
  }

  // Keyboard context menu (Shift+F10) opens with first menuitem active and all menuitems tabindex="-1".
  env.emitWindowEvent('keydown', { key: 'F10', shiftKey: true, preventDefault() {} });
  const ctxMenuEl = env.elements.get('ctx-menu');
  const menuItems = ctxMenuEl.querySelectorAll('.ctx-menuitem');
  assert.ok(menuItems.length > 0);
  assert.equal(menuItems.every((btn) => btn.getAttribute('tabindex') === '-1'), true);
  assert.equal(menuItems[0].classList.contains('active'), true);
  assert.equal(ctxMenuEl.getAttribute('aria-activedescendant'), menuItems[0].id);
  env.emitWindowEvent('keydown', { key: 'Escape', preventDefault() {} });

  // At drive root (parentPath: null), Alt+ArrowUp must NOT fall through to list ArrowUp selection change.
  tabDir.click();
  const rootDirReq = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  reply(env, rootDirReq.id, {
    structuredContent: {
      mode: 'directory',
      listing: {
        currentPath: 'C:\\',
        parentPath: null,
        breadcrumbs: [{ name: 'C:\\', path: 'C:\\' }, { name: 'sub', path: 'C:\\sub' }],
        entries: [
          { name: 'first.txt', path: 'C:\\first.txt', isDirectory: false, size: 1, mtimeMs: 1 },
          { name: 'second.txt', path: 'C:\\second.txt', isDirectory: false, size: 1, mtimeMs: 1 },
        ],
        totalCount: 2,
        truncated: false,
      },
      roots: [],
    },
  });
  await flush();
  assert.equal(env.elements.get('breadcrumbs').querySelector('.crumb-sep')?.getAttribute('aria-hidden'), 'true');
  env.emitWindowEvent('keydown', { key: 'ArrowDown' });
  env.emitWindowEvent('keydown', { key: 'ArrowDown' });
  assert.equal(env.elements.get('list-container').querySelector('.file-row.selected')?.dataset.path, 'C:\\second.txt');
  let rootAltUpPrevented = false;
  env.emitWindowEvent('keydown', { key: 'ArrowUp', altKey: true, preventDefault() { rootAltUpPrevented = true; } });
  assert.equal(rootAltUpPrevented, false);
  assert.equal(env.elements.get('list-container').querySelector('.file-row.selected')?.dataset.path, 'C:\\second.txt');
});

test('browser preserves early tool-result isError across rpc.connect without overwriting or scheduling recovery', async () => {
  const { env, timers: scheduled } = createTimedPageSandbox('browser');

  const initMsg = env.posted.find((m) => m.method === 'ui/initialize');
  assert.ok(initMsg);
  emitToolResultParams(env, {
    isError: true,
    content: [{ type: 'text', text: '读取目录失败：EACCES' }],
  });
  assert.equal(env.elements.get('list-container').querySelector('.empty-state .empty-msg')?.textContent, '加载失败：读取目录失败：EACCES');

  env.elements.get('app').clientHeight = 460;
  env.elements.get('list-container').clientHeight = 320;
  env.elements.get('list-container').scrollHeight = 340;
  reply(env, initMsg.id, { hostCapabilities: { updateModelContext: {} }, hostContext: { theme: 'light' } });
  await flush();

  assert.equal(
    env.elements.get('list-container').querySelector('.empty-state .empty-msg')?.textContent,
    '加载失败：读取目录失败：EACCES',
    'rpc.connect completion must not overwrite an early error state with empty-directory text'
  );
  assert.equal(
    scheduled.some((item) => !item.cleared && item.ms === 1200),
    false,
    'early isError tool-result must not schedule bootstrap recovery'
  );
  assert.ok(env.posted.some((m) => m.method === 'ui/notifications/size-changed'));
});

test('browser supports horizontal wheel scroll on roots/breadcrumbs, syncs tabpanel aria-labelledby, and surfaces pin failure', async () => {
  const env = createPageSandbox(getTarget('browser'));
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [
        { name: 'D:\\', path: 'D:\\' },
        { name: 'repo', path: 'D:\\repo' },
      ],
      entries: [],
      totalCount: 0,
      truncated: false,
    },
    roots: [
      { label: 'repo', path: 'D:\\repo', category: 'workspace', badge: '工作区' },
      { label: 'C:', path: 'C:\\', category: 'drive', badge: '磁盘' },
    ],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });

  const listEl = env.elements.get('list-container');
  assert.equal(listEl.getAttribute('aria-labelledby'), 'tab-dir');

  // Horizontal wheel scrolling on overflowing roots-bar
  const rootsBar = env.elements.get('roots-bar');
  rootsBar.clientWidth = 360;
  rootsBar.scrollWidth = 900;
  rootsBar.scrollLeft = 0;

  let prevented = false;
  rootsBar.dispatch('wheel', { deltaY: 120, deltaX: 0, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(rootsBar.scrollLeft, 120);

  // Line-mode wheel delta (deltaMode === 1) scales by 16px
  prevented = false;
  rootsBar.dispatch('wheel', { deltaY: 10, deltaX: 0, deltaMode: 1, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(rootsBar.scrollLeft, 280);

  // Clamps to maxScroll and stops preventing default once already at edge
  prevented = false;
  rootsBar.dispatch('wheel', { deltaY: 1000, deltaX: 0, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(rootsBar.scrollLeft, 540);

  prevented = false;
  rootsBar.dispatch('wheel', { deltaY: 120, deltaX: 0, preventDefault() { prevented = true; } });
  assert.equal(prevented, false);
  assert.equal(rootsBar.scrollLeft, 540);

  // Ctrl+wheel zoom and native horizontal trackpad gestures are untouched
  prevented = false;
  rootsBar.dispatch('wheel', { deltaY: -120, deltaX: 0, ctrlKey: true, preventDefault() { prevented = true; } });
  assert.equal(prevented, false);
  assert.equal(rootsBar.scrollLeft, 540);

  prevented = false;
  rootsBar.dispatch('wheel', { deltaY: -10, deltaX: -80, preventDefault() { prevented = true; } });
  assert.equal(prevented, false);
  assert.equal(rootsBar.scrollLeft, 540);

  // Breadcrumbs: no-op when not overflowing, scrolls horizontally when overflowing
  const breadcrumbs = env.elements.get('breadcrumbs');
  breadcrumbs.clientWidth = 400;
  breadcrumbs.scrollWidth = 300;
  breadcrumbs.scrollLeft = 0;
  prevented = false;
  breadcrumbs.dispatch('wheel', { deltaY: 120, deltaX: 0, preventDefault() { prevented = true; } });
  assert.equal(prevented, false);
  assert.equal(breadcrumbs.scrollLeft, 0);

  breadcrumbs.clientWidth = 200;
  breadcrumbs.scrollWidth = 520;
  breadcrumbs.scrollLeft = 320;
  prevented = false;
  breadcrumbs.dispatch('wheel', { deltaY: -100, deltaX: 0, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(breadcrumbs.scrollLeft, 220);

  // Failed pin request shows error toast and keeps star unpinned
  env.elements.get('btn-pin').click();
  const pinReq = env.posted.find((m) => m.params?.name === 'update_browser_prefs');
  assert.ok(pinReq);
  reply(env, pinReq.id, { isError: true, content: [{ type: 'text', text: '目录不存在或暂不可访问，无法收藏' }] });
  await flush();
  assert.equal(env.elements.get('toast').textContent, '目录不存在或暂不可访问，无法收藏');
  assert.equal(env.elements.get('toast').classList.contains('error'), true);
  assert.equal(env.elements.get('btn-pin').dataset.icon, 'star-outline');
  assert.equal(env.elements.get('btn-pin').getAttribute('aria-pressed'), 'false');

  // Switching to artifacts updates list-container aria-labelledby
  env.elements.get('tab-artifacts').click();
  const artReq = env.posted.find((m) => m.params?.name === 'get_recent_artifacts');
  assert.ok(artReq);
  reply(env, artReq.id, { structuredContent: { mode: 'artifacts', artifacts: { items: [] }, roots: [] } });
  await flush();
  assert.equal(listEl.getAttribute('aria-labelledby'), 'tab-artifacts');
});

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
  rows[1].dispatch('click', { ctrlKey: true });
  assert.equal(env.elements.get('batch-bar').style.display, 'flex');

  env.elements.get('btn-refresh').click();
  const refreshReq = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  reply(env, refreshReq.id, { structuredContent: makeListing([a, c]) });
  await flush();

  // Surviving selected item a.txt must become selectedPath so Ctrl+C and Delete stay responsive.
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

test('browser pin mutations merge partial state without clobbering prefs or inline rename and recover focus', async () => {
  const env = createPageSandbox(getTarget('browser'));
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const listEl = env.elements.get('list-container');
  const chkHidden = env.elements.get('chk-hidden');
  const btnPin = env.elements.get('btn-pin');
  const btnPrefs = env.elements.get('btn-prefs');
  const btnClearInvalid = env.elements.get('btn-clear-invalid-pins');
  const btnCleanCache = env.elements.get('btn-clean-cache');
  const rootsBar = env.elements.get('roots-bar');

  const baseRoot = { label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘' };
  const goneRoot = { label: 'gone', path: 'D:\\gone', category: 'pinned-invalid', badge: '已失效' };
  const repoRoot = { label: 'repo', path: 'D:\\repo', category: 'pinned', badge: '收藏' };

  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries: [
        { name: 'a.txt', path: 'D:\\repo\\a.txt', isDirectory: false, size: 10, mtimeMs: 100, ext: '.txt' },
        { name: 'b.txt', path: 'D:\\repo\\b.txt', isDirectory: false, size: 20, mtimeMs: 200, ext: '.txt' },
      ],
      totalCount: 2,
      truncated: false,
    },
    roots: [baseRoot, goneRoot],
    prefs: {
      showHidden: false,
      folderDoubleClick: 'enter',
      terminalApp: 'auto',
      wtMode: 'new_tab',
      pinnedPaths: ['D:\\gone'],
    },
  });

  // Start inline rename on a.txt and verify pin mutation does not kill it or rebuild list rows.
  listEl.querySelectorAll('.file-row')[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: 'F2', target: listEl, preventDefault() {} });
  const renameInput = listEl.querySelector('.inline-rename-input');
  assert.ok(renameInput, 'inline rename input should be active');

  // Toggle chkHidden and btnPin concurrently.
  chkHidden.checked = true;
  chkHidden.dispatch('change');
  btnPin.click();

  const prefReqs = env.posted.filter((m) => m.params?.name === 'update_browser_prefs');
  assert.equal(prefReqs.length, 2);
  const reqHidden = prefReqs[0];
  const reqPin = prefReqs[1];
  assert.equal(reqPin.params.arguments.pinPath, 'D:\\repo');

  // Pin response returns first with stale showHidden: false -> must NOT clobber chkHidden or kill inline rename.
  reply(env, reqPin.id, {
    structuredContent: {
      removedPins: 0,
      roots: [baseRoot, goneRoot, repoRoot],
      prefs: { showHidden: false, pinnedPaths: ['D:\\gone', 'D:\\repo'] },
    },
  });
  await flush();
  assert.equal(chkHidden.checked, true, 'pin mutation must not clobber in-flight showHidden pref');
  assert.equal(btnPin.dataset.icon, 'star');
  assert.equal(btnPin.getAttribute('aria-pressed'), 'true');
  assert.strictEqual(
    listEl.querySelector('.inline-rename-input'),
    renameInput,
    'pin mutation must not reset active inline rename or re-render list rows'
  );

  // Stale showHidden pref response arrives later with old pinnedPaths -> must NOT clobber pinnedPaths.
  reply(env, reqHidden.id, {
    structuredContent: {
      removedPins: 0,
      roots: [baseRoot, goneRoot],
      prefs: { showHidden: true, pinnedPaths: ['D:\\gone'] },
    },
  });
  await flush();
  assert.equal(chkHidden.checked, true);

  // Clicking btnPin again must recognize D:\repo is still pinned and send unpinPath.
  btnPin.click();
  const reqUnpin = env.posted.filter((m) => m.params?.name === 'update_browser_prefs').at(-1);
  assert.equal(reqUnpin.params.arguments.unpinPath, 'D:\\repo');
  reply(env, reqUnpin.id, {
    structuredContent: {
      removedPins: 0,
      roots: [baseRoot, goneRoot],
      prefs: { showHidden: true, pinnedPaths: ['D:\\gone'] },
    },
  });
  await flush();
  assert.equal(btnPin.dataset.icon, 'star-outline');
  assert.equal(btnPin.getAttribute('aria-pressed'), 'false');

  // Clear invalid pins while focused inside open prefs drawer -> focus moves to btn-clean-cache.
  btnPrefs.click();
  btnClearInvalid.focus();
  assert.strictEqual(env.sandbox.document.activeElement, btnClearInvalid);
  btnClearInvalid.click();
  const reqClear1 = env.posted.filter((m) => m.params?.name === 'update_browser_prefs').at(-1);
  assert.equal(reqClear1.params.arguments.clearInvalidPins, true);
  reply(env, reqClear1.id, { structuredContent: { removedPins: 1, roots: [baseRoot], prefs: { pinnedPaths: [] } } });
  await flush();
  assert.equal(btnClearInvalid.style.display, 'none');
  assert.strictEqual(
    env.sandbox.document.activeElement,
    btnCleanCache,
    'clearing invalid pins must move focus to btn-clean-cache instead of dropping to body'
  );

  // If prefs drawer is closed while clearInvalidPins is in flight, focus falls back to btn-prefs.
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries: [],
      totalCount: 0,
      truncated: false,
    },
    roots: [baseRoot, goneRoot],
    prefs: { showHidden: true, pinnedPaths: ['D:\\gone'] },
  });
  btnClearInvalid.focus();
  btnClearInvalid.click();
  btnPrefs.click(); // closes prefs-bar while request is in flight (moves focus to btnPrefs or body)
  env.sandbox.document.body.focus?.();
  const reqClear2 = env.posted.filter((m) => m.params?.name === 'update_browser_prefs').at(-1);
  reply(env, reqClear2.id, { structuredContent: { removedPins: 1, roots: [baseRoot], prefs: { pinnedPaths: [] } } });
  await flush();
  assert.strictEqual(env.sandbox.document.activeElement, btnPrefs);

  // Removing an invalid root chip via context menu recovers focus to remaining root chip instead of body.
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries: [],
      totalCount: 0,
      truncated: false,
    },
    roots: [baseRoot, goneRoot],
    prefs: { showHidden: true, pinnedPaths: ['D:\\gone'] },
  });
  const invalidChip = rootsBar.querySelectorAll('.root-chip')[1];
  invalidChip.focus();
  invalidChip.dispatch('contextmenu', { clientX: 10, clientY: 10 });
  const removeItem = env.elements
    .get('ctx-menu')
    .querySelectorAll('.ctx-item')
    .find((b) => b.children[0].textContent === '移除此失效收藏');
  assert.ok(removeItem);
  removeItem.click();
  const reqRemoveChip = env.posted.filter((m) => m.params?.name === 'update_browser_prefs').at(-1);
  reply(env, reqRemoveChip.id, { structuredContent: { removedPins: 0, roots: [baseRoot], prefs: { pinnedPaths: [] } } });
  await flush();
  assert.strictEqual(
    env.sandbox.document.activeElement,
    rootsBar.querySelectorAll('.root-chip')[0],
    'removing a focused root chip must move focus to remaining chip'
  );
});

test('browser hands focus to list-container after keyboard navigation via roots, breadcrumbs, and disabled Up', async () => {
  const env = createPageSandbox(getTarget('browser'));
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const listEl = env.elements.get('list-container');
  const rootsBar = env.elements.get('roots-bar');
  const breadcrumbs = env.elements.get('breadcrumbs');
  const searchInput = env.elements.get('search-input');
  const btnUp = env.elements.get('btn-up');

  const roots = [
    { label: 'C:', path: 'C:\\', category: 'drive', badge: '磁盘' },
    { label: 'repo', path: 'D:\\repo', category: 'pinned', badge: '收藏' },
  ];
  const makeDirPayload = (currentPath, parentPath, crumbs) => ({
    mode: 'directory',
    listing: {
      currentPath,
      parentPath,
      breadcrumbs: crumbs,
      entries: [
        { name: 'doc.md', path: `${currentPath.replace(/\\$/, '')}\\doc.md`, isDirectory: false, size: 12, mtimeMs: 100, ext: '.md' },
      ],
      totalCount: 1,
      truncated: false,
    },
    roots,
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: ['D:\\repo'] },
  });

  emitToolResult(env, makeDirPayload('D:\\repo\\sub', 'D:\\repo', [
    { name: 'D:\\', path: 'D:\\' },
    { name: 'repo', path: 'D:\\repo' },
    { name: 'sub', path: 'D:\\repo\\sub' },
  ]));

  // 1) Activating a focused root chip hands focus cleanly to list-container after load.
  const repoChip = rootsBar.querySelectorAll('.root-chip')[1];
  repoChip.focus();
  assert.strictEqual(env.sandbox.document.activeElement, repoChip);
  repoChip.click();
  const req1 = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  reply(env, req1.id, {
    structuredContent: makeDirPayload('D:\\repo', 'D:\\', [
      { name: 'D:\\', path: 'D:\\' },
      { name: 'repo', path: 'D:\\repo' },
    ]),
  });
  await flush();
  assert.strictEqual(
    env.sandbox.document.activeElement,
    listEl,
    'navigating from a focused root-chip must hand focus to list-container'
  );

  // 2) Activating a focused breadcrumb button hands focus cleanly to list-container after load.
  const driveCrumb = breadcrumbs.querySelectorAll('.crumb-btn')[0];
  driveCrumb.focus();
  assert.strictEqual(env.sandbox.document.activeElement, driveCrumb);
  driveCrumb.click();
  const req2 = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  reply(env, req2.id, {
    structuredContent: makeDirPayload('D:\\', null, [{ name: 'D:\\', path: 'D:\\' }]),
  });
  await flush();
  assert.strictEqual(
    env.sandbox.document.activeElement,
    listEl,
    'navigating from a focused crumb-btn must hand focus to list-container'
  );

  // 3) If user moves focus elsewhere while directory load is in flight, focus must NOT be stolen.
  const cChip = rootsBar.querySelectorAll('.root-chip')[0];
  cChip.focus();
  cChip.click();
  searchInput.focus();
  const req3 = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  reply(env, req3.id, {
    structuredContent: makeDirPayload('D:\\repo', 'D:\\', [
      { name: 'D:\\', path: 'D:\\' },
      { name: 'repo', path: 'D:\\repo' },
    ]),
  });
  await flush();
  assert.strictEqual(
    env.sandbox.document.activeElement,
    searchInput,
    'focus explicitly moved to search-input during load must not be stolen'
  );

  // 4) Clicking Up button when destination disables btn-up recovers focus to list-container.
  btnUp.focus();
  assert.strictEqual(env.sandbox.document.activeElement, btnUp);
  btnUp.click();
  const req4 = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  reply(env, req4.id, {
    structuredContent: makeDirPayload('D:\\', null, [{ name: 'D:\\', path: 'D:\\' }]),
  });
  await flush();
  assert.equal(btnUp.disabled, true);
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

test('browser reports iframe size changes when batch-bar or wrap-wt-mode visibility toggles', async () => {
  const env = createPageSandbox(getTarget('browser'));
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const appEl = env.elements.get('app');
  const listEl = env.elements.get('list-container');
  const batchBar = env.elements.get('batch-bar');
  const prefsBar = env.elements.get('prefs-bar');
  const wrapWtMode = env.elements.get('wrap-wt-mode');

  Object.defineProperty(appEl, 'clientHeight', { get: () => 520, configurable: true });
  Object.defineProperty(listEl, 'scrollHeight', { get: () => 200, configurable: true });
  Object.defineProperty(listEl, 'clientHeight', {
    get: () => {
      let h = 200;
      if (batchBar.style.display === 'flex') h -= 58;
      if (prefsBar.classList.contains('open')) {
        h -= wrapWtMode.style.display === 'none' ? 52 : 80;
      }
      return h;
    },
    configurable: true,
  });

  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries: [
        { name: 'a.md', path: 'D:\\repo\\a.md', isDirectory: false, size: 10, mtimeMs: 1000, ext: '.md' },
        { name: 'b.md', path: 'D:\\repo\\b.md', isDirectory: false, size: 20, mtimeMs: 1000, ext: '.md' },
      ],
      totalCount: 2,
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

  const sizeEvents = () => env.posted.filter((m) => m.method === 'ui/notifications/size-changed');
  const baseHeight = sizeEvents().at(-1).params.height;
  assert.equal(baseHeight, 524);

  // Multi-select 2nd row shows batch-bar and grows reported height by 58px.
  const rows = listEl.querySelectorAll('.file-row');
  rows[0].dispatch('click');
  rows[1].dispatch('click', { ctrlKey: true });
  assert.equal(batchBar.style.display, 'flex');
  assert.equal(batchBar.classList.contains('is-open'), true);
  assert.equal(sizeEvents().at(-1).params.height, 582);

  // Clearing selection hides batch-bar and restores height.
  env.elements.get('btn-batch-clear').click();
  assert.equal(batchBar.style.display, 'none');
  assert.equal(batchBar.classList.contains('is-open'), false);
  assert.equal(sizeEvents().at(-1).params.height, 524);

  // Opening prefs and switching terminalApp to pwsh hides wrap-wt-mode and reports updated height.
  env.elements.get('btn-prefs').click();
  assert.equal(sizeEvents().at(-1).params.height, 604);
  const selTerm = env.elements.get('sel-terminal-app');
  selTerm.value = 'pwsh';
  selTerm.dispatch('change');
  assert.equal(wrapWtMode.style.display, 'none');
  assert.equal(sizeEvents().at(-1).params.height, 576);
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

test('browser auto-resize converges without 5px oscillation, clamps off-viewport ctx-menu with pointer/kb focus sync, and guards stale directory reloads', async () => {
  const env = createPageSandbox(getTarget('browser'));
  answerInitialize(env, { message: {}, updateModelContext: {} }, { theme: 'light', containerDimensions: { maxHeight: 800 } });
  await flush();

  const appEl = env.elements.get('app');
  const listEl = env.elements.get('list-container');
  const chromeH = 180;
  const contentSpan = 480; // 10 rows spanning 480px; real padding 6+14=20, last row marginBottom=1 -> scrollHeight=501.
  let iframeH = 460;

  env.sandbox.window.getComputedStyle = (node) => {
    if (node === listEl) return { paddingTop: '6px', paddingBottom: '14px' };
    return { marginBottom: '1px' };
  };
  Object.defineProperty(appEl, 'clientHeight', { get: () => iframeH, configurable: true });
  Object.defineProperty(listEl, 'clientHeight', { get: () => iframeH - chromeH, configurable: true });
  Object.defineProperty(listEl, 'scrollHeight', {
    get: () => Math.max(iframeH - chromeH, contentSpan + 21),
    configurable: true,
  });

  const entries = Array.from({ length: 10 }, (_, i) => ({
    name: `f${i}.txt`,
    path: `D:\\repo\\f${i}.txt`,
    isDirectory: false,
    size: 10,
    mtimeMs: 1000,
    ext: '.txt',
  }));
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries,
      totalCount: 10,
      truncated: false,
    },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  await flush();

  const rows = listEl.querySelectorAll('.file-row');
  rows[0].offsetTop = 6;
  rows[0].offsetHeight = 47;
  rows[9].offsetTop = 6 + contentSpan - 47;
  rows[9].offsetHeight = 47;

  // Simulate auto-resizing iframe host feeding reported height back:
  // initial tool-result overflows (iframeH=460) and reports chromeH + contentSpan + 21 + 4 = 685.
  // Once host resizes iframe to 685 (non-overflowing), subsequent ResizeObserver/host-context ticks must emit ZERO oscillation!
  const sizeEvents = () => env.posted.filter((m) => m.method === 'ui/notifications/size-changed');
  const expectedH = chromeH + contentSpan + 21 + 4;
  assert.equal(sizeEvents().at(-1).params.height, expectedH);
  const settledCount = sizeEvents().length;
  for (let i = 0; i < 6; i += 1) {
    iframeH = sizeEvents().at(-1).params.height;
    emitHostContext(env, { containerDimensions: { maxHeight: 800 } });
  }
  const extraEmitted = sizeEvents().slice(settledCount);
  assert.equal(
    extraEmitted.length,
    0,
    `expected zero oscillation after reaching non-overflow height ${expectedH}, got ${extraEmitted.map((e) => e.params.height).join(',')}`
  );

  // Context menu clamps top when clientY exceeds viewport and syncs pointermove vs keyboard focus.
  const ctxMenu = env.elements.get('ctx-menu');
  env.sandbox.window.innerHeight = 300;
  ctxMenu.getBoundingClientRect = () => ({ width: 220, height: 180, left: 0, top: 0, right: 220, bottom: 180 });
  rows[0].dispatch('contextmenu', { clientX: 20, clientY: 900 });
  assert.equal(ctxMenu.classList.contains('open'), true);
  assert.ok(parseInt(ctxMenu.style.top, 10) <= 300 - 180 - 6, `ctxMenu top must clamp inside viewport, got ${ctxMenu.style.top}`);

  env.emitWindowEvent('keydown', { key: 'ArrowDown', preventDefault() {} });
  assert.equal(ctxMenu.classList.contains('kb-focus'), true);
  const menuItems = ctxMenu.querySelectorAll('.ctx-menuitem');
  assert.equal(menuItems[0].classList.contains('active'), true);
  ctxMenu.dispatch('pointermove', { target: menuItems[2] });
  assert.equal(ctxMenu.classList.contains('kb-focus'), false);
  assert.equal(menuItems[2].classList.contains('active'), true);
  assert.equal(menuItems[0].classList.contains('active'), false);
  ctxMenu.dispatch('keydown', { key: 'Escape' });
  env.emitWindowEvent('keydown', { key: 'Escape', preventDefault() {} });

  // Stale directory reload guard: switching to artifacts while trash_entries is in-flight must not call list_directory.
  rows[0].dispatch('click');
  env.elements.get('btn-batch-trash').click();
  env.elements.get('btn-action-confirm').click();
  const trashReq = env.posted.filter((m) => m.params?.name === 'trash_entries').at(-1);
  assert.ok(trashReq);
  const listCallsBefore = env.posted.filter((m) => m.params?.name === 'list_directory').length;
  env.elements.get('tab-artifacts').click();
  reply(env, trashReq.id, { structuredContent: { count: 1, skipped: 0 } });
  await flush();
  assert.equal(
    env.posted.filter((m) => m.params?.name === 'list_directory').length,
    listCallsBefore,
    'trash completion after leaving directory view must not reload old directory'
  );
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

test('browser rapid tab switch cancels in-flight tab request and restores focus on tab-switch failure', async () => {
  const env = createPageSandbox(getTarget('browser'));
  answerInitialize(env, { openFile: {}, updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    mode: 'directory',
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [], sortBy: 'name', sortDir: 'asc' },
    roots: [],
    listing: {
      currentPath: 'D:\\demo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'demo', path: 'D:\\demo' }],
      entries: [
        { name: 'alpha.txt', path: 'D:\\demo\\alpha.txt', isDirectory: false, size: 10, mtimeMs: 1700000000000, ext: '.txt' },
      ],
      totalCount: 1,
      filteredCount: 1,
    },
  });

  const tabDir = env.elements.get('tab-dir');
  const tabArtifacts = env.elements.get('tab-artifacts');
  const pathRow = env.elements.get('path-row');

  // 1) ArrowRight starts get_recent_artifacts; ArrowLeft before response cancels in-flight switch without redundant list_directory.
  tabDir.focus();
  tabDir.dispatch('keydown', { key: 'ArrowRight', preventDefault() {}, stopPropagation() {} });
  const artReq1 = env.posted.filter((m) => m.params?.name === 'get_recent_artifacts').at(-1);
  assert.ok(artReq1, 'ArrowRight should request recent artifacts');
  const listCallsBeforeBack = env.posted.filter((m) => m.params?.name === 'list_directory').length;

  tabArtifacts.dispatch('keydown', { key: 'ArrowLeft', preventDefault() {}, stopPropagation() {} });
  assert.equal(env.posted.filter((m) => m.params?.name === 'list_directory').length, listCallsBeforeBack);
  assert.equal(tabDir.getAttribute('aria-selected'), 'true');
  assert.equal(tabDir.tabIndex, 0);
  assert.equal(tabArtifacts.tabIndex, -1);
  assert.strictEqual(env.sandbox.document.activeElement, tabDir);

  // Stale artifacts response arrives late -> must be ignored; directory tab stays selected & focused.
  reply(env, artReq1.id, {
    structuredContent: {
      mode: 'artifacts',
      artifacts: [{ name: 'out.md', path: 'C:\\brain\\out.md', size: 8, mtimeMs: 1700000000000, ext: '.md' }],
    },
  });
  await flush();
  assert.equal(tabDir.getAttribute('aria-selected'), 'true');
  assert.equal(tabDir.tabIndex, 0);
  assert.equal(pathRow.style.display, 'flex');
  assert.strictEqual(env.sandbox.document.activeElement, tabDir);

  // 2) If get_recent_artifacts fails after ArrowRight moved focus onto tabArtifacts, rollback restores roving tabindex and focus to tabDir.
  tabDir.dispatch('keydown', { key: 'ArrowRight', preventDefault() {}, stopPropagation() {} });
  const artReq2 = env.posted.filter((m) => m.params?.name === 'get_recent_artifacts').at(-1);
  assert.ok(artReq2 && artReq2.id !== artReq1.id);
  reply(env, artReq2.id, { isError: true, content: [{ type: 'text', text: '扫描最近产出失败' }] });
  await flush();
  assert.equal(tabDir.getAttribute('aria-selected'), 'true');
  assert.equal(tabDir.tabIndex, 0);
  assert.equal(tabArtifacts.tabIndex, -1);
  assert.strictEqual(env.sandbox.document.activeElement, tabDir);
});

test('browser guards bootstrap recovery, serializes pins, protects active prefs/inputs, accumulates rapid history back, and focuses list after new folder', async () => {
  const { env, timers } = createTimedPageSandbox('browser');

  const initId = env.posted[0].id;
  // P0-4: tool-result missing structuredContent before ui/initialize resolves must not cancel recovery.
  env.emitWindowMessage({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-input',
    params: { arguments: { path: 'D:\\dir-a' } },
  });
  emitToolResultParams(env, { content: [{ type: 'text', text: 'no structuredContent' }] });
  const recTimer = timers.find((t) => t.ms === 2500 && !t.cleared);
  assert.ok(recTimer, 'browser must keep recovery timer active when tool-result lacks structuredContent');

  // Deliver valid initial payload while rpc.connect() is STILL pending.
  const makeDirPayload = (dirPath, entries, { roots = [], prefs = {} } = {}) => ({
    mode: 'directory',
    roots,
    prefs: {
      showHidden: false,
      folderDoubleClick: 'enter',
      pinnedPaths: [],
      sortBy: 'name',
      sortDir: 'asc',
      ...prefs,
    },
    listing: {
      currentPath: dirPath,
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: dirPath.slice(3), path: dirPath }],
      entries,
      totalCount: entries.length,
      filteredCount: entries.length,
    },
  });

  emitToolResult(env, makeDirPayload('D:\\dir-a', [
    { name: 'slow-dir', path: 'D:\\dir-b', isDirectory: true, size: 0, mtimeMs: 1700000000000 },
    { name: 'file.txt', path: 'D:\\dir-a\\file.txt', isDirectory: false, size: 12, mtimeMs: 1700000000000, ext: '.txt' },
  ]));
  assert.equal(recTimer.cleared, true);

  // P1-2: User starts editing #path-input BEFORE delayed rpc.connect() resolves; Ctrl+L and connect() must not clobber typed path.
  const pathInput = env.elements.get('path-input');
  env.emitWindowEvent('keydown', { key: 'l', ctrlKey: true });
  pathInput.value = 'D:\\custom-in-progress';
  env.emitWindowEvent('keydown', { key: 'l', ctrlKey: true, target: pathInput });
  assert.equal(pathInput.value, 'D:\\custom-in-progress', 'second Ctrl+L must keep user-typed path');

  reply(env, initId, { hostCapabilities: { updateModelContext: {} }, hostContext: { theme: 'light' } });
  await flush();
  assert.equal(pathInput.value, 'D:\\custom-in-progress', 'delayed rpc.connect() must not overwrite active #path-input');
  pathInput.dispatch('keydown', { key: 'Escape' });

  // Build history: D:\dir-a -> D:\dir-b -> D:\dir-c, then rapid Back twice skips D:\dir-b to D:\dir-a.
  const listEl = env.elements.get('list-container');
  listEl.querySelectorAll('.file-row')[0].dispatch('dblclick');
  const reqB = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  reply(env, reqB.id, {
    structuredContent: makeDirPayload('D:\\dir-b', [
      { name: 'dir-c', path: 'D:\\dir-c', isDirectory: true, size: 0, mtimeMs: 1700000000000 },
    ]),
  });
  await flush();
  listEl.querySelectorAll('.file-row')[0].dispatch('dblclick');
  const reqC = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  reply(env, reqC.id, {
    structuredContent: makeDirPayload('D:\\dir-c', [
      { name: 'c1.txt', path: 'D:\\dir-c\\c1.txt', isDirectory: false, size: 1, mtimeMs: 1700000000000, ext: '.txt' },
      { name: 'c2.txt', path: 'D:\\dir-c\\c2.txt', isDirectory: false, size: 1, mtimeMs: 1700000000000, ext: '.txt' },
    ]),
  });
  await flush();

  // P1-4: Rapid double Back before slow D:\dir-b responds jumps straight to D:\dir-a.
  env.elements.get('btn-back').click();
  env.elements.get('btn-back').click();
  const backReqs = env.posted.filter((m) => m.params?.name === 'list_directory').slice(-2);
  assert.equal(backReqs[0].params.arguments.path, 'D:\\dir-b');
  assert.equal(backReqs[1].params.arguments.path, 'D:\\dir-a');
  reply(env, backReqs[1].id, {
    structuredContent: makeDirPayload('D:\\dir-a', [
      { name: 'slow-dir', path: 'D:\\dir-b', isDirectory: true, size: 0, mtimeMs: 1700000000000 },
      { name: 'file.txt', path: 'D:\\dir-a\\file.txt', isDirectory: false, size: 12, mtimeMs: 1700000000000, ext: '.txt' },
    ]),
  });
  await flush();

  // P1-5: Arrow selection marks active row with aria-current="true" without invalid aria-selected.
  env.emitWindowEvent('keydown', { key: 'ArrowDown' });
  const curRows = listEl.querySelectorAll('.file-row');
  assert.equal(curRows[0].getAttribute('aria-current'), 'true');
  assert.equal(curRows[0].getAttribute('aria-selected'), null);

  // P1-2: In-flight showHidden pref & serialized pin mutations are protected from stale list_directory overwrites and out-of-order drops.
  const chkHidden = env.elements.get('chk-hidden');
  chkHidden.checked = true;
  chkHidden.dispatch('change');
  const prefReq = env.posted.filter((m) => m.params?.name === 'update_browser_prefs').at(-1);
  assert.equal(prefReq.params.arguments.showHidden, true);

  // Queue two pin mutations (pin D:\dir-a, then pin D:\dir-b via context menu); second waits until first completes.
  env.elements.get('btn-pin').click();
  const pinReqsAfterFirst = env.posted.filter((m) => m.params?.name === 'update_browser_prefs');
  const pinReqA = pinReqsAfterFirst.at(-1);
  assert.equal(pinReqA.params.arguments.pinPath, 'D:\\dir-a');

  curRows[0].dispatch('contextmenu', { clientX: 10, clientY: 10 });
  const pinMenuBtn = env.elements.get('ctx-menu').querySelectorAll('.ctx-item').find((b) => b.textContent.includes('收藏到快捷栏'));
  assert.ok(pinMenuBtn);
  pinMenuBtn.click();
  // Second pin must wait in queue until pinReqA finishes.
  assert.equal(env.posted.filter((m) => m.params?.name === 'update_browser_prefs').length, pinReqsAfterFirst.length);

  // A list_directory refresh arriving mid-flight must NOT overwrite in-flight showHidden or pinnedPaths/roots.
  env.elements.get('btn-refresh').click();
  const midRefreshReq = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  reply(env, midRefreshReq.id, {
    structuredContent: makeDirPayload(
      'D:\\dir-a',
      [{ name: 'slow-dir', path: 'D:\\dir-b', isDirectory: true, size: 0, mtimeMs: 1700000000000 }],
      { roots: [], prefs: { showHidden: false, pinnedPaths: [] } }
    ),
  });
  await flush();
  assert.equal(chkHidden.checked, true, 'list_directory payload must not clobber in-flight showHidden pref');

  // Finish pinReqA -> applies A's roots AND dispatches queued pinReqB.
  reply(env, pinReqA.id, {
    structuredContent: {
      roots: [{ label: 'dir-a', path: 'D:\\dir-a', category: 'pinned' }],
      prefs: { pinnedPaths: ['D:\\dir-a'] },
    },
  });
  await flush();
  const pinReqB = env.posted.filter((m) => m.params?.name === 'update_browser_prefs').at(-1);
  assert.equal(pinReqB.params.arguments.pinPath, 'D:\\dir-b');
  reply(env, pinReqB.id, {
    structuredContent: {
      roots: [
        { label: 'dir-a', path: 'D:\\dir-a', category: 'pinned' },
        { label: 'dir-b', path: 'D:\\dir-b', category: 'pinned' },
      ],
      prefs: { pinnedPaths: ['D:\\dir-a', 'D:\\dir-b'] },
    },
  });
  await flush();
  assert.equal(env.elements.get('roots-bar').querySelectorAll('.root-chip').length, 2);

  // Settle prefReq so no dangling in-flight state remains.
  reply(env, prefReq.id, { structuredContent: { prefs: { showHidden: true, pinnedPaths: ['D:\\dir-a', 'D:\\dir-b'] } } });
  await flush();

  // P1-4: Alt+ArrowLeft on batchBar must NOT steal focus onto batch toolbar buttons.
  const batchBar = env.elements.get('batch-bar');
  const btnBatchAttach = env.elements.get('btn-batch-attach');
  const btnBatchClear = env.elements.get('btn-batch-clear');
  batchBar.style.display = 'flex';
  btnBatchAttach.focus();
  let batchAltPrevented = false;
  batchBar.dispatch('keydown', { key: 'ArrowLeft', altKey: true, preventDefault() { batchAltPrevented = true; } });
  assert.equal(batchAltPrevented, false);
  assert.strictEqual(env.sandbox.document.activeElement, btnBatchAttach);
  assert.notEqual(env.sandbox.document.activeElement, btnBatchClear);

  // P1-4: Confirming new_folder modal returns focus to list-container instead of leaving it on btn-new-folder.
  const btnNewFolder = env.elements.get('btn-new-folder');
  btnNewFolder.focus();
  btnNewFolder.click();
  env.elements.get('action-dialog-input').value = 'fresh-folder';
  env.elements.get('btn-action-confirm').click();
  const createReq = env.posted.filter((m) => m.params?.name === 'create_directory').at(-1);
  assert.ok(createReq);
  reply(env, createReq.id, { structuredContent: { path: 'D:\\dir-a\\fresh-folder' } });
  await flush();
  assert.strictEqual(env.sandbox.document.activeElement, listEl);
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

test('browser defers size sync across active prefs-bar/batch-bar transitions and invalidates in-flight list RPCs on new tool-result', async () => {
  const { env, timers, raf } = createTimedPageSandbox('browser', { withRaf: true });
  const flushRaf = () => raf.flushAll();

  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const appEl = env.elements.get('app');
  const listEl = env.elements.get('list-container');
  const prefsBar = env.elements.get('prefs-bar');
  const batchBar = env.elements.get('batch-bar');
  const btnPrefs = env.elements.get('btn-prefs');
  const btnRefresh = env.elements.get('btn-refresh');
  const loadingBar = env.elements.get('loading-bar');

  let prefsRenderedHeight = 0;
  let batchRenderedHeight = 0;
  let prefsAnims = [];
  let batchAnims = [];
  prefsBar.getAnimations = () => prefsAnims;
  batchBar.getAnimations = () => batchAnims;

  Object.defineProperty(appEl, 'clientHeight', { get: () => 560, configurable: true });
  Object.defineProperty(listEl, 'scrollHeight', { get: () => 362, configurable: true });
  Object.defineProperty(listEl, 'clientHeight', {
    get: () => 366 - prefsRenderedHeight - batchRenderedHeight,
    configurable: true,
  });

  const makePayload = (dirPath, names) => ({
    mode: 'directory',
    listing: {
      currentPath: dirPath,
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: dirPath.slice(3), path: dirPath }],
      entries: names.map((name) => ({
        name,
        path: `${dirPath}\\${name}`,
        isDirectory: false,
        size: 16,
        mtimeMs: 1000,
        ext: '.md',
      })),
      totalCount: names.length,
      truncated: false,
    },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [], sortBy: 'name', sortDir: 'asc' },
  });

  emitToolResult(env, makePayload('D:\\repo', ['a.md', 'b.md']));
  await flush();

  const sizeHeights = () => env.posted.filter((m) => m.method === 'ui/notifications/size-changed').map((m) => m.params.height);
  assert.equal(sizeHeights().at(-1), 560);

  // 1) Opening prefs-bar with active block-size (reported as physical "height" in Chromium) transition skips t=0ms report and syncs on transitionend + rAF.
  const countBeforeOpen = sizeHeights().length;
  prefsAnims = [{ playState: 'running', transitionProperty: 'height' }];
  btnPrefs.click();
  assert.equal(sizeHeights().length, countBeforeOpen, 'must not emit stale height at t=0ms while prefs-bar expands');

  // Unrelated property or bubbled child transitionend must be ignored.
  prefsRenderedHeight = 83;
  prefsBar.dispatch('transitionend', { target: env.elements.get('btn-clean-cache'), propertyName: 'height' });
  prefsBar.dispatch('transitionend', { target: prefsBar, propertyName: 'opacity' });
  flushRaf();
  assert.equal(sizeHeights().length, countBeforeOpen);

  // Final height transitionend syncs expanded height once.
  prefsAnims = [];
  prefsBar.dispatch('transitionend', { target: prefsBar, propertyName: 'height' });
  flushRaf();
  assert.equal(sizeHeights().at(-1), 643);

  // 2) Closing prefs-bar suppresses t=0ms bounce; mid-flight cancel with a replacement transition also stays quiet.
  const countBeforeClose = sizeHeights().length;
  prefsAnims = [{ playState: 'running', transitionProperty: 'block-size' }];
  btnPrefs.click();
  assert.equal(sizeHeights().length, countBeforeClose, 'must not bounce height at t=0ms while prefs-bar collapses');
  prefsBar.dispatch('transitioncancel', { target: prefsBar, propertyName: 'block-size' });
  flushRaf();
  assert.equal(sizeHeights().length, countBeforeClose, 'replacement active transition must suppress intermediate cancel sync');

  prefsRenderedHeight = 0;
  prefsAnims = [];
  prefsBar.dispatch('transitionend', { target: prefsBar, propertyName: 'height' });
  flushRaf();
  assert.equal(sizeHeights().at(-1), 560);

  // 3) Hiding batch-bar with active display transition defers shrink until display transitionend settles.
  const rows = listEl.querySelectorAll('.file-row');
  batchRenderedHeight = 43;
  rows[0].dispatch('click');
  rows[1].dispatch('click', { ctrlKey: true });
  assert.equal(sizeHeights().at(-1), 603);

  const countBeforeBatchHide = sizeHeights().length;
  batchAnims = [{ playState: 'running', transitionProperty: 'display' }];
  env.elements.get('btn-batch-clear').click();
  assert.equal(sizeHeights().length, countBeforeBatchHide, 'must not emit stale height while batch-bar exits');

  batchRenderedHeight = 0;
  batchAnims = [];
  batchBar.dispatch('transitionend', { target: batchBar, propertyName: 'display' });
  flushRaf();
  assert.equal(sizeHeights().at(-1), 560);

  // 4) New host tool-result (both structuredContent and isError) invalidates in-flight list_directory/get_recent_artifacts RPCs.
  btnRefresh.click();
  const slowTimer = timers.findLast((t) => t.ms === 160 && !t.cleared);
  assert.ok(slowTimer);
  slowTimer.fn();
  assert.equal(listEl.getAttribute('aria-busy'), 'true');
  assert.equal(loadingBar.classList.contains('active'), true);
  assert.equal(btnRefresh.classList.contains('is-spinning'), true);

  const staleRefreshReq = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  assert.ok(staleRefreshReq);

  emitToolResult(env, makePayload('D:\\fresh', ['fresh.md']));
  await flush();
  assert.equal(listEl.getAttribute('aria-busy'), null);
  assert.equal(loadingBar.classList.contains('active'), false);
  assert.equal(btnRefresh.classList.contains('is-spinning'), false);
  assert.equal(listEl.querySelectorAll('.file-row')[0].querySelector('.file-name').textContent, 'fresh.md');

  // Late arrival of stale list_directory response must be dropped.
  reply(env, staleRefreshReq.id, { structuredContent: makePayload('D:\\stale', ['stale.md']) });
  await flush();
  assert.equal(listEl.querySelectorAll('.file-row')[0].querySelector('.file-name').textContent, 'fresh.md');

  // Same guarantee when host sends isError while switching to artifacts tab.
  env.elements.get('tab-artifacts').click();
  const staleArtifactsReq = env.posted.filter((m) => m.params?.name === 'get_recent_artifacts').at(-1);
  assert.ok(staleArtifactsReq);
  emitToolResultParams(env, { isError: true, content: [{ type: 'text', text: '目录权限不足' }] });
  await flush();
  assert.equal(listEl.getAttribute('aria-busy'), null);
  assert.equal(listEl.querySelector('.empty-state .empty-msg')?.textContent, '加载失败：目录权限不足');
  assert.equal(listEl.querySelector('.empty-state .empty-actions button')?.textContent, '重试');

  // Late response from stale artifacts RPC must not overwrite the error state.
  reply(env, staleArtifactsReq.id, { structuredContent: { mode: 'artifacts', artifacts: { items: [{ name: 'old.md', path: 'D:\\old.md' }] } } });
  await flush();
  assert.equal(listEl.querySelector('.empty-state .empty-msg')?.textContent, '加载失败：目录权限不足');

  // viewIntent was reset on isError, so clicking tab-artifacts afterwards still dispatches a new RPC.
  const artifactsCountBeforeRetry = env.posted.filter((m) => m.params?.name === 'get_recent_artifacts').length;
  env.elements.get('tab-artifacts').click();
  assert.equal(
    env.posted.filter((m) => m.params?.name === 'get_recent_artifacts').length,
    artifactsCountBeforeRetry + 1
  );
});

test('browser empty-state reload actions keep focus in list-container and canceled copy animation removes is-copied', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const { timers } = installManualTimers(env);
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const makePayload = (entries, extra = {}) => ({
    mode: 'directory',
    listing: {
      currentPath: 'D:\\empty-test',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:', path: 'D:\\' }, { name: 'empty-test', path: 'D:\\empty-test' }],
      entries,
      totalCount: entries.length,
      truncated: false,
      ...extra,
    },
    roots: [],
    prefs: { showHidden: false, sortBy: 'name', sortDir: 'asc' },
  });

  // 1) Empty directory with showHidden=false -> focus & activate "显示隐藏文件" -> reloaded items keep focus in list-container.
  emitToolResult(env, makePayload([]));
  const listEl = env.elements.get('list-container');
  const showHiddenBtn = Array.from(listEl.querySelectorAll('button')).find((b) => b.textContent === '显示隐藏文件');
  assert.ok(showHiddenBtn);
  showHiddenBtn.focus();
  assert.strictEqual(env.sandbox.document.activeElement, showHiddenBtn);
  showHiddenBtn.click();

  const prefReq = env.posted.filter((m) => m.params?.name === 'update_browser_prefs').at(-1);
  assert.ok(prefReq && prefReq.params.arguments.showHidden === true);
  reply(env, prefReq.id, { structuredContent: { prefs: { showHidden: true, sortBy: 'name', sortDir: 'asc' } } });
  await flush();

  const hiddenReq = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  assert.ok(hiddenReq);
  reply(env, hiddenReq.id, {
    structuredContent: makePayload([
      { name: '.env', path: 'D:\\empty-test\\.env', isDirectory: false, size: 12, mtimeMs: 1000, ext: '' },
    ]),
  });
  await flush();
  assert.strictEqual(
    env.sandbox.document.activeElement,
    listEl,
    'activating empty-state show-hidden must move focus to list-container instead of dropping to body'
  );

  // 1b) Empty search result -> focus & activate "含子目录重试" -> reloaded items keep focus in list-container.
  const searchInput = env.elements.get('search-input');
  searchInput.value = 'needle';
  searchInput.dispatch('input');
  const searchTimer = timers.findLast((t) => t.ms === 160 && !t.cleared);
  assert.ok(searchTimer);
  searchTimer.fn();
  const emptySearchReq = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  assert.ok(emptySearchReq && emptySearchReq.params.arguments.query === 'needle');
  reply(env, emptySearchReq.id, { structuredContent: makePayload([]) });
  await flush();
  const retryRecBtn = Array.from(listEl.querySelectorAll('button')).find((b) => b.textContent === '含子目录重试');
  assert.ok(retryRecBtn);
  retryRecBtn.focus();
  assert.strictEqual(env.sandbox.document.activeElement, retryRecBtn);
  retryRecBtn.click();

  const recReq = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  assert.ok(recReq && recReq.params.arguments.recursive === true);
  reply(env, recReq.id, {
    structuredContent: makePayload([
      { name: 'needle.md', path: 'D:\\empty-test\\sub\\needle.md', isDirectory: false, size: 18, mtimeMs: 1000, ext: '.md' },
    ]),
  });
  await flush();
  assert.strictEqual(
    env.sandbox.document.activeElement,
    listEl,
    'activating empty-state recursive retry must move focus to list-container instead of dropping to body'
  );

  // 2) Canceled WAAPI animation on copied button must still clear .is-copied.
  let rejectAnim;
  const fakeBtn = {
    classList: (() => {
      const s = new Set();
      return {
        add: (c) => s.add(c),
        remove: (c) => s.delete(c),
        contains: (c) => s.has(c),
      };
    })(),
    getAnimations: () => [
      {
        animationName: 'uiCopiedHold',
        finished: new Promise((_, reject) => {
          rejectAnim = reject;
        }),
      },
    ],
  };
  env.sandbox.window.WinExplorerUtils.flashButtonCopied(fakeBtn);
  assert.equal(fakeBtn.classList.contains('is-copied'), true);
  rejectAnim(new Error('AbortError'));
  await flush();
  assert.equal(fakeBtn.classList.contains('is-copied'), false, 'canceled copy animation must remove .is-copied');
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

test('browser Quick Look continues large TXT in place: forwards path+cursor, dedupes clicks, recovers from errors, stops at EOF', async () => {
  const env = createPageSandbox(getTarget('browser'));
  answerInitialize(env, {});
  await flush();

  const item = {
    name: 'huge.log',
    path: 'D:\\repo\\huge.log',
    fileUri: 'file:///D:/repo/huge.log',
    ext: '.log',
    size: 262144,
    exists: true,
    isDirectory: false,
  };
  emitToolResult(env, {
    mode: 'directory',
    listing: { currentPath: 'D:\\repo', breadcrumbs: [], entries: [item], totalCount: 1 },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });

  const get = (id) => env.elements.get(id);
  const previewCalls = () => env.posted.filter((m) => m.method === 'tools/call' && m.params?.name === 'preview_file_content');

  const list = get('list-container');
  list.querySelectorAll('.file-row')[0].querySelector('.mini-btn.preview').click();
  await flush();
  assert.equal(get('quick-look-dialog').open, true);
  const firstCall = previewCalls()[0];
  assert.ok(firstCall, 'opening Quick Look issues exactly one preview RPC');
  assert.equal(firstCall.params.arguments.path, item.path);

  const firstText = 'line-one\n';
  reply(env, firstCall.id, {
    structuredContent: {
      preview: {
        kind: 'text',
        truncated: true,
        nextCursor: 'page-2',
        bytesRead: 131072,
        meta: { name: item.name, path: item.path, ext: item.ext, size: item.size },
        text: firstText,
      },
    },
  });
  await flush();

  const qlBody = get('ql-body');
  const code = qlBody.querySelector('code');
  assert.equal(code.textContent, firstText);
  const nextBtn = qlBody.querySelector('.ql-text-next');
  const status = qlBody.querySelector('.ql-text-status');
  assert.ok(nextBtn, 'truncated preview with a cursor shows the continuation button');
  assert.ok(status);
  assert.equal(status.getAttribute('role'), 'status');
  assert.match(status.textContent, /已读取/);
  assert.equal(previewCalls().length, 1, 'rendering the toolbar must not prefetch the next page');

  // Repeated clicks while a page is in flight must dedupe to a single RPC.
  nextBtn.click();
  nextBtn.click();
  await flush();
  assert.equal(previewCalls().length, 2, 'repeated clicks issue a single continuation RPC');
  const page2Call = previewCalls()[1];
  assert.equal(page2Call.params.arguments.path, item.path, 'continuation forwards the open item path');
  assert.equal(page2Call.params.arguments.cursor, 'page-2', 'continuation forwards the cursor');

  // Failure keeps the already-rendered text and lets the same button retry.
  reply(env, page2Call.id, { isError: true, content: [{ type: 'text', text: '读取失败，磁盘忙' }] });
  await flush();
  assert.equal(code.textContent, firstText, 'error must not drop the text already shown');
  assert.match(status.textContent, /读取失败/);
  assert.equal(nextBtn.getAttribute('aria-disabled'), null, 'retry stays available after an error');

  nextBtn.click();
  await flush();
  assert.equal(previewCalls().length, 3, 'retry after an error issues a fresh continuation RPC');
  const retryCall = previewCalls()[2];
  assert.equal(retryCall.params.arguments.cursor, 'page-2');

  // Success appends the payload verbatim as TEXT, never parsed as markup.
  const literalMarkup = '<b>not-bold</b> & <script>x</script>';
  reply(env, retryCall.id, {
    structuredContent: {
      preview: { kind: 'text', text: literalMarkup, nextCursor: null, bytesRead: item.size, meta: { name: item.name, size: item.size } },
    },
  });
  await flush();
  assert.equal(code.textContent, firstText + literalMarkup);
  assert.equal(code.querySelector('b'), null, 'pasted markup stays text, no element is created');
  assert.equal(code.querySelector('script'), null);
  assert.equal(status.textContent, '已读到文件末尾');

  // At EOF further clicks must not issue any more RPCs.
  nextBtn.click();
  nextBtn.click();
  await flush();
  assert.equal(previewCalls().length, 3, 'no further RPC after reaching end of file');

  get('btn-ql-close').click();
  assert.equal(get('quick-look-dialog').open, false);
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
  el('ctx-menu').querySelectorAll('.ctx-item').find((b) => b.children[0].textContent === '引用到当前对话').click();
  const firstAttach = env.posted.find((m) => m.method === 'ui/update-model-context');
  assert.ok(firstAttach.params.content[0].text.includes('D:/repo/file-a'));
  reply(env, firstAttach.id, {});
  await flush();
  assert.equal(el('list-container').querySelector('.attached-tag'), null);
  assert.equal(el('btn-clear-attached'), undefined);

  // Attaching another file sends only the new file (never resurrecting prior items), and re-opening menu on file-a still offers single-click attach.
  rows[1].dispatch('contextmenu', { clientX: 1, clientY: 1 });
  el('ctx-menu').querySelectorAll('.ctx-item').find((b) => b.children[0].textContent === '引用到当前对话').click();
  const secondAttach = env.posted.filter((m) => m.method === 'ui/update-model-context').at(-1);
  assert.ok(secondAttach.params.content[0].text.includes('D:/repo/file-b'));
  assert.equal(secondAttach.params.content[0].text.includes('D:/repo/file-a'), false);
  reply(env, secondAttach.id, {});
  await flush();

  rows[0].dispatch('contextmenu', { clientX: 1, clientY: 1 });
  assert.ok(el('ctx-menu').querySelectorAll('.ctx-item').some((b) => b.children[0].textContent === '引用到当前对话'));
  assert.match(el('btn-clear-invalid-pins').textContent, /1/);
  el('btn-clear-invalid-pins').click();
  const clean = env.posted.find((m) => m.params?.name === 'update_browser_prefs');
  assert.equal(clean.params.arguments.clearInvalidPins, true);
  reply(env, clean.id, { structuredContent: { removedPins: 1, roots: [], prefs: { pinnedPaths: [] } } });
  await flush();
  assert.equal(el('btn-clear-invalid-pins').style.display, 'none');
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

  // 1) Dynamic hint strip adapts to folderDoubleClick pref and selection count.
  assert.match(el('hint-text').textContent, /双击进入文件夹/);
  el('sel-folder-dbl').value = 'reveal';
  el('sel-folder-dbl').dispatch('change');
  assert.match(el('hint-text').textContent, /双击定位项目/);
  const prefReq = env.posted.filter((m) => m.params?.name === 'update_browser_prefs').at(-1);
  reply(env, prefReq.id, { structuredContent: { prefs: { folderDoubleClick: 'reveal' } } });
  await flush();

  // 2) Multi-select clear offers 1-click Undo toast with hover pause.
  const rows = el('list-container').querySelectorAll('.file-row');
  rows[0].dispatch('click');
  assert.match(el('hint-text').textContent, /F2 重命名/);
  rows[1].dispatch('click', { ctrlKey: true });
  assert.match(el('hint-text').textContent, /已选 2 项/);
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

test('browser UX upgrades: text Quick Look copy button and empty-result Escape search clear', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const listing = {
    currentPath: 'D:\\repo',
    parentPath: 'D:\\',
    breadcrumbs: [{ name: 'D:', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
    entries: [
      { name: 'readme.md', path: 'D:\\repo\\readme.md', exists: true, isDirectory: false, size: 12, ext: '.md', mtimeMs: 100 },
    ],
    totalCount: 1,
    truncated: false,
  };
  emitToolResult(env, { mode: 'directory', listing, roots: [], prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] } });
  await flush();

  // 1) Text Quick Look renders a copy-content button with copy icon and copies loaded text.
  const rows = el('list-container').querySelectorAll('.file-row');
  rows[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ' });
  const prevReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  reply(env, prevReq.id, {
    structuredContent: {
      preview: {
        kind: 'text',
        text: 'hello world\nline 2',
        lineCount: 2,
        truncated: false,
        meta: { name: 'readme.md', path: 'D:\\repo\\readme.md', ext: '.md', size: 18 },
      },
    },
  });
  await flush();
  const copyBtn = el('ql-body').querySelector('.ql-text-copy');
  assert.ok(copyBtn, 'text Quick Look must expose copy-content button');
  assert.equal(copyBtn.dataset.iconStart, 'copy');
  copyBtn.click();
  const copyReq = env.posted.filter((m) => m.params?.name === 'copy_text_to_clipboard').at(-1);
  assert.equal(copyReq.params.arguments.text, 'hello world\nline 2');
  reply(env, copyReq.id, { structuredContent: { ok: true } });
  await flush();
  el('btn-ql-close').click();

  // 2) Global Escape clears an active search query even when search yielded 0 items.
  el('search-input').value = 'no-match-xyz';
  el('search-input').dispatch('input');
  // Simulate empty search result loaded
  emitToolResult(env, {
    mode: 'directory',
    listing: { ...listing, entries: [], totalCount: 0 },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  el('search-input').value = 'no-match-xyz';
  el('search-input').dispatch('input');
  const listCallsBeforeEsc = env.posted.filter((m) => m.params?.name === 'list_directory').length;
  env.emitWindowEvent('keydown', { key: 'Escape', target: el('list-container'), preventDefault() {} });
  assert.equal(el('search-input').value, '');
  const listCallsAfterEsc = env.posted.filter((m) => m.params?.name === 'list_directory');
  assert.equal(listCallsAfterEsc.length, listCallsBeforeEsc + 1);
  assert.equal(listCallsAfterEsc.at(-1).params.arguments.query, '');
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

test('browser Quick Look guards races across preview_file_content and prepare_html_preview', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} }, { theme: 'light' });
  await flush();

  const txtA = { name: 'a.txt', path: 'D:\\repo\\a.txt', exists: true, isDirectory: false, size: 16, ext: '.txt', mtimeMs: 100 };
  const txtB = { name: 'b.txt', path: 'D:\\repo\\b.txt', exists: true, isDirectory: false, size: 24, ext: '.txt', mtimeMs: 200 };
  const htmlA = { name: 'a.html', path: 'D:\\repo\\a.html', exists: true, isDirectory: false, size: 128, ext: '.html', mtimeMs: 300 };
  const htmlB = { name: 'b.html', path: 'D:\\repo\\b.html', exists: true, isDirectory: false, size: 256, ext: '.html', mtimeMs: 400 };

  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries: [txtA, txtB, htmlA, htmlB],
      totalCount: 4,
      truncated: false,
    },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });

  const openRowQuickLook = (index) => {
    const rows = el('list-container').querySelectorAll('.file-row');
    rows[index].dispatch('click');
    env.emitWindowEvent('keydown', { key: ' ', target: el('list-container'), preventDefault() {} });
  };

  // --- 1. preview_file_content: switching items drops stale response from previous item ---
  openRowQuickLook(0); // a.txt
  const reqTxtA = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  assert.equal(reqTxtA.params.arguments.path, txtA.path);

  // Advance to b.txt while a.txt is still in flight.
  el('btn-ql-next').click();
  const reqTxtB = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  assert.equal(reqTxtB.params.arguments.path, txtB.path);

  reply(env, reqTxtB.id, {
    structuredContent: {
      preview: { kind: 'text', text: 'live-b-content', lineCount: 1, truncated: false, meta: txtB },
    },
  });
  await flush();
  assert.ok(el('ql-body').textContent.includes('live-b-content'));
  const metaForB = el('ql-meta').textContent;
  assert.match(metaForB, /b\.txt/);

  // Late response for a.txt arrives -> must be silently discarded.
  reply(env, reqTxtA.id, {
    structuredContent: {
      preview: { kind: 'text', text: 'STALE_A_HIJACK', lineCount: 1, truncated: false, meta: txtA },
    },
  });
  await flush();
  assert.ok(el('ql-body').textContent.includes('live-b-content'));
  assert.equal(el('ql-body').textContent.includes('STALE_A_HIJACK'), false);
  assert.equal(el('ql-meta').textContent, metaForB);
  el('btn-ql-close').click();

  // --- 2. prepare_html_preview: switching items and toggling scripts drops stale srcdoc responses ---
  openRowQuickLook(2); // a.html
  const reqHtmlA = env.posted.filter((m) => m.params?.name === 'prepare_html_preview').at(-1);
  assert.equal(reqHtmlA.params.arguments.path, htmlA.path);

  // Immediately switch to b.html while a.html is still in flight.
  el('btn-ql-next').click();
  const reqHtmlB = env.posted.filter((m) => m.params?.name === 'prepare_html_preview').at(-1);
  assert.equal(reqHtmlB.params.arguments.path, htmlB.path);

  reply(env, reqHtmlB.id, {
    structuredContent: {
      ok: true,
      html: {
        srcdoc: '<!doctype html><p>live-html-b</p>',
        allowScripts: false,
        theme: 'light',
        meta: htmlB,
      },
    },
  });
  await flush();
  const frameB = el('ql-body').querySelector('iframe.ql-html-frame');
  assert.ok(frameB);
  assert.equal(frameB.getAttribute('srcdoc'), '<!doctype html><p>live-html-b</p>');

  // Late prepare_html_preview for a.html arrives -> must NOT overwrite b.html iframe.
  reply(env, reqHtmlA.id, {
    structuredContent: {
      ok: true,
      html: {
        srcdoc: '<!doctype html><p>STALE_HTML_A</p>',
        allowScripts: false,
        theme: 'light',
        meta: htmlA,
      },
    },
  });
  await flush();
  assert.equal(el('ql-body').querySelector('iframe.ql-html-frame')?.getAttribute('srcdoc'), '<!doctype html><p>live-html-b</p>');

  // Rapid script toggles on b.html: earlier allowScripts=true arrives after later allowScripts=false -> must drop stale.
  const scriptBtn = el('ql-body').querySelector('.ql-html-script-toggle');
  scriptBtn.click(); // false -> true
  const reqScriptOn = env.posted.filter((m) => m.params?.name === 'prepare_html_preview').at(-1);
  assert.equal(reqScriptOn.params.arguments.allowScripts, true);

  scriptBtn.click(); // true -> false
  const reqScriptOff = env.posted.filter((m) => m.params?.name === 'prepare_html_preview').at(-1);
  assert.equal(reqScriptOff.params.arguments.allowScripts, false);

  reply(env, reqScriptOff.id, {
    structuredContent: {
      ok: true,
      html: {
        srcdoc: '<!doctype html><p>final-static-b</p>',
        allowScripts: false,
        theme: 'light',
        meta: htmlB,
      },
    },
  });
  await flush();
  assert.equal(el('ql-body').querySelector('iframe.ql-html-frame')?.getAttribute('sandbox'), '');
  assert.equal(el('ql-body').querySelector('iframe.ql-html-frame')?.getAttribute('srcdoc'), '<!doctype html><p>final-static-b</p>');

  reply(env, reqScriptOn.id, {
    structuredContent: {
      ok: true,
      html: {
        srcdoc: '<!doctype html><p>STALE_SCRIPT_ON</p>',
        allowScripts: true,
        theme: 'light',
        meta: htmlB,
      },
    },
  });
  await flush();
  assert.equal(el('ql-body').querySelector('iframe.ql-html-frame')?.getAttribute('sandbox'), '');
  assert.equal(el('ql-body').querySelector('iframe.ql-html-frame')?.getAttribute('srcdoc'), '<!doctype html><p>final-static-b</p>');

  el('btn-ql-close').click();
  assert.equal(
    env.posted.filter((m) => m.params?.name === 'revoke_media_stream').length,
    0,
    'zero-port srcdoc Quick Look must never invoke revoke_media_stream'
  );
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

  // Alt+ArrowDown advances Quick Look to b.pdf (3 / 6) via preview_file_content, with error Retry -> binary fallback.
  el('quick-look-dialog').dispatch('keydown', { key: 'ArrowDown', altKey: true, preventDefault() {}, stopPropagation() {} });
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

test('browser Quick Look renders Markdown safely with source toggle & continuation, and previews HTML in isolated sandbox', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {}, openLinks: {} }, { theme: 'light' });
  await flush();

  const mdItem = { name: 'guide.md', path: 'D:\\docs\\guide.md', isDirectory: false, size: 420, mtimeMs: 1000, ext: '.md' };
  const htmlItem = { name: 'widget.html', path: 'D:\\docs\\widget.html', isDirectory: false, size: 1024, mtimeMs: 1001, ext: '.html' };
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\docs',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'docs', path: 'D:\\docs' }],
      entries: [mdItem, htmlItem],
      totalCount: 2,
      truncated: false,
    },
    roots: [{ label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘' }],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });

  // 1) Open Markdown Quick Look -> defaults to pure-DOM rendered view with safe links and continuation sync.
  const rows = el('list-container').querySelectorAll('.file-row');
  rows[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container'), preventDefault() {} });
  const mdReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  assert.equal(mdReq.params.arguments.path, mdItem.path);
  reply(env, mdReq.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        meta: mdItem,
        text: [
          '---',
          'name: demo',
          '---',
          '# 标题一',
          '',
          '> [!TIP] 提示文本',
          '',
          '- [x] 完成任务',
          '  1. 混合有序子项',
          '- [安全链接](https://example.com) 与 [恶意链接](javascript:alert(1))',
          '',
          `${'['.repeat(6000)}${'*'.repeat(6000)}`,
          '',
          '| 列A | 列B |',
          '| --- | ---: |',
          '| 值1 | `code` |',
          '',
          '```js',
          'const x = 1;',
          '```',
        ].join('\n'),
        truncated: true,
        lineCount: 16,
        bytesRead: 200,
        nextCursor: '200:utf-8:sig',
      },
    },
  });
  await flush();

  const mdView = el('ql-body').querySelector('.ql-md-view');
  const mdCode = el('ql-body').querySelector('.ql-code');
  assert.ok(mdView, 'Markdown Quick Look should render .ql-md-view by default');
  assert.equal(mdCode.style.display, 'none', 'Source view should start hidden');
  assert.equal(mdView.querySelector('h1')?.textContent, '标题一');
  assert.ok(mdView.querySelector('.ql-md-frontmatter'), 'YAML frontmatter should collapse into details');
  assert.ok(mdView.querySelector('.ql-md-alert.is-tip'), 'GitHub alert blockquote should be styled');
  assert.ok(mdView.querySelector('.ql-md-task-box.is-checked'), 'Task checkbox item should render');
  assert.equal(mdView.querySelector('.ql-md-task ol li')?.textContent, '混合有序子项', 'Mixed nested ordered sub-list inside task item should render');
  assert.ok(mdView.querySelector('.ql-md-table'), 'GFM table should render');
  assert.equal(mdView.querySelector('.ql-md-code-lang')?.textContent, 'js');

  const links = mdView.querySelectorAll('a.ql-md-link');
  assert.equal(links.length, 1, 'javascript: links must NOT render as clickable <a> anchors');
  assert.equal(links[0].getAttribute('href'), 'https://example.com/');
  assert.equal(mdView.querySelector('.ql-md-link-plain')?.textContent, '恶意链接');

  // Clicking a safe https link invokes host ui/open-link.
  links[0].click();
  const openLinkReq = env.posted.find((m) => m.method === 'ui/open-link');
  assert.equal(openLinkReq?.params?.url, 'https://example.com/');

  // Continuation button appends to both rendered Markdown and source views.
  const nextBtn = el('ql-body').querySelector('.ql-text-next');
  nextBtn.click();
  const contReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  assert.equal(contReq.params.arguments.cursor, '200:utf-8:sig');
  reply(env, contReq.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        meta: mdItem,
        text: '\n\n## 续读章节',
        truncated: false,
        lineCount: 2,
        bytesRead: 420,
        nextCursor: null,
      },
    },
  });
  await flush();
  assert.equal(mdView.querySelector('h2')?.textContent, '续读章节');

  // Toggle to Source tab.
  const mdTabs = el('ql-body').querySelectorAll('.ql-doc-tab');
  mdTabs.find((b) => b.dataset.docMode === 'source').click();
  assert.equal(mdView.style.display, 'none');
  assert.equal(mdCode.style.display, 'block');
  assert.ok(mdCode.textContent.includes('## 续读章节'));
  el('btn-ql-close').click();

  // 2) Open HTML Quick Look in directory mode -> defaults to zero-port static srcdoc sandbox (allowScripts: false).
  rows[1].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container'), preventDefault() {} });
  const htmlReq1 = env.posted.filter((m) => m.params?.name === 'prepare_html_preview').at(-1);
  assert.equal(htmlReq1.params.arguments.path, htmlItem.path);
  assert.equal(htmlReq1.params.arguments.allowScripts, false);
  assert.equal(htmlReq1.params.arguments.theme, 'light');
  reply(env, htmlReq1.id, {
    structuredContent: {
      ok: true,
      html: {
        srcdoc: '<!doctype html><html data-theme="light"><body><h1>Static</h1></body></html>',
        allowScripts: false,
        theme: 'light',
        meta: htmlItem,
      },
    },
  });
  await flush();

  const frame1 = el('ql-body').querySelector('iframe.ql-html-frame');
  assert.ok(frame1);
  assert.equal(frame1.getAttribute('sandbox'), '');
  assert.equal(frame1.getAttribute('referrerpolicy'), 'no-referrer');
  assert.equal(frame1.getAttribute('src'), null);
  assert.equal(
    frame1.getAttribute('srcdoc'),
    '<!doctype html><html data-theme="light"><body><h1>Static</h1></body></html>'
  );

  // Toggle interactive scripts -> requests allowScripts: true with sandbox="allow-scripts" (never allow-same-origin) and updates srcdoc.
  const scriptBtn = el('ql-body').querySelector('.ql-html-script-toggle');
  scriptBtn.click();
  const htmlReq2 = env.posted.filter((m) => m.params?.name === 'prepare_html_preview').at(-1);
  assert.equal(htmlReq2.params.arguments.allowScripts, true);
  reply(env, htmlReq2.id, {
    structuredContent: {
      ok: true,
      html: {
        srcdoc: '<!doctype html><html data-theme="light"><body><h1>Interactive</h1></body></html>',
        allowScripts: true,
        theme: 'light',
        meta: htmlItem,
      },
    },
  });
  await flush();
  const frame2 = el('ql-body').querySelector('iframe.ql-html-frame');
  assert.equal(frame2.getAttribute('sandbox'), 'allow-scripts');
  assert.equal(
    frame2.getAttribute('srcdoc'),
    '<!doctype html><html data-theme="light"><body><h1>Interactive</h1></body></html>'
  );

  // Host theme change syncs HTML preview to dark theme automatically via updated srcdoc.
  emitHostContext(env, { theme: 'dark' });
  const htmlReqDark = env.posted.filter((m) => m.params?.name === 'prepare_html_preview').at(-1);
  assert.equal(htmlReqDark.params.arguments.theme, 'dark');
  reply(env, htmlReqDark.id, {
    structuredContent: {
      ok: true,
      html: {
        srcdoc: '<!doctype html><html data-theme="dark"><body><h1>Interactive Dark</h1></body></html>',
        allowScripts: true,
        theme: 'dark',
        meta: htmlItem,
      },
    },
  });
  await flush();
  const frameDark = el('ql-body').querySelector('iframe.ql-html-frame');
  assert.equal(
    frameDark.getAttribute('srcdoc'),
    '<!doctype html><html data-theme="dark"><body><h1>Interactive Dark</h1></body></html>'
  );

  // Switch to Source tab -> lazy-fetches preview_file_content.
  const htmlTabs = el('ql-body').querySelectorAll('.ql-doc-tab');
  htmlTabs.find((b) => b.dataset.docMode === 'source').click();
  const htmlSrcReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  assert.equal(htmlSrcReq.params.arguments.path, htmlItem.path);
  reply(env, htmlSrcReq.id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'text', meta: htmlItem, text: '<h1>Hi</h1>', truncated: false, lineCount: 1, bytesRead: 11, nextCursor: null },
    },
  });
  await flush();
  assert.ok(el('ql-body').querySelector('.ql-html-source .ql-code')?.textContent.includes('<h1>Hi</h1>'));

  // Closing Quick Look clears iframe srcdoc without invoking revoke_media_stream.
  const frame3 = el('ql-body').querySelector('iframe.ql-html-frame');
  el('btn-ql-close').click();
  await flush();
  assert.equal(frame3.getAttribute('srcdoc'), null);

  // 3) In artifacts mode (Generative UI outputs), HTML Quick Look defaults to allowScripts: true.
  emitToolResult(env, {
    mode: 'artifacts',
    artifacts: {
      items: [{ name: 'gen-ui.html', path: 'C:\\brain\\conv1\\gen-ui.html', relativePath: 'gen-ui.html', conversationId: 'conv1', isDirectory: false, size: 900, mtimeMs: 2000, ext: '.html' }],
    },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  const artRow = el('list-container').querySelector('.file-row');
  artRow.dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container'), preventDefault() {} });
  const artHtmlReq = env.posted.filter((m) => m.params?.name === 'prepare_html_preview').at(-1);
  assert.equal(artHtmlReq.params.arguments.allowScripts, true, 'artifacts mode should enable sandboxed scripts by default');
  assert.equal(
    env.posted.filter((m) => m.params?.name === 'revoke_media_stream').length,
    0,
    'HTML Quick Look must never invoke revoke_media_stream'
  );
});

test('browser Quick Look clears qlBody/qlMeta after close animations, wires context menu onTeardown, fixes toast WAAPI translate, and backfills image natural dimensions', async () => {
  const target = getTarget('browser');
  const env = createPageSandbox(target, { loadScripts: false });
  for (const rel of target.sharedScripts) env.loadScript(rel);
  let capturedMenuOpts = null;
  const origCreateMenu = env.sandbox.window.WinExplorerMenu.createContextMenu;
  env.sandbox.window.WinExplorerMenu.createContextMenu = (opts) => {
    capturedMenuOpts = opts;
    return origCreateMenu(opts);
  };
  env.loadScriptsTogether(target.pageScripts);

  assert.equal(typeof capturedMenuOpts?.onTeardown, 'function', 'browser createContextMenu must wire rpc.onTeardown');

  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} }, { theme: 'light' });
  await flush();

  // 1) Toast micro-pulse WAAPI frames must scale in place without duplicating translate3d(-50%).
  const toastEl = el('toast');
  let popoverOpen = false;
  const toastAnimations = [];
  toastEl.matches = (sel) => sel === ':popover-open' && popoverOpen;
  toastEl.showPopover = () => { popoverOpen = true; };
  toastEl.hidePopover = () => { popoverOpen = false; };
  toastEl.animate = (frames, opts) => {
    toastAnimations.push({ frames, opts });
    return { finished: Promise.resolve(), cancel() {} };
  };

  const imgItem = { name: 'small.png', path: 'D:\\pics\\small.png', isDirectory: false, size: 84200, mtimeMs: 1000, ext: '.png' };
  const txtItem = { name: 'note.txt', path: 'D:\\pics\\note.txt', isDirectory: false, size: 32, mtimeMs: 1001, ext: '.txt' };
  const baseListing = {
    currentPath: 'D:\\pics',
    parentPath: 'D:\\',
    breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'pics', path: 'D:\\pics' }],
    entries: [imgItem, txtItem],
    totalCount: 2,
    truncated: false,
  };
  emitToolResult(env, {
    mode: 'directory',
    listing: baseListing,
    missingRequestedPath: 'D:\\missing-1',
    roots: [{ label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘' }],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  emitToolResult(env, {
    mode: 'directory',
    listing: baseListing,
    missingRequestedPath: 'D:\\missing-2',
    roots: [{ label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘' }],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  assert.equal(toastAnimations.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(toastAnimations[0].frames)), [
    { transform: 'scale(0.98)' },
    { transform: 'scale(1)' },
  ]);

  // 2) <2 MB image preview without server width/height backfills naturalWidth x naturalHeight on load.
  const rows = el('list-container').querySelectorAll('.file-row');
  rows[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container'), preventDefault() {} });
  const imgReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  reply(env, imgReq.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'image',
        meta: imgItem,
        dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      },
    },
  });
  await flush();

  const imgEl = el('ql-body').querySelector('img.ql-img');
  assert.ok(imgEl);
  assert.equal(el('ql-meta').textContent.includes('×'), false, 'meta initially omits dimensions when server omits them');
  imgEl.naturalWidth = 1280;
  imgEl.naturalHeight = 720;
  imgEl.dispatch('load');
  assert.ok(el('ql-meta').textContent.includes('1280×720'), 'image load should backfill natural dimensions into ql-meta');

  // 3) Quick Look close waits for active close animations, then clears qlBody and qlMeta.
  const qlDialog = el('quick-look-dialog');
  let resolveCloseAnim;
  const closeAnim = {
    playState: 'running',
    finished: new Promise((resolve) => { resolveCloseAnim = resolve; }),
  };
  qlDialog.getAnimations = () => [closeAnim];
  el('btn-ql-close').click();
  assert.equal(qlDialog.open, false);
  assert.ok(el('ql-body').children.length > 0, 'ql-body stays visible while close animation runs');
  closeAnim.playState = 'finished';
  resolveCloseAnim();
  await flush();
  assert.equal(el('ql-body').children.length, 0, 'ql-body must clear after close animation settles');
  assert.equal(el('ql-meta').children.length, 0, 'ql-meta must clear after close animation settles');

  // Stale image load after close must not repopulate ql-meta.
  imgEl.dispatch('load');
  assert.equal(el('ql-meta').children.length, 0);

  // 4) Re-opening Quick Look before an old close animation settles must NOT clear the newly opened preview.
  rows[1].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container'), preventDefault() {} });
  const txtReq1 = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  reply(env, txtReq1.id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'text', meta: txtItem, text: 'first open', truncated: false, lineCount: 1 },
    },
  });
  await flush();
  let resolveStaleClose;
  qlDialog.getAnimations = () => [{
    playState: 'running',
    finished: new Promise((resolve) => { resolveStaleClose = resolve; }),
  }];
  el('btn-ql-close').click();
  // Immediately re-open before stale close animation finishes.
  qlDialog.getAnimations = () => [];
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container'), preventDefault() {} });
  const txtReq2 = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  reply(env, txtReq2.id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'text', meta: txtItem, text: 'second open', truncated: false, lineCount: 1 },
    },
  });
  await flush();
  resolveStaleClose();
  await flush();
  assert.equal(qlDialog.open, true);
  assert.ok(el('ql-body').textContent.includes('second open'), 'stale close animation must not wipe re-opened Quick Look');
  assert.ok(el('ql-meta').children.length > 0);

  // Closing with no active animations clears immediately.
  el('btn-ql-close').click();
  assert.equal(el('ql-body').children.length, 0);
  assert.equal(el('ql-meta').children.length, 0);
});

test('browser Markdown Quick Look parses 4-space nested lists, blocks nested <a> double-trigger, and keeps pipes inside table inline code', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {}, openLinks: {} }, { theme: 'light' });
  await flush();

  const mdItem = { name: 'nested.md', path: 'D:\\docs\\nested.md', isDirectory: false, size: 512, mtimeMs: 2000, ext: '.md' };
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\docs',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'docs', path: 'D:\\docs' }],
      entries: [mdItem],
      totalCount: 1,
      truncated: false,
    },
    roots: [{ label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘' }],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });

  el('list-container').querySelector('.file-row').dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container'), preventDefault() {} });
  const mdReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  reply(env, mdReq.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        meta: mdItem,
        text: [
          '- 一级项',
          '    - 四空格子项一',
          '        1. 八空格有序孙项',
          '    - 四空格子项二',
          '- [x] 二空格任务项',
          '  1. 二空格有序子项',
          '',
          '[外层链接 [内层链接](https://inner.example)](https://outer.example)',
          '[粗体外层 **[粗体内层](https://inner2.example)**](https://outer2.example)',
          '',
          '| 语法 | 说明 | 边界 |',
          '| --- | --- | --- |',
          '| `a | b` | ``c `|` d`` | `\\` |',
          '| lone`tick | a \\| b | plain |',
        ].join('\n'),
        truncated: false,
        lineCount: 14,
        bytesRead: 512,
        nextCursor: null,
      },
    },
  });
  await flush();

  const mdView = el('ql-body').querySelector('.ql-md-view');
  assert.ok(mdView);

  // 1) Both 4-space (and 8-space) nested lists and 2-space nested task sub-lists render properly.
  const nestedUlItems = mdView.querySelectorAll('ul > li > ul > li');
  assert.equal(nestedUlItems.length, 2, '4-space nested list items should render inside child <ul>');
  assert.ok(nestedUlItems[0].textContent.includes('四空格子项一'));
  assert.equal(nestedUlItems[0].querySelector('ol > li')?.textContent, '八空格有序孙项');
  assert.equal(nestedUlItems[1].textContent, '四空格子项二');
  assert.equal(mdView.querySelector('.ql-md-task ol li')?.textContent, '二空格有序子项');

  // 2) Nested links never emit nested <a> elements and stopPropagation prevents bubbling double-trigger.
  const anchors = mdView.querySelectorAll('a.ql-md-link');
  assert.equal(anchors.length, 2, 'nested links must only emit outer <a> anchors');
  for (const a of anchors) {
    assert.equal(a.querySelector('a'), null, 'must never nest <a> inside <a>');
  }
  assert.equal(anchors[0].getAttribute('href'), 'https://outer.example/');
  assert.equal(anchors[0].querySelector('.ql-md-link-plain')?.textContent, '内层链接');
  assert.equal(anchors[1].getAttribute('href'), 'https://outer2.example/');
  assert.equal(anchors[1].querySelector('strong .ql-md-link-plain')?.textContent, '粗体内层');

  let stopped = false;
  let prevented = false;
  anchors[0].dispatch('click', {
    preventDefault() { prevented = true; },
    stopPropagation() { stopped = true; },
  });
  assert.equal(prevented, true);
  assert.equal(stopped, true);
  const openLinks = env.posted.filter((m) => m.method === 'ui/open-link');
  assert.equal(openLinks.length, 1);
  assert.equal(openLinks[0].params.url, 'https://outer.example/');

  // 3) GFM table preserves pipes inside inline code spans without splitting cells.
  const bodyRows = mdView.querySelectorAll('tbody tr');
  assert.equal(bodyRows.length, 2);
  const row1Cells = bodyRows[0].querySelectorAll('td');
  assert.equal(row1Cells.length, 3);
  assert.equal(row1Cells[0].querySelector('code')?.textContent, 'a | b');
  assert.equal(row1Cells[1].querySelector('code')?.textContent, 'c `|` d');
  assert.equal(row1Cells[2].querySelector('code')?.textContent, '\\');

  const row2Cells = bodyRows[1].querySelectorAll('td');
  assert.equal(row2Cells.length, 3);
  assert.equal(row2Cells[0].textContent, 'lone`tick');
  assert.equal(row2Cells[1].textContent, 'a | b');
  assert.equal(row2Cells[2].textContent, 'plain');
});

test('browser large-directory (>80 items) lazy-mounts row-actions, toggles is-multi-select, renames single row in O(1), and restores row-action focus on F5', async () => {
  const env = createPageSandbox(getTarget('browser'));
  answerInitialize(env, { openFile: {}, updateModelContext: {} });
  await flush();

  const makeEntries = () => Array.from({ length: 120 }, (_, i) => {
    const idx = String(i + 1).padStart(3, '0');
    return {
      name: `file-${idx}.txt`,
      path: `D:\\big\\file-${idx}.txt`,
      isDirectory: false,
      size: 100 + i,
      mtimeMs: 1700000000000 + i * 1000,
      ext: '.txt',
      fileUri: `file:///D:/big/file-${idx}.txt`,
    };
  });
  const makePayload = (entries = makeEntries()) => ({
    mode: 'directory',
    listing: {
      currentPath: 'D:\\big',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'big', path: 'D:\\big' }],
      entries,
      totalCount: entries.length,
      truncated: false,
    },
    roots: [{ label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘' }],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [], sortBy: 'name', sortDir: 'asc' },
  });

  emitToolResult(env, makePayload());

  const listEl = env.elements.get('list-container');
  const rows = listEl.querySelectorAll('.file-row');
  assert.equal(rows.length, 120);

  // 1) Initial render mounts .row-actions ONLY on the active first row; all other 119 rows stay unmounted.
  assert.ok(rows[0].querySelector('.row-actions'), 'active first row must eagerly mount .row-actions');
  assert.equal(
    rows[0].querySelectorAll('.row-actions button').every((b) => b.tabIndex === 0),
    true,
    'active first row action buttons must expose Tab stop 0'
  );
  assert.equal(
    listEl.querySelectorAll('.row-actions').length,
    1,
    'directories with >80 items must lazily defer .row-actions on non-active rows'
  );
  assert.equal(rows[49].querySelector('.row-actions'), null);
  assert.equal(listEl.classList.contains('is-multi-select'), false);

  // 2) pointerover on row 50 lazily mounts .row-actions with tabIndex === -1 (preserving single Tab stop).
  rows[49].dispatch('pointerover');
  const row50Actions = rows[49].querySelector('.row-actions');
  assert.ok(row50Actions, 'pointerover on row 50 must lazily mount .row-actions');
  const row50Btns = row50Actions.querySelectorAll('button');
  assert.ok(row50Btns.length > 0);
  assert.equal(
    row50Btns.every((b) => b.tabIndex === -1),
    true,
    'lazily mounted hover .row-actions must keep tabIndex === -1 so single Tab stop is intact'
  );
  assert.equal(
    rows[0].querySelectorAll('.row-actions button').every((b) => b.tabIndex === 0),
    true,
    'active first row must remain the sole Tab stop'
  );

  // 3) Single/multi selection toggles #list-container.is-multi-select; Ctrl+A across 120 items does not mount extra .row-actions.
  rows[10].dispatch('click');
  assert.equal(listEl.classList.contains('is-multi-select'), false);
  assert.ok(rows[10].classList.contains('selected'));
  assert.ok(rows[10].querySelector('.row-actions'), 'single-selected row must mount .row-actions for Tab navigation');
  assert.equal(rows[10].querySelectorAll('.row-actions button').every((b) => b.tabIndex === 0), true);
  assert.equal(rows[0].querySelectorAll('.row-actions button').every((b) => b.tabIndex === -1), true);

  rows[11].dispatch('click', { ctrlKey: true });
  assert.equal(listEl.classList.contains('is-multi-select'), true);
  assert.equal(rows[10].querySelectorAll('.row-actions button').every((b) => b.tabIndex === -1), true);

  const mountedBeforeSelectAll = listEl.querySelectorAll('.row-actions').length;
  env.emitWindowEvent('keydown', { key: 'a', ctrlKey: true, target: listEl, preventDefault() {} });
  assert.equal(listEl.classList.contains('is-multi-select'), true);
  assert.equal(listEl.querySelectorAll('.file-row.selected').length, 120);
  assert.equal(
    listEl.querySelectorAll('.row-actions').length,
    mountedBeforeSelectAll,
    'Ctrl+A across 120 items must not construct .row-actions for untouched rows'
  );

  rows[49].dispatch('click');
  assert.equal(listEl.classList.contains('is-multi-select'), false);

  // 4) F2 inline rename replaces ONLY row 50 in O(1); all other 119 row DOM nodes preserve exact === identity.
  const rowsBeforeRename = listEl.querySelectorAll('.file-row');
  env.emitWindowEvent('keydown', { key: 'F2', preventDefault() {} });
  const renameInput = listEl.querySelector('.inline-rename-input');
  assert.ok(renameInput, 'F2 must open inline rename input on row 50');
  const rowsDuringRename = listEl.querySelectorAll('.file-row');
  assert.equal(rowsDuringRename.length, 120);
  assert.strictEqual(rowsDuringRename[49].querySelector('.inline-rename-input'), renameInput);
  for (let i = 0; i < 120; i += 1) {
    if (i === 49) continue;
    assert.strictEqual(
      rowsDuringRename[i],
      rowsBeforeRename[i],
      `untouched row #${i} must keep exact DOM node identity during F2 inline rename`
    );
  }

  // Cancelling inline rename also replaces ONLY row 50, preserving all other 119 DOM nodes.
  renameInput.dispatch('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(listEl.querySelector('.inline-rename-input'), null);
  const rowsAfterCancel = listEl.querySelectorAll('.file-row');
  assert.equal(rowsAfterCancel.length, 120);
  assert.equal(rowsAfterCancel[49].querySelector('.file-name')?.textContent, 'file-050.txt');
  for (let i = 0; i < 120; i += 1) {
    if (i === 49) continue;
    assert.strictEqual(
      rowsAfterCancel[i],
      rowsBeforeRename[i],
      `untouched row #${i} must keep exact DOM node identity after rename cancel`
    );
  }

  // 5) Focus a .row-actions button on row 50 (while row 0 is active selected row) and press F5 -> focus restores to row 50's matching action button.
  rowsAfterCancel[0].dispatch('click');
  const row50 = rowsAfterCancel[49];
  if (!row50.querySelector('.row-actions')) {
    row50.dispatch('pointerover');
  }
  const openBtn = Array.from(row50.querySelectorAll('.row-actions button')).find(
    (b) => b.dataset.rowAction === 'open'
  );
  assert.ok(openBtn, 'row 50 should expose open action button');
  openBtn.focus();
  assert.strictEqual(env.sandbox.document.activeElement, openBtn);

  env.emitWindowEvent('keydown', { key: 'F5', preventDefault() {} });
  const refreshReq = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  assert.ok(refreshReq);
  reply(env, refreshReq.id, { structuredContent: makePayload() });
  await flush();

  const refreshedRows = listEl.querySelectorAll('.file-row');
  assert.equal(refreshedRows.length, 120);
  const nextOpenBtn = Array.from(refreshedRows[49].querySelectorAll('.row-actions button')).find(
    (b) => b.dataset.rowAction === 'open'
  );
  assert.ok(nextOpenBtn, 'F5 refresh must lazily mount .row-actions on focused row 50 for focus restoration');
  assert.strictEqual(
    env.sandbox.document.activeElement,
    nextOpenBtn,
    'F5 refresh in >80-item list must restore focus precisely to row 50 matching action button'
  );
});

test('browser wide viewport (>=860px) activates split live preview pane with debounce, toggle, splitter resize, close-anim guard, and shortcut isolation', async () => {
  const target = getTarget('browser');
  const env = createPageSandbox(target, { loadScripts: false });
  const ro = installResizeObserver(env);
  const clock = installManualTimers(env);
  for (const rel of target.sharedScripts) env.loadScript(rel);
  env.loadScriptsTogether(target.pageScripts);

  const el = (id) => env.elements.get(id);
  const appEl = el('app');
  const previewPane = el('preview-pane');
  const previewEmpty = el('preview-pane-empty');
  const splitter = el('preview-splitter');
  const qlDialog = el('quick-look-dialog');
  const qlSurface = el('ql-surface');
  const btnTogglePane = el('btn-toggle-preview-pane');
  const btnQlClose = el('btn-ql-close');

  // Narrow viewport (<860px) starts in modal Quick Look mode.
  appEl.clientWidth = 420;
  answerInitialize(env, { updateModelContext: {}, message: {} }, { theme: 'light' });
  await flush();

  const itemA = { name: 'a.txt', path: 'D:\\repo\\a.txt', isDirectory: false, size: 16, mtimeMs: 1000, ext: '.txt' };
  const itemB = { name: 'b.txt', path: 'D:\\repo\\b.txt', isDirectory: false, size: 24, mtimeMs: 2000, ext: '.txt' };
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries: [itemA, itemB],
      totalCount: 2,
      truncated: false,
    },
    roots: [{ label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘' }],
    prefs: {
      showHidden: false,
      folderDoubleClick: 'enter',
      pinnedPaths: [],
      browserViewMode: 'list',
      previewPaneOpen: true,
      previewPaneWidth: 380,
    },
  });
  await flush();

  assert.equal(btnTogglePane.style.display, 'none');
  assert.equal(previewPane.style.display, 'none');
  assert.strictEqual(qlSurface.parentElement, qlDialog);

  // 1) Widen to >=860px -> auto-activates split preview pane, moves #ql-surface into #preview-pane, hides #btn-ql-close.
  let moveBeforeCalls = 0;
  const origMoveBefore = previewPane.moveBefore.bind(previewPane);
  previewPane.moveBefore = (node, ref) => {
    moveBeforeCalls += 1;
    return origMoveBefore(node, ref);
  };
  appEl.clientWidth = 1040;
  ro.trigger(appEl);

  assert.equal(moveBeforeCalls, 1, 'migrating #ql-surface into #preview-pane should prefer moveBefore');
  assert.equal(appEl.classList.contains('is-split-preview'), true);
  assert.equal(btnTogglePane.style.display, 'inline-flex');
  assert.equal(btnTogglePane.getAttribute('aria-pressed'), 'true');
  assert.equal(previewPane.style.display, 'flex');
  assert.equal(splitter.style.display, 'flex');
  assert.strictEqual(qlSurface.parentElement, previewPane);
  assert.equal(qlDialog.contains(qlSurface), false);
  assert.equal(btnQlClose.style.display, 'none');
  assert.equal(previewEmpty.style.display, 'flex');
  assert.equal(qlSurface.style.display, 'none');

  // 2) Selecting rows debounces split preview refresh by 120ms (rapid click A -> B only requests B).
  const rows = el('list-container').querySelectorAll('.file-row');
  rows[0].dispatch('click');
  assert.equal(env.posted.filter((m) => m.params?.name === 'preview_file_content').length, 0);
  const timerA = clock.active().find((t) => t.ms === 120);
  assert.ok(timerA, 'selection in split mode must schedule 120ms debounce timer');

  rows[1].dispatch('click');
  assert.equal(timerA.cleared, true, 'changing selection must cancel prior split-preview debounce timer');
  clock.runNext((t) => t.ms === 120);

  const prevCalls1 = env.posted.filter((m) => m.params?.name === 'preview_file_content');
  assert.equal(prevCalls1.length, 1);
  assert.equal(prevCalls1[0].params.arguments.path, itemB.path);
  assert.equal(qlDialog.open, false, 'split preview must not open modal quick-look-dialog');
  assert.equal(previewEmpty.style.display, 'none');
  assert.equal(qlSurface.style.display, 'flex');

  reply(env, prevCalls1[0].id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'text', meta: itemB, text: 'hello split preview\nsecond line', truncated: false, lineCount: 2 },
    },
  });
  await flush();
  assert.ok(el('ql-body').textContent.includes('hello split preview'));

  // 3) Ctrl+F focuses #search-input when list is focused, and .ql-find-input when preview pane is focused.
  el('list-container').focus();
  env.emitWindowEvent('keydown', { key: 'f', ctrlKey: true, target: el('list-container') });
  assert.strictEqual(env.sandbox.document.activeElement, el('search-input'));

  previewPane.focus();
  env.emitWindowEvent('keydown', { key: 'f', ctrlKey: true, target: previewPane });
  const findInput = el('ql-body').querySelector('.ql-find-input');
  assert.ok(findInput);
  assert.strictEqual(env.sandbox.document.activeElement, findInput);

  // 4) Shortcut isolation inside #preview-pane: Alt+ArrowUp steps preview item (NOT parent directory); Delete/F2/Enter are skipped.
  previewPane.focus();
  const listDirCountBefore = env.posted.filter((m) => m.params?.name === 'list_directory').length;
  env.emitWindowEvent('keydown', { key: 'ArrowUp', altKey: true, target: previewPane });
  assert.equal(
    env.posted.filter((m) => m.params?.name === 'list_directory').length,
    listDirCountBefore,
    'Alt+ArrowUp inside preview pane must not navigate to parent directory'
  );
  const prevStepReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  assert.equal(prevStepReq.params.arguments.path, itemA.path, 'Alt+ArrowUp inside preview pane should step to previous item');
  reply(env, prevStepReq.id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'text', meta: itemA, text: 'file A body', truncated: false, lineCount: 1 },
    },
  });
  await flush();

  env.emitWindowEvent('keydown', { key: 'Delete', target: previewPane });
  assert.equal(el('action-dialog').open, false, 'Delete inside preview pane must not open trash confirm dialog');
  env.emitWindowEvent('keydown', { key: 'F2', target: previewPane });
  assert.equal(el('list-container').querySelector('.inline-rename-input'), null, 'F2 inside preview pane must not start rename');

  // 5) Splitter pointer drag & keyboard ArrowLeft/ArrowRight update --preview-pane-width and persist previewPaneWidth.
  splitter.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 600 });
  splitter.dispatch('pointermove', { pointerId: 1, clientX: 520 });
  assert.equal(appEl.style.getPropertyValue('--preview-pane-width'), '460px');
  splitter.dispatch('pointerup', { pointerId: 1, clientX: 520 });
  const widthReq1 = env.posted.filter((m) => m.params?.name === 'update_browser_prefs').at(-1);
  assert.deepEqual({ ...widthReq1.params.arguments }, { previewPaneWidth: 460 });
  reply(env, widthReq1.id, { structuredContent: { prefs: { previewPaneWidth: 460 } } });
  await flush();

  splitter.dispatch('keydown', { key: 'ArrowLeft' });
  assert.equal(appEl.style.getPropertyValue('--preview-pane-width'), '480px');
  const widthReq2 = env.posted.filter((m) => m.params?.name === 'update_browser_prefs').at(-1);
  assert.deepEqual({ ...widthReq2.params.arguments }, { previewPaneWidth: 480 });
  reply(env, widthReq2.id, { structuredContent: { prefs: { previewPaneWidth: 480 } } });
  await flush();

  // 6) Clicking #btn-toggle-preview-pane collapses split pane and persists previewPaneOpen: false.
  btnTogglePane.click();
  assert.equal(previewPane.style.display, 'none');
  assert.equal(splitter.style.display, 'none');
  assert.strictEqual(qlSurface.parentElement, qlDialog);
  assert.equal(btnQlClose.style.display, '');
  const toggleReq1 = env.posted.filter((m) => m.params?.name === 'update_browser_prefs').at(-1);
  assert.deepEqual({ ...toggleReq1.params.arguments }, { previewPaneOpen: false });
  reply(env, toggleReq1.id, { structuredContent: { prefs: { previewPaneOpen: false } } });
  await flush();

  // 7) Narrow close animation settling AFTER widening into split pane must NOT wipe live split preview DOM.
  appEl.clientWidth = 420;
  env.emitWindowEvent('resize');
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries: [itemA, itemB],
      totalCount: 2,
      truncated: false,
    },
    roots: [],
    prefs: { previewPaneOpen: true, previewPaneWidth: 380 },
  });
  await flush();

  const narrowRows = el('list-container').querySelectorAll('.file-row');
  narrowRows[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container') });
  const modalReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  reply(env, modalReq.id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'text', meta: itemA, text: 'modal body', truncated: false, lineCount: 1 },
    },
  });
  await flush();

  let resolveCloseAnim;
  qlDialog.getAnimations = () => [{
    playState: 'running',
    finished: new Promise((resolve) => { resolveCloseAnim = resolve; }),
  }];
  btnQlClose.click();
  assert.equal(qlDialog.open, false);

  // Widen while narrow close animation is still running.
  appEl.clientWidth = 1040;
  env.emitWindowEvent('resize');
  clock.runNext((t) => t.ms === 120);
  const splitAfterAnimReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  reply(env, splitAfterAnimReq.id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'text', meta: itemA, text: 'live split body survives close anim', truncated: false, lineCount: 1 },
    },
  });
  await flush();

  resolveCloseAnim();
  await flush();
  assert.ok(el('ql-body').textContent.includes('live split body survives close anim'));
  assert.ok(el('ql-meta').children.length > 0);

  // 8) Real Chromium async dialog.close() ('close' fires on next macrotask) during narrow->wide migration
  //    MUST NOT wipe migrated split-pane quickLookItem or controls.
  appEl.clientWidth = 420;
  env.emitWindowEvent('resize');
  const origClose = qlDialog.close.bind(qlDialog);
  let fireAsyncClose = null;
  qlDialog.close = () => {
    if (!qlDialog.open) return;
    qlDialog.open = false;
    qlDialog.removeAttribute('open');
    fireAsyncClose = () => qlDialog.dispatch('close');
  };
  el('list-container').querySelectorAll('.file-row')[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container') });
  const asyncModalReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  reply(env, asyncModalReq.id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'text', meta: itemA, text: 'migrated content', truncated: false, lineCount: 1 },
    },
  });
  await flush();
  assert.equal(qlDialog.open, true);

  appEl.clientWidth = 1040;
  env.emitWindowEvent('resize');
  assert.equal(typeof fireAsyncClose, 'function', 'widening must close open modal dialog');
  // Fire deferred Chromium 'close' event AFTER syncSplitPreviewLayout() returned.
  fireAsyncClose();
  await flush();
  assert.ok(el('ql-body').textContent.includes('migrated content'));
  // Footer action still works because state.quickLookItem was NOT cleared by async close!
  const revealBefore = env.posted.filter((m) => m.params?.name === 'reveal_in_explorer').length;
  el('btn-ql-reveal').click();
  const revealAfter = env.posted.filter((m) => m.params?.name === 'reveal_in_explorer').slice(revealBefore);
  assert.equal(revealAfter.length, 1);
  assert.equal(revealAfter[0].params.arguments.path, itemA.path);
  qlDialog.close = origClose;

  // 9) Splitter drag interrupted by lostpointercapture or narrowing <860px must clear .is-resizing-pane.
  splitter.dispatch('pointerdown', { button: 0, pointerId: 7, clientX: 600 });
  assert.equal(appEl.classList.contains('is-resizing-pane'), true);
  splitter.dispatch('lostpointercapture', { pointerId: 7 });
  assert.equal(appEl.classList.contains('is-resizing-pane'), false);
  assert.equal(splitter.classList.contains('is-dragging'), false);

  splitter.dispatch('pointerdown', { button: 0, pointerId: 8, clientX: 600 });
  assert.equal(appEl.classList.contains('is-resizing-pane'), true);
  appEl.clientWidth = 500;
  env.emitWindowEvent('resize');
  assert.equal(appEl.classList.contains('is-resizing-pane'), false);
  assert.equal(splitter.classList.contains('is-dragging'), false);
});

test('browser thumbnail grid view persists mode, lazy-loads cached thumbs via IntersectionObserver, preserves grid on F2 rename, exits on artifacts, and navigates 2D with arrows', async () => {
  const target = getTarget('browser');
  const env = createPageSandbox(target, { loadScripts: false });
  const io = installIntersectionObserver(env);
  for (const rel of target.sharedScripts) env.loadScript(rel);
  env.loadScriptsTogether(target.pageScripts);

  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} }, { theme: 'light' });
  await flush();

  const entries = [
    { name: 'img-1.png', path: 'D:\\pics\\img-1.png', isDirectory: false, size: 1024, mtimeMs: 1001, ext: '.png' },
    { name: 'img-2.jpg', path: 'D:\\pics\\img-2.jpg', isDirectory: false, size: 2048, mtimeMs: 1002, ext: '.jpg' },
    { name: 'notes.txt', path: 'D:\\pics\\notes.txt', isDirectory: false, size: 120, mtimeMs: 1003, ext: '.txt' },
    { name: 'img-3.webp', path: 'D:\\pics\\img-3.webp', isDirectory: false, size: 3072, mtimeMs: 1004, ext: '.webp' },
    { name: 'sub', path: 'D:\\pics\\sub', isDirectory: true, size: 0, mtimeMs: 1005, ext: '' },
    { name: 'img-4.png', path: 'D:\\pics\\img-4.png', isDirectory: false, size: 4096, mtimeMs: 1006, ext: '.png' },
  ];
  const makeDirPayload = () => ({
    mode: 'directory',
    listing: {
      currentPath: 'D:\\pics',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'pics', path: 'D:\\pics' }],
      entries,
      totalCount: entries.length,
      truncated: false,
    },
    roots: [{ label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘' }],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [], browserViewMode: 'list' },
  });

  emitToolResult(env, makeDirPayload());
  await flush();

  const listEl = el('list-container');
  const btnViewMode = el('btn-view-mode');
  assert.equal(btnViewMode.style.display, 'inline-flex');
  assert.equal(btnViewMode.dataset.icon, 'grid');
  assert.equal(listEl.classList.contains('is-grid-view'), false);

  // 1) Toggle to grid view -> persists browserViewMode: 'grid' and observes image thumbs lazily.
  btnViewMode.click();
  assert.equal(listEl.classList.contains('is-grid-view'), true);
  assert.equal(btnViewMode.dataset.icon, 'list');
  assert.equal(btnViewMode.getAttribute('aria-pressed'), 'true');
  const prefReq = env.posted.filter((m) => m.params?.name === 'update_browser_prefs').at(-1);
  assert.deepEqual({ ...prefReq.params.arguments }, { browserViewMode: 'grid' });
  reply(env, prefReq.id, { structuredContent: { prefs: { browserViewMode: 'grid' } } });
  await flush();

  const thumbImgs = listEl.querySelectorAll('.grid-thumb-img');
  assert.equal(thumbImgs.length, 4, 'only image entries should render .grid-thumb-img');
  assert.equal(env.posted.filter((m) => m.params?.name === 'get_image_preview').length, 0);

  // Trigger intersection for first image -> requests get_image_preview(maxDim: 220) and caches result.
  io.trigger(thumbImgs[0], true);
  const thumbReq1 = env.posted.filter((m) => m.params?.name === 'get_image_preview');
  assert.equal(thumbReq1.length, 1);
  assert.deepEqual({ ...thumbReq1[0].params.arguments }, { path: 'D:\\pics\\img-1.png', maxDim: 220 });
  reply(env, thumbReq1[0].id, { structuredContent: { dataUrl: 'data:image/png;base64,AAA=' } });
  await flush();
  assert.equal(thumbImgs[0].getAttribute('src'), 'data:image/png;base64,AAA=');
  assert.equal(thumbImgs[0].classList.contains('is-loaded'), true);
  assert.equal(thumbImgs[0].parentElement.classList.contains('has-thumb'), true);

  // 2) F2 inline rename in grid view preserves .grid-thumb-box structure and restores cached thumbnail on Escape.
  const gridRows = listEl.querySelectorAll('.file-row');
  gridRows[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: 'F2' });
  const renameRow = listEl.querySelectorAll('.file-row')[0];
  assert.ok(renameRow.querySelector('.grid-thumb-box'), 'F2 rename in grid mode must preserve .grid-thumb-box');
  assert.ok(renameRow.querySelector('.inline-rename-input'));
  renameRow.querySelector('.inline-rename-input').dispatch('keydown', { key: 'Escape' });
  const restoredImg = listEl.querySelectorAll('.file-row')[0].querySelector('.grid-thumb-img');
  assert.equal(restoredImg.getAttribute('src'), 'data:image/png;base64,AAA=', 'cached thumbnail should render immediately without refetch');
  assert.equal(env.posted.filter((m) => m.params?.name === 'get_image_preview').length, 1);

  // 3) 2D grid keyboard navigation (3 columns via offsetTop) + safe fallback to 1 column when all offsetTop === 0 + Alt+ArrowLeft untouched.
  const navRows = listEl.querySelectorAll('.file-row');
  for (let i = 0; i < navRows.length; i += 1) {
    navRows[i].offsetTop = i < 3 ? 0 : 160;
  }
  navRows[0].dispatch('click');
  listEl.focus();
  env.emitWindowEvent('keydown', { key: 'ArrowRight', target: listEl });
  assert.equal(listEl.querySelector('.file-row.selected')?.dataset.path, 'D:\\pics\\img-2.jpg');
  env.emitWindowEvent('keydown', { key: 'ArrowDown', target: listEl });
  assert.equal(listEl.querySelector('.file-row.selected')?.dataset.path, 'D:\\pics\\sub');
  env.emitWindowEvent('keydown', { key: 'ArrowLeft', target: listEl });
  assert.equal(listEl.querySelector('.file-row.selected')?.dataset.path, 'D:\\pics\\img-3.webp');
  env.emitWindowEvent('keydown', { key: 'ArrowUp', target: listEl });
  assert.equal(listEl.querySelector('.file-row.selected')?.dataset.path, 'D:\\pics\\img-1.png');

  // When all rows have offsetTop === 0 (headless sandbox fallback), ArrowDown falls back to step 1.
  for (const r of navRows) r.offsetTop = 0;
  env.emitWindowEvent('keydown', { key: 'ArrowDown', target: listEl });
  assert.equal(listEl.querySelector('.file-row.selected')?.dataset.path, 'D:\\pics\\img-2.jpg');

  // 4) Switching to artifacts mode MUST exit grid view and disconnect IntersectionObserver.
  const activeObserverBeforeArt = io.instances.at(-1);
  assert.equal(activeObserverBeforeArt.disconnected, false);
  el('tab-artifacts').click();
  const artReq = env.posted.filter((m) => m.params?.name === 'get_recent_artifacts').at(-1);
  reply(env, artReq.id, {
    structuredContent: {
      mode: 'artifacts',
      artifacts: {
        items: [{ name: 'plan.md', path: 'C:\\brain\\c1\\plan.md', conversationId: 'c1', relativePath: 'plan.md', isDirectory: false, size: 80, mtimeMs: 99 }],
      },
      roots: [],
    },
  });
  await flush();
  assert.equal(listEl.classList.contains('is-grid-view'), false, 'artifacts mode must exit grid view');
  assert.equal(btnViewMode.style.display, 'none');
  assert.equal(activeObserverBeforeArt.disconnected, true, 'switching mode must disconnect grid IntersectionObserver');
});

test('browser Quick Look supports wrap toggle, capped 1000-mark text find, image 1:1 setMaxScale, and batch #btn-batch-chat', async () => {
  const target = getTarget('browser');
  const env = createPageSandbox(target, { loadScripts: false });
  for (const rel of target.sharedScripts) env.loadScript(rel);

  const maxScaleCalls = [];
  const origAttachZoom = env.sandbox.window.WinExplorerZoomPan.attachZoomPanSurface;
  env.sandbox.window.WinExplorerZoomPan.attachZoomPanSurface = (vp, content, opts) => {
    const ctrl = origAttachZoom(vp, content, opts);
    const origSetMaxScale = ctrl.setMaxScale;
    ctrl.setMaxScale = (nextMax) => {
      maxScaleCalls.push(nextMax);
      if (typeof origSetMaxScale === 'function') return origSetMaxScale(nextMax);
    };
    return ctrl;
  };

  const batchChatCalls = [];
  const origCreateActions = env.sandbox.window.WinExplorerActions.createActions;
  env.sandbox.window.WinExplorerActions.createActions = (opts) => {
    const api = origCreateActions(opts);
    const origMany = api.startNewConversationMany;
    api.startNewConversationMany = (items, triggerEl, sourceLabel) => {
      batchChatCalls.push({ count: items.length, paths: items.map((it) => it.path), triggerId: triggerEl?.id, sourceLabel });
      if (typeof origMany === 'function') return origMany(items, triggerEl, sourceLabel);
    };
    return api;
  };

  env.loadScriptsTogether(target.pageScripts);

  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {}, message: {} }, { theme: 'light' });
  await flush();

  const txtItem = { name: 'many.txt', path: 'D:\\repo\\many.txt', isDirectory: false, size: 5000, mtimeMs: 1000, ext: '.txt' };
  const imgItem = { name: 'hi-res.png', path: 'D:\\repo\\hi-res.png', isDirectory: false, size: 900000, mtimeMs: 2000, ext: '.png' };
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries: [txtItem, imgItem],
      totalCount: 2,
      truncated: false,
    },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  await flush();

  const rows = el('list-container').querySelectorAll('.file-row');

  // 1) Quick Look text wrap toggle + in-page find with 1000 <mark> cap & intact copy of original text.
  const hugeText = Array.from({ length: 1200 }, (_, i) => `ab-${i}`).join(' ');
  rows[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container') });
  const txtReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  reply(env, txtReq.id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'text', meta: txtItem, text: hugeText, truncated: false, lineCount: 1 },
    },
  });
  await flush();

  const wrapBtn = el('ql-body').querySelector('.ql-wrap-btn');
  const codePre = el('ql-body').querySelector('.ql-code');
  assert.ok(wrapBtn && codePre);
  assert.equal(wrapBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(codePre.classList.contains('is-nowrap'), false);
  wrapBtn.click();
  assert.equal(wrapBtn.getAttribute('aria-pressed'), 'false');
  assert.equal(codePre.classList.contains('is-nowrap'), true);

  const findInput = el('ql-body').querySelector('.ql-find-input');
  const findCount = el('ql-body').querySelector('.ql-find-count');
  const findNext = el('ql-body').querySelector('.ql-find-next');
  findInput.value = 'ab';
  findInput.dispatch('input');
  const marks = el('ql-body').querySelectorAll('mark.ql-find-hit');
  assert.equal(marks.length, 1000, 'in-page find must hard-cap rendered <mark> elements at 1000');
  assert.equal(marks[0].classList.contains('is-current'), true);
  assert.equal(findCount.textContent, '1/1000+');

  findNext.click();
  assert.equal(marks[0].classList.contains('is-current'), false);
  assert.equal(marks[1].classList.contains('is-current'), true);
  assert.equal(findCount.textContent, '2/1000+');

  // Copy button must copy verbatim full raw text (all 1200 items, zero corruption from <mark> nodes).
  let copiedText = '';
  env.sandbox.navigator.clipboard = {
    writeText: async (text) => { copiedText = text; },
  };
  el('ql-body').querySelector('.ql-text-copy').click();
  await flush();
  assert.equal(copiedText, hugeText);

  // Clearing find query restores plain text node with zero <mark> nodes.
  findInput.value = '';
  findInput.dispatch('input');
  assert.equal(el('ql-body').querySelectorAll('mark.ql-find-hit').length, 0);
  assert.equal(codePre.textContent, hugeText);
  el('btn-ql-close').click();

  // 2) Image preview load computes natScale and unlocks 1:1 maxScale via setMaxScale(clamped 4..12).
  rows[1].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container') });
  const imgReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  reply(env, imgReq.id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'image', meta: imgItem, dataUrl: 'data:image/png;base64,BBB=', width: 3200, height: 1800 },
    },
  });
  await flush();
  const qlImg = el('ql-body').querySelector('img.ql-img');
  qlImg.clientWidth = 400;
  qlImg.clientHeight = 300;
  qlImg.naturalWidth = 3200;
  qlImg.naturalHeight = 1800;
  qlImg.dispatch('load');
  assert.equal(maxScaleCalls.at(-1), 8, '3200x1800 image in 400x300 box should call setMaxScale(8)');
  el('btn-ql-close').click();

  // 3) Batch bar #btn-batch-chat displays when >=2 items selected & host supports message, invoking startNewConversationMany.
  rows[0].dispatch('click');
  rows[1].dispatch('click', { ctrlKey: true });
  const btnBatchChat = el('btn-batch-chat');
  assert.equal(btnBatchChat.style.display, 'inline-flex');
  btnBatchChat.click();
  assert.equal(batchChatCalls.length, 1);
  assert.deepEqual(batchChatCalls[0], {
    count: 2,
    paths: [txtItem.path, imgItem.path],
    triggerId: 'btn-batch-chat',
    sourceLabel: '文件浏览器',
  });
});

test('browser regressions: null previewPaneWidth fallback, split-pane focus recovery, and Turkish dotted-I in-page find', async () => {
  const target = getTarget('browser');
  const env = createPageSandbox(target, { loadScripts: false });
  const ro = installResizeObserver(env);
  installManualTimers(env);
  for (const rel of target.sharedScripts) env.loadScript(rel);
  env.loadScriptsTogether(target.pageScripts);

  const el = (id) => env.elements.get(id);
  const appEl = el('app');
  const previewPane = el('preview-pane');
  const btnNext = el('btn-ql-next');

  appEl.clientWidth = 1040;
  answerInitialize(env, { updateModelContext: {}, message: {} }, { theme: 'light' });
  await flush();

  const itemA = { name: 'a.txt', path: 'D:\\repo\\a.txt', isDirectory: false, size: 16, mtimeMs: 1000, ext: '.txt' };
  const itemB = { name: 'b.txt', path: 'D:\\repo\\b.txt', isDirectory: false, size: 24, mtimeMs: 2000, ext: '.txt' };
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries: [itemA, itemB],
      totalCount: 2,
      truncated: false,
    },
    roots: [{ label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘' }],
    prefs: {
      showHidden: false,
      folderDoubleClick: 'enter',
      pinnedPaths: [],
      browserViewMode: 'list',
      previewPaneOpen: true,
      previewPaneWidth: null,
    },
  });
  ro.trigger(appEl);
  await flush();

  // 1) null previewPaneWidth must fall back to default 380px rather than clamping Number(null)=0 to 260px.
  assert.equal(appEl.style.getPropertyValue('--preview-pane-width'), '380px');

  // 2) Focus inside #preview-pane (#btn-ql-next) that becomes disabled at boundary must recover to #preview-pane.
  const rows = el('list-container').querySelectorAll('.file-row');
  rows[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container') });
  const reqA = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  reply(env, reqA.id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'text', meta: itemA, text: 'İstanbul foo BAR', truncated: false, byteLength: 17 },
    },
  });
  await flush();

  // 3) Quick Look find with case-expanding 'İ' (U+0130) must slice original text accurately with zero offset drift.
  const findInput = el('ql-body').querySelector('.ql-find-input');
  findInput.value = 'foo';
  findInput.dispatch('input');
  const marks = el('ql-body').querySelectorAll('mark.ql-find-hit');
  assert.equal(marks.length, 1);
  assert.equal(marks[0].textContent, 'foo');

  btnNext.focus();
  assert.strictEqual(env.sandbox.document.activeElement, btnNext);
  // Simulate browser dropping focus to body when focused button transitions to disabled.
  let nextDisabled = Boolean(btnNext.disabled);
  Object.defineProperty(btnNext, 'disabled', {
    configurable: true,
    get() { return nextDisabled; },
    set(val) {
      nextDisabled = Boolean(val);
      if (nextDisabled && env.sandbox.document.activeElement === btnNext) {
        env.sandbox.document.activeElement = env.sandbox.document.body;
      }
    },
  });
  btnNext.click();
  assert.equal(btnNext.disabled, true);
  assert.strictEqual(
    env.sandbox.document.activeElement,
    previewPane,
    'focus lost inside split #preview-pane must recover to #preview-pane'
  );
});

test('browser Batch 3A: Quick Look tail/encoding/line-numbers, Markdown anchor & local images, and semantic artifacts grouping', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {}, message: {} }, { theme: 'dark' });
  await flush();

  const logItem = { name: 'server.log', path: 'D:\\repo\\server.log', isDirectory: false, size: 409600, mtimeMs: 3000, ext: '.log' };
  const mdItem = { name: 'README.md', path: 'D:\\repo\\docs\\README.md', isDirectory: false, size: 1200, mtimeMs: 2000, ext: '.md' };
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries: [logItem, mdItem],
      totalCount: 2,
      truncated: false,
    },
    roots: [{ label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘' }],
  });
  await flush();

  // 1) Quick Look text: tail button, encoding selector, line numbers + find + verbatim copy.
  const rows = el('list-container').querySelectorAll('.file-row');
  rows[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container') });
  const initPreviewReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  reply(env, initPreviewReq.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        meta: logItem,
        text: 'alpha line\nbeta target\ngamma line',
        mode: 'head',
        encoding: 'utf-8',
        truncated: true,
        lineCount: 3,
        bytesRead: 131072,
        nextCursor: '131072:utf-8:tok1',
      },
    },
  });
  await flush();

  // Line numbers toggle renders .ql-code-line[data-ln] and coexists with find <mark> & verbatim copy.
  const lineBtn = el('ql-body').querySelector('.ql-linenum-btn');
  lineBtn.click();
  assert.equal(lineBtn.getAttribute('aria-pressed'), 'true');
  const codeLines = el('ql-body').querySelectorAll('.ql-code-line');
  assert.equal(codeLines.length, 3);
  assert.deepEqual(codeLines.map((n) => n.dataset.ln), ['1', '2', '3']);

  const findInput = el('ql-body').querySelector('.ql-find-input');
  findInput.value = 'target';
  findInput.dispatch('input');
  assert.equal(el('ql-body').querySelectorAll('mark.ql-find-hit').length, 1);

  let copied = '';
  env.sandbox.navigator.clipboard = { writeText: async (text) => { copied = text; } };
  el('ql-body').querySelector('.ql-text-copy').click();
  await flush();
  assert.equal(copied, 'alpha line\nbeta target\ngamma line');

  // Clicking "跳至末尾" sends mode: 'tail' and switches toolbar to "从头查看" with ~ relative line numbers.
  el('ql-body').querySelector('.ql-text-tail').click();
  const tailReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  assert.equal(tailReq.params.arguments.mode, 'tail');
  reply(env, tailReq.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        meta: logItem,
        text: 'tail line 1\ntail line 2',
        mode: 'tail',
        encoding: 'utf-8',
        truncated: false,
        truncatedStart: true,
        startByte: 278528,
        lineCount: 2,
        bytesRead: 131072,
        nextCursor: null,
      },
    },
  });
  await flush();
  assert.ok(el('ql-body').querySelector('.ql-text-head'), 'tail view must render 从头查看 button');
  assert.deepEqual(
    el('ql-body').querySelectorAll('.ql-code-line').map((n) => n.dataset.ln),
    ['~1', '~2']
  );

  // Switching encoding selector sends explicit encoding while staying in tail mode, and rolls back on failure.
  const encSel = el('ql-body').querySelector('.ql-encoding-select');
  encSel.value = 'gb18030';
  encSel.dispatch('change');
  const encReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  assert.equal(encReq.params.arguments.mode, 'tail');
  assert.equal(encReq.params.arguments.encoding, 'gb18030');
  reply(env, encReq.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        meta: logItem,
        text: 'GBK 末尾日志',
        mode: 'tail',
        encoding: 'gb18030',
        truncated: false,
        truncatedStart: true,
        startByte: 278528,
        lineCount: 1,
        bytesRead: 16,
        nextCursor: null,
      },
    },
  });
  await flush();
  const encSelAfter = el('ql-body').querySelector('.ql-encoding-select');
  assert.equal(encSelAfter.value, 'gb18030');
  encSelAfter.value = 'utf-16le';
  encSelAfter.dispatch('change');
  const failEncReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  reply(env, failEncReq.id, { isError: true, content: [{ type: 'text', text: '读取失败' }] });
  await flush();
  assert.equal(encSelAfter.value, 'gb18030', 'failed encoding reload must roll select back to previous value');
  el('btn-ql-close').click();

  // 2) Markdown Quick Look: #heading anchor jump + local relative image lazy load (blocking absolute paths).
  rows[1].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container') });
  const mdReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  const mdBody = [
    '[跳到架构](#架构设计)',
    '',
    '![本地图](../assets/hero.png)',
    '![禁止绝对](C:/Windows/secret.png)',
    '',
    '## 架构设计',
    '内容段',
  ].join('\n');
  reply(env, mdReq.id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'text', meta: mdItem, text: mdBody, mode: 'head', encoding: 'utf-8', truncated: false, lineCount: 7 },
    },
  });
  await flush();

  // Anchor link scrolls matching heading and toggles .is-anchor-target.
  const heading = el('ql-body').querySelector('h2');
  assert.equal(heading.dataset.mdAnchor, '架构设计');
  let scrolled = false;
  heading.scrollIntoView = () => { scrolled = true; };
  el('ql-body').querySelector('a.ql-md-anchor-link').click();
  assert.equal(scrolled, true);
  assert.equal(heading.classList.contains('is-anchor-target'), true);

  // Relative image triggers preview_file_content for resolved D:\repo\assets\hero.png, absolute path does NOT.
  const imgReqs = env.posted.filter((m) => m.params?.name === 'preview_file_content' && m.params?.arguments?.path !== mdItem.path && m.params?.arguments?.path !== logItem.path);
  assert.equal(imgReqs.length, 1);
  assert.equal(imgReqs[0].params.arguments.path, 'D:\\repo\\assets\\hero.png');
  reply(env, imgReqs[0].id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'image', meta: { name: 'hero.png', path: 'D:\\repo\\assets\\hero.png' }, dataUrl: 'data:image/png;base64,AAA=' },
    },
  });
  await flush();
  const loadedMdImg = el('ql-body').querySelector('img.ql-md-img');
  assert.ok(loadedMdImg && loadedMdImg.getAttribute('src') === 'data:image/png;base64,AAA=');
  el('btn-ql-close').click();

  // 3) Artifacts mode: semantic titles, category filter pills, and conversation collapsible groups.
  emitToolResult(env, {
    mode: 'artifacts',
    artifacts: {
      brainDir: 'C:\\brain',
      totalConversations: 2,
      conversations: [
        { id: 'conv-alpha-1111', title: 'Batch 3A 方案', count: 2, latestMtimeMs: 5000 },
        { id: 'conv-beta-2222', title: '截图对比', count: 1, latestMtimeMs: 4000 },
      ],
      items: [
        {
          name: 'plan.md',
          title: 'Batch 3A 方案',
          summary: '大日志 Tail 与语义产出',
          path: 'C:\\brain\\conv-alpha-1111\\plan.md',
          relativePath: 'plan.md',
          conversationId: 'conv-alpha-1111',
          conversationTitle: 'Batch 3A 方案',
          artifactCategory: 'doc',
          ext: '.md',
          size: 512,
          mtimeMs: 5000,
        },
        {
          name: 'notes.md',
          path: 'C:\\brain\\conv-alpha-1111\\scratch\\notes.md',
          relativePath: 'scratch\\notes.md',
          conversationId: 'conv-alpha-1111',
          conversationTitle: 'Batch 3A 方案',
          artifactCategory: 'scratch',
          ext: '.md',
          size: 120,
          mtimeMs: 4500,
        },
        {
          name: 'shot.png',
          path: 'C:\\brain\\conv-beta-2222\\shot.png',
          relativePath: 'shot.png',
          conversationId: 'conv-beta-2222',
          conversationTitle: '截图对比',
          artifactCategory: 'image',
          ext: '.png',
          size: 2048,
          mtimeMs: 4000,
        },
      ],
    },
    roots: [],
  });
  await flush();

  assert.equal(el('artifacts-bar').style.display, 'flex');
  const groupHeaders = el('list-container').querySelectorAll('.artifact-group-header');
  assert.equal(groupHeaders.length, 2);
  assert.equal(groupHeaders[0].querySelector('.artifact-group-title').textContent, 'Batch 3A 方案');
  assert.equal(el('list-container').querySelectorAll('.file-row').length, 3);
  assert.equal(el('list-container').querySelector('.file-row .file-name').textContent, 'Batch 3A 方案');

  // Collapse first conversation group while focused -> hides its 2 rows and preserves focus on the group header.
  groupHeaders[0].focus();
  groupHeaders[0].click();
  assert.equal(el('list-container').querySelectorAll('.file-row').length, 1);
  assert.equal(
    env.sandbox.document.activeElement?.dataset?.convId,
    'conv-alpha-1111',
    'collapsing focused artifact group header must keep focus on the re-rendered header'
  );

  // Filter by 'image' category -> shows only shot.png and updates count badge.
  const imgCatBtn = el('artifacts-cats').querySelector('[data-artifact-cat="image"]');
  imgCatBtn.click();
  assert.equal(el('list-container').querySelectorAll('.file-row').length, 1);
  assert.equal(el('count-text').textContent, '1 / 3 个最近产出');

  // Reset to 'all' and turn off grouping -> flat list restores all 3 rows regardless of collapsed group state.
  el('artifacts-cats').querySelector('[data-artifact-cat="all"]').click();
  el('btn-artifacts-group').click();
  assert.equal(el('list-container').querySelectorAll('.artifact-group-header').length, 0);
  assert.equal(el('list-container').querySelectorAll('.file-row').length, 3);
});

test('Batch 3B browser: binary forced encoding decode, pinned & active artifact sessions, and cross-card target handoff', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} }, { theme: 'light' });
  await flush();

  // 1) Artifacts active badge + user pinning sorts pinned session above active/newer sessions.
  emitToolResult(env, {
    mode: 'artifacts',
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [], pinnedConversationIds: [] },
    artifacts: {
      brainDir: 'C:\\brain',
      activeConversationId: 'conv-active',
      conversations: [
        { id: 'conv-active', title: '活跃会话', latestMtimeMs: 9000 },
        { id: 'conv-older', title: '历史会话', latestMtimeMs: 2000 },
      ],
      items: [
        { name: 'a.md', path: 'C:\\brain\\conv-active\\a.md', conversationId: 'conv-active', conversationTitle: '活跃会话', ext: '.md', size: 10, mtimeMs: 9000 },
        { name: 'b.md', path: 'C:\\brain\\conv-older\\b.md', conversationId: 'conv-older', conversationTitle: '历史会话', ext: '.md', size: 10, mtimeMs: 2000 },
      ],
    },
    roots: [],
  });
  await flush();

  let headers = el('list-container').querySelectorAll('.artifact-group-header');
  assert.equal(headers[0].dataset.convId, 'conv-active');
  assert.ok(headers[0].querySelector('.artifact-group-badge'), 'active session shows 当前 badge');

  // Pin older session -> moves to top and calls update_browser_prefs({ pinConversationId })
  const pinBtns = el('list-container').querySelectorAll('.artifact-group-pin');
  pinBtns[1].click();
  const pinReq = env.posted.findLast((m) => m.params?.name === 'update_browser_prefs');
  assert.equal(pinReq.params.arguments.pinConversationId, 'conv-older');
  reply(env, pinReq.id, { structuredContent: { prefs: { pinnedConversationIds: ['conv-older'] } } });
  await flush();
  headers = el('list-container').querySelectorAll('.artifact-group-header');
  assert.equal(headers[0].dataset.convId, 'conv-older', 'pinned session must sort first');

  // 2) Window focus consumes cross-card target and navigates to directory with highlightPath.
  env.emitWindowEvent('focus', {});
  const consumeReq = env.posted.findLast((m) => m.params?.name === 'consume_browser_target');
  assert.ok(consumeReq);
  reply(env, consumeReq.id, {
    structuredContent: {
      ok: true,
      hasTarget: true,
      target: { mode: 'directory', dirPath: 'D:\\repo', highlightPath: 'D:\\repo\\raw.bin', seq: 3 },
    },
  });
  await flush();
  const listReq = env.posted.findLast((m) => m.params?.name === 'list_directory');
  assert.equal(listReq.params.arguments.path, 'D:\\repo');
  const binItem = { name: 'raw.bin', path: 'D:\\repo\\raw.bin', isDirectory: false, size: 128, mtimeMs: 5000, ext: '.bin' };
  reply(env, listReq.id, {
    structuredContent: {
      mode: 'directory',
      listing: {
        currentPath: 'D:\\repo',
        parentPath: 'D:\\',
        breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
        entries: [binItem],
        totalCount: 1,
        truncated: false,
      },
    },
  });
  await flush();

  // 3) Quick Look binary placeholder with canForceEncoding lets user force-decode with chosen encoding.
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container'), preventDefault() {} });
  const binReq = env.posted.findLast((m) => m.params?.name === 'preview_file_content');
  reply(env, binReq.id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'binary', meta: binItem, reason: '检测到二进制文件', canForceEncoding: true },
    },
  });
  await flush();
  const forceSel = el('ql-body').querySelector('.ql-binary-decode .ql-encoding-select');
  const forceBtn = el('ql-body').querySelector('.ql-force-decode-btn');
  assert.ok(forceSel && forceBtn);
  forceSel.value = 'utf-16le';
  forceBtn.click();
  const forcedReq = env.posted.findLast((m) => m.params?.name === 'preview_file_content');
  assert.equal(forcedReq.params.arguments.encoding, 'utf-16le');
  reply(env, forcedReq.id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'text', meta: binItem, text: 'Decoded UTF16', encoding: 'utf-16le', lineCount: 1, truncated: false },
    },
  });
  await flush();
  assert.ok(el('ql-body').textContent.includes('Decoded UTF16'));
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
