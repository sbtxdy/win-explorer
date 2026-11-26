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

  el.btnPrefs.addEventListener('click', () => {
    const isOpen = el.prefsBar.classList.toggle('open');
    el.btnPrefs.classList.toggle('active', isOpen);
    el.btnPrefs.setAttribute('aria-expanded', String(isOpen));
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
    }
  });

  el.pathInput.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') {
      const val = el.pathInput.value.trim();
      state.editingPath = false;
      renderBreadcrumbs();
      if (val) loadDirectory(val);
    } else if (e.key === 'Escape') {
      state.editingPath = false;
      renderBreadcrumbs();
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

  el.selSort.addEventListener('change', () => {
    const [by, dir] = el.selSort.value.split(':');
    state.sortBy = by;
    state.sortDir = dir;
    loadDirectory(state.currentPath, { recordHistory: false, preserveQuery: true });
  });

  bindHorizontalWheel(el.rootsBar);
  bindHorizontalWheel(el.breadcrumbs);
}

function handleGlobalKeydown(e) {
  if (ctxMenu.isOpen()) {
    ctxMenu.handleKeydown(e);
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

  const curIdx = items.findIndex((it) => samePath(it.path, state.selectedPath));

  if (!e.altKey && !e.ctrlKey && !e.metaKey && e.key === 'ArrowDown') {
    e.preventDefault();
    const next = curIdx < 0 ? 0 : Math.min(items.length - 1, curIdx + 1);
    selectItemByPath(items[next].path, true);
    return;
  }

  if (!e.altKey && !e.ctrlKey && !e.metaKey && e.key === 'ArrowUp') {
    e.preventDefault();
    const next = curIdx <= 0 ? 0 : curIdx - 1;
    selectItemByPath(items[next].path, true);
    return;
  }

  if (curIdx < 0) return;
  const selectedItem = items[curIdx];
  const selectedRow = el.listContainer.querySelector('.file-row.selected');

  if (e.key === 'Enter') {
    if (
      tag === 'BUTTON' ||
      tag === 'A' ||
      (e.target && typeof e.target.closest === 'function' && (e.target.closest('button') || e.target.closest('a')))
    ) {
      return;
    }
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

  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'c') {
    const selText = window.getSelection ? window.getSelection().toString() : '';
    if (!selText) {
      e.preventDefault();
      actions.copyText(selectedItem.path, '已复制完整路径');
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
