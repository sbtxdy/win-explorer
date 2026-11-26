const {
  samePath,
  getIcon,
  setEmptyMessage,
  createStatusNotifier,
} = window.WinExplorerUtils;
const { buildItemContextMenu } = window.WinExplorerItemUi;

const state = {
  card: null,
  submission: null,
  savedSubmission: null,
  drafts: {},
  extraFiles: [],
  submitting: false,
  pasting: false,
  unsavedReceipt: null,
  lastToolInputArgs: null,
  disposed: false,
  isEditingResubmit: false,
  receivedInitial: false,
};

const elCard = document.getElementById('qcard');
const elKindBadge = document.getElementById('q-kind-badge');
const elTitle = document.getElementById('q-title');
const elCount = document.getElementById('q-count');
const elBtnCancelEdit = document.getElementById('btn-cancel-edit');
const elBtnRetry = document.getElementById('btn-retry-delivery');
const elBtnEditAnswer = document.getElementById('btn-edit-answer');
const elBtnCopyAnswer = document.getElementById('btn-copy-answer');
const elSubtitle = document.getElementById('q-subtitle');
const elRefBar = document.getElementById('ref-files-bar');
const elRefList = document.getElementById('ref-files-list');
const elBody = document.getElementById('q-body');
const elExtraBar = document.getElementById('extra-files-bar');
const elExtraList = document.getElementById('extra-files-list');
const elFooter = document.getElementById('q-footer');
const elBtnPasteGlobal = document.getElementById('btn-paste-global');
const elBtnAttach = document.getElementById('btn-attach');
const elBtnSubmit = document.getElementById('btn-submit');
const elStatus = document.getElementById('status-bar');
const elCtxMenu = document.getElementById('ctx-menu');

let sizeReporter = null;
function reportSize() {
  if (sizeReporter) sizeReporter.report();
}

const showStatus = createStatusNotifier(elStatus, { durationMs: 3200, onToggle: reportSize });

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
      if (!state.card) {
        if (!elTitle.textContent || elTitle.textContent === '正在加载提问卡片...') {
          elTitle.textContent = '提问卡片加载失败';
        }
        setEmptyMessage(elBody, `加载失败：${errMsg}`, 'q-empty');
        reportSize();
      } else {
        showStatus(`加载失败：${errMsg}`, true);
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
      setEmptyMessage(elBody, '提问卡片已取消', 'q-empty');
      reportSize();
    }
  },
  onHostContext: () => {
    reportSize();
  },
});

rpc.onTeardown(() => { state.disposed = true; });

const recovery = rpc.createBootstrapRecovery(async (isCurrent) => {
  if (state.receivedInitial) return;
  const cardInput = state.lastToolInputArgs;
  if (!cardInput) {
    setEmptyMessage(elBody, '正在等待宿主提供问题内容…', 'q-empty');
    reportSize();
    return;
  }
  try {
    const res = await rpc.callServerTool('get_question_state', { cardInput, cardId: cardInput.cardId });
    if (isCurrent() && res?.structuredContent?.card) {
      state.receivedInitial = true;
      applyPayload(res.structuredContent);
    }
  } catch (err) {
    if (isCurrent()) {
      setEmptyMessage(elBody, err.message, 'q-empty');
      reportSize();
    }
  }
});

sizeReporter = rpc.createSizeReporter({
  observeEl: elCard,
  scrollEl: elBody,
  minHeight: 110,
  fallbackMaxHeight: 800,
});

const actions = window.WinExplorerActions.createActions({
  rpc,
  notify: showStatus,
});

const ctxMenu = window.WinExplorerMenu.createContextMenu({
  menuEl: elCtxMenu,
  scrollContainer: elBody,
  rowSelector: '.file-chip',
  getMaxHeight: sizeReporter.getMaxHeight,
  onExpandHeight: sizeReporter.expandForMenu,
  onClose: sizeReporter.resetMenuHeight,
});

function initDraftsForCard(card, { useRecommended = true } = {}) {
  const drafts = {};
  for (const q of card.questions || []) {
    const selected = [];
    if (useRecommended) {
      if (q.type === 'single' && typeof q.recommended === 'string') {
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
  state.drafts = drafts;
  state.extraFiles = [];
}

function restoreDraftsFromSubmission(card, submission) {
  initDraftsForCard(card, { useRecommended: false });
  const answers = (submission && submission.answers) || {};
  for (const q of card.questions || []) {
    const ans = answers[q.id];
    const draft = state.drafts[q.id];
    if (!ans || !draft) continue;
    draft.files = Array.isArray(ans.files) ? [...ans.files] : [];
    if (q.type === 'text') {
      draft.text = ans.text || '';
    } else {
      draft.selected = Array.isArray(ans.selected) ? [...ans.selected] : [];
      draft.custom = ans.custom || '';
      draft.customOpen = Boolean(draft.custom || draft.files.length > 0);
    }
  }
  state.extraFiles = Array.isArray(submission && submission.extraFiles) ? [...submission.extraFiles] : [];
}

function hydratePersistedState(cardId) {
  if (!cardId) return;
  rpc.callServerTool('get_question_state', { cardId })
    .then((res) => {
      const sc = res && res.structuredContent;
      if (sc && sc.submission && state.card && state.card.cardId === cardId && !state.isEditingResubmit && !state.submitting && !state.submission) {
        state.submission = sc.submission;
        render();
      }
    })
    .catch(() => {
      // Non-fatal: keep interactive draft.
    });
}

function applyPayload(sc) {
  if (!sc || typeof sc !== 'object' || !sc.card) return;
  state.unsavedReceipt = null;
  state.card = sc.card;
  state.submission = sc.submission || null;
  state.savedSubmission = null;
  state.isEditingResubmit = false;
  initDraftsForCard(sc.card);
  render();
  if (!state.submission) {
    hydratePersistedState(sc.card.cardId);
  }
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
  for (const item of incomingItems || []) {
    if (!item || !item.path) continue;
    const dup = targetList.some((existing) => samePath(existing.path, item.path));
    if (dup) continue;
    if (targetList.length >= maxCount) {
      dropped += 1;
      continue;
    }
    targetList.push(item);
    added += 1;
  }
  return { added, dropped };
}

function insertTextAtCursor(textareaEl, textVal) {
  if (!textareaEl || !textVal) return;
  const start = typeof textareaEl.selectionStart === 'number' ? textareaEl.selectionStart : textareaEl.value.length;
  const end = typeof textareaEl.selectionEnd === 'number' ? textareaEl.selectionEnd : textareaEl.value.length;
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
  const re = /^(?:["']?)(?:[a-zA-Z]:[\\/]|file:\/\/|\/[a-zA-Z](?:\/|$)|~[\\/])/i;
  return lines.every((line) => re.test(line));
}

function syncSubmitDisabled() {
  const locked = state.submitting || state.pasting;
  elBtnSubmit.disabled = locked;
  elBtnAttach.disabled = locked;
  elBtnPasteGlobal.disabled = locked;
}

function syncActionControls() {
  syncSubmitDisabled();
  elBtnRetry.disabled = state.submitting;
  elBtnEditAnswer.disabled = state.submitting || Boolean(state.unsavedReceipt);
  elBtnCancelEdit.disabled = state.submitting;
}

function shouldInterceptPasteEvent(e) {
  const cd = e && e.clipboardData;
  const plainText = cd && typeof cd.getData === 'function' ? cd.getData('text/plain') : '';
  const hasFiles = Boolean(cd && cd.files && cd.files.length > 0);
  const hasFileType = Boolean(cd && cd.types && Array.from(cd.types).includes('Files'));
  return hasFiles || hasFileType || !plainText;
}

async function pasteClipboardFiles({
  questionId = null,
  textareaEl = null,
  parseTextPaths = false,
  fallbackText = '',
} = {}) {
  if (state.submission || state.submitting || state.pasting || !state.card) return;
  const targetCard = state.card;
  const startDraft = questionId ? state.drafts[questionId] : null;
  const startQuestion = questionId
    ? (targetCard.questions || []).find((it) => it.id === questionId)
    : null;
  const requireCustomOpen = Boolean(startQuestion && startQuestion.type !== 'text' && startDraft?.customOpen);

  function isTargetStillActive() {
    if (state.disposed || state.submission || state.submitting || state.card !== targetCard) return false;
    if (requireCustomOpen && !state.drafts[questionId]?.customOpen) return false;
    return true;
  }

  function insertTextFallback(textVal, truncated = false) {
    if (!textVal || (!questionId && !textareaEl)) return false;
    const liveTa =
      (questionId && elBody.querySelector(`[data-qid="${questionId}"] .q-textarea`)) ||
      (textareaEl && textareaEl.isConnected !== false ? textareaEl : null);
    if (!liveTa) return false;
    insertTextAtCursor(liveTa, textVal);
    if (questionId && state.drafts[questionId]) {
      const q = (state.card.questions || []).find((it) => it.id === questionId);
      if (q && q.type === 'text') state.drafts[questionId].text = liveTa.value;
      else state.drafts[questionId].custom = liveTa.value;
    }
    if (truncated) {
      showStatus('剪贴板文本过长，已截取前 64 KB 粘贴');
    }
    return true;
  }

  state.pasting = true;
  syncSubmitDisabled();
  try {
    const res = await rpc.callServerTool(
      'read_clipboard_files',
      parseTextPaths ? { parseTextPaths: true } : {}
    );
    if (!isTargetStillActive()) return;
    const sc = (res && res.structuredContent) || {};
    const items = Array.isArray(sc.items) ? sc.items : [];

    if (items.length > 0) {
      if (questionId && state.drafts[questionId]) {
        const draft = state.drafts[questionId];
        const q = (state.card.questions || []).find((it) => it.id === questionId);
        if (q && q.type !== 'text') {
          if (q.type === 'single') draft.selected = [];
          draft.customOpen = true;
        }
        const maxCount = getAttachmentLimit(true);
        const { added, dropped } = mergeFileList(draft.files, items, maxCount);
        render();
        const nextTa = elBody.querySelector(`[data-qid="${questionId}"] .q-textarea`);
        if (nextTa) nextTa.focus();
        const capNote = dropped > 0 ? `（单题上限 ${maxCount} 个，已忽略 ${dropped} 个）` : '';
        const label = sc.kind === 'image'
          ? (added > 0 ? `已粘贴截图并附带：${items[0].name}${capNote}` : `已达单题附件上限（${maxCount} 个）`)
          : added > 0
            ? `已附加 ${added} 个文件到当前问题${capNote}`
            : dropped > 0
              ? `已达单题附件上限（${maxCount} 个）`
              : '剪贴板中的文件已在附件列表中';
        showStatus(label, added === 0 && dropped > 0);
        return;
      }

      const maxCount = getAttachmentLimit(false);
      const { added, dropped } = mergeFileList(state.extraFiles, items, maxCount);
      render();
      const capNote = dropped > 0 ? `（附带上限 ${maxCount} 个，已忽略 ${dropped} 个）` : '';
      const kindNoun = sc.kind === 'text_paths' ? '本地路径' : '参考文件';
      const label = sc.kind === 'image'
        ? (added > 0 ? `已粘贴截图并附带：${items[0].name}${capNote}` : `已达附带文件上限（${maxCount} 个）`)
        : added > 0
          ? `已附加 ${added} 个${kindNoun}${capNote}`
          : dropped > 0
            ? `已达附带文件上限（${maxCount} 个）`
            : '剪贴板中的文件已在附带列表中';
      showStatus(label, added === 0 && dropped > 0);
      return;
    }

    if (sc.kind === 'text' && sc.text && insertTextFallback(sc.text, sc.truncated)) {
      return;
    }
    if (fallbackText && insertTextFallback(fallbackText, false)) {
      return;
    }

    showStatus('剪贴板里暂无文件、本地路径或截图（可 Ctrl+C 复制文件/路径或截图后再 Ctrl+V）');
  } catch (err) {
    if (isTargetStillActive() && fallbackText && insertTextFallback(fallbackText, false)) {
      showStatus('读取剪贴板文件失败，已按纯文本粘贴');
      return;
    }
    showStatus(`读取剪贴板失败：${err.message}`, true);
  } finally {
    state.pasting = false;
    syncSubmitDisabled();
  }
}
