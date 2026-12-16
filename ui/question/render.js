const ASCII_ALNUM_RE = /^[A-Za-z0-9]$/;
let elBtnLightboxCopyImg = null;
let elBtnLightboxOcr = null;
let elLightboxOcrPanel = null;

function ensureQuestionLightboxCopyImageBtn() {
  if (elBtnLightboxCopyImg) return elBtnLightboxCopyImg;
  const actionsWrap = elBtnLightboxCopy?.parentElement || elLightbox?.querySelector?.('.img-lightbox-actions');
  if (!actionsWrap) return null;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'hdr-btn img-lightbox-copy-img-btn';
  btn.dataset.iconStart = 'copy';
  btn.textContent = '复制图片';
  btn.title = '复制图片像素到剪贴板';
  btn.setAttribute('aria-label', '复制图片像素到剪贴板');
  if (elBtnLightboxCopy && elBtnLightboxCopy.parentElement === actionsWrap) {
    actionsWrap.insertBefore(btn, elBtnLightboxCopy);
  } else {
    actionsWrap.appendChild(btn);
  }
  elBtnLightboxCopyImg = btn;
  return btn;
}

function syncQuestionLightboxCopyImageBtn() {
  const btn = ensureQuestionLightboxCopyImageBtn();
  if (!btn) return;
  const isCompare = Boolean(state.lightboxCompare && state.lightboxImages.length >= 2);
  btn.title = isCompare ? '复制左侧当前图片像素到剪贴板' : '复制图片像素到剪贴板';
  btn.setAttribute('aria-label', btn.title);
  const canCopy = !state.lightboxItem || isCopyablePixelImage(state.lightboxItem);
  btn.style.display = canCopy ? '' : 'none';
}

function ensureQuestionLightboxOcrBtn() {
  if (elBtnLightboxOcr) return elBtnLightboxOcr;
  const actionsWrap = elBtnLightboxCopy?.parentElement || elLightbox?.querySelector?.('.img-lightbox-actions');
  if (!actionsWrap) return null;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'hdr-btn img-lightbox-ocr-btn';
  btn.dataset.iconStart = 'ocr';
  btn.textContent = '识别文字';
  btn.title = '离线 OCR 识别图片中的文字';
  btn.setAttribute('aria-label', '离线 OCR 识别图片中的文字');
  const anchor = elBtnLightboxCopyImg?.parentElement === actionsWrap ? elBtnLightboxCopyImg : elBtnLightboxCopy;
  if (anchor && anchor.parentElement === actionsWrap) {
    actionsWrap.insertBefore(btn, anchor);
  } else {
    actionsWrap.appendChild(btn);
  }
  elBtnLightboxOcr = btn;
  return btn;
}

function syncQuestionLightboxOcrBtn() {
  const btn = ensureQuestionLightboxOcrBtn();
  if (!btn) return;
  const isCompare = Boolean(state.lightboxCompare && state.lightboxImages.length >= 2);
  btn.title = isCompare ? '离线 OCR 识别左侧当前图片文字' : '离线 OCR 识别图片中的文字';
  btn.setAttribute('aria-label', btn.title);
}

function clearQuestionLightboxOcrPanel() {
  if (elLightboxOcrPanel && typeof elLightboxOcrPanel.remove === 'function') {
    elLightboxOcrPanel.remove();
  }
  elLightboxOcrPanel = null;
}

function showQuestionLightboxOcrPanel(ocrData) {
  clearQuestionLightboxOcrPanel();
  if (!elLightbox) return null;
  const text = typeof ocrData?.text === 'string' ? ocrData.text : '';
  const panel = document.createElement('div');
  panel.className = 'img-lightbox-ocr-panel';
  panel.setAttribute('role', 'region');
  panel.setAttribute('aria-label', '图片文字识别结果');

  const head = document.createElement('div');
  head.className = 'img-lightbox-ocr-head';

  const title = document.createElement('span');
  title.className = 'img-lightbox-ocr-title';
  title.textContent = 'OCR 识别结果';
  head.appendChild(title);

  const metaParts = [];
  if (ocrData?.language) metaParts.push(ocrData.language);
  if (typeof ocrData?.lineCount === 'number') metaParts.push(`${ocrData.lineCount} 行`);
  if (metaParts.length > 0) {
    const meta = document.createElement('span');
    meta.className = 'img-lightbox-ocr-meta';
    meta.textContent = metaParts.join(' · ');
    head.appendChild(meta);
  }

  const tools = document.createElement('div');
  tools.className = 'img-lightbox-ocr-tools';
  if (text.trim()) {
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'mini-btn img-lightbox-ocr-copy';
    copyBtn.dataset.iconStart = 'copy';
    copyBtn.textContent = '复制文字';
    copyBtn.addEventListener('click', async () => {
      const ok = await actions.copyText(text, '已复制 OCR 识别文字');
      if (ok) flashButtonCopied(copyBtn);
    });
    tools.appendChild(copyBtn);
  }
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'mini-btn ui-icon img-lightbox-ocr-close';
  closeBtn.dataset.icon = 'close';
  closeBtn.title = '收起 OCR 结果';
  closeBtn.setAttribute('aria-label', '收起 OCR 结果');
  closeBtn.addEventListener('click', () => clearQuestionLightboxOcrPanel());
  tools.appendChild(closeBtn);
  head.appendChild(tools);
  panel.appendChild(head);

  const pre = document.createElement('pre');
  pre.className = 'img-lightbox-ocr-text';
  pre.textContent = text;
  panel.appendChild(pre);

  const foot = elLightbox.querySelector('.img-lightbox-foot');
  if (foot && foot.parentElement === elLightbox && typeof elLightbox.insertBefore === 'function') {
    elLightbox.insertBefore(panel, foot);
  } else {
    elLightbox.appendChild(panel);
  }
  elLightboxOcrPanel = panel;
  return panel;
}

function isAsciiAlnum(ch) {
  return Boolean(ch && ASCII_ALNUM_RE.test(ch));
}

function findClosingDoubleStar(line, from) {
  let k = from;
  while (k < line.length) {
    if (line[k] === '`') {
      const closeTick = line.indexOf('`', k + 1);
      if (closeTick > k + 1) {
        k = closeTick + 1;
        continue;
      }
    }
    if (line[k] === '*' && line[k + 1] === '*') {
      let endIdx = k;
      while (line[endIdx + 2] === '*') endIdx += 1;
      if (endIdx > from && !/\s/.test(line[endIdx - 1])) {
        return endIdx;
      }
      k = endIdx + 2;
      continue;
    }
    k += 1;
  }
  return -1;
}

function findClosingSingleStar(line, from) {
  let k = from;
  while (k < line.length) {
    if (line[k] === '`') {
      const closeTick = line.indexOf('`', k + 1);
      if (closeTick > k + 1) {
        k = closeTick + 1;
        continue;
      }
    }
    if (line[k] === '*') {
      if (line[k + 1] === '*') {
        k += 2;
        continue;
      }
      if (k > from && !/\s/.test(line[k - 1]) && !isAsciiAlnum(line[k + 1])) {
        return k;
      }
    }
    k += 1;
  }
  return -1;
}

function appendLightMarkdownInline(target, line, { allowBold = true, allowItalic = true } = {}) {
  let buf = '';
  let i = 0;
  const flushPlain = () => {
    if (!buf) return;
    target.appendChild(document.createTextNode(buf));
    buf = '';
  };

  while (i < line.length) {
    const ch = line[i];

    if (ch === '`') {
      const close = line.indexOf('`', i + 1);
      if (close > i + 1) {
        flushPlain();
        const codeEl = document.createElement('code');
        codeEl.className = 'q-inline-code';
        codeEl.appendChild(document.createTextNode(line.slice(i + 1, close)));
        target.appendChild(codeEl);
        i = close + 1;
        continue;
      }
    }

    if (allowBold && ch === '*' && line[i + 1] === '*') {
      const nextCh = line[i + 2];
      if (nextCh && !/\s/.test(nextCh)) {
        const close = findClosingDoubleStar(line, i + 2);
        if (close > i + 2) {
          flushPlain();
          const strongEl = document.createElement('strong');
          strongEl.className = 'q-inline-strong';
          appendLightMarkdownInline(strongEl, line.slice(i + 2, close), { allowBold: false, allowItalic });
          target.appendChild(strongEl);
          i = close + 2;
          continue;
        }
      }
    }

    if (allowItalic && ch === '*' && line[i + 1] !== '*') {
      const prevCh = i > 0 ? line[i - 1] : '';
      const nextCh = line[i + 1];
      if (!isAsciiAlnum(prevCh) && nextCh && !/\s/.test(nextCh)) {
        const close = findClosingSingleStar(line, i + 1);
        if (close > i + 1) {
          flushPlain();
          const emEl = document.createElement('em');
          emEl.className = 'q-inline-em';
          appendLightMarkdownInline(emEl, line.slice(i + 1, close), { allowBold, allowItalic: false });
          target.appendChild(emEl);
          i = close + 1;
          continue;
        }
      }
    }

    buf += ch;
    i += 1;
  }

  flushPlain();
}

function renderLightMarkdown(container, text) {
  if (!container) return;
  const raw = text == null ? '' : String(text);
  if (!raw) {
    container.replaceChildren();
    return;
  }
  if (!/[`*\r\n]/.test(raw)) {
    container.replaceChildren(document.createTextNode(raw));
    return;
  }
  const frag = document.createDocumentFragment();
  const lines = raw.split(/\r\n|\r|\n/);
  lines.forEach((line, idx) => {
    if (idx > 0) {
      frag.appendChild(document.createElement('br'));
    }
    if (line) {
      appendLightMarkdownInline(frag, line, { allowBold: true, allowItalic: true });
    }
  });
  container.replaceChildren(frag);
}

function buildChipSig(fileItem, { removable = false, onRemove = null } = {}) {
  const exists = fileItem?.exists !== false;
  const pathKey = normalizeUiPath(fileItem?.path || '');
  return [
    pathKey,
    exists ? '1' : '0',
    fileItem?.isBrokenLink ? '1' : '0',
    fileItem?.fileUri || '',
    fileItem?.location || '',
    fileItem?.note || '',
    fileItem?.gitBase || '',
    fileItem?.relativePath || fileItem?.name || '',
    removable && typeof onRemove === 'function' ? '1' : '0',
    rpc.canPreview() ? '1' : '0',
  ].join('\u0001');
}

function createFileChip(fileItem, { removable = false, onRemove = null } = {}) {
  const exists = fileItem.exists !== false;
  const isImg = exists && !fileItem.isBrokenLink && isImageFile(fileItem);
  const chip = document.createElement('div');
  chip.className = 'file-chip';
  chip.dataset.pathKey = normalizeUiPath(fileItem.path);
  chip.dataset.chipSig = buildChipSig(fileItem, { removable, onRemove });
  fileChipItems.set(chip, fileItem);
  const liveItem = () => fileChipItems.get(chip) || fileItem;
  const pathDisplay = fileItem.location ? `${fileItem.path}#${fileItem.location}` : fileItem.path;
  chip.title = isImg
    ? `${pathDisplay}\n点击预览放大查看 · 双击在资源管理器定位 · 右键更多操作`
    : `${pathDisplay}\n双击在资源管理器定位 · 右键更多操作`;

  if (isImg) {
    const thumbBtn = document.createElement('button');
    thumbBtn.type = 'button';
    thumbBtn.className = 'file-chip-thumb-btn';
    thumbBtn.setAttribute('tabindex', '-1');
    thumbBtn.title = '点击放大查看图片';
    thumbBtn.setAttribute('aria-label', `放大预览 ${fileItem.name || '图片'}`);
    const thumbImg = document.createElement('img');
    thumbImg.className = 'file-chip-thumb';
    thumbImg.alt = fileItem.name || '图片缩略图';
    thumbImg.dataset.pathKey = normalizeUiPath(fileItem.path);
    thumbImg.style.display = 'none';
    const fallbackIcon = document.createElement('span');
    fallbackIcon.className = 'ui-icon file-chip-thumb-icon';
    fallbackIcon.dataset.icon = getIconName(fileItem);
    fallbackIcon.setAttribute('aria-hidden', 'true');
    thumbBtn.appendChild(fallbackIcon);
    thumbBtn.appendChild(thumbImg);
    thumbBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openImageLightbox(liveItem(), thumbBtn);
    });
    chip.appendChild(thumbBtn);
    ensureImageThumb(fileItem, thumbImg);
  } else {
    const icon = document.createElement('span');
    icon.className = 'ui-icon file-chip-ico';
    icon.dataset.icon = getIconName(fileItem);
    icon.setAttribute('aria-hidden', 'true');
    chip.appendChild(icon);
  }

  const nameSpan = document.createElement('span');
  nameSpan.className = 'file-chip-name';
  nameSpan.textContent = fileItem.relativePath || fileItem.name;
  chip.appendChild(nameSpan);

  if (fileItem.location) {
    const locSpan = document.createElement('span');
    locSpan.className = 'file-chip-loc';
    locSpan.textContent = `:${fileItem.location}`;
    chip.appendChild(locSpan);
  }

  if (fileItem.note) {
    const noteSpan = document.createElement('span');
    noteSpan.className = 'file-chip-note';
    noteSpan.textContent = `· ${fileItem.note}`;
    chip.appendChild(noteSpan);
  }

  const targetName = fileItem.relativePath || fileItem.name || '';
  const named = (prefix) => (targetName ? `${prefix} ${targetName}` : '');
  if (!exists) {
    const miss = document.createElement('span');
    miss.className = 'missing-tag';
    miss.textContent = '不存在';
    chip.appendChild(miss);
    if (fileItem.parentDir && fileItem.parentExists !== false) {
      chip.appendChild(createActionButton({
        className: 'file-chip-btn',
        label: '上级目录',
        title: `打开所在目录：${fileItem.parentDir}`,
        ariaLabel: named('上级目录'),
        onClick: () => {
          const cur = liveItem();
          actions.openFolder(cur.parentDir, chip);
        },
      }));
    }
  } else if (isImg) {
    chip.appendChild(createActionButton({
      className: 'file-chip-btn',
      label: '预览',
      title: '点击放大查看图片',
      ariaLabel: named('预览'),
      onClick: (btn) => openImageLightbox(liveItem(), btn),
    }));
  } else if (!fileItem.isDirectory && !fileItem.isBrokenLink && rpc.canPreview() && fileItem.fileUri) {
    chip.appendChild(createActionButton({
      className: 'file-chip-btn',
      label: '预览',
      title: '在宿主侧栏中打开',
      ariaLabel: named('预览'),
      onClick: () => actions.previewInAuxPane(liveItem(), chip),
    }));
  } else {
    chip.appendChild(createActionButton({
      className: 'file-chip-btn',
      label: '定位',
      ariaLabel: named('定位'),
      onClick: () => openItemDefault(liveItem(), chip, actions),
    }));
  }

  if (exists && !isImg && !fileItem.isDirectory && !fileItem.isBrokenLink) {
    const hasDiffBase = Boolean(fileItem.gitBase);
    chip.appendChild(createActionButton({
      className: 'file-chip-btn quicklook',
      label: hasDiffBase ? '差异' : '快览',
      title: hasDiffBase ? '在卡片内快速查看文件内容或 git 差异' : '在卡片内快速查看文件内容',
      ariaLabel: named(hasDiffBase ? '查看差异' : '快览'),
      onClick: (btn) => openFileQuickLook(liveItem(), btn, { initialMode: hasDiffBase ? 'diff' : 'content' }),
    }));
  }

  if (removable && typeof onRemove === 'function') {
    const btnRm = createActionButton({
      className: 'file-chip-btn remove ui-icon',
      title: '移除此附件',
      ariaLabel: targetName ? `移除附件 ${targetName}` : '移除此附件',
      onClick: () => onRemove(liveItem()),
    });
    btnRm.dataset.icon = 'close';
    btnRm.disabled = state.submitting || state.pasting || state.picking;
    chip.appendChild(btnRm);
  }

  chip.addEventListener('dblclick', (e) => {
    if (e.target?.closest?.('button')) return;
    e.preventDefault();
    openItemDefault(liveItem(), chip, actions);
  });

  if (!chip.querySelector('button')) {
    chip.tabIndex = 0;
    chip.setAttribute('role', 'button');
    chip.setAttribute('aria-label', `${targetName || '文件'}（不存在），按回车打开操作菜单`);
    chip.addEventListener('keydown', (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.target !== chip) return;
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      e.stopPropagation();
      const cur = liveItem();
      openAnchoredMenu(
        chip,
        (x, y, options) => openItemContextMenu({ ctxMenu, rpc, actions, item: cur, rowEl: chip, clientX: x, clientY: y, options }),
        { offsetX: 8, offsetY: 2, scrollOptions: { block: 'nearest', inline: 'nearest' } }
      );
    });
  }

  chip.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const cur = liveItem();
    openItemContextMenu({
      ctxMenu,
      rpc,
      actions,
      item: cur,
      rowEl: chip,
      clientX: e.clientX,
      clientY: e.clientY,
      ...(!isImg && cur.exists !== false && !cur.isDirectory && !cur.isBrokenLink
        ? { onQuickLook: (it, el) => openFileQuickLook(it, el) }
        : {}),
    });
  });

  return chip;
}

function focusAfterChipRemove({ questionId = null, removedIdx = 0, scroll = false } = {}) {
  let target = null;
  if (questionId) {
    const block = findQuestionBlock(questionId);
    const rmBtns = block ? block.querySelectorAll('.file-chip-btn.remove') : [];
    target =
      rmBtns[Math.min(removedIdx, rmBtns.length - 1)] ||
      block?.querySelector('.q-textarea') ||
      block?.querySelector('.q-paste-btn');
  } else {
    const rmBtns = elExtraList.querySelectorAll('.file-chip-btn.remove');
    const globalBtnVisible = elBtnPasteGlobal.style.display !== 'none' && !elBtnPasteGlobal.disabled;
    const fallback = globalBtnVisible
      ? elBtnPasteGlobal
      : (elQuestions.querySelector('.q-textarea') || elBtnSubmit);
    target = rmBtns[Math.min(removedIdx, rmBtns.length - 1)] || fallback;
  }
  if (scroll && target && typeof target.scrollIntoView === 'function') {
    target.scrollIntoView({ block: 'nearest' });
  }
  focusIfAvailable(target);
}

function buildFileListKey(files, canPreview) {
  if (!Array.isArray(files) || files.length === 0) return '';
  return `${canPreview ? '1' : '0'}|${files
    .map((f) => `${normalizeUiPath(f?.path || '')}:${f?.exists === false ? '0' : '1'}:${f?.isBrokenLink ? '1' : '0'}:${f?.fileUri || ''}:${f?.location || ''}:${f?.note || ''}:${f?.gitBase || ''}`)
    .join('\n')}`;
}

function removeAttachmentWithUndo(target, { questionId = null } = {}) {
  if (state.submitting || state.pasting || state.picking) return;
  const getFiles = () => (questionId ? state.drafts[questionId]?.files : state.extraFiles);
  const files = getFiles();
  if (!files) return;
  const removedIdx = files.findIndex((it) => samePath(it.path, target.path));
  if (removedIdx < 0) return;
  const removedItem = files[removedIdx];
  const targetCard = state.card;
  files.splice(removedIdx, 1);
  scheduleDraftSave();
  render();
  focusAfterChipRemove({ questionId, removedIdx });
  const fallbackLabel = questionId ? '附件' : '附带文件';
  showStatus(`已移除「${removedItem.name || removedItem.relativePath || fallbackLabel}」`, false, {
    actionLabel: '撤销',
    onAction: () => {
      if (state.disposed || state.submitting || state.pasting || state.picking || state.submission || state.card !== targetCard) return;
      const liveFiles = getFiles();
      if (!liveFiles) return;
      const existingIdx = liveFiles.findIndex((it) => samePath(it.path, removedItem.path));
      if (existingIdx >= 0) {
        focusAfterChipRemove({ questionId, removedIdx: existingIdx, scroll: true });
        return;
      }
      const insertIdx = Math.min(removedIdx, liveFiles.length);
      liveFiles.splice(insertIdx, 0, removedItem);
      if (questionId) {
        const liveDraft = state.drafts[questionId];
        const q = (state.card.questions || []).find((it) => it.id === questionId);
        if (q && q.type !== 'text') {
          if (q.type === 'single') liveDraft.selected = [];
          liveDraft.customOpen = true;
        }
        state.invalidQuestionIds.delete(questionId);
      }
      scheduleDraftSave();
      render();
      focusAfterChipRemove({ questionId, removedIdx: insertIdx, scroll: true });
      focusFallbackAfterStatusAction(questionId);
    },
  });
}

function replaceChipsWithFlip(listEl, files, chipOptions) {
  const motion = window.WinExplorerMotion;
  const oldChips = typeof listEl.querySelectorAll === 'function'
    ? Array.from(listEl.querySelectorAll('.file-chip'))
    : [];
  const nextList = Array.isArray(files) ? files : [];
  const activeEl = document.activeElement;
  const activeChip =
    activeEl &&
    typeof listEl.contains === 'function' &&
    listEl.contains(activeEl) &&
    typeof activeEl.closest === 'function'
      ? activeEl.closest('.file-chip')
      : null;

  const captured = motion && oldChips.length > 0 ? motion.captureRects(oldChips) : null;
  const oldQueueBySig = new Map();
  for (const chip of oldChips) {
    const sig = chip.dataset?.chipSig || '';
    if (!sig) continue;
    let queue = oldQueueBySig.get(sig);
    if (!queue) {
      queue = [];
      oldQueueBySig.set(sig, queue);
    }
    queue.push(chip);
  }

  const nextNodes = [];
  const matchedSet = new Set();
  const prevRects = new Map();
  for (const f of nextList) {
    const sig = buildChipSig(f, chipOptions);
    const queue = oldQueueBySig.get(sig);
    const reused = queue && queue.length > 0 ? queue.shift() : null;
    if (reused) {
      fileChipItems.set(reused, f);
      matchedSet.add(reused);
      const rect = captured?.get(reused);
      if (rect) prevRects.set(reused, rect);
      nextNodes.push(reused);
    } else {
      nextNodes.push(createFileChip(f, chipOptions));
    }
  }

  const canInsertBefore = typeof listEl.insertBefore === 'function';
  for (const chip of oldChips) {
    if (matchedSet.has(chip)) continue;
    if (canInsertBefore && typeof chip.remove === 'function') {
      chip.remove();
    }
  }

  if (canInsertBefore) {
    for (let i = 0; i < nextNodes.length; i += 1) {
      const node = nextNodes[i];
      const curAtIdx = listEl.children?.[i] || null;
      if (curAtIdx !== node) {
        listEl.insertBefore(node, curAtIdx);
      }
    }
  } else {
    listEl.replaceChildren(...nextNodes);
  }

  if (activeChip && matchedSet.has(activeChip) && document.activeElement !== activeEl) {
    if (typeof activeEl?.focus === 'function') {
      activeEl.focus({ preventScroll: true });
    }
  }

  if (motion && prevRects.size > 0) {
    motion.playFlip(prevRects, null, {
      duration: motion.MOTION_DURATIONS.enterFast,
      easing: motion.MOTION_EASINGS.springCrisp,
    });
  }
}

function syncQuestionChips(box, questionId, files, canPreview) {
  const chipList = box?.querySelector('.file-chip-list');
  if (!chipList) return;
  const nextKey = buildFileListKey(files, canPreview);
  if (chipList.dataset.filesKey === nextKey) return;
  chipList.dataset.filesKey = nextKey;
  if (!nextKey) {
    replaceChipsWithFlip(chipList, [], {});
    chipList.style.display = 'none';
    return;
  }
  replaceChipsWithFlip(chipList, files, {
    removable: true,
    onRemove: (target) => removeAttachmentWithUndo(target, { questionId }),
  });
  chipList.style.display = 'flex';
}

function openTextareaContextMenu(ta, questionId, clientX, clientY, options) {
  if (!ta || state.submission || state.submitting || !state.card) return;
  const beforeValue = ta.value;
  const start = typeof ta.selectionStart === 'number' ? ta.selectionStart : beforeValue.length;
  const end = typeof ta.selectionEnd === 'number' ? ta.selectionEnd : start;
  const selStart = Math.min(start, end);
  const selEnd = Math.max(start, end);
  const selectedText = selEnd > selStart ? beforeValue.slice(selStart, selEnd) : '';

  const entries = [
    {
      icon: 'clip',
      label: '粘贴',
      hint: 'Ctrl+V',
      action: () => {
        if (notifyIfAttachBusy()) return;
        pasteClipboardFiles({ questionId, textareaEl: ta, parseTextPaths: true, preferText: true });
      },
    },
  ];
  if (selectedText) {
    entries.push(
      {
        icon: 'copy',
        label: '复制',
        hint: 'Ctrl+C',
        action: () => {
          actions.copyText(selectedText, '已复制选中文本');
        },
      },
      {
        icon: 'cut',
        label: '剪切',
        hint: 'Ctrl+X',
        action: async () => {
          const ok = await actions.copyText(selectedText, '已剪切选中文本');
          if (!ok || state.disposed || state.submission || state.submitting || ta.isConnected === false) return;
          if (ta.value !== beforeValue) {
            showStatus('内容已变动，已复制选中文本但未删除');
            return;
          }
          ta.value = beforeValue.slice(0, selStart) + beforeValue.slice(selEnd);
          if (typeof ta.setSelectionRange === 'function') {
            ta.setSelectionRange(selStart, selStart);
          }
          syncTextareaDraftValue(questionId, ta.value);
          reportSize();
          focusIfAvailable(ta);
        },
      }
    );
  }
  if (beforeValue.length > 0) {
    entries.push(
      { type: 'sep' },
      {
        icon: 'select-all',
        label: '全选',
        hint: 'Ctrl+A',
        action: () => {
          focusIfAvailable(ta);
          if (typeof ta.select === 'function') {
            ta.select();
          } else if (typeof ta.setSelectionRange === 'function') {
            ta.setSelectionRange(0, ta.value.length);
          }
        },
      }
    );
  }
  ctxMenu.open(clientX, clientY, entries, options);
}

function syncInputCharCount(box, value) {
  const counterEl = box?.querySelector('.q-char-count');
  if (!counterEl) return;
  const len = typeof value === 'string' ? value.length : 0;
  const maxLen = getMaxAnswerLength();
  const warnThreshold = Math.floor(maxLen * 0.8);
  if (len < warnThreshold) {
    counterEl.style.display = 'none';
    counterEl.textContent = '';
    counterEl.title = '';
    counterEl.classList.remove('is-over');
    return;
  }
  const over = len > maxLen;
  if (over) {
    const overNotice = `超出 ${maxLen} 字上限（草稿仅保存前 ${maxLen} 字），请精简或改用附件`;
    counterEl.textContent = `${len} / ${maxLen} · ${overNotice}`;
    counterEl.title = overNotice;
  } else {
    counterEl.textContent = `${len} / ${maxLen}`;
    counterEl.title = `还可输入 ${maxLen - len} 字`;
  }
  counterEl.classList.toggle('is-over', over);
  counterEl.style.display = 'inline';
}

function renderInputBox({ questionId, label, promptText, value, placeholder, files, onInput }) {
  const box = document.createElement('div');
  box.className = 'q-input-box';

  const ta = document.createElement('textarea');
  ta.className = 'q-textarea';
  ta.dataset.qid = questionId;
  ta.value = value || '';
  ta.placeholder = placeholder || '写下你的想法，或直接 Ctrl+V 粘贴文字 / 文件 / 截图…';
  ta.setAttribute('aria-label', label || '回答输入');
  ta.addEventListener('beforeinput', clearTextareaPasteFallbackTimer);
  ta.addEventListener('blur', clearTextareaPasteFallbackTimer);
  ta.addEventListener('input', () => {
    clearTextareaPasteFallbackTimer();
    onInput(ta.value);
  });
  ta.addEventListener('keydown', (e) => {
    if (state.submission || state.submitting || !state.card) return;
    if (e.repeat || isImeComposing(e)) return;
    const key = typeof e.key === 'string' ? e.key.toLowerCase() : '';
    const isCtrlV = e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && (key === 'v' || e.code === 'KeyV');
    const isShiftIns = e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && e.key === 'Insert';
    if (!isCtrlV && !isShiftIns) return;
    const prevValue = ta.value;
    scheduleTextareaPasteFallback(() => {
      if (state.disposed || state.submission || state.submitting || !state.card) return;
      if (ta.isConnected === false || ta.value !== prevValue) return;
      if (notifyIfAttachBusy()) return;
      pasteClipboardFiles({ questionId, textareaEl: ta, parseTextPaths: true, preferText: true });
    });
  });
  ta.addEventListener('paste', (e) => {
    clearTextareaPasteFallbackTimer();
    if (state.submission || state.submitting || !state.card) return;
    const text = e.clipboardData?.getData('text/plain') || '';
    const hasAttachmentPayload = shouldInterceptTextareaPaste(e);
    if (!hasAttachmentPayload && !looksLikeLocalPathText(text)) return;
    if (getBusyAttachNotice()) {
      if (text && !hasAttachmentPayload) return;
      notifyIfAttachBusy(e);
      return;
    }
    e.preventDefault();
    pasteClipboardFiles({ questionId, textareaEl: ta, parseTextPaths: true, preferText: true, fallbackText: text });
  });
  ta.addEventListener('contextmenu', (e) => {
    if (state.submission || state.submitting || !state.card) return;
    e.preventDefault();
    e.stopPropagation();
    openTextareaContextMenu(ta, questionId, e.clientX, e.clientY);
  });
  box.addEventListener('click', (e) => {
    if (state.submission || state.submitting) return;
    const hitInteractive = e.target && typeof e.target.closest === 'function'
      ? e.target.closest('button, .file-chip, textarea, .q-cliphist-panel')
      : null;
    if (!hitInteractive) {
      focusIfAvailable(ta);
    }
  });
  box.appendChild(ta);

  const chipList = document.createElement('div');
  chipList.className = 'file-chip-list';
  chipList.style.display = 'none';
  chipList.dataset.filesKey = '';
  box.appendChild(chipList);
  syncQuestionChips(box, questionId, files, rpc.canPreview());

  const bar = document.createElement('div');
  bar.className = 'q-input-toolbar';

  const btnGroup = document.createElement('div');
  btnGroup.className = 'q-input-toolbar-actions';

  const locked = state.submitting || state.pasting || state.picking;
  const multiQ = (state.card?.questions?.length || 0) > 1;
  const qCtx = (promptText || label || '').trim();

  const btnPaste = document.createElement('button');
  btnPaste.type = 'button';
  btnPaste.className = 'mini-btn q-paste-btn';
  btnPaste.dataset.qid = questionId;
  btnPaste.dataset.btnKind = 'paste';
  btnPaste.dataset.iconStart = 'clip';
  btnPaste.textContent = '粘贴附件';
  btnPaste.title = '从剪贴板粘贴文字、本地文件或截图（输入框 Ctrl+V 或右键也可粘贴）';
  if (multiQ && qCtx) btnPaste.setAttribute('aria-label', `粘贴附件到「${qCtx}」`);
  btnPaste.disabled = locked;
  btnPaste.addEventListener('click', () => pasteClipboardFiles({ questionId, textareaEl: ta, parseTextPaths: true }));
  btnGroup.appendChild(btnPaste);

  const btnPick = document.createElement('button');
  btnPick.type = 'button';
  btnPick.className = 'mini-btn q-paste-btn q-pick-btn';
  btnPick.dataset.qid = questionId;
  btnPick.dataset.btnKind = 'pick';
  btnPick.dataset.iconStart = 'folder';
  btnPick.textContent = '选择文件';
  btnPick.title = '选择本地文件附加到此题';
  if (multiQ && qCtx) btnPick.setAttribute('aria-label', `选择文件到「${qCtx}」`);
  btnPick.disabled = locked;
  btnPick.addEventListener('click', () => pickLocalFilesForTarget({ questionId }));
  btnGroup.appendChild(btnPick);

  const btnSnip = document.createElement('button');
  btnSnip.type = 'button';
  btnSnip.className = 'mini-btn q-paste-btn q-snip-btn';
  btnSnip.dataset.qid = questionId;
  btnSnip.dataset.btnKind = 'snip';
  btnSnip.dataset.iconStart = 'snip';
  btnSnip.textContent = '框选截图';
  btnSnip.title = '调用 Windows 截图工具框选并自动附加';
  if (multiQ && qCtx) btnSnip.setAttribute('aria-label', `框选截图到「${qCtx}」`);
  btnSnip.disabled = locked;
  btnSnip.addEventListener('click', () => captureScreenSnipForTarget({ questionId }));
  btnGroup.appendChild(btnSnip);

  const btnClipHist = document.createElement('button');
  btnClipHist.type = 'button';
  btnClipHist.className = 'mini-btn q-paste-btn q-cliphist-btn';
  btnClipHist.dataset.qid = questionId;
  btnClipHist.dataset.btnKind = 'cliphist';
  btnClipHist.dataset.iconStart = 'history';
  btnClipHist.textContent = '剪贴板历史';
  btnClipHist.title = '查看并插入 Windows 最近剪贴板历史';
  btnClipHist.setAttribute('aria-expanded', 'false');
  if (multiQ && qCtx) btnClipHist.setAttribute('aria-label', `剪贴板历史到「${qCtx}」`);
  btnClipHist.disabled = locked;
  btnClipHist.addEventListener('click', () =>
    toggleClipboardHistoryPanel({ box, btn: btnClipHist, questionId, textareaEl: ta })
  );
  btnGroup.appendChild(btnClipHist);

  const charCount = document.createElement('span');
  charCount.className = 'q-char-count';
  charCount.style.display = 'none';
  bar.appendChild(btnGroup);
  bar.appendChild(charCount);
  box.appendChild(bar);
  syncInputCharCount(box, value);
  return { box, textarea: ta };
}

function withQuestionBlocksFlip(flipEnabled, { exit = false, base = false } = {}, mutateFn) {
  const motion = window.WinExplorerMotion;
  const blocks = motion && flipEnabled ? Array.from(elQuestions.querySelectorAll('.q-item')) : null;
  const prevRects = motion && blocks ? motion.captureRects(blocks) : null;
  const res = mutateFn(motion);
  if (motion && prevRects) {
    const duration = exit
      ? (base ? motion.MOTION_DURATIONS.exitBase : motion.MOTION_DURATIONS.exitFast)
      : (base ? motion.MOTION_DURATIONS.enterBase : motion.MOTION_DURATIONS.enterFast);
    motion.playFlip(prevRects, blocks, {
      duration,
      easing: exit ? motion.MOTION_EASINGS.exit : motion.MOTION_EASINGS.springCrisp,
    });
  }
  return res;
}

function applyQuestionInvalidState(block, isInvalid, { animate = false, flipSiblings = true } = {}) {
  if (!block) return;
  const errId = block.dataset?.errorId || '';
  block.classList.toggle('invalid', isInvalid);
  let errEl = block.querySelector('.q-error-msg');
  if (isInvalid) {
    const q = (state.card?.questions || []).find((it) => it.id === block.dataset?.qid) || null;
    const overInfo = getQuestionOverlengthInfo(q);
    const errorText = overInfo
      ? `当前 ${overInfo.length} 字，超出 ${overInfo.maxLen} 字上限（草稿仅保存前 ${overInfo.maxLen} 字），请精简或改用附件`
      : '此题为必填项，请先选择或填写回答';
    if (!errEl) {
      withQuestionBlocksFlip(animate && flipSiblings, { exit: false }, () => {
        errEl = document.createElement('div');
        errEl.className = 'q-error-msg';
        errEl.dataset.iconStart = 'warn';
        if (errId) errEl.id = errId;
        errEl.textContent = errorText;
        block.appendChild(errEl);
      });
    } else if (errEl.textContent !== errorText) {
      errEl.textContent = errorText;
    }
  } else if (errEl) {
    withQuestionBlocksFlip(animate && flipSiblings, { exit: true }, () => {
      errEl.remove();
    });
  }
  const linkErrorDesc = (ctrl) => {
    if (!errId) return;
    const ids = (ctrl.getAttribute('aria-describedby') || '')
      .split(/\s+/)
      .filter((id) => id && id !== errId);
    if (isInvalid) ids.push(errId);
    if (ids.length) ctrl.setAttribute('aria-describedby', ids.join(' '));
    else ctrl.removeAttribute('aria-describedby');
  };
  for (const ta of block.querySelectorAll('.q-textarea')) {
    ta.setAttribute('aria-invalid', isInvalid ? 'true' : 'false');
    linkErrorDesc(ta);
  }
  for (const optBtn of block.querySelectorAll('.q-opt')) {
    linkErrorDesc(optBtn);
  }
}

function syncQuestionValidationUi({ shake = false } = {}) {
  const firstInvalidBlock = withQuestionBlocksFlip(true, { exit: false }, () => {
    let firstInvalid = null;
    for (const block of elQuestions.querySelectorAll('.q-item')) {
      const isInvalid = state.invalidQuestionIds.has(block.dataset?.qid);
      applyQuestionInvalidState(block, isInvalid, { animate: true, flipSiblings: false });
      if (isInvalid && !firstInvalid) firstInvalid = block;
    }
    return firstInvalid;
  });
  syncQuestionNavPills();
  if (shake && firstInvalidBlock) {
    triggerShake(firstInvalidBlock);
  }
  reportSize();
}

function clearQuestionInvalid(questionId, { syncDom = false } = {}) {
  if (!questionId || !state.invalidQuestionIds.has(questionId)) return;
  state.invalidQuestionIds.delete(questionId);
  if (syncDom) {
    const block = findQuestionBlock(questionId);
    applyQuestionInvalidState(block, false, { animate: true });
    syncQuestionNavPills();
    reportSize();
  }
}

function renderQuestionBlock(q, index) {
  const draft = state.drafts[q.id];
  const block = document.createElement('div');
  block.className = 'q-item';
  block.dataset.qid = q.id;
  block.dataset.errorId = `q-err-${index}`;

  const promptRow = document.createElement('div');
  promptRow.className = 'q-prompt-row';

  const num = document.createElement('span');
  num.className = 'q-num';
  num.textContent = `${index + 1}.`;
  promptRow.appendChild(num);

  const prompt = document.createElement('span');
  prompt.className = 'q-prompt';
  renderLightMarkdown(prompt, q.prompt);
  promptRow.appendChild(prompt);

  if (q.type === 'multi') {
    const tag = document.createElement('span');
    tag.className = 'q-meta-tag';
    tag.textContent = '多选';
    promptRow.appendChild(tag);
  }
  if (q.optional) {
    const tag = document.createElement('span');
    tag.className = 'q-meta-tag';
    tag.textContent = '选填';
    promptRow.appendChild(tag);
  }
  block.appendChild(promptRow);

  if (q.type === 'text') {
    const { box } = renderInputBox({
      questionId: q.id,
      label: q.prompt,
      promptText: q.prompt,
      value: draft.text,
      placeholder: q.placeholder || '输入你的回答，可 Ctrl+V 粘贴文字、文件或截图…',
      files: draft.files,
      onInput: (val) => syncTextareaDraftValue(q.id, val),
    });
    block.appendChild(box);
    applyQuestionInvalidState(block, state.invalidQuestionIds.has(q.id));
    return block;
  }

  const optsWrap = document.createElement('div');
  optsWrap.className = 'q-options';
  optsWrap.setAttribute('role', 'group');
  optsWrap.setAttribute('aria-label', q.prompt);
  const recSet = new Set(Array.isArray(q.recommended) ? q.recommended : q.recommended ? [q.recommended] : []);

  for (const opt of q.options || []) {
    const isSel = draft.selected.includes(opt.value);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `q-opt ${q.type === 'multi' ? 'multi' : 'single'}${isSel ? ' selected' : ''}`;
    btn.dataset.qid = q.id;
    btn.dataset.optKind = 'preset';
    btn.dataset.opt = opt.value;
    btn.setAttribute('aria-pressed', String(isSel));

    const ind = document.createElement('span');
    ind.className = 'q-opt-indicator';
    ind.setAttribute('aria-hidden', 'true');
    btn.appendChild(ind);

    const body = document.createElement('div');
    body.className = 'q-opt-body';

    const top = document.createElement('div');
    top.className = 'q-opt-top';
    const lbl = document.createElement('span');
    lbl.className = 'q-opt-label';
    renderLightMarkdown(lbl, opt.label);
    top.appendChild(lbl);

    if (recSet.has(opt.value)) {
      const rec = document.createElement('span');
      rec.className = 'q-rec-badge';
      rec.textContent = '推荐';
      top.appendChild(rec);
    }
    body.appendChild(top);

    if (opt.hint) {
      const hint = document.createElement('div');
      hint.className = 'q-opt-hint';
      renderLightMarkdown(hint, opt.hint);
      body.appendChild(hint);
    }

    btn.appendChild(body);
    btn.addEventListener('click', () => {
      const curDraft = state.drafts[q.id];
      if (!curDraft) return;
      const selectedNow = curDraft.selected.includes(opt.value);
      if (q.type === 'single') {
        if (q.optional && selectedNow) {
          curDraft.selected = [];
        } else {
          curDraft.selected = [opt.value];
          curDraft.customOpen = false;
        }
      } else if (selectedNow) {
        curDraft.selected = curDraft.selected.filter((v) => v !== opt.value);
      } else {
        curDraft.selected = [...curDraft.selected, opt.value];
      }
      state.invalidQuestionIds.delete(q.id);
      scheduleDraftSave();
      render();
    });
    optsWrap.appendChild(btn);
  }

  if (q.allowCustom !== false) {
    const customSelected = draft.customOpen;
    const btnOther = document.createElement('button');
    btnOther.type = 'button';
    btnOther.className = `q-opt is-custom-opt ${q.type === 'multi' ? 'multi' : 'single'}${customSelected ? ' selected active' : ''}`;
    btnOther.dataset.qid = q.id;
    btnOther.dataset.optKind = 'custom';
    btnOther.setAttribute('aria-pressed', String(customSelected));

    const ind = document.createElement('span');
    ind.className = 'q-opt-indicator';
    ind.setAttribute('aria-hidden', 'true');
    btnOther.appendChild(ind);

    const body = document.createElement('div');
    body.className = 'q-opt-body';
    const lbl = document.createElement('span');
    lbl.className = 'q-opt-label';
    lbl.textContent = '其他：写下我的想法';
    body.appendChild(lbl);
    const hint = document.createElement('div');
    hint.className = 'q-opt-hint';
    hint.textContent = '自定义补充说明或粘贴附件';
    body.appendChild(hint);
    btnOther.appendChild(body);

    btnOther.addEventListener('click', () => {
      const curDraft = state.drafts[q.id];
      if (!curDraft) return;
      if (q.type === 'single') {
        curDraft.selected = [];
        curDraft.customOpen = !q.optional || !curDraft.customOpen;
      } else {
        curDraft.customOpen = !curDraft.customOpen;
      }
      if (curDraft.customOpen && getQuestionOverlengthInfo(q)) {
        state.invalidQuestionIds.add(q.id);
      } else {
        state.invalidQuestionIds.delete(q.id);
      }
      scheduleDraftSave();
      render();
      if (curDraft.customOpen) {
        const targetTa = findQuestionBlock(q.id)?.querySelector('.q-textarea');
        if (targetTa) targetTa.focus();
      }
    });
    optsWrap.appendChild(btnOther);

    if (customSelected) {
      optsWrap.appendChild(createCustomInputBox(q, draft));
    }
  }

  optsWrap.addEventListener('keydown', (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
    const hitOpt = e.target && typeof e.target.closest === 'function' ? e.target.closest('.q-opt') : null;
    if (!hitOpt || !optsWrap.contains(hitOpt)) return;
    const optBtns = Array.from(optsWrap.querySelectorAll('.q-opt'));
    if (optBtns.length < 2) return;
    const idx = optBtns.indexOf(hitOpt);
    if (idx < 0) return;
    e.preventDefault();
    const nextIdx =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? optBtns.length - 1
          : e.key === 'ArrowDown'
            ? (idx + 1) % optBtns.length
            : (idx - 1 + optBtns.length) % optBtns.length;
    if (typeof optBtns[nextIdx].focus === 'function') {
      optBtns[nextIdx].focus();
    }
  });

  block.appendChild(optsWrap);
  applyQuestionInvalidState(block, state.invalidQuestionIds.has(q.id));
  return block;
}

function createCustomInputBox(q, draft) {
  const { box } = renderInputBox({
    questionId: q.id,
    label: `${q.prompt}（其他补充说明）`,
    promptText: q.prompt,
    value: draft.custom,
    placeholder: q.placeholder || '输入补充说明，可 Ctrl+V 粘贴文字、文件或截图…',
    files: draft.files,
    onInput: (val) => syncTextareaDraftValue(q.id, val),
  });
  return box;
}

function patchQuestionBlock(block, q, canPreview, { flipSiblings = true } = {}) {
  const draft = state.drafts[q.id];
  if (!draft) return false;
  let textareaChanged = false;
  if (q.type === 'text') {
    const box = block.querySelector('.q-input-box');
    const ta = box?.querySelector('.q-textarea');
    const nextVal = draft.text || '';
    if (ta && ta.value !== nextVal) {
      ta.value = nextVal;
    }
    if (box) {
      syncQuestionChips(box, q.id, draft.files, canPreview);
      syncInputCharCount(box, nextVal);
    }
    applyQuestionInvalidState(block, state.invalidQuestionIds.has(q.id), { animate: true, flipSiblings });
    return false;
  }

  const optsWrap = block.querySelector('.q-options');
  if (!optsWrap) return false;
  for (const btn of optsWrap.querySelectorAll('.q-opt')) {
    if (btn.dataset?.optKind === 'preset') {
      const isSel = draft.selected.includes(btn.dataset.opt);
      btn.classList.toggle('selected', isSel);
      btn.setAttribute('aria-pressed', String(isSel));
    } else if (btn.dataset?.optKind === 'custom') {
      const customSel = Boolean(draft.customOpen);
      btn.classList.toggle('selected', customSel);
      btn.classList.toggle('active', customSel);
      btn.setAttribute('aria-pressed', String(customSel));
    }
  }

  if (q.allowCustom !== false) {
    const existingBox = optsWrap.querySelector('.q-input-box');
    if (draft.customOpen) {
      if (existingBox) {
        const ta = existingBox.querySelector('.q-textarea');
        const nextVal = draft.custom || '';
        if (ta && ta.value !== nextVal) {
          ta.value = nextVal;
        }
        syncQuestionChips(existingBox, q.id, draft.files, canPreview);
        syncInputCharCount(existingBox, nextVal);
      } else {
        withQuestionBlocksFlip(flipSiblings, { exit: false, base: true }, (motion) => {
          const newBox = createCustomInputBox(q, draft);
          optsWrap.appendChild(newBox);
          if (motion) {
            motion.animateDirectionalEnter(newBox, 'down', {
              distance: 4,
              duration: motion.MOTION_DURATIONS.enterFast,
              easing: motion.MOTION_EASINGS.springCrisp,
            });
          }
        });
        textareaChanged = true;
      }
    } else if (existingBox) {
      withQuestionBlocksFlip(flipSiblings, { exit: true, base: true }, () => {
        existingBox.remove();
      });
      textareaChanged = true;
    }
  }

  applyQuestionInvalidState(block, state.invalidQuestionIds.has(q.id), { animate: true, flipSiblings });
  return textareaChanged;
}

function canPatchEditBody() {
  if (!state.card || state.submission) return false;
  if (state.renderedEditCardId !== state.card.cardId) return false;
  const questions = state.card.questions || [];
  const blocks = elQuestions.querySelectorAll('.q-item');
  if (blocks.length !== questions.length) return false;
  for (let i = 0; i < questions.length; i += 1) {
    if (blocks[i].dataset?.qid !== questions[i].id) return false;
  }
  return true;
}

function renderSettledReceipt() {
  const wrap = document.createElement('div');
  wrap.className = 'q-receipt-list';
  const answers = (state.submission && state.submission.answers) || {};

  (state.card.questions || []).forEach((q, idx) => {
    const ans = answers[q.id];
    const row = document.createElement('div');
    row.className = 'q-receipt-row';

    const qDiv = document.createElement('div');
    qDiv.className = 'q-receipt-q';
    qDiv.textContent = `${idx + 1}. ${q.prompt}`;
    row.appendChild(qDiv);

    const aDiv = document.createElement('div');
    aDiv.className = 'q-receipt-a';
    if (!ans) {
      aDiv.textContent = '（跳过）';
    } else if (q.type === 'text') {
      aDiv.textContent = ans.text || '（仅附带文件）';
    } else {
      const parts = [];
      for (const v of ans.selected || []) {
        const opt = (q.options || []).find((o) => o.value === v);
        parts.push(opt ? opt.label : v);
      }
      if (ans.custom) parts.push(`其他：${ans.custom}`);
      aDiv.textContent = parts.length > 0 ? parts.join('、') : '（仅附带文件）';
    }
    row.appendChild(aDiv);

    if (ans && Array.isArray(ans.files) && ans.files.length > 0) {
      const chips = document.createElement('div');
      chips.className = 'file-chip-list';
      for (const f of ans.files) {
        chips.appendChild(createFileChip(f, { removable: false }));
      }
      row.appendChild(chips);
    }
    wrap.appendChild(row);
  });

  const extra = (state.submission && state.submission.extraFiles) || [];
  if (extra.length > 0) {
    const extraRow = document.createElement('div');
    extraRow.className = 'q-receipt-row';
    const lbl = document.createElement('div');
    lbl.className = 'q-receipt-q';
    lbl.dataset.iconStart = 'clip';
    lbl.textContent = '已添附件';
    extraRow.appendChild(lbl);
    const chips = document.createElement('div');
    chips.className = 'file-chip-list';
    for (const f of extra) {
      chips.appendChild(createFileChip(f, { removable: false }));
    }
    extraRow.appendChild(chips);
    wrap.appendChild(extraRow);
  }

  return wrap;
}

let textareaResizeObserver = null;
rpc.onTeardown(() => {
  if (textareaResizeObserver) textareaResizeObserver.disconnect();
});

function syncTextareaResizeObserver() {
  if (textareaResizeObserver) {
    textareaResizeObserver.disconnect();
  } else if (typeof ResizeObserver !== 'undefined') {
    textareaResizeObserver = new ResizeObserver(reportObservedSize);
  }
  if (!textareaResizeObserver) return;
  for (const ta of elQuestions.querySelectorAll('.q-textarea')) {
    textareaResizeObserver.observe(ta);
  }
}

function syncQuestionNavPills() {
  if (!elNavBar) return;
  const questions = (state.card && state.card.questions) || [];
  const showNav = Boolean(state.card && !state.submission && questions.length > 1);
  if (!showNav) {
    elNavBar.style.display = 'none';
    elNavBar.classList.add('is-hidden');
    if (state.renderedNavCardId !== null) {
      elNavBar.replaceChildren();
      state.renderedNavCardId = null;
    }
    return;
  }
  let pills = elNavBar.querySelectorAll('.q-nav-pill');
  const needsRebuild =
    state.renderedNavCardId !== state.card.cardId ||
    pills.length !== questions.length ||
    questions.some((q, idx) => pills[idx].dataset?.qNav !== q.id);
  if (needsRebuild) {
    const frag = document.createDocumentFragment();
    questions.forEach((q, idx) => {
      const pill = document.createElement('button');
      pill.type = 'button';
      pill.className = 'q-nav-pill';
      pill.dataset.qNav = q.id;
      pill.textContent = String(idx + 1);
      pill.title = `${idx + 1}. ${q.prompt}`;
      pill.setAttribute('aria-label', `跳转到第 ${idx + 1} 题：${q.prompt}`);
      pill.addEventListener('click', () => {
        if (!state.card || state.submission) return;
        const block = findQuestionBlock(q.id);
        if (block && typeof block.scrollIntoView === 'function') {
          const behavior =
            window.WinExplorerMotion && typeof window.WinExplorerMotion.scrollBehavior === 'function'
              ? window.WinExplorerMotion.scrollBehavior()
              : 'auto';
          block.scrollIntoView({ block: 'nearest', behavior });
        }
        focusQuestionPrimaryControl(q.id);
      });
      frag.appendChild(pill);
    });
    elNavBar.replaceChildren(frag);
    state.renderedNavCardId = state.card.cardId;
    pills = elNavBar.querySelectorAll('.q-nav-pill');
  }
  questions.forEach((q, idx) => {
    const pill = pills[idx];
    if (!pill) return;
    pill.classList.toggle('is-answered', isQuestionAnswered(q));
    pill.classList.toggle('is-invalid', state.invalidQuestionIds.has(q.id));
  });
  elNavBar.style.display = 'flex';
  elNavBar.classList.remove('is-hidden');
}

function syncQuestionProgressUi() {
  if (!state.card) return;
  const questions = state.card.questions || [];
  const total = questions.length;
  const settled = Boolean(state.submission);
  const prevText = elCount.textContent;
  syncQuestionNavPills();
  if (total <= 1) {
    elCount.textContent = '';
    elCount.title = '';
    elCount.classList.remove('is-complete');
    elCount.style.display = 'none';
    lastAnsweredCount = null;
    return;
  }
  if (!settled) {
    const answered = questions.filter((q) => isQuestionAnswered(q)).length;
    const missingRequired = questions.filter((q) => !q.optional && !isQuestionAnswered(q)).length;
    const allRequiredDone = missingRequired === 0;
    const hasOptionalPending = allRequiredDone && answered < total;
    elCount.textContent = hasOptionalPending
      ? `已答 ${answered} / ${total} 题 · 可提交`
      : `已答 ${answered} / ${total} 题`;
    elCount.title = allRequiredDone
      ? '必填题已全部完成，可按 Ctrl+Enter 提交'
      : `还有 ${missingRequired} 道必填题未作答`;
    elCount.classList.toggle('is-complete', allRequiredDone && answered > 0);
    if (prevText && prevText !== elCount.textContent) {
      const delta = lastAnsweredCount === null ? 0 : answered - lastAnsweredCount;
      pulseCount(elCount, delta);
    }
    lastAnsweredCount = answered;
  } else {
    elCount.textContent = `${total} 题`;
    elCount.title = '';
    elCount.classList.remove('is-complete');
    lastAnsweredCount = null;
  }
  elCount.style.display = 'inline-block';
}

function renderFileChipBar(listEl, barEl, files, chipOptions) {
  const visible = files.length > 0;
  const wasVisible = barEl.style.display === 'flex' && !barEl.classList.contains('is-hidden');
  const motion = window.WinExplorerMotion;
  const animateBar = barEl === elExtraBar && Boolean(motion && state.renderedEditCardId && wasVisible !== visible);
  const footerRects = animateBar && elFooter ? motion.captureRects([elFooter]) : null;
  replaceChipsWithFlip(listEl, files, chipOptions);
  barEl.style.display = visible ? 'flex' : 'none';
  barEl.classList.toggle('is-hidden', !visible);
  if (animateBar && visible) {
    motion.animateDirectionalEnter(barEl, 'up', {
      distance: 6,
      duration: motion.MOTION_DURATIONS.enterFast,
    });
  }
  if (footerRects && elFooter) {
    motion.playFlip(footerRects, [elFooter], {
      duration: visible ? motion.MOTION_DURATIONS.enterFast : motion.MOTION_DURATIONS.exitFast,
      easing: visible ? motion.MOTION_EASINGS.springCrisp : motion.MOTION_EASINGS.exit,
    });
  }
}

function render() {
  ctxMenu.close();
  if (!state.card) {
    if (textareaResizeObserver) textareaResizeObserver.disconnect();
    state.renderedEditCardId = null;
    reportSize();
    return;
  }

  const prevScrollTop = typeof elBody.scrollTop === 'number' ? elBody.scrollTop : 0;
  const settled = Boolean(state.submission);
  const channel = state.submission?.deliveredVia;
  const sent = channel === 'message';
  const isUnconfirmed = Boolean(state.submission?.messageUnconfirmed);
  const showUnsaved = Boolean(state.unsavedReceipt && !state.submitting);
  const isIntentionalAttach = Boolean(settled && isIntentionalAttachReceipt(state.submission));
  const receiptLabels = {
    message: '已发送', context: '已引用到对话 · 待发送', clipboard: '已复制 · 待粘贴发送',
    failed: '未发送', pending: '发送结果待确认',
  };
  let cardClass = 'qcard';
  if (settled) {
    if (channel === 'failed' && !isUnconfirmed) {
      cardClass = 'qcard receipt-failed';
    } else if (sent && !showUnsaved && !isUnconfirmed) {
      cardClass = 'qcard settled';
    } else if (isIntentionalAttach && !showUnsaved && !isUnconfirmed) {
      cardClass = 'qcard receipt-attached';
    } else {
      cardClass = 'qcard receipt-warning';
    }
  }
  elCard.className = cardClass;
  elKindBadge.textContent = settled
    ? (channel === 'failed' && isUnconfirmed
        ? '发送结果待确认'
        : isIntentionalAttach && !showUnsaved && !isUnconfirmed
          ? '已引用到对话'
          : (receiptLabels[channel] || '历史回执 · 发送未核实'))
    : (state.isEditingResubmit ? '修改中' : '提问');
  const showCancelEdit = !settled && state.isEditingResubmit && Boolean(state.savedSubmission);
  const showRestoreEdit =
    settled &&
    !showUnsaved &&
    Boolean(state.restorableEditDraft && state.restorableEditDraft.cardId === state.card.cardId);
  const showHeaderActions = settled || showCancelEdit;
  elBtnRetry.style.display = settled && (!sent || showUnsaved) ? 'inline-flex' : 'none';
  elBtnRetry.textContent = showUnsaved ? '重试保存回执' : (isIntentionalAttach ? '直接发送' : '重试发送');
  elTitle.textContent = state.card.title || '方案确认';
  syncQuestionProgressUi();
  elBtnCancelEdit.style.display = showCancelEdit ? 'inline-flex' : 'none';
  if (elBtnRestoreEdit) {
    elBtnRestoreEdit.style.display = showRestoreEdit ? 'inline-flex' : 'none';
  }
  elBtnEditAnswer.style.display = settled ? 'inline-flex' : 'none';
  elBtnCopyAnswer.style.display = settled ? 'inline-flex' : 'none';
  elHeaderActions.style.display = showHeaderActions ? 'flex' : 'none';
  elHeaderActions.classList.toggle('is-hidden', !showHeaderActions);

  const showSubtitle = Boolean(state.card.subtitle && !settled);
  if (showSubtitle) {
    if (elSubtitle.dataset.mdSource !== state.card.subtitle) {
      renderLightMarkdown(elSubtitle, state.card.subtitle);
      elSubtitle.dataset.mdSource = state.card.subtitle;
    }
    elSubtitle.style.display = 'block';
  } else {
    elSubtitle.style.display = 'none';
  }
  elSubtitle.classList.toggle('is-hidden', !showSubtitle);

  const refFiles = Array.isArray(state.card.files) ? state.card.files : [];
  const refCanPreview = rpc.canPreview();
  const refKey = [state.card.cardId, refFiles, refCanPreview, state.filesTruncated, state.filesOmittedCount];
  const prevRefKey = state.renderedRefKey;
  if (!prevRefKey || refKey.some((value, idx) => value !== prevRefKey[idx])) {
    state.renderedRefKey = refKey;
    if (elRefLabel) {
      if (state.filesOmittedCount > 0) {
        elRefLabel.textContent = `参考文件（已省略 ${state.filesOmittedCount} 项）`;
        elRefLabel.title = `参考文件已达上限，当前展示 ${refFiles.length} 项，另省略 ${state.filesOmittedCount} 项`;
      } else if (state.filesTruncated) {
        elRefLabel.textContent = '参考文件（已截断）';
        elRefLabel.title = `参考文件过多已截断，当前展示 ${refFiles.length} 项`;
      } else {
        elRefLabel.textContent = '参考文件';
        elRefLabel.title = '';
      }
    }
    renderFileChipBar(elRefList, elRefBar, refFiles, { removable: false });
  }

  const prevView = lastRenderedView;
  const nextView = settled ? 'settled' : 'edit';
  const viewSwitched = prevView !== null && prevView !== nextView;

  if (settled) {
    if (textareaResizeObserver) textareaResizeObserver.disconnect();
    state.renderedEditCardId = null;
    state.renderedExtraKey = null;
    elQuestions.replaceChildren();
    const needsUnconfirmedNotice =
      Boolean(state.submission.messageUnconfirmed) || channel === 'pending' || channel === 'send';
    if (showUnsaved || needsUnconfirmedNotice || channel === 'failed') {
      const notice = document.createElement('div');
      notice.className = (channel === 'failed' && !needsUnconfirmedNotice) ? 'q-empty q-notice danger' : 'q-empty q-notice';
      notice.dataset.iconStart = 'warn';
      if (showUnsaved && state.unsavedReceiptFailCount >= 2) {
        const bodyWrap = document.createElement('div');
        bodyWrap.className = 'q-notice-body';
        const msgSpan = document.createElement('span');
        msgSpan.textContent = '投递结果多次保存失败，可继续「重试保存回执」，也可直接「修改重填」解锁重新编辑。';
        const unlockBtn = document.createElement('button');
        unlockBtn.type = 'button';
        unlockBtn.className = 'mini-btn q-notice-action';
        unlockBtn.textContent = '解锁修改重填';
        unlockBtn.addEventListener('click', () => {
          if (typeof unlockUnsavedReceiptForEdit === 'function') {
            unlockUnsavedReceiptForEdit();
          }
        });
        bodyWrap.appendChild(msgSpan);
        bodyWrap.appendChild(unlockBtn);
        notice.appendChild(bodyWrap);
      } else if (showUnsaved) {
        notice.textContent = '投递结果尚未保存。点击「重试保存回执」可保存这次结果。';
      } else if (needsUnconfirmedNotice) {
        notice.textContent = '宿主未确认是否收到消息。重试发送前请先查看对话记录，或点击「复制回答」手动发送。';
      } else {
        notice.textContent = '未能自动投递回答。可点击上方「重试发送」重试，或点击「复制回答」手动发送。';
      }
      elQuestions.appendChild(notice);
    } else if (isIntentionalAttach) {
      const notice = document.createElement('div');
      notice.className = 'q-empty q-notice info';
      notice.dataset.iconStart = 'quote';
      notice.textContent = '已引用到下一条消息，可在下方输入框补充说明后发送';
      elQuestions.appendChild(notice);
    }
    const receiptEl = renderSettledReceipt();
    elQuestions.appendChild(receiptEl);
    if (viewSwitched && window.WinExplorerMotion) {
      window.WinExplorerMotion.animateDirectionalEnter(receiptEl, 'up', {
        distance: 6,
        duration: window.WinExplorerMotion.MOTION_DURATIONS.enterBase,
      });
    }
    elExtraBar.style.display = 'none';
    elExtraBar.classList.add('is-hidden');
    elFooter.style.display = 'none';
  } else {
    if (canPatchEditBody()) {
      const blocks = Array.from(elQuestions.querySelectorAll('.q-item'));
      const motion = window.WinExplorerMotion;
      const prevRects = motion ? motion.captureRects(blocks) : null;
      let textareaChanged = false;
      (state.card.questions || []).forEach((q, idx) => {
        if (patchQuestionBlock(blocks[idx], q, refCanPreview, { flipSiblings: false })) {
          textareaChanged = true;
        }
      });
      if (motion && prevRects) {
        motion.playFlip(prevRects, blocks, {
          duration: motion.MOTION_DURATIONS.enterBase,
          easing: motion.MOTION_EASINGS.springCrisp,
        });
      }
      if (textareaChanged) {
        syncTextareaResizeObserver();
      }
    } else {
      const frag = document.createDocumentFragment();
      (state.card.questions || []).forEach((q, idx) => {
        frag.appendChild(renderQuestionBlock(q, idx));
      });
      elQuestions.replaceChildren(frag);
      state.renderedEditCardId = state.card.cardId;
      elBody.scrollTop = prevScrollTop;
      syncTextareaResizeObserver();
      if (viewSwitched && window.WinExplorerMotion) {
        window.WinExplorerMotion.animateDirectionalEnter(elQuestions, 'down', {
          distance: 6,
          duration: window.WinExplorerMotion.MOTION_DURATIONS.enterFast,
        });
      }
    }

    const extraKey = buildFileListKey(state.extraFiles, refCanPreview);
    if (state.renderedExtraKey !== extraKey) {
      state.renderedExtraKey = extraKey;
      renderFileChipBar(elExtraList, elExtraBar, state.extraFiles, {
        removable: true,
        onRemove: (target) => removeAttachmentWithUndo(target),
      });
    }

    const hideDuplicateGlobalAttach = isSingleTextQuestionCard() && state.extraFiles.length === 0;
    elBtnPasteGlobal.style.display = hideDuplicateGlobalAttach ? 'none' : 'inline-flex';
    elBtnPickGlobal.style.display = hideDuplicateGlobalAttach ? 'none' : 'inline-flex';

    const caps = rpc.getHostCapabilities();
    elBtnAttach.style.display = caps && caps.updateModelContext ? 'inline-flex' : 'none';
    elFooter.style.display = 'flex';
  }
  lastRenderedView = nextView;

  syncActionControls();
  reportSize();
}
