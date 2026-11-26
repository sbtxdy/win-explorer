function openItemMenu(item, rowEl, clientX, clientY) {
  const caps = rpc.getHostCapabilities();
  const entries = buildItemContextMenu({
    item,
    rowEl,
    mode: 'inline',
    canPreview: rpc.canPreview(),
    canAttach: Boolean(caps && caps.updateModelContext),
    canStartNewChat: Boolean(caps && caps.message),
    actions,
  });
  ctxMenu.open(clientX, clientY, entries);
}

function renderStatusFilters(showFilter) {
  const activeEl = document.activeElement;
  const focusedFilter =
    activeEl && elStatusFilters.contains(activeEl) && activeEl.classList.contains('filter-chip')
      ? {
          isAll: activeEl.dataset?.filterAll === 'true',
          label: activeEl.dataset?.filterLabel || '',
        }
      : null;

  elStatusFilters.replaceChildren();
  const counts = new Map();
  let taggedCount = 0;
  if (showFilter) {
    for (const item of state.items) {
      const label = item.status?.label;
      if (label) {
        taggedCount += 1;
        counts.set(label, (counts.get(label) || 0) + 1);
      }
    }
  }
  const visible = counts.size > 1 || (counts.size === 1 && taggedCount < state.items.length);
  elStatusFilters.style.display = visible ? 'flex' : 'none';
  if (!visible) return;

  const appendChip = (text, pressed, { isAll = false, label = '' }, onClick) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'filter-chip';
    button.textContent = text;
    button.dataset.filterAll = String(isAll);
    if (!isAll) button.dataset.filterLabel = label;
    button.setAttribute('aria-pressed', String(pressed));
    button.addEventListener('click', onClick);
    elStatusFilters.appendChild(button);
    return button;
  };

  const allChip = appendChip(`全部 (${state.items.length})`, state.statusFilter === null, { isAll: true }, () => {
    if (state.statusFilter === null) return;
    state.statusFilter = null;
    render();
  });
  let restoredChip = focusedFilter?.isAll ? allChip : null;
  for (const [label, count] of counts) {
    const chip = appendChip(`${label} (${count})`, state.statusFilter === label, { label }, () => {
      state.statusFilter = state.statusFilter === label ? null : label;
      render();
    });
    if (focusedFilter && !focusedFilter.isAll && focusedFilter.label === label) {
      restoredChip = chip;
    }
  }
  if (focusedFilter) {
    const target = restoredChip || allChip;
    if (target && typeof target.focus === 'function') {
      target.focus({ preventScroll: true });
    }
  }
}

function renderCollapseBar(hasOverflow, totalAll, limit) {
  if (!hasOverflow) {
    elCollapseBar.className = 'collapse-bar';
    elCollapseBar.setAttribute('aria-expanded', 'false');
    return;
  }
  const hiddenCount = totalAll - limit;
  elCollapseBar.className = 'collapse-bar show';
  elCollapseBar.setAttribute('aria-expanded', String(!state.collapsed));
  elCollapseBar.textContent = state.collapsed
    ? `展开其余 ${hiddenCount} 个文件（共 ${totalAll} 个） ▾`
    : `收起列表（仅显示前 ${limit} 个） ▴`;
}

function createInlineRow(item) {
  const exists = item.exists !== false;
  const broken = Boolean(item.isBrokenLink);
  const canOpenParent = !exists && item.parentDir && item.parentExists !== false;
  const row = document.createElement('div');
  row.className = 'row' + (samePath(state.selectedPath, item.path) ? ' selected' : '');
  row.title = !exists
    ? (canOpenParent ? `${item.path}\n文件不存在 · 双击打开上级目录` : `${item.path}\n文件不存在`)
    : item.isDirectory
      ? `${item.path}\n双击打开目录 · 右键更多操作`
      : `${item.path}\n双击在资源管理器定位 · 右键更多操作`;

  const icon = document.createElement('div');
  icon.className = 'icon';
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = getIcon(item);
  row.appendChild(icon);

  const main = document.createElement('div');
  main.className = 'main';

  const nameLine = document.createElement('div');
  nameLine.className = 'name-line';
  const nameSpan = document.createElement('span');
  nameSpan.className = 'name';
  nameSpan.textContent = item.name;
  nameLine.appendChild(nameSpan);

  if (item.status && item.status.label) {
    const badge = document.createElement('span');
    badge.className = `status-badge ${item.status.key || 'custom'}`;
    badge.textContent = item.status.label;
    nameLine.appendChild(badge);
  }

  if (!exists && (!item.status || item.status.key !== 'deleted')) {
    const miss = document.createElement('span');
    miss.className = 'missing-tag';
    miss.textContent = '不存在';
    nameLine.appendChild(miss);
  }
  main.appendChild(nameLine);

  const sub = document.createElement('div');
  sub.className = 'sub';
  const displayPath = item.subLabel || item.relativePath || item.path;
  const reference = item.location ? `${displayPath}:${item.location}` : displayPath;
  sub.textContent = item.note ? `${item.note} · ${reference}` : reference;
  sub.title = sub.textContent;
  main.appendChild(sub);
  row.appendChild(main);

  if (!item.isDirectory && exists && !broken) {
    const size = document.createElement('div');
    size.className = 'size';
    size.textContent = formatSize(item.size);
    row.appendChild(size);
  }

  row.appendChild(
    createItemRowActions({
      item,
      rowEl: row,
      canPreview: rpc.canPreview(),
      actions,
      className: 'actions',
    })
  );

  row.addEventListener('click', () => {
    ctxMenu.close();
    state.selectedPath = item.path;
    for (const r of elList.querySelectorAll('.row.selected')) {
      r.classList.remove('selected');
    }
    row.classList.add('selected');
  });

  row.addEventListener('dblclick', (e) => {
    if (e.target?.closest?.('button')) return;
    e.preventDefault();
    ctxMenu.close();
    if (!exists) {
      if (canOpenParent) actions.openFolder(item.parentDir, row);
      else showStatus('文件与所在目录均不存在', true);
      return;
    }
    if (item.isDirectory) {
      actions.openFolder(item.path, row);
    } else {
      actions.reveal(item.path, row);
    }
  });

  row.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    state.selectedPath = item.path;
    for (const r of elList.querySelectorAll('.row.selected')) {
      r.classList.remove('selected');
    }
    row.classList.add('selected');
    openItemMenu(item, row, e.clientX, e.clientY);
  });

  return row;
}

function render() {
  ctxMenu.close();
  const prevScrollTop = typeof elList.scrollTop === 'number' ? elList.scrollTop : 0;
  const { totalAll, limit, hasOverflow, filtered, showFilter, visibleItems } = computeViewState();
  const existingFiltered = filtered.filter((it) => it.exists !== false && !it.isBrokenLink);
  const isFiltered = Boolean(state.filterQuery.trim() || state.statusFilter);
  const scopeLabel = isFiltered ? '筛选' : '全部';
  const caps = rpc.getHostCapabilities();

  elTitle.textContent = state.title || '产出文件列表';
  if (totalAll > 0) {
    elCountPill.textContent = isFiltered ? `${filtered.length} / ${totalAll}` : `共 ${totalAll} 个`;
    elCountPill.style.display = 'inline-block';
  } else {
    elCountPill.style.display = 'none';
  }

  elBtnAttachAll.textContent = `引用${scopeLabel}`;
  elBtnAttachAll.style.display = Boolean(caps && caps.updateModelContext) && filtered.length > 0 ? 'inline-block' : 'none';
  elBtnCopyFiles.textContent = `复制${scopeLabel}文件`;
  elBtnCopyFiles.style.display = existingFiltered.length > 0 ? 'inline-block' : 'none';
  elBtnCopyAll.textContent = `复制${scopeLabel}路径`;
  elBtnCopyAll.style.display = filtered.length > 0 ? 'inline-block' : 'none';
  elBtnRefresh.style.display = totalAll ? 'inline-block' : 'none';
  elBtnDir.title = state.sourceDir || '';
  elBtnDir.style.display = state.sourceDir ? 'inline-block' : 'none';
  elFilterBar.style.display = showFilter ? 'flex' : 'none';

  renderStatusFilters(showFilter);

  if (totalAll === 0) {
    renderCollapseBar(false, 0, limit);
    setEmptyMessage(elList, '暂无文件', 'empty');
    reportSize();
    return;
  }

  if (filtered.length === 0) {
    renderCollapseBar(hasOverflow, totalAll, limit);
    setEmptyMessage(elList, '没有匹配当前筛选条件的文件', 'empty');
    reportSize();
    return;
  }

  renderCollapseBar(hasOverflow, totalAll, limit);

  const frag = document.createDocumentFragment();
  for (const item of visibleItems) {
    frag.appendChild(createInlineRow(item));
  }
  elList.replaceChildren(frag);
  elList.scrollTop = prevScrollTop;
  reportSize();
}
