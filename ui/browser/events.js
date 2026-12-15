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
  if (hasNativeFocusGroup()) return;
  syncBatchToolbarTabindex();

  el.batchBar.addEventListener('focusin', (e) => {
    const btns = getVisibleBatchButtons();
    if (!btns.includes(e.target)) return;
    setBatchRovingTarget(e.target);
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
    setBatchRovingTarget(btns[next]);
    btns[next].focus();
  });
}

async function applySortChange(nextBy, nextDir) {
  state.sortBy = nextBy;
  state.sortDir = nextDir;
  syncSortControls();
  reloadIntendedView({ saveSort: true, directoryOnly: true });
}

function setActionDialogBusy(busy) {
  state.actionDialogBusy = Boolean(busy);
  el.btnActionConfirm.disabled = Boolean(busy);
  el.btnActionCancel.disabled = Boolean(busy);
  el.actionDialogInput.disabled = Boolean(busy);
  el.actionDialog.setAttribute('closedby', busy ? 'none' : 'any');
  el.actionDialog.setAttribute('aria-busy', busy ? 'true' : 'false');
}

async function submitActionDialog() {
  if (state.actionDialogBusy || el.btnActionConfirm.disabled) return;
  const pending = state.pendingDialogAction;
  if (!pending) return;
  const seq = actionDialogReqSeq;
  const isCurrentRequest = () => seq === actionDialogReqSeq;
  const closeAfterSubmit = () => {
    setActionDialogBusy(false);
    closeModalDialog(el.actionDialog);
  };
  if (pending.type === 'new_folder') {
    const name = el.actionDialogInput.value.trim();
    if (!name) {
      setActionDialogError('文件夹名称不能为空');
      triggerShake(el.actionDialogInput);
      el.actionDialogInput.focus();
      return;
    }
    setActionDialogError('');
    setActionDialogBusy(true);
    el.btnActionConfirm.textContent = '创建中…';
    try {
      const res = await rpc.callServerTool('create_directory', {
        parentDir: pending.parentDir,
        name,
      });
      if (isCurrentRequest()) {
        el.btnActionConfirm.textContent = '创建';
        closeAfterSubmit();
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
      if (isCurrentRequest()) {
        setActionDialogBusy(false);
        setActionDialogError(err?.message || '新建文件夹失败');
        triggerShake(el.actionDialogInput);
        el.actionDialogInput.focus();
      } else {
        showToast(`新建文件夹失败：${err?.message || '未知错误'}`, true);
      }
    } finally {
      if (isCurrentRequest()) {
        setActionDialogBusy(false);
        el.btnActionConfirm.textContent = '创建';
      }
    }
    return;
  }

  if (pending.type === 'trash') {
    const paths = pending.items.map((it) => it.path);
    const sourceDir = state.currentPath;
    setActionDialogBusy(true);
    el.btnActionConfirm.textContent = '移入中…';
    try {
      const res = await rpc.callServerTool('trash_entries', { paths }, { timeoutMs: 25000 });
      if (isCurrentRequest()) {
        el.btnActionConfirm.textContent = '移入回收站';
        closeAfterSubmit();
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
      const isCurrent = isCurrentRequest();
      if (isCurrent) {
        el.btnActionConfirm.textContent = '移入回收站';
        closeAfterSubmit();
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
      if (isCurrentRequest()) {
        setActionDialogBusy(false);
        el.btnActionConfirm.textContent = '移入回收站';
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
    reloadIntendedView({ forceRefresh: true });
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
        focusPrefsFallback(el.btnClearInvalidPins);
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
    setPrefsDrawerOpen(!el.prefsBar.classList.contains('open'));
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
        reloadIntendedView({ directoryOnly: true });
      },
    });
  });

  el.selFolderDbl.addEventListener('change', () => {
    persistBrowserPref('folderDoubleClick', el.selFolderDbl.value, {
      syncControl: () => {
        el.selFolderDbl.value = state.prefs.folderDoubleClick || 'enter';
        updateHintStrip();
      },
      successToast: '双击文件夹偏好已保存',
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
    loadArtifacts({ preserveQuery: true });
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
    if (isImeComposing(e)) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      const val = el.pathInput.value.trim();
      state.editingPath = false;
      renderBreadcrumbs();
      if (val) {
        if (typeof el.listContainer.focus === 'function') {
          el.listContainer.focus({ preventScroll: true });
        }
        loadDirectory(val, { manualPathInput: val });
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
      reloadIntendedView({ preserveQuery: true });
    }, 160);
  });

  el.searchInput.addEventListener('keydown', (e) => {
    if (isImeComposing(e)) return;
    if (e.key === 'Escape') {
      if (state.query || el.searchInput.value) {
        e.preventDefault();
        e.stopPropagation();
        clearSearchState();
        reloadIntendedView({ preserveQuery: true });
      } else {
        e.preventDefault();
        focusIfAvailable(el.listContainer);
      }
    }
  });

  el.btnClearSearch.addEventListener('click', () => {
    clearSearchState();
    el.searchInput.focus();
    reloadIntendedView({ preserveQuery: true });
  });

  el.btnRecursive.addEventListener('click', () => {
    state.recursiveSearch = !state.recursiveSearch;
    el.btnRecursive.setAttribute('aria-pressed', String(state.recursiveSearch));
    syncSearchPlaceholder();
    if ((viewIntent.mode || state.mode) === 'directory' && state.query.trim()) {
      reloadIntendedView({ preserveQuery: true, directoryOnly: true });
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
    if (selected.length) openTrashConfirmDialog(selected, el.btnBatchTrash);
  });
  el.btnBatchSelectAll.addEventListener('click', selectAllItems);
  el.btnBatchClear.addEventListener('click', () => clearSelectionWithUndo());
  bindBatchToolbarRovingTabindex();

  // Quick Look dialog events.
  if (el.btnQlPrev) {
    el.btnQlPrev.addEventListener('click', () => stepQuickLookItem(-1));
  }
  if (el.btnQlNext) {
    el.btnQlNext.addEventListener('click', () => stepQuickLookItem(1));
  }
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
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      if (e.key === 'ArrowUp') {
        if (stepQuickLookItem(-1)) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      } else if (e.key === 'ArrowDown') {
        if (stepQuickLookItem(1)) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }
    }
    if (e.key === '0' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const tag = ((e.target && e.target.tagName) || '').toUpperCase();
      if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
        const zoomCtrl = activeQuickLookZoomPan;
        if (zoomCtrl && typeof zoomCtrl.getState === 'function' && zoomCtrl.getState().zoomed) {
          e.preventDefault();
          e.stopPropagation();
          zoomCtrl.setZoom(1);
          return;
        }
      }
    }
    if (e.key === ' ' && !e.repeat && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.target !== el.quickLookDialog) {
        const tag = ((e.target && e.target.tagName) || '').toUpperCase();
        if (tag === 'BUTTON' || tag === 'A' || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'IFRAME' || tag === 'SUMMARY' || tag === 'DETAILS') return;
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
    const closeSeq = ++quickLookReqSeq;
    pendingQuickLookDir = null;
    lastQlNavIndex = null;
    cleanupActiveHtmlPreview();
    cleanupQuickLookZoomPan();
    state.quickLookItem = null;
    const clearClosedQuickLookDom = () => {
      if (closeSeq !== quickLookReqSeq || el.quickLookDialog.open) return;
      el.qlBody.replaceChildren();
      el.qlMeta.replaceChildren();
    };
    const anims = typeof el.quickLookDialog.getAnimations === 'function'
      ? el.quickLookDialog.getAnimations().filter((a) => a && a.playState !== 'finished')
      : [];
    if (anims.length > 0) {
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
        clearClosedQuickLookDom();
      });
    } else {
      clearClosedQuickLookDom();
    }
  });

  // Action dialog (New Folder / Trash confirm) events.
  el.btnActionCancel.addEventListener('click', () => {
    if (state.actionDialogBusy) return;
    closeModalDialog(el.actionDialog);
  });
  el.actionDialog.addEventListener('cancel', (e) => {
    if (state.actionDialogBusy) {
      e.preventDefault();
    }
  });
  el.btnActionConfirm.addEventListener('click', submitActionDialog);
  el.actionDialogInput.addEventListener('input', () => {
    setActionDialogError('');
  });
  el.actionDialogInput.addEventListener('keydown', (e) => {
    if (isImeComposing(e)) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      if (state.actionDialogBusy || el.btnActionConfirm.disabled) return;
      submitActionDialog();
    }
  });
  el.actionDialog.addEventListener('close', () => {
    if (el.actionDialog.open) return;
    actionDialogReqSeq += 1;
    state.pendingDialogAction = null;
    setActionDialogBusy(false);
    setActionDialogError('');
  });

  bindHorizontalWheel(el.rootsBar);
  bindHorizontalWheel(el.breadcrumbs);

  observeIndicatorResize(el.tabs, () => syncTabsIndicator({ immediate: true }), rpc.onTeardown);
}

function bindListEvents() {
  const resolveRow = (e) => {
    const row = e.target && typeof e.target.closest === 'function' ? e.target.closest('.file-row') : null;
    if (!row || !el.listContainer.contains(row)) return null;
    return row;
  };
  const isRenamingRow = (row) =>
    Boolean(state.renamingPath && row?.dataset?.path && samePath(state.renamingPath, row.dataset.path));

  el.listContainer.addEventListener('click', (e) => {
    const row = resolveRow(e);
    if (!row || isRenamingRow(row)) return;
    if (e.target?.closest?.('button, input')) return;
    const item = getBrowserItemByRow(row);
    if (!item) return;
    ctxMenu.close();
    if (e.shiftKey) {
      selectRangeToPath(item.path);
    } else if (e.ctrlKey || e.metaKey) {
      toggleSelectItem(item.path);
    } else {
      selectItemByPath(item.path, false);
    }
  });

  el.listContainer.addEventListener('dblclick', (e) => {
    const row = resolveRow(e);
    if (!row || isRenamingRow(row)) return;
    if (e.target?.closest?.('button') || e.target?.closest?.('input')) return;
    const item = getBrowserItemByRow(row);
    if (!item) return;
    e.preventDefault();
    ctxMenu.close();
    openBrowserItemDefault(item, row);
  });

  el.listContainer.addEventListener('contextmenu', (e) => {
    const row = resolveRow(e);
    if (!row || isRenamingRow(row)) return;
    const item = getBrowserItemByRow(row);
    if (!item) return;
    e.preventDefault();
    e.stopPropagation();
    if (!state.selectedPaths.has(normalizeUiPath(item.path))) {
      selectItemByPath(item.path, false);
    } else {
      state.selectedPath = item.path;
      syncSelectionDom();
    }
    openBrowserItemMenu(item, row, e.clientX, e.clientY);
  });

  el.listContainer.addEventListener('pointerover', (e) => {
    const row = resolveRow(e);
    if (!row || isRenamingRow(row)) return;
    ensureRowActions(row);
  });

  el.listContainer.addEventListener('focusin', (e) => {
    const row = resolveRow(e);
    if (!row || isRenamingRow(row)) return;
    ensureRowActions(row);
  });
}

function setPrefsDrawerOpen(nextOpen) {
  const isOpen = Boolean(nextOpen);
  const applyState = () => {
    el.prefsBar.classList.toggle('open', isOpen);
    el.btnPrefs.classList.toggle('active', isOpen);
    el.btnPrefs.setAttribute('aria-expanded', String(isOpen));
    if (isOpen) refreshCacheStatsUi();
  };
  applyState();
  reportBrowserSizeForTransition(el.prefsBar);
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
      setPrefsDrawerOpen(false);
      focusIfAvailable(el.btnPrefs);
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
    reloadIntendedView({ forceRefresh: true });
    return;
  }

  if (isContextMenuShortcut(e)) {
    const focusedChip = closestShortcutTarget(e, '.root-chip');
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

  if (e.key === 'Escape') {
    if (state.selectedPaths.size > 1) {
      e.preventDefault();
      clearSelectionWithUndo({ keepSinglePath: state.selectedPath || null });
      return;
    }
    if (state.query) {
      e.preventDefault();
      clearSearchState();
      reloadIntendedView({ preserveQuery: false });
      return;
    }
  }

  const items = getCurrentItems();
  if (!items.length) return;

  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
    e.preventDefault();
    selectAllItems();
    return;
  }

  const curIdx = items.findIndex((it) => samePath(it.path, state.selectedPath));

  if (!e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
    e.preventDefault();
    const next = e.key === 'ArrowDown'
      ? (curIdx < 0 ? 0 : Math.min(items.length - 1, curIdx + 1))
      : (curIdx <= 0 ? 0 : curIdx - 1);
    if (e.shiftKey) selectRangeToPath(items[next].path, true);
    else selectItemByPath(items[next].path, true);
    if (document.activeElement !== el.listContainer) focusIfAvailable(el.listContainer);
    announceBrowserRowSelection(items[next], next, items.length);
    return;
  }

  if (isContextMenuShortcut(e)) {
    const focusedRow = closestShortcutTarget(e, '.file-row');
    const focusedItem =
      focusedRow && el.listContainer.contains(focusedRow)
        ? getBrowserItemByRow(focusedRow)
        : null;
    const menuItem = focusedItem || (curIdx >= 0 ? items[curIdx] : null);
    const menuRow = focusedItem
      ? focusedRow
      : curIdx >= 0
        ? getBrowserRowByPath(menuItem.path) ||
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
    getBrowserRowByPath(selectedItem.path) ||
    el.listContainer.querySelector('.file-row.selected');

  const onInteractiveControl = isInteractiveControlTarget(e.target);
  const submittingRenamePath = state.renamingSubmitting ? state.renamingPath : null;
  const touchesSubmittingRename = (targets) =>
    Boolean(submittingRenamePath && targets.some((it) => it && samePath(it.path, submittingRenamePath)));

  if (e.key === 'Enter') {
    if (onInteractiveControl) return;
    e.preventDefault();
    if (touchesSubmittingRename([selectedItem])) return;
    openBrowserItemDefault(selectedItem, selectedRow);
    return;
  }

  if (e.key === ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (onInteractiveControl) return;
    e.preventDefault();
    if (touchesSubmittingRename([selectedItem])) return;
    openQuickLook(selectedItem, selectedRow);
    return;
  }

  if (e.key === 'F2' && state.mode === 'directory') {
    e.preventDefault();
    if (touchesSubmittingRename([selectedItem])) return;
    startInlineRename(selectedItem);
    return;
  }

  if (e.key === 'Delete' && state.mode === 'directory') {
    e.preventDefault();
    const selected = getSelectedItems();
    const targets = selected.length ? selected : [selectedItem];
    if (touchesSubmittingRename(targets)) return;
    openTrashConfirmDialog(targets);
    return;
  }

  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'c') {
    const selText = window.getSelection ? window.getSelection().toString() : '';
    if (!selText) {
      e.preventDefault();
      const selected = getSelectedItems();
      const targets = selected.length > 1 ? selected : [selectedItem];
      if (touchesSubmittingRename(targets)) return;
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

let browserConnectSeq = 0;
let browserDisposed = false;
rpc.onTeardown(() => {
  browserDisposed = true;
  browserConnectSeq += 1;
});

async function connectBrowser() {
  const seq = ++browserConnectSeq;
  try {
    await rpc.connect();
    if (browserDisposed || seq !== browserConnectSeq) return;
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
    if (browserDisposed || seq !== browserConnectSeq || state.hasPayload || state.receivedInitialResult) return;
    showBrowserErrorState(`与宿主通信失败：${err.message}`, () => {
      setEmptyMessage(el.listContainer, '正在重新连接文件浏览器服务…', 'empty-state');
      reportBrowserSize();
      connectBrowser();
    });
  }
}

function init() {
  bindToolbarEvents();
  bindListEvents();
  window.addEventListener('keydown', handleGlobalKeydown);
  connectBrowser();
}

init();
