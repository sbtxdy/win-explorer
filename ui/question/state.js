const {
  normalizeUiPath,
  samePath,
  formatSize,
  formatItemRef,
  getIconName,
  isImageFile,
  isCopyablePixelImage,
  openModalDialog,
  closeModalDialog,
  announceAria,
  humanizeErrorMessage,
  isFocusLost,
  focusIfAvailable,
  positionSlidingIndicator,
  observeIndicatorResize,
  pulseCount,
  triggerShake,
  flashButtonCopied,
  setEmptyMessage,
  createStatusNotifier,
  isImeComposing,
} = window.WinExplorerUtils;
const { openItemContextMenu, createActionButton, openItemDefault } = window.WinExplorerItemUi;
const { isContextMenuShortcut, closestShortcutTarget, openAnchoredMenu } = window.WinExplorerMenu;

const state = {
  card: null,
  submission: null,
  savedSubmission: null,
  drafts: {},
  extraFiles: [],
  submitting: false,
  submittingAction: null,
  pasting: false,
  picking: false,
  hasUserEdited: false,
  unsavedReceipt: null,
  unsavedReceiptFailCount: 0,
  lastToolInputArgs: null,
  disposed: false,
  isEditingResubmit: false,
  editBaselineSnapshot: null,
  restorableEditDraft: null,
  receivedInitial: false,
  thumbCache: new Map(),
  lightboxItem: null,
  lightboxImages: [],
  lightboxIndex: 0,
  lightboxCompare: false,
  lightboxOrigSc: null,
  fileQuickLookItem: null,
  fileQuickLookMode: 'content',
  fileQuickLookError: false,
  invalidQuestionIds: new Set(),
  filesTruncated: false,
  filesOmittedCount: 0,
  renderedRefKey: null,
  renderedEditCardId: null,
  renderedNavCardId: null,
  renderedExtraKey: null,
};

let draftSaveTimer = null;
let draftSaveInFlight = false;
let draftSaveDirty = false;
let lightboxReqSeq = 0;
let lightboxCloseSeq = 0;
let lightboxClosing = false;
let cancelLightboxCloseWait = null;
let fileQlCloseSeq = 0;
let fileQlClosing = false;
let cancelFileQlCloseWait = null;
let lightboxStatusTimer = null;
let fileQlStatusTimer = null;
let lightboxZoomPan = null;
let fileQlReqSeq = 0;
let activeBusyStatusText = '';
let restoringBusyStatus = false;
let textareaPasteFallbackTimer = null;
let globalPasteFallbackTimer = null;
let lastAnsweredCount = null;
let lastRenderedView = null;

function clearTextareaPasteFallbackTimer() {
  if (textareaPasteFallbackTimer) {
    clearTimeout(textareaPasteFallbackTimer);
    textareaPasteFallbackTimer = null;
  }
}

function scheduleTextareaPasteFallback(callback, delayMs = 35) {
  clearTextareaPasteFallbackTimer();
  textareaPasteFallbackTimer = setTimeout(() => {
    textareaPasteFallbackTimer = null;
    callback();
  }, delayMs);
}

function clearGlobalPasteFallbackTimer() {
  if (globalPasteFallbackTimer) {
    clearTimeout(globalPasteFallbackTimer);
    globalPasteFallbackTimer = null;
  }
}

function scheduleGlobalPasteFallback(callback, delayMs = 35) {
  clearGlobalPasteFallbackTimer();
  globalPasteFallbackTimer = setTimeout(() => {
    globalPasteFallbackTimer = null;
    callback();
  }, delayMs);
}

const elCard = document.getElementById('qcard');
const elKindBadge = document.getElementById('q-kind-badge');
const elTitle = document.getElementById('q-title');
const elCount = document.getElementById('q-count');
const elHeaderActions = document.getElementById('q-header-actions');
const elBtnCancelEdit = document.getElementById('btn-cancel-edit');
const elBtnRestoreEdit = document.getElementById('btn-restore-edit');
const elBtnRetry = document.getElementById('btn-retry-delivery');
const elBtnEditAnswer = document.getElementById('btn-edit-answer');
const elBtnCopyAnswer = document.getElementById('btn-copy-answer');
const elSubtitle = document.getElementById('q-subtitle');
const elRefBar = document.getElementById('ref-files-bar');
const elRefLabel = document.getElementById('ref-files-label');
const elRefList = document.getElementById('ref-files-list');
const elNavBar = document.getElementById('q-nav-bar');
const elQuestions = document.getElementById('q-questions');
const elBody = document.getElementById('q-body');
const elExtraBar = document.getElementById('extra-files-bar');
const elExtraList = document.getElementById('extra-files-list');
const elFooter = document.getElementById('q-footer');
const elBtnPasteGlobal = document.getElementById('btn-paste-global');
const elBtnPickGlobal = document.getElementById('btn-pick-global');
const elBtnResetRecommended = document.getElementById('btn-reset-recommended');
const elBtnAttach = document.getElementById('btn-attach');
const elBtnSubmit = document.getElementById('btn-submit');
const elStatus = document.getElementById('status-bar');
const elCtxMenu = document.getElementById('ctx-menu');
const elLightbox = document.getElementById('img-lightbox');
const elLightboxBody = document.getElementById('img-lightbox-body') || elLightbox?.querySelector?.('.img-lightbox-body') || null;
const elLightboxTitle = document.getElementById('img-lightbox-title');
const elLightboxMeta = document.getElementById('img-lightbox-meta');
const elLightboxNav = document.getElementById('img-lightbox-nav');
const elBtnLightboxPrev = document.getElementById('btn-lightbox-prev');
const elLightboxPos = document.getElementById('img-lightbox-pos');
const elBtnLightboxNext = document.getElementById('btn-lightbox-next');
const elBtnLightboxCompare = document.getElementById('btn-lightbox-compare');
const elLightboxImg = document.getElementById('img-lightbox-img');
const elLightboxComparePane = document.getElementById('img-lightbox-compare-pane');
const elLightboxLabelA = document.getElementById('img-lightbox-label-a');
const elLightboxLabelB = document.getElementById('img-lightbox-label-b');
const elLightboxImgB = document.getElementById('img-lightbox-img-b');
const elLightboxLoading = document.getElementById('img-lightbox-loading');
const elLightboxStatus = document.getElementById('img-lightbox-status');
const elBtnLightboxClose = document.getElementById('btn-lightbox-close');
const elBtnLightboxPreview = document.getElementById('btn-lightbox-preview');
const elBtnLightboxReveal = document.getElementById('btn-lightbox-reveal');
const elBtnLightboxOpen = document.getElementById('btn-lightbox-open');
const elBtnLightboxCopy = document.getElementById('btn-lightbox-copy');
const elFileQuickLook = document.getElementById('file-quicklook');
const elFileQlTitle = document.getElementById('file-ql-title');
const elFileQlMeta = document.getElementById('file-ql-meta');
const elFileQlTabs = document.getElementById('file-ql-tabs');
const elFileQlTabsIndicator = document.getElementById('file-ql-tabs-indicator');
const elBtnFileQlTabContent = document.getElementById('btn-file-ql-tab-content');
const elBtnFileQlTabDiff = document.getElementById('btn-file-ql-tab-diff');
const elBtnFileQlClose = document.getElementById('btn-file-ql-close');
const elFileQlBody = document.getElementById('file-ql-body');
const elFileQlStatus = document.getElementById('file-ql-status');
const elBtnFileQlPreview = document.getElementById('btn-file-ql-preview');
const elBtnFileQlReveal = document.getElementById('btn-file-ql-reveal');
const elBtnFileQlOpen = document.getElementById('btn-file-ql-open');
const elBtnFileQlCopy = document.getElementById('btn-file-ql-copy');

let sizeReporter = null;
function reportSize() {
  if (sizeReporter) sizeReporter.report();
}
function reportObservedSize() {
  if (sizeReporter) sizeReporter.reportObserved();
}

function handleStatusBarToggle() {
  if (
    !restoringBusyStatus &&
    !state.disposed &&
    (state.picking || state.pasting) &&
    activeBusyStatusText &&
    !elStatus.classList.contains('show')
  ) {
    restoringBusyStatus = true;
    try {
      showStatus(activeBusyStatusText, false, { persist: true });
    } finally {
      restoringBusyStatus = false;
    }
    return;
  }
  reportSize();
}

const showStatus = createStatusNotifier(elStatus, { durationMs: 2800, onToggle: handleStatusBarToggle });

function setBusyStatus(text) {
  activeBusyStatusText = text || '';
  if (activeBusyStatusText && !state.disposed) {
    showStatus(activeBusyStatusText, false, { persist: true });
  }
}

function clearBusyStatus(clearBar = false) {
  activeBusyStatusText = '';
  if (clearBar && !state.disposed && typeof showStatus.clear === 'function') {
    showStatus.clear();
  }
}

function clearLightboxStatus() {
  clearTimeout(lightboxStatusTimer);
  lightboxStatusTimer = null;
  elLightboxStatus.textContent = '';
  elLightboxStatus.title = '';
  elLightboxStatus.className = 'img-lightbox-status';
}

function showLightboxStatus(text, isError = false) {
  const hasAriaNotify = typeof document.ariaNotify === 'function';
  elLightboxStatus.setAttribute('aria-live', hasAriaNotify ? 'off' : 'polite');
  elLightboxStatus.textContent = text;
  elLightboxStatus.title = text;
  elLightboxStatus.className = isError ? 'img-lightbox-status error' : 'img-lightbox-status';
  if (hasAriaNotify) announceAria(text, isError);
  clearTimeout(lightboxStatusTimer);
  lightboxStatusTimer = setTimeout(clearLightboxStatus, 3200);
}

function clearFileQlStatus() {
  clearTimeout(fileQlStatusTimer);
  fileQlStatusTimer = null;
  if (!elFileQlStatus) return;
  elFileQlStatus.textContent = '';
  elFileQlStatus.title = '';
  elFileQlStatus.className = 'file-ql-status';
}

function showFileQlStatus(text, isError = false, options = undefined) {
  if (!elFileQlStatus) {
    showStatus(text, isError, options);
    return;
  }
  const hasAriaNotify = typeof document.ariaNotify === 'function';
  elFileQlStatus.setAttribute('aria-live', hasAriaNotify ? 'off' : 'polite');
  const actionList = Array.isArray(options?.actions)
    ? options.actions.filter((a) => a && a.label && typeof a.onClick === 'function')
    : (options?.actionLabel && typeof options?.onAction === 'function'
        ? [{ label: options.actionLabel, onClick: options.onAction }]
        : []);
  if (actionList.length > 0) {
    const textSpan = document.createElement('span');
    textSpan.className = 'status-bar-text';
    textSpan.textContent = text;
    const actWrap = document.createElement('span');
    actWrap.className = 'status-bar-actions';
    for (const act of actionList) {
      const actBtn = document.createElement('button');
      actBtn.type = 'button';
      actBtn.className = act.primary ? 'status-bar-action primary' : 'status-bar-action';
      actBtn.textContent = act.label;
      actBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        clearFileQlStatus();
        act.onClick();
      });
      actWrap.appendChild(actBtn);
    }
    elFileQlStatus.replaceChildren(textSpan, actWrap);
  } else {
    elFileQlStatus.textContent = text;
  }
  elFileQlStatus.title = text;
  elFileQlStatus.className = isError ? 'file-ql-status is-error' : 'file-ql-status';
  if (hasAriaNotify) announceAria(text, isError);
  clearTimeout(fileQlStatusTimer);
  const defaultDuration = actionList.length > 0 ? 5000 : (isError ? 4500 : 3200);
  const duration = Number.isFinite(options?.duration) && options.duration > 0
    ? options.duration
    : defaultDuration;
  fileQlStatusTimer = options?.persist ? null : setTimeout(clearFileQlStatus, duration);
}

function notifyActionStatus(text, isError = false, options = undefined) {
  if (elLightbox.open) {
    showLightboxStatus(text, isError);
  } else if (elFileQuickLook && elFileQuickLook.open) {
    showFileQlStatus(text, isError, options);
  } else {
    showStatus(text, isError, options);
  }
}
notifyActionStatus.clear = () => {
  if (elLightbox.open) clearLightboxStatus();
  else if (elFileQuickLook && elFileQuickLook.open) clearFileQlStatus();
  else if (typeof showStatus.clear === 'function') showStatus.clear();
};

function hideQuestionSubChrome() {
  if (elSubtitle) {
    elSubtitle.style.display = 'none';
    elSubtitle.classList.add('is-hidden');
  }
  if (elRefBar) {
    elRefBar.style.display = 'none';
    elRefBar.classList.add('is-hidden');
  }
  if (elNavBar) {
    elNavBar.style.display = 'none';
    elNavBar.classList.add('is-hidden');
  }
  if (elExtraBar) {
    elExtraBar.style.display = 'none';
    elExtraBar.classList.add('is-hidden');
  }
  state.renderedRefKey = null;
  state.renderedExtraKey = null;
  state.renderedNavCardId = null;
}

function setQuestionEmptyState(message, actions = null, options = null) {
  state.renderedEditCardId = null;
  hideQuestionSubChrome();
  setEmptyMessage(elQuestions, message, 'q-empty', actions, options);
  reportSize();
}

function showQuestionErrorState(message, onRetry = retryQuestionLoad) {
  setQuestionEmptyState(
    message,
    typeof onRetry === 'function'
      ? [{ label: '重试', className: 'mini-btn', onClick: onRetry }]
      : null,
    { icon: 'warn' }
  );
}

let questionLoadSeq = 0;

async function fetchQuestionRecoveryState(isCurrent) {
  const cardInput = state.lastToolInputArgs;
  if (!cardInput) {
    setQuestionEmptyState('正在等待宿主提供问题内容…');
    return;
  }
  try {
    const res = await rpc.callServerTool('get_question_state', { cardInput, cardId: cardInput.cardId }, { priority: 'high' });
    if (!isCurrent()) return;
    if (res?.structuredContent?.card) {
      state.receivedInitial = true;
      applyPayload(res.structuredContent, { skipHydrate: true });
    } else {
      showQuestionErrorState('加载失败：未返回提问内容');
    }
  } catch (err) {
    if (isCurrent()) {
      showQuestionErrorState(`加载失败：${humanizeErrorMessage(err, '请稍后重试')}`);
    }
  }
}

function retryQuestionLoad() {
  if (state.disposed) return;
  const seq = ++questionLoadSeq;
  recovery.cancel();
  if (!state.lastToolInputArgs) {
    if (typeof init === 'function') init();
    return;
  }
  setQuestionEmptyState('正在重新加载问题…');
  fetchQuestionRecoveryState(() => !state.disposed && seq === questionLoadSeq);
}

const rpc = window.WinExplorerRpc.createBridge({
  appName: 'Win Explorer Question Card',
  appVersion: '__APP_VERSION__',
  onToolInput: (params) => {
    const args = params && params.arguments;
    state.lastToolInputArgs = args;
    if (!state.receivedInitial) recovery.schedule(2500);
    if (args && typeof args.title === 'string' && args.title.trim()) {
      elTitle.textContent = args.title.trim();
    }
  },
  onToolResult: (params) => {
    const errMsg = window.WinExplorerRpc.getToolResultError(params);
    if (errMsg) {
      recovery.cancel();
      state.receivedInitial = true;
      const cleanErr = humanizeErrorMessage(errMsg, '加载失败');
      if (!state.card) {
        if (!elTitle.textContent || elTitle.textContent === '正在加载提问卡片…' || elTitle.textContent === '正在加载提问卡片...') {
          elTitle.textContent = '提问卡片加载失败';
        }
        showQuestionErrorState(`加载失败：${cleanErr}`);
      } else {
        showStatus(`加载失败：${cleanErr}`, true);
      }
      return;
    }
    const sc = params && params.structuredContent;
    if (!sc?.card) return;
    recovery.cancel();
    state.receivedInitial = true;
    if (state.card?.cardId !== sc.card.cardId) applyPayload(sc);
  },
  onToolCancelled: () => {
    recovery.cancel();
    if (!state.receivedInitial) {
      state.receivedInitial = true;
      setQuestionEmptyState('提问卡片已取消');
    }
  },
  onHostContext: () => {
    reportSize();
  },
});

rpc.onTeardown(() => {
  state.disposed = true;
  activeBusyStatusText = '';
  cancelDraftSave();
  showStatus.clear();
  clearLightboxStatus();
  clearFileQlStatus();
  if (typeof cancelLightboxCloseWait === 'function') {
    cancelLightboxCloseWait();
    cancelLightboxCloseWait = null;
  }
  if (typeof cancelFileQlCloseWait === 'function') {
    cancelFileQlCloseWait();
    cancelFileQlCloseWait = null;
  }
  clearTextareaPasteFallbackTimer();
  clearGlobalPasteFallbackTimer();
  if (lightboxZoomPan) {
    lightboxZoomPan.destroy();
    lightboxZoomPan = null;
  }
});

const recovery = rpc.createBootstrapRecovery(async (isCurrent) => {
  if (state.receivedInitial) return;
  const seq = ++questionLoadSeq;
  await fetchQuestionRecoveryState(() => isCurrent() && !state.disposed && seq === questionLoadSeq);
});

function measureFileBarOverflow(barEl, maxCssH, measureScrollHeight = null) {
  if (!barEl || barEl.style.display === 'none') return 0;
  const clientH = typeof barEl.clientHeight === 'number' ? barEl.clientHeight : 0;
  const scrollH = typeof measureScrollHeight === 'function'
    ? measureScrollHeight(barEl)
    : (typeof barEl.scrollHeight === 'number' ? barEl.scrollHeight : 0);
  if (clientH <= 0 || scrollH <= clientH) return 0;
  const borderY = typeof barEl.offsetHeight === 'number'
    ? Math.max(0, barEl.offsetHeight - clientH)
    : 0;
  const targetH = Math.min(scrollH, Math.max(0, maxCssH - borderY));
  return Math.max(0, targetH - clientH);
}

sizeReporter = rpc.createSizeReporter({
  observeEl: elCard,
  scrollEl: elBody,
  minHeight: 110,
  fallbackMaxHeight: 800,
  measureHeight: ({ measureFlexCardHeight, measureScrollHeight, maxHeight }) => {
    const baseH = measureFlexCardHeight();
    const cardW = elCard.clientWidth || elCard.offsetWidth || 0;
    const barMaxH = cardW > 0 && cardW <= 420 ? 180 : 120;
    const totalH =
      baseH +
      measureFileBarOverflow(elSubtitle, Infinity, measureScrollHeight) +
      measureFileBarOverflow(elRefBar, barMaxH, measureScrollHeight) +
      measureFileBarOverflow(elExtraBar, barMaxH, measureScrollHeight);
    if (elCard && typeof elCard.setAttribute === 'function' && typeof elCard.removeAttribute === 'function') {
      if (totalH > maxHeight) {
        elCard.setAttribute('data-height-constrained', '');
      } else {
        elCard.removeAttribute('data-height-constrained');
      }
    }
    return totalH;
  },
});

const actions = window.WinExplorerActions.createActions({
  rpc,
  notify: notifyActionStatus,
});

const ctxMenu = window.WinExplorerMenu.createContextMenu({
  menuEl: elCtxMenu,
  scrollContainer: elBody,
  rowSelector: '.file-chip, .q-textarea',
  getMaxHeight: sizeReporter.getMaxHeight,
  onExpandHeight: sizeReporter.expandForMenu,
  onTeardown: rpc.onTeardown,
  onClose: () => {
    if (!elLightbox.open && !lightboxClosing && !elFileQuickLook?.open && !fileQlClosing) {
      sizeReporter.resetMenuHeight();
    }
  },
});

function buildDraftsForCard(card, { useRecommended = true } = {}) {
  const drafts = {};
  for (const q of (card && card.questions) || []) {
    const selected = [];
    if (useRecommended) {
      if (q.type === 'single' && typeof q.recommended === 'string' && q.recommended) {
        selected.push(q.recommended);
      } else if (q.type === 'multi' && Array.isArray(q.recommended)) {
        selected.push(...q.recommended);
      }
    }
    drafts[q.id] = {
      selected,
      customOpen: false,
      custom: '',
      text: useRecommended && q.type === 'text' && typeof q.recommended === 'string' ? q.recommended : '',
      files: [],
    };
  }
  return drafts;
}

function initDraftsForCard(card, { useRecommended = true } = {}) {
  state.drafts = buildDraftsForCard(card, { useRecommended });
  state.extraFiles = [];
  state.invalidQuestionIds.clear();
}

function isQuestionAnswered(q) {
  const d = state.drafts[q.id];
  if (!d) return false;
  if (q.type === 'text') {
    return Boolean((typeof d.text === 'string' && d.text.trim()) || (Array.isArray(d.files) && d.files.length > 0));
  }
  const hasSelected = Array.isArray(d.selected) && d.selected.length > 0;
  const hasCustom = Boolean(d.customOpen && typeof d.custom === 'string' && d.custom.trim());
  const hasFiles = Boolean(d.customOpen && Array.isArray(d.files) && d.files.length > 0);
  return hasSelected || hasCustom || hasFiles;
}

function questionHasRecommended(q) {
  if (!q) return false;
  if (q.type === 'multi') return Array.isArray(q.recommended) && q.recommended.length > 0;
  return typeof q.recommended === 'string' && q.recommended.length > 0;
}

function cardHasRecommended(card = state.card) {
  if (!card || !Array.isArray(card.questions)) return false;
  return card.questions.some(questionHasRecommended);
}

function applyRecommendedToDrafts(card = state.card) {
  if (!card || !Array.isArray(card.questions)) return [];
  const defaults = buildDraftsForCard(card, { useRecommended: true });
  const resetIds = [];
  for (const q of card.questions) {
    if (!questionHasRecommended(q)) continue;
    const def = defaults[q.id];
    if (!def) continue;
    const cur = state.drafts[q.id];
    const preservedFiles = Array.isArray(cur?.files) ? [...cur.files] : [];
    state.drafts[q.id] = {
      selected: Array.isArray(def.selected) ? [...def.selected] : [],
      customOpen: false,
      custom: '',
      text: def.text || '',
      files: preservedFiles,
    };
    state.invalidQuestionIds.delete(q.id);
    resetIds.push(q.id);
  }
  return resetIds;
}

function isDraftEqualToDefaultRecommended(card = state.card) {
  if (!card || !Array.isArray(card.questions)) return false;
  const defaults = buildDraftsForCard(card, { useRecommended: true });
  let hasRec = false;
  for (const q of card.questions) {
    if (!questionHasRecommended(q)) continue;
    hasRec = true;
    const cur = state.drafts[q.id];
    const def = defaults[q.id];
    if (!cur || !def) return false;
    if (q.type === 'text') {
      if ((cur.text || '') !== (def.text || '')) return false;
    } else {
      if (Boolean(cur.customOpen)) return false;
      const curSel = Array.isArray(cur.selected) ? cur.selected : [];
      const defSel = Array.isArray(def.selected) ? def.selected : [];
      if (curSel.length !== defSel.length) return false;
      if (!defSel.every((val) => curSel.includes(val))) return false;
    }
  }
  return hasRec;
}

function isUsingDefaultRecommended() {
  if (!state.card || state.submission || state.isEditingResubmit) return false;
  if (!cardHasRecommended(state.card)) return false;
  if (Array.isArray(state.extraFiles) && state.extraFiles.length > 0) return false;
  const questions = state.card.questions || [];
  if (!questions.every((q) => q.optional || isQuestionAnswered(q))) return false;
  if (!isDraftEqualToDefaultRecommended(state.card)) return false;
  for (const q of questions) {
    const cur = state.drafts[q.id];
    if (!cur) return false;
    if ((q.type === 'text' || cur.customOpen) && Array.isArray(cur.files) && cur.files.length > 0) return false;
    if (!questionHasRecommended(q)) {
      if (q.type === 'text') {
        if ((cur.text || '') !== '') return false;
      } else {
        if (Boolean(cur.customOpen)) return false;
        if (Array.isArray(cur.selected) && cur.selected.length > 0) return false;
      }
    }
  }
  return true;
}

function canSaveDraft(targetCard = state.card) {
  return Boolean(
    !state.disposed &&
    targetCard &&
    state.card === targetCard &&
    !state.submission &&
    !state.isEditingResubmit &&
    !state.submitting
  );
}

function cancelDraftSave() {
  clearTimeout(draftSaveTimer);
  draftSaveTimer = null;
  draftSaveDirty = false;
}

function collectDraftPayload({ includeCustomOpen = false } = {}) {
  const answers = {};
  for (const q of (state.card && state.card.questions) || []) {
    const d = state.drafts[q.id];
    if (!d) continue;
    if (q.type === 'text') {
      answers[q.id] = { text: d.text || '', files: (d.files || []).map((f) => f.path) };
    } else {
      const customOpen = q.allowCustom !== false && Boolean(d.customOpen);
      const entry = {
        selected: Array.isArray(d.selected) ? d.selected : [],
        custom: customOpen ? (d.custom || '') : '',
        files: customOpen ? (d.files || []).map((f) => f.path) : [],
      };
      if (includeCustomOpen) entry.customOpen = customOpen;
      answers[q.id] = entry;
    }
  }
  return {
    answers,
    extraFiles: state.extraFiles.map((f) => f.path),
  };
}

function serializeDraftSnapshot() {
  return JSON.stringify(collectDraftPayload({ includeCustomOpen: true }));
}

function cloneEditableDraftState() {
  const drafts = {};
  for (const [qid, d] of Object.entries(state.drafts || {})) {
    drafts[qid] = {
      selected: Array.isArray(d.selected) ? [...d.selected] : [],
      customOpen: Boolean(d.customOpen),
      custom: d.custom || '',
      text: d.text || '',
      files: Array.isArray(d.files) ? [...d.files] : [],
    };
  }
  return {
    drafts,
    extraFiles: Array.isArray(state.extraFiles) ? [...state.extraFiles] : [],
  };
}

function hasEditResubmitChanges() {
  if (!state.isEditingResubmit || !state.editBaselineSnapshot) return false;
  return serializeDraftSnapshot() !== state.editBaselineSnapshot;
}

function flushDraftSave(targetCard, { force = false } = {}) {
  if (!canSaveDraft(targetCard)) {
    draftSaveDirty = false;
    return;
  }
  if (draftSaveInFlight && !force) {
    draftSaveDirty = true;
    return;
  }
  draftSaveDirty = false;
  if (!force) {
    draftSaveInFlight = true;
  }
  const buildArgs = (includeSnapshot) => {
    const { answers, extraFiles } = collectDraftPayload({ includeCustomOpen: true });
    return {
      cardId: targetCard.cardId,
      answers,
      extraFiles,
      ...(includeSnapshot ? { cardSnapshot: targetCard } : {}),
    };
  };
  rpc.callServerTool('save_question_draft', buildArgs(false))
    .then((res) => {
      if (res?.structuredContent?.cardMissing === true) {
        if (state.card === targetCard && !state.disposed && canSaveDraft(targetCard)) {
          draftSaveDirty = false;
          return rpc.callServerTool('save_question_draft', buildArgs(true));
        }
      }
    })
    .catch(() => {
      // Non-fatal background draft save error.
    })
    .finally(() => {
      if (!force) {
        draftSaveInFlight = false;
        if (draftSaveDirty && !draftSaveTimer && canSaveDraft()) {
          flushDraftSave(state.card);
        }
      }
    });
}

function flushPendingDraftSave({ force = false } = {}) {
  if (!draftSaveTimer && !draftSaveDirty) return;
  const targetCard = state.card;
  if (draftSaveTimer) {
    clearTimeout(draftSaveTimer);
    draftSaveTimer = null;
  }
  flushDraftSave(targetCard, { force });
}

function scheduleDraftSave() {
  state.hasUserEdited = true;
  cancelDraftSave();
  if (!canSaveDraft()) return;
  const targetCard = state.card;
  draftSaveTimer = setTimeout(() => {
    draftSaveTimer = null;
    flushDraftSave(targetCard);
  }, 500);
}

function seedThumbCache(items) {
  for (const it of items || []) {
    if (it && it.path && it.thumbDataUrl) {
      state.thumbCache.set(normalizeUiPath(it.path), it.thumbDataUrl);
    }
  }
}

function revealThumbImg(imgEl, dataUrl) {
  if (!imgEl || !dataUrl) return;
  imgEl.src = dataUrl;
  imgEl.style.display = 'block';
  imgEl.classList.add('is-loaded');
}

function ensureImageThumb(fileItem, imgEl) {
  if (!fileItem || !fileItem.path || !imgEl) return;
  const key = normalizeUiPath(fileItem.path);
  if (fileItem.thumbDataUrl) {
    state.thumbCache.set(key, fileItem.thumbDataUrl);
  }
  const cached = state.thumbCache.get(key);
  if (cached && cached !== 'pending' && cached !== 'failed') {
    revealThumbImg(imgEl, cached);
    return;
  }
  if (cached === 'pending' || cached === 'failed') return;
  if (fileItem.exists === false || fileItem.isBrokenLink || !isImageFile(fileItem)) return;
  state.thumbCache.set(key, 'pending');
  rpc.callServerTool('get_image_preview', { path: fileItem.path, maxDim: 160 }, { priority: 'low' })
    .then((res) => {
      if (state.disposed) return;
      const dataUrl = res?.structuredContent?.dataUrl;
      if (!dataUrl) {
        state.thumbCache.set(key, 'failed');
        return;
      }
      state.thumbCache.set(key, dataUrl);
      const targets = [elRefList, elQuestions, elExtraList];
      for (const root of targets) {
        for (const node of root.querySelectorAll('.file-chip-thumb')) {
          if (node.dataset?.pathKey === key) {
            revealThumbImg(node, dataUrl);
          }
        }
      }
    })
    .catch(() => {
      state.thumbCache.set(key, 'failed');
    });
}

function ensureLightboxZoomPan() {
  if (
    !lightboxZoomPan &&
    elLightboxBody &&
    elLightboxImg &&
    window.WinExplorerZoomPan &&
    typeof window.WinExplorerZoomPan.attachZoomPanSurface === 'function'
  ) {
    lightboxZoomPan = window.WinExplorerZoomPan.attachZoomPanSurface(elLightboxBody, elLightboxImg, {
      minScale: 1,
      maxScale: 4,
      toggleScale: 2.2,
      allowClickToggle: true,
      showHud: true,
    });
  }
  return lightboxZoomPan;
}

function destroyLightboxZoomPan() {
  if (lightboxZoomPan) {
    lightboxZoomPan.reset(true);
    lightboxZoomPan.destroy();
    lightboxZoomPan = null;
  }
}

function applyLightboxDynamicMaxScale(sc) {
  if (!lightboxZoomPan || typeof lightboxZoomPan.setMaxScale !== 'function') return;
  const natW = Number(sc?.origWidth) || Number(elLightboxImg?.naturalWidth) || 0;
  const natH = Number(sc?.origHeight) || Number(elLightboxImg?.naturalHeight) || 0;
  const dispW = elLightboxImg?.clientWidth || elLightboxImg?.offsetWidth || elLightboxBody?.clientWidth || 0;
  const dispH = elLightboxImg?.clientHeight || elLightboxImg?.offsetHeight || elLightboxBody?.clientHeight || 0;
  let natScale = 4;
  if (natW > 0 && dispW > 0) natScale = Math.max(natScale, natW / dispW);
  if (natH > 0 && dispH > 0) natScale = Math.max(natScale, natH / dispH);
  lightboxZoomPan.setMaxScale(Math.max(4, Math.min(12, natScale)));
}

if (elLightboxImg && typeof elLightboxImg.addEventListener === 'function') {
  elLightboxImg.addEventListener('load', () => {
    if (!state.lightboxCompare && state.lightboxItem) {
      applyLightboxDynamicMaxScale(state.lightboxOrigSc);
    }
  });
}

function collectCardImages() {
  if (!state.card) return [];
  const out = [];
  const seen = new Set();
  const pushIfImage = (item) => {
    if (!item || !item.path) return;
    if (item.exists === false || item.isBrokenLink) return;
    if (!isImageFile(item)) return;
    const key = normalizeUiPath(item.path);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(item);
  };
  for (const f of state.card.files || []) {
    pushIfImage(f);
  }
  if (state.submission) {
    const answers = state.submission.answers || {};
    for (const q of state.card.questions || []) {
      const ans = Object.hasOwn(answers, q.id) ? answers[q.id] : null;
      for (const f of ans?.files || []) pushIfImage(f);
    }
    for (const f of state.submission.extraFiles || []) pushIfImage(f);
  } else {
    for (const q of state.card.questions || []) {
      const d = state.drafts[q.id];
      if (!d) continue;
      if (q.type !== 'text' && !d.customOpen) continue;
      for (const f of d.files || []) pushIfImage(f);
    }
    for (const f of state.extraFiles || []) pushIfImage(f);
  }
  return out;
}

function seedLightboxImageEl(imgEl, fileItem, fallbackAlt) {
  const key = normalizeUiPath(fileItem.path);
  const cachedThumb = state.thumbCache.get(key);
  imgEl.alt = fileItem.name || fallbackAlt;
  if (cachedThumb && cachedThumb !== 'pending' && cachedThumb !== 'failed') {
    imgEl.src = cachedThumb;
    imgEl.style.display = 'block';
    return true;
  }
  imgEl.removeAttribute('src');
  imgEl.style.display = 'none';
  return false;
}

function clearLightboxCompareDom() {
  if (elLightbox) elLightbox.classList.remove('is-comparing');
  if (elLightboxBody) elLightboxBody.classList.remove('is-comparing');
  if (elLightboxComparePane) elLightboxComparePane.style.display = 'none';
  if (elLightboxLabelA) elLightboxLabelA.textContent = '';
  if (elLightboxLabelB) elLightboxLabelB.textContent = '';
  if (elLightboxImgB) {
    elLightboxImgB.removeAttribute('src');
    elLightboxImgB.style.display = 'none';
  }
  if (elBtnLightboxCompare) {
    elBtnLightboxCompare.setAttribute('aria-pressed', 'false');
  }
}

function syncLightboxChrome() {
  const total = state.lightboxImages.length;
  const hasMulti = total >= 2;
  if (!hasMulti && state.lightboxCompare) {
    state.lightboxCompare = false;
  }
  if (elLightboxNav) {
    elLightboxNav.style.display = hasMulti ? 'inline-flex' : 'none';
  }
  if (elLightboxPos) {
    elLightboxPos.textContent = hasMulti ? `${state.lightboxIndex + 1} / ${total}` : '1 / 1';
  }
  if (elBtnLightboxCompare) {
    elBtnLightboxCompare.style.display = hasMulti ? 'inline-flex' : 'none';
    elBtnLightboxCompare.setAttribute('aria-pressed', String(Boolean(state.lightboxCompare && hasMulti)));
  }
  if (state.lightboxCompare && hasMulti) {
    if (elLightbox) elLightbox.classList.add('is-comparing');
    if (elLightboxBody) elLightboxBody.classList.add('is-comparing');
    if (elLightboxComparePane) elLightboxComparePane.style.display = 'contents';
  } else {
    clearLightboxCompareDom();
  }
  if (typeof syncQuestionLightboxCopyImageBtn === 'function') {
    syncQuestionLightboxCopyImageBtn();
  }
}

function showLightboxLoadingMessage(text) {
  const focusInLoading = Boolean(
    document.activeElement &&
    typeof elLightboxLoading.contains === 'function' &&
    elLightboxLoading.contains(document.activeElement)
  );
  elLightboxLoading.className = 'img-lightbox-loading';
  elLightboxLoading.removeAttribute('role');
  elLightboxLoading.textContent = text;
  elLightboxLoading.style.display = 'block';
  if ((focusInLoading || isFocusLost()) && elLightbox.open && typeof elLightbox.focus === 'function') {
    elLightbox.focus({ preventScroll: true });
  }
}

function showLightboxErrorMessage(msg, { nonBlocking = false } = {}) {
  elLightboxLoading.className = nonBlocking ? 'img-lightbox-loading error is-banner' : 'img-lightbox-loading error';
  elLightboxLoading.setAttribute('role', 'alert');
  const textSpan = document.createElement('span');
  textSpan.textContent = msg;
  const retryBtn = document.createElement('button');
  retryBtn.type = 'button';
  retryBtn.className = 'mini-btn';
  retryBtn.textContent = '重试';
  retryBtn.addEventListener('click', () => loadLightboxCurrentView());
  elLightboxLoading.replaceChildren(textSpan, retryBtn);
  elLightboxLoading.style.display = 'flex';
}

function formatLightboxMeta(fileItem, sc) {
  const dims = sc?.origWidth && sc?.origHeight ? `${sc.origWidth}×${sc.origHeight}` : '';
  const sz = fileItem?.size ? formatSize(fileItem.size) : (sc?.size ? formatSize(sc.size) : '');
  return [dims, sz].filter(Boolean).join(' · ');
}

function loadLightboxCurrentView() {
  const list = state.lightboxImages;
  const itemA = state.lightboxItem || list[state.lightboxIndex] || null;
  if (!itemA || !itemA.path) return;
  state.lightboxItem = itemA;
  state.lightboxOrigSc = null;
  syncLightboxChrome();

  if (elBtnLightboxPreview) {
    const canSidePreview = Boolean(rpc.canPreview() && itemA.fileUri);
    elBtnLightboxPreview.style.display = canSidePreview ? 'inline-flex' : 'none';
  }

  if (state.lightboxCompare && list.length >= 2) {
    destroyLightboxZoomPan();
    const idxA = state.lightboxIndex;
    const idxB = (idxA + 1) % list.length;
    const itemB = list[idxB];
    const nameA = itemA.name || itemA.relativePath || itemA.path;
    const nameB = itemB.name || itemB.relativePath || itemB.path;
    elLightboxTitle.textContent = `${nameA} / ${nameB}`;
    elLightboxMeta.textContent = [
      itemA.size ? formatSize(itemA.size) : '',
      itemB.size ? formatSize(itemB.size) : '',
    ].filter(Boolean).join(' | ');
    if (elLightboxLabelA) elLightboxLabelA.textContent = `${idxA + 1}. ${nameA}`;
    if (elLightboxLabelB) elLightboxLabelB.textContent = `${idxB + 1}. ${nameB}`;

    const hasThumbA = seedLightboxImageEl(elLightboxImg, itemA, '图片预览');
    const hasThumbB = elLightboxImgB ? seedLightboxImageEl(elLightboxImgB, itemB, '对比图片预览') : false;
    showLightboxLoadingMessage('正在加载高清预览…');

    const seq = ++lightboxReqSeq;
    Promise.allSettled([
      rpc.callServerTool('get_image_preview', { path: itemA.path, maxDim: 1440 }, { priority: 'high' }),
      rpc.callServerTool('get_image_preview', { path: itemB.path, maxDim: 1440 }, { priority: 'high' }),
    ]).then(([resA, resB]) => {
      if (state.disposed || seq !== lightboxReqSeq || !state.lightboxCompare || state.lightboxItem !== itemA) return;
      const scA = resA.status === 'fulfilled' ? resA.value?.structuredContent : null;
      const scB = resB.status === 'fulfilled' ? resB.value?.structuredContent : null;
      let hiResA = false;
      let hiResB = false;
      if (scA?.dataUrl) {
        elLightboxImg.src = scA.dataUrl;
        elLightboxImg.style.display = 'block';
        hiResA = true;
      }
      if (elLightboxImgB && scB?.dataUrl) {
        elLightboxImgB.src = scB.dataUrl;
        elLightboxImgB.style.display = 'block';
        hiResB = true;
      }
      elLightboxMeta.textContent = [
        formatLightboxMeta(itemA, scA),
        formatLightboxMeta(itemB, scB),
      ].filter(Boolean).join(' | ');
      if (hiResA && hiResB) {
        elLightboxLoading.style.display = 'none';
      } else if (hiResA || hiResB) {
        const failedSide = hiResA ? '右侧' : '左侧';
        const failedRes = hiResA ? resB : resA;
        const failedHasThumb = hiResA ? hasThumbB : hasThumbA;
        const errMsg = humanizeErrorMessage(
          failedRes.status === 'rejected' ? failedRes.reason : '',
          '未返回可用的图片预览'
        );
        if (failedHasThumb) {
          showLightboxErrorMessage(`${failedSide}高清加载失败，当前为缩略图预览：${errMsg}`, { nonBlocking: true });
        } else {
          showLightboxErrorMessage(`${failedSide}对比图片加载失败：${errMsg}`, { nonBlocking: true });
        }
      } else {
        const rawReason =
          (resA.status === 'rejected' && resA.reason) ||
          (resB.status === 'rejected' && resB.reason) ||
          '';
        const errMsg = humanizeErrorMessage(rawReason, '未返回可用的图片预览');
        if (hasThumbA || hasThumbB) {
          showLightboxErrorMessage(`高清加载失败，当前为缩略图预览：${errMsg}`, { nonBlocking: true });
        } else {
          showLightboxErrorMessage(`加载图片失败：${errMsg}`);
        }
      }
    });
    return;
  }

  const zoomPan = ensureLightboxZoomPan();
  if (zoomPan) zoomPan.reset(true);
  elLightboxTitle.textContent = itemA.name || itemA.relativePath || itemA.path;
  elLightboxMeta.textContent = itemA.size ? formatSize(itemA.size) : '';
  const hasThumb = seedLightboxImageEl(elLightboxImg, itemA, '图片预览');
  showLightboxLoadingMessage('正在加载高清预览…');

  const seq = ++lightboxReqSeq;
  rpc.callServerTool('get_image_preview', { path: itemA.path, maxDim: 1440 }, { priority: 'high' })
    .then((res) => {
      if (state.disposed || seq !== lightboxReqSeq || state.lightboxCompare || state.lightboxItem !== itemA) return;
      const sc = res?.structuredContent;
      let hasHiRes = false;
      if (sc?.dataUrl) {
        const wasHidden = elLightboxImg.style.display === 'none';
        elLightboxImg.src = sc.dataUrl;
        elLightboxImg.style.display = 'block';
        if (wasHidden && window.WinExplorerMotion) {
          window.WinExplorerMotion.animateDirectionalEnter(elLightboxImg, 'fade', {
            duration: window.WinExplorerMotion.MOTION_DURATIONS.enterFast,
          });
        }
        hasHiRes = true;
      }
      state.lightboxOrigSc = sc || null;
      applyLightboxDynamicMaxScale(sc);
      elLightboxMeta.textContent = formatLightboxMeta(itemA, sc);
      if (hasHiRes) {
        elLightboxLoading.style.display = 'none';
      } else if (hasThumb) {
        showLightboxErrorMessage('高清加载失败，当前为缩略图预览（未返回可用的高清预览）', { nonBlocking: true });
      } else {
        showLightboxErrorMessage('加载图片失败：未返回可用的图片预览');
      }
    })
    .catch((err) => {
      if (state.disposed || seq !== lightboxReqSeq || state.lightboxCompare || state.lightboxItem !== itemA) return;
      const errMsg = humanizeErrorMessage(err, '未知错误');
      if (hasThumb) {
        showLightboxErrorMessage(`高清加载失败，当前为缩略图预览：${errMsg}`, { nonBlocking: true });
      } else {
        showLightboxErrorMessage(`加载图片失败：${errMsg}`);
      }
    });
}

function stepLightboxImage(delta) {
  if (!elLightbox.open || state.lightboxImages.length < 2) return;
  const total = state.lightboxImages.length;
  state.lightboxIndex = (state.lightboxIndex + delta + total) % total;
  state.lightboxItem = state.lightboxImages[state.lightboxIndex];
  if (lightboxZoomPan) lightboxZoomPan.reset(true);
  loadLightboxCurrentView();
}

function toggleLightboxCompare() {
  if (!elLightbox.open || state.lightboxImages.length < 2) return;
  if (lightboxZoomPan) lightboxZoomPan.reset(true);
  state.lightboxCompare = !state.lightboxCompare;
  loadLightboxCurrentView();
}

function resetLightboxStateOnClose() {
  lightboxReqSeq += 1;
  state.lightboxItem = null;
  state.lightboxImages = [];
  state.lightboxIndex = 0;
  state.lightboxCompare = false;
  state.lightboxOrigSc = null;
  clearLightboxCompareDom();
  if (elLightboxNav) elLightboxNav.style.display = 'none';
  if (elBtnLightboxCompare) elBtnLightboxCompare.style.display = 'none';
  if (lightboxZoomPan) lightboxZoomPan.reset(true);
}

function openImageLightbox(fileItem, triggerEl = null) {
  if (!fileItem || !fileItem.path) return;
  lightboxCloseSeq += 1;
  lightboxClosing = false;
  if (typeof cancelLightboxCloseWait === 'function') {
    cancelLightboxCloseWait();
    cancelLightboxCloseWait = null;
  }
  ctxMenu.close();
  clearLightboxStatus();
  const list = collectCardImages();
  const key = normalizeUiPath(fileItem.path);
  let idx = list.findIndex((it) => normalizeUiPath(it.path) === key);
  if (idx < 0) {
    list.unshift(fileItem);
    idx = 0;
  }
  state.lightboxImages = list;
  state.lightboxIndex = idx;
  state.lightboxItem = list[idx];
  state.lightboxCompare = false;
  state.lightboxOrigSc = null;

  if (sizeReporter) sizeReporter.expandForMenu(460);
  openModalDialog(elLightbox, triggerEl);
  if (typeof elLightbox.focus === 'function') {
    elLightbox.focus({ preventScroll: true });
  }
  loadLightboxCurrentView();
}

function restoreDraftsFromDraft(card, draftObj) {
  initDraftsForCard(card, { useRecommended: false });
  const answers = (draftObj && draftObj.answers) || {};
  let hasContent = false;
  for (const q of card.questions || []) {
    const saved = Object.hasOwn(answers, q.id) ? answers[q.id] : undefined;
    const draft = Object.hasOwn(state.drafts, q.id) ? state.drafts[q.id] : undefined;
    if (!saved || !draft) continue;
    if (q.type === 'text') {
      draft.files = Array.isArray(saved.files) ? [...saved.files] : [];
      seedThumbCache(draft.files);
      draft.text = typeof saved.text === 'string' ? saved.text : '';
      if (draft.files.length > 0 || draft.text.trim()) hasContent = true;
    } else {
      draft.selected = Array.isArray(saved.selected) ? [...saved.selected] : [];
      if (q.type === 'single' && draft.selected.length > 1) {
        draft.selected = draft.selected.slice(0, 1);
      }
      const savedCustom = typeof saved.custom === 'string' ? saved.custom : '';
      const savedFiles = Array.isArray(saved.files) ? [...saved.files] : [];
      const hasExplicitFlag = typeof saved.customOpen === 'boolean';
      let customOpen = hasExplicitFlag
        ? saved.customOpen
        : Boolean(savedCustom || savedFiles.length > 0);
      if (q.allowCustom === false || (q.type === 'single' && draft.selected.length > 0)) {
        customOpen = false;
      }
      draft.customOpen = customOpen;
      draft.custom = customOpen ? savedCustom : '';
      draft.files = customOpen ? savedFiles : [];
      seedThumbCache(draft.files);
      if (draft.selected.length > 0 || draft.custom.trim() || draft.customOpen || draft.files.length > 0) {
        hasContent = true;
      }
    }
  }
  state.extraFiles = Array.isArray(draftObj && draftObj.extraFiles) ? [...draftObj.extraFiles] : [];
  seedThumbCache(state.extraFiles);
  if (state.extraFiles.length > 0) hasContent = true;
  return hasContent;
}

function restoreDraftsFromSubmission(card, submission) {
  initDraftsForCard(card, { useRecommended: false });
  const answers = (submission && submission.answers) || {};
  for (const q of card.questions || []) {
    const ans = Object.hasOwn(answers, q.id) ? answers[q.id] : undefined;
    const draft = Object.hasOwn(state.drafts, q.id) ? state.drafts[q.id] : undefined;
    if (!ans || !draft) continue;
    if (q.type === 'text') {
      draft.text = ans.text || '';
      draft.files = Array.isArray(ans.files) ? [...ans.files] : [];
      seedThumbCache(draft.files);
    } else {
      draft.selected = Array.isArray(ans.selected) ? [...ans.selected] : [];
      if (q.allowCustom === false) {
        draft.custom = '';
        draft.files = [];
        draft.customOpen = false;
      } else {
        draft.custom = ans.custom || '';
        draft.files = Array.isArray(ans.files) ? [...ans.files] : [];
        seedThumbCache(draft.files);
        draft.customOpen = Boolean(draft.custom || draft.files.length > 0);
      }
    }
  }
  state.extraFiles = Array.isArray(submission && submission.extraFiles) ? [...submission.extraFiles] : [];
  seedThumbCache(state.extraFiles);
}

function focusFallbackAfterStatusAction(preferredQid = null) {
  if (!isFocusLost()) return true;
  if (preferredQid && typeof focusQuestionPrimaryControl === 'function' && focusQuestionPrimaryControl(preferredQid)) {
    return true;
  }
  if (focusIfAvailable(elBtnResetRecommended)) return true;
  if (typeof focusFirstQuestionControl === 'function') {
    focusFirstQuestionControl();
    if (!isFocusLost()) return true;
  }
  if (focusIfAvailable(elBtnSubmit)) return true;
  return focusIfAvailable(elBody);
}

function resetRecommendedWithUndo({ targetCard = state.card, wasResetBtnFocused = false, focusQid = null } = {}) {
  if (!targetCard || state.disposed || state.submission || state.submitting || state.pasting || state.picking || state.card !== targetCard) {
    return false;
  }
  if (!cardHasRecommended(targetCard) || isDraftEqualToDefaultRecommended(targetCard)) return false;
  const prevSnapshot = cloneEditableDraftState();
  const resetIds = applyRecommendedToDrafts(targetCard);
  const preferredQid = focusQid || resetIds[0] || null;
  scheduleDraftSave();
  render();
  showStatus('已恢复推荐选项', false, {
    actionLabel: '撤销',
    onAction: () => {
      if (state.disposed || state.submitting || state.pasting || state.picking || state.submission || state.card !== targetCard) return;
      state.drafts = prevSnapshot.drafts;
      state.extraFiles = prevSnapshot.extraFiles;
      state.invalidQuestionIds.clear();
      for (const info of findOverlengthQuestions(targetCard)) {
        state.invalidQuestionIds.add(info.question.id);
      }
      scheduleDraftSave();
      render();
      focusFallbackAfterStatusAction(preferredQid);
    },
  });
  if ((wasResetBtnFocused && (isFocusLost() || elBtnResetRecommended?.style.display === 'none')) || isFocusLost()) {
    const undoBtn = elStatus?.querySelector?.('.status-bar-action');
    if (!focusIfAvailable(undoBtn)) {
      focusFallbackAfterStatusAction(preferredQid);
    }
  }
  return true;
}

function showRestoredDraftNotice() {
  const targetCard = state.card;
  if (!targetCard) return;
  if (!cardHasRecommended(targetCard) || isDraftEqualToDefaultRecommended(targetCard)) {
    showStatus('已恢复上次未提交的草稿');
    return;
  }
  showStatus('已恢复上次未提交的草稿', false, {
    actionLabel: '恢复推荐',
    onAction: () => {
      resetRecommendedWithUndo({ targetCard });
    },
  });
}

function hydratePersistedState(cardId) {
  if (!cardId) return;
  rpc.callServerTool('get_question_state', { cardId }, { priority: 'high' })
    .then((res) => {
      const sc = res && res.structuredContent;
      if (
        !sc ||
        !state.card ||
        state.card.cardId !== cardId ||
        state.isEditingResubmit ||
        state.submitting ||
        state.submission ||
        state.picking ||
        state.pasting
      ) {
        return;
      }
      if (sc.submission) {
        cancelDraftSave();
        state.restorableEditDraft = null;
        state.submission = sc.submission;
        render();
        return;
      }
      if (sc.draft && !state.hasUserEdited) {
        const restored = restoreDraftsFromDraft(state.card, sc.draft);
        render();
        if (restored) showRestoredDraftNotice();
      }
    })
    .catch(() => {
      // Non-fatal: keep interactive draft.
    });
}

function applyPayload(sc, { skipHydrate = false } = {}) {
  if (!sc || typeof sc !== 'object' || !sc.card) return;
  cancelDraftSave();
  clearFileQlStatus();
  state.unsavedReceipt = null;
  state.unsavedReceiptFailCount = 0;
  state.fileQuickLookError = false;
  state.hasUserEdited = false;
  state.invalidQuestionIds.clear();
  state.renderedEditCardId = null;
  state.renderedNavCardId = null;
  state.renderedExtraKey = null;
  lastAnsweredCount = null;
  lastRenderedView = null;
  state.card = sc.card;
  state.filesTruncated = Boolean(sc.filesTruncated);
  state.filesOmittedCount = Number.isInteger(sc.filesOmittedCount) && sc.filesOmittedCount > 0
    ? sc.filesOmittedCount
    : 0;
  state.submission = sc.submission || null;
  state.savedSubmission = null;
  state.isEditingResubmit = false;
  state.editBaselineSnapshot = null;
  state.restorableEditDraft = null;
  seedThumbCache(sc.card.files);
  let restoredDraft = false;
  if (!state.submission && sc.draft) {
    restoredDraft = restoreDraftsFromDraft(sc.card, sc.draft);
  } else {
    initDraftsForCard(sc.card);
  }
  if (!state.submission && !skipHydrate) {
    hydratePersistedState(sc.card.cardId);
  }
  render();
  if (skipHydrate && restoredDraft) {
    showRestoredDraftNotice();
  }
}

function isSingleTextQuestionCard() {
  const qs = state.card && Array.isArray(state.card.questions) ? state.card.questions : [];
  return qs.length === 1 && qs[0].type === 'text';
}

function getMaxAnswerLength() {
  const limit = state.card && state.card.limits && state.card.limits.maxAnswerLen;
  return Number.isInteger(limit) && limit > 0 ? limit : 12000;
}

function getQuestionTextValue(q, draft = state.drafts[q?.id]) {
  if (!q || !draft) return '';
  return q.type === 'text' ? (draft.text || '') : (draft.customOpen ? (draft.custom || '') : '');
}

function getQuestionOverlengthInfo(q, draft = state.drafts[q?.id]) {
  const maxLen = getMaxAnswerLength();
  const textVal = getQuestionTextValue(q, draft);
  if (textVal.length > maxLen) {
    return { question: q, length: textVal.length, maxLen };
  }
  return null;
}

function findOverlengthQuestions(card) {
  const list = [];
  for (const q of (card && card.questions) || []) {
    const info = getQuestionOverlengthInfo(q);
    if (info) list.push(info);
  }
  return list;
}

function getAttachmentLimit(isPerQuestion) {
  const limits = state.card && state.card.limits;
  if (isPerQuestion) {
    return (limits && Number.isInteger(limits.maxAttachmentsPerQ) && limits.maxAttachmentsPerQ) || 10;
  }
  return (limits && Number.isInteger(limits.maxCardAttachments) && limits.maxCardAttachments) || 15;
}

function mergeFileList(targetList, incomingItems, maxCount = 15) {
  let added = 0;
  let dropped = 0;
  const addedItems = [];
  for (const item of incomingItems || []) {
    if (!item || !item.path) continue;
    const dup = targetList.some((existing) => samePath(existing.path, item.path));
    if (dup) continue;
    if (targetList.length >= maxCount) {
      dropped += 1;
      continue;
    }
    targetList.push(item);
    addedItems.push(item);
    added += 1;
  }
  return { added, dropped, addedItems };
}

function insertTextAtCursor(textareaEl, textVal, range = null) {
  if (!textareaEl || !textVal) return;
  const len = textareaEl.value.length;
  const rawStart = range && typeof range.start === 'number'
    ? range.start
    : (typeof textareaEl.selectionStart === 'number' ? textareaEl.selectionStart : len);
  const rawEnd = range && typeof range.end === 'number'
    ? range.end
    : (typeof textareaEl.selectionEnd === 'number' ? textareaEl.selectionEnd : len);
  const start = Math.max(0, Math.min(len, rawStart));
  const end = Math.max(start, Math.min(len, rawEnd));
  textareaEl.value = textareaEl.value.slice(0, start) + textVal + textareaEl.value.slice(end);
  if (typeof textareaEl.setSelectionRange === 'function') {
    const nextPos = start + textVal.length;
    textareaEl.setSelectionRange(nextPos, nextPos);
  }
}

function looksLikeLocalPathText(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return false;
  const lines = rawText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (lines.length === 0 || lines.length > 15) return false;
  const re = /^(?:["']?)(?:[a-zA-Z]:[\\/]|file:\/\/|\/[a-zA-Z](?:\/|$)|\/mnt\/[a-zA-Z](?:\/|$)|~[\\/]|(?:\\\\|\/\/)wsl(?:\.localhost|\$)[\\/])/i;
  return lines.every((line) => re.test(line));
}

function syncSubmitDisabled() {
  const locked = state.submitting || state.pasting || state.picking;
  elBtnSubmit.disabled = locked;
  elBtnAttach.disabled = locked;
  elBtnPasteGlobal.disabled = locked;
  elBtnPickGlobal.disabled = locked;
  elBtnCancelEdit.disabled = locked;
  if (elBtnResetRecommended) {
    const showResetRec = Boolean(
      state.card &&
      !state.submission &&
      !state.isEditingResubmit &&
      cardHasRecommended(state.card) &&
      !isDraftEqualToDefaultRecommended(state.card)
    );
    elBtnResetRecommended.style.display = showResetRec ? 'inline-flex' : 'none';
    elBtnResetRecommended.disabled = locked;
  }
  for (const btn of elQuestions.querySelectorAll('.q-paste-btn, .file-chip-btn.remove')) {
    btn.disabled = locked;
  }
  for (const btn of elExtraList.querySelectorAll('.file-chip-btn.remove')) {
    btn.disabled = locked;
  }
  const useRecLabel = !state.isEditingResubmit && !state.submitting && isUsingDefaultRecommended();
  const idleSubmitLabel = state.isEditingResubmit
    ? '重新提交并发送'
    : (useRecLabel ? '按推荐提交' : '提交并发送');
  const busySubmitLabel = state.isEditingResubmit ? '重新发送中…' : '发送中…';
  if (state.submitting) {
    elBtnSubmit.textContent = state.submittingAction === 'send' ? busySubmitLabel : idleSubmitLabel;
    elBtnAttach.textContent = state.submittingAction === 'attach' ? '引用中…' : '引用到对话';
  } else {
    elBtnSubmit.textContent = idleSubmitLabel;
    elBtnAttach.textContent = '引用到对话';
  }
  elBtnSubmit.title = state.isEditingResubmit
    ? '重新提交并发送回答（Ctrl+Enter）'
    : (useRecLabel ? '按推荐选项提交并发送（Ctrl+Enter）' : '提交并发送回答（Ctrl+Enter）');
}

function isIntentionalAttachReceipt(submission = state.submission) {
  return Boolean(
    submission &&
    submission.deliveredVia === 'context' &&
    submission.deliveryIntent === 'attach'
  );
}

function isUnsavedReceiptLocked() {
  return Boolean(state.unsavedReceipt && state.unsavedReceiptFailCount < 2);
}

function syncActionControls() {
  syncSubmitDisabled();
  const showUnsaved = Boolean(state.unsavedReceipt);
  const isDirectSendBtn = Boolean(state.submission && !showUnsaved && isIntentionalAttachReceipt(state.submission));
  elBtnRetry.disabled = state.submitting;
  elBtnRetry.classList.toggle('subtle-fill', !isDirectSendBtn);
  if (state.submitting && state.submittingAction === 'retry') {
    elBtnRetry.textContent = showUnsaved ? '保存中…' : (isDirectSendBtn ? '发送中…' : '重试中…');
  } else {
    elBtnRetry.textContent = showUnsaved ? '重试保存回执' : (isDirectSendBtn ? '直接发送' : '重试发送');
  }
  elBtnRetry.title = showUnsaved
    ? '重新保存本次投递回执'
    : (isDirectSendBtn ? '立即作为消息发送给 AI' : '重新尝试发送回答给 AI');
  const lockEdit = isUnsavedReceiptLocked();
  elBtnEditAnswer.disabled = state.submitting || lockEdit;
  if (elBtnRestoreEdit) {
    elBtnRestoreEdit.disabled = state.submitting || lockEdit;
  }
  for (const btn of elStatus.querySelectorAll('.status-bar-action')) {
    btn.disabled = state.submitting || state.pasting || state.picking;
  }
}

function shouldInterceptPasteEvent(e) {
  const cd = e && e.clipboardData;
  const plainText = cd && typeof cd.getData === 'function' ? cd.getData('text/plain') : '';
  const hasFiles = Boolean(cd && cd.files && cd.files.length > 0);
  const hasFileType = Boolean(cd && cd.types && Array.from(cd.types).includes('Files'));
  return hasFiles || hasFileType || !plainText;
}

function shouldInterceptTextareaPaste(e) {
  const cd = e && e.clipboardData;
  const plainText = cd && typeof cd.getData === 'function' ? cd.getData('text/plain') : '';
  if (!plainText) return true;
  const files = cd && cd.files ? Array.from(cd.files) : [];
  if (files.length === 0) return false;
  // Rich-text copies (Word/Excel/WPS/chat) often pair text with a preview image;
  // inside a textarea prefer native text paste unless non-image files are attached.
  return files.some((f) => !(typeof f?.type === 'string' && f.type.startsWith('image/')));
}

function syncTextareaDraftValue(questionId, value) {
  if (!questionId || !state.drafts[questionId]) return;
  const q = (state.card?.questions || []).find((it) => it.id === questionId);
  if (q && q.type === 'text') state.drafts[questionId].text = value;
  else state.drafts[questionId].custom = value;
  const block = findQuestionBlock(questionId);
  const box = block?.querySelector('.q-input-box');
  if (box && typeof syncInputCharCount === 'function') {
    syncInputCharCount(box, value);
  }
  const maxLen = getMaxAnswerLength();
  if (typeof value === 'string' && value.length > maxLen) {
    state.invalidQuestionIds.add(questionId);
    if (block && typeof applyQuestionInvalidState === 'function') {
      applyQuestionInvalidState(block, true, { animate: true });
    }
    if (typeof syncQuestionNavPills === 'function') syncQuestionNavPills();
    reportSize();
  } else {
    clearQuestionInvalid(questionId, { syncDom: true });
  }
  syncQuestionProgressUi();
  syncSubmitDisabled();
  scheduleDraftSave();
}

function getBusyAttachNotice() {
  if (state.picking) return '正在等待系统文件选择窗口，完成后可继续粘贴文件';
  if (state.pasting) return '正在读取剪贴板，请稍候再试';
  return '';
}

function notifyIfAttachBusy(e) {
  const busyNotice = getBusyAttachNotice();
  if (!busyNotice) return false;
  if (e && typeof e.preventDefault === 'function') e.preventDefault();
  showStatus(busyNotice, false);
  return true;
}

function captureQuestionFocus() {
  const activeEl = document.activeElement;
  if (isFocusLost(activeEl)) {
    return null;
  }
  if (elBody.contains(activeEl)) {
    if (activeEl.classList.contains('q-paste-btn') && activeEl.dataset?.qid) {
      return {
        kind: 'paste',
        qid: activeEl.dataset.qid,
        btnKind: activeEl.dataset.btnKind || 'paste',
      };
    }
    if (activeEl.classList.contains('q-textarea') && activeEl.dataset?.qid) {
      return { kind: 'textarea', qid: activeEl.dataset.qid };
    }
  }
  return { kind: 'el', el: activeEl };
}

const fileChipItems = new WeakMap();

function findQuestionBlock(qid) {
  if (!qid) return null;
  return Array.from(elQuestions.querySelectorAll('.q-item')).find(
    (node) => node.dataset?.qid === qid
  ) || null;
}

function restoreQuestionFocus(snapshot) {
  if (!snapshot) return;
  if (!isFocusLost()) return;

  let target = null;
  if (snapshot.kind === 'paste') {
    target =
      Array.from(elQuestions.querySelectorAll('.q-paste-btn')).find(
        (b) =>
          b.dataset?.qid === snapshot.qid &&
          (b.dataset?.btnKind || 'paste') === snapshot.btnKind
      ) ||
      findQuestionBlock(snapshot.qid)?.querySelector('.q-textarea') ||
      null;
  } else if (snapshot.kind === 'textarea') {
    target = findQuestionBlock(snapshot.qid)?.querySelector('.q-textarea') || null;
  } else if (snapshot.kind === 'el') {
    target = snapshot.el;
  }
  focusIfAvailable(target);
}

function applyAttachedItems(
  items,
  {
    questionId = null,
    sourceKind = 'files',
    serverTruncated = false,
    serverOmitted = 0,
    truncatedBySource = false,
    buildStatusOptions = null,
  } = {}
) {
  seedThumbCache(items);
  const isQuestion = Boolean(questionId && state.drafts[questionId]);
  const targetFiles = isQuestion ? state.drafts[questionId].files : state.extraFiles;
  if (isQuestion) {
    const draft = state.drafts[questionId];
    const q = (state.card.questions || []).find((it) => it.id === questionId);
    if (q && q.type !== 'text') {
      if (q.type === 'single') draft.selected = [];
      draft.customOpen = true;
    }
  }
  const maxCount = getAttachmentLimit(isQuestion);
  const { added, dropped, addedItems } = mergeFileList(targetFiles, items, maxCount);
  if (added > 0) {
    if (isQuestion) {
      const q = (state.card.questions || []).find((it) => it.id === questionId);
      if (!getQuestionOverlengthInfo(q)) {
        state.invalidQuestionIds.delete(questionId);
      }
    }
    scheduleDraftSave();
  }
  render();
  if (isQuestion) {
    const activeEl = document.activeElement;
    const inSameQuestion =
      activeEl &&
      typeof activeEl.closest === 'function' &&
      activeEl.closest('.q-item')?.dataset?.qid === questionId;
    if (isFocusLost(activeEl) || inSameQuestion) {
      const nextTa = findQuestionBlock(questionId)?.querySelector('.q-textarea') || null;
      if (nextTa && activeEl !== nextTa) nextTa.focus({ preventScroll: true });
    }
  }

  const extraOmitted = Number.isInteger(serverOmitted) && serverOmitted > 0 ? serverOmitted : 0;
  const hasUnknownMore = Boolean(truncatedBySource || (serverTruncated && extraOmitted === 0));
  const totalDropped = dropped + extraOmitted;
  const hasOverflow = totalDropped > 0 || hasUnknownMore;
  const limitReached = targetFiles.length >= maxCount;
  const limitLabel = isQuestion ? '单题上限' : '附带上限';
  const limitNoun = isQuestion ? '单题附件' : '附带文件';
  const listName = isQuestion ? '附件列表' : '附带列表';
  const capNote = hasOverflow
    ? `（${limitReached ? `${limitLabel} ${maxCount} 个` : `单次导入上限 ${getAttachmentLimit(false)} 个`}，${
      hasUnknownMore
        ? (totalDropped > 0 ? `已忽略至少 ${totalDropped} 个` : '已忽略部分文件')
        : `已忽略 ${totalDropped} 个`
    }）`
    : '';
  const addedText = isQuestion
    ? `已附加 ${added} 个文件到当前问题`
    : `已附加 ${added} 个${sourceKind === 'text_paths' ? '本地路径' : '参考文件'}`;
  const label = sourceKind === 'image'
    ? (added > 0 ? `已粘贴截图并附带：${items[0].name}${capNote}` : `已达${limitNoun}上限（${maxCount} 个）`)
    : added > 0
      ? `${addedText}${capNote}`
      : hasOverflow && limitReached
        ? `已达${limitNoun}上限（${maxCount} 个）`
        : `所选文件已在${listName}中${capNote}`;
  const statusOptions = typeof buildStatusOptions === 'function'
    ? buildStatusOptions({ added, dropped, addedItems, targetFiles })
    : undefined;
  showStatus(label, added === 0 && hasOverflow, statusOptions);
}

function createAttachTargetGuard(questionId) {
  const targetCard = state.card;
  const startDraft = questionId ? state.drafts[questionId] : null;
  const startQuestion = questionId
    ? (targetCard.questions || []).find((it) => it.id === questionId)
    : null;
  const requireCustomOpen = Boolean(startQuestion && startQuestion.type !== 'text' && startDraft?.customOpen);
  return {
    isActive() {
      if (state.disposed || state.submission || state.submitting || state.card !== targetCard) return false;
      if (requireCustomOpen && !state.drafts[questionId]?.customOpen) return false;
      return true;
    },
    canRestoreFocus() {
      return !state.disposed && state.card === targetCard && !state.submission;
    },
  };
}

async function pickLocalFilesForTarget({ questionId = null } = {}) {
  if (state.submission || state.submitting || state.pasting || state.picking || !state.card) return;
  const targetGuard = createAttachTargetGuard(questionId);

  const focusSnapshot = captureQuestionFocus();
  state.picking = true;
  syncSubmitDisabled();
  setBusyStatus('正在等待系统文件选择窗口…');
  let statusHandled = false;
  try {
    const res = await rpc.callServerTool('pick_local_files', { multiple: true }, { timeoutMs: 180000 });
    const sc = (res && res.structuredContent) || {};
    const items = Array.isArray(sc.items) ? sc.items : [];
    if (!targetGuard.isActive()) {
      if (!state.disposed && !state.submission && !sc.cancelled && items.length > 0) {
        showStatus(`原输入目标已切换，未附加所选的 ${items.length} 个文件`, true);
        statusHandled = true;
      }
      return;
    }
    if (!sc.cancelled && items.length > 0) {
      applyAttachedItems(items, {
        questionId,
        sourceKind: 'picker',
        serverTruncated: Boolean(sc.truncated),
        serverOmitted: sc.omittedCount,
        truncatedBySource: Boolean(sc.truncatedBySource),
      });
      statusHandled = true;
    }
  } catch (err) {
    if (!state.disposed) {
      showStatus(`选择本地文件失败：${humanizeErrorMessage(err)}`, true);
      statusHandled = true;
    }
  } finally {
    state.picking = false;
    syncSubmitDisabled();
    clearBusyStatus(!statusHandled);
    if (targetGuard.canRestoreFocus()) {
      restoreQuestionFocus(focusSnapshot);
    }
  }
}

async function pasteClipboardFiles({
  questionId = null,
  textareaEl = null,
  parseTextPaths = false,
  preferText = false,
  fallbackText = '',
} = {}) {
  if (state.submission || state.submitting || state.pasting || state.picking || !state.card) return;
  const targetCard = state.card;
  const targetGuard = createAttachTargetGuard(questionId);

  const initialTa =
    (textareaEl && textareaEl.isConnected !== false ? textareaEl : null) ||
    (questionId ? findQuestionBlock(questionId)?.querySelector('.q-textarea') : null);
  const fromTextarea = Boolean(initialTa && (preferText || document.activeElement === initialTa));
  const snapValue = initialTa ? initialTa.value : null;
  const snapStart = initialTa && typeof initialTa.selectionStart === 'number' && Number.isFinite(initialTa.selectionStart)
    ? initialTa.selectionStart
    : null;
  const snapEnd = initialTa && typeof initialTa.selectionEnd === 'number' && Number.isFinite(initialTa.selectionEnd)
    ? initialTa.selectionEnd
    : null;

  let insertedTextTa = null;
  function insertTextFallback(textVal, truncated = false) {
    if (!textVal || (!questionId && !textareaEl)) return false;
    const liveTa =
      (questionId && findQuestionBlock(questionId)?.querySelector('.q-textarea')) ||
      (textareaEl && textareaEl.isConnected !== false ? textareaEl : null);
    if (!liveTa) return false;
    const useSnapshotRange =
      initialTa !== null &&
      liveTa.value === snapValue &&
      snapStart !== null &&
      snapEnd !== null;
    insertTextAtCursor(
      liveTa,
      textVal,
      useSnapshotRange ? { start: snapStart, end: snapEnd } : null
    );
    syncTextareaDraftValue(questionId, liveTa.value);
    insertedTextTa = liveTa;
    reportSize();
    if (truncated) {
      showStatus('剪贴板文本过长，已截取前 64 KB 粘贴');
    }
    return true;
  }

  const focusSnapshot = captureQuestionFocus();
  state.pasting = true;
  syncSubmitDisabled();
  let showedPastePending = false;
  const pastePendingTimer = setTimeout(() => {
    if (!state.pasting || !targetGuard.isActive()) return;
    showedPastePending = true;
    setBusyStatus('正在读取剪贴板…');
  }, 220);
  try {
    const clipboardArgs = {};
    if (parseTextPaths) clipboardArgs.parseTextPaths = true;
    if (preferText) clipboardArgs.preferText = true;
    const res = await rpc.callServerTool('read_clipboard_files', clipboardArgs);
    if (!targetGuard.isActive()) return;
    const sc = (res && res.structuredContent) || {};
    const items = Array.isArray(sc.items) ? sc.items : [];

    if (items.length > 0) {
      const rawPathText =
        (typeof sc.text === 'string' && sc.text) ||
        fallbackText ||
        items.map((it) => it?.path).filter(Boolean).join('\n');
      const buildStatusOptions = fromTextarea && sc.kind === 'text_paths' && rawPathText
        ? ({ addedItems }) => ({
            actionLabel: '改为粘贴文本',
            onAction: () => {
              if (state.disposed || state.submitting || state.pasting || state.picking || state.submission || state.card !== targetCard) {
                return;
              }
              if (!targetGuard.isActive()) return;
              const liveFiles = questionId && state.drafts[questionId]
                ? state.drafts[questionId].files
                : state.extraFiles;
              if (Array.isArray(liveFiles) && Array.isArray(addedItems) && addedItems.length > 0) {
                for (const addedItem of addedItems) {
                  const idx = liveFiles.findIndex((it) => samePath(it.path, addedItem.path));
                  if (idx >= 0) liveFiles.splice(idx, 1);
                }
              }
              const liveTa =
                (questionId && findQuestionBlock(questionId)?.querySelector('.q-textarea')) ||
                (textareaEl && textareaEl.isConnected !== false ? textareaEl : null);
              if (liveTa) {
                const useSnapshotRange =
                  initialTa !== null &&
                  liveTa.value === snapValue &&
                  snapStart !== null &&
                  snapEnd !== null;
                insertTextAtCursor(
                  liveTa,
                  rawPathText,
                  useSnapshotRange ? { start: snapStart, end: snapEnd } : null
                );
                syncTextareaDraftValue(questionId, liveTa.value);
                render();
                const finalTa =
                  (questionId && findQuestionBlock(questionId)?.querySelector('.q-textarea')) ||
                  liveTa;
                focusIfAvailable(finalTa);
              } else {
                scheduleDraftSave();
                render();
                focusFallbackAfterStatusAction(questionId);
              }
            },
          })
        : null;
      applyAttachedItems(items, {
        questionId,
        sourceKind: sc.kind || 'files',
        serverTruncated: Boolean(sc.truncated),
        serverOmitted: sc.omittedCount,
        truncatedBySource: Boolean(sc.truncatedBySource),
        buildStatusOptions,
      });
      return;
    }

    if (sc.kind === 'text' && sc.text && insertTextFallback(sc.text, sc.truncated)) {
      return;
    }
    if (fallbackText && insertTextFallback(fallbackText, false)) {
      return;
    }

    showStatus('剪贴板里暂无可粘贴的文字、文件或截图');
  } catch (err) {
    if (targetGuard.isActive() && fallbackText && insertTextFallback(fallbackText, false)) {
      showStatus('读取剪贴板文件失败，已按纯文本粘贴');
      return;
    }
    showStatus(`读取剪贴板失败：${humanizeErrorMessage(err)}`, true);
  } finally {
    clearTimeout(pastePendingTimer);
    const shouldClearPastePending = showedPastePending && elStatus.textContent === '正在读取剪贴板…';
    state.pasting = false;
    syncSubmitDisabled();
    clearBusyStatus(shouldClearPastePending);
    if (targetGuard.canRestoreFocus()) {
      if (insertedTextTa) {
        const activeEl = document.activeElement;
        const targetQid = questionId || insertedTextTa.dataset?.qid || null;
        const inSameQuestion = Boolean(
          targetQid &&
          activeEl &&
          typeof activeEl.closest === 'function' &&
          activeEl.closest('.q-item')?.dataset?.qid === targetQid
        );
        if (isFocusLost(activeEl) || (inSameQuestion && activeEl !== insertedTextTa)) {
          focusIfAvailable(insertedTextTa);
        }
      } else {
        restoreQuestionFocus(focusSnapshot);
      }
    }
  }
}
