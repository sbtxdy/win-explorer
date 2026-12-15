function openBrowserItemMenu(item, rowEl, clientX, clientY, options) {
  const caps = rpc.getHostCapabilities();
  const isDirMode = state.mode === 'directory';
  const selected = getSelectedItems();
  const isMultiSelected =
    selected.length > 1 && selected.some((it) => samePath(it.path, item.path));

  if (isMultiSelected) {
    const existing = selected.filter((it) => it.exists !== false && !it.isBrokenLink);
    const entries = [];
    if (caps && caps.updateModelContext) {
      entries.push({
        label: `引用已选 ${selected.length} 项到当前对话`,
        icon: 'quote',
        action: () => actions.attachManyToContext(selected, '文件浏览器'),
      });
    }
    if (existing.length > 0) {
      entries.push({
        label: `复制已选 ${existing.length} 个文件`,
        icon: 'copy',
        hint: '可 Ctrl+V 粘贴',
        action: () => actions.copyFiles(existing.map((it) => it.path)),
      });
    }
    entries.push({
      label: `复制已选 ${selected.length} 条完整路径`,
      icon: 'link',
      hint: 'Ctrl+C',
      action: () => actions.copyText(selected.map((it) => it.path).join('\n'), `已复制 ${selected.length} 条完整路径`),
    });
    if (isDirMode) {
      entries.push({ type: 'sep' });
      entries.push({
        label: `将已选 ${selected.length} 项移入回收站`,
        icon: 'trash',
        hint: 'Delete',
        tone: 'danger',
        action: () => openTrashConfirmDialog(selected),
      });
    }
    ctxMenu.open(clientX, clientY, compactMenuSeparators(entries), options);
    return;
  }

  const pinned = isPinnedPath(item.path);

  openItemContextMenu({
    ctxMenu,
    rpc,
    actions,
    item,
    rowEl,
    clientX,
    clientY,
    options,
    mode: 'browser',
    isPinned: pinned,
    onEnterDir: (dirItem) => loadDirectory(dirItem.path),
    onTogglePin: (dirPath) => togglePinPath(dirPath),
    onQuickLook: (targetItem) => openQuickLook(targetItem),
    onRename: isDirMode ? (targetItem) => startInlineRename(targetItem) : null,
    onTrash: isDirMode ? (targetItem) => openTrashConfirmDialog([targetItem]) : null,
  });
}

function openRootContextMenu(root, chipEl, clientX, clientY, options = {}) {
  const isInvalid = root.category === 'pinned-invalid';
  const isPinned = root.category === 'pinned' || isInvalid || isPinnedPath(root.path);

  const entries = [];
  if (isInvalid) {
    entries.push({
      label: '移除此失效收藏',
      icon: 'trash',
      tone: 'danger',
      action: () => unpinExplicitPath(root.path),
    });
    entries.push({ type: 'sep' });
    entries.push({
      label: '复制完整路径',
      icon: 'copy',
      action: () => actions.copyText(root.path, '已复制完整路径'),
    });
    ctxMenu.open(clientX, clientY, compactMenuSeparators(entries), options);
    return;
  }

  entries.push({
    type: 'bar',
    items: [
      { label: '进入', icon: 'folder', title: '在浏览器中打开此目录', tone: 'explorer', action: () => loadDirectory(root.path) },
      { label: '打开', icon: 'external', title: '在资源管理器中打开', action: () => actions.openFolder(root.path, chipEl) },
      { label: '终端', icon: 'terminal', title: '在此处打开终端', action: () => actions.openTerminal(root.path, chipEl) },
    ],
  });
  entries.push({ type: 'sep' });
  entries.push({
    label: '复制完整路径',
    icon: 'copy',
    action: () => actions.copyText(root.path, '已复制完整路径'),
  });
  if (root.category !== 'artifacts' || isPinned) {
    entries.push({ type: 'sep' });
    entries.push({
      label: isPinned ? '取消收藏此目录' : '收藏到快捷栏',
      icon: isPinned ? 'star-outline' : 'star',
      action: () => (isPinned ? unpinExplicitPath(root.path) : togglePinPath(root.path)),
    });
  }
  ctxMenu.open(clientX, clientY, compactMenuSeparators(entries), options);
}

function syncSearchPlaceholder() {
  if (!el.searchInput) return;
  if (state.mode !== 'directory') {
    el.searchInput.placeholder = '按名称或对话筛选… (Ctrl+F)';
  } else if (state.recursiveSearch) {
    el.searchInput.placeholder = '筛选当前目录及子目录… (Ctrl+F)';
  } else {
    el.searchInput.placeholder = '按名称筛选… (Ctrl+F)';
  }
}

function syncTabsIndicator(opts = {}) {
  if (!el.tabs || !el.tabsIndicator) return;
  const activeTab = state.mode === 'directory' ? el.tabDir : el.tabArtifacts;
  positionSlidingIndicator(el.tabs, el.tabsIndicator, activeTab, {
    mode: 'translate',
    immediate: Boolean(opts.immediate),
  });
}

function updateHintStrip() {
  if (!el.hintText) return;
  const isDirMode = state.mode === 'directory';
  const selCount = state.selectedPaths.size;
  if (!isDirMode) {
    el.hintText.textContent = selCount >= 2
      ? `已选 ${selCount} 项 · Space 预览 · Esc 取消选择`
      : '最近对话产出 · 双击定位 · Space 预览';
    return;
  }
  if (selCount >= 2) {
    el.hintText.textContent = `已选 ${selCount} 项 · Delete 移入回收站 · Esc 取消选择`;
    return;
  }
  if (selCount === 1) {
    el.hintText.textContent = 'Space 快速预览 · F2 重命名 · Delete 回收站';
    return;
  }
  el.hintText.textContent = state.prefs.folderDoubleClick === 'reveal'
    ? '双击定位项目 · Space 预览 · 右键更多操作'
    : '双击进入文件夹 · Space 预览 · 右键更多操作';
}

const rootChipItems = new WeakMap();

function buildRootChipSig(root) {
  return [
    normalizeUiPath(root?.path || ''),
    root?.category || '',
    root?.label || '',
    root?.badge || '',
  ].join('\u0001');
}

function syncViewModeButton() {
  if (!el.btnViewMode) return;
  const isDirMode = state.mode === 'directory';
  const isGrid = isGridViewActive();
  el.btnViewMode.style.display = isDirMode ? 'inline-flex' : 'none';
  el.btnViewMode.dataset.icon = isGrid ? 'list' : 'grid';
  el.btnViewMode.classList.toggle('active', isGrid);
  el.btnViewMode.setAttribute('aria-pressed', String(isGrid));
  const label = isGrid ? '切换到列表视图' : '切换到缩略图网格视图';
  el.btnViewMode.title = label;
  el.btnViewMode.setAttribute('aria-label', label);
}

function renderTabsAndToolbar() {
  const isDirMode = state.mode === 'directory';
  const pathRowWasVisible = el.pathRow.style.display !== 'none';
  const motion = window.WinExplorerMotion;
  const flipToolbar =
    Boolean(state.hasPayload && motion && pathRowWasVisible !== isDirMode);
  const toolbarTargets = [el.hintStrip, el.listContainer].filter(Boolean);
  const prevToolbarRects = flipToolbar ? motion.captureRects(toolbarTargets) : null;

  el.tabDir.classList.toggle('active', isDirMode);
  el.tabDir.setAttribute('aria-selected', String(isDirMode));
  el.tabDir.tabIndex = isDirMode ? 0 : -1;
  el.tabArtifacts.classList.toggle('active', !isDirMode);
  el.tabArtifacts.setAttribute('aria-selected', String(!isDirMode));
  el.tabArtifacts.tabIndex = !isDirMode ? 0 : -1;
  el.listContainer.setAttribute('aria-labelledby', isDirMode ? 'tab-dir' : 'tab-artifacts');
  el.pathRow.style.display = isDirMode ? 'flex' : 'none';
  el.selSort.style.display = isDirMode ? 'inline-block' : 'none';
  el.btnRecursive.style.display = isDirMode ? 'inline-flex' : 'none';
  el.btnRecursive.setAttribute('aria-pressed', String(state.recursiveSearch));
  syncViewModeButton();
  el.btnNewFolder.style.display = isDirMode ? 'inline-flex' : 'none';
  el.btnOpenCurrent.style.display = isDirMode ? 'inline-flex' : 'none';
  el.wrapInternal.style.display = isDirMode ? 'none' : 'inline-flex';
  updateHintStrip();
  syncSearchPlaceholder();
  syncSortControls();
  syncTerminalPrefControls();
  syncTabsIndicator();
  if (prevToolbarRects) {
    motion.playFlip(prevToolbarRects, toolbarTargets, {
      duration: isDirMode ? motion.MOTION_DURATIONS.enterBase : motion.MOTION_DURATIONS.exitBase,
      easing: isDirMode ? motion.MOTION_EASINGS.springCrisp : motion.MOTION_EASINGS.exit,
    });
  }
}

function createRootChip(root) {
  const isInvalid = root.category === 'pinned-invalid';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.dataset.path = root.path;
  btn.dataset.rootSig = buildRootChipSig(root);
  rootChipItems.set(btn, root);
  const liveRoot = () => rootChipItems.get(btn) || root;
  btn.className =
    'root-chip' +
    (isInvalid ? ' invalid' : '') +
    (!isInvalid && state.mode === 'directory' && samePath(state.currentPath, root.path) ? ' active' : '');
  if (isInvalid) {
    btn.setAttribute('aria-disabled', 'true');
  }
  if (root.category === 'pinned') {
    btn.dataset.iconStart = 'star';
  }
  btn.title = isInvalid
    ? `${root.path} · 已失效（右键移除或在偏好设置中清理）`
    : `${root.path}\n左键进入 · 右键管理收藏/打开终端`;

  const labelSpan = document.createElement('span');
  labelSpan.textContent = root.label;
  btn.appendChild(labelSpan);

  if (root.badge) {
    const badge = document.createElement('span');
    badge.className = 'root-badge';
    badge.textContent = `· ${root.badge}`;
    btn.appendChild(badge);
  }

  btn.addEventListener('click', () => {
    const cur = liveRoot();
    if (cur.category === 'pinned-invalid') return;
    loadDirectory(cur.path);
  });
  btn.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    openRootContextMenu(liveRoot(), btn, e.clientX, e.clientY);
  });
  return btn;
}

function renderRoots({ restoreChipFocus = false } = {}) {
  const activeEl = document.activeElement;
  const clearBtnWasFocused = activeEl === el.btnClearInvalidPins;
  let focusedRootPath = null;
  let focusedRootIdx = -1;
  if (restoreChipFocus && activeEl && el.rootsBar.contains(activeEl)) {
    const chips = Array.from(el.rootsBar.querySelectorAll('.root-chip'));
    focusedRootIdx = chips.findIndex((chip) => chip === activeEl || chip.contains(activeEl));
    if (focusedRootIdx >= 0) {
      focusedRootPath = chips[focusedRootIdx].dataset.path || null;
    }
  }

  const invalidCount = state.roots.filter((root) => root.category === 'pinned-invalid').length;
  el.btnClearInvalidPins.textContent = `清理失效收藏 (${invalidCount})`;
  el.btnClearInvalidPins.style.display = invalidCount ? 'inline-flex' : 'none';
  if (clearBtnWasFocused && !invalidCount) {
    focusPrefsFallback();
  }

  const existingChips = Array.from(el.rootsBar.querySelectorAll('.root-chip'));
  const sameOrder =
    existingChips.length === state.roots.length &&
    state.roots.every((root, i) => existingChips[i].dataset?.rootSig === buildRootChipSig(root));

  if (sameOrder) {
    for (let i = 0; i < existingChips.length; i += 1) {
      const root = state.roots[i];
      const chip = existingChips[i];
      rootChipItems.set(chip, root);
      const isInvalid = root.category === 'pinned-invalid';
      chip.classList.toggle(
        'active',
        !isInvalid && state.mode === 'directory' && samePath(state.currentPath, root.path)
      );
    }
  } else {
    const motion = window.WinExplorerMotion;
    const prevChipRects = motion && existingChips.length > 0 ? motion.captureRects(existingChips) : null;
    const oldBySig = new Map();
    for (const chip of existingChips) {
      const sig = chip.dataset?.rootSig || '';
      if (!sig) continue;
      let queue = oldBySig.get(sig);
      if (!queue) {
        queue = [];
        oldBySig.set(sig, queue);
      }
      queue.push(chip);
    }

    const nextChips = [];
    const matched = new Set();
    const flipRects = new Map();
    for (const root of state.roots) {
      const sig = buildRootChipSig(root);
      const queue = oldBySig.get(sig);
      const reused = queue && queue.length > 0 ? queue.shift() : null;
      if (reused) {
        rootChipItems.set(reused, root);
        const isInvalid = root.category === 'pinned-invalid';
        reused.classList.toggle(
          'active',
          !isInvalid && state.mode === 'directory' && samePath(state.currentPath, root.path)
        );
        matched.add(reused);
        const r = prevChipRects?.get(reused);
        if (r) flipRects.set(reused, r);
        nextChips.push(reused);
      } else {
        nextChips.push(createRootChip(root));
      }
    }

    if (typeof el.rootsBar.insertBefore === 'function') {
      for (const chip of existingChips) {
        if (!matched.has(chip) && typeof chip.remove === 'function') chip.remove();
      }
      for (let i = 0; i < nextChips.length; i += 1) {
        const cur = el.rootsBar.children?.[i] || null;
        if (cur !== nextChips[i]) el.rootsBar.insertBefore(nextChips[i], cur);
      }
    } else {
      el.rootsBar.replaceChildren(...nextChips);
    }

    if (motion && flipRects.size > 0) {
      motion.playFlip(flipRects, null, {
        duration: motion.MOTION_DURATIONS.enterFast,
        easing: motion.MOTION_EASINGS.springCrisp,
      });
    }
  }

  if (restoreChipFocus && focusedRootIdx >= 0 && isFocusLost()) {
    const nextChips = Array.from(el.rootsBar.querySelectorAll('.root-chip'));
    const nextTarget =
      (focusedRootPath && nextChips.find((chip) => samePath(chip.dataset.path, focusedRootPath))) ||
      nextChips[Math.min(focusedRootIdx, nextChips.length - 1)] ||
      el.listContainer;
    if (focusIfAvailable(nextTarget) && nextTarget !== el.listContainer && typeof nextTarget.scrollIntoView === 'function') {
      nextTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }
}

function syncPinButton() {
  const isPinned = isPinnedPath(state.currentPath);
  el.btnPin.textContent = '';
  el.btnPin.dataset.icon = isPinned ? 'star' : 'star-outline';
  el.btnPin.classList.toggle('active', isPinned);
  el.btnPin.setAttribute('aria-pressed', String(isPinned));
  el.btnPin.setAttribute('aria-label', isPinned ? '取消收藏当前目录' : '收藏当前目录');
}

function renderBreadcrumbs() {
  el.btnBack.disabled = state.historyIdx <= 0;
  el.btnForward.disabled = state.historyIdx < 0 || state.historyIdx >= state.history.length - 1;
  el.btnUp.disabled = !state.parentPath;

  syncPinButton();

  if (state.editingPath) {
    el.breadcrumbs.style.display = 'none';
    el.pathInput.style.display = 'block';
    if (document.activeElement !== el.pathInput) {
      el.pathInput.value = state.currentPath;
    }
    return;
  }

  el.breadcrumbs.style.display = 'flex';
  el.pathInput.style.display = 'none';
  el.breadcrumbs.replaceChildren();

  state.breadcrumbs.forEach((crumb, idx) => {
    if (idx > 0) {
      const sep = document.createElement('span');
      sep.className = 'crumb-sep';
      sep.setAttribute('aria-hidden', 'true');
      sep.textContent = '›';
      el.breadcrumbs.appendChild(sep);
    }
    const isLast = idx === state.breadcrumbs.length - 1;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'crumb-btn' + (isLast ? ' last' : '');
    if (isLast) {
      btn.setAttribute('aria-current', 'page');
    }
    btn.textContent = crumb.name;
    btn.title = crumb.path;
    btn.addEventListener('click', () => loadDirectory(crumb.path));
    el.breadcrumbs.appendChild(btn);
  });

  el.breadcrumbs.scrollLeft = el.breadcrumbs.scrollWidth;
}

function getAllBatchButtons() {
  return [
    el.btnBatchAttach,
    el.btnBatchChat,
    el.btnBatchCopyFiles,
    el.btnBatchCopyPaths,
    el.btnBatchTrash,
    el.btnBatchSelectAll,
    el.btnBatchClear,
  ].filter(Boolean);
}

function getVisibleBatchButtons() {
  return getAllBatchButtons().filter((b) => b.style.display !== 'none' && !b.disabled);
}

function hasNativeFocusGroup() {
  return typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype;
}

function setBatchRovingTarget(target) {
  for (const b of getAllBatchButtons()) {
    b.tabIndex = b === target ? 0 : -1;
  }
}

function syncBatchToolbarTabindex() {
  if (hasNativeFocusGroup()) return;
  const allBtns = getAllBatchButtons();
  const visible = getVisibleBatchButtons();
  if (!visible.length) return;
  const activeEl = document.activeElement;
  const activeWasInBar = Boolean(activeEl && allBtns.includes(activeEl));
  const currentZero = visible.find((b) => b.tabIndex === 0);
  const target = (activeWasInBar && visible.includes(activeEl) ? activeEl : currentZero) || visible[0];
  setBatchRovingTarget(target);
  if (activeWasInBar && !visible.includes(activeEl) && typeof target.focus === 'function') {
    target.focus({ preventScroll: true });
  }
}

function renderBatchBar() {
  const selected = getSelectedItems();
  const show = selected.length >= 2;
  const wasVisible = el.batchBar.style.display === 'flex';
  const activeEl = document.activeElement;
  const focusInBatchBar = Boolean(
    activeEl && (el.batchBar.contains(activeEl) || getAllBatchButtons().includes(activeEl))
  );
  const motion = window.WinExplorerMotion;
  const toastVisible =
    Boolean(el.toast) &&
    (el.toast.classList.contains('show') ||
      (typeof el.toast.matches === 'function' && el.toast.matches(':popover-open')));
  const toastRects =
    motion && wasVisible !== show && toastVisible ? motion.captureRects([el.toast]) : null;
  el.batchBar.classList.toggle('is-open', show);
  el.batchBar.style.display = show ? 'flex' : 'none';
  if (toastRects) {
    motion.playFlip(toastRects, [el.toast], {
      duration: show ? motion.MOTION_DURATIONS.enterBase : motion.MOTION_DURATIONS.exitFast,
      easing: show ? motion.MOTION_EASINGS.springCrisp : motion.MOTION_EASINGS.exit,
    });
  }
  if (!show) {
    lastBatchCount = 0;
    if (focusInBatchBar && typeof el.listContainer.focus === 'function') {
      el.listContainer.focus({ preventScroll: true });
    }
    if (wasVisible) reportBrowserSizeForTransition(el.batchBar);
    return;
  }
  const caps = rpc.getHostCapabilities();
  const existing = selected.filter((it) => it.exists !== false && !it.isBrokenLink);
  el.batchCount.textContent = `已选 ${selected.length} 项`;
  if (wasVisible && lastBatchCount > 0 && lastBatchCount !== selected.length) {
    pulseCount(el.batchCount, selected.length - lastBatchCount);
  }
  lastBatchCount = selected.length;
  const nextAttach = Boolean(caps && caps.updateModelContext) ? 'inline-flex' : 'none';
  const nextChat = Boolean(caps && caps.message) ? 'inline-flex' : 'none';
  const nextCopyFiles = existing.length > 0 ? 'inline-flex' : 'none';
  const nextTrash = state.mode === 'directory' ? 'inline-flex' : 'none';
  const layoutChanged =
    !wasVisible ||
    el.btnBatchAttach.style.display !== nextAttach ||
    (el.btnBatchChat && el.btnBatchChat.style.display !== nextChat) ||
    el.btnBatchCopyFiles.style.display !== nextCopyFiles ||
    el.btnBatchTrash.style.display !== nextTrash;
  const trashBlocked = state.mode === 'directory' ? getTrashBlockReason(selected.map((it) => it.path)) : null;
  el.btnBatchAttach.style.display = nextAttach;
  if (el.btnBatchChat) el.btnBatchChat.style.display = nextChat;
  el.btnBatchCopyFiles.style.display = nextCopyFiles;
  el.btnBatchTrash.style.display = nextTrash;
  el.btnBatchTrash.disabled = Boolean(trashBlocked);
  el.btnBatchTrash.title = trashBlocked || '将已选项目移入 Windows 回收站 (Delete)';
  syncBatchToolbarTabindex();
  if (layoutChanged) reportBrowserSize();
}

const MAX_QL_FIND_MARKS = 1000;

function renderQuickLookText(container, preview, item, seq, { forcePlain = false, sessionSeq = seq } = {}) {
  if (!forcePlain && isMarkdownQuickLookItem(item)) {
    renderMarkdownQuickLook(container, preview, item, seq, sessionSeq);
    return;
  }
  let rawText = typeof preview.text === 'string' ? preview.text : '';
  const pre = document.createElement('pre');
  pre.className = 'ql-code ql-content-enter';
  const code = document.createElement('code');
  const setPlainCodeText = () => {
    code.replaceChildren(document.createTextNode(rawText || (preview.truncated ? '' : '（空文件）')));
  };
  setPlainCodeText();
  pre.appendChild(code);

  const hasTextContent = Boolean(rawText);
  const makeCopyBtn = () => {
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'pill-btn ql-text-copy';
    copyBtn.dataset.iconStart = 'copy';
    copyBtn.textContent = '复制内容';
    copyBtn.addEventListener('click', async () => {
      if (!rawText) return;
      const ok = await actions.copyText(rawText, '已复制预览文本');
      if (ok) flashButtonCopied(copyBtn);
    });
    return copyBtn;
  };

  let findQuery = '';
  let findMarks = [];
  let findIndex = -1;
  let findTotal = 0;

  const wrapBtn = document.createElement('button');
  wrapBtn.type = 'button';
  wrapBtn.className = 'pill-btn toggle-btn ql-wrap-btn';
  wrapBtn.dataset.iconStart = 'wrap';
  wrapBtn.textContent = '换行';
  wrapBtn.setAttribute('aria-pressed', 'true');
  wrapBtn.title = '切换自动换行 / 横向滚动';
  wrapBtn.addEventListener('click', () => {
    const nextWrap = pre.classList.contains('is-nowrap');
    pre.classList.toggle('is-nowrap', !nextWrap);
    wrapBtn.setAttribute('aria-pressed', String(nextWrap));
  });

  const findGroup = document.createElement('div');
  findGroup.className = 'ql-find-group';
  const findInput = document.createElement('input');
  findInput.type = 'text';
  findInput.className = 'ql-find-input';
  findInput.placeholder = '查找…';
  findInput.setAttribute('aria-label', '在预览文本中查找');
  findInput.setAttribute('autocomplete', 'off');
  findInput.setAttribute('spellcheck', 'false');
  const findCount = document.createElement('span');
  findCount.className = 'ql-find-count';
  findCount.setAttribute('role', 'status');
  findCount.setAttribute('aria-live', 'polite');
  const findPrevBtn = document.createElement('button');
  findPrevBtn.type = 'button';
  findPrevBtn.className = 'icon-btn ui-icon ql-find-prev';
  findPrevBtn.dataset.icon = 'arrow-l';
  findPrevBtn.title = '上一个匹配 (Shift+Enter)';
  findPrevBtn.setAttribute('aria-label', '上一个匹配');
  findPrevBtn.disabled = true;
  const findNextBtn = document.createElement('button');
  findNextBtn.type = 'button';
  findNextBtn.className = 'icon-btn ui-icon ql-find-next';
  findNextBtn.dataset.icon = 'arrow-r';
  findNextBtn.title = '下一个匹配 (Enter)';
  findNextBtn.setAttribute('aria-label', '下一个匹配');
  findNextBtn.disabled = true;
  findGroup.appendChild(findInput);
  findGroup.appendChild(findCount);
  findGroup.appendChild(findPrevBtn);
  findGroup.appendChild(findNextBtn);

  const syncFindUi = ({ scroll = false } = {}) => {
    if (!findQuery) {
      findCount.textContent = '';
      findCount.title = '';
      findPrevBtn.disabled = true;
      findNextBtn.disabled = true;
      return;
    }
    if (findTotal === 0 || findMarks.length === 0) {
      findCount.textContent = '0/0';
      findCount.title = '';
      findPrevBtn.disabled = true;
      findNextBtn.disabled = true;
      return;
    }
    const clampedIdx = Math.max(0, Math.min(findMarks.length - 1, findIndex));
    findIndex = clampedIdx;
    for (let i = 0; i < findMarks.length; i += 1) {
      findMarks[i].classList.toggle('is-current', i === findIndex);
    }
    if (findTotal > MAX_QL_FIND_MARKS) {
      findCount.textContent = `${findIndex + 1}/${findMarks.length}+`;
      findCount.title = `仅高亮前 ${MAX_QL_FIND_MARKS} 处匹配，共 ${findTotal} 处`;
    } else {
      findCount.textContent = `${findIndex + 1}/${findTotal}`;
      findCount.title = '';
    }
    const canStep = findMarks.length > 1;
    findPrevBtn.disabled = !canStep;
    findNextBtn.disabled = !canStep;
    if (scroll && typeof findMarks[findIndex]?.scrollIntoView === 'function') {
      findMarks[findIndex].scrollIntoView({ block: 'nearest' });
    }
  };

  const applyFind = (nextQuery, { keepIndex = false, scroll = true } = {}) => {
    findQuery = String(nextQuery || '');
    findMarks = [];
    findTotal = 0;
    if (!findQuery) {
      findIndex = -1;
      setPlainCodeText();
      syncFindUi();
      return;
    }
    const escapedQuery = findQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    let re = null;
    try {
      re = new RegExp(escapedQuery, 'giu');
    } catch {
      re = new RegExp(escapedQuery, 'gi');
    }
    const frag = document.createDocumentFragment();
    let lastEnd = 0;
    let match;
    while ((match = re.exec(rawText)) !== null) {
      if (match[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      const hit = match.index;
      const end = hit + match[0].length;
      if (findMarks.length < MAX_QL_FIND_MARKS) {
        if (hit > lastEnd) {
          frag.appendChild(document.createTextNode(rawText.slice(lastEnd, hit)));
        }
        const mark = document.createElement('mark');
        mark.className = 'ql-find-hit';
        mark.textContent = rawText.slice(hit, end);
        frag.appendChild(mark);
        findMarks.push(mark);
        lastEnd = end;
      }
      findTotal += 1;
    }
    if (lastEnd < rawText.length) {
      frag.appendChild(document.createTextNode(rawText.slice(lastEnd)));
    }
    code.replaceChildren(frag);
    if (findMarks.length === 0) {
      findIndex = -1;
    } else if (keepIndex && findIndex >= 0 && findIndex < findMarks.length) {
      // Preserve current match index on continuation appends.
    } else {
      findIndex = 0;
    }
    syncFindUi({ scroll });
  };

  const stepFind = (delta) => {
    if (findMarks.length === 0) return;
    findIndex = (findIndex + delta + findMarks.length) % findMarks.length;
    syncFindUi({ scroll: true });
  };

  findInput.addEventListener('input', () => {
    applyFind(findInput.value, { scroll: true });
  });
  findInput.addEventListener('keydown', (e) => {
    if (isImeComposing(e)) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      stepFind(e.shiftKey ? -1 : 1);
    } else if (e.key === 'Escape' && findInput.value) {
      e.preventDefault();
      e.stopPropagation();
      findInput.value = '';
      applyFind('', { scroll: false });
    }
  });
  findPrevBtn.addEventListener('click', () => stepFind(-1));
  findNextBtn.addEventListener('click', () => stepFind(1));

  const appendExtraText = (chunk) => {
    rawText += chunk;
    if (findQuery) {
      applyFind(findQuery, { keepIndex: true, scroll: false });
    } else {
      code.appendChild(document.createTextNode(chunk));
    }
  };

  let cursor = preview.nextCursor;
  if (preview.truncated && cursor && item) {
    const toolbar = document.createElement('div');
    toolbar.className = 'ql-text-toolbar';
    const button = document.createElement('button');
    button.className = 'pill-btn ql-text-next';
    button.type = 'button';
    button.textContent = '读取下一段';
    const status = document.createElement('span');
    status.className = 'ql-text-status';
    status.setAttribute('role', 'status');
    let pending = false;
    const formatProgress = (page) => page.nextCursor
      ? `已读取 ${formatSize(page.bytesRead)} / ${formatSize(page.meta?.size)}`
      : '已读到文件末尾';
    status.textContent = formatProgress(preview);
    toolbar.appendChild(button);
    toolbar.appendChild(status);
    toolbar.appendChild(wrapBtn);
    toolbar.appendChild(findGroup);
    if (hasTextContent) toolbar.appendChild(makeCopyBtn());
    container.appendChild(toolbar);
    button.addEventListener('click', async () => {
      if (!cursor || pending) return;
      pending = true;
      button.setAttribute('aria-disabled', 'true');
      status.textContent = '正在读取下一段…';
      const isCurrent = () => sessionSeq === quickLookSessionSeq && state.quickLookItem === item && isQuickLookActive();
      try {
        const res = await rpc.callServerTool('preview_file_content', { path: item.path, cursor });
        if (!isCurrent()) return;
        const page = res?.structuredContent?.preview;
        if (page?.kind !== 'text' || typeof page.text !== 'string' || page.nextCursor === cursor) {
          throw new Error(page?.reason || res?.content?.find((part) => part.type === 'text')?.text || '无法读取后续内容');
        }
        appendExtraText(page.text);
        if (rawText && !toolbar.querySelector('.ql-text-copy')) {
          toolbar.appendChild(makeCopyBtn());
        }
        cursor = page.nextCursor;
        status.textContent = formatProgress(page);
      } catch (err) {
        if (!isCurrent()) return;
        status.textContent = `读取失败：${err.message}`;
      } finally {
        pending = false;
        if (isCurrent()) {
          if (cursor) {
            button.removeAttribute('aria-disabled');
          } else {
            const wasFocused = document.activeElement === button;
            button.style.display = 'none';
            button.disabled = true;
            if ((wasFocused || isFocusLost()) && isQuickLookActive()) {
              const copyBtnEl = toolbar.querySelector('.ql-text-copy');
              if (!focusIfAvailable(copyBtnEl)) {
                focusIfAvailable(getQuickLookFocusHost());
              }
            }
          }
        }
      }
    });
  } else if (preview.truncated) {
    const toolbar = document.createElement('div');
    toolbar.className = 'ql-text-toolbar';
    const status = document.createElement('span');
    status.className = 'ql-text-status';
    status.textContent = `文件较大（${formatSize(preview.meta?.size)}），仅预览前 128 KB（约 ${preview.lineCount} 行）`;
    toolbar.appendChild(status);
    toolbar.appendChild(wrapBtn);
    toolbar.appendChild(findGroup);
    if (hasTextContent) toolbar.appendChild(makeCopyBtn());
    container.appendChild(toolbar);
  } else if (hasTextContent) {
    const toolbar = document.createElement('div');
    toolbar.className = 'ql-text-toolbar';
    if (typeof preview.lineCount === 'number' && preview.lineCount > 0) {
      const status = document.createElement('span');
      status.className = 'ql-text-status';
      status.textContent = `共 ${preview.lineCount} 行`;
      toolbar.appendChild(status);
    }
    toolbar.appendChild(wrapBtn);
    toolbar.appendChild(findGroup);
    toolbar.appendChild(makeCopyBtn());
    container.appendChild(toolbar);
  }
  container.appendChild(pre);
}

function renderQuickLookBody(preview, item, seq, sessionSeq = seq) {
  const meta = preview.meta || {};
  setQuickLookHeader(
    meta.name || meta.path || '快速预览',
    preview.kind === 'directory' ? '文件夹' : (meta.ext || '文件')
  );
  if (el.quickLookDialog) {
    el.quickLookDialog.classList.toggle('is-compact', preview.kind !== 'image' && preview.kind !== 'text');
  }

  el.qlBody.replaceChildren();
  cleanupQuickLookZoomPan();
  let mountedImg = null;
  if (preview.kind === 'image' && preview.dataUrl) {
    const mounted = mountZoomableImage(el.qlBody, {
      src: preview.dataUrl,
      alt: meta.name || '图片预览',
      wrapClass: 'ql-img-wrap ql-content-enter',
    });
    activeQuickLookZoomPan = mounted.controller;
    mountedImg = mounted.img;
  } else if (preview.kind === 'text') {
    renderQuickLookText(el.qlBody, preview, item, seq, { sessionSeq });
  } else {
    const info = document.createElement('div');
    info.className = 'ql-placeholder ql-content-enter';
    info.textContent = preview.kind === 'directory'
      ? `文件夹${typeof preview.childCount === 'number' ? ` · 包含 ${preview.childCount} 个直接子项` : ''}`
      : (preview.reason || '此类型文件暂不支持内置预览，可使用系统默认程序打开');
    el.qlBody.appendChild(info);
  }

  const extraParts = preview.width && preview.height ? [`${preview.width}×${preview.height}`] : [];
  renderQuickLookMeta(meta, extraParts);
  if (mountedImg) {
    const needsMetaDims = preview.width == null || preview.height == null;
    const applyImageLoadState = () => {
      if (sessionSeq !== quickLookSessionSeq || state.quickLookItem !== item || !isQuickLookActive()) return;
      if (mountedImg.isConnected === false) return;
      const w = Number(mountedImg.naturalWidth);
      const h = Number(mountedImg.naturalHeight);
      if (w > 0 && h > 0) {
        if (needsMetaDims) {
          renderQuickLookMeta(meta, [`${w}×${h}`]);
        }
        const natScale = Math.max(
          w / Math.max(1, mountedImg.clientWidth || 1),
          h / Math.max(1, mountedImg.clientHeight || 1)
        );
        if (Number.isFinite(natScale) && natScale > 0) {
          activeQuickLookZoomPan?.setMaxScale?.(Math.max(4, Math.min(12, natScale)));
        }
      }
    };
    if (mountedImg.complete && mountedImg.naturalWidth > 0 && mountedImg.naturalHeight > 0) {
      applyImageLoadState();
    } else {
      mountedImg.addEventListener('load', applyImageLoadState, { once: true });
    }
  }
  consumeQuickLookDirEnter();
}

function openBrowserItemDefault(item, rowEl) {
  if (item.isDirectory && state.prefs.folderDoubleClick !== 'reveal') {
    loadDirectory(item.path);
  } else {
    actions.reveal(item.path, rowEl);
  }
}

function createBrowserRow(item, isDirMode, { eagerActions = true, isGridView = false, pendingThumbs = null } = {}) {
  const isSelected = state.selectedPaths.has(normalizeUiPath(item.path));
  const isCurrent = Boolean(state.selectedPath && samePath(state.selectedPath, item.path));
  const isRenaming = isDirMode && Boolean(state.renamingPath && samePath(state.renamingPath, item.path));
  const row = document.createElement('div');
  row.className =
    'file-row' +
    (item.isDirectory ? ' is-dir' : '') +
    (isSelected ? ' selected' : '') +
    (isGridView ? ' is-grid-tile' : '');
  if (isCurrent) row.setAttribute('aria-current', 'true');
  row.dataset.path = item.path;
  row.title = `${item.path}\n右键打开快捷菜单 · Space 快速预览`;

  const icon = document.createElement('div');
  icon.className = 'file-icon ui-icon';
  icon.dataset.icon = getIconName(item);
  icon.setAttribute('aria-hidden', 'true');

  if (isGridView) {
    const thumbBox = document.createElement('div');
    thumbBox.className = 'grid-thumb-box';
    thumbBox.appendChild(icon);
    if (isImageFile(item) && !item.isBrokenLink && item.exists !== false) {
      const thumbImg = document.createElement('img');
      thumbImg.className = 'grid-thumb-img';
      thumbImg.setAttribute('alt', '');
      thumbImg.setAttribute('loading', 'lazy');
      const cacheKey = getGridThumbCacheKey(item);
      thumbImg.dataset.thumbKey = cacheKey;
      thumbBox.appendChild(thumbImg);
      const cached = getCachedGridThumb(cacheKey);
      if (cached) {
        thumbImg.dataset.thumbLoaded = '1';
        applyGridThumbImg(thumbImg, cached);
      } else if (Array.isArray(pendingThumbs)) {
        pendingThumbs.push({ img: thumbImg, item });
      }
    }
    row.appendChild(thumbBox);
  } else {
    row.appendChild(icon);
  }

  const main = document.createElement('div');
  main.className = 'file-main';

  const nameLine = document.createElement('div');
  nameLine.className = 'file-name-line';

  if (isRenaming) {
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'inline-rename-input';
    input.value = item.name;
    input.disabled = Boolean(state.renamingSubmitting);
    input.setAttribute('aria-label', `重命名 ${item.name}`);
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('spellcheck', 'false');
    let cancelled = false;
    const finish = (commit, restoreFocus = false) => {
      if (cancelled || state.renamingSubmitting) return;
      if (commit) {
        commitInlineRename(item, input.value, { restoreFocus, inputEl: input });
      } else {
        cancelled = true;
        cancelInlineRename({ restoreFocus });
      }
    };
    input.addEventListener('click', (e) => e.stopPropagation());
    input.addEventListener('dblclick', (e) => e.stopPropagation());
    input.addEventListener('keydown', (e) => {
      if (isImeComposing(e) || state.renamingSubmitting) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        finish(true, true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        finish(false, true);
      }
    });
    input.addEventListener('blur', () => {
      if (state.renamingSubmitting) return;
      finish(false, false);
    });
    nameLine.appendChild(input);
  } else {
    const nameSpan = document.createElement('span');
    nameSpan.className = 'file-name';
    nameSpan.textContent = item.name;
    nameLine.appendChild(nameSpan);
  }

  if (item.isSymlink) {
    const sym = document.createElement('span');
    sym.className = 'tag-pill';
    sym.textContent = item.isBrokenLink ? '失效链接' : '链接';
    nameLine.appendChild(sym);
  }
  main.appendChild(nameLine);

  if (!isDirMode) {
    const sub = document.createElement('div');
    sub.className = 'file-sub';
    const convShort = typeof item.conversationId === 'string' ? item.conversationId.slice(0, 8) : '';
    const relPath = item.relativePath || item.name || '';
    sub.textContent = convShort ? `${convShort} · ${relPath}` : relPath;
    main.appendChild(sub);
  } else if (item.relativePath && item.relativePath !== item.name) {
    const sub = document.createElement('div');
    sub.className = 'file-sub';
    sub.textContent = item.relativePath;
    sub.title = item.relativePath;
    main.appendChild(sub);
  }

  row.appendChild(main);

  const meta = document.createElement('div');
  meta.className = 'file-meta';
  const timeDiv = document.createElement('div');
  timeDiv.textContent = formatTime(item.mtimeMs);
  meta.appendChild(timeDiv);
  if (!item.isDirectory && !item.isBrokenLink) {
    const sizeDiv = document.createElement('div');
    sizeDiv.textContent = formatSize(item.size);
    meta.appendChild(sizeDiv);
  }
  row.appendChild(meta);

  if (!isRenaming && eagerActions) {
    const actionsEl = createItemRowActions({
      item,
      rowEl: row,
      canPreview: rpc.canPreview(),
      actions,
      onQuickLook: (targetItem) => openQuickLook(targetItem, row),
      className: 'row-actions',
    });
    for (const btn of actionsEl.querySelectorAll('button')) {
      btn.tabIndex = -1;
    }
    row.appendChild(actionsEl);
    row.dataset.hasRowActions = '1';
  }

  return row;
}

function renderList() {
  ctxMenu.close();
  const container = el.listContainer;
  const prevScrollTop = typeof container.scrollTop === 'number' ? container.scrollTop : 0;
  const listFocusSnapshot = captureListFocus(container, '.file-row');

  const isDirMode = state.mode === 'directory';
  const isGridView = isDirMode && state.prefs.browserViewMode === 'grid';
  container.classList.toggle('is-grid-view', isGridView);
  const items = getCurrentItems();

  const countScope = `${state.mode}:${isDirMode ? normalizeUiPath(state.currentPath) : 'artifacts'}`;
  if (isDirMode) {
    const recPrefix = state.lastSearchRecursive ? '含子目录 · ' : '';
    const timeoutSuffix = state.lastSearchTimedOut ? '（已达 2s 上限）' : '';
    el.countText.textContent = state.truncated
      ? `${recPrefix}显示前 ${items.length} / ${state.totalCount} 项${timeoutSuffix}`
      : `${recPrefix}${items.length} 项${timeoutSuffix}`;
  } else {
    el.countText.textContent = `${items.length} 个最近产出`;
  }
  if (lastListCountScope === countScope && lastListCountValue !== null && lastListCountValue !== items.length) {
    pulseCount(el.countText, items.length - lastListCountValue);
  }
  lastListCountScope = countScope;
  lastListCountValue = items.length;

  renderBatchBar();
  updateHintStrip();

  if (!items || items.length === 0) {
    resetBrowserListIndex();
    container.classList.remove('is-multi-select');
    const emptyActions = [];
    let msg;
    let emptyIcon = 'folder';
    if (state.query) {
      msg = `没有匹配「${state.query}」的文件`;
      emptyIcon = 'search';
      emptyActions.push({
        label: '清除筛选',
        className: 'pill-btn',
        onClick: () => {
          clearSearchState();
          if (state.mode === 'directory') {
            loadDirectory(state.currentPath, { recordHistory: false, preserveQuery: true });
          } else {
            loadArtifacts();
          }
          focusIfAvailable(el.searchInput);
        },
      });
      if (isDirMode && !state.recursiveSearch) {
        emptyActions.push({
          label: '含子目录重试',
          className: 'pill-btn primary',
          onClick: () => {
            state.recursiveSearch = true;
            el.btnRecursive.setAttribute('aria-pressed', 'true');
            syncSearchPlaceholder();
            loadDirectory(state.currentPath, { recordHistory: false, preserveQuery: true });
          },
        });
      }
    } else if (isDirMode) {
      msg = state.prefs.showHidden
        ? '当前目录为空'
        : '当前目录为空，或包含隐藏文件';
      if (!state.prefs.showHidden) {
        emptyActions.push({
          label: '显示隐藏文件',
          className: 'pill-btn',
          onClick: () => {
            el.chkHidden.checked = true;
            el.chkHidden.dispatchEvent(new Event('change'));
          },
        });
      }
    } else {
      msg = '暂未发现近期产出文件';
      emptyIcon = 'file';
    }
    setEmptyMessage(container, msg, 'empty-state', emptyActions, { icon: emptyIcon });
    if (listFocusSnapshot && !isAnyModalOpen() && isFocusLost()) {
      focusIfAvailable(container);
    }
    return;
  }

  resetBrowserListIndex();
  isLazyRowActionsMode = items.length > LAZY_ROW_ACTIONS_THRESHOLD;
  const currentKey = state.selectedPath ? normalizeUiPath(state.selectedPath) : null;
  const pendingThumbs = isGridView ? [] : null;
  const frag = document.createDocumentFragment();
  for (const item of items) {
    const key = normalizeUiPath(item.path);
    itemByKey.set(key, item);
    const row = createBrowserRow(item, isDirMode, {
      eagerActions: !isLazyRowActionsMode,
      isGridView,
      pendingThumbs,
    });
    rowByKey.set(key, row);
    if (state.selectedPaths.has(key)) renderedSelectedKeys.add(key);
    if (currentKey && key === currentKey) renderedCurrentKey = key;
    frag.appendChild(row);
  }
  container.replaceChildren(frag);
  container.classList.toggle('is-multi-select', state.selectedPaths.size > 1);
  syncRowActionsTabindex();
  container.scrollTop = prevScrollTop;

  if (isGridView && pendingThumbs && pendingThumbs.length > 0) {
    const gen = gridThumbGen;
    const IO = typeof IntersectionObserver !== 'undefined'
      ? IntersectionObserver
      : typeof window !== 'undefined' ? window.IntersectionObserver : undefined;
    if (typeof IO === 'function') {
      const targetMap = new Map();
      gridThumbTargetMap = targetMap;
      gridThumbObserver = new IO((entries) => {
        if (gen !== gridThumbGen) return;
        for (const entry of entries) {
          if (!entry || !entry.isIntersecting) continue;
          const rec = targetMap.get(entry.target);
          if (!rec) continue;
          targetMap.delete(entry.target);
          gridThumbObserver?.unobserve?.(entry.target);
          requestGridThumb(rec.img, rec.item, gen);
        }
      }, { root: container, rootMargin: '120px' });
      for (const rec of pendingThumbs) {
        targetMap.set(rec.img, rec);
        gridThumbObserver.observe(rec.img);
      }
    } else {
      for (const rec of pendingThumbs.slice(0, GRID_THUMB_FALLBACK_LIMIT)) {
        requestGridThumb(rec.img, rec.item, gen);
      }
    }
  }

  if (listFocusSnapshot && !state.renamingPath && !isAnyModalOpen()) {
    restoreListFocus(container, listFocusSnapshot, {
      rowSelector: '.file-row',
      actionSelector: '.row-actions button',
      findRow: (_root, _selector, targetPath) => getBrowserRowByPath(targetPath),
      getActionCandidates: (row, buttonSelector, preferredAction) => {
        ensureRowActions(row);
        return getRowActionFocusCandidates(row, buttonSelector, preferredAction);
      },
    });
  }
}

function renderAll() {
  renderTabsAndToolbar();
  renderRoots();
  if (state.mode === 'directory') {
    renderBreadcrumbs();
  }
  renderList();
}
