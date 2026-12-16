import test from 'node:test';
import assert from 'node:assert/strict';
import { answerInitialize, createPageSandbox, createTimedPageSandbox, emitToolResult, emitToolResultParams, flush, getTarget, installManualTimers, reply } from './helpers/ui-browser-harness.mjs';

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

test('Batch 3 UX tail: breadcrumb right-click context menu and address-bar datalist path autocomplete', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {}, message: {} }, { theme: 'light' });
  await flush();

  const subDirs = [
    { name: 'src', path: 'D:\\repo\\src', isDirectory: true, exists: true, size: 0, mtimeMs: 1000, ext: '' },
    { name: 'tests', path: 'D:\\repo\\tests', isDirectory: true, exists: true, size: 0, mtimeMs: 1001, ext: '' },
    { name: 'readme.md', path: 'D:\\repo\\readme.md', isDirectory: false, exists: true, size: 42, mtimeMs: 1002, ext: '.md' },
  ];
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [
        { name: 'D:\\', path: 'D:\\' },
        { name: 'repo', path: 'D:\\repo' },
      ],
      entries: subDirs,
      totalCount: 3,
      truncated: false,
    },
    roots: [
      { label: 'C:', path: 'C:\\', category: 'drive', badge: '磁盘' },
      { label: 'repo', path: 'D:\\repo', category: 'pinned', badge: '收藏' },
      { label: 'gone', path: 'D:\\gone-pin', category: 'pinned-invalid', badge: '已失效' },
    ],
    prefs: {
      showHidden: false,
      folderDoubleClick: 'enter',
      pinnedPaths: ['D:\\repo', 'D:\\pinned-extra'],
      recentDirs: ['D:\\recent-a', 'D:\\repo'],
    },
  });
  await flush();

  // 1) Address bar #path-input is wired to #path-suggestions <datalist> with deduplicated directory candidates (<= 40).
  assert.equal(el('path-input').getAttribute('list'), 'path-suggestions');
  const suggestionOpts = el('path-suggestions').querySelectorAll('option');
  const suggestionValues = suggestionOpts.map((opt) => opt.value);
  assert.ok(suggestionValues.includes('D:\\repo\\src'), 'datalist should include current listing subdirectories');
  assert.ok(suggestionValues.includes('D:\\repo\\tests'));
  assert.equal(suggestionValues.includes('D:\\repo\\readme.md'), false, 'datalist must not include non-directory files');
  assert.ok(suggestionValues.includes('C:\\'), 'datalist should include valid quick roots');
  assert.equal(suggestionValues.includes('D:\\gone-pin'), false, 'datalist must exclude invalid pin roots');
  assert.ok(suggestionValues.includes('D:\\pinned-extra'), 'datalist should include pinnedPaths');
  assert.ok(suggestionValues.includes('D:\\recent-a'), 'datalist should include recentDirs');
  assert.equal(
    suggestionValues.filter((v) => v.toLowerCase() === 'd:\\repo').length,
    1,
    'datalist options must deduplicate paths case-insensitively'
  );
  assert.ok(suggestionValues.length <= 40, 'datalist options must be capped at 40');

  // 2) Right-clicking a breadcrumb segment opens folder context menu with standard folder actions.
  const crumbs = el('breadcrumbs').querySelectorAll('.crumb-btn');
  assert.equal(crumbs.length, 2);
  crumbs[1].dispatch('contextmenu', { clientX: 60, clientY: 32, preventDefault() {}, stopPropagation() {} });
  const ctxMenu = el('ctx-menu');
  assert.equal(ctxMenu.classList.contains('open'), true);
  const labels = Array.from(ctxMenu.querySelectorAll('.ctx-menuitem')).map((b) => b.textContent);
  for (const expected of ['打开文件夹', '在此打开终端', '在资源管理器中定位', '复制完整路径', '取消收藏此目录', '查看属性', '新开对话分析此目录']) {
    assert.ok(labels.some((lbl) => lbl.includes(expected)), `breadcrumb context menu must include "${expected}"`);
  }

  // Clicking "在此打开终端" calls open_terminal for the breadcrumb path.
  Array.from(ctxMenu.querySelectorAll('.ctx-menuitem')).find((b) => b.textContent.includes('在此打开终端')).click();
  const termReq = env.posted.findLast((m) => m.params?.name === 'open_terminal');
  assert.equal(termReq?.params?.arguments?.path, 'D:\\repo');
  reply(env, termReq.id, { structuredContent: { ok: true, path: 'D:\\repo' } });
  await flush();

  // Clicking "新开对话分析此目录" sends ui/message for the breadcrumb directory.
  crumbs[0].dispatch('contextmenu', { clientX: 20, clientY: 32, preventDefault() {}, stopPropagation() {} });
  Array.from(ctxMenu.querySelectorAll('.ctx-menuitem')).find((b) => b.textContent.includes('新开对话分析此目录')).click();
  const convReq = env.posted.findLast((m) => m.method === 'ui/message');
  assert.ok(convReq?.params?.content?.[0]?.text?.includes('D:\\'));
  reply(env, convReq.id, { _meta: { 'com.google.antigravity/message': { conversationId: 'conv-crumb-1' } } });
  await flush();

  // Shift+F10 on a focused breadcrumb also opens its context menu.
  crumbs[1].focus();
  env.emitWindowEvent('keydown', { key: 'F10', shiftKey: true, target: crumbs[1], preventDefault() {} });
  assert.equal(ctxMenu.classList.contains('open'), true);
  assert.ok(ctxMenu.textContent.includes('打开文件夹'));
});

test('browser guards pinnedConversationIds against in-flight pref saves, concurrent artifact refreshes, and stale responses (P2-9)', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} }, { theme: 'light' });
  await flush();

  const makeArtifactsPayload = (pinnedConversationIds = [], extraPrefs = {}) => ({
    mode: 'artifacts',
    prefs: {
      showHidden: false,
      folderDoubleClick: 'enter',
      pinnedPaths: [],
      pinnedConversationIds,
      ...extraPrefs,
    },
    artifacts: {
      brainDir: 'C:\\brain',
      activeConversationId: 'conv-active',
      conversations: [
        { id: 'conv-active', title: '活跃会话', latestMtimeMs: 9000 },
        { id: 'conv-older', title: '历史会话', latestMtimeMs: 5000 },
        { id: 'conv-oldest', title: '更早会话', latestMtimeMs: 1000 },
      ],
      items: [
        { name: 'a.md', path: 'C:\\brain\\conv-active\\a.md', conversationId: 'conv-active', conversationTitle: '活跃会话', ext: '.md', size: 10, mtimeMs: 9000 },
        { name: 'b.md', path: 'C:\\brain\\conv-older\\b.md', conversationId: 'conv-older', conversationTitle: '历史会话', ext: '.md', size: 10, mtimeMs: 5000 },
        { name: 'c.md', path: 'C:\\brain\\conv-oldest\\c.md', conversationId: 'conv-oldest', conversationTitle: '更早会话', ext: '.md', size: 10, mtimeMs: 1000 },
      ],
    },
    roots: [],
  });

  emitToolResult(env, makeArtifactsPayload([]));
  await flush();

  const getHeaderOrder = () =>
    el('list-container').querySelectorAll('.artifact-group-header').map((h) => h.dataset.convId);
  assert.deepEqual(getHeaderOrder(), ['conv-active', 'conv-older', 'conv-oldest']);

  // 1) Start a slow artifacts refresh AND a concurrent showHidden pref save BEFORE pinning conv-older.
  el('btn-refresh').click();
  const slowArtifactsReq = env.posted.findLast((m) => m.params?.name === 'get_recent_artifacts');
  assert.ok(slowArtifactsReq);

  const chkHidden = el('chk-hidden');
  chkHidden.checked = true;
  chkHidden.dispatch('change');
  const prefReq = env.posted.findLast((m) => m.params?.name === 'update_browser_prefs');
  assert.equal(prefReq?.params?.arguments?.showHidden, true);

  // Pin conv-older -> optimistic update moves conv-older to top while pin RPC is in-flight.
  const pinBtnOlder = el('list-container').querySelectorAll('.artifact-group-pin')[1];
  pinBtnOlder.click();
  assert.deepEqual(getHeaderOrder(), ['conv-older', 'conv-active', 'conv-oldest']);
  const pinReq1 = env.posted.findLast((m) => m.params?.name === 'update_browser_prefs');
  assert.equal(pinReq1?.params?.arguments?.pinConversationId, 'conv-older');

  // 2) An external tool-result / refresh arriving WHILE pinReq1 is in-flight must NOT clobber pinnedConversationIds.
  emitToolResult(env, makeArtifactsPayload([]));
  await flush();
  assert.deepEqual(
    getHeaderOrder(),
    ['conv-older', 'conv-active', 'conv-oldest'],
    'payload arriving while conversation pin is in-flight must preserve pinnedConversationIds'
  );

  // Queue a second pin (conv-oldest) while pinReq1 is still in-flight -> waits in queue.
  const prefCountBeforeQueue = env.posted.filter((m) => m.params?.name === 'update_browser_prefs').length;
  el('list-container').querySelectorAll('.artifact-group-pin')[2].click();
  assert.equal(
    env.posted.filter((m) => m.params?.name === 'update_browser_prefs').length,
    prefCountBeforeQueue,
    'second conversation pin must wait in enqueuePinMutation queue'
  );

  // Finish pinReq1 -> dispatches queued pinReq2.
  reply(env, pinReq1.id, { structuredContent: { prefs: { pinnedConversationIds: ['conv-older'] } } });
  await flush();
  const pinReq2 = env.posted.findLast((m) => m.params?.name === 'update_browser_prefs');
  assert.equal(pinReq2?.params?.arguments?.pinConversationId, 'conv-oldest');
  reply(env, pinReq2.id, { structuredContent: { prefs: { pinnedConversationIds: ['conv-oldest', 'conv-older'] } } });
  await flush();
  assert.deepEqual(getHeaderOrder(), ['conv-oldest', 'conv-older', 'conv-active']);

  // 3) Stale showHidden pref response arrives AFTER pin mutations finished with old pinnedConversationIds: []
  //    -> must NOT overwrite pinnedConversationIds.
  reply(env, prefReq.id, {
    structuredContent: { prefs: { showHidden: true, pinnedConversationIds: [] } },
  });
  await flush();
  assert.equal(chkHidden.checked, true);
  assert.deepEqual(
    getHeaderOrder(),
    ['conv-oldest', 'conv-older', 'conv-active'],
    'stale persistBrowserPref response must not clobber pinnedConversationIds'
  );

  // 4) Slow get_recent_artifacts started BEFORE pin mutations arrives AFTER pin mutations finished
  //    with stale pinnedConversationIds: [] -> must NOT revert pinnedConversationIds.
  reply(env, slowArtifactsReq.id, { structuredContent: makeArtifactsPayload([]) });
  await flush();
  assert.deepEqual(
    getHeaderOrder(),
    ['conv-oldest', 'conv-older', 'conv-active'],
    'stale get_recent_artifacts response started before pin mutation must not revert pinnedConversationIds'
  );

  // Clicking pin on conv-oldest now must recognize it is still pinned and send unpinConversationId.
  el('list-container').querySelectorAll('.artifact-group-pin')[0].click();
  const unpinReq = env.posted.findLast((m) => m.params?.name === 'update_browser_prefs');
  assert.equal(unpinReq?.params?.arguments?.unpinConversationId, 'conv-oldest');
  reply(env, unpinReq.id, { structuredContent: { prefs: { pinnedConversationIds: ['conv-older'] } } });
  await flush();
  assert.deepEqual(getHeaderOrder(), ['conv-older', 'conv-active', 'conv-oldest']);
});

test('browser panel watches consume_browser_target live while visible, navigates without focus, and pauses when hidden', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env);
  await flush();

  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries: [
        { name: 'old.txt', path: 'D:\\repo\\old.txt', isDirectory: false, size: 10, mtimeMs: 1000, ext: '.txt' },
      ],
      totalCount: 1,
      truncated: false,
    },
    roots: [],
  });
  await flush();

  // 1) Initial connected payload automatically starts a long-poll consume_browser_target watch.
  const watchReq1 = env.posted.findLast((m) => m.params?.name === 'consume_browser_target');
  assert.ok(watchReq1, 'browser panel must start live consume_browser_target watch once payload is ready');
  assert.ok(watchReq1.params.arguments.waitMs > 0, 'live watch must pass waitMs > 0');

  // 2) Replying with a target jumps and highlights immediately WITHOUT focus or visibilitychange.
  reply(env, watchReq1.id, {
    structuredContent: {
      ok: true,
      hasTarget: true,
      target: { mode: 'directory', dirPath: 'D:\\repo\\sub', highlightPath: 'D:\\repo\\sub\\changed.js', seq: 7 },
    },
  });
  await flush();

  const listReq = env.posted.findLast((m) => m.params?.name === 'list_directory');
  assert.ok(listReq, 'live target must trigger list_directory immediately');
  assert.equal(listReq.params.arguments.path, 'D:\\repo\\sub');
  assert.equal(listReq.params.arguments.query, '');
  reply(env, listReq.id, {
    structuredContent: {
      mode: 'directory',
      listing: {
        currentPath: 'D:\\repo\\sub',
        parentPath: 'D:\\repo',
        breadcrumbs: [
          { name: 'D:\\', path: 'D:\\' },
          { name: 'repo', path: 'D:\\repo' },
          { name: 'sub', path: 'D:\\repo\\sub' },
        ],
        entries: [
          { name: 'changed.js', path: 'D:\\repo\\sub\\changed.js', isDirectory: false, size: 42, mtimeMs: 5000, ext: '.js' },
        ],
        totalCount: 1,
        truncated: false,
      },
    },
  });
  await flush();

  const selectedRow = el('list-container').querySelector('.file-row.selected');
  assert.equal(selectedRow?.dataset?.path, 'D:\\repo\\sub\\changed.js');

  // 3) Next watch loop uses updated afterSeq=7; hiding document stops further re-polling until visible again.
  const watchReq2 = env.posted.findLast((m) => m.params?.name === 'consume_browser_target');
  assert.ok(watchReq2 && watchReq2.id !== watchReq1.id);
  assert.equal(watchReq2.params.arguments.afterSeq, 7);

  env.sandbox.document.visibilityState = 'hidden';
  env.emitDocumentEvent('visibilitychange', {});
  const consumeCountBeforeHideReply = env.posted.filter((m) => m.params?.name === 'consume_browser_target').length;
  reply(env, watchReq2.id, { structuredContent: { ok: true, hasTarget: false, target: null } });
  await flush();
  assert.equal(
    env.posted.filter((m) => m.params?.name === 'consume_browser_target').length,
    consumeCountBeforeHideReply,
    'hidden browser panel must not schedule another long-poll'
  );

  // Becoming visible resumes both immediate check and live watch.
  env.sandbox.document.visibilityState = 'visible';
  env.emitDocumentEvent('visibilitychange', {});
  await flush();
  const watchReq3 = env.posted.findLast(
    (m) => m.params?.name === 'consume_browser_target' && (m.params.arguments.waitMs || 0) > 0
  );
  assert.ok(watchReq3 && watchReq3.id !== watchReq2.id, 'becoming visible must resume live target watch');
});
