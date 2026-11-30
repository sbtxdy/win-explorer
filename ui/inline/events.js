function clearInlineCheckedSelection() {
  const hadFocus = document.activeElement === elBtnClearCheck;
  state.checkedPaths.clear();
  render();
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
  state.collapsed = !state.collapsed;
  if (expanding) {
    pendingExpandRevealFrom = limit;
  } else {
    pendingExpandRevealFrom = -1;
    state.filterQuery = '';
    state.statusFilter = null;
    elFilterInput.value = '';
    elClearFilter.style.display = 'none';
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
  state.filterQuery = '';
  elFilterInput.value = '';
  elClearFilter.style.display = 'none';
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

  if (isTextInput) {
    if (e.isComposing || e.keyCode === 229) return;
    if (target === elFilterInput && e.key === 'Escape' && state.filterQuery) {
      e.preventDefault();
      state.filterQuery = '';
      elFilterInput.value = '';
      elClearFilter.style.display = 'none';
      render();
    }
    return;
  }

  if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
    if (elFilterBar.style.display !== 'none') {
      e.preventDefault();
      elFilterInput.focus();
      if (typeof elFilterInput.select === 'function') elFilterInput.select();
      return;
    }
  }

  if (e.key === 'Escape' && state.checkedPaths.size > 0) {
    e.preventDefault();
    clearInlineCheckedSelection();
    return;
  }

  const { visibleItems, filtered } = computeViewState();
  const curIdx = visibleItems.findIndex((it) => samePath(it.path, state.selectedPath));

  if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'c') {
    const selText = window.getSelection ? window.getSelection().toString() : '';
    if (!selText) {
      const checked = getCheckedItems();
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
    const allChecked = filtered.every((it) => state.checkedPaths.has(normalizeUiPath(it.path)));
    if (allChecked) {
      state.checkedPaths.clear();
    } else {
      for (const it of filtered) state.checkedPaths.add(normalizeUiPath(it.path));
    }
    render();
    return;
  }

  if (!e.altKey && !e.ctrlKey && !e.metaKey && e.key === 'ArrowDown') {
    e.preventDefault();
    const next = curIdx < 0 ? 0 : Math.min(visibleItems.length - 1, curIdx + 1);
    selectInlineRowByPath(visibleItems[next].path, true);
    if (document.activeElement !== elList) focusIfAvailable(elList);
    announceInlineRowSelection(visibleItems[next], next, visibleItems.length);
    return;
  }

  if (!e.altKey && !e.ctrlKey && !e.metaKey && e.key === 'ArrowUp') {
    e.preventDefault();
    const next = curIdx <= 0 ? 0 : curIdx - 1;
    selectInlineRowByPath(visibleItems[next].path, true);
    if (document.activeElement !== elList) focusIfAvailable(elList);
    announceInlineRowSelection(visibleItems[next], next, visibleItems.length);
    return;
  }

  if (isContextMenuShortcut(e)) {
    const focusTarget = target && typeof target.closest === 'function' ? target : document.activeElement;
    const focusedRow = focusTarget && typeof focusTarget.closest === 'function' ? focusTarget.closest('.row') : null;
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
    if (
      tag === 'BUTTON' ||
      tag === 'A' ||
      tag === 'INPUT' ||
      (target && typeof target.closest === 'function' && (target.closest('button') || target.closest('a')))
    ) {
      return;
    }
    e.preventDefault();
    const exists = selectedItem.exists !== false;
    const canOpenParent = !exists && selectedItem.parentDir && selectedItem.parentExists !== false;
    if (!exists) {
      if (canOpenParent) actions.openFolder(selectedItem.parentDir, selectedRow);
      else showStatus('文件与所在目录均不存在', true);
    } else if (selectedItem.isDirectory) {
      actions.openFolder(selectedItem.path, selectedRow);
    } else {
      actions.reveal(selectedItem.path, selectedRow);
    }
    return;
  }

  if (e.key === ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (
      tag === 'BUTTON' ||
      tag === 'A' ||
      tag === 'INPUT' ||
      (target && typeof target.closest === 'function' && target.closest('button'))
    ) {
      return;
    }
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

if (elStatusFilters && typeof ResizeObserver !== 'undefined') {
  const filterObserver = new ResizeObserver(syncFilterIndicator);
  filterObserver.observe(elStatusFilters);
  rpc.onTeardown(() => filterObserver.disconnect());
}

rpc.onTeardown(() => {
  clearTimeout(refreshSpinTimer);
  refreshSpinTimer = null;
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
