const {
  normalizeUiPath,
  samePath,
  formatSize,
  formatTime,
  formatFullTime,
  formatItemRef,
  getIconName,
  isImageFile,
  isCopyablePixelImage,
  openModalDialog,
  closeModalDialog,
  positionSlidingIndicator,
  replayAnimClass,
  pulseCount,
  flashButtonCopied,
  announceAria,
  humanizeErrorMessage,
  isFocusLost,
  focusIfAvailable,
  setEmptyMessage,
  createStatusNotifier,
  isImeComposing,
  isInteractiveControlTarget,
  observeIndicatorResize,
  createDelayedSpinner,
  captureListFocus,
  restoreListFocus,
} = window.WinExplorerUtils;
const {
  openItemContextMenu,
  createItemRowActions,
  openItemDefault,
  findRowByPath,
  itemKeyFor,
  findRowByKey,
  getRowActionFocusCandidates,
} = window.WinExplorerItemUi;
const {
  isContextMenuShortcut,
  closestShortcutTarget,
  openAnchoredMenu,
} = window.WinExplorerMenu;

const state = {
  title: '产出文件列表',
  sourceDir: null,
  sourceMode: 'list',
  sourceDirectory: null,
  items: [],
  truncated: false,
  omittedCount: 0,
  totalCount: null,
  maxVisible: 5,
  collapsed: true,
  filterQuery: '',
  forceShowFilter: false,
  statusFilter: null,
  selectedPath: null,
  lastCheckedAnchorPath: null,
  checkedPaths: new Set(),
  receivedInitial: false,
  hasPayload: false,
  initialPayloadSignature: null,
  receivedToolInput: false,
  lastToolInputArgs: null,
  git: null,
  gitBase: null,
  gitCommits: [],
  gitCommitsLoadedFor: null,
  gitCommitsLoading: false,
  gitCommitsError: false,
  gitBaseSwitching: false,
  stagingBusy: false,
  diffs: new Map(),
  diffWrap: true,
  groupByDir: false,
  collapsedGroups: new Set(),
  lightboxItem: null,
  disposed: false,
};

const elChkSelectAll = document.getElementById('chk-select-all');
const elTitle = document.getElementById('title');
const elCountPill = document.getElementById('count-pill');
const elGitMetaPill = document.getElementById('git-meta-pill');
const elGitBaseSelect = document.getElementById('git-base-select');
const elGitSummary = document.getElementById('git-summary-stat');
const elBtnClearCheck = document.getElementById('btn-clear-check');
const elBtnStageSelected = document.getElementById('btn-stage-selected');
const elBtnUnstageSelected = document.getElementById('btn-unstage-selected');
const elBtnAttachAll = document.getElementById('btn-attach-all');
const elBtnChatSelected = document.getElementById('btn-chat-selected');
const elBtnRevealSelected = document.getElementById('btn-reveal-selected');
const elBtnCopyFiles = document.getElementById('btn-copy-files');
const elBtnCopyAll = document.getElementById('btn-copy-all');
const elBtnToggleAllDiffs = document.getElementById('btn-toggle-all-diffs');
const elBtnGroupDir = document.getElementById('btn-group-dir');
const elBtnDir = document.getElementById('btn-open-dir');
const elBtnMoreActions = document.getElementById('btn-more-actions');
const elMoreMenu = document.getElementById('inline-more-menu');
const elBtnRefresh = document.getElementById('btn-refresh');
const elStatusFilters = document.getElementById('status-filters');
const elFilterBar = document.getElementById('filter-bar');
const elFilterInput = document.getElementById('filter-input');
const elClearFilter = document.getElementById('btn-clear-filter');
const elSourceDirBar = document.getElementById('source-dir-bar');
const elList = document.getElementById('list');
const elCollapseBar = document.getElementById('collapse-bar');
const elStatus = document.getElementById('status-bar');
const elCard = document.getElementById('card');
const elCtxMenu = document.getElementById('ctx-menu');
const elInlineLightbox = document.getElementById('inline-img-lightbox');
const elInlineLbTitle = document.getElementById('inline-lb-title');
const elInlineLbMeta = document.getElementById('inline-lb-meta');
const elInlineLbBody = document.getElementById('inline-lb-body');
const elInlineLbImg = document.getElementById('inline-lb-img');
const elInlineLbLoading = document.getElementById('inline-lb-loading');
const elInlineLbStatus = document.getElementById('inline-lb-status');
const elBtnInlineLbClose = document.getElementById('btn-inline-lb-close');
const elBtnInlineLbReveal = document.getElementById('btn-inline-lb-reveal');
const elBtnInlineLbOpen = document.getElementById('btn-inline-lb-open');
const elBtnInlineLbCopy = document.getElementById('btn-inline-lb-copy');

const inlineThumbCache = new Map();
const inlineThumbInFlight = new Map();
let inlineThumbObserver = null;
let inlineThumbGen = 0;
let inlineLbReqSeq = 0;
let inlineLbCloseSeq = 0;
let cancelInlineLbWait = null;
let inlineLbStatusTimer = null;
let inlineLbReturnFocusEl = null;

const SAFE_SVG_DATA_URL_RE = /^data:image\/svg\+xml;base64,[a-z0-9+/=\s]+$/i;
let refreshGeneration = 0;
let gitBaseSwitchSeq = 0;
let pendingGitBase = null;
let gitCommitsReqSeq = 0;
let gitCommitsPreloadSeq = 0;
let gitCommitsIdleId = null;
let moreMenuOpen = false;
let moreMenuCloseSeq = 0;
let cancelMoreMenuWait = null;
let moreMenuExpandedHeight = false;
let moreMenuOutsideClickBound = false;
const refreshSpinner = createDelayedSpinner(elBtnRefresh, { delayMs: 160 });
let lastCheckedCount = 0;
let lastFilteredCount = null;
let lastGitTotalsKey = null;
let lastGitTotalSum = 0;
let pendingExpandRevealFrom = -1;
let pendingDiffMotion = null;
let pendingCollapseFlipRects = null;

const rpc = window.WinExplorerRpc.createBridge({
  appName: 'Win Explorer Inline Card',
  appVersion: '__APP_VERSION__',
  onToolInput: (params) => {
    state.receivedToolInput = true;
    const args = params && params.arguments;
    state.lastToolInputArgs = args && typeof args === 'object' ? args : null;
    if (args && typeof args.title === 'string' && args.title.trim()) {
      state.title = args.title.trim();
      elTitle.textContent = state.title;
    }
    if (!state.receivedInitial) recovery.schedule(2500);
  },
  onToolResult: (params) => {
    const errMsg = window.WinExplorerRpc.getToolResultError(params);
    if (errMsg) {
      inlineLoadSeq += 1;
      state.receivedInitial = true;
      recovery.cancel();
      state.hasPayload = false;
      state.initialPayloadSignature = null;
      showInlineErrorState(`加载失败：${humanizeErrorMessage(errMsg)}`);
      return;
    }
    const sc = params && params.structuredContent;
    if (!sc || typeof sc !== 'object') return;
    inlineLoadSeq += 1;
    state.receivedInitial = true;
    recovery.cancel();
    const signature = getInlinePayloadSignature(sc);
    if (state.hasPayload && state.initialPayloadSignature === signature) return;
    applyPayload(sc, signature);
  },
  onToolCancelled: () => {
    state.receivedToolInput = true;
    recovery.cancel();
    if (!state.receivedInitial) {
      setEmptyMessage(elList, '工具调用已取消', 'empty');
      reportSize();
    }
  },
  onHostContext: () => {
    reportSize();
  },
});

let inlineLoadSeq = 0;

function showInlineErrorState(message, onRetry = retryInlineLoad) {
  elCard.classList.remove('has-open-diff');
  setEmptyMessage(
    elList,
    message,
    'empty',
    typeof onRetry === 'function'
      ? [{ label: '重试', className: 'mini-btn', onClick: onRetry }]
      : null,
    { icon: 'warn' }
  );
  reportSize();
}

async function fetchInitialInlinePayload(isCurrent, { allowAfterInitial = false } = {}) {
  if (!isCurrent() || (!allowAfterInitial && state.receivedInitial)) return;
  try {
    const res = await rpc.callServerTool('show_files_inline', state.lastToolInputArgs || {});
    if (!isCurrent() || (!allowAfterInitial && state.receivedInitial)) return;
    const sc = res && res.structuredContent;
    if (sc && typeof sc === 'object') {
      state.receivedInitial = true;
      applyPayload(sc);
    } else {
      showInlineErrorState('加载失败：未返回文件列表');
    }
  } catch (err) {
    if (!isCurrent() || (!allowAfterInitial && state.receivedInitial)) return;
    showInlineErrorState(`加载失败：${humanizeErrorMessage(err)}`);
  } finally {
    if (isCurrent() && isFocusLost()) {
      focusIfAvailable(elList);
    }
  }
}

function retryInlineLoad() {
  if (state.disposed) return;
  const seq = ++inlineLoadSeq;
  recovery.cancel();
  setEmptyMessage(elList, '正在重新加载…', 'empty');
  if (isFocusLost()) focusIfAvailable(elList);
  reportSize();
  fetchInitialInlinePayload(() => !state.disposed && seq === inlineLoadSeq, { allowAfterInitial: true });
}

const recovery = rpc.createBootstrapRecovery(async (isCurrent) => {
  const seq = ++inlineLoadSeq;
  await fetchInitialInlinePayload(() => isCurrent() && !state.disposed && seq === inlineLoadSeq);
});

const sizeReporter = rpc.createSizeReporter({
  observeEl: elCard,
  scrollEl: elList,
  maxScrollHeight: (maxH) => (hasAnyOpenDiff() ? Math.min(640, Math.max(480, maxH - 120)) : 480),
  minHeight: 96,
  fallbackMaxHeight: 800,
});
const reportSize = sizeReporter.report;

const showStatus = createStatusNotifier(elStatus, { durationMs: 2800, onToggle: reportSize });

function clearInlineLightboxStatus() {
  clearTimeout(inlineLbStatusTimer);
  inlineLbStatusTimer = null;
  if (!elInlineLbStatus) return;
  elInlineLbStatus.textContent = '';
  elInlineLbStatus.title = '';
  elInlineLbStatus.className = 'inline-lb-status';
}

function showInlineLightboxStatus(text, isError = false, options = undefined) {
  if (!elInlineLbStatus) {
    showStatus(text, isError, options);
    return;
  }
  const hasAriaNotify = typeof document.ariaNotify === 'function';
  elInlineLbStatus.setAttribute('aria-live', hasAriaNotify ? 'off' : 'polite');
  elInlineLbStatus.textContent = text;
  elInlineLbStatus.title = text;
  elInlineLbStatus.className = isError ? 'inline-lb-status is-error' : 'inline-lb-status';
  if (hasAriaNotify) announceAria(text, isError);
  clearTimeout(inlineLbStatusTimer);
  const duration = Number.isFinite(options?.duration) && options.duration > 0
    ? options.duration
    : (isError ? 4500 : 3200);
  inlineLbStatusTimer = options?.persist ? null : setTimeout(clearInlineLightboxStatus, duration);
}

function notifyActionStatus(text, isError = false, options = undefined) {
  if (elInlineLightbox && elInlineLightbox.open) {
    showInlineLightboxStatus(text, isError, options);
  } else {
    showStatus(text, isError, options);
  }
}
notifyActionStatus.clear = () => {
  if (elInlineLightbox && elInlineLightbox.open) clearInlineLightboxStatus();
  else if (typeof showStatus.clear === 'function') showStatus.clear();
};

const actions = window.WinExplorerActions.createActions({
  rpc,
  notify: notifyActionStatus,
});

function resetMenuHeightIfIdle() {
  if (ctxMenu.isOpen() || moreMenuOpen || (elInlineLightbox && elInlineLightbox.open)) return;
  sizeReporter.resetMenuHeight();
}

const ctxMenu = window.WinExplorerMenu.createContextMenu({
  menuEl: elCtxMenu,
  scrollContainer: elList,
  rowSelector: '.row',
  getMaxHeight: sizeReporter.getMaxHeight,
  onExpandHeight: sizeReporter.expandForMenu,
  onClose: resetMenuHeightIfIdle,
  onTeardown: rpc.onTeardown,
});

if (elMoreMenu) {
  elMoreMenu.inert = true;
  if (typeof elMoreMenu.setAttribute === 'function') {
    elMoreMenu.setAttribute('aria-hidden', 'true');
  }
}

function isMoreMenuOpen() {
  return moreMenuOpen;
}

function getVisibleMoreMenuItems() {
  if (!elMoreMenu || typeof elMoreMenu.querySelectorAll !== 'function') return [];
  return Array.from(elMoreMenu.querySelectorAll('.more-menu-item')).filter(
    (btn) => btn.style.display !== 'none' && !btn.disabled
  );
}

function supportsMoreMenuAnchorPositioning() {
  return Boolean(
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    CSS.supports('position-area: block-end')
  );
}

function isMoreMenuPopoverOpen() {
  return Boolean(elMoreMenu && typeof elMoreMenu.matches === 'function' && elMoreMenu.matches(':popover-open'));
}

function handleMoreMenuOutsideClick(e) {
  if (!moreMenuOpen || !elMoreMenu) return;
  const t = e && e.target;
  if (t && (elMoreMenu.contains(t) || (elBtnMoreActions && elBtnMoreActions.contains(t)))) return;
  closeMoreMenu({ restoreFocus: false });
}

function handleMoreMenuWindowBlur() {
  if (moreMenuOpen) closeMoreMenu({ restoreFocus: false });
}

function unbindMoreMenuDismissListeners() {
  if (!moreMenuOutsideClickBound) return;
  moreMenuOutsideClickBound = false;
  document.removeEventListener('click', handleMoreMenuOutsideClick, true);
  window.removeEventListener('blur', handleMoreMenuWindowBlur);
}

function bindMoreMenuDismissListeners() {
  if (moreMenuOutsideClickBound) return;
  moreMenuOutsideClickBound = true;
  document.addEventListener('click', handleMoreMenuOutsideClick, true);
  window.addEventListener('blur', handleMoreMenuWindowBlur);
}

function closeMoreMenu({ restoreFocus = false, immediate = false } = {}) {
  unbindMoreMenuDismissListeners();
  if (!elMoreMenu) {
    moreMenuOpen = false;
    return;
  }
  const wasOpen = moreMenuOpen;
  const active = document.activeElement;
  const focusWasInside = Boolean(
    active && (active === elMoreMenu || (typeof elMoreMenu.contains === 'function' && elMoreMenu.contains(active)))
  );
  moreMenuOpen = false;
  const seq = ++moreMenuCloseSeq;
  if (typeof cancelMoreMenuWait === 'function') {
    cancelMoreMenuWait();
    cancelMoreMenuWait = null;
  }
  elMoreMenu.inert = true;
  elMoreMenu.setAttribute('aria-hidden', 'true');
  elMoreMenu.classList.remove('open');
  if (elBtnMoreActions) elBtnMoreActions.setAttribute('aria-expanded', 'false');
  if (typeof elMoreMenu.hidePopover === 'function') {
    try {
      if (typeof elMoreMenu.matches !== 'function' || elMoreMenu.matches(':popover-open')) {
        elMoreMenu.hidePopover();
      }
    } catch {
      // Ignore already-closed or unsupported popover errors.
    }
  }
  if (restoreFocus || (wasOpen && focusWasInside)) {
    focusIfAvailable(elBtnMoreActions) || (isFocusLost() && focusIfAvailable(elList));
  }
  if (!wasOpen && !moreMenuExpandedHeight) return;
  const finalizeReset = () => {
    cancelMoreMenuWait = null;
    if (state.disposed || moreMenuOpen || seq !== moreMenuCloseSeq) return;
    elMoreMenu.style.left = '';
    elMoreMenu.style.top = '';
    elMoreMenu.style.maxHeight = '';
    delete elMoreMenu.dataset.placement;
    if (moreMenuExpandedHeight) {
      moreMenuExpandedHeight = false;
      resetMenuHeightIfIdle();
    }
  };
  const motion = window.WinExplorerMotion;
  if (motion && typeof motion.onExitAnimationsSettled === 'function') {
    cancelMoreMenuWait = motion.onExitAnimationsSettled(elMoreMenu, {
      immediate,
      maxWaitMs: (motion.MOTION_DURATIONS?.exitFast || 115) + 60,
      isStillValid: () => !state.disposed && !moreMenuOpen && seq === moreMenuCloseSeq,
      onSettled: finalizeReset,
    });
  } else {
    finalizeReset();
  }
}

function openMoreMenu({ focusFirst = false } = {}) {
  if (state.disposed || !elMoreMenu || !elBtnMoreActions) return false;
  const items = getVisibleMoreMenuItems();
  if (!items.length) return false;
  ctxMenu.close();
  moreMenuCloseSeq += 1;
  if (typeof cancelMoreMenuWait === 'function') {
    cancelMoreMenuWait();
    cancelMoreMenuWait = null;
  }
  moreMenuOpen = true;
  elMoreMenu.inert = false;
  elMoreMenu.setAttribute('aria-hidden', 'false');
  elBtnMoreActions.setAttribute('aria-expanded', 'true');

  const viewW = document.documentElement.clientWidth || window.innerWidth || 400;
  const initialViewH = window.innerHeight || document.documentElement.clientHeight || 300;
  let viewH = initialViewH;
  const triggerRect = typeof elBtnMoreActions.getBoundingClientRect === 'function'
    ? elBtnMoreActions.getBoundingClientRect()
    : { left: 0, right: viewW, top: 0, bottom: 44, width: 64, height: 28 };
  const estimatedH = items.length * 32 + 12;
  const menuRect = typeof elMoreMenu.getBoundingClientRect === 'function'
    ? elMoreMenu.getBoundingClientRect()
    : { width: 184, height: estimatedH };
  const menuW = Math.ceil(Math.max(elMoreMenu.offsetWidth || 0, Math.min(260, menuRect.width || 184))) || 184;
  const naturalH = Math.ceil(Math.max(elMoreMenu.offsetHeight || 0, estimatedH));
  const triggerBottom =
    Number.isFinite(triggerRect.bottom) && triggerRect.bottom > 0 && triggerRect.bottom < initialViewH
      ? triggerRect.bottom
      : 44;

  const neededH = Math.ceil(triggerBottom + naturalH + 12);
  if (viewH < neededH) {
    const cap = sizeReporter.getMaxHeight();
    const targetH = Math.min(cap, neededH);
    if (targetH > viewH) {
      const expanded = sizeReporter.expandForMenu(targetH);
      if (typeof expanded === 'number' && expanded > viewH) {
        viewH = expanded;
        moreMenuExpandedHeight = true;
      }
    }
  }

  if (supportsMoreMenuAnchorPositioning()) {
    elMoreMenu.style.left = '';
    elMoreMenu.style.top = '';
    elMoreMenu.style.maxHeight = '';
    delete elMoreMenu.dataset.placement;
  } else {
    const maxMenuH = Math.max(60, viewH - 12);
    const menuH = Math.min(naturalH, maxMenuH);
    const rightEdge = Number.isFinite(triggerRect.right) && triggerRect.right > 0 ? triggerRect.right : viewW - 8;
    const left = Math.max(6, Math.min(rightEdge - menuW, viewW - menuW - 8));
    let top = Math.max(6, triggerBottom + 4);
    let flippedUp = false;
    if (top + menuH + 6 > viewH) {
      const aboveTop = (Number.isFinite(triggerRect.top) ? triggerRect.top : triggerBottom) - menuH - 4;
      if (aboveTop >= 6) {
        top = aboveTop;
        flippedUp = true;
      } else {
        top = Math.max(6, viewH - menuH - 6);
      }
    }
    if (flippedUp) elMoreMenu.dataset.placement = 'top';
    else delete elMoreMenu.dataset.placement;
    elMoreMenu.style.left = `${Math.round(left)}px`;
    elMoreMenu.style.top = `${Math.round(top)}px`;
    elMoreMenu.style.maxHeight = `${Math.max(80, Math.min(maxMenuH, naturalH))}px`;
  }

  elMoreMenu.classList.add('open');
  if (typeof elMoreMenu.showPopover === 'function') {
    try {
      if (!isMoreMenuPopoverOpen()) elMoreMenu.showPopover();
    } catch {
      // Fall back to .inline-more-menu.open class when Popover API is unavailable.
    }
  }
  bindMoreMenuDismissListeners();
  if (focusFirst && items[0]) {
    focusIfAvailable(items[0]) || focusIfAvailable(elMoreMenu);
  } else {
    focusIfAvailable(elMoreMenu);
  }
  return true;
}

function toggleMoreMenu(options = {}) {
  if (moreMenuOpen) {
    closeMoreMenu({ restoreFocus: true });
    return false;
  }
  return openMoreMenu(options);
}

function handleMoreMenuKeydown(e) {
  if (!moreMenuOpen) return false;
  if (e.key === 'Escape') {
    e.preventDefault();
    closeMoreMenu({ restoreFocus: true });
    return true;
  }
  if (e.key === 'Tab') {
    closeMoreMenu({ restoreFocus: false });
    return false;
  }
  const items = getVisibleMoreMenuItems();
  if (!items.length) return true;
  const activeIdx = items.indexOf(document.activeElement);
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    const next = activeIdx < 0 ? 0 : (activeIdx + 1) % items.length;
    focusIfAvailable(items[next]);
    return true;
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    const prev = activeIdx <= 0 ? items.length - 1 : activeIdx - 1;
    focusIfAvailable(items[prev]);
    return true;
  }
  if (e.key === 'Home') {
    e.preventDefault();
    focusIfAvailable(items[0]);
    return true;
  }
  if (e.key === 'End') {
    e.preventDefault();
    focusIfAvailable(items[items.length - 1]);
    return true;
  }
  if ((e.key === 'Enter' || e.key === ' ') && activeIdx >= 0) {
    e.preventDefault();
    items[activeIdx].click();
    return true;
  }
  return true;
}

function inlineThumbCacheKey(item) {
  const norm = normalizeUiPath(item?.path);
  if (!norm) return '';
  const mtime = Number.isFinite(item?.mtimeMs) ? item.mtimeMs : 0;
  return `${norm}\u0000${mtime}`;
}

function clearInlineThumbCache() {
  inlineThumbCache.clear();
}

function inlineItemKey(item) {
  return itemKeyFor(item);
}

function dedupeItemPaths(items) {
  const out = [];
  const seen = new Set();
  for (const it of items || []) {
    const p = it && it.path;
    const norm = normalizeUiPath(p);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(p);
  }
  return out;
}

function getInlinePayloadSignature(sc) {
  if (!sc || typeof sc !== 'object') return '';
  const items = Array.isArray(sc.items)
    ? sc.items.map((it) => inlineItemKey(it))
    : [];
  return JSON.stringify([
    sc.sourceMode || 'list',
    sc.title || '',
    sc.sourceDir || '',
    sc.sourceDirectory || '',
    sc.git?.scope || '',
    sc.git?.root || '',
    sc.git?.base || '',
    sc.gitBase || '',
    items,
  ]);
}

function applyPayload(sc, signature = getInlinePayloadSignature(sc)) {
  if (!sc || typeof sc !== 'object') return;
  state.hasPayload = true;
  state.initialPayloadSignature = signature;
  showStatus.clear();
  clearInlineLightboxStatus();
  closeMoreMenu({ restoreFocus: false, immediate: true });
  refreshGeneration += 1;
  gitBaseSwitchSeq += 1;
  gitCommitsReqSeq += 1;
  gitCommitsPreloadSeq += 1;
  if (gitCommitsIdleId != null && typeof cancelIdleCallback === 'function') {
    cancelIdleCallback(gitCommitsIdleId);
    gitCommitsIdleId = null;
  }
  pendingGitBase = null;
  state.gitBaseSwitching = false;
  refreshSpinner.stop({ clearOnce: true });
  elBtnRefresh.disabled = false;
  elList.removeAttribute('aria-busy');
  lastCheckedCount = 0;
  lastFilteredCount = null;
  lastGitTotalsKey = null;
  lastGitTotalSum = 0;
  pendingExpandRevealFrom = -1;
  pendingDiffMotion = null;
  pendingCollapseFlipRects = null;
  state.title = sc.title || '产出文件列表';
  state.sourceDir = sc.sourceDir || null;
  state.sourceMode = sc.sourceMode || 'list';
  state.sourceDirectory = sc.sourceDirectory || (state.sourceMode === 'directory' ? state.sourceDir : null);
  state.items = Array.isArray(sc.items) ? sc.items : [];
  state.git = sc.git && typeof sc.git === 'object' ? sc.git : null;
  state.gitBase = typeof sc.gitBase === 'string' && sc.gitBase.trim() ? sc.gitBase.trim() : null;
  state.gitCommits = [];
  state.gitCommitsLoadedFor = null;
  state.gitCommitsLoading = false;
  state.gitCommitsError = false;
  state.diffs.clear();
  state.diffWrap = sc.diffWrap !== false;
  state.truncated = Boolean(sc.truncated);
  state.omittedCount = Number.isInteger(sc.omittedCount) && sc.omittedCount > 0 ? sc.omittedCount : 0;
  state.totalCount = Number.isInteger(sc.totalCount) && sc.totalCount >= state.items.length ? sc.totalCount : null;
  state.maxVisible = Number.isInteger(sc.maxVisible) && sc.maxVisible > 0 ? sc.maxVisible : 5;
  state.selectedPath = null;
  state.lastCheckedAnchorPath = null;
  state.checkedPaths.clear();
  state.groupByDir = sc.groupByDir === true;
  state.collapsedGroups.clear();
  resetInlineFilters();
  state.collapsed = state.items.length > state.maxVisible;
  elList.scrollTop = 0;
  render();
  scheduleGitCommitsPreload();
}

function clearFilterQuery() {
  state.filterQuery = '';
  elFilterInput.value = '';
  elClearFilter.style.display = 'none';
}

function resetInlineFilters() {
  state.statusFilter = null;
  state.forceShowFilter = false;
  clearFilterQuery();
}

function getStatusFilterStats() {
  const counts = new Map();
  let taggedCount = 0;
  for (const item of state.items) {
    const label = item.status?.label;
    if (label) {
      taggedCount += 1;
      const entry = counts.get(label);
      if (entry) {
        entry.count += 1;
      } else {
        counts.set(label, { count: 1, key: item.status?.key || 'custom' });
      }
    }
  }
  const visible = counts.size > 1 || (counts.size === 1 && taggedCount < state.items.length);
  return { counts, taggedCount, visible };
}

function reconcileStatusFilter() {
  if (state.statusFilter === null) return false;
  if (state.collapsed) {
    state.statusFilter = null;
    return true;
  }
  const { counts, visible } = getStatusFilterStats();
  if (!visible || !counts.has(state.statusFilter)) {
    state.statusFilter = null;
    return true;
  }
  return false;
}

function pruneCheckedToItems(items) {
  if (!state.checkedPaths.size) return;
  const keep = new Set((items || []).map((it) => inlineItemKey(it)).filter(Boolean));
  for (const key of [...state.checkedPaths]) {
    if (!keep.has(key)) state.checkedPaths.delete(key);
  }
}

function pruneOpenDiffsToItems(items) {
  if (!state.diffs.size) return;
  const keep = new Set((items || []).map((it) => diffKey(it)).filter(Boolean));
  for (const key of [...state.diffs.keys()]) {
    if (!keep.has(key)) state.diffs.delete(key);
  }
}

function getVisibleCheckedItems(visibleItems = null) {
  if (!state.checkedPaths.size) return [];
  const list = Array.isArray(visibleItems) ? visibleItems : computeViewState().visibleItems;
  return list.filter((item) => state.checkedPaths.has(inlineItemKey(item)));
}

function getFilteredItems() {
  const q = state.filterQuery.trim().toLowerCase();
  if (!q && !state.statusFilter) return state.items;
  return state.items.filter((item) => {
    if (state.statusFilter && item.status?.label !== state.statusFilter) return false;
    if (!q) return true;
    const hay = [
      item.name,
      item.relativePath,
      item.path,
      item.note,
      item.status && item.status.label,
    ].filter(Boolean).join(' ').toLowerCase();
    return hay.includes(q);
  });
}

function getActionScopeItems() {
  const { filtered, visibleCheckedItems } = computeViewState();
  return visibleCheckedItems.length > 0 ? visibleCheckedItems : filtered;
}

function toggleCheckedPath(targetKey) {
  const key = typeof targetKey === 'string' ? targetKey : inlineItemKey(targetKey);
  if (!key) return;
  if (state.checkedPaths.has(key)) state.checkedPaths.delete(key);
  else state.checkedPaths.add(key);
  state.lastCheckedAnchorPath = key;
}

function applyInlineRangeCheck(targetKey, desiredChecked) {
  const key = typeof targetKey === 'string' ? targetKey : inlineItemKey(targetKey);
  const { renderedItems } = computeViewState();
  const targetIdx = renderedItems.findIndex((it) => inlineItemKey(it) === key);
  if (targetIdx < 0) {
    toggleCheckedPath(key);
    return;
  }
  const anchorKey = state.lastCheckedAnchorPath || state.selectedPath;
  const anchorIdx = anchorKey
    ? renderedItems.findIndex((it) => inlineItemKey(it) === anchorKey)
    : -1;
  if (anchorIdx < 0) {
    if (key) {
      if (desiredChecked) state.checkedPaths.add(key);
      else state.checkedPaths.delete(key);
    }
    state.selectedPath = key;
    state.lastCheckedAnchorPath = key;
    return;
  }
  const from = Math.min(anchorIdx, targetIdx);
  const to = Math.max(anchorIdx, targetIdx);
  for (let i = from; i <= to; i += 1) {
    const k = inlineItemKey(renderedItems[i]);
    if (!k) continue;
    if (desiredChecked) state.checkedPaths.add(k);
    else state.checkedPaths.delete(k);
  }
  state.selectedPath = key;
  state.lastCheckedAnchorPath = key;
}

function syncInlineRowActionTabIndex() {
  for (const r of elList.querySelectorAll('.row')) {
    const allowTab = r.classList.contains('selected');
    for (const btn of r.querySelectorAll('.actions button')) {
      btn.tabIndex = allowTab ? 0 : -1;
    }
  }
}

function selectInlineRowByPath(targetKey, scrollIntoView = false) {
  const key = typeof targetKey === 'string' ? targetKey : inlineItemKey(targetKey);
  state.selectedPath = key || null;
  const matchedRow = key ? findRowByKey(elList, key, '.row') : null;
  for (const r of elList.querySelectorAll('.row')) {
    const isMatch = r === matchedRow;
    r.classList.toggle('selected', isMatch);
    if (isMatch) {
      r.setAttribute('aria-current', 'true');
    } else {
      r.removeAttribute('aria-current');
    }
  }
  syncInlineRowActionTabIndex();
  if (scrollIntoView && matchedRow && typeof matchedRow.scrollIntoView === 'function') {
    matchedRow.scrollIntoView({ block: 'nearest' });
  }
  return matchedRow;
}

function getInlineItemGroupMeta(item) {
  const raw = String(item?.subLabel || item?.relativePath || item?.path || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  const slashIdx = raw.lastIndexOf('/');
  if (slashIdx >= 0) {
    const rawDir = slashIdx === 0 ? '/' : raw.slice(0, slashIdx);
    const normalizedDir = /^[a-zA-Z]:$/.test(rawDir) ? `${rawDir}/` : rawDir;
    if (!normalizedDir || normalizedDir === '.') {
      return { key: '.', label: '根目录', isRoot: true };
    }
    return {
      key: normalizedDir.toLowerCase(),
      label: normalizedDir.endsWith('/') ? normalizedDir : `${normalizedDir}/`,
      isRoot: false,
    };
  }
  if (item?.parentDir && state.sourceDir && !samePath(item.parentDir, state.sourceDir)) {
    const parentNorm = String(item.parentDir).trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (parentNorm) {
      return {
        key: parentNorm.toLowerCase(),
        label: parentNorm.endsWith('/') ? parentNorm : `${parentNorm}/`,
        isRoot: false,
      };
    }
  }
  return { key: '.', label: '根目录', isRoot: true };
}

function buildInlineDirGroups(items) {
  const groups = [];
  const byKey = new Map();
  const seenGitByGroup = new Map();
  for (const item of items || []) {
    const meta = getInlineItemGroupMeta(item);
    let group = byKey.get(meta.key);
    if (!group) {
      group = {
        key: meta.key,
        label: meta.label,
        isRoot: meta.isRoot,
        items: [],
        added: 0,
        deleted: 0,
        conflictCount: 0,
      };
      byKey.set(meta.key, group);
      seenGitByGroup.set(meta.key, new Set());
      groups.push(group);
    }
    group.items.push(item);
    const normPath = normalizeUiPath(item?.path);
    const seenGit = seenGitByGroup.get(meta.key);
    if (item?.git && !item.git.binary && normPath && !seenGit.has(normPath)) {
      seenGit.add(normPath);
      if (item.git.added > 0) group.added += item.git.added;
      if (item.git.deleted > 0) group.deleted += item.git.deleted;
    }
    if (item?.status?.key === 'conflict') {
      group.conflictCount += 1;
    }
  }
  return groups;
}

function pruneCollapsedGroups(items) {
  if (!state.collapsedGroups.size) return;
  const keep = new Set(buildInlineDirGroups(items).map((g) => g.key));
  for (const key of [...state.collapsedGroups]) {
    if (!keep.has(key)) state.collapsedGroups.delete(key);
  }
}

let inlinePrefInFlight = false;
const inlinePrefPending = [];
function drainInlinePrefQueue() {
  if (inlinePrefInFlight || inlinePrefPending.length === 0) return;
  const patch = inlinePrefPending.shift();
  inlinePrefInFlight = true;
  let req;
  try {
    req = rpc.callServerTool('update_browser_prefs', patch);
  } catch {
    inlinePrefInFlight = false;
    drainInlinePrefQueue();
    return;
  }
  Promise.resolve(req).catch(() => {}).finally(() => {
    inlinePrefInFlight = false;
    drainInlinePrefQueue();
  });
}
function persistInlinePref(patch) {
  if (typeof rpc.callServerTool !== 'function') return;
  inlinePrefPending.push(patch);
  drainInlinePrefQueue();
}

function toggleInlineGroupByDir({ notifyStatus = false } = {}) {
  const allGroups = buildInlineDirGroups(state.items);
  if (allGroups.length < 2) return false;
  const nextGrouped = !state.groupByDir;
  state.groupByDir = nextGrouped;
  if (nextGrouped && state.collapsed && state.items.length > (state.maxVisible || 5)) {
    state.collapsed = false;
  }
  render();
  const msg = nextGrouped ? '已切换为按目录分组视图' : '已切换为平铺列表视图';
  announceAria(msg);
  if (notifyStatus) showStatus(msg);
  persistInlinePref({ groupByDir: state.groupByDir });
  return true;
}

function computeViewState() {
  const totalAll = state.items.length;
  const limit = state.maxVisible || 5;
  const hasOverflow = totalAll > limit;
  if (!hasOverflow && state.collapsed) {
    state.collapsed = false;
  }
  reconcileStatusFilter();
  const hasMultipleDirs = buildInlineDirGroups(state.items).length >= 2;
  if (!hasMultipleDirs && state.collapsedGroups.size > 0) {
    state.collapsedGroups.clear();
  }
  const filtered = getFilteredItems();
  const showFilter = totalAll > 0 && !state.collapsed && (totalAll > 8 || Boolean(state.filterQuery) || state.forceShowFilter);
  const showStatusFilter = !state.collapsed;
  const visibleItems = hasOverflow && state.collapsed ? filtered.slice(0, limit) : filtered;
  const grouped = Boolean(state.groupByDir && hasMultipleDirs);
  const dirGroups = grouped ? buildInlineDirGroups(visibleItems) : [];
  const renderedItems = grouped
    ? dirGroups.flatMap((group) => (state.collapsedGroups.has(group.key) ? [] : group.items))
    : visibleItems;
  const visibleCheckedItems = state.checkedPaths.size
    ? visibleItems.filter((item) => state.checkedPaths.has(inlineItemKey(item)))
    : [];
  return {
    totalAll,
    limit,
    hasOverflow,
    hasMultipleDirs,
    grouped,
    dirGroups,
    filtered,
    showFilter,
    showStatusFilter,
    visibleItems,
    renderedItems,
    visibleCheckedItems,
  };
}

function getRescanCapabilities() {
  return {
    canRescanDir: state.sourceMode === 'directory' && Boolean(state.sourceDirectory),
    canRescanArtifacts: state.sourceMode === 'artifacts',
    canRescanGit: state.sourceMode === 'git' && Boolean(state.git?.scope || state.git?.root),
  };
}

function syncDefaultGitTitleBranch(currentTitle, nextGit) {
  const prefix = 'Git 改动：';
  if (typeof currentTitle !== 'string' || !currentTitle.startsWith(prefix)) return currentTitle;
  if (
    state.lastToolInputArgs &&
    typeof state.lastToolInputArgs.title === 'string' &&
    state.lastToolInputArgs.title.trim() === currentTitle
  ) {
    return currentTitle;
  }
  if (!nextGit || typeof nextGit !== 'object' || !Object.prototype.hasOwnProperty.call(nextGit, 'branch')) {
    return currentTitle;
  }
  const rawBranch = typeof nextGit.branch === 'string' ? nextGit.branch.trim() : '';
  const branchSuffix = rawBranch && rawBranch !== '(detached)' ? `@${rawBranch}` : '';
  const body = currentTitle.slice(prefix.length);
  const baseMatch = body.match(/(（对比 [\s\S]+）)$/);
  const baseSuffix = baseMatch ? baseMatch[1] : '';
  const labelPart = baseMatch ? body.slice(0, -baseSuffix.length) : body;
  const rootNorm = typeof nextGit.root === 'string' ? nextGit.root.replace(/[\\/]+$/, '') : '';
  const rootBase = rootNorm ? rootNorm.split(/[\\/]/).pop() : '';
  let repoName = '';
  if (rootBase && (labelPart === rootBase || labelPart.startsWith(`${rootBase}@`))) {
    repoName = rootBase;
  } else {
    const atIdx = labelPart.indexOf('@');
    repoName = atIdx >= 0 ? labelPart.slice(0, atIdx) : labelPart;
  }
  if (!repoName) return currentTitle;
  return `${prefix}${repoName}${branchSuffix}${baseSuffix}`;
}

async function refreshFiles({ force = false, statusOverride = null } = {}) {
  const { canRescanDir, canRescanArtifacts, canRescanGit } = getRescanCapabilities();
  if ((!force && (elBtnRefresh.disabled || state.gitBaseSwitching)) || (!state.items.length && !canRescanDir && !canRescanArtifacts && !canRescanGit)) return 'skipped';
  const generation = ++refreshGeneration;
  if (state.gitBaseSwitching) {
    gitBaseSwitchSeq += 1;
    state.gitBaseSwitching = false;
    pendingGitBase = null;
    if (elGitBaseSelect) {
      elGitBaseSelect.disabled = Boolean(state.stagingBusy);
      elGitBaseSelect.removeAttribute('aria-busy');
      elGitBaseSelect.classList.remove('is-loading');
    }
  }
  const hadFocus = document.activeElement === elBtnRefresh;
  elBtnRefresh.disabled = true;
  elList.setAttribute('aria-busy', 'true');
  refreshSpinner.start({ shouldActivate: () => generation === refreshGeneration });
  try {
    const listGitBase = state.gitBase || state.items.find((item) => item.git?.base)?.git.base || '';
    const args = canRescanGit
      ? { mode: 'git', git: state.git.scope || state.git.root, ...(state.git.base ? { gitBase: state.git.base } : {}) }
      : canRescanDir
        ? { directory: state.sourceDirectory }
        : canRescanArtifacts
          ? { mode: 'artifacts' }
          : { paths: dedupeItemPaths(state.items), ...(listGitBase ? { gitBase: listGitBase } : {}) };
    const res = await rpc.callServerTool('refresh_inline_files', args);
    if (generation !== refreshGeneration) return 'superseded';
    const updates = res?.structuredContent?.items;
    if (!Array.isArray(updates)) throw new Error('缺少文件信息');
    const rescanMode = res?.structuredContent?.mode;
    if (
      (canRescanDir && rescanMode === 'directory') ||
      (canRescanArtifacts && rescanMode === 'artifacts') ||
      (canRescanGit && rescanMode === 'git')
    ) {
      const rescanSc = res.structuredContent;
      if (canRescanArtifacts && rescanSc?.sourceDir) {
        state.sourceDir = rescanSc.sourceDir;
      }
      if (canRescanGit && rescanSc?.git) {
        state.git = rescanSc.git;
        state.title = syncDefaultGitTitleBranch(state.title, rescanSc.git);
      }
      state.items = updates;
      if (updates.length === 0) {
        state.forceShowFilter = false;
        clearFilterQuery();
      }
      state.truncated = Boolean(rescanSc?.truncated);
      state.omittedCount = Number.isInteger(rescanSc?.omittedCount) && rescanSc.omittedCount > 0
        ? rescanSc.omittedCount
        : 0;
      state.totalCount = Number.isInteger(rescanSc?.totalCount) && rescanSc.totalCount >= updates.length
        ? rescanSc.totalCount
        : null;
      const presentKeys = new Set(state.items.map((it) => inlineItemKey(it)).filter(Boolean));
      for (const k of [...state.checkedPaths]) {
        if (!presentKeys.has(k)) state.checkedPaths.delete(k);
      }
      if (state.selectedPath && !presentKeys.has(state.selectedPath)) {
        state.selectedPath = null;
      }
      if (state.lastCheckedAnchorPath && !presentKeys.has(state.lastCheckedAnchorPath)) {
        state.lastCheckedAnchorPath = null;
      }
      clearInlineThumbCache();
      pruneCollapsedGroups(state.items);
      reconcileStatusFilter();
      reloadOpenDiffs({ alwaysRender: true });
      if (statusOverride) {
        showStatus(statusOverride);
      } else if (canRescanGit) {
        showStatus(`已重新读取 Git 改动（共 ${state.totalCount ?? updates.length} 项）`);
      } else if (canRescanArtifacts) {
        showStatus(`已重新扫描最近产出（共 ${updates.length} 项）`);
      } else if (state.omittedCount > 0 && state.totalCount != null) {
        showStatus(`已重新扫描目录（共 ${state.totalCount} 项，已展示 ${updates.length} 项，省略 ${state.omittedCount} 项）`);
      } else if (state.omittedCount > 0) {
        showStatus(`已重新扫描目录（已展示 ${updates.length} 项，省略 ${state.omittedCount} 项）`);
      } else if (state.truncated) {
        showStatus(`已重新扫描目录（已展示 ${updates.length} 项，已截断）`);
      } else {
        showStatus(`已重新扫描目录（共 ${updates.length} 项）`);
      }
      return 'ok';
    }
    state.items = state.items.map((item) => {
      const update = updates.find((entry) => samePath(entry.path, item.path));
      return update ? mergeRefreshedItem(item, update) : item;
    });
    clearInlineThumbCache();
    reconcileStatusFilter();
    reloadOpenDiffs({ alwaysRender: true });
    showStatus(statusOverride || `已刷新 ${updates.length} 项文件信息`);
    return 'ok';
  } catch (err) {
    if (generation !== refreshGeneration) return 'superseded';
    if (!state.disposed) showStatus(`刷新失败：${humanizeErrorMessage(err)}`, true);
    return 'error';
  } finally {
    if (generation === refreshGeneration) {
      refreshSpinner.stop();
      elBtnRefresh.disabled = false;
      elList.removeAttribute('aria-busy');
      if (hadFocus && isFocusLost()) {
        focusIfAvailable(elBtnRefresh);
      }
    }
  }
}

function mergeRefreshedItem(item, update) {
  const merged = { ...item, ...update };
  if (item.location !== undefined) merged.location = item.location;
  const git = update.git || null;
  merged.git = git;
  if (item.statusFromGit || (!item.status && git?.badge)) {
    merged.status = git?.badge || null;
    merged.statusFromGit = true;
  } else if (item.status !== undefined) {
    merged.status = item.status;
  }
  if (item.noteFromGit || (!item.note && git?.note)) {
    merged.note = git?.note || null;
    merged.noteFromGit = true;
  } else if (item.note !== undefined) {
    merged.note = item.note;
  }
  return merged;
}

function diffKey(item) {
  return inlineItemKey(item);
}

function canShowDiff(item) {
  return Boolean(item && item.git && !item.isDirectory);
}

function isWorktreeGitMode() {
  return state.sourceMode === 'git' && Boolean(state.git) && !state.git.base && !state.gitBase;
}

function canStageItem(item) {
  if (!isWorktreeGitMode() || !item || !item.git || item.isDirectory) return false;
  const st = item.git.stage;
  return st === 'unstaged' || st === 'partial' || st === 'untracked' || st === 'conflict';
}

function canUnstageItem(item) {
  if (!isWorktreeGitMode() || !item || !item.git || item.isDirectory) return false;
  const st = item.git.stage;
  return st === 'staged' || st === 'partial';
}

async function runGitStageAction(items, action) {
  if (state.stagingBusy) return false;
  const eligible = (Array.isArray(items) ? items : [items]).filter((it) =>
    action === 'unstage' ? canUnstageItem(it) : canStageItem(it)
  );
  const rawTargets = [];
  for (const it of eligible) {
    if (it?.path) rawTargets.push({ path: it.path });
    if (action === 'unstage' && it?.git?.oldPath) {
      rawTargets.push({ path: it.git.oldPath });
    }
  }
  const targets = dedupeItemPaths(rawTargets);
  if (!targets.length) return false;
  const activeBefore = document.activeElement;
  const hadStageBtnFocus = activeBefore === elBtnStageSelected || activeBefore === elBtnUnstageSelected;
  state.stagingBusy = true;
  if (elBtnStageSelected) elBtnStageSelected.setAttribute('aria-disabled', 'true');
  if (elBtnUnstageSelected) elBtnUnstageSelected.setAttribute('aria-disabled', 'true');
  if (elGitBaseSelect) elGitBaseSelect.disabled = true;
  try {
    await rpc.callServerTool('git_stage_file', {
      paths: targets,
      action: action === 'unstage' ? 'unstage' : 'stage',
    });
    if (state.disposed) return false;
    const verb = action === 'unstage' ? '取消暂存' : '暂存';
    await refreshFiles({ force: true, statusOverride: `已${verb} ${eligible.length} 个文件` });
    return true;
  } catch (err) {
    if (!state.disposed) {
      showStatus(`${action === 'unstage' ? '取消暂存' : '暂存'}失败：${humanizeErrorMessage(err)}`, true);
    }
    return false;
  } finally {
    state.stagingBusy = false;
    if (elBtnStageSelected) elBtnStageSelected.removeAttribute('aria-disabled');
    if (elBtnUnstageSelected) elBtnUnstageSelected.removeAttribute('aria-disabled');
    if (elGitBaseSelect) elGitBaseSelect.disabled = Boolean(state.gitBaseSwitching);
    if (!state.disposed && hadStageBtnFocus && isFocusLost()) {
      const candidates = action === 'stage'
        ? [elBtnUnstageSelected, elBtnStageSelected, elBtnClearCheck, elList]
        : [elBtnStageSelected, elBtnUnstageSelected, elBtnClearCheck, elList];
      for (const node of candidates) {
        if (focusIfAvailable(node)) break;
      }
    }
  }
}

function scheduleGitCommitsPreload() {
  if (state.disposed || state.sourceMode !== 'git' || !state.git) return;
  const seq = ++gitCommitsPreloadSeq;
  const run = () => {
    gitCommitsIdleId = null;
    if (state.disposed || seq !== gitCommitsPreloadSeq) return;
    if (state.sourceMode !== 'git' || !state.git) return;
    loadGitCommitsIfNeeded({ priority: 'low' });
  };
  if (typeof requestIdleCallback === 'function') {
    gitCommitsIdleId = requestIdleCallback(run, { timeout: 1200 });
  } else {
    Promise.resolve().then(run);
  }
}

async function loadGitCommitsIfNeeded({ priority = 'normal', force = false } = {}) {
  if (state.disposed || state.sourceMode !== 'git' || !state.git) return;
  const repoKey = state.git.root || state.git.scope || state.sourceDir || '';
  if (!repoKey || state.gitCommitsLoading || (!force && state.gitCommitsLoadedFor === repoKey)) return;
  const reqSeq = ++gitCommitsReqSeq;
  state.gitCommitsLoading = true;
  state.gitCommitsError = false;
  if (typeof syncGitBaseSelect === 'function') syncGitBaseSelect();
  try {
    const res = await rpc.callServerTool('list_git_commits', { path: repoKey, limit: 10 }, { priority });
    if (state.disposed || reqSeq !== gitCommitsReqSeq) return;
    const currentRepoKey = state.git?.root || state.git?.scope || state.sourceDir || '';
    if (state.sourceMode !== 'git' || currentRepoKey !== repoKey) return;
    const commits = Array.isArray(res?.structuredContent?.commits) ? res.structuredContent.commits : [];
    state.gitCommits = commits;
    state.gitCommitsLoadedFor = repoKey;
    state.gitCommitsError = false;
  } catch {
    if (state.disposed || reqSeq !== gitCommitsReqSeq) return;
    state.gitCommitsError = true;
  } finally {
    if (reqSeq === gitCommitsReqSeq) {
      state.gitCommitsLoading = false;
    }
    if (!state.disposed && typeof syncGitBaseSelect === 'function') syncGitBaseSelect();
  }
}

function updateGitBaseTitle(currentTitle, nextBase) {
  const prefix = 'Git 改动：';
  if (typeof currentTitle !== 'string' || !currentTitle.startsWith(prefix)) return currentTitle;
  if (
    state.lastToolInputArgs &&
    typeof state.lastToolInputArgs.title === 'string' &&
    state.lastToolInputArgs.title.trim() === currentTitle
  ) {
    return currentTitle;
  }
  const stripped = currentTitle.replace(/（对比 [\s\S]+）$/, '');
  return nextBase ? `${stripped}（对比 ${nextBase}）` : stripped;
}

async function switchGitBase(nextBase) {
  if (state.sourceMode !== 'git' || !state.git || state.stagingBusy) return;
  const clean = typeof nextBase === 'string' ? nextBase.trim() : '';
  const curBase = state.git.base || state.gitBase || '';
  if (!state.gitBaseSwitching && clean === curBase) return;
  if (state.gitBaseSwitching && clean === pendingGitBase) return;
  const switchSeq = ++gitBaseSwitchSeq;
  const generation = ++refreshGeneration;
  const hadFocus = document.activeElement === elGitBaseSelect;
  const repoScope = state.git.scope || state.git.root;
  state.gitBaseSwitching = true;
  pendingGitBase = clean;
  if (elGitBaseSelect) {
    elGitBaseSelect.disabled = true;
    elGitBaseSelect.setAttribute('aria-busy', 'true');
    elGitBaseSelect.classList.add('is-loading');
  }
  elList.setAttribute('aria-busy', 'true');
  refreshSpinner.start({ shouldActivate: () => !state.disposed && switchSeq === gitBaseSwitchSeq });
  try {
    const res = await rpc.callServerTool('refresh_inline_files', {
      mode: 'git',
      git: repoScope,
      ...(clean ? { gitBase: clean } : {}),
    });
    if (state.disposed || switchSeq !== gitBaseSwitchSeq || generation !== refreshGeneration) return;
    const sc = res?.structuredContent;
    const updates = sc?.items;
    if (!sc || sc.mode !== 'git' || !Array.isArray(updates)) {
      throw new Error('缺少 Git 改动信息');
    }
    const nextGit = sc.git && typeof sc.git === 'object'
      ? { ...sc.git, base: clean || null }
      : { ...state.git, base: clean || null };
    state.git = nextGit;
    state.gitBase = clean || null;
    state.title = syncDefaultGitTitleBranch(updateGitBaseTitle(state.title, clean), nextGit);
    state.diffs.clear();
    state.items = updates;
    if (updates.length === 0) {
      state.forceShowFilter = false;
      clearFilterQuery();
    }
    state.truncated = Boolean(sc.truncated);
    state.omittedCount = Number.isInteger(sc.omittedCount) && sc.omittedCount > 0 ? sc.omittedCount : 0;
    state.totalCount = Number.isInteger(sc.totalCount) && sc.totalCount >= updates.length ? sc.totalCount : null;
    pruneCheckedToItems(state.items);
    const presentKeys = new Set(state.items.map((it) => inlineItemKey(it)).filter(Boolean));
    if (state.selectedPath && !presentKeys.has(state.selectedPath)) state.selectedPath = null;
    if (state.lastCheckedAnchorPath && !presentKeys.has(state.lastCheckedAnchorPath)) state.lastCheckedAnchorPath = null;
    state.gitBaseSwitching = false;
    pendingGitBase = null;
    clearInlineThumbCache();
    pruneCollapsedGroups(state.items);
    reconcileStatusFilter();
    render();
    showStatus(`已重新读取 Git 改动（共 ${state.totalCount ?? updates.length} 项）`);
  } catch (err) {
    if (state.disposed || switchSeq !== gitBaseSwitchSeq) return;
    state.gitBaseSwitching = false;
    pendingGitBase = null;
    if (typeof syncGitBaseSelect === 'function') syncGitBaseSelect();
    showStatus(`切换对比基准失败：${humanizeErrorMessage(err)}`, true);
  } finally {
    if (switchSeq === gitBaseSwitchSeq) {
      state.gitBaseSwitching = false;
      pendingGitBase = null;
      if (elGitBaseSelect) {
        elGitBaseSelect.disabled = Boolean(state.stagingBusy);
        elGitBaseSelect.removeAttribute('aria-busy');
        elGitBaseSelect.classList.remove('is-loading');
        if (hadFocus && isFocusLost()) {
          focusIfAvailable(elGitBaseSelect);
        }
      }
    }
    if (generation === refreshGeneration) {
      refreshSpinner.stop();
      elList.removeAttribute('aria-busy');
    }
  }
}

function hasAnyOpenDiff(renderedItems = null) {
  if (!state.diffs.size) return false;
  if (Array.isArray(renderedItems)) {
    return renderedItems.some((it) => canShowDiff(it) && state.diffs.has(diffKey(it)));
  }
  if (elList && typeof elList.querySelector === 'function') {
    return Boolean(elList.querySelector('.diff-panel'));
  }
  return state.diffs.size > 0;
}

function getDiffMenuOptions(item) {
  return {
    ...(canShowDiff(item) ? { onDiff: () => toggleDiff(item), diffOpen: state.diffs.has(diffKey(item)) } : {}),
    ...(canStageItem(item) ? { onStage: () => runGitStageAction([item], 'stage') } : {}),
    ...(canUnstageItem(item) ? { onUnstage: () => runGitStageAction([item], 'unstage') } : {}),
  };
}

function cleanupInlineLightboxZoomPan() {}

function restoreInlineLightboxFocus() {
  const target = inlineLbReturnFocusEl;
  inlineLbReturnFocusEl = null;
  if (target && focusIfAvailable(target)) return;
  if (isFocusLost()) focusIfAvailable(elList);
}

function scheduleInlineLightboxHeightReset() {
  const seq = ++inlineLbCloseSeq;
  if (typeof cancelInlineLbWait === 'function') {
    cancelInlineLbWait();
    cancelInlineLbWait = null;
  }
  const finalize = () => {
    cancelInlineLbWait = null;
    if (state.disposed || seq !== inlineLbCloseSeq) return;
    if (elInlineLightbox && elInlineLightbox.open) return;
    resetMenuHeightIfIdle();
  };
  const motion = window.WinExplorerMotion;
  if (elInlineLightbox && motion && typeof motion.onExitAnimationsSettled === 'function') {
    cancelInlineLbWait = motion.onExitAnimationsSettled(elInlineLightbox, {
      maxWaitMs: (motion.MOTION_DURATIONS?.exitModal || 175) + 60,
      isStillValid: () => !state.disposed && seq === inlineLbCloseSeq && !(elInlineLightbox && elInlineLightbox.open),
      onSettled: finalize,
    });
    return;
  }
  finalize();
}

function showInlineLightboxError(rawErrOrMsg, item) {
  if (elInlineLbImg) {
    elInlineLbImg.src = '';
    elInlineLbImg.removeAttribute('src');
    elInlineLbImg.style.display = 'none';
  }
  if (!elInlineLbLoading) return;
  const cleanMsg = humanizeErrorMessage(rawErrOrMsg, '无法加载图片预览');
  const displayMsg =
    cleanMsg.startsWith('加载失败') || cleanMsg.startsWith('无法加载') || cleanMsg.startsWith('图片')
      ? cleanMsg
      : `加载失败：${cleanMsg}`;
  elInlineLbLoading.classList.add('is-error');
  elInlineLbLoading.style.display = 'flex';
  const msgEl = document.createElement('span');
  msgEl.className = 'inline-lb-error-text';
  msgEl.textContent = displayMsg;
  const retryBtn = document.createElement('button');
  retryBtn.type = 'button';
  retryBtn.className = 'mini-btn inline-lb-retry-btn';
  retryBtn.textContent = '重试';
  retryBtn.addEventListener('click', () => {
    const target = state.lightboxItem || item;
    if (target) openInlineImageLightbox(target);
  });
  elInlineLbLoading.replaceChildren(msgEl, retryBtn);
}

function closeInlineLightbox() {
  inlineLbReqSeq += 1;
  cleanupInlineLightboxZoomPan();
  clearInlineLightboxStatus();
  state.lightboxItem = null;
  if (elInlineLightbox && elInlineLightbox.open) {
    closeModalDialog(elInlineLightbox);
    return;
  }
  scheduleInlineLightboxHeightReset();
  restoreInlineLightboxFocus();
}

async function openInlineImageLightbox(item, triggerEl = null) {
  if (!item || !item.path || !elInlineLightbox) return;
  const reqSeq = ++inlineLbReqSeq;
  inlineLbCloseSeq += 1;
  if (typeof cancelInlineLbWait === 'function') {
    cancelInlineLbWait();
    cancelInlineLbWait = null;
  }
  if (!elInlineLightbox.open) {
    inlineLbReturnFocusEl = triggerEl || document.activeElement || null;
  }
  state.lightboxItem = item;
  cleanupInlineLightboxZoomPan();
  clearInlineLightboxStatus();
  ctxMenu.close();
  closeMoreMenu({ restoreFocus: false, immediate: true });
  const copyImgBtn = typeof ensureInlineLbCopyImageBtn === 'function' ? ensureInlineLbCopyImageBtn() : null;
  if (copyImgBtn) {
    copyImgBtn.style.display = isCopyablePixelImage(item) ? '' : 'none';
  }
  if (elInlineLbTitle) elInlineLbTitle.textContent = item.name || item.path;
  if (elInlineLbMeta) {
    const parts = [];
    if (item.size != null) parts.push(formatSize(item.size));
    if (item.mtimeMs) parts.push(formatFullTime(item.mtimeMs));
    elInlineLbMeta.textContent = parts.join(' · ');
  }
  const cached = inlineThumbCache.get(inlineThumbCacheKey(item));
  if (elInlineLbImg) {
    if (cached) {
      elInlineLbImg.src = cached;
      elInlineLbImg.style.display = 'block';
    } else {
      elInlineLbImg.src = '';
      elInlineLbImg.removeAttribute('src');
      elInlineLbImg.style.display = 'none';
    }
  }
  if (elInlineLbLoading) {
    elInlineLbLoading.classList.remove('is-error');
    elInlineLbLoading.textContent = '正在加载高清预览…';
    elInlineLbLoading.style.display = 'flex';
  }
  sizeReporter.expandForMenu(540);
  openModalDialog(elInlineLightbox, triggerEl);
  try {
    const res = await rpc.callServerTool('preview_file_content', { path: item.path }, { priority: 'high' });
    if (state.disposed || reqSeq !== inlineLbReqSeq || !elInlineLightbox.open) return;
    const preview = res?.structuredContent?.preview;
    const imageSrc =
      preview?.kind === 'image' && typeof preview.dataUrl === 'string' && preview.dataUrl
        ? preview.dataUrl
        : (preview?.structuredFormat === 'svg' &&
            typeof preview.svgDataUrl === 'string' &&
            SAFE_SVG_DATA_URL_RE.test(preview.svgDataUrl))
          ? preview.svgDataUrl
          : '';
    if (imageSrc && elInlineLbImg) {
      const wasHiddenOrChanged = elInlineLbImg.style.display === 'none' || elInlineLbImg.src !== imageSrc;
      elInlineLbImg.src = imageSrc;
      elInlineLbImg.style.display = 'block';
      if (wasHiddenOrChanged && window.WinExplorerMotion) {
        window.WinExplorerMotion.animateDirectionalEnter(elInlineLbImg, 'fade', {
          duration: window.WinExplorerMotion.MOTION_DURATIONS.enterFast,
        });
      }
      if (elInlineLbLoading) {
        elInlineLbLoading.classList.remove('is-error');
        elInlineLbLoading.style.display = 'none';
      }
      if (preview.width && preview.height && elInlineLbMeta) {
        const parts = [`${preview.width}×${preview.height}`];
        if (item.size != null) parts.push(formatSize(item.size));
        elInlineLbMeta.textContent = parts.join(' · ');
      }
    } else {
      showInlineLightboxError(preview?.reason || '无法加载图片预览', item);
    }
  } catch (err) {
    if (state.disposed || reqSeq !== inlineLbReqSeq || !elInlineLightbox.open) return;
    showInlineLightboxError(err, item);
  }
}

let diffToken = 0;

function captureInlineListRects() {
  const map = new Map();
  if (!elList || typeof elList.querySelectorAll !== 'function') return map;
  const rows = Array.from(elList.querySelectorAll('.row'));
  const panels = Array.from(elList.querySelectorAll('.diff-panel'));
  const groupHeads = Array.from(elList.querySelectorAll('.dir-group-head'));
  const raw = window.WinExplorerMotion?.captureRects([...rows, ...panels, ...groupHeads]);
  if (!raw) return map;
  for (const [node, rect] of raw) {
    if (node.classList?.contains('diff-panel')) {
      const key = node.dataset?.diffFor || '';
      if (key) map.set(`diff:${key}`, rect);
    } else if (node.classList?.contains('dir-group-head')) {
      const key = node.closest?.('.dir-group')?.dataset?.groupKey || '';
      if (key) map.set(`groupHead:${key}`, rect);
    } else {
      const key = node.dataset?.itemKey || normalizeUiPath(node.dataset?.path);
      if (key) map.set(`row:${key}`, rect);
    }
  }
  return map;
}

function remapInlineListRects(prevRects) {
  const remapped = new Map();
  if (!prevRects || prevRects.size === 0 || !elList) return remapped;
  for (const rowEl of elList.querySelectorAll('.row')) {
    const key = rowEl.dataset?.itemKey || normalizeUiPath(rowEl.dataset?.path);
    const prevRect = prevRects.get(`row:${key}`);
    if (prevRect) remapped.set(rowEl, prevRect);
  }
  for (const panelEl of elList.querySelectorAll('.diff-panel')) {
    const key = panelEl.dataset?.diffFor || '';
    const prevRect = prevRects.get(`diff:${key}`);
    if (prevRect) remapped.set(panelEl, prevRect);
  }
  for (const headEl of elList.querySelectorAll('.dir-group-head')) {
    const key = headEl.closest?.('.dir-group')?.dataset?.groupKey || '';
    const prevRect = prevRects.get(`groupHead:${key}`);
    if (prevRect) remapped.set(headEl, prevRect);
  }
  return remapped;
}

function toggleDiffWrap({ notifyStatus = false } = {}) {
  const prevRects = captureInlineListRects();
  state.diffWrap = !state.diffWrap;
  const nextTitle = state.diffWrap
    ? '自动换行已开启（点击改为横向滚动查看）'
    : '当前为横向滚动（点击开启自动换行）';
  for (const panel of elList.querySelectorAll('.diff-panel')) {
    panel.classList.toggle('is-wrap', state.diffWrap);
    const wrapBtn = panel.querySelector('.diff-wrap-btn');
    if (wrapBtn) {
      wrapBtn.setAttribute('aria-pressed', String(state.diffWrap));
      wrapBtn.title = nextTitle;
    }
  }
  if (window.WinExplorerMotion && prevRects.size > 0) {
    const remapped = remapInlineListRects(prevRects);
    window.WinExplorerMotion.playFlip(remapped, null, {
      duration: window.WinExplorerMotion.MOTION_DURATIONS.enterBase,
      easing: window.WinExplorerMotion.MOTION_EASINGS.springCrisp,
    });
  }
  reportSize();
  const statusMsg = state.diffWrap ? '已开启差异自动换行' : '已切换为横向滚动查看差异';
  announceAria(statusMsg);
  if (notifyStatus) showStatus(statusMsg);
  persistInlinePref({ diffWrap: state.diffWrap });
}

function beginDiffLoadingEntry(item) {
  const key = diffKey(item);
  const token = ++diffToken;
  const entry = { status: 'loading', token, refreshing: false };
  state.diffs.set(key, entry);
  return { key, token, entry };
}

function beginDiffRefreshEntry(item, prevEntry = null) {
  const key = diffKey(item);
  const existing = prevEntry || state.diffs.get(key);
  const token = ++diffToken;
  const entry = existing && existing.status === 'ready' && existing.data
    ? {
        ...existing,
        status: 'ready',
        token,
        dataToken: existing.dataToken ?? existing.token,
        refreshing: true,
        stale: false,
      }
    : { status: 'loading', token, refreshing: true, stale: false };
  state.diffs.set(key, entry);
  return { key, token, entry };
}

async function fetchDiffForToken(item, key, token, { isRefresh = false } = {}) {
  const isCurrent = () => !state.disposed && state.diffs.get(key)?.token === token;
  try {
    const res = await rpc.callServerTool('get_git_diff', {
      path: item.path,
      ...(item.git?.oldPath ? { oldPath: item.git.oldPath } : {}),
      ...(item.git?.base ? { base: item.git.base } : {}),
    });
    if (!isCurrent()) return;
    const data = res?.structuredContent;
    if (!data || !Array.isArray(data.sections)) throw new Error('缺少差异数据');
    const prevEntry = state.diffs.get(key);
    const hadReadyData = Boolean(prevEntry && prevEntry.status === 'ready' && prevEntry.data);
    const readyRects = captureInlineListRects();
    state.diffs.set(key, { status: 'ready', token, dataToken: token, data, refreshing: false });
    pendingDiffMotion = {
      prevRects: readyRects,
      revealKey: isRefresh && hadReadyData ? null : key,
      isClosing: false,
    };
  } catch (err) {
    if (!isCurrent()) return;
    const errRects = captureInlineListRects();
    state.diffs.set(key, { status: 'error', token, error: humanizeErrorMessage(err, '无法读取差异'), refreshing: false });
    pendingDiffMotion = { prevRects: errRects, revealKey: isRefresh ? null : key, isClosing: false };
  }
  render();
}

async function loadDiff(item, { preserveData = false } = {}) {
  const prevRects = captureInlineListRects();
  const key = diffKey(item);
  const prevEntry = state.diffs.get(key);
  const keepReady = Boolean(preserveData && prevEntry && prevEntry.status === 'ready' && prevEntry.data);
  const { token } = keepReady ? beginDiffRefreshEntry(item, prevEntry) : beginDiffLoadingEntry(item);
  pendingDiffMotion = { prevRects, revealKey: keepReady ? null : key, isClosing: false };
  render();
  return fetchDiffForToken(item, key, token, { isRefresh: preserveData });
}

function toggleDiff(item) {
  if (!canShowDiff(item)) return;
  const key = diffKey(item);
  if (state.diffs.has(key)) {
    const prevRects = captureInlineListRects();
    state.diffs.delete(key);
    pendingDiffMotion = { prevRects, revealKey: null, isClosing: true };
    render();
    announceAria(`已收起 ${item.name} 的差异`);
    return;
  }
  state.selectedPath = key;
  loadDiff(item);
}

function toggleAllVisibleDiffs() {
  const { renderedItems } = computeViewState();
  const diffable = renderedItems.filter((it) => canShowDiff(it));
  if (hasAnyOpenDiff(renderedItems)) {
    const prevRects = captureInlineListRects();
    const closedCount = state.diffs.size;
    state.diffs.clear();
    pendingDiffMotion = { prevRects, revealKey: null, isClosing: true };
    render();
    announceAria(`已收起全部 ${closedCount} 个差异`);
    return;
  }
  const targets = diffable.filter((it) => !state.diffs.has(diffKey(it))).slice(0, 10);
  if (!targets.length) return;
  const prevRects = captureInlineListRects();
  const started = targets.map((item) => ({ item, ...beginDiffLoadingEntry(item) }));
  pendingDiffMotion = { prevRects, revealKey: null, isClosing: false };
  render();
  for (const req of started) {
    fetchDiffForToken(req.item, req.key, req.token, { isRefresh: false });
  }
  announceAria(`正在展开 ${started.length} 个差异`);
}

function reloadOpenDiffs({ alwaysRender = false } = {}) {
  const { renderedItems } = computeViewState();
  const visibleByKey = new Map(renderedItems.map((it) => [diffKey(it), it]));
  const pending = [];
  let mutated = false;
  for (const [key, entry] of [...state.diffs.entries()]) {
    const item = state.items.find((it) => diffKey(it) === key);
    if (!canShowDiff(item)) {
      state.diffs.delete(key);
      mutated = true;
      continue;
    }
    const visibleItem = visibleByKey.get(key);
    if (visibleItem) {
      const { token } = beginDiffRefreshEntry(visibleItem, entry);
      mutated = true;
      pending.push({ item: visibleItem, key, token });
    } else {
      // Bump token to cancel any pre-refresh in-flight diff load and defer refresh until visible again.
      state.diffs.set(key, { ...entry, token: ++diffToken, stale: true, refreshing: false });
    }
  }
  if (alwaysRender || mutated) {
    render();
  }
  for (const req of pending) {
    fetchDiffForToken(req.item, req.key, req.token, { isRefresh: true });
  }
}
