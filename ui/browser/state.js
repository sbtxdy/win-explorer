const {
  samePath,
  formatSize,
  formatTime,
  getIcon,
  setEmptyMessage,
} = window.WinExplorerUtils;
const {
  buildItemContextMenu,
  createItemRowActions,
} = window.WinExplorerItemUi;

const state = {
  mode: 'directory',
  currentPath: '',
  parentPath: null,
  breadcrumbs: [],
  entries: [],
  artifacts: [],
  roots: [],
  history: [],
  historyIdx: -1,
  totalCount: 0,
  truncated: false,
  prefs: {
    showHidden: false,
    folderDoubleClick: 'enter',
    pinnedPaths: [],
  },
  includeInternal: false,
  sortBy: 'name',
  sortDir: 'asc',
  query: '',
  selectedPath: null,
  editingPath: false,
  receivedInitialResult: false,
  hasPayload: false,
  receivedToolInput: false,
  lastToolInputArgs: null,
};

let listReqSeq = 0;
let toastTimer = null;
let searchTimer = null;

function cancelSearchTimer() {
  clearTimeout(searchTimer);
  searchTimer = null;
}


const el = {
  app: document.getElementById('app'),
  tabDir: document.getElementById('tab-dir'),
  tabArtifacts: document.getElementById('tab-artifacts'),
  btnOpenCurrent: document.getElementById('btn-open-current'),
  btnRefresh: document.getElementById('btn-refresh'),
  btnClearInvalidPins: document.getElementById('btn-clear-invalid-pins'),
  btnPrefs: document.getElementById('btn-prefs'),
  prefsBar: document.getElementById('prefs-bar'),
  chkHidden: document.getElementById('chk-hidden'),
  selFolderDbl: document.getElementById('sel-folder-dbl'),
  wrapInternal: document.getElementById('wrap-internal'),
  chkInternal: document.getElementById('chk-internal'),
  rootsBar: document.getElementById('roots-bar'),
  pathRow: document.getElementById('path-row'),
  btnBack: document.getElementById('btn-back'),
  btnForward: document.getElementById('btn-forward'),
  btnUp: document.getElementById('btn-up'),
  breadcrumbs: document.getElementById('breadcrumbs'),
  pathInput: document.getElementById('path-input'),
  btnEditPath: document.getElementById('btn-edit-path'),
  btnPin: document.getElementById('btn-pin'),
  searchInput: document.getElementById('search-input'),
  btnClearSearch: document.getElementById('btn-clear-search'),
  selSort: document.getElementById('sel-sort'),
  hintText: document.getElementById('hint-text'),
  countText: document.getElementById('count-text'),
  listContainer: document.getElementById('list-container'),
  ctxMenu: document.getElementById('ctx-menu'),
  toast: document.getElementById('toast'),
};

function getCurrentItems() {
  return state.mode === 'directory' ? state.entries : state.artifacts;
}

function showToast(text, isError = false) {
  el.toast.textContent = text;
  el.toast.className = isError ? 'toast error show' : 'toast show';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.toast.className = 'toast';
  }, 2600);
}

const rpc = window.WinExplorerRpc.createBridge({
  appName: 'Win Explorer Browser',
  appVersion: '__APP_VERSION__',
  onToolInput: (params) => {
    state.receivedToolInput = true;
    const args = params && params.arguments;
    state.lastToolInputArgs = args && typeof args === 'object' ? args : null;
    if (args && args.mode === 'artifacts') {
      state.mode = 'artifacts';
    }
    if (!state.receivedInitialResult) recovery.schedule(2500);
  },
  onToolResult: (params) => {
    state.receivedInitialResult = true;
    recovery.cancel();
    const errMsg = window.WinExplorerRpc.getToolResultError(params);
    if (errMsg) {
      state.hasPayload = false;
      setEmptyMessage(el.listContainer, `加载失败：${errMsg}`, 'empty-state');
      reportBrowserSize();
      return;
    }
    handleStructuredPayload(params && params.structuredContent, {
      recordHistory: true,
      clearSearch: true,
      resetSort: true,
    });
  },
  onToolCancelled: () => {
    state.receivedToolInput = true;
    recovery.cancel();
    if (!state.receivedInitialResult) {
      setEmptyMessage(el.listContainer, '工具调用已取消', 'empty-state');
    }
  },
  onHostContext: () => {
    reportBrowserSize();
  },
});

rpc.onTeardown(() => {
  cancelSearchTimer();
  clearTimeout(toastTimer);
});

function measureListContentHeight() {
  const list = el.listContainer;
  if (!list || typeof list.scrollHeight !== 'number') return 0;
  if (typeof list.clientHeight === 'number' && list.scrollHeight > list.clientHeight) {
    return list.scrollHeight;
  }
  const first = list.children && list.children[0];
  const last = list.children && list.children[list.children.length - 1];
  if (
    first &&
    last &&
    typeof first.offsetTop === 'number' &&
    typeof last.offsetTop === 'number' &&
    typeof last.offsetHeight === 'number' &&
    last.offsetHeight > 0
  ) {
    return Math.max(0, last.offsetTop + last.offsetHeight - first.offsetTop + 16);
  }
  return list.scrollHeight;
}

function measureBrowserHeight() {
  const docH = document.documentElement.scrollHeight || 0;
  if (
    el.app &&
    el.listContainer &&
    typeof el.app.clientHeight === 'number' &&
    typeof el.listContainer.clientHeight === 'number' &&
    typeof el.listContainer.scrollHeight === 'number' &&
    el.app.clientHeight > 0 &&
    el.listContainer.clientHeight > 0 &&
    el.app.clientHeight >= el.listContainer.clientHeight
  ) {
    const chromeH = el.app.clientHeight - el.listContainer.clientHeight;
    return chromeH + measureListContentHeight() + 4;
  }
  return docH;
}

const sizeReporter = rpc.createSizeReporter({
  measureHeight: measureBrowserHeight,
  minHeight: 460,
  fallbackMaxHeight: 800,
  observeEl: document.body,
});
const reportBrowserSize = sizeReporter.report;

const actions = window.WinExplorerActions.createActions({
  rpc,
  notify: showToast,
});

const ctxMenu = window.WinExplorerMenu.createContextMenu({
  menuEl: el.ctxMenu,
  scrollContainer: el.listContainer,
  rowSelector: '.file-row',
});

const recovery = rpc.createBootstrapRecovery(async (isCurrent) => {
  try {
    const res = await rpc.callServerTool('open_explorer_browser', state.lastToolInputArgs || {});
    if (!isCurrent()) return;
    state.receivedInitialResult = true;
    handleStructuredPayload(res && res.structuredContent, {
      recordHistory: true,
      clearSearch: true,
      resetSort: true,
    });
  } catch (err) {
    if (isCurrent()) setEmptyMessage(el.listContainer, `加载失败：${err.message}`, 'empty-state');
  }
});

function pushHistory(dirPath) {
  if (!dirPath) return;
  if (state.historyIdx >= 0 && samePath(state.history[state.historyIdx], dirPath)) {
    return;
  }
  state.history = state.history.slice(0, state.historyIdx + 1);
  state.history.push(dirPath);
  if (state.history.length > 50) {
    state.history.shift();
  }
  state.historyIdx = state.history.length - 1;
}

function clearSearchState() {
  cancelSearchTimer();
  if (!state.query) return;
  state.query = '';
  el.searchInput.value = '';
  el.btnClearSearch.style.display = 'none';
}

function handleStructuredPayload(
  sc,
  { recordHistory = false, clearSearch = false, resetSort = false, mode = null } = {}
) {
  if (!sc || typeof sc !== 'object') return;
  state.hasPayload = true;
  if (clearSearch) {
    clearSearchState();
  }
  if (resetSort) {
    state.sortBy = 'name';
    state.sortDir = 'asc';
    el.selSort.value = 'name:asc';
  }
  const prevMode = state.mode;
  const prevPath = state.currentPath;
  const nextMode = sc.mode || mode;
  if (nextMode) state.mode = nextMode;
  if (Array.isArray(sc.roots)) state.roots = sc.roots;
  if (sc.prefs) {
    state.prefs = { ...state.prefs, ...sc.prefs };
    el.chkHidden.checked = Boolean(state.prefs.showHidden);
    el.selFolderDbl.value = state.prefs.folderDoubleClick || 'enter';
  }
  if (sc.listing) {
    state.currentPath = sc.listing.currentPath || '';
    state.parentPath = sc.listing.parentPath || null;
    state.breadcrumbs = sc.listing.breadcrumbs || [];
    state.entries = sc.listing.entries || [];
    state.totalCount = sc.listing.totalCount ?? state.entries.length;
    state.truncated = Boolean(sc.listing.truncated);
    if (recordHistory && state.currentPath) {
      pushHistory(state.currentPath);
    }
  }
  if (sc.artifacts) {
    state.artifacts = sc.artifacts.items || [];
  }
  if (state.mode !== prevMode || (sc.listing && !samePath(prevPath, state.currentPath))) {
    el.listContainer.scrollTop = 0;
  }
  let shouldScrollSelected = false;
  if (sc.highlightPath) {
    state.selectedPath = sc.highlightPath;
    shouldScrollSelected = true;
  }
  renderAll();
  if (shouldScrollSelected && state.selectedPath) {
    selectItemByPath(state.selectedPath, true);
  }
  if (sc.missingRequestedPath) {
    showToast(`路径不存在，已回退到当前目录：${sc.missingRequestedPath}`, true);
  }
  reportBrowserSize();
}

async function loadDirectory(targetPath, options = {}) {
  const {
    recordHistory = true,
    preserveQuery = false,
    forceRefresh = false,
    targetHistoryIdx = null,
  } = options;
  ctxMenu.close();
  cancelSearchTimer();
  if (state.editingPath) {
    state.editingPath = false;
    if (state.mode === 'directory') renderBreadcrumbs();
  }

  const nextPath = targetPath || state.currentPath;
  const shouldClearSearch =
    !preserveQuery &&
    (state.mode !== 'directory' || (Boolean(targetPath) && !samePath(targetPath, state.currentPath)));
  const requestQuery = shouldClearSearch ? '' : state.query;

  const seq = ++listReqSeq;
  try {
    const res = await rpc.callServerTool('list_directory', {
      path: nextPath,
      showHidden: state.prefs.showHidden,
      sortBy: state.sortBy,
      sortDir: state.sortDir,
      query: requestQuery,
      forceRefresh,
    });
    if (seq !== listReqSeq) return;
    if (typeof targetHistoryIdx === 'number' && targetHistoryIdx >= 0 && targetHistoryIdx < state.history.length) {
      state.historyIdx = targetHistoryIdx;
    }
    handleStructuredPayload(res.structuredContent, {
      recordHistory,
      clearSearch: shouldClearSearch,
      mode: 'directory',
    });
  } catch (err) {
    if (seq !== listReqSeq) return;
    showToast(err.message, true);
  }
}

async function loadArtifacts({ forceRefresh = false } = {}) {
  ctxMenu.close();
  cancelSearchTimer();
  if (state.editingPath) {
    state.editingPath = false;
    if (state.mode === 'directory') renderBreadcrumbs();
  }

  const shouldClearSearch = state.mode !== 'artifacts';
  const requestQuery = shouldClearSearch ? '' : state.query;

  const seq = ++listReqSeq;
  try {
    const res = await rpc.callServerTool('get_recent_artifacts', {
      includeInternal: state.includeInternal,
      query: requestQuery,
      forceRefresh,
    });
    if (seq !== listReqSeq) return;
    handleStructuredPayload(res.structuredContent, {
      clearSearch: shouldClearSearch,
      mode: 'artifacts',
    });
  } catch (err) {
    if (seq !== listReqSeq) return;
    showToast(err.message, true);
  }
}

function navigateHistory(delta) {
  const nextIdx = state.historyIdx + delta;
  if (nextIdx < 0 || nextIdx >= state.history.length) return;
  loadDirectory(state.history[nextIdx], { recordHistory: false, targetHistoryIdx: nextIdx });
}

async function togglePinPath(targetPath) {
  const isPinned = Array.isArray(state.prefs.pinnedPaths)
    && state.prefs.pinnedPaths.some((p) => samePath(p, targetPath));
  try {
    const res = await rpc.callServerTool('update_browser_prefs', isPinned
      ? { unpinPath: targetPath }
      : { pinPath: targetPath }
    );
    handleStructuredPayload(res.structuredContent);
    showToast(isPinned ? '已取消收藏目录' : '已收藏到快捷栏');
  } catch (err) {
    showToast(err.message, true);
  }
}

function selectItemByPath(targetPath, scrollIntoView = false) {
  state.selectedPath = targetPath;
  let matchedRow = null;
  for (const r of el.listContainer.querySelectorAll('.file-row')) {
    const isMatch = samePath(r.dataset.path, targetPath);
    r.classList.toggle('selected', isMatch);
    if (isMatch) matchedRow = r;
  }
  if (scrollIntoView && matchedRow) {
    matchedRow.scrollIntoView({ block: 'nearest' });
  }
  return matchedRow;
}
