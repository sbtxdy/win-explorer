import test from 'node:test';
import assert from 'node:assert/strict';
import { answerInitialize, createPageSandbox, createTimedPageSandbox, emitHostContext, emitToolResult, emitToolResultParams, flush, getTarget, installIntersectionObserver, installManualTimers, installResizeObserver, reply } from './helpers/ui-browser-harness.mjs';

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
  env.elements.get('ctx-menu').querySelectorAll('.ctx-item').find((b) => b.children[0].textContent === '引用到对话').click();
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

  // 4) Shortcut behavior inside #preview-pane: Alt+[ steps preview item, Escape returns focus to list, Alt+ArrowUp goes to parent dir; Delete/F2 are skipped.
  previewPane.focus();
  const listDirCountBefore = env.posted.filter((m) => m.params?.name === 'list_directory').length;
  env.emitWindowEvent('keydown', { key: '[', code: 'BracketLeft', altKey: true, target: previewPane });
  assert.equal(
    env.posted.filter((m) => m.params?.name === 'list_directory').length,
    listDirCountBefore,
    'Alt+[ inside preview pane must not navigate to parent directory'
  );
  const prevStepReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  assert.equal(prevStepReq.params.arguments.path, itemA.path, 'Alt+[ inside preview pane should step to previous item');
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

  // Escape inside #preview-pane returns focus to #list-container (H4).
  env.emitWindowEvent('keydown', { key: 'Escape', target: previewPane });
  assert.strictEqual(env.sandbox.document.activeElement, el('list-container'));

  // Alt+ArrowUp inside #preview-pane navigates to parent directory (H5).
  previewPane.focus();
  env.emitWindowEvent('keydown', { key: 'ArrowUp', altKey: true, target: previewPane });
  const parentReq = env.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  assert.equal(parentReq.params.arguments.path, 'D:\\', 'Alt+ArrowUp must always navigate to parent directory');
  reply(env, parentReq.id, { isError: true, content: [{ type: 'text', text: 'cancelled' }] });
  await flush();

  // 5) Splitter pointer drag & debounced keyboard ArrowLeft/ArrowRight update --preview-pane-width and persist previewPaneWidth.
  splitter.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 600 });
  splitter.dispatch('pointermove', { pointerId: 1, clientX: 520 });
  assert.equal(appEl.style.getPropertyValue('--preview-pane-width'), '460px');
  splitter.dispatch('pointerup', { pointerId: 1, clientX: 520 });
  const widthReq1 = env.posted.filter((m) => m.params?.name === 'update_browser_prefs').at(-1);
  assert.deepEqual({ ...widthReq1.params.arguments }, { previewPaneWidth: 460 });
  reply(env, widthReq1.id, { structuredContent: { prefs: { previewPaneWidth: 460 } } });
  await flush();

  const prefSavesBeforeKey = env.posted.filter((m) => m.params?.name === 'update_browser_prefs').length;
  splitter.dispatch('keydown', { key: 'ArrowLeft' });
  assert.equal(appEl.style.getPropertyValue('--preview-pane-width'), '480px');
  assert.equal(
    env.posted.filter((m) => m.params?.name === 'update_browser_prefs').length,
    prefSavesBeforeKey,
    'keyboard splitter resize must debounce pref save by 200ms'
  );
  clock.runNext((t) => t.ms === 200);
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

test('browser regressions: null previewPaneWidth fallback, split-pane focus recovery, and Turkish dotted-I in-page find', async () => {
  const target = getTarget('browser');
  const env = createPageSandbox(target, { loadScripts: false });
  const ro = installResizeObserver(env);
  const clock = installManualTimers(env);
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
  clock.runNext((t) => t.ms === 120);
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

  // 4) H4: Space in wide split mode opens full-size modal Quick Look instead of trapping focus in #preview-pane; closing returns surface to split pane.
  el('list-container').focus();
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container') });
  assert.equal(el('quick-look-dialog').open, true, 'Space in wide split mode must open modal Quick Look');
  assert.strictEqual(el('ql-surface').parentElement, el('quick-look-dialog'));
  el('btn-ql-close').click();
  assert.equal(el('quick-look-dialog').open, false);
  assert.strictEqual(el('ql-surface').parentElement, previewPane, 'closing modal in split mode must restore surface to #preview-pane');
});

test('Batch 3 UX tail: >800 listing load-more pagination appends deduped entries, preserves scroll/selection, and drops stale pages', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} }, { theme: 'light' });
  await flush();

  const page1 = [
    { name: 'item-1.txt', path: 'D:\\huge\\item-1.txt', isDirectory: false, exists: true, size: 10, mtimeMs: 100, ext: '.txt' },
    { name: 'item-2.txt', path: 'D:\\huge\\item-2.txt', isDirectory: false, exists: true, size: 20, mtimeMs: 101, ext: '.txt' },
    { name: 'item-3.txt', path: 'D:\\huge\\item-3.txt', isDirectory: false, exists: true, size: 30, mtimeMs: 102, ext: '.txt' },
  ];
  const page2 = [
    { name: 'item-3.txt', path: 'D:\\huge\\item-3.txt', isDirectory: false, exists: true, size: 30, mtimeMs: 102, ext: '.txt' },
    { name: 'item-4.txt', path: 'D:\\huge\\item-4.txt', isDirectory: false, exists: true, size: 40, mtimeMs: 103, ext: '.txt' },
    { name: 'item-5.txt', path: 'D:\\huge\\item-5.txt', isDirectory: false, exists: true, size: 50, mtimeMs: 104, ext: '.txt' },
  ];

  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\huge',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'huge', path: 'D:\\huge' }],
      entries: page1,
      totalCount: 5,
      truncated: true,
      hasMore: true,
      offset: 0,
      limit: 800,
    },
    roots: [{ label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘' }],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  await flush();

  const listEl = el('list-container');
  const moreBtn = listEl.querySelector('.list-load-more-btn');
  assert.ok(moreBtn, 'truncated listing must render load-more button');
  assert.equal(moreBtn.textContent, '加载更多（已显示 3 / 5 项）');

  // Preserve scrollTop & selection across pagination append.
  listEl.querySelectorAll('.file-row')[1].dispatch('click');
  listEl.scrollTop = 180;

  // Duplicate clicks while in flight issue only ONE list_directory request with offset=3, limit=800.
  const listCountBefore = env.posted.filter((m) => m.params?.name === 'list_directory').length;
  moreBtn.focus();
  moreBtn.click();
  moreBtn.click();
  const loadMoreReqs = env.posted.filter((m) => m.params?.name === 'list_directory').slice(listCountBefore);
  assert.equal(loadMoreReqs.length, 1, 'concurrent load-more clicks must be deduplicated');
  assert.equal(loadMoreReqs[0].params.arguments.path, 'D:\\huge');
  assert.equal(loadMoreReqs[0].params.arguments.offset, 3);
  assert.equal(loadMoreReqs[0].params.arguments.limit, 800);
  assert.equal(moreBtn.getAttribute('aria-disabled'), 'true');
  assert.equal(moreBtn.disabled, false);

  reply(env, loadMoreReqs[0].id, {
    structuredContent: {
      mode: 'directory',
      listing: {
        currentPath: 'D:\\huge',
        parentPath: 'D:\\',
        entries: page2,
        totalCount: 5,
        truncated: false,
        hasMore: false,
        offset: 3,
        limit: 800,
      },
    },
  });
  await flush();

  const rowsAfter = listEl.querySelectorAll('.file-row');
  assert.equal(rowsAfter.length, 5, 'load-more must append deduped entries');
  assert.equal(listEl.querySelector('.list-load-more-btn'), null, 'footer button must disappear once hasMore is false');
  assert.equal(
    rowsAfter[3].contains(env.sandbox.document.activeElement) || env.sandbox.document.activeElement === listEl,
    true,
    'removing focused load-more must move focus to first newly appended row or list container'
  );
  assert.equal(listEl.scrollTop, 180, 'scrollTop must be preserved on load-more append');
  assert.equal(listEl.querySelector('.file-row.selected')?.dataset.path, 'D:\\huge\\item-2.txt');
  assert.equal(el('count-text').textContent, '5 项');

  // Stale load-more response arriving after navigating away must be discarded cleanly.
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\huge',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'huge', path: 'D:\\huge' }],
      entries: page1,
      totalCount: 1000,
      truncated: true,
      hasMore: true,
      offset: 0,
      limit: 800,
    },
    roots: [{ label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘' }],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  await flush();

  listEl.querySelector('.list-load-more-btn').click();
  const staleMoreReq = env.posted.findLast((m) => m.params?.name === 'list_directory');
  assert.equal(staleMoreReq.params.arguments.offset, 3);

  // Navigate to D:\ while load-more is in flight.
  el('btn-up').click();
  const upReq = env.posted.findLast((m) => m.params?.name === 'list_directory');
  reply(env, upReq.id, {
    structuredContent: {
      mode: 'directory',
      listing: {
        currentPath: 'D:\\',
        parentPath: null,
        breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }],
        entries: [{ name: 'only.txt', path: 'D:\\only.txt', isDirectory: false, exists: true, size: 1, mtimeMs: 1, ext: '.txt' }],
        totalCount: 1,
        truncated: false,
        hasMore: false,
      },
    },
  });
  await flush();

  // Late response from stale load-more must NOT append D:\huge items into D:\.
  reply(env, staleMoreReq.id, {
    structuredContent: {
      mode: 'directory',
      listing: {
        currentPath: 'D:\\huge',
        parentPath: 'D:\\',
        entries: page2,
        totalCount: 1000,
        truncated: true,
        hasMore: true,
      },
    },
  });
  await flush();
  assert.equal(listEl.querySelectorAll('.file-row').length, 1);
  assert.equal(listEl.querySelector('.file-row').dataset.path, 'D:\\only.txt');
});

test('browser Grid View requests shell thumbnails for SHELL_THUMB_EXTS while keeping isImageFile scoped to images (#10-1)', async () => {
  const target = getTarget('browser');
  const env = createPageSandbox(target, { loadScripts: false });
  const io = installIntersectionObserver(env);
  for (const rel of target.sharedScripts) env.loadScript(rel);
  env.loadScriptsTogether(target.pageScripts);

  const el = (id) => env.elements.get(id);
  const utils = env.sandbox.window.WinExplorerUtils;
  answerInitialize(env, { updateModelContext: {} }, { theme: 'light' });
  await flush();

  const entries = [
    { name: 'shot.png', path: 'D:\\media\\shot.png', isDirectory: false, exists: true, size: 1024, mtimeMs: 1001, ext: '.png' },
    { name: 'spec.pdf', path: 'D:\\media\\spec.pdf', isDirectory: false, exists: true, size: 4096, mtimeMs: 1002, ext: '.pdf' },
    { name: 'demo.mp4', path: 'D:\\media\\demo.mp4', isDirectory: false, exists: true, size: 8192, mtimeMs: 1003, ext: '.mp4' },
    { name: 'plan.docx', path: 'D:\\media\\plan.docx', isDirectory: false, exists: true, size: 2048, mtimeMs: 1004, ext: '.docx' },
    { name: 'notes.txt', path: 'D:\\media\\notes.txt', isDirectory: false, exists: true, size: 120, mtimeMs: 1005, ext: '.txt' },
    { name: 'sub', path: 'D:\\media\\sub', isDirectory: true, exists: true, size: 0, mtimeMs: 1006, ext: '' },
  ];

  // isImageFile stays scoped to image files; isThumbnailableFile covers both image & shell thumbnail extensions.
  assert.equal(utils.isImageFile(entries[0]), true);
  assert.equal(utils.isImageFile(entries[1]), false);
  assert.equal(utils.isImageFile(entries[2]), false);
  assert.equal(utils.isImageFile(entries[3]), false);
  assert.equal(utils.isThumbnailableFile(entries[0]), true);
  assert.equal(utils.isThumbnailableFile(entries[1]), true);
  assert.equal(utils.isThumbnailableFile(entries[2]), true);
  assert.equal(utils.isThumbnailableFile(entries[3]), true);
  assert.equal(utils.isThumbnailableFile(entries[4]), false);
  assert.equal(utils.isThumbnailableFile(entries[5]), false);

  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\media',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'media', path: 'D:\\media' }],
      entries,
      totalCount: entries.length,
      truncated: false,
    },
    roots: [{ label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘' }],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [], browserViewMode: 'grid' },
  });
  await flush();

  const thumbImgs = el('list-container').querySelectorAll('.grid-thumb-img');
  assert.equal(thumbImgs.length, 4, 'png + pdf + mp4 + docx must render .grid-thumb-img in Grid View');

  // Trigger lazy thumbnail loads for .pdf and .mp4 -> requests get_image_preview(maxDim: 220).
  io.trigger(thumbImgs[1], true);
  io.trigger(thumbImgs[2], true);
  const thumbReqs = env.posted.filter((m) => m.params?.name === 'get_image_preview');
  assert.deepEqual(
    thumbReqs.map((r) => ({ path: r.params.arguments.path, maxDim: r.params.arguments.maxDim })),
    [
      { path: 'D:\\media\\spec.pdf', maxDim: 220 },
      { path: 'D:\\media\\demo.mp4', maxDim: 220 },
    ]
  );

  reply(env, thumbReqs[0].id, { structuredContent: { dataUrl: 'data:image/png;base64,PDF1==' } });
  reply(env, thumbReqs[1].id, { structuredContent: { dataUrl: 'data:image/png;base64,MP41==' } });
  await flush();
  assert.equal(thumbImgs[1].getAttribute('src'), 'data:image/png;base64,PDF1==');
  assert.equal(thumbImgs[1].classList.contains('is-loaded'), true);
  assert.equal(thumbImgs[2].getAttribute('src'), 'data:image/png;base64,MP41==');
  assert.equal(thumbImgs[2].classList.contains('is-loaded'), true);
});

test('browser Quick Look modal->split migration keeps 读取下一段 working for text and HTML source views (#10-2)', async () => {
  const target = getTarget('browser');
  const env = createPageSandbox(target, { loadScripts: false });
  const ro = installResizeObserver(env);
  const clock = installManualTimers(env);
  for (const rel of target.sharedScripts) env.loadScript(rel);
  env.loadScriptsTogether(target.pageScripts);

  const el = (id) => env.elements.get(id);
  const appEl = el('app');
  const qlDialog = el('quick-look-dialog');
  appEl.clientWidth = 420;
  answerInitialize(env, { updateModelContext: {}, message: {} }, { theme: 'light' });
  await flush();

  const logItem = { name: 'big.log', path: 'D:\\logs\\big.log', isDirectory: false, exists: true, size: 300000, mtimeMs: 1000, ext: '.log' };
  const htmlItem = { name: 'page.html', path: 'D:\\logs\\page.html', isDirectory: false, exists: true, size: 300000, mtimeMs: 1001, ext: '.html' };
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\logs',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'logs', path: 'D:\\logs' }],
      entries: [logItem, htmlItem],
      totalCount: 2,
      truncated: false,
    },
    roots: [],
    prefs: { previewPaneOpen: true, previewPaneWidth: 380 },
  });
  await flush();

  // 1) Plain text Quick Look opened in modal, settled, then migrated to split pane -> 读取下一段 still works.
  el('list-container').querySelectorAll('.file-row')[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container') });
  assert.equal(qlDialog.open, true);
  const page1Req = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  reply(env, page1Req.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        meta: logItem,
        text: 'CHUNK_1\n',
        truncated: true,
        bytesRead: 131072,
        nextCursor: 'cursor-2',
        lineCount: 1,
      },
    },
  });
  await flush();

  // Widen viewport to trigger modal -> split-pane migration.
  appEl.clientWidth = 1040;
  ro.trigger(appEl);
  env.emitWindowEvent('resize');
  assert.equal(qlDialog.open, false);
  assert.equal(appEl.classList.contains('is-split-preview'), true);

  const nextBtn = el('ql-body').querySelector('.ql-text-next');
  assert.ok(nextBtn, 'migrated split preview must retain 读取下一段 button');
  nextBtn.click();
  const page2Req = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  assert.equal(page2Req.params.arguments.path, logItem.path);
  assert.equal(page2Req.params.arguments.cursor, 'cursor-2');
  reply(env, page2Req.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        meta: logItem,
        text: 'CHUNK_2\n',
        truncated: true,
        bytesRead: 262144,
        nextCursor: 'cursor-3',
        lineCount: 1,
      },
    },
  });
  await flush();

  assert.ok(el('ql-body').textContent.includes('CHUNK_1'));
  assert.ok(el('ql-body').textContent.includes('CHUNK_2'));
  assert.equal(nextBtn.getAttribute('aria-disabled'), null, 'button must not freeze aria-disabled="true" after migration');

  // 2) HTML source view opened in modal, settled, then migrated to split pane -> 读取下一段 still works.
  appEl.clientWidth = 420;
  ro.trigger(appEl);
  env.emitWindowEvent('resize');
  el('list-container').querySelectorAll('.file-row')[1].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container') });
  assert.equal(qlDialog.open, true);
  const htmlRenderReq = env.posted.filter((m) => m.params?.name === 'prepare_html_preview').at(-1);
  reply(env, htmlRenderReq.id, {
    structuredContent: { ok: true, html: { srcdoc: '<!doctype html><html><body><h1>Doc</h1></body></html>', meta: htmlItem } },
  });
  await flush();

  const srcTab = el('ql-body').querySelectorAll('.ql-doc-tab').find((b) => b.dataset.docMode === 'source');
  srcTab.click();
  const htmlSrc1 = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  reply(env, htmlSrc1.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        meta: htmlItem,
        text: '<div>PART_A</div>\n',
        truncated: true,
        bytesRead: 131072,
        nextCursor: 'html-cursor-2',
        lineCount: 1,
      },
    },
  });
  await flush();

  appEl.clientWidth = 1040;
  ro.trigger(appEl);
  env.emitWindowEvent('resize');
  assert.equal(qlDialog.open, false);

  const htmlNextBtn = el('ql-body').querySelector('.ql-html-source .ql-text-next');
  assert.ok(htmlNextBtn);
  htmlNextBtn.click();
  const htmlSrc2 = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  assert.equal(htmlSrc2.params.arguments.path, htmlItem.path);
  assert.equal(htmlSrc2.params.arguments.cursor, 'html-cursor-2');
  reply(env, htmlSrc2.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        meta: htmlItem,
        text: '<div>PART_B</div>\n',
        truncated: false,
        bytesRead: 300000,
        nextCursor: null,
        lineCount: 1,
      },
    },
  });
  await flush();

  assert.ok(el('ql-body').querySelector('.ql-html-source').textContent.includes('<div>PART_B</div>'));
  assert.equal(htmlNextBtn.style.display, 'none');
});

test('browser UX Step 1 layout: inline preview opens modal Quick Look (H6), artifacts empty state actions & empty split-pane collapse (M5), splitter max cap (M3)', async () => {
  const target = getTarget('browser');
  const env = createPageSandbox(target, { loadScripts: false });
  const ro = installResizeObserver(env);
  const clock = installManualTimers(env);
  for (const rel of target.sharedScripts) env.loadScript(rel);
  env.loadScriptsTogether(target.pageScripts);

  const el = (id) => env.elements.get(id);
  const appEl = el('app');
  appEl.clientWidth = 900;
  answerInitialize(env, { updateModelContext: {}, message: {} });
  await flush();

  const fileA = {
    name: 'notes.txt',
    path: 'D:\\repo\\notes.txt',
    fileUri: 'file:///D:/repo/notes.txt',
    isDirectory: false,
    exists: true,
    size: 40,
    mtimeMs: 100,
    ext: '.txt',
  };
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
    roots: [{ label: 'D:', path: 'D:\\', category: 'drive' }],
    prefs: { previewPaneOpen: true, previewPaneWidth: 600 },
  });
  ro.trigger(appEl);
  await flush();

  // 1) H6: inline preview button routes to built-in modal Quick Look (not toggle-aux-pane), and labels align.
  assert.equal(el('btn-toggle-preview-pane').getAttribute('title'), '切换右侧预览窗格');
  assert.equal(el('btn-ql-aux').textContent.trim(), '侧栏打开');
  const previewBtn = el('list-container').querySelector('.mini-btn.preview');
  assert.ok(previewBtn, 'row must render inline preview button');
  assert.equal(previewBtn.textContent.trim(), '预览');
  previewBtn.click();
  assert.equal(el('quick-look-dialog').open, true, 'inline preview button must open modal Quick Look');
  assert.equal(env.posted.some((m) => m.method === 'ui/open-link'), false);
  el('btn-ql-close').click();

  // 2) M3: keyboard splitter resize caps at containerWidth - 280 (900 - 280 = 620).
  el('preview-splitter').dispatch('keydown', { key: 'ArrowLeft' });
  assert.equal(appEl.style.getPropertyValue('--preview-pane-width'), '620px');
  el('preview-splitter').dispatch('keydown', { key: 'ArrowLeft' });
  assert.equal(appEl.style.getPropertyValue('--preview-pane-width'), '620px', 'splitter width must clamp at container - 280');
  clock.runNext((t) => t.ms === 200);
  const capPrefReq = env.posted.findLast((m) => m.params?.name === 'update_browser_prefs');
  assert.equal(capPrefReq.params.arguments.previewPaneWidth, 620);
  reply(env, capPrefReq.id, { structuredContent: { prefs: { previewPaneWidth: 620 } } });
  await flush();

  // 3) M5: empty Artifacts list renders 刷新 + 切回目录浏览 buttons AND collapses empty right split preview pane.
  el('tab-artifacts').click();
  const artReq = env.posted.findLast((m) => m.params?.name === 'get_recent_artifacts');
  reply(env, artReq.id, {
    structuredContent: {
      mode: 'artifacts',
      artifacts: { items: [], conversations: [] },
    },
  });
  await flush();

  assert.equal(el('preview-pane').style.display, 'none', 'empty list with no selection must collapse empty right split pane');
  const emptyBtns = Array.from(el('list-container').querySelectorAll('.empty-actions button')).map((b) => b.textContent);
  assert.deepEqual(emptyBtns, ['刷新', '切回目录浏览']);

  // Clicking 切回目录浏览 switches back to directory tab.
  el('list-container').querySelectorAll('.empty-actions button')[1].click();
  const dirBackReq = env.posted.findLast((m) => m.params?.name === 'list_directory');
  assert.ok(dirBackReq);
});
