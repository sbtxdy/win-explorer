function allShareParentDir(items) {
  if (!Array.isArray(items) || items.length < 2) return false;
  const firstParent = normalizeUiPath(getParentDirPath(items[0]?.path));
  if (!firstParent) return false;
  return items.every((it) => normalizeUiPath(getParentDirPath(it?.path)) === firstParent);
}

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
        label: `引用已选 ${selected.length} 项到对话`,
        icon: 'quote',
        action: () => actions.attachManyToContext(selected, '文件浏览器'),
      });
    }
    if (existing.length > 0) {
      if (existing.length > 1 && allShareParentDir(existing) && typeof actions.revealMany === 'function') {
        entries.push({
          label: '在资源管理器中定位',
          icon: 'locate',
          action: () => actions.revealMany(existing, rowEl),
        });
      }
      entries.push({
        label: `复制已选 ${existing.length} 个文件`,
        icon: 'copy',
        hint: 'Ctrl+Shift+C',
        action: () => {
          clearCutVisualState();
          actions.copyFiles(existing.map((it) => it.path));
        },
      });
      if (isDirMode) {
        entries.push({
          label: `剪切已选 ${existing.length} 项`,
          icon: 'cut',
          hint: 'Ctrl+X',
          action: () => cutBrowserItems(existing),
        });
      }
      entries.push({
        label: `打包已选 ${existing.length} 项为 ZIP`,
        icon: 'archive',
        action: () => compressBrowserItemsToZip(existing),
      });
      entries.push({
        label: '打包为 ZIP 并复制到剪贴板',
        icon: 'archive',
        action: () => compressBrowserItemsToZip(existing, { copyToClipboard: true }),
      });
      const compareTargets = existing.filter((it) => !it.isDirectory);
      if (selected.length === 2 && compareTargets.length === 2) {
        entries.push({
          label: '对比这两个文件',
          icon: 'code',
          action: () => actions.compareFiles(compareTargets[0], compareTargets[1]),
        });
      }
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
  const entries = buildItemContextMenu({
    item,
    rowEl,
    mode: 'browser',
    canPreview: rpc.canPreview(),
    canAttach: Boolean(caps && caps.updateModelContext),
    canStartNewChat: Boolean(caps && caps.message),
    isPinned: pinned,
    actions,
    onEnterDir: (dirItem) => loadDirectory(dirItem.path),
    onTogglePin: (dirPath) => togglePinPath(dirPath),
    onQuickLook: (targetItem) => openQuickLook(targetItem, rowEl, { forceModal: true }),
    onRename: isDirMode ? (targetItem) => startInlineRename(targetItem) : null,
    onTrash: isDirMode ? (targetItem) => openTrashConfirmDialog([targetItem]) : null,
    onCut: isDirMode ? (targetItem) => cutBrowserItems([targetItem]) : null,
    onZip: (targetItem) => compressBrowserItemsToZip([targetItem]),
    onCopyFile: (targetItem, rEl) => {
      Promise.resolve(actions.copyFile(targetItem, rEl)).then((ok) => {
        if (ok) clearCutVisualState();
      });
    },
  });
  if (isCopyablePixelImage(item) && item.exists !== false && !item.isBrokenLink && typeof actions.copyImagePixels === 'function') {
    const copyFileIdx = entries.findIndex((entry) => entry && entry.label === '复制文件');
    const imgEntry = {
      label: '复制图片',
      icon: 'image',
      action: () => actions.copyImagePixels(item, rowEl),
    };
    if (copyFileIdx >= 0) {
      entries.splice(copyFileIdx + 1, 0, imgEntry);
    } else {
      entries.push(imgEntry);
    }
  }
  ctxMenu.open(clientX, clientY, compactMenuSeparators(entries), options);
}

function openBreadcrumbContextMenu(crumb, btnEl, clientX, clientY, options = {}) {
  if (!crumb || !crumb.path) return;
  const dirItem = {
    name: crumb.name || getBrowserBaseName(crumb.path) || crumb.path,
    path: crumb.path,
    isDirectory: true,
    exists: true,
  };
  const isPinned = isPinnedPath(crumb.path);
  const caps = rpc.getHostCapabilities();
  const entries = [
    {
      label: '打开文件夹',
      icon: 'folder',
      action: () => actions.openFolder(crumb.path, btnEl),
    },
    {
      label: '在此打开终端',
      icon: 'terminal',
      action: () => actions.openTerminal(crumb.path, btnEl),
    },
    {
      label: '在资源管理器中定位',
      icon: 'locate',
      action: () => actions.reveal(crumb.path, btnEl),
    },
    { type: 'sep' },
    {
      label: '复制完整路径',
      icon: 'copy',
      action: () => actions.copyText(crumb.path, '已复制完整路径'),
    },
    {
      label: isPinned ? '取消收藏此目录' : '收藏到快捷栏',
      icon: isPinned ? 'star-outline' : 'star',
      action: () => togglePinPath(crumb.path),
    },
    { type: 'sep' },
    {
      label: '查看属性',
      icon: 'settings',
      action: () => actions.showProperties(dirItem, btnEl),
    },
  ];
  if (caps && caps.message && typeof actions.startNewConversation === 'function') {
    entries.push({ type: 'sep' });
    entries.push({
      label: '新开对话分析此目录',
      icon: 'chat',
      hint: '后台会话',
      action: () => actions.startNewConversation(dirItem, btnEl, '文件浏览器'),
    });
  }
  ctxMenu.open(clientX, clientY, compactMenuSeparators(entries), options);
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
  const trimmedQuery = typeof state.query === 'string' ? state.query.trim() : '';
  let text = '';
  if (selCount >= 2) {
    text = isDirMode ? 'Delete 回收站 · Esc 取消选择' : 'Esc 取消选择';
  } else if (selCount === 1) {
    text = isDirMode ? 'Space 预览 · F2 重命名 · Delete 回收站' : 'Space 预览 · 双击定位';
  } else if (trimmedQuery) {
    if (isDirMode && state.lastSearchTimedOut) {
      text = '递归搜索已达 2s 上限，结果可能不完整';
    } else if (isDirMode && state.lastSearchTruncated) {
      text = '搜索结果已达上限，请缩小关键词';
    } else if (isDirMode && state.lastSearchRecursive) {
      text = `含子目录筛选「${trimmedQuery}」`;
    } else {
      text = `筛选「${trimmedQuery}」`;
    }
  }
  el.hintText.textContent = text;
  el.hintText.style.display = text ? '' : 'none';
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

function syncArtifactsBar() {
  if (!el.artifactsBar) return;
  const isArtifacts = state.mode !== 'directory';
  el.artifactsBar.style.display = isArtifacts ? 'flex' : 'none';
  if (!isArtifacts) return;
  const all = Array.isArray(state.artifacts) ? state.artifacts : [];
  const counts = { all: all.length, doc: 0, image: 0, html: 0, scratch: 0 };
  for (const item of all) {
    const cat = getArtifactCategoryOfItem(item);
    if (cat in counts) counts[cat] += 1;
  }
  const labels = { all: '全部', doc: '文档', image: '图片', html: 'HTML', scratch: 'Scratch' };
  if (el.artifactsCats) {
    for (const btn of el.artifactsCats.querySelectorAll('[data-artifact-cat]')) {
      const cat = btn.dataset.artifactCat || 'all';
      const active = state.artifactCategory === cat;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
      const c = counts[cat] || 0;
      btn.textContent = c > 0 ? `${labels[cat] || cat} ${c}` : (labels[cat] || cat);
    }
  }
  if (el.btnArtifactsGroup) {
    const grouped = Boolean(state.artifactGroupByConv);
    el.btnArtifactsGroup.classList.toggle('active', grouped);
    el.btnArtifactsGroup.setAttribute('aria-pressed', String(grouped));
  }
}

function renderTabsAndToolbar() {
  const isDirMode = state.mode === 'directory';
  const pathRowWasVisible = el.pathRow.style.display !== 'none';
  const motion = window.WinExplorerMotion;
  const flipToolbar =
    Boolean(state.hasPayload && motion && pathRowWasVisible !== isDirMode);
  const toolbarTargets = [el.hintStrip, el.browserWorkspace || el.listContainer].filter(Boolean);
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
  if (el.btnNewFile) el.btnNewFile.style.display = isDirMode ? 'inline-flex' : 'none';
  el.btnNewFolder.style.display = isDirMode ? 'inline-flex' : 'none';
  if (el.btnPaste) el.btnPaste.style.display = isDirMode ? 'inline-flex' : 'none';
  el.btnOpenCurrent.style.display = isDirMode ? 'inline-flex' : 'none';
  if (el.wrapHidden) el.wrapHidden.style.display = isDirMode ? 'inline-flex' : 'none';
  if (el.wrapFolderDbl) el.wrapFolderDbl.style.display = isDirMode ? 'inline-flex' : 'none';
  el.wrapInternal.style.display = isDirMode ? 'none' : 'inline-flex';
  syncArtifactsBar();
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
    ? `${root.path} · 已失效（点击或右键可移除收藏）`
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

  const notifyInvalidRoot = (cur) => {
    showToast(`收藏目录已失效：${cur.label || cur.path}`, true, {
      actionLabel: '移除收藏',
      onAction: () => unpinExplicitPath(cur.path),
    });
  };
  btn.addEventListener('click', () => {
    const cur = liveRoot();
    if (cur.category === 'pinned-invalid') {
      notifyInvalidRoot(cur);
      return;
    }
    loadDirectory(cur.path);
  });
  btn.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const cur = liveRoot();
    if (cur.category !== 'pinned-invalid') return;
    e.preventDefault();
    e.stopPropagation();
    notifyInvalidRoot(cur);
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
  renderPathSuggestions();
}

const MAX_PATH_SUGGESTIONS = 40;

function renderPathSuggestions() {
  if (!el.pathSuggestions) return;
  const candidates = [];
  const seen = new Set();
  const pushDir = (rawPath) => {
    if (candidates.length >= MAX_PATH_SUGGESTIONS) return;
    if (typeof rawPath !== 'string') return;
    const trimmed = rawPath.trim();
    if (!trimmed) return;
    const key = normalizeUiPath(trimmed);
    if (!key || seen.has(key)) return;
    seen.add(key);
    candidates.push(trimmed);
  };

  if (Array.isArray(state.entries)) {
    for (const entry of state.entries) {
      if (entry && entry.isDirectory && entry.exists !== false && !entry.isBrokenLink && entry.path) {
        pushDir(entry.path);
      }
    }
  }
  if (Array.isArray(state.roots)) {
    for (const root of state.roots) {
      if (root && root.category !== 'pinned-invalid' && root.path) {
        pushDir(root.path);
      }
    }
  }
  if (Array.isArray(state.prefs.pinnedPaths)) {
    for (const p of state.prefs.pinnedPaths) {
      pushDir(p);
    }
  }
  if (Array.isArray(state.prefs.recentDirs)) {
    for (const p of state.prefs.recentDirs) {
      pushDir(p);
    }
  }
  if (Array.isArray(state.recentDirs)) {
    for (const p of state.recentDirs) {
      pushDir(p);
    }
  }
  if (Array.isArray(state.history)) {
    for (let i = state.history.length - 1; i >= 0; i -= 1) {
      pushDir(state.history[i]);
    }
  }

  const frag = document.createDocumentFragment();
  for (const dirPath of candidates) {
    const opt = document.createElement('option');
    opt.value = dirPath;
    frag.appendChild(opt);
  }
  el.pathSuggestions.replaceChildren(frag);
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
  renderPathSuggestions();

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
    btn.dataset.path = crumb.path;
    btn.dataset.name = crumb.name;
    if (isLast) {
      btn.setAttribute('aria-current', 'page');
    }
    btn.textContent = crumb.name;
    btn.title = crumb.path;
    btn.addEventListener('click', () => loadDirectory(crumb.path));
    btn.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openBreadcrumbContextMenu(crumb, btn, e.clientX, e.clientY);
    });
    el.breadcrumbs.appendChild(btn);
  });

  el.breadcrumbs.scrollLeft = el.breadcrumbs.scrollWidth;
}

function getAllBatchButtons() {
  return [
    el.btnBatchAttach,
    el.btnBatchCopyFiles,
    el.btnBatchTrash,
    el.btnBatchMore,
    el.btnBatchClear,
  ].filter(Boolean);
}

function getAllBatchMenuItems() {
  return [
    el.btnBatchChat,
    el.btnBatchCut,
    el.btnBatchZip,
    el.btnBatchZipCopy,
    el.btnBatchReveal,
    el.btnBatchCompare,
    el.btnBatchCopyPaths,
    el.btnBatchSelectAll,
  ].filter(Boolean);
}

function getVisibleBatchMenuItems() {
  return getAllBatchMenuItems().filter((b) => b.style.display !== 'none' && !b.disabled);
}

function isBatchMoreMenuOpen() {
  const menu = el.batchMoreMenu;
  if (!menu) return false;
  if (menu.classList.contains('open')) return true;
  if (typeof menu.matches === 'function') {
    try {
      return menu.matches(':popover-open');
    } catch {
      return false;
    }
  }
  return false;
}

function syncBatchMoreExpanded(open) {
  const isOpen = Boolean(open);
  if (el.btnBatchMore) {
    el.btnBatchMore.setAttribute('aria-expanded', String(isOpen));
    el.btnBatchMore.classList.toggle('active', isOpen);
  }
}

function positionBatchMoreMenuFallback() {
  const menu = el.batchMoreMenu;
  const trigger = el.btnBatchMore;
  if (!menu || !trigger || typeof trigger.getBoundingClientRect !== 'function') return;
  const supportsAnchor =
    typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('inset-block-end: anchor(top)');
  if (supportsAnchor && typeof menu.showPopover === 'function') {
    delete menu.dataset.placement;
    return;
  }
  const rect = trigger.getBoundingClientRect();
  const barRect = el.batchBar && typeof el.batchBar.getBoundingClientRect === 'function' ? el.batchBar.getBoundingClientRect() : null;
  const anchorTop = barRect && barRect.top > 0 ? Math.min(rect.top, barRect.top) : rect.top;
  const vw = window.innerWidth || (el.app && el.app.clientWidth) || 640;
  const vh = window.innerHeight || (el.app && el.app.clientHeight) || 480;
  const menuW = Math.min(220, Math.max(168, menu.offsetWidth || 184));
  const menuH = Math.max(120, menu.offsetHeight || 220);
  const left = Math.max(8, Math.min(vw - menuW - 8, (rect.right || rect.left + rect.width) - menuW));
  const topAbove = anchorTop - menuH - 6;
  const flippedDown = topAbove < 8;
  const top = !flippedDown ? topAbove : Math.max(8, Math.min(vh - menuH - 8, rect.bottom + 6));
  menu.dataset.placement = flippedDown ? 'bottom' : 'top';
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
}

function openBatchMoreMenu({ focusFirst = false, focusLast = false } = {}) {
  const menu = el.batchMoreMenu;
  if (!menu || isBatchMoreMenuOpen()) return false;
  ctxMenu.close();
  batchMoreCloseSeq += 1;
  if (typeof cancelBatchMoreWait === 'function') {
    cancelBatchMoreWait();
    cancelBatchMoreWait = null;
  }
  let openedNative = false;
  if (typeof menu.showPopover === 'function') {
    try {
      menu.showPopover();
      openedNative = true;
    } catch {
      openedNative = false;
    }
  }
  if (!openedNative) {
    menu.classList.add('open');
  }
  positionBatchMoreMenuFallback();
  syncBatchMoreExpanded(true);
  if (focusFirst || focusLast) {
    const items = getVisibleBatchMenuItems();
    const target = focusLast ? items[items.length - 1] : items[0];
    if (target && typeof target.focus === 'function') {
      target.focus({ preventScroll: true });
    }
  }
  return true;
}

function closeBatchMoreMenu({ restoreFocus = false, immediate = false } = {}) {
  const menu = el.batchMoreMenu;
  if (!menu) return false;
  const wasOpen = isBatchMoreMenuOpen();
  const focusWasInside = Boolean(document.activeElement && menu.contains(document.activeElement));
  const seq = ++batchMoreCloseSeq;
  if (typeof cancelBatchMoreWait === 'function') {
    cancelBatchMoreWait();
    cancelBatchMoreWait = null;
  }
  if (typeof menu.hidePopover === 'function') {
    try {
      if (typeof menu.matches !== 'function' || menu.matches(':popover-open')) {
        menu.hidePopover();
      }
    } catch {
      // Ignore hidePopover errors when already closed or detached.
    }
  }
  menu.classList.remove('open');
  syncBatchMoreExpanded(false);
  const resetPlacement = () => {
    cancelBatchMoreWait = null;
    menu.style.left = '';
    menu.style.top = '';
    delete menu.dataset.placement;
  };
  const motion = window.WinExplorerMotion;
  if (motion && typeof motion.onExitAnimationsSettled === 'function') {
    cancelBatchMoreWait = motion.onExitAnimationsSettled(menu, {
      immediate: immediate || !wasOpen,
      maxWaitMs: (motion.MOTION_DURATIONS?.exitFast || 115) + 60,
      isStillValid: () => !isBatchMoreMenuOpen() && seq === batchMoreCloseSeq,
      onSettled: resetPlacement,
    });
  } else {
    resetPlacement();
  }
  if (wasOpen && (restoreFocus || focusWasInside) && el.batchBar.style.display !== 'none') {
    focusIfAvailable(el.btnBatchMore);
  }
  return wasOpen;
}

function toggleBatchMoreMenu({ focusFirst = false } = {}) {
  if (isBatchMoreMenuOpen()) {
    closeBatchMoreMenu({ restoreFocus: true });
    return false;
  }
  return openBatchMoreMenu({ focusFirst });
}

function syncBatchBarOffset() {
  const targets = [el.app, document.body].filter(
    (node) => node && node.style && typeof node.style.setProperty === 'function'
  );
  if (!targets.length) return;
  const open = Boolean(el.batchBar && el.batchBar.classList.contains('is-open') && el.batchBar.style.display !== 'none');
  if (!open) {
    for (const node of targets) node.style.removeProperty('--batch-bar-offset');
    return;
  }
  const barH = typeof el.batchBar.offsetHeight === 'number' && el.batchBar.offsetHeight > 0
    ? Math.ceil(el.batchBar.offsetHeight)
    : 0;
  const offset = barH > 0 ? barH + 24 : 72;
  for (const node of targets) node.style.setProperty('--batch-bar-offset', `${offset}px`);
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
  if (!show) {
    closeBatchMoreMenu();
  }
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
    syncBatchBarOffset();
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
  const nextChat = Boolean(caps && caps.message && existing.length > 0) ? 'inline-flex' : 'none';
  const nextCopyFiles = existing.length > 0 ? 'inline-flex' : 'none';
  const nextCut = state.mode === 'directory' && existing.length > 0 ? 'inline-flex' : 'none';
  const nextZip = existing.length > 0 ? 'inline-flex' : 'none';
  const nextZipCopy = existing.length > 0 ? 'inline-flex' : 'none';
  const nextReveal = existing.length > 1 && allShareParentDir(existing) ? 'inline-flex' : 'none';
  const compareFiles = existing.filter((it) => !it.isDirectory);
  const nextCompare = selected.length === 2 && compareFiles.length === 2 ? 'inline-flex' : 'none';
  const nextTrash = state.mode === 'directory' ? 'inline-flex' : 'none';
  const layoutChanged =
    !wasVisible ||
    el.btnBatchAttach.style.display !== nextAttach ||
    el.btnBatchCopyFiles.style.display !== nextCopyFiles ||
    el.btnBatchTrash.style.display !== nextTrash;
  const trashBlocked = state.mode === 'directory' ? getTrashBlockReason(selected.map((it) => it.path)) : null;
  el.btnBatchAttach.style.display = nextAttach;
  if (el.btnBatchChat) el.btnBatchChat.style.display = nextChat;
  el.btnBatchCopyFiles.style.display = nextCopyFiles;
  if (el.btnBatchCut) el.btnBatchCut.style.display = nextCut;
  if (el.btnBatchZip) {
    el.btnBatchZip.style.display = nextZip;
    if (state.zipBusy) el.btnBatchZip.setAttribute('aria-disabled', 'true');
    else el.btnBatchZip.removeAttribute('aria-disabled');
  }
  if (el.btnBatchZipCopy) {
    el.btnBatchZipCopy.style.display = nextZipCopy;
    if (state.zipBusy) el.btnBatchZipCopy.setAttribute('aria-disabled', 'true');
    else el.btnBatchZipCopy.removeAttribute('aria-disabled');
  }
  if (el.btnBatchReveal) el.btnBatchReveal.style.display = nextReveal;
  if (el.btnBatchCompare) el.btnBatchCompare.style.display = nextCompare;
  el.btnBatchTrash.style.display = nextTrash;
  el.btnBatchTrash.disabled = Boolean(trashBlocked);
  el.btnBatchTrash.title = trashBlocked || '将已选项目移入 Windows 回收站 (Delete)';
  syncBatchToolbarTabindex();
  syncBatchBarOffset();
  if (layoutChanged) reportBrowserSize();
}

const MAX_QL_FIND_MARKS = 1000;
const MAX_QL_LINENUM_LINES = 5000;
const QL_TEXT_LINE_SPLIT_RE = /\r\n|\r|\n/;

const QL_SYNTAX_MAX_CHARS = 65536;
const QL_SYNTAX_EXT_GROUPS = {
  js: new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx']),
  json: new Set(['.json', '.jsonc']),
  py: new Set(['.py', '.pyw']),
  rust: new Set(['.rs']),
  go: new Set(['.go']),
  c: new Set(['.c', '.h', '.cpp', '.cc', '.hpp', '.cs', '.java']),
  sh: new Set(['.sh', '.bash', '.zsh', '.ps1', '.psm1', '.yaml', '.yml', '.toml']),
  css: new Set(['.css', '.scss', '.less']),
  sql: new Set(['.sql']),
};

const QL_SYNTAX_KEYWORDS = {
  js: new Set(['async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'delete', 'do', 'else', 'export', 'extends', 'false', 'finally', 'for', 'from', 'function', 'if', 'import', 'in', 'instanceof', 'let', 'new', 'null', 'of', 'return', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'undefined', 'var', 'void', 'while', 'yield', 'interface', 'type', 'enum']),
  json: new Set(['true', 'false', 'null']),
  py: new Set(['and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'False', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'None', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'True', 'try', 'while', 'with', 'yield']),
  rust: new Set(['as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else', 'enum', 'extern', 'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod', 'move', 'mut', 'pub', 'ref', 'return', 'self', 'Self', 'static', 'struct', 'super', 'trait', 'true', 'type', 'unsafe', 'use', 'where', 'while']),
  go: new Set(['break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else', 'fallthrough', 'false', 'for', 'func', 'go', 'goto', 'if', 'import', 'interface', 'map', 'nil', 'package', 'range', 'return', 'select', 'struct', 'switch', 'true', 'type', 'var']),
  c: new Set(['auto', 'bool', 'break', 'case', 'catch', 'char', 'class', 'const', 'continue', 'default', 'delete', 'do', 'double', 'else', 'enum', 'explicit', 'export', 'extern', 'false', 'final', 'float', 'for', 'goto', 'if', 'import', 'inline', 'int', 'interface', 'long', 'namespace', 'new', 'null', 'nullptr', 'override', 'private', 'protected', 'public', 'return', 'short', 'signed', 'sizeof', 'static', 'struct', 'switch', 'template', 'this', 'throw', 'true', 'try', 'typedef', 'typename', 'unsigned', 'using', 'virtual', 'void', 'volatile', 'while']),
  sh: new Set(['if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'until', 'case', 'esac', 'function', 'return', 'local', 'export', 'true', 'false', 'null', 'param', 'foreach', 'switch', 'try', 'catch', 'finally', 'throw']),
  css: new Set(['import', 'media', 'supports', 'keyframes', 'layer', 'property', 'container', 'from', 'to', 'important', 'not', 'and', 'or']),
  sql: new Set(['SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE', 'TABLE', 'DROP', 'ALTER', 'INDEX', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'ON', 'AS', 'ORDER', 'BY', 'GROUP', 'HAVING', 'LIMIT', 'OFFSET', 'AND', 'OR', 'NOT', 'NULL', 'TRUE', 'FALSE', 'DISTINCT', 'UNION', 'ALL', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'select', 'from', 'where', 'insert', 'into', 'values', 'update', 'set', 'delete', 'create', 'table', 'join', 'on', 'as', 'order', 'by', 'group', 'limit', 'and', 'or', 'not', 'null', 'true', 'false']),
};

function detectSyntaxLang(item) {
  const ext = String(item?.ext || '').toLowerCase() || (typeof item?.name === 'string' && item.name.includes('.') ? `.${item.name.split('.').pop().toLowerCase()}` : '');
  if (!ext) return null;
  for (const [lang, set] of Object.entries(QL_SYNTAX_EXT_GROUPS)) {
    if (set.has(ext)) return lang;
  }
  return null;
}

function tokenizeLineRanges(text, lang, commentStyle) {
  const buckets = { comment: [], string: [], keyword: [], number: [], prop: [] };
  const kwSet = QL_SYNTAX_KEYWORDS[lang] || QL_SYNTAX_KEYWORDS.js;
  const hashComment = commentStyle === 'hash';
  const sqlComment = commentStyle === 'sql';
  const re = hashComment
    ? /(#[^\r\n]*)|("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*')|(\b0x[0-9a-fA-F]+\b|\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_][A-Za-z0-9_-]*\b)(?=\s*:)|(\b[A-Za-z_][A-Za-z0-9_]*\b)/g
    : sqlComment
      ? /(--[^\r\n]*|\/\*[\s\S]*?\*\/)|('(?:''|[^'\r\n])*'|"(?:\\.|[^"\\\r\n])*")|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_][A-Za-z0-9_]*\b)/g
      : /(\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|`(?:\\.|[^`\\\r\n])*`)|(\b0x[0-9a-fA-F]+\b|\b\d+(?:\.\d+)?\b)|("(?:\\.|[^"\\\r\n])*"|\b[A-Za-z_$][A-Za-z0-9_$-]*\b)(?=\s*:)|(\b[A-Za-z_$][A-Za-z0-9_$]*\b)/g;

  let m;
  let tokenCount = 0;
  while ((m = re.exec(text)) !== null) {
    if (++tokenCount > 4000) break;
    const start = m.index;
    const end = start + m[0].length;
    if (m[1]) {
      buckets.comment.push([start, end]);
    } else if (m[2]) {
      if (lang === 'json' && /^\s*:/.test(text.slice(end, end + 8))) {
        buckets.prop.push([start, end]);
      } else {
        buckets.string.push([start, end]);
      }
    } else if (m[3]) {
      buckets.number.push([start, end]);
    } else if (!sqlComment && m[4]) {
      if (kwSet.has(m[4])) buckets.keyword.push([start, end]);
      else buckets.prop.push([start, end]);
    } else {
      const word = sqlComment ? m[4] : m[5];
      if (word && kwSet.has(word)) {
        buckets.keyword.push([start, end]);
      }
    }
  }
  return buckets;
}

function applyQuickLookSyntaxHighlights(codeEl, rawText, item) {
  clearQuickLookSyntaxHighlights();
  if (
    typeof CSS === 'undefined' ||
    !CSS ||
    !CSS.highlights ||
    typeof Highlight !== 'function' ||
    typeof Range !== 'function' ||
    !codeEl ||
    !rawText ||
    rawText.length > QL_SYNTAX_MAX_CHARS
  ) {
    return;
  }
  const lang = detectSyntaxLang(item);
  if (!lang) return;
  const commentStyle = lang === 'py' || lang === 'sh' ? 'hash' : lang === 'sql' ? 'sql' : 'c';
  const rangeBuckets = {
    comment: [],
    string: [],
    keyword: [],
    number: [],
    prop: [],
  };

  const pushRangesForTextNode = (textNode) => {
    const val = textNode?.nodeValue;
    if (!val) return;
    const tok = tokenizeLineRanges(val, lang, commentStyle);
    for (const kind of Object.keys(rangeBuckets)) {
      for (const [s, e] of tok[kind]) {
        if (s >= 0 && e <= val.length && s < e) {
          const r = new Range();
          r.setStart(textNode, s);
          r.setEnd(textNode, e);
          rangeBuckets[kind].push(r);
        }
      }
    }
  };

  const lineEls = codeEl.querySelectorAll ? Array.from(codeEl.querySelectorAll('.ql-code-line')) : [];
  if (lineEls.length > 0) {
    for (const lineEl of lineEls) {
      for (const child of Array.from(lineEl.childNodes || [])) {
        if (child.nodeType === 3) pushRangesForTextNode(child);
      }
    }
  } else {
    for (const child of Array.from(codeEl.childNodes || [])) {
      if (child.nodeType === 3) pushRangesForTextNode(child);
    }
  }

  for (const kind of Object.keys(rangeBuckets)) {
    const ranges = rangeBuckets[kind];
    if (ranges.length > 0) {
      try {
        CSS.highlights.set(`ql-hl-${kind}`, new Highlight(...ranges));
      } catch {
        // Ignore highlight registration errors in synthetic environments.
      }
    }
  }
}

function renderQuickLookText(
  container,
  preview,
  item,
  seq,
  {
    forcePlain = false,
    sessionSeq = seq,
    requestedEncoding = 'auto',
    initialMode = null,
    onReload = null,
    onAppendChunk = null,
  } = {}
) {
  const triggerReload = (opts) => {
    if (typeof onReload === 'function') {
      onReload(opts);
    } else {
      reloadQuickLookText(item, opts, sessionSeq);
    }
  };
  const isTailMode = preview.mode === 'tail';
  if (!forcePlain && !isTailMode) {
    const docOpts = { requestedEncoding, initialMode: initialMode || 'render' };
    if (isMarkdownQuickLookItem(item)) {
      renderMarkdownQuickLook(container, preview, item, seq, sessionSeq, docOpts);
      return null;
    }
    if (
      typeof renderStructuredQuickLook === 'function' &&
      renderStructuredQuickLook(container, preview, item, seq, sessionSeq, docOpts)
    ) {
      return null;
    }
  }
  let rawText = typeof preview.text === 'string' ? preview.text : '';
  const pre = document.createElement('pre');
  pre.className = 'ql-code ql-content-enter';
  const code = document.createElement('code');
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

  const lineNumBtn = document.createElement('button');
  lineNumBtn.type = 'button';
  lineNumBtn.className = 'pill-btn toggle-btn ql-linenum-btn';
  lineNumBtn.textContent = '行号';
  lineNumBtn.setAttribute('aria-pressed', String(Boolean(state.qlShowLineNumbers)));
  lineNumBtn.classList.toggle('active', Boolean(state.qlShowLineNumbers));
  lineNumBtn.title = isTailMode && preview.truncatedStart ? '显示相对行号（末尾预览）' : '显示/隐藏行号';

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

  const buildFindRegex = (query) => {
    const escapedQuery = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    try {
      return new RegExp(escapedQuery, 'giu');
    } catch {
      return new RegExp(escapedQuery, 'gi');
    }
  };

  const appendHighlightedSegment = (targetNode, textSeg, re) => {
    if (!re || !textSeg) {
      targetNode.appendChild(document.createTextNode(textSeg));
      return;
    }
    re.lastIndex = 0;
    let lastEnd = 0;
    let match;
    while ((match = re.exec(textSeg)) !== null) {
      if (match[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      const hit = match.index;
      const end = hit + match[0].length;
      if (findMarks.length < MAX_QL_FIND_MARKS) {
        if (hit > lastEnd) {
          targetNode.appendChild(document.createTextNode(textSeg.slice(lastEnd, hit)));
        }
        const mark = document.createElement('mark');
        mark.className = 'ql-find-hit';
        mark.textContent = textSeg.slice(hit, end);
        targetNode.appendChild(mark);
        findMarks.push(mark);
        lastEnd = end;
      }
      findTotal += 1;
    }
    if (lastEnd < textSeg.length) {
      targetNode.appendChild(document.createTextNode(textSeg.slice(lastEnd)));
    }
  };

  const renderCodeContent = ({ keepIndex = false, scroll = false } = {}) => {
    findMarks = [];
    findTotal = 0;
    const displayText = rawText || (preview.truncated ? '' : '（空文件）');
    const re = findQuery && rawText ? buildFindRegex(findQuery) : null;
    const useLineNums = Boolean(state.qlShowLineNumbers) && Boolean(rawText);
    if (useLineNums) {
      const lines = rawText.split(QL_TEXT_LINE_SPLIT_RE);
      if (lines.length <= MAX_QL_LINENUM_LINES) {
        pre.classList.add('has-line-numbers');
        const lnPrefix = isTailMode && preview.truncatedStart ? '~' : '';
        const digits = Math.max(2, String(lines.length).length + lnPrefix.length);
        pre.style.setProperty('--ql-ln-ch', `${digits}ch`);
        const frag = document.createDocumentFragment();
        for (let idx = 0; idx < lines.length; idx += 1) {
          const lineSpan = document.createElement('span');
          lineSpan.className = 'ql-code-line';
          lineSpan.dataset.ln = `${lnPrefix}${idx + 1}`;
          appendHighlightedSegment(lineSpan, lines[idx], re);
          frag.appendChild(lineSpan);
        }
        code.replaceChildren(frag);
      } else {
        state.qlShowLineNumbers = false;
        lineNumBtn.classList.remove('active');
        lineNumBtn.setAttribute('aria-pressed', 'false');
        pre.classList.remove('has-line-numbers');
        if (re) {
          const frag = document.createDocumentFragment();
          appendHighlightedSegment(frag, rawText, re);
          code.replaceChildren(frag);
        } else {
          code.replaceChildren(document.createTextNode(displayText));
        }
      }
    } else {
      pre.classList.remove('has-line-numbers');
      if (re) {
        const frag = document.createDocumentFragment();
        appendHighlightedSegment(frag, rawText, re);
        code.replaceChildren(frag);
      } else {
        code.replaceChildren(document.createTextNode(displayText));
      }
    }
    if (!findQuery || findMarks.length === 0) {
      findIndex = -1;
    } else if (keepIndex && findIndex >= 0 && findIndex < findMarks.length) {
      // Preserve current match index on continuation appends or line-number toggle.
    } else {
      findIndex = 0;
    }
    syncFindUi({ scroll });
    applyQuickLookSyntaxHighlights(code, rawText, item);
  };

  const applyFind = (nextQuery, { keepIndex = false, scroll = true } = {}) => {
    findQuery = String(nextQuery || '');
    renderCodeContent({ keepIndex, scroll });
  };

  renderCodeContent({ scroll: false });

  lineNumBtn.addEventListener('click', () => {
    const wantOn = !state.qlShowLineNumbers;
    if (wantOn && rawText && rawText.split(QL_TEXT_LINE_SPLIT_RE).length > MAX_QL_LINENUM_LINES) {
      state.qlShowLineNumbers = false;
      lineNumBtn.classList.remove('active');
      lineNumBtn.setAttribute('aria-pressed', 'false');
      showToast(`当前已加载超过 ${MAX_QL_LINENUM_LINES} 行，已自动关闭行号以保持流畅`);
      renderCodeContent({ keepIndex: true, scroll: false });
      return;
    }
    state.qlShowLineNumbers = wantOn;
    lineNumBtn.classList.toggle('active', state.qlShowLineNumbers);
    lineNumBtn.setAttribute('aria-pressed', String(state.qlShowLineNumbers));
    renderCodeContent({ keepIndex: true, scroll: false });
  });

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
    if (findQuery || state.qlShowLineNumbers) {
      renderCodeContent({ keepIndex: true, scroll: false });
    } else {
      code.appendChild(document.createTextNode(chunk));
    }
  };

  const makeEncodingSelect = () =>
    createQuickLookEncodingSelect(item, preview, {
      requestedEncoding,
      mode: isTailMode ? 'tail' : 'head',
      onReload: triggerReload,
      sessionSeq,
      forcePlain,
    });

  let cursor = preview.nextCursor;
  let syncContinuationState = null;
  if (isTailMode || preview.truncated || hasTextContent) {
    const toolbar = document.createElement('div');
    toolbar.className = 'ql-text-toolbar';
    const status = document.createElement('span');
    status.className = 'ql-text-status';
    status.setAttribute('role', 'status');

    if (isTailMode) {
      if (item && item.path) {
        const headBtn = document.createElement('button');
        headBtn.className = 'pill-btn ql-text-head';
        headBtn.type = 'button';
        headBtn.textContent = '从头查看';
        headBtn.title = '切换回文件开头分段浏览';
        headBtn.addEventListener('click', () => {
          triggerReload({
            mode: 'head',
            encoding: requestedEncoding,
            focusSelector: '.ql-text-tail',
          });
        });
        toolbar.appendChild(headBtn);
      }
      status.textContent = preview.truncatedStart
        ? `末尾 ${formatSize(preview.bytesRead)} / ${formatSize(preview.meta?.size)}`
        : (typeof preview.lineCount === 'number' && preview.lineCount > 0 ? `共 ${preview.lineCount} 行` : '已读到文件末尾');
      toolbar.appendChild(status);
    } else if (preview.truncated && cursor && item) {
      const button = document.createElement('button');
      button.className = 'pill-btn ql-text-next';
      button.type = 'button';
      button.textContent = '读取下一段';
      const tailBtn = document.createElement('button');
      tailBtn.className = 'pill-btn ql-text-tail';
      tailBtn.type = 'button';
      tailBtn.textContent = '跳至末尾';
      tailBtn.title = '直接定位并查看文件最后 128 KB（适合大日志）';
      tailBtn.addEventListener('click', () => {
        triggerReload({
          mode: 'tail',
          encoding: requestedEncoding,
          focusSelector: '.ql-text-head',
        });
      });
      let pending = false;
      const formatProgress = (page) => page.nextCursor
        ? `已读取 ${formatSize(page.bytesRead)} / ${formatSize(page.meta?.size)}`
        : '已读到文件末尾';
      status.textContent = formatProgress(preview);
      syncContinuationState = (page) => {
        cursor = page?.nextCursor || null;
        status.textContent = formatProgress(page || {});
        if (rawText && !toolbar.querySelector('.ql-text-copy')) {
          toolbar.appendChild(makeCopyBtn());
        }
        if (!cursor) {
          button.style.display = 'none';
          button.disabled = true;
          tailBtn.style.display = 'none';
          tailBtn.disabled = true;
        }
      };
      toolbar.appendChild(button);
      toolbar.appendChild(tailBtn);
      toolbar.appendChild(status);
      button.addEventListener('click', async () => {
        if (!cursor || pending) return;
        pending = true;
        button.setAttribute('aria-disabled', 'true');
        status.textContent = '正在读取下一段…';
        const isCurrent = () =>
          sessionSeq === quickLookSessionSeq &&
          state.quickLookItem === item &&
          isQuickLookActive() &&
          toolbar.isConnected !== false;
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
          if (typeof onAppendChunk === 'function') {
            onAppendChunk(page.text, page);
          }
        } catch (err) {
          if (!isCurrent()) return;
          status.textContent = `读取失败：${humanizeErrorMessage(err)}`;
        } finally {
          pending = false;
          if (isCurrent()) {
            if (cursor) {
              button.removeAttribute('aria-disabled');
            } else {
              const wasFocused = document.activeElement === button;
              button.style.display = 'none';
              button.disabled = true;
              tailBtn.style.display = 'none';
              tailBtn.disabled = true;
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
      if (item && item.path) {
        const tailBtn = document.createElement('button');
        tailBtn.className = 'pill-btn ql-text-tail';
        tailBtn.type = 'button';
        tailBtn.textContent = '跳至末尾';
        tailBtn.addEventListener('click', () => {
          triggerReload({
            mode: 'tail',
            encoding: requestedEncoding,
            focusSelector: '.ql-text-head',
          });
        });
        toolbar.appendChild(tailBtn);
      }
      status.textContent = `文件较大（${formatSize(preview.meta?.size)}），仅预览前 128 KB（约 ${preview.lineCount} 行）`;
      toolbar.appendChild(status);
    } else if (typeof preview.lineCount === 'number' && preview.lineCount > 0) {
      status.textContent = `共 ${preview.lineCount} 行`;
      toolbar.appendChild(status);
    }

    const encSelect = makeEncodingSelect();
    if (encSelect) toolbar.appendChild(encSelect);
    toolbar.appendChild(lineNumBtn);
    toolbar.appendChild(wrapBtn);
    toolbar.appendChild(findGroup);
    if (hasTextContent) toolbar.appendChild(makeCopyBtn());
    container.appendChild(toolbar);
  }
  container.appendChild(pre);
  return { appendExtraText, syncContinuationState };
}

function renderQuickLookShortcut(container, preview) {
  const card = document.createElement('div');
  card.className = 'ql-shortcut-card ql-content-enter';

  const head = document.createElement('div');
  head.className = 'ql-shortcut-head';
  const ico = document.createElement('span');
  ico.className = 'ui-icon ql-shortcut-ico';
  ico.dataset.icon = 'link';
  ico.setAttribute('aria-hidden', 'true');
  const title = document.createElement('span');
  title.className = 'ql-shortcut-name';
  title.textContent = preview.name || preview.meta?.name || 'Windows 快捷方式';
  head.appendChild(ico);
  head.appendChild(title);

  const badge = document.createElement('span');
  const targetExists = preview.targetExists !== false && Boolean(preview.targetPath);
  badge.className = `ql-shortcut-badge ${targetExists ? 'is-ok' : 'is-missing'}`;
  badge.textContent = !preview.targetPath
    ? '无目标'
    : preview.targetExists === false
      ? '目标不存在'
      : preview.targetIsDirectory
        ? '目录存在'
        : '目标存在';
  head.appendChild(badge);
  card.appendChild(head);

  const dl = document.createElement('dl');
  dl.className = 'ql-shortcut-kv';
  const rows = [
    ['目标路径', preview.targetPath || '（未解析到目标路径）', true],
    ['工作目录', preview.workingDirectory || '', true],
    ['启动参数', preview.arguments || '', true],
    ['备注', preview.description || '', false],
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

  const actRow = document.createElement('div');
  actRow.className = 'ql-shortcut-actions';

  const gotoBtn = document.createElement('button');
  gotoBtn.type = 'button';
  gotoBtn.className = 'pill-btn primary ql-shortcut-goto';
  gotoBtn.dataset.iconStart = 'locate';
  gotoBtn.textContent = '跳转至目标';
  gotoBtn.disabled = !preview.targetPath || preview.targetExists === false;
  gotoBtn.addEventListener('click', () => {
    if (!preview.targetPath) return;
    if (el.quickLookDialog && el.quickLookDialog.open) {
      closeModalDialog(el.quickLookDialog);
    }
    if (preview.targetIsDirectory) {
      loadDirectory(preview.targetPath, { recordHistory: true });
    } else {
      const parentDir = getParentDirPath(preview.targetPath);
      if (parentDir) {
        loadDirectory(parentDir, { highlightPath: preview.targetPath, recordHistory: true });
      } else {
        loadDirectory(preview.targetPath, { recordHistory: true });
      }
    }
  });
  actRow.appendChild(gotoBtn);

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'pill-btn ql-shortcut-copy';
  copyBtn.dataset.iconStart = 'copy';
  copyBtn.textContent = '复制目标路径';
  copyBtn.disabled = !preview.targetPath;
  copyBtn.addEventListener('click', async () => {
    if (!preview.targetPath) return;
    const ok = await actions.copyText(preview.targetPath, '已复制快捷方式目标路径');
    if (ok) flashButtonCopied(copyBtn);
  });
  actRow.appendChild(copyBtn);

  card.appendChild(actRow);
  container.appendChild(card);
}

function renderDirectoryTopChildren(container, preview) {
  const topChildren = Array.isArray(preview.topChildren) ? preview.topChildren.slice(0, 8) : [];
  if (topChildren.length === 0) return;

  const section = document.createElement('section');
  section.className = 'ql-dir-top';
  section.setAttribute('aria-label', '一级子项体积 Top-8');

  const head = document.createElement('div');
  head.className = 'ql-dir-top-head';
  head.textContent = '一级子项体积 Top-8';
  section.appendChild(head);

  const list = document.createElement('div');
  list.className = 'ql-dir-top-list';
  const maxSize = Math.max(1, ...topChildren.map((c) => Number(c?.size) || 0));

  for (const child of topChildren) {
    if (!child || !child.name) continue;
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'ql-dir-top-row';
    row.title = child.path || child.name;

    const topLine = document.createElement('span');
    topLine.className = 'ql-dir-top-main';

    const ico = document.createElement('span');
    ico.className = 'ui-icon ql-dir-top-ico';
    ico.dataset.icon = getIconName(child);
    ico.setAttribute('aria-hidden', 'true');

    const nameSpan = document.createElement('span');
    nameSpan.className = 'ql-dir-top-name';
    nameSpan.textContent = child.name;

    const sizeSpan = document.createElement('span');
    sizeSpan.className = 'ql-dir-top-size';
    sizeSpan.textContent = `${formatSize(child.size)}${child.partial ? '+' : ''}`;

    topLine.appendChild(ico);
    topLine.appendChild(nameSpan);
    topLine.appendChild(sizeSpan);
    row.appendChild(topLine);

    const track = document.createElement('span');
    track.className = 'ql-dir-top-bar-track';
    track.setAttribute('aria-hidden', 'true');
    const fill = document.createElement('span');
    fill.className = 'ql-dir-top-bar-fill';
    const pct = Math.max(2, Math.min(100, Math.round(((Number(child.size) || 0) / maxSize) * 100)));
    fill.style.width = `${pct}%`;
    track.appendChild(fill);
    row.appendChild(track);

    row.addEventListener('click', () => {
      if (!child.path) return;
      if (child.isDirectory) {
        if (el.quickLookDialog && el.quickLookDialog.open) {
          closeModalDialog(el.quickLookDialog);
        }
        loadDirectory(child.path, { recordHistory: true });
        return;
      }
      const parentDir = getParentDirPath(child.path) || preview.meta?.path || state.currentPath;
      const inSameDir = state.mode === 'directory' && Boolean(parentDir) && samePath(parentDir, state.currentPath);
      const existingRow = inSameDir ? getBrowserRowByPath(child.path) : null;
      if (existingRow && existingRow.isConnected !== false) {
        if (el.quickLookDialog && el.quickLookDialog.open) {
          closeModalDialog(el.quickLookDialog);
        }
        selectItemByPath(child.path, true);
        return;
      }
      if (inSameDir && !state.query) {
        openQuickLook(
          {
            name: child.name,
            path: child.path,
            isDirectory: false,
            size: child.size,
            ext: child.ext || getQuickLookItemExt(child),
          },
          null,
          { keepFocus: isSplitPreviewActive(), inSplitPane: isSplitPreviewActive() }
        );
        return;
      }
      if (el.quickLookDialog && el.quickLookDialog.open) {
        closeModalDialog(el.quickLookDialog);
      }
      if (inSameDir && state.query) {
        loadDirectory(parentDir, { highlightPath: child.path, recordHistory: false, clearSearch: true });
      } else if (parentDir) {
        loadDirectory(parentDir, { highlightPath: child.path, recordHistory: true });
      }
    });

    list.appendChild(row);
  }

  section.appendChild(list);
  container.appendChild(section);
}

function renderQuickLookOcrPanel(ocrData) {
  if (!el.qlBody) return;
  const existing = el.qlBody.querySelector('.ql-ocr-panel');
  if (existing && typeof existing.remove === 'function') existing.remove();

  const panel = document.createElement('section');
  panel.className = 'ql-ocr-panel';
  panel.setAttribute('aria-label', 'OCR 识别结果');

  const head = document.createElement('div');
  head.className = 'ql-ocr-head';

  const title = document.createElement('span');
  title.className = 'ql-ocr-title';
  title.textContent = 'OCR 识别文字';
  head.appendChild(title);

  const metaParts = [];
  if (ocrData?.language) metaParts.push(ocrData.language);
  if (typeof ocrData?.lineCount === 'number') metaParts.push(`${ocrData.lineCount} 行`);
  if (metaParts.length > 0) {
    const badge = document.createElement('span');
    badge.className = 'ql-ocr-meta';
    badge.textContent = metaParts.join(' · ');
    head.appendChild(badge);
  }

  const headActions = document.createElement('div');
  headActions.className = 'ql-ocr-actions';

  const text = typeof ocrData?.text === 'string' ? ocrData.text : '';
  if (text.trim()) {
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'mini-btn ql-ocr-copy';
    copyBtn.dataset.iconStart = 'copy';
    copyBtn.textContent = '复制文字';
    copyBtn.addEventListener('click', async () => {
      const ok = await actions.copyText(text, '已复制 OCR 识别文字');
      if (ok) flashButtonCopied(copyBtn);
    });
    headActions.appendChild(copyBtn);
  }

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'icon-btn ui-icon ql-ocr-close';
  closeBtn.dataset.icon = 'close';
  closeBtn.title = '关闭 OCR 结果面板';
  closeBtn.setAttribute('aria-label', '关闭 OCR 结果面板');
  closeBtn.addEventListener('click', () => {
    if (typeof panel.remove === 'function') panel.remove();
  });
  headActions.appendChild(closeBtn);
  head.appendChild(headActions);
  panel.appendChild(head);

  if (text.trim()) {
    const pre = document.createElement('pre');
    pre.className = 'ql-ocr-text';
    pre.textContent = text;
    panel.appendChild(pre);
  } else {
    const empty = document.createElement('div');
    empty.className = 'ql-ocr-empty';
    empty.textContent = '未在图片中识别到文字';
    panel.appendChild(empty);
  }

  el.qlBody.appendChild(panel);
  if (typeof panel.scrollIntoView === 'function') {
    panel.scrollIntoView({ block: 'nearest' });
  }
}

function renderQuickLookBody(
  preview,
  item,
  seq,
  sessionSeq = seq,
  { requestedEncoding = 'auto', forcePlain = false, initialMode = null } = {}
) {
  const meta = preview.meta || preview || {};
  setQuickLookHeader(
    meta.name || meta.path || '快速预览',
    preview.kind === 'directory'
      ? '文件夹'
      : preview.kind === 'shortcut'
        ? '快捷方式'
        : (meta.ext || '文件')
  );
  if (el.quickLookDialog) {
    el.quickLookDialog.classList.toggle('is-compact', preview.kind !== 'image' && preview.kind !== 'text');
  }
  const showImgActions = preview.kind === 'image' && item && !item.isBrokenLink && item.exists !== false;
  const showCopyImgAction = showImgActions && isCopyablePixelImage(item);
  if (el.btnQlCopyImage) {
    el.btnQlCopyImage.style.display = showCopyImgAction ? 'inline-flex' : 'none';
  }
  if (el.btnQlOcr) {
    el.btnQlOcr.style.display = showImgActions ? 'inline-flex' : 'none';
    el.btnQlOcr.removeAttribute('aria-disabled');
    el.btnQlOcr.textContent = '识别文字';
  }
  syncQuickLookFooterActions(item, preview);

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
    renderQuickLookText(el.qlBody, preview, item, seq, {
      sessionSeq,
      requestedEncoding,
      forcePlain,
      initialMode,
    });
  } else if (preview.kind === 'shortcut') {
    renderQuickLookShortcut(el.qlBody, preview);
  } else {
    const info = document.createElement('div');
    info.className = 'ql-placeholder ql-content-enter';
    const msgEl = document.createElement('div');
    msgEl.textContent = preview.kind === 'directory'
      ? `文件夹${typeof preview.childCount === 'number' ? ` · 包含 ${preview.childCount} 个直接子项` : ''}`
      : (preview.reason || '此类型文件暂不支持内置预览，可使用系统默认程序打开');
    info.appendChild(msgEl);
    if (preview.kind === 'directory' && Array.isArray(preview.topChildren) && preview.topChildren.length > 0) {
      renderDirectoryTopChildren(info, preview);
    }
    if (preview.kind === 'binary' && preview.canForceEncoding && item && item.path) {
      const decodeBar = document.createElement('div');
      decodeBar.className = 'ql-binary-decode';
      const encSelect = document.createElement('select');
      encSelect.className = 'ql-encoding-select';
      encSelect.setAttribute('aria-label', '强制解码编码');
      const encOptions = [
        { value: 'utf-8', label: 'UTF-8' },
        { value: 'gb18030', label: 'GB18030' },
        { value: 'utf-16le', label: 'UTF-16LE' },
        { value: 'utf-16be', label: 'UTF-16BE' },
      ];
      for (const opt of encOptions) {
        const o = document.createElement('option');
        o.value = opt.value;
        o.textContent = opt.label;
        encSelect.appendChild(o);
      }
      if (requestedEncoding && requestedEncoding !== 'auto') {
        encSelect.value = requestedEncoding;
      }
      const forceBtn = document.createElement('button');
      forceBtn.type = 'button';
      forceBtn.className = 'pill-btn ql-force-decode-btn';
      forceBtn.textContent = '按编码强制查看';
      forceBtn.addEventListener('click', () => {
        reloadQuickLookText(
          item,
          { mode: 'head', encoding: encSelect.value, focusSelector: '.ql-encoding-select' },
          sessionSeq
        );
      });
      decodeBar.appendChild(encSelect);
      decodeBar.appendChild(forceBtn);
      info.appendChild(decodeBar);
    }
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

function openBrowserItemDefault(item, rowEl, { viaKeyboard = false } = {}) {
  if (
    item.isDirectory &&
    ((viaKeyboard && state.mode === 'directory') || state.prefs.folderDoubleClick !== 'reveal')
  ) {
    loadDirectory(item.path);
  } else {
    actions.reveal(item.path, rowEl);
  }
}

function createBrowserRow(item, isDirMode, { eagerActions = true, isGridView = false, pendingThumbs = null } = {}) {
  const normItemPath = normalizeUiPath(item.path);
  const isSelected = state.selectedPaths.has(normItemPath);
  const isCut = state.cutPaths.has(normItemPath);
  const isCurrent = Boolean(state.selectedPath && samePath(state.selectedPath, item.path));
  const isRenaming = isDirMode && Boolean(state.renamingPath && samePath(state.renamingPath, item.path));
  const row = document.createElement('div');
  row.className =
    'file-row' +
    (item.isDirectory ? ' is-dir' : '') +
    (isSelected ? ' selected' : '') +
    (isCut ? ' is-cut' : '') +
    (isGridView ? ' is-grid-tile' : '');
  if (isCurrent) row.setAttribute('aria-current', 'true');
  row.dataset.path = item.path;
  row.title = item.summary
    ? `${item.summary}\n${item.path}\n右键打开快捷菜单 · Space 快速预览`
    : `${item.path}\n右键打开快捷菜单 · Space 快速预览`;

  const icon = document.createElement('div');
  icon.className = 'file-icon ui-icon';
  icon.dataset.icon = getIconName(item);
  icon.setAttribute('aria-hidden', 'true');

  if (isGridView) {
    const thumbBox = document.createElement('div');
    thumbBox.className = 'grid-thumb-box';
    thumbBox.appendChild(icon);
    if (isThumbnailableFile(item) && !item.isBrokenLink && item.exists !== false) {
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
    nameSpan.textContent = !isDirMode && item.title ? item.title : item.name;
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
    const convLabel =
      item.conversationTitle ||
      (typeof item.conversationId === 'string' ? item.conversationId.slice(0, 8) : '');
    const relPath = item.relativePath || item.name || '';
    if (state.artifactGroupByConv) {
      sub.textContent = item.summary ? `${relPath} · ${item.summary}` : relPath;
    } else {
      sub.textContent = convLabel ? `${convLabel} · ${relPath}` : relPath;
    }
    if (item.summary) sub.title = item.summary;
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
    if (typeof item.size === 'number' && Number.isFinite(item.size) && item.size >= 0) {
      sizeDiv.title = `${item.size.toLocaleString()} 字节`;
    }
    meta.appendChild(sizeDiv);
  }
  row.appendChild(meta);

  if (!isRenaming && eagerActions) {
    const actionsEl = createItemRowActions({
      item,
      rowEl: row,
      canPreview: rpc.canPreview(),
      preferQuickLook: true,
      actions,
      onQuickLook: (targetItem) => openQuickLook(targetItem, row, { forceModal: true }),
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
  const activeElInList =
    document.activeElement &&
    typeof document.activeElement.closest === 'function' &&
    container.contains(document.activeElement)
      ? document.activeElement
      : null;
  const activeGroupPin = activeElInList ? activeElInList.closest('.artifact-group-pin') : null;
  const activeGroupHeader = activeElInList ? activeElInList.closest('.artifact-group-header') : null;
  const focusedArtifactConvId =
    activeGroupPin?.closest?.('.artifact-group-bar')?.querySelector?.('.artifact-group-header')?.dataset?.convId ||
    activeGroupHeader?.dataset?.convId ||
    null;
  const focusedArtifactWasPin = Boolean(activeGroupPin);
  const listFocusSnapshot = captureListFocus(container, '.file-row');

  const isDirMode = state.mode === 'directory';
  const isGridView = isDirMode && state.prefs.browserViewMode === 'grid';
  container.classList.toggle('is-grid-view', isGridView);
  syncArtifactsBar();
  const filteredArtifacts = isDirMode ? null : getFilteredArtifacts();
  const items = getCurrentItems();

  const countScope = `${state.mode}:${isDirMode ? normalizeUiPath(state.currentPath) : `artifacts:${state.artifactCategory}`}`;
  if (isDirMode) {
    const recPrefix = state.lastSearchRecursive ? '含子目录 · ' : '';
    const searchLimitSuffix = state.lastSearchTimedOut
      ? '（搜索已达 2s 上限）'
      : state.lastSearchTruncated
        ? '（结果已达上限）'
        : '';
    const countLabel = hasMoreDirectoryEntries()
      ? `${recPrefix}显示前 ${items.length} / ${state.totalCount} 项${searchLimitSuffix}`
      : `${recPrefix}${items.length} 项${searchLimitSuffix}`;
    if (state.lastSearchEngine === 'es' || state.lastSearchEngine === 'rg') {
      const badge = document.createElement('span');
      badge.className = 'search-engine-badge';
      badge.textContent = state.lastSearchEngine === 'es' ? 'Everything' : 'Ripgrep';
      badge.title = state.lastSearchEngine === 'es' ? '使用 Everything 极速索引搜索' : '使用 Ripgrep 极速扫描搜索';
      el.countText.replaceChildren(badge, document.createTextNode(countLabel));
    } else {
      el.countText.textContent = countLabel;
    }
  } else {
    const totalAll = state.artifacts.length;
    el.countText.textContent =
      state.artifactCategory !== 'all' && filteredArtifacts.length !== totalAll
        ? `${filteredArtifacts.length} / ${totalAll} 个最近产出`
        : `${filteredArtifacts.length} 个最近产出`;
  }
  if (lastListCountScope === countScope && lastListCountValue !== null && lastListCountValue !== items.length) {
    pulseCount(el.countText, items.length - lastListCountValue);
  }
  lastListCountScope = countScope;
  lastListCountValue = items.length;

  renderBatchBar();
  updateHintStrip();

  const emptyCheckList = isDirMode ? items : filteredArtifacts;
  if (!emptyCheckList || emptyCheckList.length === 0) {
    resetBrowserListIndex();
    container.classList.remove('is-multi-select');
    const emptyActions = [];
    let msg;
    let emptyIcon = 'folder';
    let emptyDetail = '';
    if (!isDirMode && state.artifactCategory !== 'all' && state.artifacts.length > 0) {
      msg = '当前分类下暂无产出文件';
      emptyIcon = 'file';
      emptyActions.push({
        label: '查看全部产出',
        className: 'pill-btn',
        onClick: () => {
          state.artifactCategory = 'all';
          pruneSelectionToCurrentItems();
          renderList();
        },
      });
    } else if (state.query && isDirMode && state.lastSearchTimedOut) {
      msg = '递归搜索超时，未能扫完全部子目录';
      emptyIcon = 'warn';
      emptyDetail = `当前关键词：「${state.query}」`;
      emptyActions.push({
        label: '重新搜索',
        className: 'pill-btn primary',
        onClick: () => {
          loadDirectory(state.currentPath, { recordHistory: false, preserveQuery: true, forceRefresh: true });
        },
      });
      emptyActions.push({
        label: '仅搜当前目录',
        className: 'pill-btn',
        onClick: () => {
          state.recursiveSearch = false;
          el.btnRecursive.setAttribute('aria-pressed', 'false');
          syncSearchPlaceholder();
          loadDirectory(state.currentPath, { recordHistory: false, preserveQuery: true });
        },
      });
      emptyActions.push({
        label: '清除筛选',
        className: 'pill-btn',
        onClick: () => {
          clearSearchState();
          loadDirectory(state.currentPath, { recordHistory: false, preserveQuery: true });
          focusIfAvailable(el.searchInput);
        },
      });
    } else if (state.query) {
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
      emptyActions.push({
        label: '刷新',
        className: 'pill-btn primary',
        onClick: () => {
          loadArtifacts({ forceRefresh: true, preserveQuery: true });
        },
      });
      emptyActions.push({
        label: '切回目录浏览',
        className: 'pill-btn',
        onClick: () => {
          switchBrowserTab('directory');
        },
      });
    }
    setEmptyMessage(container, msg, 'empty-state', emptyActions, {
      icon: emptyIcon,
      ...(emptyDetail ? { detail: emptyDetail } : {}),
    });
    syncSplitPreviewLayout();
    if (listFocusSnapshot && !isAnyModalOpen() && isFocusLost()) {
      focusIfAvailable(container);
    }
    return;
  }

  resetBrowserListIndex();
  isLazyRowActionsMode = items.length > LAZY_ROW_ACTIONS_THRESHOLD;
  const pendingThumbs = isGridView ? [] : null;
  const frag = document.createDocumentFragment();
  const appendItemRow = (item, convGroupId = null, targetFrag = frag) => {
    const key = normalizeUiPath(item.path);
    const liveCurrentKey = state.selectedPath ? normalizeUiPath(state.selectedPath) : null;
    itemByKey.set(key, item);
    const row = createBrowserRow(item, isDirMode, {
      eagerActions: !isLazyRowActionsMode,
      isGridView,
      pendingThumbs,
    });
    if (convGroupId !== null) row.dataset.convGroup = convGroupId;
    rowByKey.set(key, row);
    if (state.selectedPaths.has(key)) renderedSelectedKeys.add(key);
    if (liveCurrentKey && key === liveCurrentKey) renderedCurrentKey = key;
    targetFrag.appendChild(row);
    return row;
  };
  const toggleArtifactGroupCollapseInPlace = (group, barEl, headerEl) => {
    if (state.mode === 'directory' || !state.artifactGroupByConv || !barEl || barEl.parentElement !== container) {
      if (state.collapsedArtifactGroups.has(group.id)) {
        state.collapsedArtifactGroups.delete(group.id);
      } else {
        state.collapsedArtifactGroups.add(group.id);
      }
      pruneSelectionToCurrentItems();
      renderList();
      reportBrowserSize();
      return;
    }
    const nextCollapsed = !state.collapsedArtifactGroups.has(group.id);
    if (nextCollapsed) state.collapsedArtifactGroups.add(group.id);
    else state.collapsedArtifactGroups.delete(group.id);

    const motion = window.WinExplorerMotion;
    const allChildren = Array.from(container.children || []);
    const barIdx = allChildren.indexOf(barEl);
    const trailingNodes = barIdx >= 0 ? allChildren.slice(barIdx + 1) : [];
    const siblingNodes = trailingNodes.filter((node) => node.dataset?.convGroup !== group.id);
    const prevRects = motion && siblingNodes.length > 0 ? motion.captureRects(siblingNodes) : null;

    headerEl.classList.toggle('is-collapsed', nextCollapsed);
    headerEl.setAttribute('aria-expanded', String(!nextCollapsed));

    if (nextCollapsed) {
      for (const toRemove of trailingNodes) {
        if (toRemove.dataset?.convGroup !== group.id) break;
        const rowKey = toRemove.dataset?.path ? normalizeUiPath(toRemove.dataset.path) : '';
        if (rowKey) {
          rowByKey.delete(rowKey);
          itemByKey.delete(rowKey);
          renderedSelectedKeys.delete(rowKey);
          if (renderedCurrentKey === rowKey) renderedCurrentKey = null;
        }
        toRemove.remove();
      }
    } else {
      const insertFrag = document.createDocumentFragment();
      const insertedRows = [];
      for (const item of group.items) {
        insertedRows.push(appendItemRow(item, group.id, insertFrag));
      }
      const nextAnchor = barIdx >= 0 ? allChildren[barIdx + 1] || null : null;
      container.insertBefore(insertFrag, nextAnchor);
      if (motion) {
        const revealCount = Math.min(insertedRows.length, 8);
        for (let i = 0; i < revealCount; i += 1) {
          motion.animateDirectionalEnter(insertedRows[i], 'down', {
            distance: 4,
            duration: motion.MOTION_DURATIONS.enterFast,
            easing: motion.MOTION_EASINGS.springCrisp,
          });
        }
      }
    }

    if (motion && prevRects) {
      motion.playFlip(prevRects, siblingNodes, {
        duration: nextCollapsed ? motion.MOTION_DURATIONS.exitBase : motion.MOTION_DURATIONS.enterBase,
        easing: nextCollapsed ? motion.MOTION_EASINGS.exit : motion.MOTION_EASINGS.springCrisp,
      });
    }
    pruneSelectionToCurrentItems();
    syncSelectionDom();
    if (isSplitPreviewActive()) {
      const activeQlPath = state.quickLookItem?.path ? normalizeUiPath(state.quickLookItem.path) : null;
      if (activeQlPath && !rowByKey.has(activeQlPath) && !state.selectedPath) {
        clearQuickLookContent();
      } else {
        syncQuickLookNav();
      }
    }
    syncSplitPreviewLayout();
    reportBrowserSize();
  };
  if (!isDirMode && state.artifactGroupByConv) {
    const groups = groupArtifactsByConversation(filteredArtifacts);
    for (const group of groups) {
      const collapsed = state.collapsedArtifactGroups.has(group.id);
      const bar = document.createElement('div');
      bar.className = 'artifact-group-bar' + (group.isPinned ? ' is-pinned' : '') + (group.isActive ? ' is-active' : '');
      const header = document.createElement('button');
      header.type = 'button';
      header.className = 'artifact-group-header' + (collapsed ? ' is-collapsed' : '');
      header.dataset.convId = group.id;
      header.setAttribute('aria-expanded', String(!collapsed));
      const arrow = document.createElement('span');
      arrow.className = 'artifact-group-arrow ui-icon';
      arrow.dataset.icon = 'chevron-d';
      arrow.setAttribute('aria-hidden', 'true');
      const titleEl = document.createElement('span');
      titleEl.className = 'artifact-group-title';
      titleEl.textContent = group.title;
      titleEl.title = group.id && group.id !== '_unknown' ? `${group.title} (${group.id})` : group.title;
      header.appendChild(arrow);
      header.appendChild(titleEl);
      if (group.isActive) {
        const activeBadge = document.createElement('span');
        activeBadge.className = 'artifact-group-badge';
        activeBadge.textContent = '当前';
        activeBadge.title = '最近活跃会话';
        header.appendChild(activeBadge);
      }
      const countBadge = document.createElement('span');
      countBadge.className = 'artifact-group-count';
      countBadge.textContent = `${group.items.length}`;
      const timeEl = document.createElement('span');
      timeEl.className = 'artifact-group-time';
      timeEl.textContent = formatTime(group.latestMtimeMs);
      header.appendChild(countBadge);
      header.appendChild(timeEl);
      header.addEventListener('click', () => {
        toggleArtifactGroupCollapseInPlace(group, bar, header);
      });
      bar.appendChild(header);
      if (group.id && group.id !== '_unknown') {
        const pinBtn = document.createElement('button');
        pinBtn.type = 'button';
        pinBtn.className = 'icon-btn ui-icon artifact-group-pin' + (group.isPinned ? ' active' : '');
        pinBtn.dataset.icon = group.isPinned ? 'star' : 'star-outline';
        pinBtn.title = group.isPinned ? '取消置顶此会话' : '置顶此会话';
        pinBtn.setAttribute('aria-label', group.isPinned ? `取消置顶会话 ${group.title}` : `置顶会话 ${group.title}`);
        pinBtn.setAttribute('aria-pressed', String(Boolean(group.isPinned)));
        pinBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          togglePinConversation(group.id);
        });
        bar.appendChild(pinBtn);
      }
      frag.appendChild(bar);
      if (!collapsed) {
        for (const item of group.items) appendItemRow(item, group.id);
      }
    }
  } else {
    for (const item of items) appendItemRow(item);
    if (isDirMode && hasMoreDirectoryEntries()) {
      const footer = document.createElement('div');
      footer.className = 'list-load-more';
      const moreBtn = document.createElement('button');
      moreBtn.type = 'button';
      moreBtn.className = 'pill-btn list-load-more-btn';
      moreBtn.dataset.iconStart = 'chevron-d';
      if (state.loadingMore) {
        moreBtn.setAttribute('aria-disabled', 'true');
      } else {
        moreBtn.removeAttribute('aria-disabled');
      }
      moreBtn.textContent = state.loadingMore
        ? '正在加载更多…'
        : `加载更多（已显示 ${items.length} / ${state.totalCount} 项）`;
      moreBtn.addEventListener('click', () => {
        loadMoreDirectoryEntries();
      });
      footer.appendChild(moreBtn);
      frag.appendChild(footer);
    }
  }
  container.replaceChildren(frag);
  container.classList.toggle('is-multi-select', state.selectedPaths.size > 1);
  syncRowActionsTabindex();
  container.scrollTop = prevScrollTop;
  syncSplitPreviewLayout();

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

  if (focusedArtifactConvId && !isDirMode && !isAnyModalOpen()) {
    const nextHeader = Array.from(container.querySelectorAll('.artifact-group-header')).find(
      (btn) => btn.dataset?.convId === focusedArtifactConvId
    );
    const nextPin = focusedArtifactWasPin
      ? nextHeader?.closest?.('.artifact-group-bar')?.querySelector?.('.artifact-group-pin')
      : null;
    if (!focusIfAvailable(nextPin) && !focusIfAvailable(nextHeader)) {
      focusIfAvailable(container);
    }
  } else if (listFocusSnapshot && !state.renamingPath && !isAnyModalOpen()) {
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
