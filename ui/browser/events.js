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
  if (pending.type === 'new_file') {
    const name = el.actionDialogInput.value.trim();
    if (!name) {
      setActionDialogError('文件名称不能为空');
      triggerShake(el.actionDialogInput);
      el.actionDialogInput.focus();
      return;
    }
    setActionDialogError('');
    setActionDialogBusy(true);
    el.btnActionConfirm.textContent = '创建中…';
    try {
      const res = await rpc.callServerTool('create_file', {
        parentDir: pending.parentDir,
        name,
      });
      if (isCurrentRequest()) {
        el.btnActionConfirm.textContent = '创建';
        closeAfterSubmit();
        focusIfAvailable(el.listContainer);
      }
      showToast(`已新建文件：${name}`);
      if (isStillInDirectoryView(pending.parentDir)) {
        await loadDirectory(state.currentPath, {
          recordHistory: false,
          preserveQuery: true,
          highlightPath: res?.structuredContent?.path || null,
        });
      }
    } catch (err) {
      const errText = humanizeErrorMessage(err, '新建文件失败');
      if (isCurrentRequest()) {
        setActionDialogBusy(false);
        setActionDialogError(errText);
        triggerShake(el.actionDialogInput);
        el.actionDialogInput.focus();
      } else {
        showToast(`新建文件失败：${errText}`, true);
      }
    } finally {
      if (isCurrentRequest()) {
        setActionDialogBusy(false);
        el.btnActionConfirm.textContent = '创建';
      }
    }
    return;
  }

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
      const errText = humanizeErrorMessage(err, '新建文件夹失败');
      if (isCurrentRequest()) {
        setActionDialogBusy(false);
        setActionDialogError(errText);
        triggerShake(el.actionDialogInput);
        el.actionDialogInput.focus();
      } else {
        showToast(`新建文件夹失败：${errText}`, true);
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
      const failed = Array.isArray(sc.failed) ? sc.failed : [];
      const lockingProcesses = Array.isArray(sc.lockingProcesses) ? sc.lockingProcesses : [];
      const serverText = Array.isArray(res?.content)
        ? res.content
            .map((part) => (part && typeof part.text === 'string' ? part.text.trim() : ''))
            .filter(Boolean)
            .join(' ')
        : '';
      const formatLockingProcesses = (procs) => {
        const labels = procs
          .map((p) => {
            if (typeof p === 'string') return p.trim();
            if (!p || typeof p !== 'object') return '';
            const name = typeof p.name === 'string' ? p.name.trim() : '';
            const pid = p.pid !== undefined && p.pid !== null ? `PID ${p.pid}` : '';
            return name && pid ? `${name} (${pid})` : (name || pid);
          })
          .filter(Boolean);
        return labels.length > 0 ? `可能被 ${labels.join('、')} 占用` : '';
      };
      const skipNote = skipped > 0 ? `（跳过 ${skipped} 个失效路径）` : '';
      if (failed.length > 0) {
        const lockHint = formatLockingProcesses(lockingProcesses);
        let errToast = serverText;
        if (errToast) {
          if (lockHint && !errToast.includes('占用')) {
            errToast = `${errToast}（${lockHint}）`;
          }
        } else {
          const baseMsg = count > 0
            ? `已移入回收站 ${count} 项，另有 ${failed.length} 项失败`
            : `移入回收站失败（${failed.length} 项失败）`;
          const details = [];
          if (skipped > 0) details.push(`跳过 ${skipped} 个失效路径`);
          if (lockHint) details.push(lockHint);
          errToast = details.length > 0 ? `${baseMsg}（${details.join('，')}）` : baseMsg;
        }
        showToast(errToast, true);
      } else if (count === 0) {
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
      const errText = humanizeErrorMessage(err, '移入回收站失败');
      showToast(errText.includes('移入回收站') ? errText : `移入回收站失败：${errText}`, true);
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

  if (el.btnNewFile) el.btnNewFile.addEventListener('click', openNewFileDialog);
  el.btnNewFolder.addEventListener('click', openNewFolderDialog);
  if (el.btnPaste) el.btnPaste.addEventListener('click', () => pasteIntoCurrentDir());

  el.btnOpenCurrent.addEventListener('click', () => {
    if (state.currentPath) {
      actions.openFolder(state.currentPath);
    }
  });

  el.btnRefresh.addEventListener('click', () => {
    reloadIntendedView({ forceRefresh: true });
  });

  if (el.btnTogglePreviewPane) {
    el.btnTogglePreviewPane.addEventListener('click', () => {
      const nextOpen = state.prefs.previewPaneOpen === false;
      persistBrowserPref('previewPaneOpen', nextOpen, {
        syncControl: () => syncSplitPreviewLayout(),
      });
    });
  }

  if (el.btnViewMode) {
    el.btnViewMode.addEventListener('click', () => {
      if (state.mode !== 'directory') return;
      const nextMode = state.prefs.browserViewMode === 'grid' ? 'list' : 'grid';
      persistBrowserPref('browserViewMode', nextMode, {
        syncControl: () => {
          syncViewModeButton();
          const shouldGrid = isGridViewActive();
          if (el.listContainer.classList.contains('is-grid-view') !== shouldGrid) {
            renderList();
            if (window.WinExplorerMotion) {
              window.WinExplorerMotion.animateDirectionalEnter(el.listContainer, 'fade', {
                duration: window.WinExplorerMotion.MOTION_DURATIONS.enterFast,
              });
            }
            reportBrowserSize();
          }
        },
      });
    });
  }

  if (el.previewSplitter) {
    let splitDragActive = false;
    let splitDragPointerId = null;
    let splitDragStartX = 0;
    let splitDragStartWidth = PREVIEW_PANE_DEFAULT_WIDTH;
    let splitDragWidth = PREVIEW_PANE_DEFAULT_WIDTH;
    let splitKeySaveTimer = null;
    let splitKeyPendingWidth = null;

    const cancelSplitKeySave = () => {
      clearTimeout(splitKeySaveTimer);
      splitKeySaveTimer = null;
      splitKeyPendingWidth = null;
    };
    rpc.onTeardown(cancelSplitKeySave);

    const releaseSplitCapture = (ptrId) => {
      if (ptrId === null || typeof el.previewSplitter.releasePointerCapture !== 'function') return;
      try {
        el.previewSplitter.releasePointerCapture(ptrId);
      } catch {
        // Ignore synthetic pointer capture errors.
      }
    };

    const finishSplitDrag = (e) => {
      if (!splitDragActive) return;
      const ptrId = e && typeof e.pointerId === 'number' ? e.pointerId : null;
      if (splitDragPointerId !== null && ptrId !== null && ptrId !== splitDragPointerId) return;
      const committed = splitDragWidth;
      const initial = splitDragStartWidth;
      const capturedId = splitDragPointerId;
      splitDragActive = false;
      splitDragPointerId = null;
      releaseSplitCapture(capturedId);
      el.previewSplitter.classList.remove('is-dragging');
      if (el.app) el.app.classList.remove('is-resizing-pane');
      if (committed !== initial) {
        persistBrowserPref('previewPaneWidth', committed, {
          syncControl: () => applyPreviewPaneWidth(state.prefs.previewPaneWidth),
        });
      }
    };
    cancelActiveSplitDrag = () => {
      cancelSplitKeySave();
      if (!splitDragActive) return;
      const capturedId = splitDragPointerId;
      splitDragActive = false;
      splitDragPointerId = null;
      releaseSplitCapture(capturedId);
      el.previewSplitter.classList.remove('is-dragging');
      if (el.app) el.app.classList.remove('is-resizing-pane');
    };

    el.previewSplitter.addEventListener('pointerdown', (e) => {
      if (!isSplitPreviewActive()) return;
      if (typeof e.button === 'number' && e.button !== 0) return;
      cancelSplitKeySave();
      splitDragActive = true;
      splitDragPointerId = typeof e.pointerId === 'number' ? e.pointerId : null;
      splitDragStartX = Number(e.clientX) || 0;
      const renderedW = el.previewPane?.getBoundingClientRect?.()?.width || 0;
      const maxW = getEffectiveMaxPreviewPaneWidth();
      splitDragStartWidth = clampPreviewPaneWidth(
        renderedW >= PREVIEW_PANE_MIN_WIDTH ? renderedW : state.prefs.previewPaneWidth,
        maxW
      );
      splitDragWidth = splitDragStartWidth;
      el.previewSplitter.classList.add('is-dragging');
      if (el.app) el.app.classList.add('is-resizing-pane');
      if (splitDragPointerId !== null && typeof el.previewSplitter.setPointerCapture === 'function') {
        try {
          el.previewSplitter.setPointerCapture(splitDragPointerId);
        } catch {
          // Ignore synthetic pointer capture errors.
        }
      }
      if (typeof e.preventDefault === 'function') e.preventDefault();
    });

    el.previewSplitter.addEventListener('pointermove', (e) => {
      if (!splitDragActive) return;
      const ptrId = typeof e.pointerId === 'number' ? e.pointerId : null;
      if (splitDragPointerId !== null && ptrId !== null && ptrId !== splitDragPointerId) return;
      const dx = (Number(e.clientX) || 0) - splitDragStartX;
      splitDragWidth = applyPreviewPaneWidth(splitDragStartWidth - dx, getEffectiveMaxPreviewPaneWidth());
    });

    el.previewSplitter.addEventListener('pointerup', finishSplitDrag);
    el.previewSplitter.addEventListener('pointercancel', finishSplitDrag);
    el.previewSplitter.addEventListener('lostpointercapture', finishSplitDrag);

    el.previewSplitter.addEventListener('keydown', (e) => {
      if (!isSplitPreviewActive() || e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      e.stopPropagation();
      const maxW = getEffectiveMaxPreviewPaneWidth();
      const baseW = splitKeyPendingWidth !== null ? splitKeyPendingWidth : state.prefs.previewPaneWidth;
      const cur = clampPreviewPaneWidth(baseW, maxW);
      const next = clampPreviewPaneWidth(cur + (e.key === 'ArrowLeft' ? 20 : -20), maxW);
      if (next === cur) return;
      splitKeyPendingWidth = next;
      applyPreviewPaneWidth(next, maxW);
      clearTimeout(splitKeySaveTimer);
      splitKeySaveTimer = setTimeout(() => {
        splitKeySaveTimer = null;
        const targetW = splitKeyPendingWidth;
        splitKeyPendingWidth = null;
        if (browserDisposed || targetW === null) return;
        persistBrowserPref('previewPaneWidth', targetW, {
          syncControl: () => applyPreviewPaneWidth(state.prefs.previewPaneWidth),
        });
      }, 200);
    });
  }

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
          showToast(`清理收藏失败：${humanizeErrorMessage(err)}`, true);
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

  if (el.artifactsCats) {
    el.artifactsCats.addEventListener('click', (e) => {
      const btn = e.target && typeof e.target.closest === 'function'
        ? e.target.closest('[data-artifact-cat]')
        : null;
      if (!btn || !el.artifactsCats.contains(btn)) return;
      const nextCat = btn.dataset.artifactCat || 'all';
      if (state.artifactCategory === nextCat) return;
      state.artifactCategory = nextCat;
      pruneSelectionToCurrentItems();
      renderList();
      reportBrowserSize();
    });
  }

  if (el.btnArtifactsGroup) {
    el.btnArtifactsGroup.addEventListener('click', () => {
      state.artifactGroupByConv = !state.artifactGroupByConv;
      pruneSelectionToCurrentItems();
      renderList();
      reportBrowserSize();
    });
  }

  let prefSaveSeq = 0;
  const prefLatestSeq = new Map();

  async function persistBrowserPref(key, nextVal, { syncControl, onSuccess, successToast } = {}) {
    if (!prefBaseline.has(key)) prefBaseline.set(key, state.prefs[key]);
    const seq = ++prefSaveSeq;
    const startPrefEpoch = prefEpoch;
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
      prefEpoch += 1;
      prefKeyEpoch.set(key, prefEpoch);
      if (returned && typeof returned === 'object') {
        for (const [k, v] of Object.entries(returned)) {
          if (k === 'pinnedPaths' || k === 'pinnedConversationIds') continue;
          if (k !== key && (prefBaseline.has(k) || (prefKeyEpoch.get(k) || 0) > startPrefEpoch)) continue;
          state.prefs[k] = v;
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
      showToast(`保存偏好失败：${humanizeErrorMessage(err)}`, true);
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

  if (el.selEditorApp) {
    el.selEditorApp.addEventListener('change', () => {
      persistBrowserPref('editorApp', el.selEditorApp.value, {
        syncControl: syncTerminalPrefControls,
        successToast: '外部编辑器偏好已保存',
      });
    });
  }

  el.chkInternal.addEventListener('change', () => {
    state.includeInternal = Boolean(el.chkInternal.checked);
    loadArtifacts({
      preserveQuery: true,
      onError: () => {
        state.includeInternal = committedIncludeInternal;
        el.chkInternal.checked = committedIncludeInternal;
      },
    });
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

  // Floating batch toolbar & overflow popover menu events.
  el.btnBatchAttach.addEventListener('click', () => {
    const selected = getSelectedItems();
    if (selected.length) {
      actions.attachManyToContext(selected, '文件浏览器', { triggerEl: el.btnBatchAttach });
    }
  });
  if (el.btnBatchChat) {
    el.btnBatchChat.addEventListener('click', () => {
      closeBatchMoreMenu();
      const selected = getSelectedItems();
      if (selected.length && typeof actions.startNewConversationMany === 'function') {
        actions.startNewConversationMany(selected, el.btnBatchChat, '文件浏览器');
      }
    });
  }
  el.btnBatchCopyFiles.addEventListener('click', async () => {
    const paths = getSelectedItems()
      .filter((it) => it.exists !== false && !it.isBrokenLink)
      .map((it) => it.path);
    clearCutVisualState();
    if (await actions.copyFiles(paths)) flashButtonCopied(el.btnBatchCopyFiles);
  });
  if (el.btnBatchCut) {
    el.btnBatchCut.addEventListener('click', () => {
      closeBatchMoreMenu();
      const selected = getSelectedItems();
      if (selected.length) cutBrowserItems(selected);
    });
  }
  if (el.btnBatchZip) {
    el.btnBatchZip.addEventListener('click', () => {
      if (state.zipBusy) return;
      closeBatchMoreMenu();
      const selected = getSelectedItems();
      if (selected.length) compressBrowserItemsToZip(selected);
    });
  }
  if (el.btnBatchZipCopy) {
    el.btnBatchZipCopy.addEventListener('click', () => {
      if (state.zipBusy) return;
      closeBatchMoreMenu();
      const selected = getSelectedItems();
      if (selected.length) {
        compressBrowserItemsToZip(selected, { copyToClipboard: true, triggerEl: el.btnBatchZipCopy });
      }
    });
  }
  if (el.btnBatchReveal) {
    el.btnBatchReveal.addEventListener('click', () => {
      closeBatchMoreMenu();
      const existing = getSelectedItems().filter((it) => it.exists !== false && !it.isBrokenLink);
      if (existing.length > 1 && typeof actions.revealMany === 'function') {
        actions.revealMany(existing, el.btnBatchReveal);
      }
    });
  }
  if (el.btnBatchCompare) {
    el.btnBatchCompare.addEventListener('click', () => {
      closeBatchMoreMenu();
      const files = getSelectedItems().filter((it) => !it.isDirectory && it.exists !== false && !it.isBrokenLink);
      if (files.length === 2) actions.compareFiles(files[0], files[1]);
    });
  }
  el.btnBatchCopyPaths.addEventListener('click', async () => {
    closeBatchMoreMenu();
    const selected = getSelectedItems();
    if (!selected.length) return;
    const ok = await actions.copyText(selected.map((it) => it.path).join('\n'), `已复制 ${selected.length} 条完整路径`);
    if (ok) flashButtonCopied(el.btnBatchCopyPaths);
  });
  el.btnBatchTrash.addEventListener('click', () => {
    closeBatchMoreMenu();
    const selected = getSelectedItems();
    if (selected.length) openTrashConfirmDialog(selected, el.btnBatchTrash);
  });
  el.btnBatchSelectAll.addEventListener('click', () => {
    closeBatchMoreMenu();
    selectAllItems();
  });
  el.btnBatchClear.addEventListener('click', () => {
    closeBatchMoreMenu();
    clearSelectionWithUndo();
  });
  if (el.btnBatchMore && el.batchMoreMenu) {
    el.btnBatchMore.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleBatchMoreMenu({ focusFirst: e.detail === 0 });
    });
    el.btnBatchMore.addEventListener('keydown', (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key === 'Tab' && isBatchMoreMenuOpen()) {
        closeBatchMoreMenu({ restoreFocus: false });
        return;
      }
      if (e.shiftKey) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        if (!isBatchMoreMenuOpen()) {
          openBatchMoreMenu({ focusFirst: e.key === 'ArrowDown', focusLast: e.key === 'ArrowUp' });
        } else {
          const items = getVisibleBatchMenuItems();
          const target = e.key === 'ArrowUp' ? items[items.length - 1] : items[0];
          if (target) focusIfAvailable(target);
        }
      }
    });
    el.batchMoreMenu.addEventListener('toggle', (e) => {
      const open = e?.newState === 'open' || isBatchMoreMenuOpen();
      if (!open) el.batchMoreMenu.classList.remove('open');
      syncBatchMoreExpanded(open);
    });
    el.batchMoreMenu.addEventListener('keydown', (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeBatchMoreMenu({ restoreFocus: true });
        return;
      }
      if (e.key === 'Tab') {
        closeBatchMoreMenu();
        return;
      }
      const items = getVisibleBatchMenuItems();
      if (!items.length) return;
      const cur = items.indexOf(document.activeElement);
      let next = -1;
      if (e.key === 'ArrowDown') next = cur < 0 ? 0 : (cur + 1) % items.length;
      else if (e.key === 'ArrowUp') next = cur <= 0 ? items.length - 1 : cur - 1;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = items.length - 1;
      if (next < 0) return;
      e.preventDefault();
      e.stopPropagation();
      items[next].focus({ preventScroll: true });
    });
    const onOutsideBatchMenuPointer = (e) => {
      if (!isBatchMoreMenuOpen()) return;
      const t = e.target;
      if (t && (el.batchMoreMenu.contains(t) || el.btnBatchMore.contains(t))) return;
      closeBatchMoreMenu();
    };
    document.addEventListener('pointerdown', onOutsideBatchMenuPointer);
    rpc.onTeardown(() => document.removeEventListener('pointerdown', onOutsideBatchMenuPointer));
  }
  bindBatchToolbarRovingTabindex();

  // Quick Look dialog events.
  if (el.btnQlOcr) {
    el.btnQlOcr.addEventListener('click', async () => {
      const targetItem = state.quickLookItem;
      if (!targetItem || !targetItem.path || quickLookOcrInFlight) return;
      const sessionSeq = quickLookSessionSeq;
      const ocrSeq = ++quickLookOcrReqSeq;
      quickLookOcrInFlight = true;
      el.btnQlOcr.setAttribute('aria-disabled', 'true');
      el.btnQlOcr.textContent = '识别中…';
      try {
        const res = await rpc.callServerTool('ocr_image', { path: targetItem.path });
        if (
          ocrSeq !== quickLookOcrReqSeq ||
          sessionSeq !== quickLookSessionSeq ||
          state.quickLookItem !== targetItem ||
          !isQuickLookActive()
        ) {
          return;
        }
        renderQuickLookOcrPanel(res?.structuredContent || {});
      } catch (err) {
        if (
          ocrSeq !== quickLookOcrReqSeq ||
          sessionSeq !== quickLookSessionSeq ||
          state.quickLookItem !== targetItem ||
          !isQuickLookActive()
        ) {
          return;
        }
        showToast(`文字识别失败：${humanizeErrorMessage(err)}`, true);
      } finally {
        if (ocrSeq === quickLookOcrReqSeq) {
          quickLookOcrInFlight = false;
          el.btnQlOcr.removeAttribute('aria-disabled');
          el.btnQlOcr.textContent = '识别文字';
        }
      }
    });
  }
  if (el.btnQlCopyImage) {
    el.btnQlCopyImage.addEventListener('click', () => {
      if (state.quickLookItem && typeof actions.copyImagePixels === 'function') {
        actions.copyImagePixels(state.quickLookItem, el.btnQlCopyImage);
      }
    });
  }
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
  if (el.btnQlEditor) {
    el.btnQlEditor.addEventListener('click', () => {
      if (state.quickLookItem) actions.openInEditor(state.quickLookItem);
    });
  }
  el.btnQlOpen.addEventListener('click', () => {
    if (!state.quickLookItem) return;
    if (state.quickLookItem.isDirectory) {
      actions.openFolder(state.quickLookItem.path);
    } else {
      actions.openDefault(state.quickLookItem.path);
    }
  });
  el.btnQlCopy.addEventListener('click', async () => {
    if (state.quickLookItem) {
      const ok = await actions.copyText(state.quickLookItem.path, '已复制完整路径');
      if (ok) flashButtonCopied(el.btnQlCopy);
    }
  });
  const getQuickLookStepDelta = (e, { allowPageKeys = true } = {}) => {
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      if (e.key === '[' || e.code === 'BracketLeft') return -1;
      if (e.key === ']' || e.code === 'BracketRight') return 1;
    }
    if (allowPageKeys && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      const tag = ((e.target && e.target.tagName) || '').toUpperCase();
      if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
        if (e.key === 'PageUp') return -1;
        if (e.key === 'PageDown') return 1;
      }
    }
    return 0;
  };
  const handleQuickLookSurfaceKeydown = (e, { isModal }) => {
    if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      e.stopPropagation();
      focusQuickLookFindInput();
      return true;
    }
    if (!isModal && e.key === 'Escape' && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      const tag = ((e.target && e.target.tagName) || '').toUpperCase();
      if (tag !== 'INPUT' || !e.target.value) {
        e.preventDefault();
        e.stopPropagation();
        focusIfAvailable(el.listContainer);
        return true;
      }
    }
    const stepDelta = getQuickLookStepDelta(e, { allowPageKeys: true });
    if (stepDelta !== 0) {
      if (stepQuickLookItem(stepDelta) || e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        return true;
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
          return true;
        }
      }
    }
    if (isModal && e.key === ' ' && !e.repeat && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.target !== el.quickLookDialog) {
        const tag = ((e.target && e.target.tagName) || '').toUpperCase();
        if (tag === 'BUTTON' || tag === 'A' || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'IFRAME' || tag === 'SUMMARY' || tag === 'DETAILS') return false;
        if (el.qlBody && typeof el.qlBody.contains === 'function' && el.qlBody.contains(e.target)) {
          if (el.qlBody.scrollHeight > el.qlBody.clientHeight) return false;
        }
      }
      e.preventDefault();
      e.stopPropagation();
      closeModalDialog(el.quickLookDialog);
      return true;
    }
    return false;
  };
  el.quickLookDialog.addEventListener('keydown', (e) => {
    handleQuickLookSurfaceKeydown(e, { isModal: true });
  });
  if (el.previewPane) {
    el.previewPane.addEventListener('keydown', (e) => {
      if (!isSplitPreviewActive()) return;
      handleQuickLookSurfaceKeydown(e, { isModal: false });
    });
  }
  el.quickLookDialog.addEventListener('close', () => {
    if (el.quickLookDialog.open) return;
    if (suppressQuickLookCloseClear) {
      suppressQuickLookCloseClear = false;
      return;
    }
    if (isSplitPreviewActive()) {
      el.quickLookDialog.classList.remove('is-compact');
      moveQuickLookSurfaceTo(el.previewPane);
      if (el.btnQlClose) el.btnQlClose.style.display = 'none';
      activeQuickLookZoomPan?.reset?.(true);
      const splitTarget = getSplitPreviewTargetItem();
      if (splitTarget && state.quickLookItem && samePath(state.quickLookItem.path, splitTarget.path)) {
        syncSplitPreviewPaneContentVisibility();
        syncQuickLookNav();
      } else if (splitTarget) {
        scheduleSplitPreviewForSelection({ immediate: true });
      } else {
        clearQuickLookContent({ keepPlaceholder: true });
      }
      if (isFocusLost() || document.activeElement === el.quickLookDialog) {
        focusIfAvailable(el.listContainer);
      }
      return;
    }
    const closeSeq = ++quickLookReqSeq;
    quickLookSessionSeq += 1;
    quickLookInFlight = false;
    quickLookTextReloading = false;
    quickLookOcrReqSeq += 1;
    quickLookOcrInFlight = false;
    pendingQuickLookDir = null;
    lastQlNavIndex = null;
    cleanupActiveHtmlPreview();
    cleanupQuickLookZoomPan();
    state.quickLookItem = null;
    state.quickLookStatus = 'idle';
    if (el.btnQlCopyImage) el.btnQlCopyImage.style.display = 'none';
    if (el.btnQlOcr) {
      el.btnQlOcr.style.display = 'none';
      el.btnQlOcr.removeAttribute('aria-disabled');
      el.btnQlOcr.textContent = '识别文字';
    }
    el.quickLookDialog.classList.remove('is-compact');
    const clearClosedQuickLookDom = () => {
      cancelQuickLookCloseWait = null;
      if (closeSeq !== quickLookReqSeq || el.quickLookDialog.open || isSplitPreviewActive()) return;
      el.qlBody.replaceChildren();
      el.qlMeta.replaceChildren();
    };
    if (typeof cancelQuickLookCloseWait === 'function') {
      cancelQuickLookCloseWait();
      cancelQuickLookCloseWait = null;
    }
    const motion = window.WinExplorerMotion;
    if (motion && typeof motion.onExitAnimationsSettled === 'function') {
      cancelQuickLookCloseWait = motion.onExitAnimationsSettled(el.quickLookDialog, {
        maxWaitMs: (motion.MOTION_DURATIONS?.exitModal || 175) + 45,
        isStillValid: () => closeSeq === quickLookReqSeq && !el.quickLookDialog.open && !isSplitPreviewActive(),
        onSettled: clearClosedQuickLookDom,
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
  observeIndicatorResize(el.app, () => syncSplitPreviewLayout(), rpc.onTeardown);
  observeIndicatorResize(el.batchBar, () => syncBatchBarOffset(), rpc.onTeardown);
  const onWindowResize = () => {
    syncSplitPreviewLayout();
    syncBatchBarOffset();
  };
  window.addEventListener('resize', onWindowResize);
  rpc.onTeardown(() => window.removeEventListener('resize', onWindowResize));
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
    } else if (e.ctrlKey && !e.metaKey) {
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
    if (!row) {
      if (state.mode === 'directory' && state.currentPath) {
        e.preventDefault();
        e.stopPropagation();
        const dirPath = state.currentPath;
        ctxMenu.open(
          e.clientX,
          e.clientY,
          compactMenuSeparators([
            { label: '新建文件', icon: 'file', action: () => openNewFileDialog() },
            { label: '新建文件夹', icon: 'plus', action: () => openNewFolderDialog() },
            { type: 'sep' },
            { label: '粘贴', icon: 'clip', hint: 'Ctrl+V', action: () => pasteIntoCurrentDir() },
            { type: 'sep' },
            { label: '在资源管理器中打开', icon: 'external', action: () => actions.openFolder(dirPath) },
            { label: '在此处打开终端', icon: 'terminal', action: () => actions.openTerminal(dirPath) },
            { label: '刷新', icon: 'refresh', hint: 'F5', action: () => reloadIntendedView({ forceRefresh: true }) },
            { type: 'sep' },
            { label: '当前目录属性', icon: 'settings', action: () => actions.showProperties(dirPath) },
          ])
        );
      }
      return;
    }
    if (isRenamingRow(row)) return;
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
  const wasOpen = el.prefsBar.classList.contains('open');
  const motion = window.WinExplorerMotion;
  const flipTargets =
    motion && wasOpen !== isOpen
      ? [el.toolbar, el.hintStrip, el.browserWorkspace || el.listContainer].filter(Boolean)
      : null;
  const prevRects = flipTargets ? motion.captureRects(flipTargets) : null;
  const applyState = () => {
    el.prefsBar.classList.toggle('open', isOpen);
    el.btnPrefs.classList.toggle('active', isOpen);
    el.btnPrefs.setAttribute('aria-expanded', String(isOpen));
    if (isOpen) refreshCacheStatsUi();
  };
  applyState();
  if (motion && prevRects && flipTargets) {
    motion.playFlip(prevRects, flipTargets, {
      duration: isOpen ? motion.MOTION_DURATIONS.enterBase : motion.MOTION_DURATIONS.exitBase,
      easing: isOpen ? motion.MOTION_EASINGS.springCrisp : motion.MOTION_EASINGS.exit,
    });
  }
  reportBrowserSizeForTransition(el.prefsBar);
}

function isAnyModalOpen() {
  return Boolean(el.quickLookDialog.open || el.actionDialog.open);
}

function isElementHiddenInQuickLook(node) {
  let cur = node;
  while (cur && cur !== el.qlBody) {
    if (cur.style && cur.style.display === 'none') return true;
    cur = cur.parentElement;
  }
  return false;
}

function focusQuickLookFindInput() {
  if (!el.qlBody || typeof el.qlBody.querySelectorAll !== 'function') return false;
  const inputs = Array.from(el.qlBody.querySelectorAll('.ql-find-input'));
  const input = inputs.find((node) => !isElementHiddenInQuickLook(node)) || null;
  if (!input) return false;
  if (!focusIfAvailable(input)) return false;
  if (typeof input.select === 'function') input.select();
  return true;
}

function computeGridColumnCount() {
  const rows = el.listContainer ? el.listContainer.querySelectorAll('.file-row') : [];
  if (!rows || rows.length < 2) return 1;
  const firstTop = rows[0].offsetTop;
  if (typeof firstTop !== 'number') return 1;
  let sameRowCount = 0;
  let sawDifferentTop = false;
  for (let i = 0; i < rows.length; i += 1) {
    const top = rows[i].offsetTop;
    if (typeof top !== 'number') return 1;
    if (Math.abs(top - firstTop) <= 4) {
      sameRowCount += 1;
    } else {
      sawDifferentTop = true;
      break;
    }
  }
  if (!sawDifferentTop) {
    const firstLeft = rows[0].offsetLeft;
    const secondLeft = rows[1].offsetLeft;
    if (typeof firstLeft === 'number' && typeof secondLeft === 'number' && secondLeft > firstLeft) {
      return Math.max(1, sameRowCount);
    }
    return 1;
  }
  return Math.max(1, sameRowCount);
}

function handleGlobalKeydown(e) {
  if (ctxMenu.isOpen()) {
    ctxMenu.handleKeydown(e);
    return;
  }

  if (isBatchMoreMenuOpen() && e.key === 'Escape') {
    e.preventDefault();
    closeBatchMoreMenu({ restoreFocus: true });
    return;
  }

  if (el.quickLookDialog.open && !el.actionDialog.open) {
    if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      focusQuickLookFindInput();
      return;
    }
  }

  if (isAnyModalOpen()) {
    return;
  }

  const tag = ((e.target && e.target.tagName) || '').toUpperCase();
  const isInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

  if (e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'l' && state.mode === 'directory') {
    e.preventDefault();
    if (!state.editingPath) {
      state.editingPath = true;
      renderBreadcrumbs();
    }
    el.pathInput.focus();
    el.pathInput.select();
    return;
  }

  if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
    const focusInPreviewPane = Boolean(
      isSplitPreviewActive() &&
      el.previewPane &&
      ((document.activeElement && el.previewPane.contains(document.activeElement)) ||
        (isFocusLost() && e.target && el.previewPane.contains(e.target)))
    );
    if (focusInPreviewPane) {
      e.preventDefault();
      focusQuickLookFindInput();
      return;
    }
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

  const inSplitPreviewPane = Boolean(
    isSplitPreviewActive() &&
    el.previewPane &&
    ((e.target && el.previewPane.contains(e.target)) ||
      (document.activeElement && el.previewPane.contains(document.activeElement)))
  );

  if (inSplitPreviewPane) {
    if (e.key === 'Escape' && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      e.preventDefault();
      focusIfAvailable(el.listContainer);
      return;
    }
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      if (e.key === 'ArrowUp' && state.mode === 'directory' && state.parentPath) {
        e.preventDefault();
        loadDirectory(state.parentPath, { navDirection: 'back' });
        return;
      }
      if (e.key === '[' || e.code === 'BracketLeft') {
        e.preventDefault();
        stepQuickLookItem(-1);
        return;
      }
      if (e.key === ']' || e.code === 'BracketRight') {
        e.preventDefault();
        stepQuickLookItem(1);
        return;
      }
    }
    if (!e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      if (e.key === 'PageUp' && stepQuickLookItem(-1)) {
        e.preventDefault();
        return;
      }
      if (e.key === 'PageDown' && stepQuickLookItem(1)) {
        e.preventDefault();
        return;
      }
    }
    if (e.key === '0' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const zoomCtrl = activeQuickLookZoomPan;
      if (zoomCtrl && typeof zoomCtrl.getState === 'function' && zoomCtrl.getState().zoomed) {
        e.preventDefault();
        zoomCtrl.setZoom(1);
      }
      return;
    }
    if (e.key === 'F5') {
      e.preventDefault();
      reloadIntendedView({ forceRefresh: true });
      return;
    }
    return;
  }

  if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && isSplitPreviewActive() && state.quickLookItem) {
    if (e.key === '[' || e.code === 'BracketLeft') {
      e.preventDefault();
      stepQuickLookItem(-1);
      return;
    }
    if (e.key === ']' || e.code === 'BracketRight') {
      e.preventDefault();
      stepQuickLookItem(1);
      return;
    }
  }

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
    const focusedCrumb = closestShortcutTarget(e, '.crumb-btn');
    if (focusedCrumb && el.breadcrumbs.contains(focusedCrumb)) {
      const crumb = state.breadcrumbs.find((c) => samePath(c.path, focusedCrumb.dataset?.path));
      if (crumb) {
        e.preventDefault();
        openAnchoredMenu(
          focusedCrumb,
          (x, y, options) => openBreadcrumbContextMenu(crumb, focusedCrumb, x, y, options),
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

  if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'v' && state.mode === 'directory') {
    e.preventDefault();
    pasteIntoCurrentDir();
    return;
  }

  const items = getCurrentItems();
  if (!items.length) return;

  if (e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'a') {
    e.preventDefault();
    selectAllItems();
    return;
  }

  const curIdx = items.findIndex((it) => samePath(it.path, state.selectedPath));
  const isGridView = isGridViewActive();
  const isVertArrow = e.key === 'ArrowDown' || e.key === 'ArrowUp';
  const isHorizArrow = isGridView && (e.key === 'ArrowLeft' || e.key === 'ArrowRight');

  if (!e.altKey && !e.ctrlKey && !e.metaKey && (isVertArrow || isHorizArrow)) {
    if (
      isHorizArrow &&
      document.activeElement &&
      !el.listContainer.contains(document.activeElement) &&
      document.activeElement !== document.body
    ) {
      return;
    }
    e.preventDefault();
    let next;
    if (isHorizArrow) {
      next = e.key === 'ArrowRight'
        ? (curIdx < 0 ? 0 : Math.min(items.length - 1, curIdx + 1))
        : (curIdx <= 0 ? 0 : curIdx - 1);
    } else {
      const step = isGridView ? computeGridColumnCount() : 1;
      next = e.key === 'ArrowDown'
        ? (curIdx < 0 ? 0 : Math.min(items.length - 1, curIdx + step))
        : (curIdx <= 0 ? 0 : Math.max(0, curIdx - step));
    }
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
    if (e.altKey && !e.ctrlKey && !e.metaKey) {
      actions.showProperties(selectedItem, selectedRow);
      return;
    }
    openBrowserItemDefault(selectedItem, selectedRow, { viaKeyboard: true });
    return;
  }

  if (e.key === ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (onInteractiveControl) return;
    e.preventDefault();
    if (touchesSubmittingRename([selectedItem])) return;
    openQuickLook(selectedItem, selectedRow, { forceModal: true });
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

  if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'x' && state.mode === 'directory') {
    const selText = window.getSelection ? window.getSelection().toString() : '';
    if (!selText) {
      e.preventDefault();
      const selected = getSelectedItems();
      const targets = selected.length > 1 ? selected : [selectedItem];
      if (touchesSubmittingRename(targets)) return;
      cutBrowserItems(targets);
    }
    return;
  }

  if (e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'c') {
    const selText = window.getSelection ? window.getSelection().toString() : '';
    if (!selText) {
      e.preventDefault();
      const selected = getSelectedItems();
      const targets = selected.length > 1 ? selected : [selectedItem];
      if (touchesSubmittingRename(targets)) return;
      if (e.shiftKey) {
        const existingItems = targets.filter((it) => it.exists !== false && !it.isBrokenLink);
        if (!existingItems.length) {
          showToast('没有可复制的现存文件', true);
          return;
        }
        const copyPromise = existingItems.length === 1
          ? actions.copyFile(existingItems[0], getBrowserRowByPath(existingItems[0].path) || selectedRow)
          : actions.copyFiles(existingItems.map((it) => it.path));
        Promise.resolve(copyPromise).then((ok) => {
          if (ok) clearCutVisualState();
        });
      } else if (selected.length > 1) {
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
  if (typeof cancelActiveSplitDrag === 'function') cancelActiveSplitDrag();
  clearQuickLookSyntaxHighlights();
  window.removeEventListener('keydown', handleGlobalKeydown);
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
    showBrowserErrorState(`与宿主通信失败：${humanizeErrorMessage(err)}`, () => {
      setEmptyMessage(el.listContainer, '正在重新连接文件浏览器服务…', 'empty-state');
      reportBrowserSize();
      connectBrowser();
    });
  }
}

function init() {
  bindToolbarEvents();
  bindListEvents();
  syncSplitPreviewLayout();
  window.addEventListener('keydown', handleGlobalKeydown);
  connectBrowser();
}

init();
