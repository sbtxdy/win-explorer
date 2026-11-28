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
    if (e.altKey || e.ctrlKey || e.metaKey) return;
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
  const seq = actionDialogReqSeq;
  if (pending.type === 'new_folder') {
    const name = el.actionDialogInput.value.trim();
    if (!name) {
      setActionDialogError('文件夹名称不能为空');
      triggerShake(el.actionDialogInput);
      el.actionDialogInput.focus();
      return;
    }
    setActionDialogError('');
    el.btnActionConfirm.disabled = true;
    try {
      const res = await rpc.callServerTool('create_directory', {
        parentDir: pending.parentDir,
        name,
      });
      const isCurrent = seq === actionDialogReqSeq;
      if (isCurrent) {
        el.btnActionConfirm.disabled = false;
        closeModalDialog(el.actionDialog);
        focusIfAvailable(el.listContainer);
      }
      showToast(`已新建文件夹：${name}`);
      if (isStillInDirectoryView(pending.parentDir)) {
        await loadDirectory(state.currentPath, {
          recordHistory: false,
          preserveQuery: true,
          highlightPath: res?.structuredContent?.path || null,
        });
      }
    } catch (err) {
      if (seq === actionDialogReqSeq) {
        setActionDialogError(err?.message || '新建文件夹失败');
        triggerShake(el.actionDialogInput);
        el.actionDialogInput.focus();
      } else {
        showToast(`新建文件夹失败：${err?.message || '未知错误'}`, true);
      }
    } finally {
      if (seq === actionDialogReqSeq) {
        el.btnActionConfirm.disabled = false;
      }
    }
    return;
  }

  if (pending.type === 'trash') {
    const paths = pending.items.map((it) => it.path);
    const sourceDir = state.currentPath;
    el.btnActionConfirm.disabled = true;
    try {
      const res = await rpc.callServerTool('trash_entries', { paths }, { timeoutMs: 25000 });
      const isCurrent = seq === actionDialogReqSeq;
      if (isCurrent) {
        el.btnActionConfirm.disabled = false;
        closeModalDialog(el.actionDialog);
        clearSelection();
        if (typeof el.listContainer.focus === 'function') {
          el.listContainer.focus({ preventScroll: true });
        }
      }
      const sc = res?.structuredContent || {};
      const count = typeof sc.count === 'number' ? sc.count : paths.length;
      const skipped = typeof sc.skipped === 'number' ? sc.skipped : 0;
      const skipNote = skipped > 0 ? `（跳过 ${skipped} 个失效路径）` : '';
      if (count === 0) {
        showToast(skipped > 0 ? `没有项目被移入回收站${skipNote}` : '没有项目被移入回收站', true);
      } else {
        showToast((count > 1 ? `已将 ${count} 项移入回收站` : '已移入回收站') + skipNote);
      }
      if (isStillInDirectoryView(sourceDir)) {
        await loadDirectory(state.currentPath, { recordHistory: false, preserveQuery: true });
      }
    } catch (err) {
      const isCurrent = seq === actionDialogReqSeq;
      if (isCurrent) {
        el.btnActionConfirm.disabled = false;
        closeModalDialog(el.actionDialog);
      }
      showToast(`移入回收站失败：${err.message}`, true);
      if (isStillInDirectoryView(sourceDir)) {
        await loadDirectory(state.currentPath, { recordHistory: false, preserveQuery: true });
      }
      if (isCurrent && !el.actionDialog.open) {
        const activeEl = document.activeElement;
        if (
          isFocusLost(activeEl) ||
          activeEl === el.btnActionConfirm ||
          activeEl === el.btnActionCancel ||
          activeEl === el.actionDialogInput ||
          el.actionDialog.contains(activeEl)
        ) {
          focusIfAvailable(el.listContainer);
        }
      }
    } finally {
      if (seq === actionDialogReqSeq) {
        el.btnActionConfirm.disabled = false;
      }
    }
  }
}

function bindToolbarEvents() {
  el.tabDir.addEventListener('click', () => {
    switchBrowserTab('directory');
  });

  el.tabArtifacts.addEventListener('click', () => {
    switchBrowserTab('artifacts');
  });

  const bindTabArrow = (tabEl, siblingEl) => {
    tabEl.addEventListener('keydown', (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      let target = null;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') target = siblingEl;
      else if (e.key === 'Home') target = el.tabDir;
      else if (e.key === 'End') target = el.tabArtifacts;
      if (!target) return;
      e.preventDefault();
      e.stopPropagation();
      if (target !== tabEl) {
        tabEl.tabIndex = -1;
        target.tabIndex = 0;
        target.focus();
        target.click();
      }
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
    const wasFocused = document.activeElement === el.btnClearInvalidPins;
    el.btnClearInvalidPins.disabled = true;
    try {
      await enqueuePinMutation(async () => {
        try {
          const res = await rpc.callServerTool('update_browser_prefs', { clearInvalidPins: true });
          applyPinMutationPayload(res.structuredContent);
          const removed = res?.structuredContent?.removedPins ?? 0;
          showToast(`已清理 ${removed} 个失效收藏`);
        } catch (err) {
          showToast(`清理收藏失败：${err.message}`, true);
        }
      });
    } finally {
      el.btnClearInvalidPins.disabled = false;
      if (wasFocused && isFocusLost()) {
        const prefsOpen = el.prefsBar.classList.contains('open');
        if (!(prefsOpen && (focusIfAvailable(el.btnClearInvalidPins) || focusIfAvailable(el.btnCleanCache)))) {
          focusIfAvailable(el.btnPrefs);
        }
      }
    }
  });

  el.btnCleanCache.addEventListener('click', cleanPastedCache);

  for (const barEl of [el.prefsBar, el.batchBar]) {
    if (!barEl) continue;
    const onLayoutTransitionDone = (e) => {
      if (e && e.target && e.target !== barEl) return;
      if (e && e.propertyName && !LAYOUT_TRANSITION_PROPS.has(e.propertyName)) return;
      scheduleBrowserSizeSync(barEl);
    };
    barEl.addEventListener('transitionend', onLayoutTransitionDone);
    barEl.addEventListener('transitioncancel', onLayoutTransitionDone);
  }

  el.btnPrefs.addEventListener('click', () => {
    const isOpen = el.prefsBar.classList.toggle('open');
    el.btnPrefs.classList.toggle('active', isOpen);
    el.btnPrefs.setAttribute('aria-expanded', String(isOpen));
    if (isOpen) refreshCacheStatsUi();
    reportBrowserSizeForTransition(el.prefsBar);
  });

  let prefSaveSeq = 0;
  const prefLatestSeq = new Map();

  async function persistBrowserPref(key, nextVal, { syncControl, onSuccess, successToast } = {}) {
    if (!prefBaseline.has(key)) prefBaseline.set(key, state.prefs[key]);
    const seq = ++prefSaveSeq;
    prefLatestSeq.set(key, seq);
    state.prefs[key] = nextVal;
    if (syncControl) syncControl();
    try {
      const res = await rpc.callServerTool('update_browser_prefs', { [key]: nextVal });
      const returned = res?.structuredContent?.prefs;
      if (prefLatestSeq.get(key) !== seq) {
        if (prefBaseline.has(key)) {
          prefBaseline.set(key, returned && key in returned ? returned[key] : nextVal);
        }
        return;
      }
      prefBaseline.delete(key);
      if (returned && typeof returned === 'object') {
        for (const [k, v] of Object.entries(returned)) {
          if (k !== 'pinnedPaths' && (k === key || !prefBaseline.has(k))) {
            state.prefs[k] = v;
          }
        }
      }
      if (syncControl) syncControl();
      if (onSuccess) onSuccess();
      if (successToast) showToast(successToast);
    } catch (err) {
      if (prefLatestSeq.get(key) !== seq) return;
      state.prefs[key] = prefBaseline.get(key);
      prefBaseline.delete(key);
      if (syncControl) syncControl();
      showToast(`保存偏好失败：${err.message}`, true);
    }
  }

  el.chkHidden.addEventListener('change', () => {
    persistBrowserPref('showHidden', el.chkHidden.checked, {
      syncControl: () => {
        el.chkHidden.checked = Boolean(state.prefs.showHidden);
      },
      onSuccess: () => {
        if (state.mode === 'directory') {
          loadDirectory(state.currentPath, { recordHistory: false, preserveQuery: true });
        }
      },
    });
  });

  el.selFolderDbl.addEventListener('change', () => {
    persistBrowserPref('folderDoubleClick', el.selFolderDbl.value, {
      syncControl: () => {
        el.selFolderDbl.value = state.prefs.folderDoubleClick || 'enter';
      },
    });
  });

  el.selTerminalApp.addEventListener('change', () => {
    persistBrowserPref('terminalApp', el.selTerminalApp.value, {
      syncControl: syncTerminalPrefControls,
      successToast: '终端偏好已保存',
    });
  });

  el.selWtMode.addEventListener('change', () => {
    persistBrowserPref('wtMode', el.selWtMode.value, {
      syncControl: syncTerminalPrefControls,
      successToast: 'Windows Terminal 窗口模式已保存',
    });
  });

  el.chkInternal.addEventListener('change', () => {
    state.includeInternal = el.chkInternal.checked;
    loadArtifacts();
  });

  el.btnBack.addEventListener('click', () => navigateHistory(-1));
  el.btnForward.addEventListener('click', () => navigateHistory(1));

  el.btnUp.addEventListener('click', () => {
    if (state.parentPath) {
      loadDirectory(state.parentPath, { navDirection: 'back' });
    }
  });

  el.breadcrumbs.addEventListener('click', (e) => {
    if (e.target !== el.breadcrumbs || state.mode !== 'directory' || state.editingPath) return;
    state.editingPath = true;
    renderBreadcrumbs();
    el.pathInput.focus();
    el.pathInput.select();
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
    el.btnClearSearch.style.display = state.query ? 'inline-flex' : 'none';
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

  el.searchInput.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape' && (state.query || el.searchInput.value)) {
      e.preventDefault();
      e.stopPropagation();
      clearSearchState();
      if (state.mode === 'directory') {
        loadDirectory(state.currentPath, { recordHistory: false, preserveQuery: true });
      } else {
        loadArtifacts();
      }
    }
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
    syncSearchPlaceholder();
    if (state.mode === 'directory' && state.query.trim()) {
      loadDirectory(state.currentPath, { recordHistory: false, preserveQuery: true });
    } else if (state.recursiveSearch) {
      focusIfAvailable(el.searchInput);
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
  el.btnBatchCopyFiles.addEventListener('click', async () => {
    const paths = getSelectedItems()
      .filter((it) => it.exists !== false && !it.isBrokenLink)
      .map((it) => it.path);
    if (await actions.copyFiles(paths)) flashButtonCopied(el.btnBatchCopyFiles);
  });
  el.btnBatchCopyPaths.addEventListener('click', async () => {
    const selected = getSelectedItems();
    if (!selected.length) return;
    const ok = await actions.copyText(selected.map((it) => it.path).join('\n'), `已复制 ${selected.length} 条完整路径`);
    if (ok) flashButtonCopied(el.btnBatchCopyPaths);
  });
  el.btnBatchTrash.addEventListener('click', () => {
    const selected = getSelectedItems();
    if (selected.length) openTrashConfirmDialog(selected);
  });
  el.btnBatchSelectAll.addEventListener('click', selectAllItems);
  el.btnBatchClear.addEventListener('click', clearSelection);
  bindBatchToolbarRovingTabindex();

  // Quick Look dialog events.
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
  el.btnQlCopy.addEventListener('click', async () => {
    if (state.quickLookItem) {
      const ok = await actions.copyText(state.quickLookItem.path, '已复制完整路径');
      if (ok) flashButtonCopied(el.btnQlCopy);
    }
  });
  el.quickLookDialog.addEventListener('keydown', (e) => {
    if (e.key === ' ' && !e.repeat && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.target !== el.quickLookDialog) {
        const tag = ((e.target && e.target.tagName) || '').toUpperCase();
        if (tag === 'BUTTON' || tag === 'A' || tag === 'INPUT' || tag === 'TEXTAREA') return;
        if (el.qlBody && typeof el.qlBody.contains === 'function' && el.qlBody.contains(e.target)) {
          if (el.qlBody.scrollHeight > el.qlBody.clientHeight) return;
        }
      }
      e.preventDefault();
      e.stopPropagation();
      closeModalDialog(el.quickLookDialog);
    }
  });
  el.quickLookDialog.addEventListener('close', () => {
    state.quickLookItem = null;
  });

  // Action dialog (New Folder / Trash confirm) events.
  el.btnActionCancel.addEventListener('click', () => closeModalDialog(el.actionDialog));
  el.btnActionConfirm.addEventListener('click', submitActionDialog);
  el.actionDialogInput.addEventListener('input', () => {
    setActionDialogError('');
  });
  el.actionDialogInput.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      if (el.btnActionConfirm.disabled) return;
      submitActionDialog();
    }
  });
  el.actionDialog.addEventListener('close', () => {
    actionDialogReqSeq += 1;
    state.pendingDialogAction = null;
    el.btnActionConfirm.disabled = false;
    setActionDialogError('');
  });

  bindHorizontalWheel(el.rootsBar);
  bindHorizontalWheel(el.breadcrumbs);

  if (el.tabs && typeof ResizeObserver !== 'undefined') {
    const tabsObserver = new ResizeObserver(syncTabsIndicator);
    tabsObserver.observe(el.tabs);
    rpc.onTeardown(() => tabsObserver.disconnect());
  }
}

function isAnyModalOpen() {
  return Boolean(el.quickLookDialog.open || el.actionDialog.open);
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
    if (!state.editingPath) {
      state.editingPath = true;
      renderBreadcrumbs();
    }
    el.pathInput.focus();
    el.pathInput.select();
    return;
  }

  if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
    e.preventDefault();
    el.searchInput.focus();
    if (typeof el.searchInput.select === 'function') el.searchInput.select();
    return;
  }

  if (e.key === 'Escape' && el.prefsBar.classList.contains('open')) {
    if (!isInput || el.prefsBar.contains(e.target)) {
      e.preventDefault();
      el.prefsBar.classList.remove('open');
      el.btnPrefs.classList.remove('active');
      el.btnPrefs.setAttribute('aria-expanded', 'false');
      focusIfAvailable(el.btnPrefs);
      reportBrowserSizeForTransition(el.prefsBar);
      return;
    }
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
    loadDirectory(state.parentPath, { navDirection: 'back' });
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

  if (isContextMenuShortcut(e)) {
    const targetEl = e.target && typeof e.target.closest === 'function' ? e.target : document.activeElement;
    const focusedChip = targetEl && typeof targetEl.closest === 'function' ? targetEl.closest('.root-chip') : null;
    if (focusedChip && el.rootsBar.contains(focusedChip)) {
      const root = state.roots.find((r) => samePath(r.path, focusedChip.dataset?.path));
      if (root) {
        e.preventDefault();
        openAnchoredMenu(
          focusedChip,
          (x, y, options) => openRootContextMenu(root, focusedChip, x, y, options),
          { offsetX: 8, offsetY: 2, scrollOptions: { block: 'nearest', inline: 'nearest' } }
        );
        return;
      }
    }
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
    if (document.activeElement !== el.listContainer) focusIfAvailable(el.listContainer);
    announceBrowserRowSelection(items[next], next, items.length);
    return;
  }

  if (!e.altKey && !e.ctrlKey && !e.metaKey && e.key === 'ArrowUp') {
    e.preventDefault();
    const next = curIdx <= 0 ? 0 : curIdx - 1;
    if (e.shiftKey) selectRangeToPath(items[next].path, true);
    else selectItemByPath(items[next].path, true);
    if (document.activeElement !== el.listContainer) focusIfAvailable(el.listContainer);
    announceBrowserRowSelection(items[next], next, items.length);
    return;
  }

  if (isContextMenuShortcut(e)) {
    const targetEl = e.target && typeof e.target.closest === 'function' ? e.target : document.activeElement;
    const focusedRow = targetEl && typeof targetEl.closest === 'function' ? targetEl.closest('.file-row') : null;
    const focusedItem =
      focusedRow && el.listContainer.contains(focusedRow)
        ? items.find((it) => samePath(it.path, focusedRow.dataset?.path))
        : null;
    const menuItem = focusedItem || (curIdx >= 0 ? items[curIdx] : null);
    const menuRow = focusedItem
      ? focusedRow
      : curIdx >= 0
        ? Array.from(el.listContainer.querySelectorAll('.file-row')).find((r) => samePath(r.dataset.path, menuItem.path)) ||
          el.listContainer.querySelector('.file-row.selected')
        : null;
    if (menuItem && menuRow) {
      e.preventDefault();
      openAnchoredMenu(
        menuRow,
        (x, y, options) => openBrowserItemMenu(menuItem, menuRow, x, y, options),
        { offsetX: 48, offsetY: -4 }
      );
    }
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
}

function announceBrowserRowSelection(item, index, total) {
  if (!item) return;
  const name = item.name || item.path || '';
  const kind = item.isDirectory ? '文件夹' : '文件';
  const multiCount = state.selectedPaths.size;
  const multiText = multiCount > 1 ? `，已选 ${multiCount} 项` : '';
  announceAria(`${name}，${kind}${multiText}，第 ${index + 1} / ${total} 项`);
}

async function init() {
  bindToolbarEvents();
  window.addEventListener('keydown', handleGlobalKeydown);

  try {
    await rpc.connect();
    if (state.hasPayload) {
      if (!state.renamingPath && !state.editingPath) {
        renderAll();
      } else {
        renderTabsAndToolbar();
        renderRoots();
        if (state.mode === 'directory' && !state.editingPath) renderBreadcrumbs();
        if (!state.renamingPath) renderList();
      }
    } else if (!state.receivedInitialResult && !state.receivedToolInput) {
      recovery.schedule(1200);
    }
    reportBrowserSize();
  } catch (err) {
    setEmptyMessage(el.listContainer, `与宿主通信失败：${err.message}`, 'empty-state');
  }
}

init();
