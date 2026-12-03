function clearInlineCheckedSelection() {
  const hadFocus = document.activeElement === elBtnClearCheck;
  const visibleChecked = getVisibleCheckedItems();
  const prevChecked = new Set(visibleChecked.map((it) => normalizeUiPath(it.path)));
  state.checkedPaths.clear();
  render();
  if (prevChecked.size > 0) {
    showStatus(`已取消 ${prevChecked.size} 项选择`, false, {
      actionLabel: '撤销',
      onAction: () => {
        const visibleKeys = new Set(computeViewState().visibleItems.map((it) => normalizeUiPath(it.path)));
        for (const k of prevChecked) {
          if (visibleKeys.has(k)) state.checkedPaths.add(k);
        }
        render();
      },
    });
  }
  if (hadFocus) {
    for (const node of [elBtnAttachAll, elBtnCopyFiles, elBtnCopyAll, elBtnDir, elBtnRefresh, elList]) {
      if (focusIfAvailable(node)) break;
    }
  }
}

elBtnRefresh.addEventListener('click', refreshFiles);

elBtnClearCheck.addEventListener('click', clearInlineCheckedSelection);

elBtnAttachAll.addEventListener('click', () => {
  const list = getActionScopeItems();
  actions.attachManyToContext(list, '文件卡片');
});

elBtnCopyFiles.addEventListener('click', async () => {
  const existing = getActionScopeItems()
    .filter((it) => it.exists !== false && !it.isBrokenLink)
    .map((it) => it.path);
  if (await actions.copyFiles(existing)) flashButtonCopied(elBtnCopyFiles);
});

elBtnCopyAll.addEventListener('click', async () => {
  const list = getActionScopeItems();
  if (!list.length) return;
  const text = list.map((it) => formatItemRef(it)).join('\n');
  if (await actions.copyText(text, `已复制 ${list.length} 条路径`)) {
    flashButtonCopied(elBtnCopyAll);
  }
});

elBtnDir.addEventListener('click', () => {
  if (state.sourceDir) actions.openFolder(state.sourceDir);
});

elCollapseBar.addEventListener('click', () => {
  const limit = state.maxVisible || 5;
  if (state.items.length <= limit) return;
  const expanding = state.collapsed;
  pendingCollapseFlipRects = captureInlineListRects();
  state.collapsed = !state.collapsed;
  if (expanding) {
    pendingExpandRevealFrom = limit;
  } else {
    pendingExpandRevealFrom = -1;
    resetInlineFilters();
    const collapsedItems = state.items.slice(0, limit);
    pruneCheckedToItems(collapsedItems);
    pruneOpenDiffsToItems(collapsedItems);
  }
  render();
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
    focusIfAvailable(elBtnRefresh) || focusIfAvailable(elBtnCopyAll);
  }
});

window.addEventListener('keydown', (e) => {
  if (ctxMenu.handleKeydown(e)) return;

  const target = e.target;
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

  if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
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
    if (isImeComposing(e)) return;
    if (target === elFilterInput && e.key === 'Escape') {
      if (state.filterQuery) {
        e.preventDefault();
        clearFilterQuery();
        render();
      } else {
        e.preventDefault();
        focusIfAvailable(elList);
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
      const { visibleItems } = computeViewState();
      const selectedDiffItem = state.selectedPath
        ? visibleItems.find((it) => samePath(it.path, state.selectedPath) && canShowDiff(it) && state.diffs.has(diffKey(it)))
        : null;
      const openKeys = Array.from(state.diffs.keys());
      let fallbackDiffItem = selectedDiffItem;
      if (!fallbackDiffItem) {
        for (let i = openKeys.length - 1; i >= 0; i -= 1) {
          const match = visibleItems.find((it) => diffKey(it) === openKeys[i] && canShowDiff(it));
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
  }

  if (!e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'w') {
    if (elList.querySelector('.diff-wrap-btn')) {
      e.preventDefault();
      toggleDiffWrap();
      return;
    }
  }

  const { visibleItems, visibleCheckedItems } = computeViewState();
  const curIdx = visibleItems.findIndex((it) => samePath(it.path, state.selectedPath));

  if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'c') {
    const selText = window.getSelection ? window.getSelection().toString() : '';
    if (!selText) {
      const checked = visibleCheckedItems;
      if (checked.length > 0) {
        e.preventDefault();
        const text = checked.map((it) => formatItemRef(it)).join('\n');
        actions.copyText(text, `已复制 ${checked.length} 条路径`);
      } else if (curIdx >= 0) {
        e.preventDefault();
        const selectedItem = visibleItems[curIdx];
        actions.copyText(
          formatItemRef(selectedItem),
          selectedItem.location ? '已复制路径（含行号）' : '已复制完整路径'
        );
      }
    }
    return;
  }

  if (!visibleItems.length) return;

  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
    e.preventDefault();
    const allChecked = visibleItems.every((it) => state.checkedPaths.has(normalizeUiPath(it.path)));
    if (allChecked) {
      state.checkedPaths.clear();
    } else {
      state.checkedPaths = new Set(visibleItems.map((it) => normalizeUiPath(it.path)));
    }
    render();
    return;
  }

  if (!e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
    e.preventDefault();
    const next = e.key === 'ArrowDown'
      ? (curIdx < 0 ? 0 : Math.min(visibleItems.length - 1, curIdx + 1))
      : (curIdx <= 0 ? 0 : curIdx - 1);
    selectInlineRowByPath(visibleItems[next].path, true);
    if (document.activeElement !== elList) focusIfAvailable(elList);
    announceInlineRowSelection(visibleItems[next], next, visibleItems.length);
    return;
  }

  if (isContextMenuShortcut(e)) {
    const focusedRow = closestShortcutTarget(e, '.row');
    const focusedItem =
      focusedRow && elList.contains(focusedRow)
        ? visibleItems.find((it) => samePath(it.path, focusedRow.dataset?.path))
        : null;
    const menuItem = focusedItem || (curIdx >= 0 ? visibleItems[curIdx] : null);
    const menuRow = focusedItem ? focusedRow : (curIdx >= 0 ? elList.querySelector('.row.selected') : null);
    if (menuItem && menuRow) {
      e.preventDefault();
      openAnchoredMenu(
        menuRow,
        (x, y, options) => openItemContextMenu({ ctxMenu, rpc, actions, item: menuItem, rowEl: menuRow, clientX: x, clientY: y, options, ...getDiffMenuOptions(menuItem) }),
        { offsetX: 48, offsetY: -4 }
      );
    }
    return;
  }

  if (curIdx < 0) return;
  const selectedItem = visibleItems[curIdx];
  const selectedRow = elList.querySelector('.row.selected');

  if (!e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'd' && canShowDiff(selectedItem)) {
    e.preventDefault();
    toggleDiff(selectedItem);
    return;
  }

  if (e.key === 'Enter') {
    if (isInteractiveControlTarget(target, { includeInput: true, includeAnchors: true })) return;
    e.preventDefault();
    openItemDefault(selectedItem, selectedRow, actions, { onUnreachable: () => showStatus('文件与所在目录均不存在', true) });
    return;
  }

  if (e.key === ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (isInteractiveControlTarget(target, { includeInput: true, includeAnchors: false })) return;
    e.preventDefault();
    toggleCheckedPath(selectedItem.path);
    render();
    return;
  }
});

function announceInlineRowSelection(item, index, total) {
  if (!item) return;
  const name = item.name || item.relativePath || item.path || '';
  const statusText = item.status?.label ? `，${item.status.label}` : '';
  const checkedText = state.checkedPaths.has(normalizeUiPath(item.path)) ? '，已勾选' : '';
  announceAria(`${name}${statusText}${checkedText}，第 ${index + 1} / ${total} 项`);
}

observeIndicatorResize(elStatusFilters, () => syncFilterIndicator({ immediate: true }), rpc.onTeardown);

rpc.onTeardown(() => {
  state.disposed = true;
  refreshGeneration += 1;
  showStatus.clear();
  refreshSpinner.stop();
});

async function init() {
  try {
    await rpc.connect();
    if (state.hasPayload) render();
    else if (!state.receivedInitial && !state.receivedToolInput) recovery.schedule(1200);
    reportSize();
  } catch (err) {
    setEmptyMessage(elList, `连接失败：${err.message}`, 'empty');
  }
}

init();
