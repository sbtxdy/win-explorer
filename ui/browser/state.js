const {
  getParentDirPath,
  normalizeUiPath,
  samePath,
  formatSize,
  formatTime,
  formatFullTime,
  isImageFile,
  isThumbnailableFile,
  isCopyablePixelImage,
  openModalDialog,
  closeModalDialog,
  announceAria,
  humanizeErrorMessage,
  isFocusLost,
  focusIfAvailable,
  getIconName,
  positionSlidingIndicator,
  replayAnimClass,
  pulseCount,
  triggerShake,
  isImeComposing,
  isInteractiveControlTarget,
  scheduleRaf,
  observeIndicatorResize,
  createDelayedSpinner,
  captureListFocus,
  restoreListFocus,
  flashButtonCopied,
  setEmptyMessage,
  STATUS_DURATIONS,
  createAsyncQueue,
} = window.WinExplorerUtils;
const {
  compactMenuSeparators,
  buildItemContextMenu,
  createItemRowActions,
  getRowActionFocusCandidates,
} = window.WinExplorerItemUi;
const {
  isContextMenuShortcut,
  closestShortcutTarget,
  openAnchoredMenu,
} = window.WinExplorerMenu;

const state = {
  mode: 'directory',
  currentPath: '',
  parentPath: null,
  breadcrumbs: [],
  entries: [],
  artifacts: [],
  artifactConversations: [],
  activeConversationId: null,
  artifactCategory: 'all',
  artifactGroupByConv: true,
  collapsedArtifactGroups: new Set(),
  qlShowLineNumbers: false,
  roots: [],
  history: [],
  historyIdx: -1,
  totalCount: 0,
  truncated: false,
  listOffset: 0,
  listLimit: 800,
  hasMore: false,
  loadingMore: false,
  recentDirs: [],
  recursiveSearch: false,
  lastSearchRecursive: false,
  lastSearchTimedOut: false,
  lastSearchTruncated: false,
  lastSearchEngine: null,
  prefs: {
    showHidden: false,
    folderDoubleClick: 'enter',
    pinnedPaths: [],
    sortBy: 'name',
    sortDir: 'asc',
    terminalApp: 'auto',
    wtMode: 'new_tab',
    editorApp: 'auto',
    browserViewMode: 'list',
    previewPaneOpen: true,
    previewPaneWidth: 380,
    pinnedConversationIds: [],
  },
  includeInternal: false,
  sortBy: 'name',
  sortDir: 'asc',
  query: '',
  selectedPath: null,
  selectedPaths: new Set(),
  selectionAnchorPath: null,
  cutPaths: new Set(),
  pasteBusy: false,
  zipBusy: false,
  renamingPath: null,
  renamingSubmitting: false,
  editingPath: false,
  quickLookItem: null,
  quickLookStatus: 'idle',
  pendingDialogAction: null,
  actionDialogBusy: false,
  receivedInitialResult: false,
  hasPayload: false,
  receivedToolInput: false,
  lastToolInputArgs: null,
};

let listReqSeq = 0;
let listPageGen = 0;
const LIST_PAGE_LIMIT = 800;
let quickLookReqSeq = 0;
let quickLookSessionSeq = 0;
let quickLookInFlight = false;
let quickLookTextReloading = false;
let quickLookOcrReqSeq = 0;
let quickLookOcrInFlight = false;
let activePastePendingTimer = null;
let committedIncludeInternal = false;
let prefEpoch = 0;
const prefKeyEpoch = new Map();
let actionDialogReqSeq = 0;
let inlineRenameSeq = 0;
const WIDE_VIEWPORT_MIN_WIDTH = 860;
const PREVIEW_PANE_MIN_WIDTH = 260;
const PREVIEW_PANE_MAX_WIDTH = 720;
const PREVIEW_PANE_DEFAULT_WIDTH = 380;
const SPLIT_PREVIEW_DEBOUNCE_MS = 120;
const SPLIT_PREVIEW_MIN_HEIGHT = 420;
const GRID_THUMB_CACHE_MAX = 120;
const GRID_THUMB_FALLBACK_LIMIT = 24;
let splitPreviewActive = false;
let splitPreviewTimer = null;
let suppressQuickLookCloseClear = false;
let cancelActiveSplitDrag = null;
const gridThumbCache = new Map();
const gridThumbInFlight = new Map();
let gridThumbObserver = null;
let gridThumbTargetMap = null;
let gridThumbGen = 0;
const enqueuePinMutation = createAsyncQueue();
let pinConvMutationEpoch = 0;
const prefBaseline = new Map();
let inlineRenameNeedsRefreshDir = null;
let viewIntent = { mode: 'directory', path: '', historyIdx: null, recordHistory: false, clearSearch: false };

function resetViewIntent(mode = state.mode, path = mode === 'directory' ? state.currentPath : '') {
  viewIntent = { mode, path, historyIdx: null, recordHistory: false, clearSearch: false };
}
let cacheStatsPending = false;
let cleanCachePending = false;
let lastCacheUnreferencedCount = null;
let browserInitLoadSeq = 0;
let toastTimer = null;
let searchTimer = null;
let pendingNavDirection = 'none';
let pendingQuickLookDir = null;
let lastQlNavIndex = null;
let lastListCountScope = null;
let lastListCountValue = null;
let lastBatchCount = 0;
let batchMoreCloseSeq = 0;
let cancelBatchMoreWait = null;
let cancelQuickLookCloseWait = null;
let activeQuickLookZoomPan = null;

const LAZY_ROW_ACTIONS_THRESHOLD = 80;
const rowByKey = new Map();
const itemByKey = new Map();
let renderedSelectedKeys = new Set();
let renderedCurrentKey = null;
let activeTabRow = null;
let isLazyRowActionsMode = false;

function getBrowserRowByPath(targetPath) {
  if (!targetPath) return null;
  return rowByKey.get(normalizeUiPath(targetPath)) || null;
}

function getBrowserItemByRow(row) {
  const targetPath = row?.dataset?.path;
  if (!targetPath) return null;
  return itemByKey.get(normalizeUiPath(targetPath)) || null;
}

function getGridThumbCacheKey(item) {
  return `${normalizeUiPath(item?.path || '')}|${item?.mtimeMs || 0}|${item?.size || 0}`;
}

function getCachedGridThumb(cacheKey) {
  if (!cacheKey || !gridThumbCache.has(cacheKey)) return null;
  const val = gridThumbCache.get(cacheKey);
  gridThumbCache.delete(cacheKey);
  gridThumbCache.set(cacheKey, val);
  return val;
}

function setCachedGridThumb(cacheKey, dataUrl) {
  if (!cacheKey || !dataUrl) return;
  if (gridThumbCache.has(cacheKey)) gridThumbCache.delete(cacheKey);
  gridThumbCache.set(cacheKey, dataUrl);
  while (gridThumbCache.size > GRID_THUMB_CACHE_MAX) {
    const oldestKey = gridThumbCache.keys().next().value;
    gridThumbCache.delete(oldestKey);
  }
}

function disconnectGridThumbObserver() {
  gridThumbGen += 1;
  if (gridThumbObserver) {
    try {
      gridThumbObserver.disconnect();
    } catch {
      // Ignore disconnect errors during teardown.
    }
    gridThumbObserver = null;
  }
  gridThumbTargetMap = null;
}

function applyGridThumbImg(imgEl, dataUrl) {
  if (!imgEl || !dataUrl) return;
  imgEl.setAttribute('src', dataUrl);
  imgEl.src = dataUrl;
  imgEl.classList.add('is-loaded');
  const box = imgEl.parentElement;
  if (box && box.classList) box.classList.add('has-thumb');
}

function requestGridThumb(imgEl, item, gen = gridThumbGen) {
  if (!imgEl || !item || !item.path || item.isBrokenLink || item.exists === false) return;
  if (imgEl.dataset?.thumbLoaded === '1') return;
  const cacheKey = getGridThumbCacheKey(item);
  const cached = getCachedGridThumb(cacheKey);
  if (cached) {
    imgEl.dataset.thumbLoaded = '1';
    applyGridThumbImg(imgEl, cached);
    return;
  }
  let req = gridThumbInFlight.get(cacheKey);
  if (!req) {
    req = rpc.callServerTool(
      'get_image_preview',
      { path: item.path, maxDim: 220 },
      { priority: 'low' }
    )
      .then((res) => {
        const dataUrl = res?.structuredContent?.dataUrl || null;
        if (dataUrl) setCachedGridThumb(cacheKey, dataUrl);
        return dataUrl;
      })
      .catch(() => null)
      .finally(() => {
        gridThumbInFlight.delete(cacheKey);
      });
    gridThumbInFlight.set(cacheKey, req);
  }
  req.then((dataUrl) => {
    if (!dataUrl || gen !== gridThumbGen || imgEl.isConnected === false) return;
    imgEl.dataset.thumbLoaded = '1';
    applyGridThumbImg(imgEl, dataUrl);
  });
}

function observeGridThumbElement(imgEl, item) {
  if (!imgEl || !item) return;
  if (gridThumbObserver && gridThumbTargetMap) {
    gridThumbTargetMap.set(imgEl, { img: imgEl, item });
    gridThumbObserver.observe(imgEl);
  } else {
    requestGridThumb(imgEl, item, gridThumbGen);
  }
}

function resetBrowserListIndex() {
  disconnectGridThumbObserver();
  rowByKey.clear();
  itemByKey.clear();
  renderedSelectedKeys.clear();
  renderedCurrentKey = null;
  activeTabRow = null;
  isLazyRowActionsMode = false;
}

function consumeQuickLookDirEnter(targetEl = el.qlBody?.firstElementChild) {
  const dir = pendingQuickLookDir;
  pendingQuickLookDir = null;
  if (!dir || !targetEl || !window.WinExplorerMotion) return false;
  targetEl.classList?.remove('ql-content-enter');
  window.WinExplorerMotion.animateDirectionalEnter(targetEl, dir, {
    distance: 12,
    duration: window.WinExplorerMotion.MOTION_DURATIONS.enterFast,
  });
  return true;
}

const QL_HIGHLIGHT_NAMES = ['ql-hl-comment', 'ql-hl-string', 'ql-hl-keyword', 'ql-hl-number', 'ql-hl-prop'];

function clearQuickLookSyntaxHighlights() {
  if (typeof CSS === 'undefined' || !CSS || !CSS.highlights) return;
  for (const name of QL_HIGHLIGHT_NAMES) {
    try {
      CSS.highlights.delete(name);
    } catch {
      // Ignore unsupported highlight registry errors.
    }
  }
}

function cleanupQuickLookZoomPan() {
  clearQuickLookSyntaxHighlights();
  if (activeQuickLookZoomPan) {
    activeQuickLookZoomPan.destroy();
    activeQuickLookZoomPan = null;
  }
}

function resetInlineRenameState({ clearPendingRefresh = true } = {}) {
  if (state.renamingPath || state.renamingSubmitting) {
    inlineRenameSeq += 1;
  }
  state.renamingPath = null;
  state.renamingSubmitting = false;
  if (clearPendingRefresh) {
    inlineRenameNeedsRefreshDir = null;
  }
}

function isStillInDirectoryView(targetDir) {
  return (
    state.mode === 'directory' &&
    samePath(state.currentPath, targetDir) &&
    viewIntent.mode === 'directory' &&
    samePath(viewIntent.path, targetDir)
  );
}

function cancelSearchTimer() {
  clearTimeout(searchTimer);
  searchTimer = null;
}

const el = {
  app: document.getElementById('app'),
  tabs: document.getElementById('tabs'),
  tabsIndicator: document.getElementById('tabs-indicator'),
  tabDir: document.getElementById('tab-dir'),
  tabArtifacts: document.getElementById('tab-artifacts'),
  loadingBar: document.getElementById('loading-bar'),
  btnNewFile: document.getElementById('btn-new-file'),
  btnNewFolder: document.getElementById('btn-new-folder'),
  btnPaste: document.getElementById('btn-paste'),
  btnOpenCurrent: document.getElementById('btn-open-current'),
  btnTogglePreviewPane: document.getElementById('btn-toggle-preview-pane'),
  btnRefresh: document.getElementById('btn-refresh'),
  btnClearInvalidPins: document.getElementById('btn-clear-invalid-pins'),
  btnCleanCache: document.getElementById('btn-clean-cache'),
  btnPrefs: document.getElementById('btn-prefs'),
  prefsBar: document.getElementById('prefs-bar'),
  wrapHidden: document.getElementById('wrap-hidden'),
  chkHidden: document.getElementById('chk-hidden'),
  wrapFolderDbl: document.getElementById('wrap-folder-dbl'),
  selFolderDbl: document.getElementById('sel-folder-dbl'),
  selTerminalApp: document.getElementById('sel-terminal-app'),
  wrapWtMode: document.getElementById('wrap-wt-mode'),
  selWtMode: document.getElementById('sel-wt-mode'),
  selEditorApp: document.getElementById('sel-editor-app'),
  wrapInternal: document.getElementById('wrap-internal'),
  chkInternal: document.getElementById('chk-internal'),
  rootsBar: document.getElementById('roots-bar'),
  toolbar: typeof document.querySelector === 'function' ? document.querySelector('.toolbar') : null,
  hintStrip: typeof document.querySelector === 'function' ? document.querySelector('.hint-strip') : null,
  pathRow: document.getElementById('path-row'),
  btnBack: document.getElementById('btn-back'),
  btnForward: document.getElementById('btn-forward'),
  btnUp: document.getElementById('btn-up'),
  breadcrumbs: document.getElementById('breadcrumbs'),
  pathInput: document.getElementById('path-input'),
  pathSuggestions: document.getElementById('path-suggestions'),
  btnEditPath: document.getElementById('btn-edit-path'),
  btnPin: document.getElementById('btn-pin'),
  searchInput: document.getElementById('search-input'),
  btnClearSearch: document.getElementById('btn-clear-search'),
  btnRecursive: document.getElementById('btn-recursive'),
  btnViewMode: document.getElementById('btn-view-mode'),
  selSort: document.getElementById('sel-sort'),
  artifactsBar: document.getElementById('artifacts-bar'),
  artifactsCats: document.getElementById('artifacts-cats'),
  btnArtifactsGroup: document.getElementById('btn-artifacts-group'),
  hintText: document.getElementById('hint-text'),
  countText: document.getElementById('count-text'),
  browserWorkspace: document.getElementById('browser-workspace'),
  listContainer: document.getElementById('list-container'),
  previewSplitter: document.getElementById('preview-splitter'),
  previewPane: document.getElementById('preview-pane'),
  previewPaneEmpty: document.getElementById('preview-pane-empty'),
  batchBar: document.getElementById('batch-bar'),
  batchCount: document.getElementById('batch-count'),
  btnBatchAttach: document.getElementById('btn-batch-attach'),
  btnBatchChat: document.getElementById('btn-batch-chat'),
  btnBatchCopyFiles: document.getElementById('btn-batch-copy-files'),
  btnBatchCut: document.getElementById('btn-batch-cut'),
  btnBatchZip: document.getElementById('btn-batch-zip'),
  btnBatchZipCopy: document.getElementById('btn-batch-zip-copy'),
  btnBatchReveal: document.getElementById('btn-batch-reveal'),
  btnBatchCompare: document.getElementById('btn-batch-compare'),
  btnBatchCopyPaths: document.getElementById('btn-batch-copy-paths'),
  btnBatchTrash: document.getElementById('btn-batch-trash'),
  btnBatchMore: document.getElementById('btn-batch-more'),
  batchMoreMenu: document.getElementById('batch-more-menu'),
  btnBatchSelectAll: document.getElementById('btn-batch-select-all'),
  btnBatchClear: document.getElementById('btn-batch-clear'),
  quickLookDialog: document.getElementById('quick-look-dialog'),
  qlSurface: document.getElementById('ql-surface'),
  qlTitle: document.getElementById('ql-title'),
  qlBadge: document.getElementById('ql-badge'),
  btnQlOcr: document.getElementById('btn-ql-ocr'),
  btnQlCopyImage: document.getElementById('btn-ql-copy-image'),
  qlNavGroup: document.getElementById('ql-nav-group'),
  qlNavPos: document.getElementById('ql-nav-pos'),
  btnQlPrev: document.getElementById('btn-ql-prev'),
  btnQlNext: document.getElementById('btn-ql-next'),
  btnQlClose: document.getElementById('btn-ql-close'),
  qlBody: document.getElementById('ql-body'),
  qlMeta: document.getElementById('ql-meta'),
  btnQlAux: document.getElementById('btn-ql-aux'),
  btnQlReveal: document.getElementById('btn-ql-reveal'),
  btnQlEditor: document.getElementById('btn-ql-editor'),
  btnQlOpen: document.getElementById('btn-ql-open'),
  btnQlCopy: document.getElementById('btn-ql-copy'),
  actionDialog: document.getElementById('action-dialog'),
  actionDialogTitle: document.getElementById('action-dialog-title'),
  actionDialogDesc: document.getElementById('action-dialog-desc'),
  actionDialogInput: document.getElementById('action-dialog-input'),
  actionDialogError: document.getElementById('action-dialog-error'),
  actionDialogList: document.getElementById('action-dialog-list'),
  btnActionCancel: document.getElementById('btn-action-cancel'),
  btnActionConfirm: document.getElementById('btn-action-confirm'),
  ctxMenu: document.getElementById('ctx-menu'),
  toast: document.getElementById('toast'),
};

function getEffectiveMaxPreviewPaneWidth() {
  const containerW = (el.app && el.app.clientWidth) || window.innerWidth || 0;
  if (containerW >= WIDE_VIEWPORT_MIN_WIDTH) {
    return Math.max(PREVIEW_PANE_MIN_WIDTH, Math.min(PREVIEW_PANE_MAX_WIDTH, Math.floor(containerW - 280)));
  }
  return PREVIEW_PANE_MAX_WIDTH;
}

function clampPreviewPaneWidth(raw, maxWidth = PREVIEW_PANE_MAX_WIDTH) {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return PREVIEW_PANE_DEFAULT_WIDTH;
  const num = Math.round(raw);
  const cap = Math.max(PREVIEW_PANE_MIN_WIDTH, Math.min(PREVIEW_PANE_MAX_WIDTH, Math.round(maxWidth)));
  return Math.max(PREVIEW_PANE_MIN_WIDTH, Math.min(cap, num));
}

function isWideViewport() {
  return ((el.app && el.app.clientWidth) || window.innerWidth || 0) >= WIDE_VIEWPORT_MIN_WIDTH;
}

function shouldCollapseEmptySplitPane() {
  return Boolean(state.hasPayload && getCurrentItems().length === 0 && !state.selectedPath && !state.quickLookItem);
}

function isSplitPreviewActive() {
  return isWideViewport() && state.prefs.previewPaneOpen !== false && !shouldCollapseEmptySplitPane();
}

function isQuickLookActive() {
  return Boolean(el.quickLookDialog.open || (isSplitPreviewActive() && state.quickLookItem));
}

function getQuickLookFocusHost() {
  if (el.quickLookDialog && el.quickLookDialog.open) return el.quickLookDialog;
  if (isSplitPreviewActive() && el.previewPane) return el.previewPane;
  return el.listContainer;
}

function isGridViewActive() {
  return state.mode === 'directory' && state.prefs.browserViewMode === 'grid';
}

function applyPreviewPaneWidth(width, maxWidth = getEffectiveMaxPreviewPaneWidth()) {
  const cap = Math.max(PREVIEW_PANE_MIN_WIDTH, Math.min(PREVIEW_PANE_MAX_WIDTH, Math.round(maxWidth)));
  const clamped = clampPreviewPaneWidth(width, cap);
  if (el.app?.style && typeof el.app.style.setProperty === 'function') {
    el.app.style.setProperty('--preview-pane-width', `${clamped}px`);
  }
  if (el.previewSplitter) {
    el.previewSplitter.setAttribute('aria-valuemin', String(PREVIEW_PANE_MIN_WIDTH));
    el.previewSplitter.setAttribute('aria-valuemax', String(cap));
    el.previewSplitter.setAttribute('aria-valuenow', String(clamped));
  }
  return clamped;
}

function moveQuickLookSurfaceTo(host) {
  if (!host || !el.qlSurface) return false;
  if (el.qlSurface.parentElement === host) return false;
  if (typeof host.moveBefore === 'function') {
    host.moveBefore(el.qlSurface, null);
  } else {
    host.appendChild(el.qlSurface);
  }
  return true;
}

function cancelSplitPreviewTimer() {
  clearTimeout(splitPreviewTimer);
  splitPreviewTimer = null;
}

function syncSplitPreviewPaneContentVisibility() {
  if (!isSplitPreviewActive()) return;
  const hasItem = Boolean(state.quickLookItem);
  if (el.qlSurface) el.qlSurface.style.display = hasItem ? 'flex' : 'none';
  if (el.previewPaneEmpty) el.previewPaneEmpty.style.display = hasItem ? 'none' : 'flex';
}

function clearQuickLookContent({ keepPlaceholder = false } = {}) {
  quickLookReqSeq += 1;
  quickLookSessionSeq += 1;
  quickLookInFlight = false;
  quickLookTextReloading = false;
  quickLookOcrReqSeq += 1;
  quickLookOcrInFlight = false;
  cancelSplitPreviewTimer();
  pendingQuickLookDir = null;
  lastQlNavIndex = null;
  cleanupActiveHtmlPreview();
  cleanupQuickLookZoomPan();
  state.quickLookItem = null;
  state.quickLookStatus = 'idle';
  if (el.btnQlCopyImage) el.btnQlCopyImage.style.display = 'none';
  if (el.btnQlOcr) {
    el.btnQlOcr.style.display = 'none';
    el.btnQlOcr.removeAttribute('aria-disabled');
    el.btnQlOcr.textContent = '识别文字';
  }
  if (el.quickLookDialog) el.quickLookDialog.classList.remove('is-compact');
  if (el.qlBody) el.qlBody.replaceChildren();
  if (el.qlMeta) el.qlMeta.replaceChildren();
  if (keepPlaceholder && isSplitPreviewActive()) {
    syncSplitPreviewPaneContentVisibility();
  }
}

function getSplitPreviewTargetItem() {
  if (!state.selectedPath) return null;
  const key = normalizeUiPath(state.selectedPath);
  return itemByKey.get(key) || getCurrentItems().find((it) => samePath(it.path, state.selectedPath)) || null;
}

function scheduleSplitPreviewForSelection({ immediate = false } = {}) {
  if (!isSplitPreviewActive() || (el.quickLookDialog && el.quickLookDialog.open)) {
    cancelSplitPreviewTimer();
    return;
  }
  const target = getSplitPreviewTargetItem();
  if (!target) {
    clearQuickLookContent({ keepPlaceholder: true });
    return;
  }
  const isErrorRetry =
    state.quickLookStatus === 'error' &&
    Boolean(state.quickLookItem && samePath(state.quickLookItem.path, target.path));
  if (
    state.quickLookItem &&
    state.quickLookStatus !== 'error' &&
    samePath(state.quickLookItem.path, target.path) &&
    state.quickLookItem.mtimeMs === target.mtimeMs &&
    state.quickLookItem.size === target.size &&
    el.qlSurface &&
    el.qlSurface.style.display !== 'none'
  ) {
    syncQuickLookNav();
    return;
  }
  cancelSplitPreviewTimer();
  if (immediate || isErrorRetry) {
    openQuickLook(target, null, { keepFocus: true, inSplitPane: true });
    return;
  }
  splitPreviewTimer = setTimeout(() => {
    splitPreviewTimer = null;
    if (!isSplitPreviewActive() || (el.quickLookDialog && el.quickLookDialog.open)) return;
    const live = getSplitPreviewTargetItem();
    if (!live) {
      clearQuickLookContent({ keepPlaceholder: true });
      return;
    }
    openQuickLook(live, null, { keepFocus: true, inSplitPane: true });
  }, SPLIT_PREVIEW_DEBOUNCE_MS);
}

function closeQuickLookDialogSilently() {
  if (!el.quickLookDialog || !el.quickLookDialog.open) return;
  // In real Chromium dialog.close() dispatches 'close' asynchronously as a macrotask;
  // leave the flag set so the 'close' listener consumes and clears it without wiping migrated split state.
  suppressQuickLookCloseClear = true;
  closeModalDialog(el.quickLookDialog);
}

function syncSplitPreviewLayout() {
  const wide = isWideViewport();
  const wantOpen = state.prefs.previewPaneOpen !== false;
  const collapseForEmpty = shouldCollapseEmptySplitPane();
  const nextActive = wide && wantOpen && !collapseForEmpty;
  const wasActive = splitPreviewActive;
  const modalOpen = Boolean(el.quickLookDialog && el.quickLookDialog.open);

  if (el.btnTogglePreviewPane) {
    el.btnTogglePreviewPane.style.display = wide ? 'inline-flex' : 'none';
    el.btnTogglePreviewPane.setAttribute('aria-pressed', String(wantOpen));
    el.btnTogglePreviewPane.classList.toggle('active', wantOpen);
  }

  if (nextActive) {
    splitPreviewActive = true;
    applyPreviewPaneWidth(state.prefs.previewPaneWidth);
    if (el.app) el.app.classList.add('is-split-preview');
    if (el.previewSplitter) el.previewSplitter.style.display = 'flex';
    if (el.previewPane) el.previewPane.style.display = 'flex';

    if (!wasActive) {
      const dialogWasOpen = modalOpen;
      const carriedItem = dialogWasOpen ? state.quickLookItem : null;
      const carriedInFlight = dialogWasOpen && quickLookInFlight;
      if (dialogWasOpen) {
        closeQuickLookDialogSilently();
      }
      if (!carriedItem || carriedInFlight) {
        quickLookReqSeq += 1;
      }
      moveQuickLookSurfaceTo(el.previewPane);
      if (state.hasPayload && el.previewPane && window.WinExplorerMotion) {
        window.WinExplorerMotion.animateDirectionalEnter(el.previewPane, 'tab-right', {
          distance: 8,
          duration: window.WinExplorerMotion.MOTION_DURATIONS.enterFast,
          easing: window.WinExplorerMotion.MOTION_EASINGS.springCrisp,
        });
      }
      if (el.btnQlClose) el.btnQlClose.style.display = 'none';
      activeQuickLookZoomPan?.reset?.(true);
      if (carriedItem) {
        state.quickLookItem = carriedItem;
        syncSplitPreviewPaneContentVisibility();
        syncQuickLookNav();
        if (carriedInFlight) {
          openQuickLook(carriedItem, null, { keepFocus: true, inSplitPane: true });
        }
      } else {
        if (el.qlBody) el.qlBody.replaceChildren();
        if (el.qlMeta) el.qlMeta.replaceChildren();
        state.quickLookItem = null;
        state.quickLookStatus = 'idle';
        syncSplitPreviewPaneContentVisibility();
        if (state.selectedPath) {
          scheduleSplitPreviewForSelection();
        }
      }
    } else if (!modalOpen) {
      if (moveQuickLookSurfaceTo(el.previewPane)) {
        quickLookReqSeq += 1;
        activeQuickLookZoomPan?.reset?.(true);
      }
      if (el.btnQlClose) el.btnQlClose.style.display = 'none';
      syncSplitPreviewPaneContentVisibility();
    }
  } else {
    splitPreviewActive = false;
    cancelSplitPreviewTimer();
    if (typeof cancelActiveSplitDrag === 'function') cancelActiveSplitDrag();
    if (el.app) el.app.classList.remove('is-split-preview');
    if (el.previewSplitter) el.previewSplitter.style.display = 'none';
    if (el.previewPane) el.previewPane.style.display = 'none';

    if (wasActive && !modalOpen) {
      const focusWasInPane = Boolean(
        document.activeElement && el.previewPane && el.previewPane.contains(document.activeElement)
      );
      activeQuickLookZoomPan?.reset?.(true);
      moveQuickLookSurfaceTo(el.quickLookDialog);
      if (el.qlSurface) el.qlSurface.style.display = '';
      if (el.btnQlClose) el.btnQlClose.style.display = '';
      clearQuickLookContent();
      if (focusWasInPane) {
        if (!focusIfAvailable(el.btnTogglePreviewPane)) {
          focusIfAvailable(el.listContainer);
        }
      }
    } else if (!modalOpen && el.qlSurface && el.quickLookDialog && el.qlSurface.parentElement !== el.quickLookDialog) {
      quickLookReqSeq += 1;
      moveQuickLookSurfaceTo(el.quickLookDialog);
      el.qlSurface.style.display = '';
      if (el.btnQlClose) el.btnQlClose.style.display = '';
      activeQuickLookZoomPan?.reset?.(true);
    }
  }

  if (wasActive !== nextActive) {
    reportBrowserSize();
  }
}

function getArtifactCategoryOfItem(item) {
  if (item && typeof item.artifactCategory === 'string' && item.artifactCategory) {
    return item.artifactCategory;
  }
  const rel = String(item?.relativePath || '').replace(/\//g, '\\').toLowerCase();
  if (rel.startsWith('scratch\\')) return 'scratch';
  const ext = String(item?.ext || '').toLowerCase();
  if (ext === '.html' || ext === '.htm') return 'html';
  if (isImageFile(item)) return 'image';
  if (['.md', '.markdown', '.txt', '.log', '.json', '.jsonl', '.csv', '.tsv', '.yaml', '.yml'].includes(ext)) {
    return 'doc';
  }
  return 'other';
}

function getFilteredArtifacts() {
  const all = Array.isArray(state.artifacts) ? state.artifacts : [];
  if (!state.artifactCategory || state.artifactCategory === 'all') return all;
  return all.filter((item) => getArtifactCategoryOfItem(item) === state.artifactCategory);
}

function groupArtifactsByConversation(items) {
  const groups = [];
  const byId = new Map();
  const titleLookup = new Map(
    (state.artifactConversations || []).map((c) => [c.id, c.title])
  );
  const pinnedList = Array.isArray(state.prefs.pinnedConversationIds) ? state.prefs.pinnedConversationIds : [];
  const pinnedOrder = new Map(pinnedList.map((id, idx) => [id, idx]));
  const activeId = state.activeConversationId || null;
  for (const item of items) {
    const cid = typeof item?.conversationId === 'string' && item.conversationId ? item.conversationId : '_unknown';
    let group = byId.get(cid);
    if (!group) {
      const title =
        item.conversationTitle ||
        titleLookup.get(cid) ||
        (cid === '_unknown' ? '其他产出' : cid.slice(0, 8));
      group = {
        id: cid,
        title,
        latestMtimeMs: item.mtimeMs || 0,
        isPinned: cid !== '_unknown' && pinnedOrder.has(cid),
        pinRank: pinnedOrder.has(cid) ? pinnedOrder.get(cid) : Infinity,
        isActive: Boolean(activeId && cid === activeId),
        items: [],
      };
      byId.set(cid, group);
      groups.push(group);
    }
    group.items.push(item);
    if ((item.mtimeMs || 0) > group.latestMtimeMs) {
      group.latestMtimeMs = item.mtimeMs || 0;
    }
  }
  groups.sort((a, b) => {
    if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
    if (a.isPinned && b.isPinned && a.pinRank !== b.pinRank) return a.pinRank - b.pinRank;
    if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
    return b.latestMtimeMs - a.latestMtimeMs;
  });
  return groups;
}

function togglePinConversation(convId) {
  if (!convId || convId === '_unknown') return Promise.resolve();
  return enqueuePinMutation(async () => {
    const current = Array.isArray(state.prefs.pinnedConversationIds) ? [...state.prefs.pinnedConversationIds] : [];
    const isPinned = current.includes(convId);
    const next = isPinned ? current.filter((id) => id !== convId) : [convId, ...current].slice(0, 20);
    state.prefs.pinnedConversationIds = next;
    if (state.mode === 'artifacts') renderList();
    try {
      const res = await rpc.callServerTool(
        'update_browser_prefs',
        isPinned ? { unpinConversationId: convId } : { pinConversationId: convId }
      );
      pinConvMutationEpoch += 1;
      if (Array.isArray(res?.structuredContent?.prefs?.pinnedConversationIds)) {
        state.prefs.pinnedConversationIds = res.structuredContent.prefs.pinnedConversationIds;
        if (state.mode === 'artifacts') renderList();
      }
      showToast(isPinned ? '已取消置顶该会话' : '已置顶该会话');
    } catch (err) {
      state.prefs.pinnedConversationIds = current;
      if (state.mode === 'artifacts') renderList();
      showToast(`更新置顶失败：${humanizeErrorMessage(err)}`, true);
    }
  });
}

function getCurrentItems() {
  if (state.mode === 'directory') return state.entries;
  const filtered = getFilteredArtifacts();
  if (!state.artifactGroupByConv) return filtered;
  const groups = groupArtifactsByConversation(filtered);
  const visible = [];
  for (const group of groups) {
    if (state.collapsedArtifactGroups.has(group.id)) continue;
    for (const item of group.items) visible.push(item);
  }
  return visible;
}

function getSelectedItems() {
  const items = getCurrentItems();
  if (!state.selectedPaths.size) return [];
  return items.filter((it) => state.selectedPaths.has(normalizeUiPath(it.path)));
}

function setActionDialogError(message = '') {
  const text = String(message || '').trim();
  if (!text) {
    el.actionDialogError.textContent = '';
    el.actionDialogError.style.display = 'none';
    el.actionDialogInput.setAttribute('aria-invalid', 'false');
    el.actionDialogInput.removeAttribute('aria-describedby');
    return;
  }
  el.actionDialogError.textContent = text;
  el.actionDialogError.style.display = 'block';
  el.actionDialogInput.setAttribute('aria-invalid', 'true');
  el.actionDialogInput.setAttribute('aria-describedby', 'action-dialog-error');
}

function hideToastPopover() {
  if (typeof el.toast.hidePopover === 'function') {
    try {
      if (typeof el.toast.matches !== 'function' || el.toast.matches(':popover-open')) {
        el.toast.hidePopover();
      }
    } catch {
      // Ignore if popover is already closed or detached.
    }
  }
}

const listLoadingSpinner = createDelayedSpinner(el.btnRefresh, {
  onDelayedStart: () => {
    if (el.loadingBar) el.loadingBar.classList.add('active');
  },
  onEnd: () => {
    if (el.listContainer) el.listContainer.removeAttribute('aria-busy');
    if (el.loadingBar) el.loadingBar.classList.remove('active');
  },
});

function beginListLoading({ spinRefresh = false } = {}) {
  if (el.listContainer) el.listContainer.setAttribute('aria-busy', 'true');
  listLoadingSpinner.start({ spinOnce: spinRefresh });
}

function endListLoading() {
  listLoadingSpinner.stop();
}

function focusPrefsFallback(primaryEl = null) {
  const prefsOpen = el.prefsBar.classList.contains('open');
  if (
    prefsOpen &&
    ((primaryEl && focusIfAvailable(primaryEl)) ||
      focusIfAvailable(el.btnCleanCache) ||
      focusIfAvailable(el.selTerminalApp) ||
      focusIfAvailable(el.chkHidden))
  ) {
    return;
  }
  focusIfAvailable(el.btnPrefs);
}

function cancelInFlightListLoad() {
  listReqSeq += 1;
  listPageGen += 1;
  state.loadingMore = false;
  endListLoading();
  pendingNavDirection = 'none';
}

function playListNavMotion(direction) {
  if (!el.listContainer || !direction || direction === 'none') return;
  if (window.WinExplorerMotion && typeof window.WinExplorerMotion.animateDirectionalEnter === 'function') {
    window.WinExplorerMotion.animateDirectionalEnter(el.listContainer, direction, {
      distance: 10,
      duration: window.WinExplorerMotion.MOTION_DURATIONS.enterFast,
    });
  }
}

let toastHovered = false;
let toastFocused = false;
let toastRemainingMs = 0;
let toastStartedAt = 0;

function clearToastActionButton() {
  const actBtn = typeof el.toast.querySelector === 'function' ? el.toast.querySelector('.toast-action') : null;
  if (!actBtn) return;
  const msgEl = typeof el.toast.querySelector === 'function' ? el.toast.querySelector('.toast-msg') : null;
  el.toast.textContent = msgEl ? msgEl.textContent : '';
}

function finalizeToastHide() {
  const focusWasInToast = Boolean(document.activeElement && el.toast.contains(document.activeElement));
  clearToastActionButton();
  el.toast.inert = true;
  el.toast.classList.remove('show');
  hideToastPopover();
  toastFocused = false;
  if (focusWasInToast && !isAnyModalOpen()) {
    focusIfAvailable(el.listContainer);
  }
}

function dismissToastNow() {
  clearTimeout(toastTimer);
  toastTimer = null;
  toastRemainingMs = 0;
  toastHovered = false;
  finalizeToastHide();
}

function scheduleToastDismiss(waitMs) {
  clearTimeout(toastTimer);
  toastTimer = null;
  toastRemainingMs = Math.max(0, waitMs);
  if (toastHovered || toastFocused || toastRemainingMs <= 0) return;
  toastStartedAt = Date.now();
  toastTimer = setTimeout(() => {
    toastTimer = null;
    toastRemainingMs = 0;
    finalizeToastHide();
  }, toastRemainingMs);
}

function pauseToastDismiss() {
  if (!toastTimer) return;
  clearTimeout(toastTimer);
  toastTimer = null;
  const elapsed = Date.now() - toastStartedAt;
  toastRemainingMs = Math.max(800, toastRemainingMs - elapsed);
}

function resumeToastDismiss() {
  if (toastHovered || toastFocused || toastRemainingMs <= 0) return;
  if (!el.toast.classList.contains('show')) return;
  scheduleToastDismiss(toastRemainingMs);
}

if (el.toast && typeof el.toast.addEventListener === 'function') {
  el.toast.addEventListener('pointerenter', () => {
    toastHovered = true;
    pauseToastDismiss();
  });
  el.toast.addEventListener('pointerleave', () => {
    toastHovered = false;
    resumeToastDismiss();
  });
  el.toast.addEventListener('focusin', () => {
    toastFocused = true;
    pauseToastDismiss();
  });
  el.toast.addEventListener('focusout', () => {
    toastFocused = false;
    resumeToastDismiss();
  });
}

function showToast(text, isError = false, options = null) {
  const alreadyVisible =
    el.toast.classList.contains('show') &&
    (typeof el.toast.matches !== 'function' || el.toast.matches(':popover-open'));
  const modalOpen = Boolean(el.quickLookDialog.open || el.actionDialog.open);
  const focusWasInToast = Boolean(document.activeElement && el.toast.contains(document.activeElement));
  const actionLabel = options && typeof options.actionLabel === 'string' ? options.actionLabel : '';
  const onAction = options && typeof options.onAction === 'function' ? options.onAction : null;
  const hasAction = Boolean(actionLabel && onAction);
  el.toast.inert = false;
  if (hasAction) {
    const msgSpan = document.createElement('span');
    msgSpan.className = 'toast-msg';
    msgSpan.textContent = text;
    const actBtn = document.createElement('button');
    actBtn.type = 'button';
    actBtn.className = 'toast-action';
    actBtn.textContent = actionLabel;
    let acted = false;
    actBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (acted) return;
      acted = true;
      dismissToastNow();
      onAction();
    });
    el.toast.replaceChildren(msgSpan, actBtn);
  } else {
    el.toast.textContent = text;
  }
  toastFocused = Boolean(document.activeElement && el.toast.contains(document.activeElement));
  if (focusWasInToast && !toastFocused && !modalOpen) {
    focusIfAvailable(el.listContainer);
  }
  el.toast.classList.toggle('error', Boolean(isError));
  el.toast.classList.add('show');
  if (typeof el.toast.showPopover === 'function') {
    try {
      if (alreadyVisible && !modalOpen) {
        // Already at top layer: smooth micro-pulse in place instead of flicker re-open.
        if (
          typeof el.toast.animate === 'function' &&
          window.WinExplorerMotion &&
          !window.WinExplorerMotion.prefersReducedMotion()
        ) {
          el.toast.animate(
            [
              { transform: 'scale(0.98)' },
              { transform: 'scale(1)' },
            ],
            {
              duration: window.WinExplorerMotion.MOTION_DURATIONS.enterFast,
              easing: window.WinExplorerMotion.MOTION_EASINGS.springSnappy,
            }
          );
        }
      } else {
        // Re-open to promote above any modal dialog currently in the Top Layer.
        if (typeof el.toast.matches === 'function' && el.toast.matches(':popover-open')) {
          el.toast.hidePopover();
        }
        el.toast.showPopover();
      }
    } catch {
      // Fall back to .toast.show styling when Popover API is unavailable.
    }
  }
  if (modalOpen) {
    announceAria(text, isError);
  }
  const duration =
    options && typeof options.duration === 'number' && options.duration > 0
      ? options.duration
      : hasAction
        ? STATUS_DURATIONS.action
        : isError
          ? STATUS_DURATIONS.error
          : STATUS_DURATIONS.normal;
  scheduleToastDismiss(duration);
}

function showBrowserErrorState(message, onRetry = retryBrowserLoad) {
  resetBrowserListIndex();
  el.listContainer.classList.remove('is-multi-select', 'is-grid-view');
  setEmptyMessage(
    el.listContainer,
    message,
    'empty-state',
    typeof onRetry === 'function'
      ? [{ label: '重试', className: 'pill-btn', onClick: onRetry }]
      : null,
    { icon: 'warn' }
  );
  reportBrowserSize();
}

async function fetchInitialBrowserPayload(isCurrent) {
  try {
    const res = await rpc.callServerTool('open_explorer_browser', state.lastToolInputArgs || {});
    if (!isCurrent()) return;
    const sc = res && res.structuredContent;
    if (sc && typeof sc === 'object') {
      cancelInFlightListLoad();
      state.receivedInitialResult = true;
      handleStructuredPayload(sc, {
        recordHistory: true,
        clearSearch: true,
        resetSort: true,
      });
    } else {
      showBrowserErrorState('加载失败：未返回目录内容');
    }
  } catch (err) {
    if (isCurrent()) {
      cancelInFlightListLoad();
      resetViewIntent();
      showBrowserErrorState(`加载失败：${humanizeErrorMessage(err)}`);
    }
  }
}

function retryBrowserLoad() {
  const seq = ++browserInitLoadSeq;
  recovery.cancel();
  resetBrowserListIndex();
  el.listContainer.classList.remove('is-multi-select', 'is-grid-view');
  setEmptyMessage(el.listContainer, '正在重新加载…', 'empty-state');
  reportBrowserSize();
  fetchInitialBrowserPayload(() => seq === browserInitLoadSeq);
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
      resetViewIntent('artifacts', '');
    }
    if (!state.receivedInitialResult) recovery.schedule(2500);
  },
  onToolResult: (params) => {
    const errMsg = window.WinExplorerRpc.getToolResultError(params);
    if (errMsg) {
      cancelInFlightListLoad();
      state.receivedInitialResult = true;
      recovery.cancel();
      state.hasPayload = false;
      resetViewIntent();
      showBrowserErrorState(`加载失败：${humanizeErrorMessage(errMsg)}`);
      return;
    }
    const sc = params && params.structuredContent;
    if (!sc || typeof sc !== 'object') return;
    cancelInFlightListLoad();
    state.receivedInitialResult = true;
    recovery.cancel();
    handleStructuredPayload(sc, {
      recordHistory: true,
      clearSearch: true,
      resetSort: true,
    });
  },
  onToolCancelled: () => {
    state.receivedToolInput = true;
    recovery.cancel();
    if (!state.receivedInitialResult) {
      resetBrowserListIndex();
      el.listContainer.classList.remove('is-multi-select', 'is-grid-view');
      setEmptyMessage(el.listContainer, '工具调用已取消', 'empty-state');
    }
  },
  onHostContext: () => {
    syncSplitPreviewLayout();
    reportBrowserSize();
    syncHtmlQuickLookTheme();
  },
});

rpc.onTeardown(() => {
  if (typeof cancelBatchMoreWait === 'function') {
    cancelBatchMoreWait();
    cancelBatchMoreWait = null;
  }
  if (typeof cancelQuickLookCloseWait === 'function') {
    cancelQuickLookCloseWait();
    cancelQuickLookCloseWait = null;
  }
  clearQuickLookContent();
  disconnectGridThumbObserver();
  cancelSearchTimer();
  clearTimeout(toastTimer);
  clearTimeout(activePastePendingTimer);
  activePastePendingTimer = null;
  if (layoutTransitionSizeRaf && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(layoutTransitionSizeRaf);
    layoutTransitionSizeRaf = 0;
  }
  endListLoading();
});

function measureListContentHeight(measureScrollHeight = null) {
  const list = el.listContainer;
  if (!list || typeof list.scrollHeight !== 'number') return 0;
  const scrollH = typeof measureScrollHeight === 'function'
    ? measureScrollHeight(list)
    : list.scrollHeight;
  if (typeof list.clientHeight === 'number' && scrollH > list.clientHeight) {
    return scrollH;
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
    let padY = 20;
    let lastMarginBottom = 1;
    if (typeof window.getComputedStyle === 'function') {
      const listStyle = window.getComputedStyle(list);
      const pt = parseFloat(listStyle?.paddingTop);
      const pb = parseFloat(listStyle?.paddingBottom);
      if (Number.isFinite(pt) && Number.isFinite(pb)) {
        padY = pt + pb;
      }
      const lastStyle = window.getComputedStyle(last);
      const mb = parseFloat(lastStyle?.marginBottom);
      if (Number.isFinite(mb)) {
        lastMarginBottom = mb;
      }
    }
    const span = Math.max(0, last.offsetTop + last.offsetHeight - first.offsetTop);
    return Math.ceil(span + padY + lastMarginBottom);
  }
  return scrollH;
}

function measureBrowserHeight(helpers = null) {
  const measureScrollHeight = helpers && typeof helpers.measureScrollHeight === 'function'
    ? helpers.measureScrollHeight
    : null;
  const docH = (measureScrollHeight
    ? measureScrollHeight(document.documentElement)
    : document.documentElement.scrollHeight) || 0;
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
    const contentH = isSplitPreviewActive()
      ? Math.max(measureListContentHeight(measureScrollHeight), SPLIT_PREVIEW_MIN_HEIGHT)
      : measureListContentHeight(measureScrollHeight);
    return chromeH + contentH + 4;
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
const LAYOUT_TRANSITION_PROPS = new Set(['block-size', 'height', 'display']);
let layoutTransitionSizeRaf = 0;

function hasActiveLayoutTransition(targetEl) {
  if (!targetEl || typeof targetEl.getAnimations !== 'function') return false;
  return targetEl.getAnimations().some(
    (anim) => anim && anim.playState !== 'finished' && LAYOUT_TRANSITION_PROPS.has(anim.transitionProperty)
  );
}

function scheduleBrowserSizeSync(targetEl = null) {
  if (typeof requestAnimationFrame !== 'function') {
    if (!targetEl || !hasActiveLayoutTransition(targetEl)) {
      reportBrowserSize();
    }
    return;
  }
  if (layoutTransitionSizeRaf) cancelAnimationFrame(layoutTransitionSizeRaf);
  layoutTransitionSizeRaf = requestAnimationFrame(() => {
    layoutTransitionSizeRaf = 0;
    if (targetEl && hasActiveLayoutTransition(targetEl)) return;
    reportBrowserSize();
  });
}

function reportBrowserSizeForTransition(targetEl) {
  if (!hasActiveLayoutTransition(targetEl)) {
    reportBrowserSize();
  }
}

const actions = window.WinExplorerActions.createActions({
  rpc,
  notify: showToast,
});

const ctxMenu = window.WinExplorerMenu.createContextMenu({
  menuEl: el.ctxMenu,
  scrollContainer: el.listContainer,
  rowSelector: '.file-row, .root-chip, .crumb-btn',
  onTeardown: rpc.onTeardown,
});

const recovery = rpc.createBootstrapRecovery(async (isCurrent) => {
  const seq = ++browserInitLoadSeq;
  await fetchInitialBrowserPayload(() => isCurrent() && seq === browserInitLoadSeq);
});

function syncSortControls() {
  el.selSort.value = `${state.sortBy}:${state.sortDir}`;
}

function syncTerminalPrefControls() {
  const term = state.prefs.terminalApp || 'auto';
  el.selTerminalApp.value = term;
  el.selWtMode.value = state.prefs.wtMode || 'new_tab';
  if (el.selEditorApp) el.selEditorApp.value = state.prefs.editorApp || 'auto';
  const showWtMode = term === 'auto' || term === 'wt';
  const nextDisplay = showWtMode ? 'inline-flex' : 'none';
  const changed = el.wrapWtMode.style.display !== nextDisplay;
  el.wrapWtMode.style.display = nextDisplay;
  if (changed && el.prefsBar.classList.contains('open')) {
    reportBrowserSizeForTransition(el.prefsBar);
  }
}

function recordRecentDir(dirPath) {
  if (typeof dirPath !== 'string') return;
  const trimmed = dirPath.trim();
  if (!trimmed) return;
  state.recentDirs = [
    trimmed,
    ...state.recentDirs.filter((p) => !samePath(p, trimmed)),
  ].slice(0, 20);
}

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
  state.lastSearchEngine = null;
  state.lastSearchTimedOut = false;
  state.lastSearchTruncated = false;
  const hadQuery = Boolean(state.query || el.searchInput.value);
  const hadRecursive = Boolean(state.recursiveSearch);
  if (!hadQuery && !hadRecursive) return;
  state.query = '';
  el.searchInput.value = '';
  el.btnClearSearch.style.display = 'none';
  if (hadRecursive) {
    state.recursiveSearch = false;
    el.btnRecursive.setAttribute('aria-pressed', 'false');
    if (typeof syncSearchPlaceholder === 'function') syncSearchPlaceholder();
  }
}

function clearSelection() {
  state.selectedPath = null;
  state.selectedPaths.clear();
  state.selectionAnchorPath = null;
  syncSelectionDom();
}

function clearSelectionWithUndo({ keepSinglePath = null } = {}) {
  const prevCount = state.selectedPaths.size;
  if (prevCount < 2) {
    if (keepSinglePath) selectItemByPath(keepSinglePath, false);
    else clearSelection();
    return;
  }
  const snapshotPaths = new Set(state.selectedPaths);
  const snapshotSelected = state.selectedPath;
  const snapshotAnchor = state.selectionAnchorPath;
  const snapshotDir = state.currentPath;
  const snapshotMode = state.mode;
  if (keepSinglePath) selectItemByPath(keepSinglePath, false);
  else clearSelection();
  showToast(`已取消选择 ${prevCount} 项`, false, {
    actionLabel: '撤销',
    onAction: () => {
      if (state.mode !== snapshotMode) return;
      if (snapshotMode === 'directory' && !samePath(state.currentPath, snapshotDir)) return;
      state.selectedPaths = new Set(snapshotPaths);
      state.selectedPath = snapshotSelected;
      state.selectionAnchorPath = snapshotAnchor;
      pruneSelectionToCurrentItems();
      syncSelectionDom();
    },
  });
}

function pruneSelectionToCurrentItems() {
  const validKeys = new Set(getCurrentItems().map((it) => normalizeUiPath(it.path)));
  for (const key of [...state.selectedPaths]) {
    if (!validKeys.has(key)) state.selectedPaths.delete(key);
  }
  if (state.selectedPath && !validKeys.has(normalizeUiPath(state.selectedPath))) {
    state.selectedPath = null;
  }
  if (!state.selectedPath && state.selectedPaths.size > 0) {
    const remaining = getSelectedItems();
    state.selectedPath = remaining.length ? remaining[remaining.length - 1].path : null;
  }
  if (state.selectionAnchorPath && !validKeys.has(normalizeUiPath(state.selectionAnchorPath))) {
    state.selectionAnchorPath = state.selectedPath;
  }
}

function handleStructuredPayload(
  sc,
  { recordHistory = false, clearSearch = false, resetSort = false, mode = null, startPinConvEpoch = null, startPrefEpoch = null } = {}
) {
  if (!sc || typeof sc !== 'object') return;
  const activeEl = document.activeElement;
  const navFocusedBeforeRender = Boolean(
    activeEl &&
      (el.rootsBar.contains(activeEl) ||
        el.breadcrumbs.contains(activeEl) ||
        activeEl === el.btnBack ||
        activeEl === el.btnForward ||
        activeEl === el.btnUp)
  );
  state.hasPayload = true;
  resetInlineRenameState();
  if (clearSearch) {
    clearSearchState();
  }
  const prevMode = state.mode;
  const prevPath = state.currentPath;
  const nextMode = sc.mode || mode;
  if (nextMode) state.mode = nextMode;
  const ignorePinnedPaths =
    enqueuePinMutation.isBusy() ||
    (typeof startPrefEpoch === 'number' && (prefKeyEpoch.get('pinnedPaths') || 0) > startPrefEpoch);
  if (Array.isArray(sc.roots) && !ignorePinnedPaths) state.roots = sc.roots;
  if (sc.prefs) {
    const ignorePinnedConv =
      enqueuePinMutation.isBusy() ||
      (typeof startPinConvEpoch === 'number' && startPinConvEpoch !== pinConvMutationEpoch);
    for (const [k, v] of Object.entries(sc.prefs)) {
      if (k === 'pinnedPaths' && ignorePinnedPaths) continue;
      if (k === 'pinnedConversationIds' && ignorePinnedConv) continue;
      if (prefBaseline.has(k)) continue;
      if (typeof startPrefEpoch === 'number' && (prefKeyEpoch.get(k) || 0) > startPrefEpoch) continue;
      state.prefs[k] = v;
    }
    el.chkHidden.checked = Boolean(state.prefs.showHidden);
    el.selFolderDbl.value = state.prefs.folderDoubleClick || 'enter';
    if (state.prefs.previewPaneWidth !== undefined) {
      state.prefs.previewPaneWidth = clampPreviewPaneWidth(state.prefs.previewPaneWidth);
    }
    syncTerminalPrefControls();
  }
  if (resetSort) {
    state.sortBy = (sc.prefs && sc.prefs.sortBy) || 'name';
    state.sortDir = (sc.prefs && sc.prefs.sortDir) || 'asc';
    syncSortControls();
  }
  if (sc.listing) {
    listPageGen += 1;
    state.loadingMore = false;
    state.currentPath = sc.listing.currentPath || '';
    state.parentPath = sc.listing.parentPath || null;
    state.breadcrumbs = sc.listing.breadcrumbs || [];
    state.entries = sc.listing.entries || [];
    state.totalCount = sc.listing.totalCount ?? state.entries.length;
    state.truncated = Boolean(sc.listing.truncated);
    state.listOffset = typeof sc.listing.offset === 'number' && sc.listing.offset >= 0 ? sc.listing.offset : 0;
    state.listLimit = typeof sc.listing.limit === 'number' && sc.listing.limit > 0 ? sc.listing.limit : LIST_PAGE_LIMIT;
    state.hasMore = typeof sc.listing.hasMore === 'boolean'
      ? sc.listing.hasMore
      : Boolean(state.truncated && state.entries.length < state.totalCount);
    state.lastSearchRecursive = Boolean(sc.listing.recursive);
    state.lastSearchTimedOut = Boolean(sc.listing.searchTimedOut);
    state.lastSearchTruncated = Boolean(sc.listing.searchTruncated);
    state.lastSearchEngine =
      sc.listing.searchEngine === 'es' || sc.listing.searchEngine === 'rg'
        ? sc.listing.searchEngine
        : null;
    if (state.currentPath) {
      recordRecentDir(state.currentPath);
    }
    if (recordHistory && state.currentPath) {
      pushHistory(state.currentPath);
    }
  }
  if (sc.artifacts) {
    listPageGen += 1;
    state.loadingMore = false;
    state.artifacts = sc.artifacts.items || [];
    state.artifactConversations = Array.isArray(sc.artifacts.conversations) ? sc.artifacts.conversations : [];
    state.activeConversationId =
      typeof sc.artifacts.activeConversationId === 'string' && sc.artifacts.activeConversationId
        ? sc.artifacts.activeConversationId
        : (state.artifactConversations[0]?.id || null);
  }
  resetViewIntent();
  const locationChanged = state.mode !== prevMode || (sc.listing && !samePath(prevPath, state.currentPath));
  if (locationChanged) {
    el.listContainer.scrollTop = 0;
    state.selectedPaths.clear();
    state.selectedPath = null;
    state.selectionAnchorPath = null;
    if (isSplitPreviewActive() && !(el.quickLookDialog && el.quickLookDialog.open)) {
      clearQuickLookContent({ keepPlaceholder: true });
    }
  } else {
    pruneSelectionToCurrentItems();
  }
  let shouldScrollSelected = false;
  if (sc.highlightPath) {
    const matchedHighlight = getCurrentItems().find((it) => samePath(it.path, sc.highlightPath));
    if (matchedHighlight) {
      state.selectedPath = matchedHighlight.path;
      state.selectionAnchorPath = matchedHighlight.path;
      state.selectedPaths = new Set([normalizeUiPath(matchedHighlight.path)]);
      shouldScrollSelected = true;
    }
  }
  const navDir = pendingNavDirection;
  pendingNavDirection = 'none';
  renderAll();
  syncSplitPreviewLayout();
  if (locationChanged && navDir !== 'none') {
    playListNavMotion(navDir);
  }
  if (shouldScrollSelected && state.selectedPath) {
    selectItemByPath(state.selectedPath, true);
    replayAnimClass(getBrowserRowByPath(state.selectedPath), 'flash');
  } else if (isSplitPreviewActive()) {
    if (locationChanged || !state.selectedPath) {
      clearQuickLookContent({ keepPlaceholder: true });
    } else {
      scheduleSplitPreviewForSelection({ immediate: state.quickLookStatus === 'error' });
    }
  }
  if (
    navFocusedBeforeRender &&
    !isAnyModalOpen() &&
    (isFocusLost() || (locationChanged && document.activeElement && el.rootsBar.contains(document.activeElement)))
  ) {
    focusIfAvailable(el.listContainer);
  }
  if (sc.missingRequestedPath) {
    showToast(`路径不存在，已回退到当前目录：${sc.missingRequestedPath}`, true);
  }
  reportBrowserSize();
}

function prepareListLoad() {
  ctxMenu.close();
  if (typeof closeBatchMoreMenu === 'function') closeBatchMoreMenu();
  cancelSearchTimer();
  resetInlineRenameState();
  if (state.editingPath) {
    state.editingPath = false;
    if (state.mode === 'directory') renderBreadcrumbs();
  }
}

function handleListLoadError(err, { manualPathInput = '' } = {}) {
  endListLoading();
  pendingNavDirection = 'none';
  const wasFocusOnTabs = document.activeElement === el.tabDir || document.activeElement === el.tabArtifacts;
  resetViewIntent();
  renderTabsAndToolbar();
  if (wasFocusOnTabs) {
    focusIfAvailable(state.mode === 'directory' ? el.tabDir : el.tabArtifacts);
  }
  const errText = humanizeErrorMessage(err, '加载失败');
  if (manualPathInput) {
    showToast(errText, true, {
      actionLabel: '重新编辑',
      onAction: () => {
        if (state.mode !== 'directory') return;
        state.editingPath = true;
        renderBreadcrumbs();
        el.pathInput.value = manualPathInput;
        el.pathInput.focus();
        if (typeof el.pathInput.select === 'function') el.pathInput.select();
      },
    });
  } else {
    showToast(errText, true);
  }
}

async function loadDirectory(targetPath, options = {}) {
  const {
    recordHistory = true,
    preserveQuery = false,
    clearSearch = false,
    forceRefresh = false,
    targetHistoryIdx = null,
    highlightPath = null,
    saveSort = false,
    navDirection = null,
    manualPathInput = '',
  } = options;
  prepareListLoad();

  const nextPath = targetPath || state.currentPath;
  const shouldClearSearch =
    Boolean(clearSearch) ||
    (!preserveQuery &&
      (state.mode !== 'directory' || (Boolean(targetPath) && !samePath(targetPath, state.currentPath))));
  const requestQuery = shouldClearSearch ? '' : state.query;

  if (navDirection) {
    pendingNavDirection = navDirection;
  } else if (state.mode !== 'directory') {
    pendingNavDirection = 'tab-left';
  } else if (targetPath && state.currentPath && !samePath(targetPath, state.currentPath)) {
    const prevNorm = normalizeUiPath(state.currentPath);
    const nextNorm = normalizeUiPath(targetPath);
    pendingNavDirection = prevNorm.startsWith(nextNorm) ? 'back' : 'forward';
  } else {
    pendingNavDirection = 'none';
  }

  viewIntent = {
    mode: 'directory',
    path: nextPath,
    historyIdx: typeof targetHistoryIdx === 'number' ? targetHistoryIdx : null,
    recordHistory: Boolean(recordHistory),
    clearSearch: shouldClearSearch,
  };
  const seq = ++listReqSeq;
  const startPinConvEpoch = pinConvMutationEpoch;
  const startPrefEpoch = prefEpoch;
  listPageGen += 1;
  state.loadingMore = false;
  beginListLoading({ spinRefresh: forceRefresh });
  try {
    const res = await rpc.callServerTool('list_directory', {
      path: nextPath,
      showHidden: state.prefs.showHidden,
      sortBy: state.sortBy,
      sortDir: state.sortDir,
      ...(saveSort ? { saveSort: true } : {}),
      query: requestQuery,
      recursive: Boolean(state.recursiveSearch && requestQuery.trim()),
      forceRefresh,
    });
    if (seq !== listReqSeq) return;
    endListLoading();
    if (typeof targetHistoryIdx === 'number' && targetHistoryIdx >= 0 && targetHistoryIdx < state.history.length) {
      state.historyIdx = targetHistoryIdx;
    }
    const sc = res.structuredContent || {};
    if (highlightPath && !sc.highlightPath) {
      sc.highlightPath = highlightPath;
    }
    handleStructuredPayload(sc, {
      recordHistory,
      clearSearch: shouldClearSearch,
      mode: 'directory',
      startPinConvEpoch,
      startPrefEpoch,
    });
  } catch (err) {
    if (seq !== listReqSeq) return;
    handleListLoadError(err, { manualPathInput });
  }
}

function hasMoreDirectoryEntries() {
  return (
    state.mode === 'directory' &&
    Boolean(state.currentPath) &&
    Boolean(state.hasMore || (state.truncated && state.entries.length < state.totalCount))
  );
}

function getBrowserBaseName(p) {
  return String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
}

async function loadMoreDirectoryEntries() {
  if (state.loadingMore || !hasMoreDirectoryEntries()) return false;
  const targetDir = state.currentPath;
  const offset = state.entries.length;
  const limit = state.listLimit || LIST_PAGE_LIMIT;
  const pageGen = listPageGen;
  const reqQuery = state.query || '';
  const reqRecursive = Boolean(state.recursiveSearch && reqQuery.trim());
  state.loadingMore = true;
  const moreBtn = el.listContainer?.querySelector?.('.list-load-more-btn');
  const wasFocusOnMore = Boolean(moreBtn && document.activeElement === moreBtn);
  if (moreBtn) {
    moreBtn.setAttribute('aria-disabled', 'true');
    moreBtn.textContent = '正在加载更多…';
  }
  try {
    const res = await rpc.callServerTool('list_directory', {
      path: targetDir,
      showHidden: state.prefs.showHidden,
      sortBy: state.sortBy,
      sortDir: state.sortDir,
      query: reqQuery,
      recursive: reqRecursive,
      offset,
      limit,
    });
    if (pageGen !== listPageGen || browserDisposed || !isStillInDirectoryView(targetDir)) {
      return false;
    }
    const listing = res?.structuredContent?.listing;
    if (!listing || !Array.isArray(listing.entries)) {
      state.loadingMore = false;
      renderList();
      if (wasFocusOnMore && !isAnyModalOpen()) {
        const nextMore = el.listContainer?.querySelector?.('.list-load-more-btn');
        if (!focusIfAvailable(nextMore)) focusIfAvailable(el.listContainer);
      }
      return false;
    }
    const seen = new Set(state.entries.map((it) => normalizeUiPath(it.path)));
    const appended = [];
    for (const entry of listing.entries) {
      if (!entry || !entry.path) continue;
      const key = normalizeUiPath(entry.path);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      appended.push(entry);
    }
    const added = appended.length;
    const firstAppendedPath = added > 0 ? appended[0].path : null;
    if (added > 0) {
      state.entries = state.entries.concat(appended);
    }
    if (typeof listing.totalCount === 'number' && listing.totalCount >= state.entries.length) {
      state.totalCount = listing.totalCount;
    } else {
      state.totalCount = Math.max(state.totalCount, state.entries.length);
    }
    state.listOffset = offset;
    if (typeof listing.limit === 'number' && listing.limit > 0) {
      state.listLimit = listing.limit;
    }
    const nextHasMore = typeof listing.hasMore === 'boolean'
      ? listing.hasMore
      : Boolean(listing.truncated && state.entries.length < state.totalCount);
    state.hasMore = added > 0 ? nextHasMore : false;
    state.truncated = state.hasMore;
    state.loadingMore = false;
    renderList();
    if (wasFocusOnMore && !isAnyModalOpen()) {
      const nextMore = el.listContainer?.querySelector?.('.list-load-more-btn');
      if (nextMore && focusIfAvailable(nextMore)) {
        // Focus stays on remaining load-more button.
      } else {
        let focusedNew = false;
        if (firstAppendedPath && state.selectedPaths.size <= 1) {
          const firstRow = getBrowserRowByPath(firstAppendedPath);
          if (firstRow) {
            ensureRowActions(firstRow);
            const firstAction = firstRow.querySelector('.row-actions button');
            if (focusIfAvailable(firstAction)) {
              focusedNew = true;
            }
          }
        }
        if (!focusedNew) focusIfAvailable(el.listContainer);
      }
    }
    if (added > 0) renderPathSuggestions();
    reportBrowserSize();
    return true;
  } catch (err) {
    if (pageGen !== listPageGen || browserDisposed) return false;
    state.loadingMore = false;
    renderList();
    if (wasFocusOnMore && !isAnyModalOpen()) {
      const nextMore = el.listContainer?.querySelector?.('.list-load-more-btn');
      if (!focusIfAvailable(nextMore)) focusIfAvailable(el.listContainer);
    }
    showToast(`加载更多失败：${humanizeErrorMessage(err)}`, true);
    return false;
  }
}

async function loadArtifacts({ forceRefresh = false, preserveQuery = false, onError = null } = {}) {
  prepareListLoad();

  const shouldClearSearch = !preserveQuery && state.mode !== 'artifacts';
  const requestQuery = shouldClearSearch ? '' : state.query;
  pendingNavDirection = state.mode !== 'artifacts' ? 'tab-right' : 'none';

  viewIntent = {
    mode: 'artifacts',
    path: '',
    historyIdx: null,
    recordHistory: false,
    clearSearch: shouldClearSearch,
  };
  const seq = ++listReqSeq;
  const startPinConvEpoch = pinConvMutationEpoch;
  const startPrefEpoch = prefEpoch;
  listPageGen += 1;
  state.loadingMore = false;
  beginListLoading({ spinRefresh: forceRefresh });
  try {
    const res = await rpc.callServerTool('get_recent_artifacts', {
      includeInternal: state.includeInternal,
      query: requestQuery,
      forceRefresh,
    });
    if (seq !== listReqSeq) return;
    endListLoading();
    committedIncludeInternal = Boolean(state.includeInternal);
    handleStructuredPayload(res.structuredContent, {
      clearSearch: shouldClearSearch,
      mode: 'artifacts',
      startPinConvEpoch,
      startPrefEpoch,
    });
  } catch (err) {
    if (seq !== listReqSeq) return;
    if (typeof onError === 'function') onError(err);
    handleListLoadError(err);
  }
}

function reloadIntendedView({
  preserveQuery,
  forceRefresh = false,
  saveSort = false,
  directoryOnly = false,
} = {}) {
  const targetMode = viewIntent.mode || state.mode;
  if (targetMode === 'directory') {
    const targetPath = viewIntent.path || state.currentPath;
    const isInFlightNav =
      state.mode !== 'directory' ||
      (Boolean(targetPath) && !samePath(targetPath, state.currentPath)) ||
      typeof viewIntent.historyIdx === 'number';
    const keepQuery =
      typeof preserveQuery === 'boolean'
        ? preserveQuery
        : !(isInFlightNav && viewIntent.clearSearch);
    loadDirectory(targetPath, {
      recordHistory: isInFlightNav ? Boolean(viewIntent.recordHistory) : false,
      targetHistoryIdx: isInFlightNav ? viewIntent.historyIdx : null,
      preserveQuery: keepQuery,
      forceRefresh,
      saveSort,
    });
  } else if (!directoryOnly) {
    const isInFlightNav = state.mode !== 'artifacts';
    const keepQuery =
      typeof preserveQuery === 'boolean'
        ? preserveQuery
        : !(isInFlightNav && viewIntent.clearSearch);
    loadArtifacts({ forceRefresh, preserveQuery: keepQuery });
  }
}

function switchBrowserTab(targetMode) {
  if (viewIntent.mode === targetMode) return;
  if (state.mode === targetMode) {
    cancelInFlightListLoad();
    resetViewIntent();
    renderTabsAndToolbar();
    return;
  }
  if (targetMode === 'directory') {
    loadDirectory(state.currentPath, { recordHistory: state.history.length === 0, navDirection: 'tab-left' });
  } else {
    loadArtifacts();
  }
}

function navigateHistory(delta) {
  const baseIdx = typeof viewIntent.historyIdx === 'number' ? viewIntent.historyIdx : state.historyIdx;
  const nextIdx = baseIdx + delta;
  if (nextIdx < 0 || nextIdx >= state.history.length) return;
  loadDirectory(state.history[nextIdx], {
    recordHistory: false,
    targetHistoryIdx: nextIdx,
    navDirection: delta < 0 ? 'back' : 'forward',
  });
}

function applyPinMutationPayload(sc) {
  if (!sc || typeof sc !== 'object') return;
  prefEpoch += 1;
  prefKeyEpoch.set('pinnedPaths', prefEpoch);
  if (Array.isArray(sc.roots)) {
    state.roots = sc.roots;
  }
  if (sc.prefs && Array.isArray(sc.prefs.pinnedPaths)) {
    state.prefs.pinnedPaths = sc.prefs.pinnedPaths;
  }
  renderRoots({ restoreChipFocus: true });
  syncPinButton();
  reportBrowserSize();
}

function isPinnedPath(targetPath) {
  return Array.isArray(state.prefs.pinnedPaths)
    && state.prefs.pinnedPaths.some((p) => samePath(p, targetPath));
}

async function requestPinUpdate(args, onSuccess) {
  try {
    const res = await rpc.callServerTool('update_browser_prefs', args);
    applyPinMutationPayload(res.structuredContent);
    onSuccess();
  } catch (err) {
    showToast(humanizeErrorMessage(err, '更新收藏失败'), true);
  }
}

function togglePinPath(targetPath) {
  return enqueuePinMutation(() => {
    const isPinned = isPinnedPath(targetPath);
    return requestPinUpdate(isPinned ? { unpinPath: targetPath } : { pinPath: targetPath }, () => {
      if (samePath(targetPath, state.currentPath)) {
        el.btnPin.classList.remove('ui-star-pop', 'ui-star-unpin');
        replayAnimClass(el.btnPin, isPinned ? 'ui-star-unpin' : 'ui-star-pop');
      }
      if (isPinned) {
        showToast('已取消收藏目录', false, {
          actionLabel: '撤销',
          onAction: () => enqueuePinMutation(() => requestPinUpdate({ pinPath: targetPath }, () => showToast('已恢复收藏'))),
        });
      } else {
        showToast('已收藏到快捷栏');
      }
    });
  });
}

function unpinExplicitPath(targetPath) {
  return enqueuePinMutation(() =>
    requestPinUpdate({ unpinPath: targetPath }, () =>
      showToast('已移除收藏', false, {
        actionLabel: '撤销',
        onAction: () => enqueuePinMutation(() => requestPinUpdate({ pinPath: targetPath }, () => showToast('已恢复收藏'))),
      })
    )
  );
}

function ensureRowActions(row) {
  if (!row || row.dataset?.hasRowActions === '1') return null;
  const targetPath = row.dataset?.path;
  if (!targetPath) return null;
  if (state.renamingPath && samePath(state.renamingPath, targetPath)) return null;
  const item = itemByKey.get(normalizeUiPath(targetPath));
  if (!item) return null;
  const actionsEl = createItemRowActions({
    item,
    rowEl: row,
    canPreview: rpc.canPreview(),
    preferQuickLook: true,
    actions,
    onQuickLook: (targetItem) => openQuickLook(targetItem, row, { forceModal: true }),
    className: 'row-actions',
  });
  const allowTab = state.selectedPaths.size <= 1 && row === activeTabRow;
  for (const btn of actionsEl.querySelectorAll('button')) {
    btn.tabIndex = allowTab ? 0 : -1;
  }
  row.appendChild(actionsEl);
  row.dataset.hasRowActions = '1';
  return actionsEl;
}

function syncRowActionsTabindex() {
  if (!rowByKey.size) {
    activeTabRow = null;
    return;
  }
  const multiSelected = state.selectedPaths.size > 1;
  let nextActiveRow = null;
  if (!multiSelected) {
    if (state.selectedPaths.size === 1) {
      const onlyKey = state.selectedPaths.values().next().value;
      const candidate = onlyKey ? rowByKey.get(onlyKey) || null : null;
      if (candidate && (!state.renamingPath || !samePath(state.renamingPath, candidate.dataset?.path))) {
        nextActiveRow = candidate;
      }
    } else {
      for (const row of rowByKey.values()) {
        if (!state.renamingPath || !samePath(state.renamingPath, row.dataset?.path)) {
          nextActiveRow = row;
          break;
        }
      }
    }
  }

  if (nextActiveRow) {
    ensureRowActions(nextActiveRow);
  }
  if (activeTabRow && activeTabRow !== nextActiveRow) {
    for (const btn of activeTabRow.querySelectorAll('.row-actions button')) {
      btn.tabIndex = -1;
    }
  }
  if (nextActiveRow) {
    for (const btn of nextActiveRow.querySelectorAll('.row-actions button')) {
      btn.tabIndex = 0;
    }
  }
  activeTabRow = nextActiveRow;
}

function syncSelectionDom() {
  el.listContainer.classList.toggle('is-multi-select', state.selectedPaths.size > 1);

  for (const prevKey of renderedSelectedKeys) {
    if (!state.selectedPaths.has(prevKey)) {
      const prevRow = rowByKey.get(prevKey);
      if (prevRow) prevRow.classList.remove('selected');
    }
  }
  const nextRenderedSelected = new Set();
  for (const key of state.selectedPaths) {
    const row = rowByKey.get(key);
    if (!row) continue;
    nextRenderedSelected.add(key);
    if (!renderedSelectedKeys.has(key)) {
      row.classList.add('selected');
    }
  }
  renderedSelectedKeys = nextRenderedSelected;

  const nextCurrentKey = state.selectedPath ? normalizeUiPath(state.selectedPath) : null;
  const matchedRow = nextCurrentKey ? rowByKey.get(nextCurrentKey) || null : null;
  if (renderedCurrentKey && renderedCurrentKey !== nextCurrentKey) {
    const prevCurrentRow = rowByKey.get(renderedCurrentKey);
    if (prevCurrentRow) prevCurrentRow.removeAttribute('aria-current');
  }
  if (matchedRow) {
    matchedRow.setAttribute('aria-current', 'true');
    renderedCurrentKey = nextCurrentKey;
  } else {
    renderedCurrentKey = null;
  }

  syncRowActionsTabindex();
  renderBatchBar();
  updateHintStrip();
  scheduleSplitPreviewForSelection();
  return matchedRow;
}

function selectItemByPath(targetPath, scrollIntoView = false) {
  state.selectedPath = targetPath;
  state.selectionAnchorPath = targetPath;
  state.selectedPaths = targetPath ? new Set([normalizeUiPath(targetPath)]) : new Set();
  const matchedRow = syncSelectionDom();
  if (scrollIntoView && matchedRow && typeof matchedRow.scrollIntoView === 'function') {
    matchedRow.scrollIntoView({ block: 'nearest' });
  }
  return matchedRow;
}

function toggleSelectItem(targetPath) {
  const key = normalizeUiPath(targetPath);
  if (state.selectedPaths.has(key)) {
    state.selectedPaths.delete(key);
    if (samePath(state.selectedPath, targetPath)) {
      const remaining = getSelectedItems();
      state.selectedPath = remaining.length ? remaining[remaining.length - 1].path : null;
    }
  } else {
    state.selectedPaths.add(key);
    state.selectedPath = targetPath;
    state.selectionAnchorPath = targetPath;
  }
  syncSelectionDom();
}

function selectRangeToPath(targetPath, scrollIntoView = false) {
  const items = getCurrentItems();
  const targetIdx = items.findIndex((it) => samePath(it.path, targetPath));
  if (targetIdx < 0) return null;
  const anchorIdx = state.selectionAnchorPath
    ? items.findIndex((it) => samePath(it.path, state.selectionAnchorPath))
    : -1;
  const start = anchorIdx >= 0 ? Math.min(anchorIdx, targetIdx) : targetIdx;
  const end = anchorIdx >= 0 ? Math.max(anchorIdx, targetIdx) : targetIdx;
  state.selectedPaths = new Set();
  for (let i = start; i <= end; i += 1) {
    state.selectedPaths.add(normalizeUiPath(items[i].path));
  }
  state.selectedPath = targetPath;
  if (anchorIdx < 0) state.selectionAnchorPath = targetPath;
  const matchedRow = syncSelectionDom();
  if (scrollIntoView && matchedRow && typeof matchedRow.scrollIntoView === 'function') {
    matchedRow.scrollIntoView({ block: 'nearest' });
  }
  return matchedRow;
}

function selectAllItems() {
  const items = getCurrentItems();
  if (!items.length) return;
  state.selectedPaths = new Set(items.map((it) => normalizeUiPath(it.path)));
  if (!state.selectedPath) state.selectedPath = items[0].path;
  if (!state.selectionAnchorPath) state.selectionAnchorPath = items[0].path;
  syncSelectionDom();
}

async function refreshCacheStatsUi() {
  if (cacheStatsPending) return;
  cacheStatsPending = true;
  try {
    const res = await rpc.callServerTool('manage_pasted_cache', { action: 'stats' });
    const sc = res?.structuredContent;
    if (!sc) return;
    const count = Number.isFinite(sc.unreferencedCount) ? sc.unreferencedCount : 0;
    lastCacheUnreferencedCount = count;
    const wasFocused = document.activeElement === el.btnCleanCache;
    el.btnCleanCache.textContent = count > 0
      ? `清理截图缓存 (${count})`
      : '清理截图缓存';
    el.btnCleanCache.classList.toggle('is-idle', !(count > 0));
    el.btnCleanCache.disabled = cleanCachePending || count === 0;
    el.btnCleanCache.title = count > 0
      ? `可清理 ${count} 个未引用截图${sc.unreferencedBytes ? `（约 ${formatSize(sc.unreferencedBytes)}）` : ''}`
      : '当前没有未引用的临时截图';
    if (wasFocused && el.btnCleanCache.disabled) {
      focusPrefsFallback();
    }
  } catch {
    // Non-fatal cache stats failure.
  } finally {
    cacheStatsPending = false;
  }
}

async function cleanPastedCache() {
  if (cleanCachePending || el.btnCleanCache.disabled) return;
  const wasFocused = document.activeElement === el.btnCleanCache;
  const prevLabel = el.btnCleanCache.textContent;
  cleanCachePending = true;
  el.btnCleanCache.disabled = true;
  el.btnCleanCache.textContent = '清理中…';
  try {
    const res = await rpc.callServerTool('manage_pasted_cache', { action: 'prune' });
    const sc = res?.structuredContent;
    if (sc && sc.removed > 0) {
      showToast(`已清理 ${sc.removed} 个未引用截图（释放 ${formatSize(sc.freedBytes)}）`);
    } else {
      showToast('没有需要清理的未引用截图');
    }
    await refreshCacheStatsUi();
  } catch (err) {
    showToast(`清理缓存失败：${humanizeErrorMessage(err)}`, true);
  } finally {
    cleanCachePending = false;
    el.btnCleanCache.disabled = lastCacheUnreferencedCount === 0;
    if (el.btnCleanCache.textContent === '清理中…') {
      el.btnCleanCache.textContent = prevLabel || '清理截图缓存';
    }
    if (wasFocused && (el.btnCleanCache.disabled || isFocusLost())) {
      focusPrefsFallback();
    }
  }
}

function syncQuickLookNav() {
  if (!el.qlNavGroup) return;
  const items = getCurrentItems();
  const idx = state.quickLookItem
    ? items.findIndex((it) => samePath(it.path, state.quickLookItem.path))
    : -1;
  const show = items.length > 1 && idx >= 0;
  el.qlNavGroup.style.display = show ? 'inline-flex' : 'none';
  if (!show) {
    lastQlNavIndex = null;
    return;
  }
  if (el.qlNavPos) {
    el.qlNavPos.textContent = `${idx + 1} / ${items.length}`;
    if (lastQlNavIndex !== null && lastQlNavIndex !== idx) {
      pulseCount(el.qlNavPos, idx - lastQlNavIndex);
    }
  }
  lastQlNavIndex = idx;
  if (el.btnQlPrev) el.btnQlPrev.disabled = idx <= 0;
  if (el.btnQlNext) el.btnQlNext.disabled = idx >= items.length - 1;
}

function syncQuickLookFooterActions(item, preview = null) {
  const meta = preview?.meta || item || {};
  const isDir = preview ? preview.kind === 'directory' : Boolean(meta.isDirectory);
  const isMissingOrBroken = Boolean(
    meta.exists === false || meta.isBrokenLink || item?.exists === false || item?.isBrokenLink
  );
  if (el.btnQlAux) {
    el.btnQlAux.style.display =
      !isDir && !isMissingOrBroken && (meta.fileUri || item?.fileUri) && rpc.canPreview()
        ? 'inline-flex'
        : 'none';
  }
  if (el.btnQlReveal) {
    el.btnQlReveal.style.display = isMissingOrBroken ? 'none' : 'inline-flex';
  }
  if (el.btnQlEditor) {
    el.btnQlEditor.style.display = !isDir && !isMissingOrBroken ? 'inline-flex' : 'none';
  }
  if (el.btnQlOpen) {
    el.btnQlOpen.style.display = isMissingOrBroken ? 'none' : 'inline-flex';
    el.btnQlOpen.textContent = isDir ? '打开文件夹' : '默认打开';
    el.btnQlOpen.title = isDir ? '在资源管理器中打开文件夹' : '使用系统默认程序打开';
  }
}

function stepQuickLookItem(delta) {
  if (!state.quickLookItem || !isQuickLookActive()) return false;
  const items = getCurrentItems();
  const idx = items.findIndex((it) => samePath(it.path, state.quickLookItem.path));
  if (idx < 0) return false;
  const nextIdx = idx + delta;
  if (nextIdx < 0 || nextIdx >= items.length) return false;
  const nextItem = items[nextIdx];
  const inModal = Boolean(el.quickLookDialog && el.quickLookDialog.open);
  selectItemByPath(nextItem.path, true);
  cancelSplitPreviewTimer();
  openQuickLook(nextItem, null, {
    keepFocus: true,
    dir: delta > 0 ? 'forward' : 'back',
    inSplitPane: !inModal && isSplitPreviewActive(),
    forceModal: inModal,
  });
  return true;
}

function openQuickLook(item, triggerEl = null, { keepFocus = false, dir = null, inSplitPane = false, forceModal = false } = {}) {
  if (!item || !item.path) return;
  if (typeof cancelQuickLookCloseWait === 'function') {
    cancelQuickLookCloseWait();
    cancelQuickLookCloseWait = null;
  }
  cancelSplitPreviewTimer();
  const useSplitPane = !forceModal && Boolean(inSplitPane || isSplitPreviewActive());
  pendingQuickLookDir = dir || null;
  ctxMenu.close();
  cleanupActiveHtmlPreview();
  cleanupQuickLookZoomPan();
  const wasOpen = Boolean(el.quickLookDialog.open);
  const focusWasInPreview = Boolean(
    document.activeElement &&
      el.previewPane &&
      typeof el.previewPane.contains === 'function' &&
      el.previewPane.contains(document.activeElement)
  );
  state.quickLookItem = item;
  state.quickLookStatus = 'loading';
  quickLookInFlight = true;
  quickLookTextReloading = false;
  quickLookOcrReqSeq += 1;
  quickLookOcrInFlight = false;
  if (el.quickLookDialog) {
    el.quickLookDialog.classList.toggle('is-compact', Boolean(item.isDirectory));
  }
  setQuickLookHeader(item.name || item.path, item.ext || '');
  syncQuickLookNav();
  el.qlBody.replaceChildren();
  const loading = document.createElement('div');
  loading.className = 'ql-placeholder';
  loading.textContent = '正在加载预览…';
  el.qlBody.appendChild(loading);
  el.qlMeta.textContent = item.path;
  const itemExtLower = (item.ext || '').toLowerCase();
  const showInitialOcr = isImageFile(item) && itemExtLower !== '.svg' && !item.isBrokenLink && item.exists !== false;
  const showInitialCopyImage = showInitialOcr && isCopyablePixelImage(item);
  if (el.btnQlCopyImage) {
    el.btnQlCopyImage.style.display = showInitialCopyImage ? 'inline-flex' : 'none';
  }
  if (el.btnQlOcr) {
    el.btnQlOcr.style.display = showInitialOcr ? 'inline-flex' : 'none';
    el.btnQlOcr.removeAttribute('aria-disabled');
    el.btnQlOcr.textContent = '识别文字';
  }
  syncQuickLookFooterActions(item);

  if (useSplitPane) {
    if (wasOpen) {
      closeQuickLookDialogSilently();
    }
    moveQuickLookSurfaceTo(el.previewPane);
    if (el.btnQlClose) el.btnQlClose.style.display = 'none';
    syncSplitPreviewPaneContentVisibility();
    if (!keepFocus && el.previewPane && typeof el.previewPane.focus === 'function') {
      el.previewPane.focus({ preventScroll: true });
    } else if (
      keepFocus &&
      focusWasInPreview &&
      isFocusLost() &&
      el.previewPane &&
      typeof el.previewPane.focus === 'function'
    ) {
      el.previewPane.focus({ preventScroll: true });
    }
  } else {
    moveQuickLookSurfaceTo(el.quickLookDialog);
    if (el.qlSurface) el.qlSurface.style.display = '';
    if (el.btnQlClose) el.btnQlClose.style.display = '';
    if (!wasOpen) {
      suppressQuickLookCloseClear = false;
      const originEl =
        triggerEl ||
        getBrowserRowByPath(item.path) ||
        document.activeElement;
      openModalDialog(el.quickLookDialog, originEl);
    }
    if (!keepFocus && typeof el.quickLookDialog.focus === 'function') {
      el.quickLookDialog.focus({ preventScroll: true });
    } else if (keepFocus && isFocusLost() && typeof el.quickLookDialog.focus === 'function') {
      el.quickLookDialog.focus({ preventScroll: true });
    }
  }

  const seq = ++quickLookReqSeq;
  const sessionSeq = ++quickLookSessionSeq;
  if (isHtmlQuickLookItem(item)) {
    openHtmlQuickLook(item, seq, sessionSeq);
    return;
  }
  runQuickLookToolCall(item, seq, 'preview_file_content', { path: item.path }, {
    errorPrefix: '加载预览失败',
    onSuccess: (res) => {
      const preview = res?.structuredContent?.preview;
      if (!preview) {
        state.quickLookStatus = 'error';
        setEmptyMessage(el.qlBody, '无法读取文件预览', 'ql-placeholder');
        consumeQuickLookDirEnter();
        return;
      }
      renderQuickLookBody(preview, item, seq, sessionSeq, { requestedEncoding: 'auto' });
    },
  });
}

function reloadQuickLookText(
  item,
  { mode = 'head', encoding = 'auto', onError = null, focusSelector = null, forcePlain = false, initialMode = null } = {},
  sessionSeq = quickLookSessionSeq
) {
  if (!item || !item.path || quickLookTextReloading) return;
  const focusHost = getQuickLookFocusHost();
  const focusWasInQl = Boolean(
    document.activeElement &&
      focusHost &&
      typeof focusHost.contains === 'function' &&
      focusHost.contains(document.activeElement)
  );
  const statusEls = el.qlBody && typeof el.qlBody.querySelectorAll === 'function'
    ? Array.from(el.qlBody.querySelectorAll('.ql-text-status'))
    : [];
  const prevStatuses = statusEls.map((node) => [node, node.textContent]);
  for (const node of statusEls) {
    node.textContent = '正在加载…';
  }
  const seq = ++quickLookReqSeq;
  quickLookInFlight = true;
  quickLookTextReloading = true;
  state.quickLookStatus = 'loading';
  const args = { path: item.path };
  if (mode === 'tail') args.mode = 'tail';
  if (encoding && encoding !== 'auto') args.encoding = encoding;
  rpc.callServerTool('preview_file_content', args)
    .then((res) => {
      if (seq !== quickLookReqSeq || sessionSeq !== quickLookSessionSeq || state.quickLookItem !== item || !isQuickLookActive()) {
        return;
      }
      quickLookInFlight = false;
      quickLookTextReloading = false;
      const preview = res?.structuredContent?.preview;
      if (!preview) {
        state.quickLookStatus = 'ready';
        for (const [node, text] of prevStatuses) {
          if (node.isConnected !== false) node.textContent = text;
        }
        if (typeof onError === 'function') onError();
        showToast('无法重新读取预览内容', true);
        return;
      }
      state.quickLookStatus = 'ready';
      renderQuickLookBody(preview, item, seq, sessionSeq, {
        requestedEncoding: encoding || 'auto',
        forcePlain: Boolean(forcePlain),
        initialMode,
      });
      if (focusWasInQl && isFocusLost()) {
        const target = focusSelector ? el.qlBody?.querySelector?.(focusSelector) : null;
        if (!focusIfAvailable(target)) {
          focusIfAvailable(getQuickLookFocusHost());
        }
      }
    })
    .catch((err) => {
      if (seq !== quickLookReqSeq || sessionSeq !== quickLookSessionSeq || state.quickLookItem !== item) return;
      quickLookInFlight = false;
      quickLookTextReloading = false;
      state.quickLookStatus = 'ready';
      for (const [node, text] of prevStatuses) {
        if (node.isConnected !== false) node.textContent = text;
      }
      if (typeof onError === 'function') onError();
      showToast(`重新加载预览失败：${humanizeErrorMessage(err)}`, true);
    });
}

function suggestNewFolderName() {
  const base = '新建文件夹';
  const existing = new Set(
    (state.entries || []).map((entry) => String(entry && entry.name ? entry.name : '').toLowerCase())
  );
  if (!existing.has(base.toLowerCase())) return base;
  for (let i = 2; i <= 999; i += 1) {
    const candidate = `${base} (${i})`;
    if (!existing.has(candidate.toLowerCase())) return candidate;
  }
  return base;
}

function suggestNewFileName() {
  const existing = new Set(state.entries.map((e) => (e.name || '').toLowerCase()));
  const base = '新建文件';
  const ext = '.txt';
  if (!existing.has(`${base}${ext}`.toLowerCase())) return `${base}${ext}`;
  for (let i = 2; i <= 99; i += 1) {
    const candidate = `${base} (${i})${ext}`;
    if (!existing.has(candidate.toLowerCase())) return candidate;
  }
  return `${base}${ext}`;
}

function openNewFileDialog() {
  if (state.mode !== 'directory' || !state.currentPath) return;
  ctxMenu.close();
  actionDialogReqSeq += 1;
  state.actionDialogBusy = false;
  state.pendingDialogAction = { type: 'new_file', parentDir: state.currentPath };
  el.actionDialogTitle.textContent = '新建文件';
  el.actionDialogDesc.textContent = `在当前目录创建空白文件：${state.currentPath}`;
  el.actionDialogInput.style.display = 'block';
  el.actionDialogInput.disabled = false;
  el.actionDialogInput.setAttribute('aria-label', '文件名称');
  const suggested = suggestNewFileName();
  el.actionDialogInput.value = suggested;
  setActionDialogError('');
  el.actionDialogList.style.display = 'none';
  el.actionDialogList.replaceChildren();
  el.actionDialog.setAttribute('closedby', 'any');
  el.actionDialog.setAttribute('aria-busy', 'false');
  el.btnActionCancel.disabled = false;
  el.btnActionConfirm.disabled = false;
  el.btnActionConfirm.textContent = '创建';
  el.btnActionConfirm.className = 'pill-btn solid-primary';
  openModalDialog(el.actionDialog, el.btnNewFile || el.btnNewFolder);
  el.actionDialogInput.focus();
  const dotIdx = suggested.lastIndexOf('.');
  if (dotIdx > 0 && typeof el.actionDialogInput.setSelectionRange === 'function') {
    el.actionDialogInput.setSelectionRange(0, dotIdx);
  } else {
    el.actionDialogInput.select();
  }
}

function syncCutRowClasses() {
  if (!el.listContainer || typeof el.listContainer.querySelectorAll !== 'function') return;
  for (const row of el.listContainer.querySelectorAll('.file-row')) {
    const key = normalizeUiPath(row.dataset?.path || '');
    row.classList.toggle('is-cut', Boolean(key && state.cutPaths.has(key)));
  }
}

function clearCutVisualState() {
  if (state.cutPaths.size === 0) return;
  state.cutPaths.clear();
  syncCutRowClasses();
}

async function cutBrowserItems(items) {
  const targets = (Array.isArray(items) ? items : [items])
    .filter((it) => it && it.path && it.exists !== false && !it.isBrokenLink);
  if (!targets.length) {
    showToast('没有可剪切的现存文件', true);
    return false;
  }
  const ok = targets.length === 1
    ? await actions.copyFile(targets[0], getBrowserRowByPath(targets[0].path), { cut: true })
    : await actions.copyFiles(targets.map((it) => it.path), null, { cut: true });
  if (ok) {
    state.cutPaths = new Set(targets.map((it) => normalizeUiPath(it.path)).filter(Boolean));
    syncCutRowClasses();
  }
  return ok;
}

async function pasteIntoCurrentDir() {
  if (state.mode !== 'directory' || !state.currentPath) return false;
  if (state.pasteBusy) {
    showToast('正在粘贴，请稍候…');
    return false;
  }
  const destDir = state.currentPath;
  state.pasteBusy = true;
  if (el.btnPaste) el.btnPaste.setAttribute('aria-disabled', 'true');
  let settled = false;
  clearTimeout(activePastePendingTimer);
  activePastePendingTimer = setTimeout(() => {
    activePastePendingTimer = null;
    if (settled || browserDisposed) return;
    showToast('正在粘贴…', false, { duration: 15000 });
  }, 220);
  try {
    const res = await rpc.callServerTool('paste_entries', { destDir }, { timeoutMs: 50000 });
    const sc = res?.structuredContent || {};
    clearCutVisualState();
    if (sc.mode === 'image') {
      const savedName = sc.name || (sc.highlightPath ? getBrowserBaseName(sc.highlightPath) : '剪贴板图片');
      showToast(`已将剪贴板图片保存为 ${savedName}`);
    } else {
      const verb = sc.mode === 'move' ? '移动' : '复制';
      const count = typeof sc.count === 'number' ? sc.count : 0;
      const skipped = typeof sc.skipped === 'number' ? sc.skipped : 0;
      const skipNote = skipped > 0 ? `（跳过 ${skipped} 项）` : '';
      if (sc.mode === 'move' && count === 0 && skipped === 0) {
        showToast('文件已在当前目录，无需移动');
      } else {
        showToast(`已${verb} ${count} 项到当前目录${skipNote}`);
      }
    }
    if (isStillInDirectoryView(destDir)) {
      await loadDirectory(state.currentPath, {
        recordHistory: false,
        preserveQuery: true,
        highlightPath: sc.highlightPath || sc.path || null,
      });
    }
    return true;
  } catch (err) {
    showToast(`粘贴失败：${humanizeErrorMessage(err)}`, true);
    return false;
  } finally {
    settled = true;
    clearTimeout(activePastePendingTimer);
    activePastePendingTimer = null;
    state.pasteBusy = false;
    if (el.btnPaste) el.btnPaste.removeAttribute('aria-disabled');
  }
}

async function compressBrowserItemsToZip(items, { copyToClipboard = false, triggerEl = null } = {}) {
  if (state.zipBusy) return false;
  const targets = (Array.isArray(items) ? items : [items])
    .filter((it) => it && it.path && it.exists !== false && !it.isBrokenLink);
  if (!targets.length) {
    showToast('没有可打包的现存文件或文件夹', true);
    return false;
  }
  const destDir = state.mode === 'directory' && state.currentPath ? state.currentPath : null;
  state.zipBusy = true;
  if (el.btnBatchZip) el.btnBatchZip.setAttribute('aria-disabled', 'true');
  if (el.btnBatchZipCopy) el.btnBatchZipCopy.setAttribute('aria-disabled', 'true');
  showToast(copyToClipboard ? `正在打包 ${targets.length} 项并复制到剪贴板…` : `正在打包 ${targets.length} 项为 ZIP…`);
  try {
    const args = { paths: targets.map((it) => it.path) };
    if (destDir) args.destDir = destDir;
    if (copyToClipboard) args.copyToClipboard = true;
    const res = await rpc.callServerTool('compress_to_zip', args, { timeoutMs: 65000 });
    const sc = res?.structuredContent || {};
    const zipName = sc.name || 'archive.zip';
    const entryCount = sc.entryCount || targets.length;
    if (copyToClipboard) {
      if (sc.copiedToClipboard === false) {
        showToast(`已打包生成 ${zipName}（共 ${entryCount} 项），但复制到剪贴板失败`, true);
      } else {
        clearCutVisualState();
        showToast(`已打包生成 ${zipName}（共 ${entryCount} 项）并复制到剪贴板`);
        if (triggerEl && String(triggerEl.tagName || '').toUpperCase() === 'BUTTON') {
          flashButtonCopied(triggerEl);
        }
      }
    } else {
      showToast(`已打包生成 ${zipName}（共 ${entryCount} 项）`);
    }
    if (destDir && isStillInDirectoryView(destDir)) {
      await loadDirectory(state.currentPath, {
        recordHistory: false,
        preserveQuery: true,
        highlightPath: sc.path || null,
      });
    }
    return true;
  } catch (err) {
    showToast(`打包 ZIP 失败：${humanizeErrorMessage(err)}`, true);
    return false;
  } finally {
    state.zipBusy = false;
    if (el.btnBatchZip) el.btnBatchZip.removeAttribute('aria-disabled');
    if (el.btnBatchZipCopy) el.btnBatchZipCopy.removeAttribute('aria-disabled');
  }
}

function openNewFolderDialog() {
  if (state.mode !== 'directory' || !state.currentPath) return;
  ctxMenu.close();
  actionDialogReqSeq += 1;
  state.actionDialogBusy = false;
  state.pendingDialogAction = { type: 'new_folder', parentDir: state.currentPath };
  el.actionDialogTitle.textContent = '新建文件夹';
  el.actionDialogDesc.textContent = `在当前目录创建子文件夹：${state.currentPath}`;
  el.actionDialogInput.style.display = 'block';
  el.actionDialogInput.disabled = false;
  el.actionDialogInput.setAttribute('aria-label', '文件夹名称');
  el.actionDialogInput.value = suggestNewFolderName();
  setActionDialogError('');
  el.actionDialogList.style.display = 'none';
  el.actionDialogList.replaceChildren();
  el.actionDialog.setAttribute('closedby', 'any');
  el.actionDialog.setAttribute('aria-busy', 'false');
  el.btnActionCancel.disabled = false;
  el.btnActionConfirm.disabled = false;
  el.btnActionConfirm.textContent = '创建';
  el.btnActionConfirm.className = 'pill-btn solid-primary';
  openModalDialog(el.actionDialog, el.btnNewFolder);
  el.actionDialogInput.focus();
  el.actionDialogInput.select();
}

function getTrashBlockReason(paths) {
  const list = Array.isArray(paths) ? paths : [paths];
  for (const raw of list) {
    const p = String(raw || '').trim();
    if (!p) continue;
    if (/^(?:\\\\|\/\/)/.test(p)) {
      return '网络路径不支持安全移入回收站（为防止永久删除已拦截）';
    }
    if (/^[a-zA-Z]:[\\/]*$/.test(p) || p === '/' || p === '\\') {
      return '不能将磁盘根目录移入回收站';
    }
    const driveMatch = /^([a-zA-Z]):/.exec(p);
    if (driveMatch && Array.isArray(state.roots)) {
      const prefix = `${driveMatch[1].toLowerCase()}:`;
      const driveRoot = state.roots.find(
        (r) =>
          (r?.category === 'drive-network' || r?.category === 'drive') &&
          typeof r.path === 'string' &&
          r.path.toLowerCase().startsWith(prefix)
      );
      if (driveRoot) {
        const driveType = typeof driveRoot.driveType === 'string' ? driveRoot.driveType.toLowerCase() : '';
        if (driveRoot.category === 'drive-network' || driveRoot.badge === '网络' || driveType === 'network') {
          return '网络驱动器不支持安全移入回收站（为防止永久删除已拦截）';
        }
        if (
          driveRoot.badge === '移动' ||
          driveRoot.badge === '光驱' ||
          (driveType && driveType !== 'fixed')
        ) {
          return '非本地固定磁盘不支持安全移入回收站（为防止永久删除已拦截）';
        }
      }
    }
  }
  return null;
}

function openTrashConfirmDialog(items, triggerEl = null) {
  const targets = (Array.isArray(items) ? items : [items]).filter((it) => it && it.path);
  if (!targets.length) return;
  const blockReason = getTrashBlockReason(targets.map((it) => it.path));
  if (blockReason) {
    ctxMenu.close();
    showToast(blockReason, true);
    return;
  }
  ctxMenu.close();
  actionDialogReqSeq += 1;
  state.actionDialogBusy = false;
  state.pendingDialogAction = { type: 'trash', items: targets };
  el.actionDialogTitle.textContent = '移入回收站';
  const dirCount = targets.filter((it) => it.isDirectory).length;
  if (targets.length === 1) {
    el.actionDialogDesc.textContent = targets[0].isDirectory
      ? `确定将文件夹「${targets[0].name}」及其全部内容移入 Windows 回收站吗？（可在回收站还原）`
      : `确定将「${targets[0].name}」移入 Windows 回收站吗？（可在回收站还原）`;
  } else if (dirCount > 0) {
    el.actionDialogDesc.textContent = `确定将以下 ${targets.length} 项（含 ${dirCount} 个文件夹及其全部内容）移入 Windows 回收站吗？（可在回收站还原）`;
  } else {
    el.actionDialogDesc.textContent = `确定将以下 ${targets.length} 项移入 Windows 回收站吗？（可在回收站还原）`;
  }
  el.actionDialogInput.style.display = 'none';
  setActionDialogError('');
  el.actionDialogList.replaceChildren();
  if (targets.length > 1) {
    for (const it of targets.slice(0, 8)) {
      const li = document.createElement('li');
      li.textContent = `${it.name || it.path}${it.isDirectory ? '（文件夹）' : ''}`;
      el.actionDialogList.appendChild(li);
    }
    if (targets.length > 8) {
      const li = document.createElement('li');
      li.textContent = `… 以及其余 ${targets.length - 8} 项`;
      el.actionDialogList.appendChild(li);
    }
    el.actionDialogList.style.display = 'block';
  } else {
    el.actionDialogList.style.display = 'none';
  }
  el.actionDialog.setAttribute('closedby', 'any');
  el.actionDialog.setAttribute('aria-busy', 'false');
  el.btnActionCancel.disabled = false;
  el.btnActionConfirm.disabled = false;
  el.btnActionConfirm.textContent = '移入回收站';
  el.btnActionConfirm.className = 'pill-btn solid-danger';
  const originEl = triggerEl || document.activeElement;
  openModalDialog(el.actionDialog, originEl);
  el.btnActionCancel.focus();
}

function replaceBrowserRowByPath(targetPath) {
  if (!targetPath || state.mode !== 'directory') return false;
  const key = normalizeUiPath(targetPath);
  const oldRow = rowByKey.get(key) || null;
  const item = itemByKey.get(key) || null;
  if (!oldRow || oldRow.isConnected === false || !item || typeof oldRow.replaceWith !== 'function') {
    return false;
  }
  const isGridView = isGridViewActive();
  const newRow = createBrowserRow(item, true, { eagerActions: !isLazyRowActionsMode, isGridView });
  oldRow.replaceWith(newRow);
  rowByKey.set(key, newRow);
  if (isGridView) {
    const thumbImg = newRow.querySelector('.grid-thumb-img');
    if (thumbImg && thumbImg.dataset?.thumbLoaded !== '1') {
      observeGridThumbElement(thumbImg, item);
    }
  }
  if (activeTabRow === oldRow) {
    activeTabRow = null;
  }
  syncRowActionsTabindex();
  return true;
}

function startInlineRename(item) {
  if (!item || !item.path || state.mode !== 'directory') return;
  if (state.renamingSubmitting && state.renamingPath && samePath(state.renamingPath, item.path)) {
    return;
  }
  ctxMenu.close();
  inlineRenameSeq += 1;
  const prevPath = state.renamingPath;
  if (prevPath && !samePath(prevPath, item.path)) {
    state.renamingPath = null;
    state.renamingSubmitting = false;
    restoreInlineRenameRow(prevPath);
  }
  state.renamingPath = item.path;
  state.renamingSubmitting = false;
  if (!replaceBrowserRowByPath(item.path)) {
    renderList();
  }
  const targetRow = getBrowserRowByPath(item.path);
  const input = targetRow
    ? targetRow.querySelector('.inline-rename-input')
    : el.listContainer.querySelector('.inline-rename-input');
  if (input) {
    input.focus();
    const dotIdx = !item.isDirectory ? item.name.lastIndexOf('.') : -1;
    if (dotIdx > 0 && typeof input.setSelectionRange === 'function') {
      input.setSelectionRange(0, dotIdx);
    } else if (typeof input.select === 'function') {
      input.select();
    }
  }
}

function restoreInlineRenameRow(targetPath) {
  return replaceBrowserRowByPath(targetPath);
}

function cancelInlineRename({ restoreFocus = false } = {}) {
  const pendingDir = inlineRenameNeedsRefreshDir;
  inlineRenameNeedsRefreshDir = null;
  if (state.renamingPath && !state.renamingSubmitting) {
    const prevPath = state.renamingPath;
    inlineRenameSeq += 1;
    state.renamingPath = null;
    if (!(pendingDir && isStillInDirectoryView(pendingDir)) && !restoreInlineRenameRow(prevPath)) {
      renderList();
    }
  }
  if (restoreFocus && typeof el.listContainer.focus === 'function') {
    el.listContainer.focus({ preventScroll: true });
  }
  if (pendingDir && isStillInDirectoryView(pendingDir)) {
    loadDirectory(state.currentPath, { recordHistory: false, preserveQuery: true });
  }
}

async function commitInlineRename(item, rawName, { restoreFocus = false, inputEl = null } = {}) {
  if (!state.renamingPath || !samePath(state.renamingPath, item.path) || state.renamingSubmitting) return;
  const nextName = String(rawName || '').trim();
  const seq = ++inlineRenameSeq;
  const sourceDir = state.currentPath;
  if (!nextName || nextName === item.name) {
    const prevPath = state.renamingPath;
    state.renamingPath = null;
    state.renamingSubmitting = false;
    const pendingDir = inlineRenameNeedsRefreshDir;
    inlineRenameNeedsRefreshDir = null;
    if (pendingDir && isStillInDirectoryView(pendingDir)) {
      if (restoreFocus && typeof el.listContainer.focus === 'function') {
        el.listContainer.focus({ preventScroll: true });
      }
      await loadDirectory(state.currentPath, { recordHistory: false, preserveQuery: true });
      return;
    }
    if (!restoreInlineRenameRow(prevPath)) {
      renderList();
    }
    if (restoreFocus && typeof el.listContainer.focus === 'function') {
      el.listContainer.focus({ preventScroll: true });
    }
    return;
  }
  state.renamingSubmitting = true;
  if (inputEl) inputEl.disabled = true;
  try {
    const res = await rpc.callServerTool('rename_entry', { path: item.path, newName: nextName });
    const newPath = res?.structuredContent?.newPath || null;
    const isCurrent = seq === inlineRenameSeq;
    if (isCurrent && state.renamingPath && samePath(state.renamingPath, item.path)) {
      state.renamingPath = null;
      state.renamingSubmitting = false;
    }
    showToast(
      `已重命名为：${nextName}`,
      false,
      newPath
        ? {
            actionLabel: '撤销',
            onAction: async () => {
              try {
                const undoRes = await rpc.callServerTool('rename_entry', {
                  path: newPath,
                  newName: item.name,
                });
                const restoredPath = undoRes?.structuredContent?.newPath || item.path;
                showToast(`已恢复原名称：${item.name}`);
                if (isStillInDirectoryView(sourceDir) && !state.renamingPath) {
                  await loadDirectory(state.currentPath, {
                    recordHistory: false,
                    preserveQuery: true,
                    highlightPath: restoredPath,
                  });
                }
              } catch (undoErr) {
                showToast(`撤销重命名失败：${humanizeErrorMessage(undoErr)}`, true);
              }
            },
          }
        : null
    );
    if (isStillInDirectoryView(sourceDir)) {
      if (!state.renamingPath) {
        inlineRenameNeedsRefreshDir = null;
        await loadDirectory(state.currentPath, {
          recordHistory: false,
          preserveQuery: true,
          highlightPath: isCurrent ? newPath : null,
        });
      } else {
        inlineRenameNeedsRefreshDir = sourceDir;
      }
    }
  } catch (err) {
    const isCurrent = seq === inlineRenameSeq;
    const pendingDir = inlineRenameNeedsRefreshDir;
    const canKeepInputOpen =
      isCurrent &&
      state.renamingPath &&
      samePath(state.renamingPath, item.path) &&
      isStillInDirectoryView(sourceDir) &&
      inputEl &&
      inputEl.isConnected !== false;
    if (canKeepInputOpen) {
      state.renamingSubmitting = false;
      inputEl.disabled = false;
      triggerShake(inputEl);
      if (typeof inputEl.focus === 'function') inputEl.focus();
      if (typeof inputEl.select === 'function') inputEl.select();
      showToast(humanizeErrorMessage(err, '重命名失败'), true);
      return;
    }
    if (isCurrent && state.renamingPath && samePath(state.renamingPath, item.path)) {
      const prevPath = state.renamingPath;
      state.renamingPath = null;
      state.renamingSubmitting = false;
      if (isStillInDirectoryView(sourceDir)) {
        if (pendingDir && samePath(pendingDir, sourceDir)) {
          inlineRenameNeedsRefreshDir = null;
          loadDirectory(state.currentPath, { recordHistory: false, preserveQuery: true });
        } else if (!restoreInlineRenameRow(prevPath)) {
          renderList();
        }
      }
    }
    showToast(humanizeErrorMessage(err, '重命名失败'), true);
  } finally {
    if (
      seq === inlineRenameSeq &&
      !state.renamingPath &&
      restoreFocus &&
      typeof el.listContainer.focus === 'function' &&
      isFocusLost()
    ) {
      el.listContainer.focus({ preventScroll: true });
    }
  }
}
