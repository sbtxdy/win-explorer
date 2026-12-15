function buildAnswerContextLabel(cardTitle) {
  const title = typeof cardTitle === 'string' ? cardTitle.trim() : '';
  const raw = title ? `回答：${title}` : '提问卡片回答';
  return raw.length > 48 ? `${raw.slice(0, 45)}…` : raw;
}

function isUnconfirmedError(err) {
  if (!err) return false;
  if (err.code === 'TIMEOUT' || err.code === 'DISPOSED') return true;
  const msg = typeof err.message === 'string' ? err.message : '';
  return msg.includes('超时') || msg.includes('卸载');
}

async function deliverAnswer(mode, formattedText, resourceLinks = []) {
  const caps = rpc.getHostCapabilities();
  const validLinks = Array.isArray(resourceLinks)
    ? resourceLinks.filter((rl) => rl && rl.type === 'resource_link' && typeof rl.uri === 'string' && rl.uri)
    : [];
  const content = [{ type: 'text', text: formattedText }, ...validLinks];
  let messageUnconfirmed = false;
  if (mode === 'send' && caps.message) {
    try {
      const response = await rpc.sendRequest('ui/message', { role: 'user', content });
      if (!response?.isError) return { deliveredVia: 'message' };
    } catch (err) {
      // A lost acknowledgement is different from an explicit host rejection.
      messageUnconfirmed = isUnconfirmedError(err);
    }
  }

  if (state.disposed) throw new Error('界面资源已卸载');
  if (messageUnconfirmed) {
    // Host may have accepted ui/message while busy; never auto-inject a second copy via context.
    return { deliveredVia: 'failed', messageUnconfirmed: true };
  }
  if (caps.updateModelContext) {
    try {
      const label = buildAnswerContextLabel(state.card?.title);
      const contextContent = [
        { type: 'text', text: formattedText, _meta: { 'com.google.antigravity/ui': { label } } },
        ...validLinks,
      ];
      const response = await rpc.sendRequest('ui/update-model-context', { content: contextContent });
      if (!response?.isError) {
        return { deliveredVia: 'context', messageUnconfirmed };
      }
    } catch {
      // The clipboard can still hold the formatted answer for manual delivery.
    }
  }

  if (state.disposed) throw new Error('界面资源已卸载');
  const copied = await actions.copyText(formattedText, '回答已复制，可粘贴发送');
  return { deliveredVia: copied ? 'clipboard' : 'failed', messageUnconfirmed };
}

function parseQuestionLocationRange(location) {
  if (typeof location !== 'string' || !location.trim()) return null;
  const m = /^L?(\d+)(?:-L?(\d+))?$/i.exec(location.trim().replace(/^#/, ''));
  if (!m) return null;
  const start = Number.parseInt(m[1], 10);
  const end = m[2] ? Number.parseInt(m[2], 10) : start;
  if (!Number.isInteger(start) || start < 1) return null;
  return { start, end: Number.isInteger(end) && end >= start ? end : start };
}

function closeFileQuickLook() {
  fileQlReqSeq += 1;
  state.fileQuickLookItem = null;
  if (elFileQuickLook && elFileQuickLook.open) {
    closeModalDialog(elFileQuickLook);
  }
  sizeReporter.resetMenuHeight();
}

function syncFileQlTabsUi() {
  const mode = state.fileQuickLookMode === 'diff' ? 'diff' : 'content';
  if (elBtnFileQlTabContent) {
    elBtnFileQlTabContent.setAttribute('aria-selected', String(mode === 'content'));
    elBtnFileQlTabContent.classList.toggle('subtle-fill', mode === 'content');
  }
  if (elBtnFileQlTabDiff) {
    elBtnFileQlTabDiff.setAttribute('aria-selected', String(mode === 'diff'));
    elBtnFileQlTabDiff.classList.toggle('subtle-fill', mode === 'diff');
  }
}

function renderFileQlText(preview, item) {
  const pre = document.createElement('pre');
  pre.className = 'file-ql-code';
  const code = document.createElement('code');
  const text = typeof preview.text === 'string' ? preview.text : '';
  const lines = text ? text.replace(/\r\n?/g, '\n').split('\n') : ['（空文件）'];
  const range = parseQuestionLocationRange(item?.location);
  const digits = Math.max(2, String(lines.length).length);
  pre.style.setProperty('--file-ql-ln-ch', `${digits}ch`);
  const frag = document.createDocumentFragment();
  let firstTargetLineEl = null;
  lines.forEach((lineText, idx) => {
    const ln = idx + 1;
    const row = document.createElement('span');
    row.className = 'file-ql-line';
    row.dataset.ln = String(ln);
    if (range && ln >= range.start && ln <= range.end) {
      row.classList.add('is-target');
      if (!firstTargetLineEl) firstTargetLineEl = row;
    }
    row.textContent = lineText;
    frag.appendChild(row);
  });
  code.appendChild(frag);
  pre.appendChild(code);
  elFileQlBody.replaceChildren(pre);
  if (firstTargetLineEl && typeof firstTargetLineEl.scrollIntoView === 'function') {
    firstTargetLineEl.scrollIntoView({ block: 'center' });
  }
}

function renderFileQlDiff(diffData) {
  const sections = Array.isArray(diffData?.sections) ? diffData.sections : [];
  if (sections.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'file-ql-note';
    empty.textContent = '当前没有检测到 Git 差异';
    elFileQlBody.replaceChildren(empty);
    return;
  }
  const wrap = document.createElement('div');
  wrap.className = 'file-ql-diff';
  for (const sec of sections) {
    const head = document.createElement('div');
    head.className = 'file-ql-diff-head';
    head.textContent = `${sec.label || '差异'}${sec.added || sec.deleted ? ` (+${sec.added || 0} / -${sec.deleted || 0})` : ''}`;
    wrap.appendChild(head);
    if (sec.binary) {
      const note = document.createElement('div');
      note.className = 'file-ql-note';
      note.textContent = '二进制文件，无法显示文本差异';
      wrap.appendChild(note);
      continue;
    }
    if (!Array.isArray(sec.hunks) || sec.hunks.length === 0) {
      const note = document.createElement('div');
      note.className = 'file-ql-note';
      note.textContent = sec.truncated ? '差异内容过大已截断' : '该分区无文本行变更';
      wrap.appendChild(note);
      continue;
    }
    const pre = document.createElement('pre');
    pre.className = 'file-ql-code';
    const frag = document.createDocumentFragment();
    for (const hunk of sec.hunks) {
      const h = document.createElement('span');
      h.className = 'file-ql-diff-line is-hunk';
      h.textContent = hunk.header || '';
      frag.appendChild(h);
      for (const ln of hunk.lines || []) {
        const lineEl = document.createElement('span');
        const kind = ln.t;
        const cls = kind === '+' ? ' is-add' : kind === '-' ? ' is-del' : '';
        lineEl.className = `file-ql-diff-line${cls}`;
        const prefix = typeof ln.p === 'string' && ln.p.length > 0
          ? ln.p
          : (kind === '+' || kind === '-' || kind === '\\' ? kind : ' ');
        lineEl.textContent = `${prefix}${ln.s ?? ''}`;
        frag.appendChild(lineEl);
      }
    }
    if (sec.truncated) {
      const truncEl = document.createElement('span');
      truncEl.className = 'file-ql-diff-line is-hunk';
      truncEl.textContent = '…（差异内容已截断）';
      frag.appendChild(truncEl);
    }
    pre.appendChild(frag);
    wrap.appendChild(pre);
  }
  elFileQlBody.replaceChildren(wrap);
}

async function loadFileQuickLookBody(mode) {
  const item = state.fileQuickLookItem;
  if (!item || !item.path || !elFileQlBody) return;
  state.fileQuickLookMode = mode === 'diff' ? 'diff' : 'content';
  syncFileQlTabsUi();
  const reqSeq = ++fileQlReqSeq;
  const loading = document.createElement('div');
  loading.className = 'file-ql-note';
  loading.textContent = state.fileQuickLookMode === 'diff' ? '正在读取 Git 差异…' : '正在读取文件内容…';
  elFileQlBody.replaceChildren(loading);
  try {
    if (state.fileQuickLookMode === 'diff') {
      const res = await rpc.callServerTool('get_git_diff', {
        path: item.path,
        ...(item.gitBase ? { base: item.gitBase } : {}),
      });
      if (state.disposed || reqSeq !== fileQlReqSeq || !elFileQuickLook?.open) return;
      renderFileQlDiff(res?.structuredContent || {});
      return;
    }
    const res = await rpc.callServerTool('preview_file_content', { path: item.path });
    if (state.disposed || reqSeq !== fileQlReqSeq || !elFileQuickLook?.open) return;
    const preview = res?.structuredContent?.preview;
    if (!preview) throw new Error('未返回预览内容');
    if (preview.kind === 'text') {
      renderFileQlText(preview, item);
    } else {
      const note = document.createElement('div');
      note.className = 'file-ql-note';
      note.textContent = preview.reason || '该文件不是纯文本格式，可使用系统默认程序打开';
      elFileQlBody.replaceChildren(note);
    }
  } catch (err) {
    if (state.disposed || reqSeq !== fileQlReqSeq || !elFileQuickLook?.open) return;
    const note = document.createElement('div');
    note.className = 'file-ql-note is-error';
    note.textContent = `读取失败：${err.message}`;
    elFileQlBody.replaceChildren(note);
  }
}

function openFileQuickLook(item, triggerEl = null, { initialMode = 'content' } = {}) {
  if (!item || !item.path || !elFileQuickLook) return;
  state.fileQuickLookItem = item;
  if (elFileQlTitle) {
    elFileQlTitle.textContent = item.relativePath || item.name || item.path;
  }
  if (elFileQlMeta) {
    const parts = [];
    if (item.location) parts.push(`#${item.location}`);
    if (item.gitBase) parts.push(`对比 ${item.gitBase}`);
    if (item.size != null) parts.push(formatSize(item.size));
    elFileQlMeta.textContent = parts.join(' · ');
  }
  if (elFileQlTabs) {
    elFileQlTabs.style.display = 'inline-flex';
  }
  if (elBtnFileQlPreview) {
    elBtnFileQlPreview.style.display = rpc.canPreview() && item.fileUri ? 'inline-flex' : 'none';
  }
  sizeReporter.expandForMenu(540);
  openModalDialog(elFileQuickLook, triggerEl);
  loadFileQuickLookBody(initialMode);
}

function showReceipt(submission) {
  state.isEditingResubmit = false;
  state.savedSubmission = null;
  state.editBaselineSnapshot = null;
  state.restorableEditDraft = null;
  lastSyncedEditRefKey = '';
  state.invalidQuestionIds.clear();
  state.submission = submission;
  render();
}

function isStaleReceiptError(err) {
  const msg = (err && err.message) || '';
  return (
    msg.includes('已被更新') ||
    msg.includes('已更新') ||
    msg.includes('其他渠道') ||
    msg.includes('未找到对应')
  );
}

async function saveReceipt() {
  const request = state.unsavedReceipt;
  try {
    const res = await rpc.callServerTool('submit_question_answer', request);
    if (state.unsavedReceipt !== request) return 'stale';
    state.unsavedReceipt = null;
    showReceipt(res.structuredContent.submission);
    return 'saved';
  } catch (err) {
    if (state.unsavedReceipt !== request || !isStaleReceiptError(err)) throw err;
    const latestRes = await rpc.callServerTool('get_question_state', { cardId: request.cardId });
    if (state.disposed || state.unsavedReceipt !== request) return 'stale';
    state.unsavedReceipt = null;
    const latest = latestRes?.structuredContent?.submission;
    if (latest) {
      showReceipt(latest);
      return 'synced';
    }
    render();
    return 'unlocked';
  }
}

function findMissingRequiredQuestions(card) {
  const missing = [];
  for (const q of (card && card.questions) || []) {
    if (q.optional) continue;
    const d = state.drafts[q.id];
    if (!d) {
      missing.push(q);
      continue;
    }
    if (q.type === 'text') {
      const hasText = typeof d.text === 'string' && Boolean(d.text.trim());
      const hasFiles = Array.isArray(d.files) && d.files.length > 0;
      if (!hasText && !hasFiles) missing.push(q);
    } else {
      const hasSelected = Array.isArray(d.selected) && d.selected.length > 0;
      const hasCustom = Boolean(d.customOpen && typeof d.custom === 'string' && d.custom.trim());
      const hasFiles = Boolean(d.customOpen && Array.isArray(d.files) && d.files.length > 0);
      if (!hasSelected && !hasCustom && !hasFiles) missing.push(q);
    }
  }
  return missing;
}

function findQuestionPrimaryControl(block, question) {
  if (!block) return null;
  return (
    (question && question.type === 'text' && block.querySelector('.q-textarea')) ||
    (question && state.drafts[question.id]?.customOpen && block.querySelector('.q-textarea')) ||
    block.querySelector('.q-opt') ||
    block.querySelector('.q-textarea')
  );
}

function focusQuestionPrimaryControl(questionId) {
  if (!questionId || !state.card) return false;
  const block = findQuestionBlock(questionId);
  const question = (state.card.questions || []).find((q) => q.id === questionId) || null;
  const target = findQuestionPrimaryControl(block, question);
  return focusIfAvailable(target);
}

function focusFirstQuestionControl() {
  const firstQuestion = (state.card && state.card.questions && state.card.questions[0]) || null;
  const firstBlock = elQuestions.querySelector('.q-item');
  const target =
    findQuestionPrimaryControl(firstBlock, firstQuestion) ||
    elQuestions.querySelector('.q-opt') ||
    elQuestions.querySelector('.q-textarea') ||
    elBtnSubmit;
  focusIfAvailable(target);
}

function focusMissingQuestion(question, { moveFocus = false } = {}) {
  if (!question) return false;
  const block = findQuestionBlock(question.id);
  if (!block) return false;
  if (typeof block.scrollIntoView === 'function') {
    block.scrollIntoView({ block: 'nearest' });
  }
  if (!moveFocus) return false;
  const target = findQuestionPrimaryControl(block, question);
  return focusIfAvailable(target);
}

function findOverlengthQuestion(card) {
  const maxLen = getMaxAnswerLength();
  for (const q of (card && card.questions) || []) {
    const d = state.drafts[q.id];
    if (!d) continue;
    const textVal = q.type === 'text' ? (d.text || '') : (d.customOpen ? (d.custom || '') : '');
    if (textVal.length > maxLen) {
      return { question: q, length: textVal.length, maxLen };
    }
  }
  return null;
}

async function handleSubmit(mode, retry = false, { routeInvalidFocus = false } = {}) {
  const card = state.card;
  if (!card || state.submitting || (state.submission && !retry)) return;
  if ((state.pasting || state.picking) && !retry) {
    showStatus(state.pasting ? '正在读取剪贴板附件，请稍候再提交' : '正在选择本地文件，请稍候再提交');
    return;
  }
  const prevFocused = document.activeElement;
  const restoreFocusTarget =
    !isFocusLost(prevFocused) && typeof prevFocused.focus === 'function'
      ? prevFocused
      : null;
  const restoreSelection =
    restoreFocusTarget &&
    (restoreFocusTarget.tagName === 'TEXTAREA' || restoreFocusTarget.tagName === 'INPUT') &&
    typeof restoreFocusTarget.selectionStart === 'number' &&
    typeof restoreFocusTarget.selectionEnd === 'number'
      ? {
          start: restoreFocusTarget.selectionStart,
          end: restoreFocusTarget.selectionEnd,
          direction: restoreFocusTarget.selectionDirection || 'none',
        }
      : null;

  if (!retry && !state.unsavedReceipt) {
    const missingList = findMissingRequiredQuestions(card);
    if (missingList.length > 0) {
      state.invalidQuestionIds = new Set(missingList.map((q) => q.id));
      syncQuestionValidationUi({ shake: true });
      showStatus(`请先回答必填问题：${missingList.map((q) => q.prompt).join('、')}`, true);
      const canMoveFocus =
        isFocusLost() ||
        document.activeElement === elBtnSubmit ||
        document.activeElement === elBtnAttach;
      const moveFocus =
        canMoveFocus &&
        (Boolean(routeInvalidFocus) ||
          !restoreFocusTarget ||
          prevFocused === elBtnSubmit ||
          prevFocused === elBtnAttach);
      focusMissingQuestion(missingList[0], { moveFocus });
      return;
    }
    const over = findOverlengthQuestion(card);
    if (over) {
      const block = findQuestionBlock(over.question.id);
      if (block) triggerShake(block);
      showStatus(`「${over.question.prompt}」超出 ${over.maxLen} 字上限（当前 ${over.length} 字），请精简后再提交`, true);
      focusMissingQuestion(over.question, { moveFocus: Boolean(routeInvalidFocus) });
      return;
    }
  }

  cancelDraftSave();
  let validationMissingQ = null;
  let pendingUnsavedSubmission = null;
  state.submitting = true;
  state.submittingAction = retry ? 'retry' : mode;
  syncActionControls();
  elBody.inert = true;
  elExtraBar.inert = true;

  try {
    if (state.unsavedReceipt) {
      const outcome = await saveReceipt();
      if (state.disposed || state.card !== card) return;
      if (outcome === 'saved') showStatus('投递回执已保存');
      else if (outcome === 'synced') showStatus('卡片回执已由其他视图更新，已同步最新状态');
      else if (outcome === 'unlocked') {
        showStatus(
          state.submission?.deliveredVia === 'message'
            ? '服务端无此投递记录，已解锁修改回答'
            : '服务端无此投递记录，已解锁重试与修改'
        );
      }
      return;
    }
    const previous = retry ? state.submission : state.savedSubmission;
    if (retry) restoreDraftsFromSubmission(card, previous);
    const { answers, extraFiles } = collectDraftPayload();
    const res = await rpc.callServerTool('submit_question_answer', {
      phase: 'prepare', cardId: card.cardId, answers, extraFiles,
      allowOverwrite: retry || state.isEditingResubmit,
      isResubmit: Boolean(state.isEditingResubmit),
      previousDeliveryId: previous?.deliveryId,
      cardSnapshot: card,
    });
    if (state.disposed || state.card !== card) return;
    if (state.invalidQuestionIds.size > 0) {
      state.invalidQuestionIds.clear();
      syncQuestionValidationUi();
    }
    const { submission, formattedText, alreadySubmitted, resourceLinks } = res.structuredContent;
    if (alreadySubmitted) {
      if (state.isEditingResubmit) {
        state.savedSubmission = submission;
        showStatus(
          submission.deliveredVia === 'pending'
            ? '另一视图可能仍在发送，已保留你的修改内容，请稍后再提交或取消修改'
            : '检测到另一视图已更新回答，已保留你的修改内容；再次提交将覆盖最新回答',
          true
        );
        return;
      }
      showReceipt(submission);
      showStatus(submission.deliveredVia === 'pending'
        ? '另一视图可能仍在发送，请先查看对话记录，稍后再重试'
        : '已同步此前的回答回执');
      return;
    }
    if (!submission?.deliveryId || !formattedText) {
      throw new Error('提交服务状态异常，请重试或复制回答后手动发送');
    }

    const result = await deliverAnswer(mode, formattedText, resourceLinks);
    if (state.disposed || state.card !== card) return;
    pendingUnsavedSubmission = { ...submission, ...result };
    state.unsavedReceipt = {
      phase: 'commit',
      cardId: card.cardId,
      deliveryId: submission.deliveryId,
      cardSnapshot: card,
      ...result,
    };
    const saveOutcome = await saveReceipt();
    if (state.disposed || state.card !== card) return;
    if (saveOutcome === 'synced') {
      showStatus('卡片回执已由其他视图更新，已同步最新状态');
      return;
    }
    if (saveOutcome === 'unlocked') {
      showStatus(
        result?.deliveredVia === 'message'
          ? '服务端无此投递记录，已解锁修改回答'
          : '服务端无此投递记录，已解锁重试与修改'
      );
      return;
    }
    if (result.messageUnconfirmed) {
      showStatus('宿主未确认是否收到消息，请先核对对话记录后再重试或复制回答', true);
    } else {
      const labels = {
        message: '回答已发送给 AI',
        context: '回答已引用到下一条消息，可补充说明后发送',
        clipboard: '回答已复制，请粘贴到输入框发送',
        failed: '回答已保存，投递失败，可重试发送',
      };
      showStatus(labels[result.deliveredVia], result.deliveredVia === 'failed');
    }
  } catch (err) {
    if (!retry && err && typeof err.message === 'string' && err.message.includes('必填问题')) {
      const missingList = findMissingRequiredQuestions(card);
      state.invalidQuestionIds = new Set(missingList.map((q) => q.id));
      validationMissingQ = missingList[0] || null;
    }
    showStatus(err.message || '提交失败', true);
  } finally {
    state.submitting = false;
    state.submittingAction = null;
    elBody.inert = false;
    elExtraBar.inert = false;
    if (!state.disposed && state.card === card && state.unsavedReceipt) {
      if (pendingUnsavedSubmission) {
        showReceipt(pendingUnsavedSubmission);
      } else {
        render();
      }
    } else {
      syncActionControls();
      if (!state.disposed && state.card === card && !state.submission && validationMissingQ) {
        syncQuestionValidationUi({ shake: true });
      }
    }
    let routedFocus = false;
    if (!state.disposed && state.card === card && !state.submission && validationMissingQ) {
      const canMoveFocus =
        isFocusLost() ||
        document.activeElement === elBtnSubmit ||
        document.activeElement === elBtnAttach;
      const moveFocus =
        canMoveFocus &&
        (Boolean(routeInvalidFocus) ||
          !restoreFocusTarget ||
          prevFocused === elBtnSubmit ||
          prevFocused === elBtnAttach);
      routedFocus = focusMissingQuestion(validationMissingQ, { moveFocus });
    }
    if (
      !routedFocus &&
      !state.disposed &&
      state.card === card &&
      state.submission &&
      isFocusLost()
    ) {
      const docFocused = typeof document.hasFocus === 'function' ? document.hasFocus() : true;
      if (docFocused) {
        routedFocus = [elBtnRetry, elBtnEditAnswer, elBtnCopyAnswer].some((btn) =>
          focusIfAvailable(btn)
        );
      }
    }
    if (
      !routedFocus &&
      !state.disposed &&
      state.card === card &&
      !state.submission &&
      isFocusLost() &&
      focusIfAvailable(restoreFocusTarget)
    ) {
      if (restoreSelection && typeof restoreFocusTarget.setSelectionRange === 'function') {
        try {
          restoreFocusTarget.setSelectionRange(
            restoreSelection.start,
            restoreSelection.end,
            restoreSelection.direction
          );
        } catch {
          // Ignore non-selectable input types.
        }
      }
    }
  }
}

elBtnRetry.addEventListener('click', () => handleSubmit('send', true));
elBtnSubmit.addEventListener('click', () => handleSubmit('send', false, { routeInvalidFocus: true }));
elBtnAttach.addEventListener('click', () => handleSubmit('attach', false, { routeInvalidFocus: true }));

if (elFileQuickLook) {
  elFileQuickLook.addEventListener('close', () => {
    fileQlReqSeq += 1;
    state.fileQuickLookItem = null;
    if (!elLightbox.open && !lightboxClosing) sizeReporter.resetMenuHeight();
  });
  elFileQuickLook.addEventListener('click', (e) => {
    if (e.target === elFileQuickLook) closeFileQuickLook();
  });
}
if (elBtnFileQlClose) {
  elBtnFileQlClose.addEventListener('click', () => closeFileQuickLook());
}
if (elBtnFileQlTabContent) {
  elBtnFileQlTabContent.addEventListener('click', () => {
    if (state.fileQuickLookMode !== 'content') loadFileQuickLookBody('content');
  });
}
if (elBtnFileQlTabDiff) {
  elBtnFileQlTabDiff.addEventListener('click', () => {
    if (state.fileQuickLookMode !== 'diff') loadFileQuickLookBody('diff');
  });
}
if (elBtnFileQlPreview) {
  elBtnFileQlPreview.addEventListener('click', () => {
    if (state.fileQuickLookItem) actions.previewInAuxPane(state.fileQuickLookItem);
  });
}
if (elBtnFileQlBrowser) {
  elBtnFileQlBrowser.addEventListener('click', () => {
    if (state.fileQuickLookItem) actions.openInBrowser(state.fileQuickLookItem);
  });
}
if (elBtnFileQlReveal) {
  elBtnFileQlReveal.addEventListener('click', () => {
    if (state.fileQuickLookItem?.path) actions.reveal(state.fileQuickLookItem.path);
  });
}
if (elBtnFileQlOpen) {
  elBtnFileQlOpen.addEventListener('click', () => {
    if (state.fileQuickLookItem?.path) actions.openDefault(state.fileQuickLookItem.path);
  });
}
if (elBtnFileQlCopy) {
  elBtnFileQlCopy.addEventListener('click', async () => {
    if (!state.fileQuickLookItem) return;
    const ok = await actions.copyText(formatItemRef(state.fileQuickLookItem), '已复制完整路径');
    if (ok) flashButtonCopied(elBtnFileQlCopy);
  });
}
elBtnPasteGlobal.addEventListener('click', () => pasteClipboardFiles({ questionId: null, parseTextPaths: true }));
elBtnPickGlobal.addEventListener('click', () => pickLocalFilesForTarget({ questionId: null }));
if (elBtnResetRecommended) {
  elBtnResetRecommended.addEventListener('click', () => {
    if (!state.card || state.submission || state.submitting || state.pasting || state.picking) return;
    if (!cardHasRecommended(state.card) || isDraftEqualToDefaultRecommended(state.card)) return;
    const targetCard = state.card;
    const wasFocused = document.activeElement === elBtnResetRecommended;
    const prevSnapshot = cloneEditableDraftState();
    initDraftsForCard(targetCard, { useRecommended: true });
    scheduleDraftSave();
    render();
    showStatus('已恢复推荐选项', false, {
      actionLabel: '撤销',
      onAction: () => {
        if (state.disposed || state.submitting || state.pasting || state.picking || state.submission || state.card !== targetCard) return;
        state.drafts = prevSnapshot.drafts;
        state.extraFiles = prevSnapshot.extraFiles;
        state.invalidQuestionIds.clear();
        scheduleDraftSave();
        render();
      },
    });
    if (wasFocused && (isFocusLost() || elBtnResetRecommended.style.display === 'none')) {
      const undoBtn = elStatus?.querySelector?.('.status-bar-action');
      if (!focusIfAvailable(undoBtn)) focusIfAvailable(elBtnSubmit);
    }
  });
}

if (elBtnLightboxPrev) {
  elBtnLightboxPrev.addEventListener('click', () => stepLightboxImage(-1));
}
if (elBtnLightboxNext) {
  elBtnLightboxNext.addEventListener('click', () => stepLightboxImage(1));
}
if (elBtnLightboxCompare) {
  elBtnLightboxCompare.addEventListener('click', () => {
    toggleLightboxCompare();
    syncQuestionLightboxCopyImageBtn();
  });
}
elBtnLightboxClose.addEventListener('click', () => closeModalDialog(elLightbox));
if (elBtnLightboxPreview) {
  elBtnLightboxPreview.addEventListener('click', () => {
    if (state.lightboxItem) actions.previewInAuxPane(state.lightboxItem);
  });
}
elBtnLightboxReveal.addEventListener('click', () => {
  if (state.lightboxItem) actions.reveal(state.lightboxItem.path);
});
elBtnLightboxOpen.addEventListener('click', () => {
  if (state.lightboxItem) actions.openDefault(state.lightboxItem.path);
});
const lightboxCopyImgBtn = ensureQuestionLightboxCopyImageBtn();
if (lightboxCopyImgBtn) {
  lightboxCopyImgBtn.addEventListener('click', async () => {
    const currentItem = state.lightboxItem;
    if (!currentItem || !currentItem.path) return;
    try {
      const ok = await actions.copyImagePixels(currentItem, lightboxCopyImgBtn);
      if (ok && !lightboxCopyImgBtn.classList.contains('is-copied')) {
        flashButtonCopied(lightboxCopyImgBtn);
      }
    } catch (err) {
      showLightboxStatus(`复制图片失败：${err?.message || '未知错误'}`, true);
    }
  });
}
if (elBtnLightboxCopy) {
  elBtnLightboxCopy.addEventListener('click', async () => {
    if (!state.lightboxItem) return;
    const ok = await actions.copyText(state.lightboxItem.path, '已复制完整路径');
    if (ok) flashButtonCopied(elBtnLightboxCopy);
  });
}
elLightbox.addEventListener('keydown', (e) => {
  if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const tag = ((e.target && e.target.tagName) || '').toUpperCase();
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && state.lightboxImages.length >= 2) {
      e.preventDefault();
      e.stopPropagation();
      stepLightboxImage(e.key === 'ArrowLeft' ? -1 : 1);
      return;
    }
  }
  if (e.key === '0' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const tag = ((e.target && e.target.tagName) || '').toUpperCase();
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && lightboxZoomPan?.getState?.()?.zoomed) {
      e.preventDefault();
      e.stopPropagation();
      lightboxZoomPan.setZoom(1);
      return;
    }
  }
  if (e.key === ' ' && !e.repeat && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const tag = ((e.target && e.target.tagName) || '').toUpperCase();
    if (tag === 'BUTTON' || tag === 'A' || tag === 'INPUT' || tag === 'TEXTAREA') return;
    e.preventDefault();
    e.stopPropagation();
    closeModalDialog(elLightbox);
  }
});
elLightbox.addEventListener('close', () => {
  resetLightboxStateOnClose();
  syncQuestionLightboxCopyImageBtn();
  clearLightboxStatus();
  const seq = ++lightboxCloseSeq;
  if (!sizeReporter) return;
  const finishReset = () => {
    if (seq === lightboxCloseSeq) lightboxClosing = false;
    if (state.disposed || seq !== lightboxCloseSeq || elLightbox.open || ctxMenu.isOpen()) return;
    sizeReporter.resetMenuHeight();
  };
  const anims = typeof elLightbox.getAnimations === 'function'
    ? elLightbox.getAnimations().filter((a) => a && a.playState !== 'finished')
    : [];
  if (anims.length > 0) {
    lightboxClosing = true;
    let failsafeTimer = null;
    const failsafeMs = (window.WinExplorerMotion?.MOTION_DURATIONS?.exitModal || 175) + 45;
    const failsafe = new Promise((resolve) => {
      failsafeTimer = setTimeout(resolve, failsafeMs);
    });
    Promise.race([
      Promise.allSettled(anims.map((a) => a.finished)),
      failsafe,
    ]).then(() => {
      clearTimeout(failsafeTimer);
      finishReset();
    });
  } else {
    finishReset();
  }
});

function enterEditResubmitMode(prepareDrafts, statusText) {
  if (!state.card || !state.submission || state.submitting || state.unsavedReceipt) return;
  const baseline = prepareDrafts();
  if (baseline === false) return;
  cancelDraftSave();
  state.savedSubmission = state.submission;
  state.submission = null;
  state.isEditingResubmit = true;
  state.editBaselineSnapshot = baseline;
  state.restorableEditDraft = null;
  state.invalidQuestionIds.clear();
  render();
  focusFirstQuestionControl();
  showStatus(statusText);
}

elBtnEditAnswer.addEventListener('click', () => {
  const prevSyncedKey = lastSyncedEditRefKey;
  enterEditResubmitMode(() => {
    restoreDraftsFromSubmission(state.card, state.submission);
    return serializeDraftSnapshot();
  }, '已恢复上次填答内容，修改后可重新提交');
  seedEditAttachmentBaseline();
  if (prevSyncedKey && prevSyncedKey !== lastSyncedEditRefKey) {
    syncEditAttachmentRefs({ force: true });
  }
});

if (elBtnRestoreEdit) {
  elBtnRestoreEdit.addEventListener('click', () => {
    enterEditResubmitMode(() => {
      const saved = state.restorableEditDraft;
      if (!saved || saved.cardId !== state.card.cardId) return false;
      state.drafts = saved.drafts;
      state.extraFiles = saved.extraFiles;
      return saved.baselineSnapshot;
    }, '已恢复刚才取消的修改内容');
  });
}

elBtnCancelEdit.addEventListener('click', () => {
  if (
    !state.card ||
    state.submitting ||
    state.pasting ||
    state.picking ||
    !state.isEditingResubmit ||
    !state.savedSubmission
  ) {
    return;
  }
  const targetCard = state.card;
  const hadChanges = hasEditResubmitChanges();
  const abandonedDraft = hadChanges ? cloneEditableDraftState() : null;
  const restoredSubmission = state.savedSubmission;
  const prevBaseline = state.editBaselineSnapshot;
  cancelDraftSave();
  state.submission = restoredSubmission;
  state.savedSubmission = null;
  state.isEditingResubmit = false;
  state.editBaselineSnapshot = null;
  state.restorableEditDraft = abandonedDraft
    ? {
        cardId: targetCard.cardId,
        baselineSnapshot: prevBaseline,
        drafts: abandonedDraft.drafts,
        extraFiles: abandonedDraft.extraFiles,
      }
    : null;
  syncEditAttachmentRefs({ force: !state.restorableEditDraft && Boolean(lastSyncedEditRefKey) });
  state.invalidQuestionIds.clear();
  render();
  const returnTarget = !elBtnEditAnswer.disabled ? elBtnEditAnswer : elBtnCopyAnswer;
  focusIfAvailable(returnTarget);
  showStatus(
    state.restorableEditDraft
      ? '已取消修改，保留原回答（可点上方「恢复修改」找回）'
      : '已取消修改，保留原回答'
  );
});

elBtnCopyAnswer.addEventListener('click', async () => {
  if (state.submission && state.submission.formattedText) {
    const ok = await actions.copyText(state.submission.formattedText, '已复制完整回答文本');
    if (ok) flashButtonCopied(elBtnCopyAnswer);
  }
});

function isLightboxOpen() {
  return Boolean(elLightbox.open);
}

function resolveGlobalPasteQuestionId() {
  return isSingleTextQuestionCard() && state.extraFiles.length === 0
    ? state.card.questions[0].id
    : null;
}

function handleDocumentPaste(e) {
  clearGlobalPasteFallbackTimer();
  if (isLightboxOpen() || state.submission || state.submitting || !state.card) return;
  const tag = (e.target && e.target.tagName) || '';
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;
  const cd = e && e.clipboardData;
  const plainText = cd && typeof cd.getData === 'function' ? cd.getData('text/plain') : '';
  if (!shouldInterceptPasteEvent(e) && !looksLikeLocalPathText(plainText)) return;
  if (notifyIfAttachBusy(e)) return;
  e.preventDefault();
  pasteClipboardFiles({ questionId: resolveGlobalPasteQuestionId(), parseTextPaths: true });
}

function isEditableInputElement(el) {
  if (!el) return false;
  const tag = (el.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable) return true;
  if (typeof el.closest === 'function' && el.closest('[contenteditable="true"], [contenteditable=""]')) {
    return true;
  }
  return false;
}

function handleWindowKeydown(e) {
  if (ctxMenu.handleKeydown(e)) return;
  if (isLightboxOpen()) return;
  if (isContextMenuShortcut(e)) {
    const chip = closestShortcutTarget(e, '.file-chip');
    const fileItem = chip ? fileChipItems.get(chip) : null;
    if (chip && fileItem) {
      e.preventDefault();
      openAnchoredMenu(
        chip,
        (x, y, options) => openItemContextMenu({ ctxMenu, rpc, actions, item: fileItem, rowEl: chip, clientX: x, clientY: y, options }),
        { offsetX: 8, offsetY: 2, scrollOptions: { block: 'nearest', inline: 'nearest' } }
      );
      return;
    }
    const ta = closestShortcutTarget(e, '.q-textarea');
    if (ta && ta.dataset?.qid && !state.submission && !state.submitting && state.card) {
      e.preventDefault();
      openAnchoredMenu(
        ta,
        (x, y, options) => openTextareaContextMenu(ta, ta.dataset.qid, x, y, options),
        { offsetX: 12, offsetY: -6, scrollOptions: { block: 'nearest', inline: 'nearest' } }
      );
      return;
    }
  }
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !isImeComposing(e) && !state.submission && state.card) {
    e.preventDefault();
    handleSubmit('send');
    return;
  }
  if (
    !ctxMenu.isOpen() &&
    !isLightboxOpen() &&
    !state.submission &&
    !state.submitting &&
    state.card &&
    !e.repeat &&
    !e.ctrlKey &&
    !e.altKey &&
    !e.metaKey &&
    !isImeComposing(e) &&
    typeof e.key === 'string' &&
    /^[1-9]$/.test(e.key) &&
    !isEditableInputElement(document.activeElement) &&
    !isEditableInputElement(e.target)
  ) {
    const questions = state.card.questions || [];
    const focusedQid = document.activeElement?.closest?.('.q-item')?.dataset?.qid || null;
    let targetQ = focusedQid ? questions.find((q) => q.id === focusedQid) || null : null;
    if (!targetQ) {
      if (questions.length === 1) {
        targetQ = questions[0];
      } else {
        targetQ =
          questions.find((q) => (q.type === 'single' || q.type === 'multi') && !isQuestionAnswered(q)) ||
          questions.find((q) => q.type === 'single' || q.type === 'multi') ||
          null;
      }
    }
    if (targetQ && (targetQ.type === 'single' || targetQ.type === 'multi')) {
      const digit = Number(e.key);
      const block = findQuestionBlock(targetQ.id);
      const presetBtns = block
        ? Array.from(block.querySelectorAll('.q-opt')).filter((b) => b.dataset?.optKind === 'preset')
        : [];
      const optBtn = presetBtns[digit - 1];
      if (optBtn && !optBtn.disabled) {
        e.preventDefault();
        optBtn.click();
        return;
      }
    }
  }
  if (!state.submission && !state.submitting && state.card && !e.repeat && !isImeComposing(e)) {
    const targetTag = ((e.target && e.target.tagName) || '').toUpperCase();
    const activeTag = ((document.activeElement && document.activeElement.tagName) || '').toUpperCase();
    if (
      targetTag !== 'INPUT' &&
      targetTag !== 'TEXTAREA' &&
      activeTag !== 'INPUT' &&
      activeTag !== 'TEXTAREA'
    ) {
      const key = typeof e.key === 'string' ? e.key.toLowerCase() : '';
      const isCtrlV = (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (key === 'v' || e.code === 'KeyV');
      const isShiftIns = e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && e.key === 'Insert';
      if (isCtrlV || isShiftIns) {
        scheduleGlobalPasteFallback(() => {
          if (state.disposed || isLightboxOpen() || state.submission || state.submitting || !state.card) return;
          if (notifyIfAttachBusy()) return;
          pasteClipboardFiles({ questionId: resolveGlobalPasteQuestionId(), parseTextPaths: true });
        });
      }
    }
  }
}

function preventUnhandledDragNavigation(e) {
  if (!e) return;
  if (typeof e.preventDefault === 'function') e.preventDefault();
  if (e.type === 'dragover' && e.dataTransfer) {
    try {
      e.dataTransfer.dropEffect = 'none';
    } catch {
      // Ignore read-only dataTransfer in synthetic events.
    }
  }
}

function handleVisibilityChange() {
  if (document.visibilityState === 'hidden') {
    flushPendingDraftSave();
  }
}

document.addEventListener('paste', handleDocumentPaste);
window.addEventListener('keydown', handleWindowKeydown);
window.addEventListener('dragover', preventUnhandledDragNavigation);
window.addEventListener('drop', preventUnhandledDragNavigation);
document.addEventListener('visibilitychange', handleVisibilityChange);
rpc.onBeforeTeardown(flushPendingDraftSave);

let questionConnectSeq = 0;
rpc.onTeardown(() => {
  questionConnectSeq += 1;
  document.removeEventListener('paste', handleDocumentPaste);
  window.removeEventListener('keydown', handleWindowKeydown);
  window.removeEventListener('dragover', preventUnhandledDragNavigation);
  window.removeEventListener('drop', preventUnhandledDragNavigation);
  document.removeEventListener('visibilitychange', handleVisibilityChange);
});

async function init() {
  const seq = ++questionConnectSeq;
  try {
    await rpc.connect();
    if (state.disposed || seq !== questionConnectSeq) return;
    if (state.card) render();
    else if (!state.receivedInitial) recovery.schedule(2500);
    reportSize();
  } catch (err) {
    if (state.disposed || seq !== questionConnectSeq || state.card || state.receivedInitial) return;
    showQuestionErrorState(`连接失败：${err.message}`, () => {
      setQuestionEmptyState('正在重新连接…');
      init();
    });
  }
}

init();
