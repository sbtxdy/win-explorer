function clearInlineCheckedSelection() {
  const hadFocus = document.activeElement === elBtnClearCheck;
  const visibleChecked = getVisibleCheckedItems();
  const prevChecked = new Set(visibleChecked.map((it) => inlineItemKey(it)).filter(Boolean));
  const prevAnchor = state.lastCheckedAnchorPath;
  for (const k of prevChecked) {
    state.checkedPaths.delete(k);
  }
  state.lastCheckedAnchorPath = null;
  syncInlineCheckedUi();
  if (prevChecked.size > 0) {
    showStatus(`已取消 ${prevChecked.size} 项选择`, false, {
      actionLabel: '撤销',
      onAction: () => {
        const visibleKeys = new Set(computeViewState().visibleItems.map((it) => inlineItemKey(it)).filter(Boolean));
        for (const k of prevChecked) {
          if (visibleKeys.has(k)) state.checkedPaths.add(k);
        }
        if (prevAnchor && visibleKeys.has(prevAnchor)) {
          state.lastCheckedAnchorPath = prevAnchor;
        }
        syncInlineCheckedUi();
        if (isFocusLost()) focusIfAvailable(elList);
      },
    });
  }
  if (hadFocus) {
    for (const node of [elBtnAttachAll, elBtnToggleAllDiffs, elBtnMoreActions, elBtnRefresh, elList]) {
      if (focusIfAvailable(node)) break;
    }
  }
}

elBtnRefresh.addEventListener('click', refreshFiles);

elBtnClearCheck.addEventListener('click', clearInlineCheckedSelection);

if (elChkSelectAll) {
  elChkSelectAll.addEventListener('change', () => {
    const { visibleItems } = computeViewState();
    if (!visibleItems.length) return;
    const allChecked = visibleItems.every((it) => state.checkedPaths.has(inlineItemKey(it)));
    if (allChecked) {
      clearInlineCheckedSelection();
    } else {
      state.checkedPaths = new Set(visibleItems.map((it) => inlineItemKey(it)).filter(Boolean));
      syncInlineCheckedUi();
      announceAria(`已全选 ${visibleItems.length} 项`);
    }
  });
}

if (elGitBaseSelect) {
  elGitBaseSelect.addEventListener('focus', () => loadGitCommitsIfNeeded());
  elGitBaseSelect.addEventListener('mousedown', () => loadGitCommitsIfNeeded());
  elGitBaseSelect.addEventListener('change', () => {
    switchGitBase(elGitBaseSelect.value);
  });
}

if (elBtnStageSelected) {
  elBtnStageSelected.addEventListener('click', () => {
    runGitStageAction(getVisibleCheckedItems(), 'stage');
  });
}

if (elBtnUnstageSelected) {
  elBtnUnstageSelected.addEventListener('click', () => {
    runGitStageAction(getVisibleCheckedItems(), 'unstage');
  });
}

if (elBtnMoreActions) {
  elBtnMoreActions.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleMoreMenu({ focusFirst: e.detail === 0 });
  });
  elBtnMoreActions.addEventListener('keydown', (e) => {
    if (isImeComposing(e)) return;
    if (e.key === 'Tab' && isMoreMenuOpen()) {
      closeMoreMenu({ restoreFocus: false });
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      openMoreMenu({ focusFirst: true });
    }
  });
}

if (elMoreMenu) {
  elMoreMenu.addEventListener('toggle', (e) => {
    if (!e || e.newState !== 'closed') return;
    if (isMoreMenuPopoverOpen()) return;
    if (!isMoreMenuOpen()) return;
    const active = document.activeElement;
    const focusStillInside = Boolean(
      active && (active === elMoreMenu || (typeof elMoreMenu.contains === 'function' && elMoreMenu.contains(active)))
    );
    closeMoreMenu({ restoreFocus: focusStillInside });
  });
  elMoreMenu.addEventListener('click', (e) => {
    const btn = e.target && typeof e.target.closest === 'function' ? e.target.closest('.more-menu-item') : null;
    if (!btn) return;
    if (isMoreMenuOpen()) {
      closeMoreMenu({ restoreFocus: false, immediate: true });
    }
    if (isFocusLost()) focusIfAvailable(elBtnMoreActions) || focusIfAvailable(elList);
  });
}

if (elInlineLightbox) {
  elInlineLightbox.addEventListener('close', () => {
    inlineLbReqSeq += 1;
    cleanupInlineLightboxZoomPan();
    clearInlineLightboxStatus();
    state.lightboxItem = null;
    scheduleInlineLightboxHeightReset();
    restoreInlineLightboxFocus();
  });
  elInlineLightbox.addEventListener('click', (e) => {
    if (e.target === elInlineLightbox) closeInlineLightbox();
  });
}
if (elInlineLbImg) {
  elInlineLbImg.addEventListener('error', () => {
    if (!elInlineLightbox?.open || !state.lightboxItem) return;
    if (!elInlineLbImg.src && !elInlineLbImg.getAttribute('src')) return;
    showInlineLightboxError('图片无法解码或已损坏', state.lightboxItem);
  });
}
if (elBtnInlineLbClose) {
  elBtnInlineLbClose.addEventListener('click', () => closeInlineLightbox());
}
if (elBtnInlineLbReveal) {
  elBtnInlineLbReveal.addEventListener('click', () => {
    if (state.lightboxItem?.path) actions.reveal(state.lightboxItem.path);
  });
}
if (elBtnInlineLbOpen) {
  elBtnInlineLbOpen.addEventListener('click', () => {
    if (state.lightboxItem?.path) actions.openDefault(state.lightboxItem.path);
  });
}
const inlineLbCopyImgBtn = ensureInlineLbCopyImageBtn();
if (inlineLbCopyImgBtn) {
  inlineLbCopyImgBtn.addEventListener('click', async () => {
    const currentItem = state.lightboxItem;
    if (!currentItem || !currentItem.path || !isCopyablePixelImage(currentItem)) return;
    try {
      const ok = await actions.copyImagePixels(currentItem, inlineLbCopyImgBtn);
      if (ok && !inlineLbCopyImgBtn.classList.contains('is-copied')) {
        flashButtonCopied(inlineLbCopyImgBtn);
      }
    } catch (err) {
      notifyActionStatus(`复制图片失败：${humanizeErrorMessage(err)}`, true);
    }
  });
}
if (elBtnInlineLbCopy) {
  elBtnInlineLbCopy.addEventListener('click', async () => {
    if (!state.lightboxItem) return;
    const ok = await actions.copyText(formatItemRef(state.lightboxItem), '已复制完整路径');
    if (ok) flashButtonCopied(elBtnInlineLbCopy);
  });
}

elBtnAttachAll.addEventListener('click', () => {
  const list = getActionScopeItems();
  actions.attachManyToContext(list, '文件卡片', { triggerEl: elBtnAttachAll });
});

elBtnChatSelected.addEventListener('click', () => {
  const checkedItems = getVisibleCheckedItems();
  const existingUnique = dedupeItemPaths(checkedItems.filter((it) => it.exists !== false && !it.isBrokenLink));
  if (existingUnique.length < 2) return;
  actions.startNewConversationMany(checkedItems, elBtnChatSelected, '文件卡片');
});

const inlineRevealSelectedBtn = ensureInlineRevealSelectedBtn();
if (inlineRevealSelectedBtn) {
  inlineRevealSelectedBtn.addEventListener('click', () => {
    const targets = getSameDirRevealableItems(getVisibleCheckedItems());
    if (targets.length < 2) return;
    actions.revealMany(targets, inlineRevealSelectedBtn);
  });
}

elBtnCopyFiles.addEventListener('click', async () => {
  const existing = dedupeItemPaths(
    getActionScopeItems().filter((it) => it.exists !== false && !it.isBrokenLink)
  );
  if (await actions.copyFiles(existing)) flashButtonCopied(elBtnCopyFiles);
});

elBtnCopyAll.addEventListener('click', async () => {
  const list = getActionScopeItems();
  if (!list.length) return;
  const text = list.map((it) => formatItemRef(it)).join('\n');
  if (await actions.copyText(text, `已复制 ${list.length} 条完整路径`)) {
    flashButtonCopied(elBtnCopyAll);
  }
});

elBtnToggleAllDiffs.addEventListener('click', () => {
  toggleAllVisibleDiffs();
});

elBtnDir.addEventListener('click', () => {
  if (state.sourceDir) actions.openFolder(state.sourceDir);
});

elSourceDirBar.addEventListener('click', () => {
  if (state.sourceDir) actions.openFolder(state.sourceDir);
});

elBtnGroupDir.addEventListener('click', () => {
  toggleInlineGroupByDir();
});

elCollapseBar.addEventListener('click', () => {
  const limit = state.maxVisible || 5;
  if (state.items.length <= limit) return;
  const expanding = state.collapsed;
  pendingCollapseFlipRects = captureInlineListRects();
  let droppedCheckedCount = 0;
  let prevFilterQuery = '';
  let prevStatusFilter = null;
  let prevForceShowFilter = false;
  let prevCheckedSnapshot = null;
  state.collapsed = !state.collapsed;
  if (expanding) {
    pendingExpandRevealFrom = limit;
  } else {
    pendingExpandRevealFrom = -1;
    prevFilterQuery = state.filterQuery;
    prevStatusFilter = state.statusFilter;
    prevForceShowFilter = state.forceShowFilter;
    prevCheckedSnapshot = new Set(state.checkedPaths);
    resetInlineFilters();
    const collapsedItems = state.items.slice(0, limit);
    pruneCheckedToItems(collapsedItems);
    pruneOpenDiffsToItems(collapsedItems);
    droppedCheckedCount = prevCheckedSnapshot.size - state.checkedPaths.size;
  }
  render();
  if (droppedCheckedCount > 0 && prevCheckedSnapshot) {
    showStatus(`已收起列表（同时取消了 ${droppedCheckedCount} 项折叠区勾选）`, false, {
      actionLabel: '撤销',
      onAction: () => {
        state.collapsed = false;
        state.filterQuery = prevFilterQuery;
        elFilterInput.value = prevFilterQuery;
        elClearFilter.style.display = prevFilterQuery ? 'inline-flex' : 'none';
        state.statusFilter = prevStatusFilter;
        state.forceShowFilter = prevForceShowFilter;
        const presentKeys = new Set(state.items.map((it) => inlineItemKey(it)).filter(Boolean));
        for (const k of prevCheckedSnapshot) {
          if (presentKeys.has(k)) state.checkedPaths.add(k);
        }
        render();
        if (isFocusLost()) focusIfAvailable(elList);
      },
    });
  }
});

elFilterInput.addEventListener('input', () => {
  state.filterQuery = elFilterInput.value;
  elClearFilter.style.display = state.filterQuery ? 'inline-flex' : 'none';
  render();
});

elClearFilter.addEventListener('click', () => {
  const wasFocused = document.activeElement === elClearFilter;
  clearFilterQuery();
  render();
  if (elFilterBar.style.display !== 'none') {
    elFilterInput.focus();
  } else if (wasFocused && isFocusLost()) {
    focusIfAvailable(elBtnRefresh) || focusIfAvailable(elBtnMoreActions) || focusIfAvailable(elList);
  }
});

const keydownController = typeof AbortController === 'function' ? new AbortController() : null;

function findDiffPanelForNode(node) {
  if (!node) return null;
  const el = node.nodeType === 3 ? node.parentElement : node;
  if (!el) return null;
  if (typeof el.closest === 'function') return el.closest('.diff-panel');
  if (el.parentElement && typeof el.parentElement.closest === 'function') {
    return el.parentElement.closest('.diff-panel');
  }
  return null;
}

function getSelectionDiffPanel() {
  if (typeof window.getSelection !== 'function') return null;
  const sel = window.getSelection();
  if (!sel) return null;
  const anchorPanel = findDiffPanelForNode(sel.anchorNode);
  if (anchorPanel && elList.contains(anchorPanel)) return anchorPanel;
  const focusPanel = findDiffPanelForNode(sel.focusNode);
  if (focusPanel && elList.contains(focusPanel)) return focusPanel;
  return null;
}

function handleWindowKeydown(e) {
  if (isImeComposing(e)) return;
  if (ctxMenu.handleKeydown(e)) return;
  if (handleMoreMenuKeydown(e)) return;
  if (elInlineLightbox && elInlineLightbox.open) return;

  const target = e.target;
  const inDiffBody = Boolean(
    target && (
      (typeof target.closest === 'function' && target.closest('.diff-body')) ||
      (target.parentElement && typeof target.parentElement.closest === 'function' && target.parentElement.closest('.diff-body'))
    )
  );
  const targetDiffPanel = findDiffPanelForNode(target);
  const activeDiffPanel = targetDiffPanel || findDiffPanelForNode(document.activeElement);
  const selectionDiffPanel = getSelectionDiffPanel();
  const inDiffPanel = Boolean(activeDiffPanel || selectionDiffPanel);
  const tag = ((target && target.tagName) || '').toUpperCase();
  const isTextInput =
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    (tag === 'INPUT' && target.type !== 'checkbox');

  if (e.key === 'F5') {
    e.preventDefault();
    refreshFiles();
    return;
  }

  if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
    if (state.items.length > 0) {
      if (elFilterBar.style.display === 'none') {
        if (state.collapsed && state.items.length > (state.maxVisible || 5)) {
          state.collapsed = false;
        }
        state.forceShowFilter = true;
        render();
      }
      if (elFilterBar.style.display !== 'none') {
        e.preventDefault();
        elFilterInput.focus();
        if (typeof elFilterInput.select === 'function') elFilterInput.select();
        return;
      }
    }
  }

  if (isTextInput) {
    if (target === elFilterInput && e.key === 'Escape') {
      if (state.filterQuery) {
        e.preventDefault();
        clearFilterQuery();
        render();
      } else {
        e.preventDefault();
        if (state.forceShowFilter && state.items.length <= 8) {
          state.forceShowFilter = false;
          focusIfAvailable(elList);
          render();
        } else {
          focusIfAvailable(elList);
        }
      }
    }
    return;
  }

  if (e.key === 'Escape') {
    if (getVisibleCheckedItems().length > 0) {
      e.preventDefault();
      clearInlineCheckedSelection();
      return;
    }
    if (state.diffs.size > 0) {
      const { renderedItems } = computeViewState();
      const targetPanel = activeDiffPanel || selectionDiffPanel;
      const targetDiffKey = targetPanel?.dataset?.diffFor || '';
      const targetDiffItem = targetDiffKey
        ? renderedItems.find((it) => diffKey(it) === targetDiffKey && canShowDiff(it) && state.diffs.has(targetDiffKey))
        : null;
      const selectedDiffItem = targetDiffItem || (state.selectedPath
        ? renderedItems.find((it) => inlineItemKey(it) === state.selectedPath && canShowDiff(it) && state.diffs.has(diffKey(it)))
        : null);
      const openKeys = Array.from(state.diffs.keys());
      let fallbackDiffItem = selectedDiffItem;
      if (!fallbackDiffItem) {
        for (let i = openKeys.length - 1; i >= 0; i -= 1) {
          const match = renderedItems.find((it) => diffKey(it) === openKeys[i] && canShowDiff(it));
          if (match) {
            fallbackDiffItem = match;
            break;
          }
        }
      }
      if (fallbackDiffItem) {
        e.preventDefault();
        toggleDiff(fallbackDiffItem);
        return;
      }
    }
    if (state.statusFilter || state.filterQuery) {
      e.preventDefault();
      resetInlineFilters();
      render();
      announceAria('已清除筛选条件');
      return;
    }
    if (state.forceShowFilter && state.items.length <= 8) {
      e.preventDefault();
      state.forceShowFilter = false;
      render();
      return;
    }
  }

  if (!e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'g') {
    if (toggleInlineGroupByDir({ notifyStatus: true })) {
      e.preventDefault();
      return;
    }
  }

  if (!e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'w') {
    if (elList.querySelector('.diff-wrap-btn')) {
      e.preventDefault();
      toggleDiffWrap({ notifyStatus: true });
      return;
    }
  }

  const { visibleItems, renderedItems, visibleCheckedItems } = computeViewState();
  const curIdx = renderedItems.findIndex((it) => inlineItemKey(it) === state.selectedPath);

  if (e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === 'c') {
    const selText = window.getSelection ? window.getSelection().toString() : '';
    if (!selText) {
      const checked = visibleCheckedItems;
      if (checked.length > 0) {
        e.preventDefault();
        const text = checked.map((it) => formatItemRef(it)).join('\n');
        actions.copyText(text, `已复制 ${checked.length} 条完整路径`);
      } else if (curIdx >= 0) {
        e.preventDefault();
        const selectedItem = renderedItems[curIdx];
        actions.copyText(
          formatItemRef(selectedItem),
          selectedItem.location ? '已复制路径（含行号）' : '已复制完整路径'
        );
      }
    }
    return;
  }

  if (!visibleItems.length) return;

  if (!inDiffPanel && e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'a') {
    e.preventDefault();
    const allChecked = visibleItems.every((it) => state.checkedPaths.has(inlineItemKey(it)));
    if (allChecked) {
      clearInlineCheckedSelection();
    } else {
      state.checkedPaths = new Set(visibleItems.map((it) => inlineItemKey(it)).filter(Boolean));
      syncInlineCheckedUi();
      announceAria(`已全选 ${visibleItems.length} 项`);
    }
    return;
  }

  if (!renderedItems.length) return;

  if (!inDiffPanel && !e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
    e.preventDefault();
    const next = e.key === 'ArrowDown'
      ? (curIdx < 0 ? 0 : Math.min(renderedItems.length - 1, curIdx + 1))
      : (curIdx <= 0 ? 0 : curIdx - 1);
    selectInlineRowByPath(inlineItemKey(renderedItems[next]), true);
    if (document.activeElement !== elList) focusIfAvailable(elList);
    announceInlineRowSelection(renderedItems[next], next, renderedItems.length);
    return;
  }

  if (isContextMenuShortcut(e)) {
    const focusedRow = closestShortcutTarget(e, '.row');
    const focusedKey = focusedRow?.dataset?.itemKey || '';
    const focusedItem =
      focusedRow && elList.contains(focusedRow)
        ? renderedItems.find((it) => (focusedKey ? inlineItemKey(it) === focusedKey : samePath(it.path, focusedRow.dataset?.path)))
        : null;
    const menuItem = focusedItem || (curIdx >= 0 ? renderedItems[curIdx] : null);
    const menuRow = focusedItem ? focusedRow : (curIdx >= 0 ? elList.querySelector('.row.selected') : null);
    if (menuItem && menuRow) {
      e.preventDefault();
      openAnchoredMenu(
        menuRow,
        (x, y, options) => openInlineItemContextMenu({ item: menuItem, rowEl: menuRow, clientX: x, clientY: y, options }),
        { offsetX: 48, offsetY: -4 }
      );
    }
    return;
  }

  if (!e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'd') {
    const focusedPanelKey = (activeDiffPanel || selectionDiffPanel)?.dataset?.diffFor || '';
    const panelDiffItem = focusedPanelKey
      ? renderedItems.find((it) => diffKey(it) === focusedPanelKey && canShowDiff(it))
      : null;
    const targetDiffItem = panelDiffItem || (curIdx >= 0 && canShowDiff(renderedItems[curIdx]) ? renderedItems[curIdx] : null);
    if (targetDiffItem) {
      e.preventDefault();
      toggleDiff(targetDiffItem);
      return;
    }
  }

  if (curIdx < 0) return;
  const selectedItem = renderedItems[curIdx];
  const selectedRow = elList.querySelector('.row.selected');

  if (!e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 's' && canStageItem(selectedItem)) {
    e.preventDefault();
    runGitStageAction([selectedItem], 'stage');
    return;
  }

  if (!e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'u' && canUnstageItem(selectedItem)) {
    e.preventDefault();
    runGitStageAction([selectedItem], 'unstage');
    return;
  }

  if (e.key === 'Enter') {
    if (inDiffBody || isInteractiveControlTarget(target, { includeInput: true, includeAnchors: true })) return;
    e.preventDefault();
    openItemDefault(selectedItem, selectedRow, actions, { onUnreachable: () => showStatus('文件与所在目录均不存在', true) });
    return;
  }

  if (e.key === ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (inDiffBody || isInteractiveControlTarget(target, { includeInput: true, includeAnchors: false })) return;
    e.preventDefault();
    toggleCheckedPath(inlineItemKey(selectedItem));
    syncInlineCheckedUi();
    return;
  }
}

window.addEventListener(
  'keydown',
  handleWindowKeydown,
  keydownController ? { signal: keydownController.signal } : undefined
);

function announceInlineRowSelection(item, index, total) {
  if (!item) return;
  const name = item.name || item.relativePath || item.path || '';
  const locText = item.location ? `:${item.location}` : '';
  const statusText = item.status?.label ? `，${item.status.label}` : '';
  const checkedText = state.checkedPaths.has(inlineItemKey(item)) ? '，已勾选' : '';
  announceAria(`${name}${locText}${statusText}${checkedText}，第 ${index + 1} / ${total} 项`);
}

observeIndicatorResize(elStatusFilters, () => syncFilterIndicator({ immediate: true }), rpc.onTeardown);

let inlineConnectSeq = 0;

rpc.onTeardown(() => {
  state.disposed = true;
  inlineConnectSeq += 1;
  inlineLoadSeq += 1;
  inlineLbCloseSeq += 1;
  if (typeof cancelInlineLbWait === 'function') {
    cancelInlineLbWait();
    cancelInlineLbWait = null;
  }
  if (typeof cancelMoreMenuWait === 'function') {
    cancelMoreMenuWait();
    cancelMoreMenuWait = null;
  }
  gitCommitsReqSeq += 1;
  gitCommitsPreloadSeq += 1;
  if (gitCommitsIdleId != null && typeof cancelIdleCallback === 'function') {
    cancelIdleCallback(gitCommitsIdleId);
    gitCommitsIdleId = null;
  }
  refreshGeneration += 1;
  inlineThumbGen += 1;
  closeMoreMenu({ restoreFocus: false, immediate: true });
  if (inlineThumbObserver) {
    inlineThumbObserver.disconnect();
    inlineThumbObserver = null;
  }
  cleanupInlineLightboxZoomPan();
  keydownController?.abort();
  window.removeEventListener('keydown', handleWindowKeydown);
  showStatus.clear();
  clearInlineLightboxStatus();
  refreshSpinner.stop();
});

async function init() {
  const seq = ++inlineConnectSeq;
  try {
    await rpc.connect();
    if (state.disposed || seq !== inlineConnectSeq) return;
    if (state.hasPayload) render();
    else if (!state.receivedInitial && !state.receivedToolInput) recovery.schedule(1200);
    reportSize();
  } catch (err) {
    if (state.disposed || seq !== inlineConnectSeq || state.hasPayload || state.receivedInitial) return;
    showInlineErrorState(`连接失败：${humanizeErrorMessage(err)}`, () => {
      setEmptyMessage(elList, '正在重新连接…', 'empty');
      if (isFocusLost()) focusIfAvailable(elList);
      reportSize();
      init();
    });
  }
}

init();
