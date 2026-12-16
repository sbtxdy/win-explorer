let clipHistReqSeq = 0;
let lightboxOcrReqSeq = 0;
let lightboxOcrInFlight = false;

function formatClipHistoryRelativeTime(timestampMs) {
  const ts = Number(timestampMs);
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  return `${diffDay} 天前`;
}

function normalizeCapturedImageItems(sc) {
  const rawList = [];
  if (Array.isArray(sc?.items) && sc.items.length > 0) {
    rawList.push(...sc.items);
  }
  if (rawList.length === 0 && sc?.item && typeof sc.item === 'object') {
    rawList.push(sc.item);
  }
  const items = [];
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object') continue;
    const itemPath = typeof raw.path === 'string' && raw.path
      ? raw.path
      : (raw === sc?.item && typeof sc?.path === 'string' && sc.path ? sc.path : '');
    if (!itemPath) continue;
    const baseName = raw.name || itemPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'screenshot.png';
    const dotIdx = baseName.lastIndexOf('.');
    const ext = raw.ext || (dotIdx > 0 ? baseName.slice(dotIdx).toLowerCase() : '.png');
    items.push({
      ...raw,
      name: baseName,
      path: itemPath,
      isImage: raw.isImage !== false,
      exists: raw.exists !== false,
      isDirectory: Boolean(raw.isDirectory),
      ext,
      ...(!raw.thumbDataUrl && sc?.thumbDataUrl && rawList.length === 1 ? { thumbDataUrl: sc.thumbDataUrl } : {}),
    });
  }
  if (items.length === 0 && typeof sc?.path === 'string' && sc.path) {
    const baseName = sc.name || sc.path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'screenshot.png';
    const dotIdx = baseName.lastIndexOf('.');
    const ext = sc.ext || (dotIdx > 0 ? baseName.slice(dotIdx).toLowerCase() : '.png');
    items.push({
      name: baseName,
      path: sc.path,
      isImage: true,
      exists: true,
      isDirectory: false,
      ext,
      ...(sc.fileUri ? { fileUri: sc.fileUri } : {}),
      ...(sc.size != null ? { size: sc.size } : {}),
      ...(sc.mtimeMs != null ? { mtimeMs: sc.mtimeMs } : {}),
      ...(sc.parentDir ? { parentDir: sc.parentDir } : {}),
      ...(sc.parentExists !== undefined ? { parentExists: sc.parentExists } : {}),
      ...(sc.thumbDataUrl ? { thumbDataUrl: sc.thumbDataUrl } : {}),
    });
  }
  return items;
}

async function captureScreenSnipForTarget({ questionId = null } = {}) {
  if (state.submission || state.submitting || state.pasting || state.picking || !state.card) return;
  const targetGuard = createAttachTargetGuard(questionId);
  const focusSnapshot = captureQuestionFocus();

  state.pasting = true;
  syncSubmitDisabled();
  setBusyStatus('正在调用 Windows 截图工具，请框选区域…');
  let statusHandled = false;
  try {
    const res = await rpc.callServerTool('capture_screen_clip', {}, { timeoutMs: 120000 });
    const sc = (res && res.structuredContent) || {};
    if (!targetGuard.isActive()) {
      if (!state.disposed && !state.submission && sc.ok && !sc.cancelled) {
        showStatus('原输入目标已切换，未附加截图', true);
        statusHandled = true;
      }
      return;
    }
    if (sc.cancelled) {
      showStatus('已取消截图', false);
      statusHandled = true;
      return;
    }
    if (sc.ok === false) {
      showStatus(humanizeErrorMessage(sc.reason, '框选截图失败'), true);
      statusHandled = true;
      return;
    }
    const items = normalizeCapturedImageItems(sc);
    if (items.length > 0) {
      applyAttachedItems(items, { questionId, sourceKind: 'image' });
      statusHandled = true;
    } else {
      showStatus('未获取到截图内容', true);
      statusHandled = true;
    }
  } catch (err) {
    if (!state.disposed) {
      showStatus(`框选截图失败：${humanizeErrorMessage(err)}`, true);
      statusHandled = true;
    }
  } finally {
    state.pasting = false;
    syncSubmitDisabled();
    clearBusyStatus(!statusHandled);
    if (targetGuard.canRestoreFocus()) {
      restoreQuestionFocus(focusSnapshot);
    }
  }
}

function closeClipboardHistoryPanel(box, { animate = true } = {}) {
  if (!box) return;
  const panel = box.querySelector('.q-cliphist-panel');
  if (panel && typeof panel.remove === 'function') {
    if (animate && typeof withQuestionBlocksFlip === 'function') {
      withQuestionBlocksFlip(true, { exit: true }, () => {
        panel.remove();
      });
    } else {
      panel.remove();
    }
  }
  const btn = box.querySelector('.q-cliphist-btn');
  if (btn) {
    btn.setAttribute('aria-expanded', 'false');
    btn.classList.remove('active');
  }
}

function closeAllClipboardHistoryPanels(exceptBox = null) {
  if (!elQuestions) return;
  for (const panel of elQuestions.querySelectorAll('.q-cliphist-panel')) {
    const ownerBox = panel.parentElement;
    if (exceptBox && ownerBox === exceptBox) continue;
    closeClipboardHistoryPanel(ownerBox);
  }
}

async function materializeClipboardHistoryItem({ item, questionId, textareaEl, box }) {
  if (!item || !item.id) return;
  if (state.submission || state.submitting || state.pasting || state.picking || !state.card) return;
  const targetGuard = createAttachTargetGuard(questionId);
  const focusSnapshot = captureQuestionFocus();

  state.pasting = true;
  syncSubmitDisabled();
  try {
    const res = await rpc.callServerTool('get_clipboard_history', { materializeId: item.id });
    if (!targetGuard.isActive()) return;
    const sc = (res && res.structuredContent) || {};
    const mat = sc.materialized;

    const isImgEntry =
      item.kind === 'image' ||
      mat?.kind === 'image' ||
      (mat && typeof mat === 'object' && (
        typeof mat.path === 'string' ||
        Array.isArray(mat.items) ||
        Boolean(mat.item && typeof mat.item === 'object')
      ));

    if (isImgEntry) {
      const items = normalizeCapturedImageItems(mat && typeof mat === 'object' ? mat : sc);
      if (items.length > 0) {
        closeClipboardHistoryPanel(box);
        applyAttachedItems(items, { questionId, sourceKind: 'image' });
      } else {
        showStatus('未能导出该剪贴板历史图片', true);
      }
      return;
    }

    const textVal =
      typeof mat === 'string'
        ? mat
        : typeof mat?.text === 'string'
          ? mat.text
          : typeof item.preview === 'string'
            ? item.preview
            : '';
    const liveTa =
      (questionId && findQuestionBlock(questionId)?.querySelector('.q-textarea')) ||
      (textareaEl && textareaEl.isConnected !== false ? textareaEl : null);
    if (liveTa && textVal) {
      insertTextAtCursor(liveTa, textVal);
      syncTextareaDraftValue(questionId, liveTa.value);
      closeClipboardHistoryPanel(box);
      focusIfAvailable(liveTa);
      showStatus('已插入剪贴板历史文本');
      reportSize();
    } else {
      showStatus('该剪贴板记录不包含可插入的文本', true);
    }
  } catch (err) {
    if (!state.disposed) {
      showStatus(`读取剪贴板历史项失败：${humanizeErrorMessage(err)}`, true);
    }
  } finally {
    state.pasting = false;
    syncSubmitDisabled();
    if (targetGuard.canRestoreFocus() && isFocusLost()) {
      restoreQuestionFocus(focusSnapshot);
    }
  }
}

async function toggleClipboardHistoryPanel({ box, btn, questionId, textareaEl }) {
  if (!box || !btn) return;
  if (box.querySelector('.q-cliphist-panel')) {
    clipHistReqSeq += 1;
    closeClipboardHistoryPanel(box);
    reportSize();
    return;
  }
  if (state.submission || state.submitting || state.pasting || state.picking || !state.card) return;
  closeAllClipboardHistoryPanels(box);

  const panel = document.createElement('div');
  panel.className = 'q-cliphist-panel';
  panel.setAttribute('role', 'region');
  panel.setAttribute('aria-label', '剪贴板历史');
  panel.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    e.stopPropagation();
    clipHistReqSeq += 1;
    closeClipboardHistoryPanel(box);
    focusIfAvailable(btn);
    reportSize();
  });

  const head = document.createElement('div');
  head.className = 'q-cliphist-head';
  const title = document.createElement('span');
  title.className = 'q-cliphist-title';
  title.textContent = '最近剪贴板历史';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'mini-btn ui-icon q-cliphist-close';
  closeBtn.dataset.icon = 'close';
  closeBtn.title = '关闭剪贴板历史';
  closeBtn.setAttribute('aria-label', '关闭剪贴板历史');
  closeBtn.addEventListener('click', () => {
    clipHistReqSeq += 1;
    closeClipboardHistoryPanel(box);
    focusIfAvailable(btn);
    reportSize();
  });
  head.appendChild(title);
  head.appendChild(closeBtn);
  panel.appendChild(head);

  const body = document.createElement('div');
  body.className = 'q-cliphist-body';
  const loading = document.createElement('div');
  loading.className = 'q-cliphist-empty';
  loading.textContent = '正在读取 Windows 剪贴板历史…';
  body.appendChild(loading);
  panel.appendChild(body);

  if (typeof withQuestionBlocksFlip === 'function') {
    withQuestionBlocksFlip(true, { exit: false }, () => {
      box.appendChild(panel);
    });
  } else {
    box.appendChild(panel);
  }
  btn.setAttribute('aria-expanded', 'true');
  btn.classList.add('active');
  reportSize();

  const reqSeq = ++clipHistReqSeq;
  try {
    const res = await rpc.callServerTool('get_clipboard_history', { limit: 10 });
    if (state.disposed || reqSeq !== clipHistReqSeq || panel.isConnected === false || state.submission) return;
    const sc = (res && res.structuredContent) || {};
    if (sc.enabled === false) {
      const hint = document.createElement('div');
      hint.className = 'q-cliphist-empty';
      hint.textContent = 'Windows 剪贴板历史未开启（可在系统设置中开启）';
      body.replaceChildren(hint);
      reportSize();
      return;
    }
    const items = Array.isArray(sc.items) ? sc.items : [];
    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'q-cliphist-empty';
      empty.textContent = '暂无最近剪贴板记录';
      body.replaceChildren(empty);
      reportSize();
      return;
    }
    const list = document.createElement('div');
    list.className = 'q-cliphist-list';
    for (const item of items) {
      if (!item || !item.id) continue;
      const rowBtn = document.createElement('button');
      rowBtn.type = 'button';
      rowBtn.className = 'q-cliphist-item';
      rowBtn.dataset.clipId = String(item.id);
      rowBtn.dataset.clipKind = item.kind === 'image' ? 'image' : 'text';

      if (item.kind === 'image') {
        const badge = document.createElement('span');
        badge.className = 'q-cliphist-badge is-image';
        badge.textContent = '[图片]';
        rowBtn.appendChild(badge);
      }

      const previewSpan = document.createElement('span');
      previewSpan.className = 'q-cliphist-preview';
      previewSpan.textContent = item.preview || (item.kind === 'image' ? '剪贴板图片' : '（空文本）');
      rowBtn.appendChild(previewSpan);

      const relTime = formatClipHistoryRelativeTime(item.timestampMs);
      if (relTime) {
        const timeSpan = document.createElement('span');
        timeSpan.className = 'q-cliphist-time';
        timeSpan.textContent = relTime;
        rowBtn.appendChild(timeSpan);
      }

      rowBtn.addEventListener('click', () => {
        materializeClipboardHistoryItem({ item, questionId, textareaEl, box });
      });
      list.appendChild(rowBtn);
    }
    body.replaceChildren(list);
    reportSize();
  } catch (err) {
    if (state.disposed || reqSeq !== clipHistReqSeq || panel.isConnected === false) return;
    const errEl = document.createElement('div');
    errEl.className = 'q-cliphist-empty is-error';
    errEl.textContent = `读取剪贴板历史失败：${humanizeErrorMessage(err)}`;
    body.replaceChildren(errEl);
    reportSize();
  }
}

function resetLightboxOcrUi() {
  lightboxOcrReqSeq += 1;
  lightboxOcrInFlight = false;
  clearQuestionLightboxOcrPanel();
  const ocrBtn = ensureQuestionLightboxOcrBtn();
  if (ocrBtn) {
    ocrBtn.disabled = false;
    ocrBtn.textContent = '识别文字';
  }
  syncQuestionLightboxOcrBtn();
}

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
  let messageUnconfirmed = false;
  if (mode === 'send' && caps.message) {
    try {
      // Antigravity ui/message accepts text content only; attachment paths are already embedded in formattedText.
      const response = await rpc.sendRequest('ui/message', {
        role: 'user',
        content: [{ type: 'text', text: formattedText }],
      });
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
  if (elFileQuickLook && elFileQuickLook.open) {
    closeModalDialog(elFileQuickLook);
    return;
  }
  fileQlReqSeq += 1;
  clearFileQlStatus();
  state.fileQuickLookItem = null;
  state.fileQuickLookError = false;
  if (sizeReporter && !elLightbox.open && !lightboxClosing && !fileQlClosing && !ctxMenu.isOpen()) {
    sizeReporter.resetMenuHeight();
  }
}

function syncFileQlTabsUi({ immediate = false } = {}) {
  const mode = state.fileQuickLookMode === 'diff' ? 'diff' : 'content';
  if (elBtnFileQlTabContent) {
    elBtnFileQlTabContent.setAttribute('aria-selected', String(mode === 'content'));
    elBtnFileQlTabContent.setAttribute('tabindex', mode === 'content' ? '0' : '-1');
    elBtnFileQlTabContent.classList.toggle('subtle-fill', mode === 'content');
  }
  if (elBtnFileQlTabDiff) {
    elBtnFileQlTabDiff.setAttribute('aria-selected', String(mode === 'diff'));
    elBtnFileQlTabDiff.setAttribute('tabindex', mode === 'diff' ? '0' : '-1');
    elBtnFileQlTabDiff.classList.toggle('subtle-fill', mode === 'diff');
  }
  if (elFileQlTabs && elFileQlTabsIndicator && typeof positionSlidingIndicator === 'function') {
    const activeTab = mode === 'diff' ? elBtnFileQlTabDiff : elBtnFileQlTabContent;
    positionSlidingIndicator(elFileQlTabs, elFileQlTabsIndicator, activeTab, {
      mode: 'translate',
      immediate: Boolean(immediate),
    });
  }
  if (elFileQlBody) {
    elFileQlBody.setAttribute('role', 'tabpanel');
    elFileQlBody.setAttribute(
      'aria-labelledby',
      mode === 'diff' ? 'btn-file-ql-tab-diff' : 'btn-file-ql-tab-content'
    );
  }
}

function renderFileQlText(preview, item) {
  const nodes = [];
  const text = typeof preview.text === 'string' ? preview.text : '';
  const lines = text ? text.replace(/\r\n?/g, '\n').split('\n') : ['（空文件）'];
  const totalLoadedLines = text ? lines.length : 0;
  const range = parseQuestionLocationRange(item?.location);
  const locationOutOfRange = Boolean(range && (range.start > totalLoadedLines || totalLoadedLines === 0));
  const locationPartiallyOut = Boolean(range && !locationOutOfRange && range.end > totalLoadedLines);

  if (locationOutOfRange) {
    const locBanner = document.createElement('div');
    locBanner.className = 'file-ql-banner';
    locBanner.textContent = preview.truncated
      ? `定位行 #${item.location} 超出当前已读取的前 ${totalLoadedLines} 行范围，可使用「侧栏打开」或默认程序查看完整文件`
      : `定位行 #${item.location} 超出文件总行数（当前共 ${totalLoadedLines} 行）`;
    nodes.push(locBanner);
  } else if (locationPartiallyOut) {
    const locBanner = document.createElement('div');
    locBanner.className = 'file-ql-banner';
    locBanner.textContent = preview.truncated
      ? `定位范围 #${item.location} 部分超出当前已读取的前 ${totalLoadedLines} 行范围`
      : `定位范围 #${item.location} 结束行超出文件总行数（当前共 ${totalLoadedLines} 行）`;
    nodes.push(locBanner);
  }

  const pre = document.createElement('pre');
  pre.className = 'file-ql-code';
  const code = document.createElement('code');
  const digits = Math.max(2, String(lines.length).length);
  pre.style.setProperty('--file-ql-ln-ch', `${digits}ch`);
  const frag = document.createDocumentFragment();
  let firstTargetLineEl = null;
  lines.forEach((lineText, idx) => {
    const ln = idx + 1;
    const row = document.createElement('span');
    row.className = 'file-ql-line';
    row.dataset.ln = String(ln);
    if (range && totalLoadedLines > 0 && ln >= range.start && ln <= range.end) {
      row.classList.add('is-target');
      if (!firstTargetLineEl) firstTargetLineEl = row;
    }
    row.textContent = lineText;
    frag.appendChild(row);
  });
  code.appendChild(frag);
  pre.appendChild(code);
  nodes.push(pre);

  if (preview.truncated) {
    const truncBanner = document.createElement('div');
    truncBanner.className = 'file-ql-banner is-truncated';
    truncBanner.textContent = `文件内容较大已截断，当前仅展示前 ${totalLoadedLines} 行，可使用「侧栏打开」或默认程序查看完整内容`;
    nodes.push(truncBanner);
  }

  elFileQlBody.replaceChildren(...nodes);
  if (firstTargetLineEl && typeof firstTargetLineEl.scrollIntoView === 'function') {
    firstTargetLineEl.scrollIntoView({ block: 'center' });
  }
}

function renderFileQlShortcut(preview) {
  const card = document.createElement('div');
  card.className = 'file-ql-shortcut';

  const head = document.createElement('div');
  head.className = 'file-ql-shortcut-head';
  const title = document.createElement('span');
  title.className = 'file-ql-shortcut-title';
  title.dataset.iconStart = 'link';
  title.textContent = `Windows 快捷方式：${preview.name || preview.meta?.name || state.fileQuickLookItem?.name || ''}`;
  head.appendChild(title);

  const badge = document.createElement('span');
  const hasTarget = Boolean(preview.targetPath);
  const probeSkipped = Boolean(preview.targetProbeSkipped);
  const targetExists = hasTarget && !probeSkipped && preview.targetExists !== false;
  badge.className = `file-ql-shortcut-badge ${probeSkipped ? 'is-neutral' : targetExists ? 'is-ok' : 'is-missing'}`;
  badge.textContent = !hasTarget
    ? '无目标路径'
    : probeSkipped
      ? '网络目标（未探测）'
      : preview.targetExists === false
        ? '目标不存在'
        : preview.targetIsDirectory
          ? '目录目标存在'
          : '目标存在';
  head.appendChild(badge);
  card.appendChild(head);

  const dl = document.createElement('dl');
  dl.className = 'file-ql-shortcut-kv';
  const rows = [
    ['目标路径', preview.targetPath || '（未解析到目标路径）', true],
    ['工作目录', preview.workingDirectory || '', true],
    ['启动参数', preview.arguments || '', true],
    ['说明', preview.description || '', false],
  ];
  for (const [label, val, mono] of rows) {
    if (!val && label !== '目标路径') continue;
    const dt = document.createElement('dt');
    dt.textContent = label;
    const dd = document.createElement('dd');
    if (mono) dd.className = 'is-mono';
    dd.textContent = val;
    dl.appendChild(dt);
    dl.appendChild(dd);
  }
  card.appendChild(dl);

  if (preview.targetPath) {
    const actRow = document.createElement('div');
    actRow.className = 'file-ql-shortcut-actions';
    if (targetExists) {
      const locateBtn = document.createElement('button');
      locateBtn.type = 'button';
      locateBtn.className = 'mini-btn';
      locateBtn.dataset.iconStart = 'locate';
      locateBtn.textContent = preview.targetIsDirectory ? '打开目标目录' : '定位目标';
      locateBtn.addEventListener('click', () => {
        if (preview.targetIsDirectory) actions.openFolder(preview.targetPath);
        else actions.reveal(preview.targetPath);
      });
      actRow.appendChild(locateBtn);
    }
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'mini-btn';
    copyBtn.dataset.iconStart = 'copy';
    copyBtn.textContent = '复制目标路径';
    copyBtn.addEventListener('click', async () => {
      const ok = await actions.copyText(preview.targetPath, '已复制快捷方式目标路径');
      if (ok) flashButtonCopied(copyBtn);
    });
    actRow.appendChild(copyBtn);
    card.appendChild(actRow);
  }

  elFileQlBody.replaceChildren(card);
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

async function loadFileQuickLookBody(mode, { animateDir = null } = {}) {
  const item = state.fileQuickLookItem;
  if (!item || !item.path || !elFileQlBody) return;
  const nextMode = mode === 'diff' ? 'diff' : 'content';
  const dir = animateDir;
  state.fileQuickLookMode = nextMode;
  state.fileQuickLookError = false;
  syncFileQlTabsUi();
  const reqSeq = ++fileQlReqSeq;
  const loading = document.createElement('div');
  loading.className = 'file-ql-note';
  loading.textContent = state.fileQuickLookMode === 'diff' ? '正在读取 Git 差异…' : '正在读取文件内容…';
  elFileQlBody.replaceChildren(loading);
  const animateBodyEnter = () => {
    if (!dir || !window.WinExplorerMotion) return;
    const target = elFileQlBody.firstElementChild || elFileQlBody;
    window.WinExplorerMotion.animateDirectionalEnter(target, dir, {
      distance: 6,
      duration: window.WinExplorerMotion.MOTION_DURATIONS.enterFast,
      easing: window.WinExplorerMotion.MOTION_EASINGS.springCrisp,
    });
  };
  try {
    if (state.fileQuickLookMode === 'diff') {
      const res = await rpc.callServerTool('get_git_diff', {
        path: item.path,
        ...(item.gitBase ? { base: item.gitBase } : {}),
      });
      if (state.disposed || reqSeq !== fileQlReqSeq || !elFileQuickLook?.open) return;
      renderFileQlDiff(res?.structuredContent || {});
      animateBodyEnter();
      return;
    }
    const res = await rpc.callServerTool('preview_file_content', { path: item.path });
    if (state.disposed || reqSeq !== fileQlReqSeq || !elFileQuickLook?.open) return;
    const preview = res?.structuredContent?.preview;
    if (!preview) throw new Error('未返回预览内容');
    if (preview.kind === 'text') {
      renderFileQlText(preview, item);
    } else if (preview.kind === 'shortcut') {
      renderFileQlShortcut(preview);
    } else {
      const note = document.createElement('div');
      note.className = 'file-ql-note';
      note.textContent = preview.reason || '该文件不是纯文本格式，可使用系统默认程序打开';
      elFileQlBody.replaceChildren(note);
    }
    animateBodyEnter();
  } catch (err) {
    if (state.disposed || reqSeq !== fileQlReqSeq || !elFileQuickLook?.open) return;
    state.fileQuickLookError = true;
    const retryMode = state.fileQuickLookMode;
    const cleanErr = humanizeErrorMessage(err, '请稍后重试');
    const note = document.createElement('div');
    note.className = 'file-ql-note is-error';
    note.setAttribute('role', 'alert');
    const msgEl = document.createElement('div');
    msgEl.className = 'file-ql-note-msg';
    msgEl.textContent = `读取失败：${cleanErr}`;
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'mini-btn file-ql-retry-btn';
    retryBtn.textContent = '重试';
    retryBtn.addEventListener('click', () => {
      loadFileQuickLookBody(retryMode);
      if (isFocusLost()) {
        const activeTab = retryMode === 'diff' ? elBtnFileQlTabDiff : elBtnFileQlTabContent;
        if (!focusIfAvailable(activeTab)) focusIfAvailable(elFileQuickLook);
      }
    });
    note.appendChild(msgEl);
    note.appendChild(retryBtn);
    elFileQlBody.replaceChildren(note);
  }
}

function openFileQuickLook(item, triggerEl = null, { initialMode = 'content' } = {}) {
  if (!item || !item.path || !elFileQuickLook) return;
  fileQlCloseSeq += 1;
  fileQlClosing = false;
  if (typeof cancelFileQlCloseWait === 'function') {
    cancelFileQlCloseWait();
    cancelFileQlCloseWait = null;
  }
  ctxMenu.close();
  clearFileQlStatus();
  state.fileQuickLookItem = item;
  state.fileQuickLookError = false;
  if (elFileQlTitle) {
    elFileQlTitle.textContent = item.relativePath || item.name || item.path;
  }
  if (elFileQlMeta) {
    const parts = [];
    if (item.location) parts.push(`#${item.location}`);
    if (item.gitBase) parts.push(`对比 ${item.gitBase}`);
    if (item.size != null) parts.push(formatSize(item.size));
    const metaText = parts.join(' · ');
    elFileQlMeta.textContent = metaText;
    elFileQlMeta.title = metaText;
  }
  if (elFileQlTabs) {
    elFileQlTabs.style.display = 'inline-flex';
  }
  if (elBtnFileQlPreview) {
    elBtnFileQlPreview.style.display = rpc.canPreview() && item.fileUri ? 'inline-flex' : 'none';
  }
  state.fileQuickLookMode = initialMode === 'diff' ? 'diff' : 'content';
  syncFileQlTabsUi({ immediate: true });
  sizeReporter.expandForMenu(540);
  openModalDialog(elFileQuickLook, triggerEl);
  syncFileQlTabsUi({ immediate: true });
  const activeTab = state.fileQuickLookMode === 'diff' ? elBtnFileQlTabDiff : elBtnFileQlTabContent;
  focusIfAvailable(activeTab);
  loadFileQuickLookBody(initialMode);
}

function showReceipt(submission) {
  state.isEditingResubmit = false;
  state.savedSubmission = null;
  state.editBaselineSnapshot = null;
  state.restorableEditDraft = null;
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
    state.unsavedReceiptFailCount = 0;
    showReceipt(res.structuredContent.submission);
    return 'saved';
  } catch (err) {
    if (state.unsavedReceipt !== request || !isStaleReceiptError(err)) {
      if (state.unsavedReceipt === request) {
        state.unsavedReceiptFailCount += 1;
      }
      throw err;
    }
    const latestRes = await rpc.callServerTool('get_question_state', { cardId: request.cardId });
    if (state.disposed || state.unsavedReceipt !== request) return 'stale';
    state.unsavedReceipt = null;
    state.unsavedReceiptFailCount = 0;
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
    const overList = findOverlengthQuestions(card);
    if (missingList.length > 0) {
      state.invalidQuestionIds = new Set([
        ...missingList.map((q) => q.id),
        ...overList.map((o) => o.question.id),
      ]);
      syncQuestionValidationUi({ shake: true });
      showStatus(`请先回答必填问题：${missingList.map((q) => q.prompt).join('、')}`, true);
      const moveFocus =
        !isModalDialogOpen() &&
        (Boolean(routeInvalidFocus) ||
          isFocusLost() ||
          document.activeElement === elBtnSubmit ||
          document.activeElement === elBtnAttach ||
          !restoreFocusTarget ||
          prevFocused === elBtnSubmit ||
          prevFocused === elBtnAttach);
      focusMissingQuestion(missingList[0], { moveFocus });
      return;
    }
    if (overList.length > 0) {
      state.invalidQuestionIds = new Set(overList.map((o) => o.question.id));
      syncQuestionValidationUi({ shake: true });
      const over = overList[0];
      showStatus(`「${over.question.prompt}」超出 ${over.maxLen} 字上限（当前 ${over.length} 字），请精简或改用附件`, true);
      focusMissingQuestion(over.question, { moveFocus: !isModalDialogOpen() && Boolean(routeInvalidFocus) });
      return;
    }
  }

  cancelDraftSave();
  let validationMissingQ = null;
  let pendingUnsavedSubmission = null;
  const deliveryIntent = mode === 'attach' ? 'attach' : 'send';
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
      deliveryIntent,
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
      throw new Error('提交服务状态异常，请重试，或手动复制输入框内容后发送');
    }

    const result = await deliverAnswer(mode, formattedText, resourceLinks);
    if (state.disposed || state.card !== card) return;
    pendingUnsavedSubmission = { ...submission, deliveryIntent, ...result };
    state.unsavedReceiptFailCount = 0;
    state.unsavedReceipt = {
      phase: 'commit',
      cardId: card.cardId,
      deliveryId: submission.deliveryId,
      deliveryIntent,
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
    showStatus(humanizeErrorMessage(err, '提交失败'), true);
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
      const moveFocus =
        !isModalDialogOpen() &&
        (Boolean(routeInvalidFocus) ||
          isFocusLost() ||
          document.activeElement === elBtnSubmit ||
          document.activeElement === elBtnAttach ||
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
    clearFileQlStatus();
    state.fileQuickLookItem = null;
    state.fileQuickLookError = false;
    const seq = ++fileQlCloseSeq;
    if (!sizeReporter) return;
    const finishReset = () => {
      cancelFileQlCloseWait = null;
      if (seq === fileQlCloseSeq) fileQlClosing = false;
      if (
        state.disposed ||
        seq !== fileQlCloseSeq ||
        elFileQuickLook.open ||
        elLightbox.open ||
        lightboxClosing ||
        ctxMenu.isOpen()
      ) {
        return;
      }
      sizeReporter.resetMenuHeight();
    };
    if (typeof cancelFileQlCloseWait === 'function') {
      cancelFileQlCloseWait();
      cancelFileQlCloseWait = null;
    }
    const motion = window.WinExplorerMotion;
    const hasRunning =
      typeof elFileQuickLook.getAnimations === 'function' &&
      elFileQuickLook.getAnimations().some((a) => a && a.playState !== 'finished');
    if (hasRunning && motion && typeof motion.onExitAnimationsSettled === 'function') {
      fileQlClosing = true;
      cancelFileQlCloseWait = motion.onExitAnimationsSettled(elFileQuickLook, {
        maxWaitMs: (motion.MOTION_DURATIONS?.exitModal || 175) + 45,
        isStillValid: () => seq === fileQlCloseSeq,
        onSettled: finishReset,
      });
    } else {
      finishReset();
    }
  });
  elFileQuickLook.addEventListener('click', (e) => {
    if (e.target === elFileQuickLook) closeFileQuickLook();
  });
}
if (elBtnFileQlClose) {
  elBtnFileQlClose.addEventListener('click', () => closeFileQuickLook());
}
if (elFileQlTabs) {
  elFileQlTabs.addEventListener('keydown', (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') return;
    const tabs = [elBtnFileQlTabContent, elBtnFileQlTabDiff].filter((b) => b && b.style.display !== 'none' && !b.disabled);
    if (tabs.length < 2) return;
    const current = e.target?.closest?.('[role="tab"]') || document.activeElement;
    const idx = tabs.indexOf(current);
    if (idx < 0) return;
    e.preventDefault();
    e.stopPropagation();
    const nextIdx =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? tabs.length - 1
          : e.key === 'ArrowRight'
            ? (idx + 1) % tabs.length
            : (idx - 1 + tabs.length) % tabs.length;
    const nextTab = tabs[nextIdx];
    const nextMode = nextTab === elBtnFileQlTabDiff ? 'diff' : 'content';
    focusIfAvailable(nextTab);
    if (state.fileQuickLookMode !== nextMode || state.fileQuickLookError) {
      const dir = nextMode === state.fileQuickLookMode ? null : nextMode === 'diff' ? 'tab-right' : 'tab-left';
      loadFileQuickLookBody(nextMode, { animateDir: dir });
    }
  });
}
if (elBtnFileQlTabContent) {
  elBtnFileQlTabContent.addEventListener('click', () => {
    if (state.fileQuickLookMode !== 'content' || state.fileQuickLookError) {
      loadFileQuickLookBody('content', { animateDir: state.fileQuickLookMode === 'diff' ? 'tab-left' : null });
    }
  });
}
if (elBtnFileQlTabDiff) {
  elBtnFileQlTabDiff.addEventListener('click', () => {
    if (state.fileQuickLookMode !== 'diff' || state.fileQuickLookError) {
      loadFileQuickLookBody('diff', { animateDir: state.fileQuickLookMode === 'content' ? 'tab-right' : null });
    }
  });
}
if (elBtnFileQlPreview) {
  elBtnFileQlPreview.addEventListener('click', () => {
    if (state.fileQuickLookItem) actions.previewInAuxPane(state.fileQuickLookItem);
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
    if (state.isEditingResubmit) return;
    resetRecommendedWithUndo({
      targetCard: state.card,
      wasResetBtnFocused: document.activeElement === elBtnResetRecommended,
    });
  });
}

if (elBtnLightboxPrev) {
  elBtnLightboxPrev.addEventListener('click', () => {
    resetLightboxOcrUi();
    stepLightboxImage(-1);
  });
}
if (elBtnLightboxNext) {
  elBtnLightboxNext.addEventListener('click', () => {
    resetLightboxOcrUi();
    stepLightboxImage(1);
  });
}
if (elBtnLightboxCompare) {
  elBtnLightboxCompare.addEventListener('click', () => {
    resetLightboxOcrUi();
    toggleLightboxCompare();
    syncQuestionLightboxCopyImageBtn();
    syncQuestionLightboxOcrBtn();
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
const lightboxOcrBtn = ensureQuestionLightboxOcrBtn();
if (lightboxOcrBtn) {
  lightboxOcrBtn.addEventListener('click', async () => {
    const currentItem = state.lightboxItem;
    if (!currentItem || !currentItem.path || lightboxOcrInFlight) return;
    const reqSeq = ++lightboxOcrReqSeq;
    lightboxOcrInFlight = true;
    lightboxOcrBtn.disabled = true;
    lightboxOcrBtn.textContent = '识别中…';
    try {
      const res = await rpc.callServerTool('ocr_image', { path: currentItem.path });
      if (state.disposed || reqSeq !== lightboxOcrReqSeq || !elLightbox.open || state.lightboxItem !== currentItem) {
        return;
      }
      const sc = (res && res.structuredContent) || {};
      const text = typeof sc.text === 'string' ? sc.text : '';
      if (text.trim()) {
        showQuestionLightboxOcrPanel(sc);
        const copied = await actions.copyText(text, '已识别并复制图片文字');
        if (copied && !lightboxOcrBtn.classList.contains('is-copied')) {
          flashButtonCopied(lightboxOcrBtn);
        }
      } else {
        clearQuestionLightboxOcrPanel();
        showLightboxStatus('未在图片中识别到文字');
      }
    } catch (err) {
      if (state.disposed || reqSeq !== lightboxOcrReqSeq || !elLightbox.open || state.lightboxItem !== currentItem) {
        return;
      }
      showLightboxStatus(`文字识别失败：${humanizeErrorMessage(err, '未知错误')}`, true);
    } finally {
      if (reqSeq === lightboxOcrReqSeq) {
        lightboxOcrInFlight = false;
        lightboxOcrBtn.disabled = false;
        lightboxOcrBtn.textContent = '识别文字';
      }
    }
  });
}
if (lightboxCopyImgBtn) {
  lightboxCopyImgBtn.addEventListener('click', async () => {
    const currentItem = state.lightboxItem;
    if (!currentItem || !currentItem.path || !isCopyablePixelImage(currentItem)) return;
    try {
      const ok = await actions.copyImagePixels(currentItem, lightboxCopyImgBtn);
      if (ok && !lightboxCopyImgBtn.classList.contains('is-copied')) {
        flashButtonCopied(lightboxCopyImgBtn);
      }
    } catch (err) {
      showLightboxStatus(`复制图片失败：${humanizeErrorMessage(err, '未知错误')}`, true);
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
      resetLightboxOcrUi();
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
  resetLightboxOcrUi();
  syncQuestionLightboxCopyImageBtn();
  clearLightboxStatus();
  const seq = ++lightboxCloseSeq;
  if (!sizeReporter) return;
  const finishReset = () => {
    cancelLightboxCloseWait = null;
    if (seq === lightboxCloseSeq) lightboxClosing = false;
    if (
      state.disposed ||
      seq !== lightboxCloseSeq ||
      elLightbox.open ||
      elFileQuickLook?.open ||
      fileQlClosing ||
      ctxMenu.isOpen()
    ) {
      return;
    }
    sizeReporter.resetMenuHeight();
  };
  if (typeof cancelLightboxCloseWait === 'function') {
    cancelLightboxCloseWait();
    cancelLightboxCloseWait = null;
  }
  const motion = window.WinExplorerMotion;
  const hasRunning =
    typeof elLightbox.getAnimations === 'function' &&
    elLightbox.getAnimations().some((a) => a && a.playState !== 'finished');
  if (hasRunning && motion && typeof motion.onExitAnimationsSettled === 'function') {
    lightboxClosing = true;
    cancelLightboxCloseWait = motion.onExitAnimationsSettled(elLightbox, {
      maxWaitMs: (motion.MOTION_DURATIONS?.exitModal || 175) + 45,
      isStillValid: () => seq === lightboxCloseSeq,
      onSettled: finishReset,
    });
  } else {
    finishReset();
  }
});

function enterEditResubmitMode(prepareDrafts, statusText, { allowUnlockUnsaved = false } = {}) {
  if (!state.card || !state.submission || state.submitting) return;
  if (state.unsavedReceipt && !allowUnlockUnsaved && isUnsavedReceiptLocked()) return;
  const baseline = prepareDrafts();
  if (baseline === false) return;
  cancelDraftSave();
  state.unsavedReceipt = null;
  state.unsavedReceiptFailCount = 0;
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

function unlockUnsavedReceiptForEdit() {
  enterEditResubmitMode(
    () => {
      restoreDraftsFromSubmission(state.card, state.submission);
      return serializeDraftSnapshot();
    },
    '已解锁编辑并恢复上次填答内容，修改后可重新提交',
    { allowUnlockUnsaved: true }
  );
}

elBtnEditAnswer.addEventListener('click', () => {
  enterEditResubmitMode(() => {
    restoreDraftsFromSubmission(state.card, state.submission);
    return serializeDraftSnapshot();
  }, '已恢复上次填答内容，修改后可重新提交');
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

function isModalDialogOpen() {
  return Boolean(elLightbox?.open || elFileQuickLook?.open);
}

function resolveGlobalPasteQuestionId() {
  return isSingleTextQuestionCard() && state.extraFiles.length === 0
    ? state.card.questions[0].id
    : null;
}

function handleDocumentPaste(e) {
  clearGlobalPasteFallbackTimer();
  if (isModalDialogOpen() || state.submission || state.submitting || !state.card) return;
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
  if (isModalDialogOpen()) return;
  if (e.key === 'Escape' && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
    const openClipPanel = elQuestions?.querySelector?.('.q-cliphist-panel');
    if (openClipPanel) {
      e.preventDefault();
      e.stopPropagation();
      const ownerBox = openClipPanel.parentElement;
      const triggerBtn = ownerBox?.querySelector?.('.q-cliphist-btn') || null;
      clipHistReqSeq += 1;
      closeClipboardHistoryPanel(ownerBox);
      focusIfAvailable(triggerBtn);
      reportSize();
      return;
    }
  }
  if (isContextMenuShortcut(e)) {
    const chip = closestShortcutTarget(e, '.file-chip');
    const fileItem = chip ? fileChipItems.get(chip) : null;
    if (chip && fileItem) {
      e.preventDefault();
      const isImg = fileItem.exists !== false && !fileItem.isBrokenLink && isImageFile(fileItem);
      const extra = !isImg && fileItem.exists !== false && !fileItem.isDirectory && !fileItem.isBrokenLink
        ? { onQuickLook: (it, el) => openFileQuickLook(it, el) }
        : {};
      openAnchoredMenu(
        chip,
        (x, y, options) => openItemContextMenu({ ctxMenu, rpc, actions, item: fileItem, rowEl: chip, clientX: x, clientY: y, options, ...extra }),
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
  if (e.ctrlKey && !e.metaKey && e.key === 'Enter' && !isImeComposing(e) && !state.submission && state.card) {
    e.preventDefault();
    handleSubmit('send', false, { routeInvalidFocus: true });
    return;
  }
  if (
    !ctxMenu.isOpen() &&
    !isModalDialogOpen() &&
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
        if (!focusedQid) {
          const liveBlock = findQuestionBlock(targetQ.id);
          const liveBtn = optBtn.isConnected !== false
            ? optBtn
            : (liveBlock
                ? Array.from(liveBlock.querySelectorAll('.q-opt')).filter((b) => b.dataset?.optKind === 'preset')[digit - 1]
                : null);
          focusIfAvailable(liveBtn);
        }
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
      const isCtrlV = e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && (key === 'v' || e.code === 'KeyV');
      const isShiftIns = e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && e.key === 'Insert';
      if (isCtrlV || isShiftIns) {
        scheduleGlobalPasteFallback(() => {
          if (state.disposed || isModalDialogOpen() || state.submission || state.submitting || !state.card) return;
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
rpc.onBeforeTeardown(() => flushPendingDraftSave({ force: true }));

observeIndicatorResize(elFileQlTabs, () => {
  if (elFileQuickLook?.open) syncFileQlTabsUi({ immediate: true });
}, rpc.onTeardown);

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
    showQuestionErrorState(`连接失败：${humanizeErrorMessage(err)}`, () => {
      setQuestionEmptyState('正在重新连接…');
      init();
    });
  }
}

init();
