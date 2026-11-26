function openBrowserItemMenu(item, rowEl, clientX, clientY, options) {
  const caps = rpc.getHostCapabilities();
  const pinned = Array.isArray(state.prefs.pinnedPaths)
    && state.prefs.pinnedPaths.some((p) => samePath(p, item.path));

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
  });
  ctxMenu.open(clientX, clientY, entries, options);
}

function renderTabsAndToolbar() {
  const isDirMode = state.mode === 'directory';
  el.tabDir.classList.toggle('active', isDirMode);
  el.tabDir.setAttribute('aria-selected', String(isDirMode));
  el.tabArtifacts.classList.toggle('active', !isDirMode);
  el.tabArtifacts.setAttribute('aria-selected', String(!isDirMode));
  el.listContainer.setAttribute('aria-labelledby', isDirMode ? 'tab-dir' : 'tab-artifacts');
  el.pathRow.style.display = isDirMode ? 'flex' : 'none';
  el.selSort.style.display = isDirMode ? 'inline-block' : 'none';
  el.btnOpenCurrent.style.display = isDirMode ? 'inline-flex' : 'none';
  el.wrapInternal.style.display = isDirMode ? 'none' : 'inline-flex';
  el.hintText.textContent = isDirMode
    ? '双击定位 · 右键菜单 · Alt+←/→ 历史 · Ctrl+L 跳转'
    : '已扫描 brain 目录 · 双击定位 · 右键更多操作';
}

function renderRoots() {
  el.rootsBar.replaceChildren();
  const invalidCount = state.roots.filter((root) => root.category === 'pinned-invalid').length;
  el.btnClearInvalidPins.textContent = `清理失效收藏 (${invalidCount})`;
  el.btnClearInvalidPins.style.display = invalidCount ? 'inline-flex' : 'none';
  for (const root of state.roots) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'root-chip'
      + (state.mode === 'directory' && samePath(state.currentPath, root.path) ? ' active' : '');
    btn.disabled = root.category === 'pinned-invalid';
    btn.title = btn.disabled ? `${root.path} · 可在偏好设置中清理` : root.path;

    const labelSpan = document.createElement('span');
    labelSpan.textContent = root.label;
    btn.appendChild(labelSpan);

    if (root.badge) {
      const badge = document.createElement('span');
      badge.className = 'root-badge';
      badge.textContent = `· ${root.badge}`;
      btn.appendChild(badge);
    }

    btn.addEventListener('click', () => {
      if (btn.disabled) return;
      loadDirectory(root.path);
    });
    el.rootsBar.appendChild(btn);
  }
}

function renderBreadcrumbs() {
  el.btnBack.disabled = state.historyIdx <= 0;
  el.btnForward.disabled = state.historyIdx < 0 || state.historyIdx >= state.history.length - 1;
  el.btnUp.disabled = !state.parentPath;

  const isPinned = Array.isArray(state.prefs.pinnedPaths)
    && state.prefs.pinnedPaths.some((p) => samePath(p, state.currentPath));
  el.btnPin.textContent = isPinned ? '★' : '☆';
  el.btnPin.classList.toggle('active', isPinned);
  el.btnPin.setAttribute('aria-pressed', String(isPinned));
  el.btnPin.setAttribute('aria-label', isPinned ? '取消收藏当前目录' : '收藏当前目录');

  if (state.editingPath) {
    el.breadcrumbs.style.display = 'none';
    el.pathInput.style.display = 'block';
    el.pathInput.value = state.currentPath;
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
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'crumb-btn' + (idx === state.breadcrumbs.length - 1 ? ' last' : '');
    btn.textContent = crumb.name;
    btn.title = crumb.path;
    btn.addEventListener('click', () => loadDirectory(crumb.path));
    el.breadcrumbs.appendChild(btn);
  });

  el.breadcrumbs.scrollLeft = el.breadcrumbs.scrollWidth;
}

function createBrowserRow(item, isDirMode) {
  const row = document.createElement('div');
  row.className = 'file-row'
    + (item.isDirectory ? ' is-dir' : '')
    + (samePath(state.selectedPath, item.path) ? ' selected' : '');
  row.dataset.path = item.path;
  row.title = `${item.path}\n右键打开快捷菜单`;

  const icon = document.createElement('div');
  icon.className = 'file-icon';
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = getIcon(item);
  row.appendChild(icon);

  const main = document.createElement('div');
  main.className = 'file-main';

  const nameLine = document.createElement('div');
  nameLine.className = 'file-name-line';

  const nameSpan = document.createElement('span');
  nameSpan.className = 'file-name';
  nameSpan.textContent = item.name;
  nameLine.appendChild(nameSpan);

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
    sub.textContent = `${item.conversationId.slice(0, 8)} · ${item.relativePath}`;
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
    meta.appendChild(sizeDiv);
  }
  row.appendChild(meta);

  row.appendChild(
    createItemRowActions({
      item,
      rowEl: row,
      canPreview: rpc.canPreview(),
      actions,
      className: 'row-actions',
    })
  );

  row.addEventListener('click', () => {
    ctxMenu.close();
    selectItemByPath(item.path, false);
  });

  row.addEventListener('dblclick', (e) => {
    if (e.target?.closest?.('button')) return;
    e.preventDefault();
    ctxMenu.close();
    if (item.isDirectory) {
      if (state.prefs.folderDoubleClick === 'reveal') {
        actions.reveal(item.path, row);
      } else {
        loadDirectory(item.path);
      }
    } else {
      actions.reveal(item.path, row);
    }
  });

  row.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    selectItemByPath(item.path, false);
    openBrowserItemMenu(item, row, e.clientX, e.clientY);
  });

  return row;
}

function renderList() {
  ctxMenu.close();
  const container = el.listContainer;
  const prevScrollTop = typeof container.scrollTop === 'number' ? container.scrollTop : 0;

  const isDirMode = state.mode === 'directory';
  const items = getCurrentItems();

  if (isDirMode) {
    el.countText.textContent = state.truncated
      ? `显示前 ${items.length} / ${state.totalCount} 项`
      : `${items.length} 项`;
  } else {
    el.countText.textContent = `${items.length} 个最近产物`;
  }

  if (!items || items.length === 0) {
    const msg = state.query
      ? `没有匹配 “${state.query}” 的文件`
      : isDirMode
        ? '当前目录为空（或文件被隐藏，可在右上角 ⚙ 开启显示隐藏文件）'
        : '暂未发现 Antigravity 产物文件';
    setEmptyMessage(container, msg, 'empty-state');
    return;
  }

  const frag = document.createDocumentFragment();
  for (const item of items) {
    frag.appendChild(createBrowserRow(item, isDirMode));
  }
  container.replaceChildren(frag);
  container.scrollTop = prevScrollTop;
}

function renderAll() {
  renderTabsAndToolbar();
  renderRoots();
  if (state.mode === 'directory') {
    renderBreadcrumbs();
  }
  renderList();
}
