function bindHorizontalWheel(container) {
  if (!container) return;
  container.addEventListener('wheel', (e) => {
    if (e.ctrlKey) return;
    if (container.scrollWidth <= container.clientWidth) return;
    const dx = Number(e.deltaX) || 0;
    const dy = Number(e.deltaY) || 0;
    if (!dy || Math.abs(dy) <= Math.abs(dx)) return;
    const unitScale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? container.clientWidth : 1;
    const maxScroll = container.scrollWidth - container.clientWidth;
    const prev = container.scrollLeft;
    const next = Math.max(0, Math.min(maxScroll, prev + dy * unitScale));
    if (next === prev) return;
    container.scrollLeft = next;
    e.preventDefault();
  }, { passive: false });
}

function bindBatchToolbarRovingTabindex() {
  if (typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype) return;
  syncBatchToolbarTabindex();

  el.batchBar.addEventListener('focusin', (e) => {
    const btns = getVisibleBatchButtons();
    if (!btns.includes(e.target)) return;
    for (const b of getAllBatchButtons()) {
      b.tabIndex = b === e.target ? 0 : -1;
    }
  });

  el.batchBar.addEventListener('keydown', (e) => {
    const btns = getVisibleBatchButtons();
    if (!btns.length) return;
    const cur = btns.indexOf(document.activeElement);
    const rtl = typeof getComputedStyle === 'function' && getComputedStyle(el.batchBar).direction === 'rtl';
    let next = -1;
    if (e.key === 'ArrowRight') {
      const step = rtl ? -1 : 1;
      next = cur < 0 ? 0 : (cur + step + btns.length) % btns.length;
    } else if (e.key === 'ArrowLeft') {
      const step = rtl ? 1 : -1;
      next = cur < 0 ? btns.length - 1 : (cur + step + btns.length) % btns.length;
    } else if (e.key === 'Home') {
      next = 0;
    } else if (e.key === 'End') {
      next = btns.length - 1;
    }
    if (next < 0) return;
    e.preventDefault();
    for (const b of getAllBatchButtons()) {
      b.tabIndex = b === btns[next] ? 0 : -1;
    }
    btns[next].focus();
  });
}

async function applySortChange(nextBy, nextDir) {
  state.sortBy = nextBy;
  state.sortDir = nextDir;
  syncSortControls();
  loadDirectory(state.currentPath, { recordHistory: false, preserveQuery: true, saveSort: true });
}

async function submitActionDialog() {
  if (el.btnActionConfirm.disabled) return;
  const pending = state.pendingDialogAction;
  if (!pending) return;
  if (pending.type === 'new_folder') {
    const name = el.actionDialogInput.value.trim();
    if (!name) {
      showToast('文件夹名称不能为空', true);
      return;
    }
    el.btnActionConfirm.disabled = true;
    try {
      const res = await rpc.callServerTool('create_directory', {
        parentDir: pending.parentDir,
        name,
      });
      closeModalDialog(el.actionDialog);
      showToast(`已新建文件夹：${name}`);
      await loadDirectory(state.currentPath, {
        recordHistory: false,
        preserveQuery: true,
        highlightPath: res?.structuredContent?.path || null,
      });
    } catch (err) {
      showToast(err.message, true);
    } finally {
      el.btnActionConfirm.disabled = false;
    }
    return;
  }

  if (pending.type === 'trash') {
    const paths = pending.items.map((it) => it.path);
    el.btnActionConfirm.disabled = true;
    try {
      const res = await rpc.callServerTool('trash_entries', { paths });
      closeModalDialog(el.actionDialog);
      clearSelection();
      if (typeof el.listContainer.focus === 'function') {
        el.listContainer.focus({ preventScroll: true });
      }
      const count = res?.structuredContent?.count || paths.length;
      showToast(count > 1 ? `已将 ${count} 项移入回收站` : '已移入回收站');
      await loadDirectory(state.currentPath, { recordHistory: false, preserveQuery: true });
    } catch (err) {
      closeModalDialog(el.actionDialog);
      showToast(`移入回收站失败：${err.message}`, true);
      await loadDirectory(state.currentPath, { recordHistory: false, preserveQuery: true });
      const activeEl = document.activeElement;
      if (
        typeof el.listContainer.focus === 'function' &&
        (!activeEl ||
          activeEl === document.body ||
          activeEl === document.documentElement ||
          activeEl === el.btnActionConfirm ||
          activeEl === el.btnActionCancel ||
          activeEl === el.actionDialogInput ||
          el.actionDialog.contains(activeEl))
      ) {
        el.listContainer.focus({ preventScroll: true });
      }
    } finally {
      el.btnActionConfirm.disabled = false;
    }
  }
}

function bindToolbarEvents() {
  el.tabDir.addEventListener('click', () => {
    if (state.mode === 'directory') return;
    loadDirectory(state.currentPath, { recordHistory: state.history.length === 0 });
  });

  el.tabArtifacts.addEventListener('click', () => {
    if (state.mode === 'artifacts') return;
    loadArtifacts();
  });

  const bindTabArrow = (tabEl, siblingEl) => {
    tabEl.addEventListener('keydown', (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      e.stopPropagation();
      siblingEl.focus();
      siblingEl.click();
    });
  };
  bindTabArrow(el.tabDir, el.tabArtifacts);
  bindTabArrow(el.tabArtifacts, el.tabDir);

  el.btnNewFolder.addEventListener('click', openNewFolderDialog);

  el.btnOpenCurrent.addEventListener('click', () => {
    if (state.currentPath) {
      actions.openFolder(state.currentPath);
    }
  });

  el.btnRefresh.addEventListener('click', () => {
    if (state.mode === 'directory') {
      loadDirectory(state.currentPath, { recordHistory: false, preserveQuery: true, forceRefresh: true });
    } else {
      loadArtifacts({ forceRefresh: true });
    }
  });

  el.btnClearInvalidPins.addEventListener('click', async () => {
    if (el.btnClearInvalidPins.disabled) return;
    el.btnClearInvalidPins.disabled = true;
    try {
      const res = await rpc.callServerTool('update_browser_prefs', { clearInvalidPins: true });
      handleStructuredPayload(res.structuredContent);
      showToast(`已清理 ${res.structuredContent.removedPins} 个失效收藏`);
    } catch (err) {
      showToast(`清理收藏失败：${err.message}`, true);
    } finally {
      el.btnClearInvalidPins.disabled = false;
    }
  });

  el.btnCleanCache.addEventListener('click', cleanPastedCache);

  el.btnPrefs.addEventListener('click', () => {
    const isOpen = el.prefsBar.classList.toggle('open');
    el.btnPrefs.classList.toggle('active', isOpen);
    el.btnPrefs.setAttribute('aria-expanded', String(isOpen));
    if (isOpen) refreshCacheStatsUi();
    reportBrowserSize();
  });

  el.chkHidden.addEventListener('change', async () => {
    const prevVal = state.prefs.showHidden;
    const nextVal = el.chkHidden.checked;
    state.prefs.showHidden = nextVal;
    try {
      const res = await rpc.callServerTool('update_browser_prefs', { showHidden: nextVal });
      if (res && res.structuredContent && res.structuredContent.prefs) {
        state.prefs = { ...state.prefs, ...res.structuredContent.prefs };
      }
      if (state.mode === 'directory') {
        loadDirectory(state.currentPath, { recordHistory: false, preserveQuery: true });
      }
    } catch (err) {
      state.prefs.showHidden = prevVal;
      el.chkHidden.checked = prevVal;
      showToast(`保存偏好失败：${err.message}`, true);
    }
  });

  el.selFolderDbl.addEventListener('change', async () => {
    const prevVal = state.prefs.folderDoubleClick;
    const nextVal = el.selFolderDbl.value;
    state.prefs.folderDoubleClick = nextVal;
    try {
      const res = await rpc.callServerTool('update_browser_prefs', { folderDoubleClick: nextVal });
      if (res && res.structuredContent && res.structuredContent.prefs) {
        state.prefs = { ...state.prefs, ...res.structuredContent.prefs };
      }
    } catch (err) {
      state.prefs.folderDoubleClick = prevVal;
      el.selFolderDbl.value = prevVal;
      showToast(`保存偏好失败：${err.message}`, true);
    }
  });

  el.selTerminalApp.addEventListener('change', async () => {
    const prevVal = state.prefs.terminalApp;
    const nextVal = el.selTerminalApp.value;
    state.prefs.terminalApp = nextVal;
    syncTerminalPrefControls();
    try {
      const res = await rpc.callServerTool('update_browser_prefs', { terminalApp: nextVal });
      if (res?.structuredContent?.prefs) {
        state.prefs = { ...state.prefs, ...res.structuredContent.prefs };
        syncTerminalPrefControls();
      }
      showToast('终端偏好已保存');
    } catch (err) {
      state.prefs.terminalApp = prevVal;
      syncTerminalPrefControls();
      showToast(`保存偏好失败：${err.message}`, true);
    }
  });

  el.selWtMode.addEventListener('change', async () => {
    const prevVal = state.prefs.wtMode;
    const nextVal = el.selWtMode.value;
    state.prefs.wtMode = nextVal;
    try {
      const res = await rpc.callServerTool('update_browser_prefs', { wtMode: nextVal });
      if (res?.structuredContent?.prefs) {
        state.prefs = { ...state.prefs, ...res.structuredContent.prefs };
      }
      showToast('Windows Terminal 窗口模式已保存');
    } catch (err) {
      state.prefs.wtMode = prevVal;
      el.selWtMode.value = prevVal;
      showToast(`保存偏好失败：${err.message}`, true);
    }
  });

  el.chkInternal.addEventListener('change', () => {
    state.includeInternal = el.chkInternal.checked;
    loadArtifacts();
  });

  el.btnBack.addEventListener('click', () => navigateHistory(-1));
  el.btnForward.addEventListener('click', () => navigateHistory(1));

  el.btnUp.addEventListener('click', () => {
    if (state.parentPath) {
      loadDirectory(state.parentPath);
    }
  });

  // Prevent pathInput blur from firing before click so clicking the toggle button cleanly closes edit mode.
  el.btnEditPath.addEventListener('mousedown', (e) => {
    e.preventDefault();
  });

  el.btnEditPath.addEventListener('click', () => {
    state.editingPath = !state.editingPath;
    renderBreadcrumbs();
    if (state.editingPath) {
      el.pathInput.focus();
      el.pathInput.select();
    } else if (typeof el.btnEditPath.focus === 'function') {
      el.btnEditPath.focus({ preventScroll: true });
    }
  });

  el.pathInput.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      const val = el.pathInput.value.trim();
      state.editingPath = false;
      renderBreadcrumbs();
      if (val) {
        if (typeof el.listContainer.focus === 'function') {
          el.listContainer.focus({ preventScroll: true });
        }
        loadDirectory(val);
      } else if (typeof el.btnEditPath.focus === 'function') {
        el.btnEditPath.focus({ preventScroll: true });
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      state.editingPath = false;
      renderBreadcrumbs();
      if (typeof el.btnEditPath.focus === 'function') {
        el.btnEditPath.focus({ preventScroll: true });
      }
    }
  });

  el.pathInput.addEventListener('blur', () => {
    if (state.editingPath) {
      state.editingPath = false;
      renderBreadcrumbs();
    }
  });

  el.btnPin.addEventListener('click', async () => {
    if (!state.currentPath) return;
    await togglePinPath(state.currentPath);
  });

  el.searchInput.addEventListener('input', () => {
    state.query = el.searchInput.value;
    el.btnClearSearch.style.display = state.query ? 'block' : 'none';
    cancelSearchTimer();
    searchTimer = setTimeout(() => {
      searchTimer = null;
      if (state.mode === 'directory') {
        loadDirectory(state.currentPath, { recordHistory: false, preserveQuery: true });
      } else {
        loadArtifacts();
      }
    }, 160);
  });

  el.btnClearSearch.addEventListener('click', () => {
    clearSearchState();
    el.searchInput.focus();
    if (state.mode === 'directory') {
      loadDirectory(state.currentPath, { recordHistory: false, preserveQuery: true });
    } else {
      loadArtifacts();
    }
  });

  el.btnRecursive.addEventListener('click', () => {
    state.recursiveSearch = !state.recursiveSearch;
    el.btnRecursive.setAttribute('aria-pressed', String(state.recursiveSearch));
    if (state.mode === 'directory' && state.query.trim()) {
      loadDirectory(state.currentPath, { recordHistory: false, preserveQuery: true });
    } else {
      showToast(state.recursiveSearch ? '已开启含子目录搜索（输入关键字生效）' : '已关闭含子目录搜索');
    }
  });

  el.selSort.addEventListener('change', () => {
    const [by, dir] = el.selSort.value.split(':');
    applySortChange(by, dir);
  });

  // Floating batch toolbar events.
  el.btnBatchAttach.addEventListener('click', () => {
    const selected = getSelectedItems();
    if (selected.length) actions.attachManyToContext(selected, '文件浏览器');
  });
  el.btnBatchCopyFiles.addEventListener('click', () => {
    const paths = getSelectedItems()
      .filter((it) => it.exists !== false && !it.isBrokenLink)
      .map((it) => it.path);
    actions.copyFiles(paths);
  });
  el.btnBatchCopyPaths.addEventListener('click', () => {
    const selected = getSelectedItems();
    if (!selected.length) return;
    actions.copyText(selected.map((it) => it.path).join('\n'), `已复制 ${selected.length} 条完整路径`);
  });
  el.btnBatchTrash.addEventListener('click', () => {
    const selected = getSelectedItems();
    if (selected.length) openTrashConfirmDialog(selected);
  });
  el.btnBatchSelectAll.addEventListener('click', selectAllItems);
  el.btnBatchClear.addEventListener('click', clearSelection);
  bindBatchToolbarRovingTabindex();

  // Quick Look dialog events.
  bindLightDismissDialog(el.quickLookDialog);
  el.btnQlClose.addEventListener('click', () => closeModalDialog(el.quickLookDialog));
  el.btnQlAux.addEventListener('click', () => {
    if (state.quickLookItem) actions.previewInAuxPane(state.quickLookItem);
  });
  el.btnQlReveal.addEventListener('click', () => {
    if (state.quickLookItem) actions.reveal(state.quickLookItem.path);
  });
  el.btnQlOpen.addEventListener('click', () => {
    if (state.quickLookItem) actions.openDefault(state.quickLookItem.path);
  });
  el.btnQlCopy.addEventListener('click', () => {
    if (state.quickLookItem) actions.copyText(state.quickLookItem.path, '已复制完整路径');
  });
  el.quickLookDialog.addEventListener('close', () => {
    state.quickLookItem = null;
  });

  // Action dialog (New Folder / Trash confirm) events.
  bindLightDismissDialog(el.actionDialog);
  el.btnActionCancel.addEventListener('click', () => closeModalDialog(el.actionDialog));
  el.btnActionConfirm.addEventListener('click', submitActionDialog);
  el.actionDialogInput.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      if (el.btnActionConfirm.disabled) return;
      submitActionDialog();
    }
  });
  el.actionDialog.addEventListener('close', () => {
    state.pendingDialogAction = null;
  });

  bindHorizontalWheel(el.rootsBar);
  bindHorizontalWheel(el.breadcrumbs);
}

function isAnyModalOpen() {
  return Boolean(
    el.quickLookDialog.open ||
    el.quickLookDialog.classList.contains('open') ||
    el.actionDialog.open ||
    el.actionDialog.classList.contains('open')
  );
}

function handleGlobalKeydown(e) {
  if (ctxMenu.isOpen()) {
    ctxMenu.handleKeydown(e);
    return;
  }

  if (isAnyModalOpen()) {
    return;
  }

  const tag = ((e.target && e.target.tagName) || '').toUpperCase();
  const isInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'l' && state.mode === 'directory') {
    e.preventDefault();
    state.editingPath = true;
    renderBreadcrumbs();
    el.pathInput.focus();
    el.pathInput.select();
    return;
  }

  if (isInput) return;

  if (e.altKey && e.key === 'ArrowLeft' && state.mode === 'directory') {
    e.preventDefault();
    navigateHistory(-1);
    return;
  }

  if (e.altKey && e.key === 'ArrowRight' && state.mode === 'directory') {
    e.preventDefault();
    navigateHistory(1);
    return;
  }

  if (e.altKey && e.key === 'ArrowUp' && state.mode === 'directory' && state.parentPath) {
    e.preventDefault();
    loadDirectory(state.parentPath);
    return;
  }

  if (e.key === 'F5') {
    e.preventDefault();
    if (state.mode === 'directory') {
      loadDirectory(state.currentPath, { recordHistory: false, preserveQuery: true, forceRefresh: true });
    } else {
      loadArtifacts({ forceRefresh: true });
    }
    return;
  }

  const items = getCurrentItems();
  if (!items.length) return;

  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
    e.preventDefault();
    selectAllItems();
    return;
  }

  if (e.key === 'Escape' && state.selectedPaths.size > 1) {
    e.preventDefault();
    if (state.selectedPath) selectItemByPath(state.selectedPath, false);
    else clearSelection();
    return;
  }

  const curIdx = items.findIndex((it) => samePath(it.path, state.selectedPath));

  if (!e.altKey && !e.ctrlKey && !e.metaKey && e.key === 'ArrowDown') {
    e.preventDefault();
    const next = curIdx < 0 ? 0 : Math.min(items.length - 1, curIdx + 1);
    if (e.shiftKey) selectRangeToPath(items[next].path, true);
    else selectItemByPath(items[next].path, true);
    return;
  }

  if (!e.altKey && !e.ctrlKey && !e.metaKey && e.key === 'ArrowUp') {
    e.preventDefault();
    const next = curIdx <= 0 ? 0 : curIdx - 1;
    if (e.shiftKey) selectRangeToPath(items[next].path, true);
    else selectItemByPath(items[next].path, true);
    return;
  }

  if (curIdx < 0) return;
  const selectedItem = items[curIdx];
  const selectedRow =
    Array.from(el.listContainer.querySelectorAll('.file-row')).find((r) => samePath(r.dataset.path, selectedItem.path)) ||
    el.listContainer.querySelector('.file-row.selected');

  const onInteractiveControl =
    tag === 'BUTTON' ||
    tag === 'A' ||
    (e.target && typeof e.target.closest === 'function' && (e.target.closest('button') || e.target.closest('a')));

  if (e.key === 'Enter') {
    if (onInteractiveControl) return;
    e.preventDefault();
    if (selectedItem.isDirectory) {
      if (state.prefs.folderDoubleClick === 'reveal') {
        actions.reveal(selectedItem.path, selectedRow);
      } else {
        loadDirectory(selectedItem.path);
      }
    } else {
      actions.reveal(selectedItem.path, selectedRow);
    }
    return;
  }

  if (e.key === ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (onInteractiveControl) return;
    e.preventDefault();
    openQuickLook(selectedItem);
    return;
  }

  if (e.key === 'F2' && state.mode === 'directory') {
    e.preventDefault();
    startInlineRename(selectedItem);
    return;
  }

  if (e.key === 'Delete' && state.mode === 'directory') {
    e.preventDefault();
    const targets = getSelectedItems();
    openTrashConfirmDialog(targets.length ? targets : [selectedItem]);
    return;
  }

  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'c') {
    const selText = window.getSelection ? window.getSelection().toString() : '';
    if (!selText) {
      e.preventDefault();
      const selected = getSelectedItems();
      if (selected.length > 1) {
        actions.copyText(selected.map((it) => it.path).join('\n'), `已复制 ${selected.length} 条完整路径`);
      } else {
        actions.copyText(selectedItem.path, '已复制完整路径');
      }
    }
    return;
  }

  if ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu') {
    e.preventDefault();
    if (selectedRow) {
      const r = selectedRow.getBoundingClientRect();
      openBrowserItemMenu(selectedItem, selectedRow, r.left + 48, r.bottom - 4, { focusFirst: true });
    }
  }
}

async function init() {
  bindToolbarEvents();
  window.addEventListener('keydown', handleGlobalKeydown);

  try {
    await rpc.connect();
    if (state.hasPayload) renderAll();
    else if (!state.receivedInitialResult && !state.receivedToolInput) recovery.schedule(1200);
    reportBrowserSize();
  } catch (err) {
    setEmptyMessage(el.listContainer, `与宿主通信失败：${err.message}`, 'empty-state');
  }
}

init();
