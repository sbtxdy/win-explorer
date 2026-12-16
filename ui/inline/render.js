let filterIndicatorEl = null;
let elBtnInlineLbCopyImg = null;

function getInlineParentDirKey(item) {
  if (!item) return '';
  if (typeof item.parentDir === 'string' && item.parentDir.trim()) {
    return normalizeUiPath(item.parentDir.trim());
  }
  const raw = String(item.path || '').trim().replace(/\//g, '\\').replace(/\\+$/, '');
  if (!raw) return '';
  const idx = raw.lastIndexOf('\\');
  if (idx < 0) return '';
  if (idx === 2 && /^[a-zA-Z]:/.test(raw)) {
    return raw.slice(0, 3).toLowerCase();
  }
  if (idx === 0) return '\\';
  return normalizeUiPath(raw.slice(0, idx));
}

function getSameDirRevealableItems(items) {
  const existing = [];
  const seen = new Set();
  for (const it of items || []) {
    if (!it || !it.path || it.exists === false || it.isBrokenLink) continue;
    const norm = normalizeUiPath(it.path);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    existing.push(it);
  }
  if (existing.length < 2) return [];
  const firstParent = getInlineParentDirKey(existing[0]);
  if (!firstParent) return [];
  for (let i = 1; i < existing.length; i += 1) {
    if (getInlineParentDirKey(existing[i]) !== firstParent) return [];
  }
  return existing;
}

function ensureInlineRevealSelectedBtn() {
  return elBtnRevealSelected;
}

function ensureInlineLbCopyImageBtn() {
  if (elBtnInlineLbCopyImg) return elBtnInlineLbCopyImg;
  const actionsWrap = elBtnInlineLbCopy?.parentElement || elInlineLightbox?.querySelector?.('.inline-lb-actions');
  if (!actionsWrap) return null;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'hdr-btn inline-lb-copy-img-btn';
  btn.dataset.iconStart = 'copy';
  btn.textContent = '复制图片';
  btn.title = '复制图片到剪贴板';
  btn.setAttribute('aria-label', '复制图片到剪贴板');
  if (elBtnInlineLbCopy && elBtnInlineLbCopy.parentElement === actionsWrap) {
    actionsWrap.insertBefore(btn, elBtnInlineLbCopy);
  } else {
    actionsWrap.appendChild(btn);
  }
  elBtnInlineLbCopyImg = btn;
  return btn;
}

function openInlineItemContextMenu({ item, rowEl, clientX, clientY, options }) {
  const caps = rpc.getHostCapabilities();
  const entries = window.WinExplorerItemUi.buildItemContextMenu({
    item,
    rowEl,
    mode: 'inline',
    canPreview: rpc.canPreview(),
    canAttach: Boolean(caps && caps.updateModelContext),
    canStartNewChat: Boolean(caps && caps.message),
    actions,
    ...getDiffMenuOptions(item),
  });

  const itemKey = inlineItemKey(item);
  const checkedItems = state.checkedPaths.has(itemKey) ? getVisibleCheckedItems() : [];
  const sameDirRevealItems = getSameDirRevealableItems(checkedItems);
  if (sameDirRevealItems.length >= 2) {
    const count = sameDirRevealItems.length;
    let patchedReveal = false;
    for (const entry of entries) {
      if (entry && entry.type === 'bar' && Array.isArray(entry.items)) {
        for (const barItem of entry.items) {
          if (barItem && barItem.label === '定位') {
            barItem.title = `在资源管理器中同时定位已选 ${count} 项`;
            barItem.action = () => actions.revealMany(sameDirRevealItems, rowEl);
            patchedReveal = true;
            break;
          }
        }
      } else if (!patchedReveal && entry && entry.icon === 'locate' && typeof entry.action === 'function') {
        entry.label = `定位已选 ${count} 项`;
        entry.action = () => actions.revealMany(sameDirRevealItems, rowEl);
        patchedReveal = true;
      }
      if (patchedReveal) break;
    }
  }

  const exists = item && item.exists !== false;
  const broken = Boolean(item && item.isBrokenLink);
  if (exists && !broken && isCopyablePixelImage(item) && !entries.some((e) => e && e.label === '复制图片')) {
    const copyImgEntry = {
      label: '复制图片',
      icon: 'image',
      action: () => actions.copyImagePixels(item, rowEl),
    };
    const copyFileIdx = entries.findIndex((e) => e && (e.label === '复制文件' || e.label === '复制文件夹'));
    if (copyFileIdx >= 0) {
      entries.splice(copyFileIdx + 1, 0, copyImgEntry);
    } else {
      const mdIdx = entries.findIndex((e) => e && e.label === '复制 Markdown 链接');
      if (mdIdx >= 0) entries.splice(mdIdx + 1, 0, copyImgEntry);
      else entries.push(copyImgEntry);
    }
  }

  closeMoreMenu({ restoreFocus: false, immediate: true });
  ctxMenu.open(clientX, clientY, window.WinExplorerItemUi.compactMenuSeparators(entries), options);
}

function ensureFilterIndicator() {
  if (!filterIndicatorEl) {
    filterIndicatorEl = document.createElement('span');
    filterIndicatorEl.className = 'filter-indicator';
    filterIndicatorEl.setAttribute('aria-hidden', 'true');
  }
  return filterIndicatorEl;
}

function syncFilterIndicator(opts = {}) {
  const indicator = elStatusFilters.querySelector('.filter-indicator');
  const activeChip = Array.from(elStatusFilters.querySelectorAll('.filter-chip')).find(
    (c) => c.getAttribute('aria-pressed') === 'true'
  );
  positionSlidingIndicator(elStatusFilters, indicator, activeChip, {
    followY: true,
    mode: 'clip',
    radius: '999px',
    barHeight: 2,
    immediate: Boolean(opts.immediate),
  });
}

function renderStatusFilters(showFilter) {
  const wasVisible = elStatusFilters.classList.contains('visible');
  const focusInsideFilters = Boolean(
    document.activeElement && elStatusFilters.contains(document.activeElement)
  );
  const { counts, visible: hasFilterableStatuses } = showFilter
    ? getStatusFilterStats()
    : { counts: new Map(), visible: false };
  const visible = showFilter && hasFilterableStatuses;
  if (!visible && state.statusFilter !== null) {
    state.statusFilter = null;
  }
  elStatusFilters.style.display = visible ? 'flex' : 'none';
  elStatusFilters.classList.toggle('visible', visible);
  if (!visible) {
    delete elStatusFilters.dataset.filterSig;
    elStatusFilters.classList.remove('has-indicator');
    const indicator = elStatusFilters.querySelector('.filter-indicator');
    for (const child of Array.from(elStatusFilters.children)) {
      if (child !== indicator) child.remove();
    }
    if (focusInsideFilters && isFocusLost()) {
      focusIfAvailable(elFilterInput) || focusIfAvailable(elList) || focusIfAvailable(elBtnRefresh);
    }
    return;
  }

  const specs = [
    {
      key: '__all__',
      isAll: true,
      label: '',
      statusKey: '',
      text: `全部 (${state.items.length})`,
      pressed: state.statusFilter === null,
    },
  ];
  for (const [label, { count, key }] of counts) {
    specs.push({
      key: `status:${label}`,
      isAll: false,
      label,
      statusKey: key,
      text: `${label} (${count})`,
      pressed: state.statusFilter === label,
    });
  }

  const sig = specs.map((s) => `${s.key}=${s.text}`).join('\u0001');
  const existingChips = Array.from(elStatusFilters.querySelectorAll('.filter-chip'));
  if (elStatusFilters.dataset.filterSig === sig && existingChips.length === specs.length) {
    for (let i = 0; i < existingChips.length; i += 1) {
      existingChips[i].setAttribute('aria-pressed', String(specs[i].pressed));
    }
    syncFilterIndicator({ immediate: !wasVisible });
    return;
  }

  const activeEl = document.activeElement;
  const focusedFilter =
    activeEl && elStatusFilters.contains(activeEl) && activeEl.classList.contains('filter-chip')
      ? {
          isAll: activeEl.dataset?.filterAll === 'true',
          label: activeEl.dataset?.filterLabel || '',
        }
      : null;

  const indicator = ensureFilterIndicator();
  for (const child of Array.from(elStatusFilters.children)) {
    if (child !== indicator) child.remove();
  }
  if (!elStatusFilters.contains(indicator)) {
    elStatusFilters.appendChild(indicator);
  }

  elStatusFilters.dataset.filterSig = sig;
  let allChip = null;
  let restoredChip = null;
  for (const spec of specs) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'filter-chip';
    if (!spec.isAll && spec.statusKey) {
      const dot = document.createElement('span');
      dot.className = `status-dot ${spec.statusKey}`;
      dot.setAttribute('aria-hidden', 'true');
      button.appendChild(dot);
      const labelEl = document.createElement('span');
      labelEl.textContent = spec.text;
      button.appendChild(labelEl);
    } else {
      button.textContent = spec.text;
    }
    button.dataset.filterAll = String(spec.isAll);
    if (!spec.isAll) button.dataset.filterLabel = spec.label;
    button.setAttribute('aria-pressed', String(spec.pressed));
    button.addEventListener('click', () => {
      if (spec.isAll) {
        if (state.statusFilter === null) return;
        state.statusFilter = null;
      } else {
        state.statusFilter = state.statusFilter === spec.label ? null : spec.label;
      }
      render();
    });
    elStatusFilters.appendChild(button);
    if (spec.isAll) allChip = button;
    if (focusedFilter) {
      if (spec.isAll && focusedFilter.isAll) restoredChip = button;
      else if (!spec.isAll && !focusedFilter.isAll && focusedFilter.label === spec.label) restoredChip = button;
    }
  }
  syncFilterIndicator({ immediate: !wasVisible });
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
    elCollapseBar.replaceChildren();
    return;
  }
  const hiddenCount = totalAll - limit;
  elCollapseBar.className = 'collapse-bar show';
  elCollapseBar.setAttribute('aria-expanded', String(!state.collapsed));
  let label = elCollapseBar.querySelector('.collapse-label');
  let chev = elCollapseBar.querySelector('.collapse-chevron');
  if (!label || !chev) {
    label = document.createElement('span');
    label.className = 'collapse-label';
    chev = document.createElement('span');
    chev.className = 'ui-icon collapse-chevron';
    chev.dataset.icon = 'chevron-d';
    chev.setAttribute('aria-hidden', 'true');
    elCollapseBar.replaceChildren(label, chev);
  }
  const hasDir = state.items.some((it) => it && it.isDirectory);
  const unit = hasDir ? '项' : '个文件';
  const totalUnit = hasDir ? '项' : '个';
  const hiddenConflicts = state.collapsed
    ? state.items.slice(limit).filter((it) => it?.status?.key === 'conflict').length
    : 0;
  label.textContent = state.collapsed
    ? (hiddenConflicts > 0
        ? `展开其余 ${hiddenCount} ${unit}（含 ${hiddenConflicts} 处冲突）`
        : `展开其余 ${hiddenCount} ${unit}`)
    : `收起列表（仅显示前 ${limit} ${totalUnit}）`;
}

function createInlineRow(item, { grouped = false } = {}) {
  const itemKey = inlineItemKey(item);
  const exists = item.exists !== false;
  const broken = Boolean(item.isBrokenLink);
  const canOpenParent = !exists && item.parentDir && item.parentExists !== false;
  const isChecked = state.checkedPaths.has(itemKey);
  const isDeleted = item.status?.key === 'deleted' || !exists;
  const isSelected = Boolean(state.selectedPath && state.selectedPath === itemKey);
  const row = document.createElement('div');
  row.className =
    'row' +
    (isSelected ? ' selected' : '') +
    (isChecked ? ' checked' : '') +
    (isDeleted ? ' is-deleted' : '');
  if (isSelected) row.setAttribute('aria-current', 'true');
  row.dataset.path = item.path;
  row.dataset.itemKey = itemKey;
  const mtimeFull = exists && item.mtimeMs ? `\n修改时间：${formatFullTime(item.mtimeMs)}` : '';
  const sizeLine = !item.isDirectory && exists && !broken ? ` · ${formatSize(item.size)}` : '';
  row.title = !exists
    ? `${formatItemRef(item)}\n文件不存在`
    : broken
      ? `${formatItemRef(item)}${mtimeFull}\n失效符号链接`
      : item.isDirectory
        ? `${formatItemRef(item)}${mtimeFull}`
        : `${formatItemRef(item)}${sizeLine}${mtimeFull}`;

  const check = document.createElement('input');
  check.type = 'checkbox';
  check.className = 'row-check';
  check.checked = isChecked;
  check.title = '勾选以批量引用或复制';
  check.setAttribute('aria-label', `勾选 ${item.name}`);
  let checkShiftPending = false;
  check.addEventListener('click', (e) => {
    e.stopPropagation();
    checkShiftPending = Boolean(e.shiftKey);
  });
  check.addEventListener('dblclick', (e) => {
    e.stopPropagation();
  });
  check.addEventListener('change', () => {
    const useRange = checkShiftPending;
    checkShiftPending = false;
    if (useRange) {
      applyInlineRangeCheck(itemKey, check.checked);
    } else {
      toggleCheckedPath(itemKey);
    }
    syncInlineCheckedUi();
  });
  row.appendChild(check);

  const isImg = exists && !broken && !item.isDirectory && isImageFile(item);
  if (isImg) {
    const thumbBtn = document.createElement('button');
    thumbBtn.type = 'button';
    thumbBtn.className = 'row-thumb-btn';
    thumbBtn.title = '点击放大预览图片';
    thumbBtn.setAttribute('aria-label', `放大预览 ${item.name}`);
    const icon = document.createElement('span');
    icon.className = 'icon ui-icon row-thumb-fallback';
    icon.dataset.icon = getIconName(item);
    icon.setAttribute('aria-hidden', 'true');
    const thumbImg = document.createElement('img');
    thumbImg.className = 'row-thumb-img';
    thumbImg.alt = '';
    thumbImg.loading = 'lazy';
    const thumbKey = inlineThumbCacheKey(item);
    thumbImg.dataset.thumbPath = item.path;
    thumbImg.dataset.thumbKey = thumbKey;
    const cachedUrl = thumbKey ? inlineThumbCache.get(thumbKey) : '';
    if (cachedUrl) {
      thumbImg.src = cachedUrl;
      thumbImg.classList.add('is-loaded');
      thumbBtn.classList.add('has-thumb');
    }
    thumbBtn.appendChild(icon);
    thumbBtn.appendChild(thumbImg);
    thumbBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      ctxMenu.close();
      openInlineImageLightbox(item, thumbBtn);
    });
    thumbBtn.addEventListener('dblclick', (e) => e.stopPropagation());
    row.appendChild(thumbBtn);
  } else {
    const icon = document.createElement('div');
    icon.className = 'icon ui-icon';
    icon.dataset.icon = getIconName(item);
    icon.setAttribute('aria-hidden', 'true');
    row.appendChild(icon);
  }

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

  const git = item.git;
  if (git && (git.binary || git.added || git.deleted)) {
    const clickableDiff = canShowDiff(item);
    const stat = document.createElement(clickableDiff ? 'button' : 'span');
    if (clickableDiff) {
      stat.type = 'button';
      stat.tabIndex = -1;
      const diffOpen = state.diffs.has(diffKey(item));
      stat.className = 'diffstat is-clickable';
      stat.setAttribute('aria-expanded', diffOpen ? 'true' : 'false');
      stat.setAttribute('aria-label', `${diffOpen ? '收起' : '查看'} ${item.name} 的 Git 差异`);
      stat.addEventListener('click', (e) => {
        e.stopPropagation();
        ctxMenu.close();
        toggleDiff(item);
      });
      stat.addEventListener('dblclick', (e) => {
        e.stopPropagation();
      });
    } else {
      stat.className = 'diffstat';
    }
    if (git.binary) {
      stat.textContent = '二进制';
      stat.title = clickableDiff ? 'Git：二进制文件有改动（点击展开或收起差异）' : 'Git：二进制文件有改动';
    } else {
      for (const [cls, text] of [['add', git.added ? `+${git.added}` : ''], ['del', git.deleted ? `−${git.deleted}` : '']]) {
        if (!text) continue;
        const part = document.createElement('span');
        part.className = cls;
        part.textContent = text;
        stat.appendChild(part);
      }
      stat.title = clickableDiff
        ? `Git：新增 ${git.added || 0} 行，删除 ${git.deleted || 0} 行（点击展开或收起差异）`
        : `Git：新增 ${git.added || 0} 行，删除 ${git.deleted || 0} 行`;
    }
    nameLine.appendChild(stat);
  }

  if (!exists && (!item.status || item.status.key !== 'deleted')) {
    const miss = document.createElement('span');
    miss.className = 'missing-tag';
    miss.textContent = '不存在';
    nameLine.appendChild(miss);
  } else if (exists && broken) {
    const brokenTag = document.createElement('span');
    brokenTag.className = 'missing-tag';
    brokenTag.textContent = '失效链接';
    nameLine.appendChild(brokenTag);
  }
  main.appendChild(nameLine);

  const displayPath = item.subLabel || item.relativePath || item.path;
  const reference = item.location ? `${displayPath}:${item.location}` : displayPath;
  const groupedSubText = item.note
    ? (item.location ? `${item.note} · :${item.location}` : item.note)
    : (item.location ? `:${item.location}` : '');
  if (!grouped) {
    const sub = document.createElement('div');
    sub.className = 'sub';
    if (item.note) {
      const noteEl = document.createElement('span');
      noteEl.textContent = item.note;
      const sepEl = document.createElement('span');
      sepEl.textContent = ' · ';
      const pathEl = document.createElement('span');
      pathEl.className = 'sub-path';
      pathEl.textContent = reference;
      sub.appendChild(noteEl);
      sub.appendChild(sepEl);
      sub.appendChild(pathEl);
      sub.title = `${item.note} · ${reference}`;
    } else {
      const pathEl = document.createElement('span');
      pathEl.className = 'sub-path';
      pathEl.textContent = reference;
      sub.appendChild(pathEl);
      sub.title = reference;
    }
    main.appendChild(sub);
  } else if (groupedSubText) {
    const sub = document.createElement('div');
    sub.className = 'sub';
    if (item.note) {
      const noteEl = document.createElement('span');
      noteEl.textContent = item.note;
      sub.appendChild(noteEl);
      if (item.location) {
        const sepEl = document.createElement('span');
        sepEl.textContent = ' · ';
        const locEl = document.createElement('span');
        locEl.className = 'sub-path';
        locEl.textContent = `:${item.location}`;
        sub.appendChild(sepEl);
        sub.appendChild(locEl);
      }
    } else {
      const locEl = document.createElement('span');
      locEl.className = 'sub-path';
      locEl.textContent = `:${item.location}`;
      sub.appendChild(locEl);
    }
    sub.title = item.note ? `${item.note} · ${reference}` : reference;
    main.appendChild(sub);
  }
  row.appendChild(main);

  if (exists && !broken && item.mtimeMs) {
    const mtime = document.createElement('div');
    mtime.className = 'mtime';
    mtime.textContent = formatTime(item.mtimeMs);
    mtime.title = `修改时间：${formatFullTime(item.mtimeMs)}`;
    row.appendChild(mtime);
  }

  if (exists && !broken) {
    const size = document.createElement('div');
    size.className = 'size';
    if (item.isDirectory) {
      size.setAttribute('aria-hidden', 'true');
    } else {
      size.textContent = formatSize(item.size);
      if (item.mtimeMs) {
        size.title = `${formatSize(item.size)} · 修改于 ${formatFullTime(item.mtimeMs)}`;
      }
    }
    row.appendChild(size);
  }

  row.appendChild(
    createItemRowActions({
      item,
      rowEl: row,
      canPreview: rpc.canPreview(),
      actions,
      className: 'actions',
      ...getDiffMenuOptions(item),
    })
  );

  row.addEventListener('click', (e) => {
    ctxMenu.close();
    if (e.shiftKey) {
      e.preventDefault();
      const desired = !state.checkedPaths.has(itemKey);
      applyInlineRangeCheck(itemKey, desired);
      syncInlineCheckedUi();
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      toggleCheckedPath(itemKey);
      state.selectedPath = itemKey;
      syncInlineCheckedUi();
      return;
    }
    selectInlineRowByPath(itemKey, false);
  });

  row.addEventListener('dblclick', (e) => {
    if (e.target?.closest?.('button') || e.target?.closest?.('input')) return;
    e.preventDefault();
    ctxMenu.close();
    openItemDefault(item, row, actions, { onUnreachable: () => showStatus('文件与所在目录均不存在', true) });
  });

  row.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    selectInlineRowByPath(itemKey, false);
    openInlineItemContextMenu({ item, rowEl: row, clientX: e.clientX, clientY: e.clientY });
  });

  return row;
}

function appendDiffNote(parent, text, tone = '') {
  const note = document.createElement('div');
  note.className = `diff-note${tone ? ` ${tone}` : ''}`;
  note.textContent = text;
  parent.appendChild(note);
}

function tokenizeDiffWords(text) {
  return text.match(/[A-Za-z0-9_]+|\s+|[^\s]/gu) || [];
}

function computeInlineWordDiff(delText, addText) {
  if (typeof delText !== 'string' || typeof addText !== 'string') return null;
  if (delText === addText || delText.length > 1000 || addText.length > 1000) return null;
  const delTokens = tokenizeDiffWords(delText);
  const addTokens = tokenizeDiffWords(addText);
  const maxPrefix = Math.min(delTokens.length, addTokens.length);
  let prefixLen = 0;
  while (prefixLen < maxPrefix && delTokens[prefixLen] === addTokens[prefixLen]) {
    prefixLen += 1;
  }
  let suffixLen = 0;
  const maxSuffix = Math.min(delTokens.length - prefixLen, addTokens.length - prefixLen);
  while (
    suffixLen < maxSuffix &&
    delTokens[delTokens.length - 1 - suffixLen] === addTokens[addTokens.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }
  if (prefixLen === 0 && suffixLen === 0) return null;
  const delPrefix = delTokens.slice(0, prefixLen).join('');
  const delChanged = delTokens.slice(prefixLen, delTokens.length - suffixLen).join('');
  const delSuffix = suffixLen > 0 ? delTokens.slice(delTokens.length - suffixLen).join('') : '';
  const addPrefix = addTokens.slice(0, prefixLen).join('');
  const addChanged = addTokens.slice(prefixLen, addTokens.length - suffixLen).join('');
  const addSuffix = suffixLen > 0 ? addTokens.slice(addTokens.length - suffixLen).join('') : '';
  return {
    del: [delPrefix, delChanged, delSuffix],
    add: [addPrefix, addChanged, addSuffix],
  };
}

function computeHunkWordDiffs(lines) {
  const slices = new Array(lines.length).fill(null);
  let i = 0;
  while (i < lines.length) {
    if (lines[i].t !== '-') {
      i += 1;
      continue;
    }
    const delStart = i;
    while (i < lines.length && lines[i].t === '-') i += 1;
    const delCount = i - delStart;
    const addStart = i;
    while (i < lines.length && lines[i].t === '+') i += 1;
    const addCount = i - addStart;
    if (delCount > 0 && delCount === addCount && delCount <= 12) {
      for (let k = 0; k < delCount; k += 1) {
        const pair = computeInlineWordDiff(lines[delStart + k].s, lines[addStart + k].s);
        if (pair) {
          slices[delStart + k] = pair.del;
          slices[addStart + k] = pair.add;
        }
      }
    }
  }
  return slices;
}

function formatDiffLineText(line) {
  return line.t === '\\' ? line.s : `${line.p || line.t}${line.s}`;
}

function formatDiffHunkText(hunk) {
  const out = [];
  if (hunk.header) out.push(hunk.header);
  for (const line of hunk.lines || []) {
    out.push(formatDiffLineText(line));
  }
  return out.join('\n');
}

function formatDiffFullText(sections) {
  const blocks = [];
  for (const section of sections || []) {
    if (section.binary || !Array.isArray(section.hunks) || section.hunks.length === 0) continue;
    const parts = [];
    if (sections.length > 1 && section.label) {
      parts.push(`--- ${section.label} ---`);
    }
    for (const hunk of section.hunks) {
      parts.push(formatDiffHunkText(hunk));
    }
    if (parts.length > 0) blocks.push(parts.join('\n'));
  }
  return blocks.join('\n\n');
}

function bindCopyableLineNumber(lnEl, ln, item) {
  if (ln == null || !item?.path) return;
  lnEl.classList.add('is-copyable');
  lnEl.title = '点击复制路径与行号';
  lnEl.dataset.line = String(ln);
  lnEl.addEventListener('click', async (e) => {
    e.stopPropagation();
    const ref = `${item.path}#L${ln}`;
    if (await actions.copyText(ref, `已复制位置：${item.name || item.path}#L${ln}`)) {
      flashButtonCopied(lnEl);
    }
  });
}

function createDiffLine(line, wordDiffSlice = null, item = null) {
  const el = document.createElement('div');
  const kind = line.t === '+' ? 'add' : line.t === '-' ? 'del' : line.t === '\\' ? 'meta' : 'ctx';
  el.className = `diff-line ${kind}`;
  const oldNo = document.createElement('span');
  oldNo.className = 'diff-ln';
  oldNo.textContent = line.o != null ? String(line.o) : '';
  if (line.n == null && line.o != null) {
    bindCopyableLineNumber(oldNo, line.o, item);
  }
  const newNo = document.createElement('span');
  newNo.className = 'diff-ln';
  newNo.textContent = line.n != null ? String(line.n) : '';
  if (line.n != null) {
    bindCopyableLineNumber(newNo, line.n, item);
  }
  const code = document.createElement('span');
  code.className = 'diff-code';
  const linePrefix = kind === 'meta' ? '' : (line.p || line.t);
  if (linePrefix.length > 1) {
    code.style.setProperty('--diff-prefix-ch', `${linePrefix.length}ch`);
  }
  if (wordDiffSlice && (kind === 'del' || kind === 'add')) {
    const [prefix, changed, suffix] = wordDiffSlice;
    if (changed) {
      code.appendChild(document.createTextNode(`${linePrefix}${prefix}`));
      const mark = document.createElement('mark');
      mark.className = kind === 'del' ? 'diff-word-del' : 'diff-word-add';
      mark.textContent = changed;
      code.appendChild(mark);
      if (suffix) {
        code.appendChild(document.createTextNode(suffix));
      }
    } else {
      code.textContent = `${linePrefix}${line.s}`;
    }
  } else {
    code.textContent = kind === 'meta' ? line.s : `${linePrefix}${line.s}`;
  }
  el.appendChild(oldNo);
  el.appendChild(newNo);
  el.appendChild(code);
  return el;
}

function syncDiffPanelState(panel, entry) {
  panel.classList.toggle('is-wrap', state.diffWrap);
  const refreshing = Boolean(entry && entry.refreshing);
  panel.classList.toggle('is-refreshing', refreshing);
  panel.style.opacity = refreshing ? '0.72' : '';
  if (refreshing) panel.setAttribute('aria-busy', 'true');
  else panel.removeAttribute('aria-busy');
  const wrapBtn = panel.querySelector('.diff-wrap-btn');
  if (wrapBtn) {
    wrapBtn.setAttribute('aria-pressed', String(state.diffWrap));
    wrapBtn.title = state.diffWrap
      ? '自动换行已开启（点击改为横向滚动查看）'
      : '当前为横向滚动（点击开启自动换行）';
  }
}

function createDiffPanel(item, entry) {
  const panelKey = diffKey(item);
  const panel = document.createElement('div');
  panel.className = state.diffWrap ? 'diff-panel is-wrap' : 'diff-panel';
  panel.dataset.diffFor = panelKey;
  panel.setAttribute('role', 'region');
  panel.setAttribute('aria-label', `${item.name} 的 Git 差异`);
  if (entry.status === 'loading') {
    appendDiffNote(panel, '正在读取差异…');
    syncDiffPanelState(panel, entry);
    return panel;
  }
  if (entry.status === 'error') {
    const errRow = document.createElement('div');
    errRow.className = 'diff-note is-error';
    const errText = document.createElement('span');
    errText.textContent = `读取差异失败：${entry.error}`;
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'mini-btn diff-retry-btn';
    retryBtn.textContent = '重试';
    retryBtn.addEventListener('click', () => {
      const currentItem = state.items.find((it) => diffKey(it) === panelKey) || item;
      loadDiff(currentItem);
    });
    errRow.appendChild(errText);
    errRow.appendChild(retryBtn);
    panel.appendChild(errRow);
    syncDiffPanelState(panel, entry);
    return panel;
  }
  panel.dataset.diffDataToken = String(entry.dataToken ?? entry.token ?? '');
  const sections = entry.data?.sections || [];
  if (!sections.length) {
    appendDiffNote(panel, '当前没有 Git 改动');
    syncDiffPanelState(panel, entry);
    return panel;
  }
  const hasTextDiff = sections.some((s) => !s.binary && Array.isArray(s.hunks) && s.hunks.length > 0);
  sections.forEach((section, secIdx) => {
    const head = document.createElement('div');
    head.className = 'diff-section-head';
    const label = document.createElement('span');
    label.textContent = section.label;
    head.appendChild(label);
    if (section.added || section.deleted) {
      const add = document.createElement('span');
      add.className = 'add';
      add.textContent = `+${section.added}`;
      const del = document.createElement('span');
      del.className = 'del';
      del.textContent = `−${section.deleted}`;
      head.appendChild(add);
      head.appendChild(del);
    }
    if (secIdx === 0) {
      const headActions = document.createElement('div');
      headActions.className = 'diff-head-actions';
      if (hasTextDiff) {
        const copyDiffBtn = document.createElement('button');
        copyDiffBtn.type = 'button';
        copyDiffBtn.className = 'mini-btn diff-copy-btn';
        copyDiffBtn.dataset.iconStart = 'copy';
        copyDiffBtn.textContent = '复制差异';
        copyDiffBtn.title = '复制当前文件的全部差异文本';
        copyDiffBtn.setAttribute('aria-label', `复制 ${item.name} 的全部差异`);
        copyDiffBtn.addEventListener('click', async () => {
          const text = formatDiffFullText(sections);
          if (!text) return;
          if (await actions.copyText(text, `已复制 ${item.name} 的差异内容`)) {
            flashButtonCopied(copyDiffBtn);
          }
        });
        headActions.appendChild(copyDiffBtn);

        const wrapBtn = document.createElement('button');
        wrapBtn.type = 'button';
        wrapBtn.className = 'mini-btn diff-wrap-btn';
        wrapBtn.dataset.iconStart = 'wrap';
        wrapBtn.textContent = '自动换行';
        wrapBtn.setAttribute('aria-pressed', String(state.diffWrap));
        wrapBtn.title = state.diffWrap
          ? '自动换行已开启（点击改为横向滚动查看）'
          : '当前为横向滚动（点击开启自动换行）';
        wrapBtn.addEventListener('click', () => toggleDiffWrap());
        headActions.appendChild(wrapBtn);
      }
      const caps = rpc.getHostCapabilities();
      if (caps && caps.updateModelContext) {
        const attachDiffBtn = document.createElement('button');
        attachDiffBtn.type = 'button';
        attachDiffBtn.className = 'mini-btn diff-attach-btn';
        attachDiffBtn.dataset.iconStart = 'quote';
        attachDiffBtn.textContent = '引用差异';
        attachDiffBtn.title = '将此文件的 Git 差异引用到下一条消息';
        attachDiffBtn.setAttribute('aria-label', `引用 ${item.name} 的 Git 差异到对话`);
        attachDiffBtn.addEventListener('click', () => {
          const currentItem = state.items.find((it) => diffKey(it) === panelKey) || item;
          actions.attachDiffToContext(currentItem, null, '文件卡片');
        });
        headActions.appendChild(attachDiffBtn);
      }
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'mini-btn diff-close-btn';
      closeBtn.textContent = '收起';
      closeBtn.setAttribute('aria-label', `收起 ${item.name} 的差异`);
      closeBtn.addEventListener('click', () => {
        const currentItem = state.items.find((it) => diffKey(it) === panelKey) || item;
        toggleDiff(currentItem);
      });
      headActions.appendChild(closeBtn);
      head.appendChild(headActions);
    }
    panel.appendChild(head);
    if (section.binary) {
      appendDiffNote(panel, '二进制文件，无法显示文本差异');
      return;
    }
    if (!section.hunks.length) {
      const isEmptyUntracked =
        !section.truncated &&
        (item?.git?.stage === 'untracked' ||
          item?.status?.key === 'untracked' ||
          section.label === '未跟踪的新文件') &&
        (item?.size === 0 || item?.size == null);
      appendDiffNote(
        panel,
        section.truncated
          ? '差异过长，已省略'
          : isEmptyUntracked
            ? '当前为空文件，尚无文本内容'
            : '没有文本差异（可能仅重命名或权限变更）'
      );
      return;
    }
    const body = document.createElement('div');
    body.className = 'diff-body';
    body.tabIndex = -1;
    const content = document.createElement('div');
    content.className = 'diff-content';
    for (const hunk of section.hunks) {
      const hunkRow = document.createElement('div');
      hunkRow.className = 'diff-hunk-row';
      const hunkHead = document.createElement('span');
      hunkHead.className = 'diff-hunk';
      hunkHead.textContent = hunk.header;
      const hunkCopyBtn = document.createElement('button');
      hunkCopyBtn.type = 'button';
      hunkCopyBtn.className = 'diff-hunk-copy';
      hunkCopyBtn.textContent = '复制块';
      hunkCopyBtn.title = '复制此差异块';
      hunkCopyBtn.setAttribute('aria-label', `复制差异块 ${hunk.header}`);
      hunkCopyBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const text = formatDiffHunkText(hunk);
        if (await actions.copyText(text, '已复制差异块')) {
          flashButtonCopied(hunkCopyBtn);
        }
      });
      hunkRow.appendChild(hunkHead);
      hunkRow.appendChild(hunkCopyBtn);
      content.appendChild(hunkRow);
      const hunkLines = hunk.lines || [];
      const wordSlices = computeHunkWordDiffs(hunkLines);
      hunkLines.forEach((line, idx) => {
        content.appendChild(createDiffLine(line, wordSlices[idx], item));
      });
    }
    body.appendChild(content);
    panel.appendChild(body);
    if (section.truncated) appendDiffNote(panel, '差异过长，仅显示前一部分', 'is-warn');
  });
  syncDiffPanelState(panel, entry);
  return panel;
}

function setScopedButtonLabel(btn, visibleLabel, scopeSuffix = '') {
  const parts = [];
  if (visibleLabel) {
    const p = document.createElement('span');
    p.textContent = visibleLabel;
    parts.push(p);
  }
  if (scopeSuffix) {
    const s = document.createElement('span');
    s.className = 'hdr-btn-scope';
    s.textContent = scopeSuffix;
    parts.push(s);
  }
  btn.replaceChildren(...parts);
}

function syncDirGroupCheckboxes(dirGroups) {
  if (!Array.isArray(dirGroups) || !dirGroups.length) return;
  const groupMap = new Map(dirGroups.map((g) => [g.key, g]));
  for (const section of elList.querySelectorAll('.dir-group')) {
    const group = groupMap.get(section.dataset?.groupKey);
    if (!group) continue;
    const chk = section.querySelector('.group-check');
    if (!chk) continue;
    let checkedInGroup = 0;
    for (const item of group.items) {
      if (state.checkedPaths.has(inlineItemKey(item))) checkedInGroup += 1;
    }
    chk.checked = checkedInGroup === group.items.length && group.items.length > 0;
    chk.indeterminate = checkedInGroup > 0 && checkedInGroup < group.items.length;
    section.classList.toggle('has-checked', checkedInGroup > 0);
  }
}

function createDirGroupSection(group, { onRenderItem }) {
  const isCollapsed = state.collapsedGroups.has(group.key);
  let checkedInGroup = 0;
  for (const item of group.items) {
    if (state.checkedPaths.has(inlineItemKey(item))) checkedInGroup += 1;
  }
  const allChecked = checkedInGroup === group.items.length && group.items.length > 0;
  const someChecked = checkedInGroup > 0 && checkedInGroup < group.items.length;

  const section = document.createElement('section');
  section.className =
    'dir-group' +
    (isCollapsed ? ' is-collapsed' : '') +
    (checkedInGroup > 0 ? ' has-checked' : '');
  section.dataset.groupKey = group.key;
  section.setAttribute('aria-label', `目录 ${group.label}，共 ${group.items.length} 项`);

  const head = document.createElement('div');
  head.className = 'dir-group-head';

  const groupCheck = document.createElement('input');
  groupCheck.type = 'checkbox';
  groupCheck.className = 'row-check group-check';
  groupCheck.checked = allChecked;
  groupCheck.indeterminate = someChecked;
  groupCheck.title = `勾选或取消目录 ${group.label} 下的全部 ${group.items.length} 项`;
  groupCheck.setAttribute('aria-label', `勾选目录 ${group.label} 下的全部 ${group.items.length} 项`);
  groupCheck.addEventListener('click', (e) => {
    e.stopPropagation();
  });
  groupCheck.addEventListener('change', () => {
    const shouldCheck = !group.items.every((it) => state.checkedPaths.has(inlineItemKey(it)));
    for (const item of group.items) {
      const k = inlineItemKey(item);
      if (!k) continue;
      if (shouldCheck) state.checkedPaths.add(k);
      else state.checkedPaths.delete(k);
    }
    const lastItem = group.items[group.items.length - 1];
    state.lastCheckedAnchorPath = lastItem ? inlineItemKey(lastItem) : null;
    syncInlineCheckedUi();
  });
  head.appendChild(groupCheck);

  const toggleBtn = document.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.className = 'dir-group-toggle';
  toggleBtn.dataset.groupKey = group.key;
  toggleBtn.setAttribute('aria-expanded', String(!isCollapsed));
  toggleBtn.title = group.isRoot && state.sourceDir
    ? `${state.sourceDir}（点击${isCollapsed ? '展开' : '折叠'}）`
    : `${group.label}（点击${isCollapsed ? '展开' : '折叠'}）`;

  const chev = document.createElement('span');
  chev.className = 'ui-icon dir-group-chevron';
  chev.dataset.icon = 'chevron-d';
  chev.setAttribute('aria-hidden', 'true');
  toggleBtn.appendChild(chev);

  const folderIcon = document.createElement('span');
  folderIcon.className = 'ui-icon dir-group-folder';
  folderIcon.dataset.icon = 'folder';
  folderIcon.setAttribute('aria-hidden', 'true');
  toggleBtn.appendChild(folderIcon);

  const nameSpan = document.createElement('span');
  nameSpan.className = 'dir-group-name';
  nameSpan.textContent = group.label;
  toggleBtn.appendChild(nameSpan);

  const countSpan = document.createElement('span');
  countSpan.className = 'dir-group-count';
  countSpan.textContent = `${group.items.length}`;
  toggleBtn.appendChild(countSpan);

  if (group.conflictCount > 0) {
    const conflictSpan = document.createElement('span');
    conflictSpan.className = 'dir-group-conflict';
    conflictSpan.textContent = `${group.conflictCount} 冲突`;
    toggleBtn.appendChild(conflictSpan);
  }

  if (group.added > 0 || group.deleted > 0) {
    const gitSpan = document.createElement('span');
    gitSpan.className = 'dir-group-git';
    if (group.added > 0) {
      const a = document.createElement('span');
      a.className = 'add';
      a.textContent = `+${group.added}`;
      gitSpan.appendChild(a);
    }
    if (group.deleted > 0) {
      const d = document.createElement('span');
      d.className = 'del';
      d.textContent = `−${group.deleted}`;
      gitSpan.appendChild(d);
    }
    toggleBtn.appendChild(gitSpan);
  }

  toggleBtn.addEventListener('click', () => {
    ctxMenu.close();
    const nextCollapsed = !state.collapsedGroups.has(group.key);
    if (nextCollapsed) {
      state.collapsedGroups.add(group.key);
    } else {
      state.collapsedGroups.delete(group.key);
    }
    if (!elList || section.parentElement !== elList) {
      render();
      announceAria(`${nextCollapsed ? '已折叠' : '已展开'}目录 ${group.label}`);
      return;
    }
    const motion = window.WinExplorerMotion;
    const allChildren = Array.from(elList.children || []);
    const secIdx = allChildren.indexOf(section);
    const siblingGroups = secIdx >= 0 ? allChildren.slice(secIdx + 1) : [];
    const prevRects = motion && siblingGroups.length > 0 ? motion.captureRects(siblingGroups) : null;

    section.classList.toggle('is-collapsed', nextCollapsed);
    toggleBtn.setAttribute('aria-expanded', String(!nextCollapsed));
    toggleBtn.title = group.isRoot && state.sourceDir
      ? `${state.sourceDir}（点击${nextCollapsed ? '展开' : '折叠'}）`
      : `${group.label}（点击${nextCollapsed ? '展开' : '折叠'}）`;

    const existingBody = section.querySelector('.dir-group-body');
    const staleToFetch = [];
    if (nextCollapsed) {
      if (existingBody) existingBody.remove();
    } else if (!existingBody) {
      const body = document.createElement('div');
      body.className = 'dir-group-body';
      for (const item of group.items) {
        const row = createInlineRow(item, { grouped: true });
        body.appendChild(row);
        const key = diffKey(item);
        let diffEntry = state.diffs.get(key);
        if (diffEntry && canShowDiff(item)) {
          if (diffEntry.stale) {
            const started = beginDiffRefreshEntry(item, diffEntry);
            diffEntry = started.entry;
            staleToFetch.push({
              item,
              key: started.key,
              token: started.token,
              isRefresh: diffEntry.status === 'ready',
            });
          }
          row.classList.add('diff-open');
          body.appendChild(createDiffPanel(item, diffEntry));
        }
      }
      section.appendChild(body);
      if (motion) {
        motion.animateDirectionalEnter(body, 'down', {
          distance: 4,
          duration: motion.MOTION_DURATIONS.enterFast,
          easing: motion.MOTION_EASINGS.springCrisp,
        });
      }
    }

    if (motion && prevRects) {
      motion.playFlip(prevRects, siblingGroups, {
        duration: nextCollapsed ? motion.MOTION_DURATIONS.exitBase : motion.MOTION_DURATIONS.enterBase,
        easing: nextCollapsed ? motion.MOTION_EASINGS.exit : motion.MOTION_EASINGS.springCrisp,
      });
    }
    const nextView = computeViewState();
    elCard.classList.toggle('has-open-diff', nextView.totalAll > 0 && nextView.filtered.length > 0 && hasAnyOpenDiff(nextView.renderedItems));
    syncInlineToggleAllDiffsButton(nextView);
    observeInlineImageThumbs();
    syncInlineRowActionTabIndex();
    reportSize();
    for (const pending of staleToFetch) {
      fetchDiffForToken(pending.item, pending.key, pending.token, { isRefresh: pending.isRefresh });
    }
    announceAria(`${nextCollapsed ? '已折叠' : '已展开'}目录 ${group.label}`);
  });

  head.appendChild(toggleBtn);
  section.appendChild(head);

  if (!isCollapsed) {
    const body = document.createElement('div');
    body.className = 'dir-group-body';
    for (const item of group.items) {
      onRenderItem(body, item);
    }
    section.appendChild(body);
  }

  return section;
}

function syncInlineToggleAllDiffsButton(viewState) {
  if (!elBtnToggleAllDiffs || !viewState) return;
  const diffableCount = viewState.renderedItems.filter((it) => canShowDiff(it)).length;
  const anyOpenDiff = hasAnyOpenDiff(viewState.renderedItems);
  elBtnToggleAllDiffs.style.display = diffableCount >= 2 ? 'inline-flex' : 'none';
  elBtnToggleAllDiffs.setAttribute('aria-pressed', String(anyOpenDiff));
  elBtnToggleAllDiffs.classList.toggle('is-open', anyOpenDiff);
  setScopedButtonLabel(elBtnToggleAllDiffs, anyOpenDiff ? '收起差异' : '展开差异');
  elBtnToggleAllDiffs.title = anyOpenDiff
    ? '收起全部已展开的 Git 差异'
    : '展开当前列表中的 Git 差异（最多 10 个）';
}

function syncGitBaseSelect() {
  if (!elGitBaseSelect) return;
  const show = state.sourceMode === 'git' && Boolean(state.git);
  elGitBaseSelect.style.display = show ? 'inline-block' : 'none';
  if (!show) return;
  const currentBase = state.gitBaseSwitching && pendingGitBase !== null
    ? pendingGitBase
    : (state.git?.base || state.gitBase || '');
  const options = [{ value: '', label: '工作区 (HEAD)', disabled: false }];
  const seen = new Set(['']);
  for (const c of state.gitCommits || []) {
    const id = c && (c.shortHash || c.hash);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const subj = c.subject && c.subject.length > 26 ? `${c.subject.slice(0, 25)}…` : (c.subject || '');
    options.push({ value: id, label: subj ? `${id} · ${subj}` : id, disabled: false });
  }
  if (currentBase && !seen.has(currentBase)) {
    options.splice(1, 0, { value: currentBase, label: `对比 ${currentBase}`, disabled: false });
  }
  if (state.gitCommitsError && (!state.gitCommits || state.gitCommits.length === 0)) {
    options.push({ value: '__git_commits_error__', label: '未能读取最近提交', disabled: true });
  }
  const sig = options.map((o) => `${o.value}=${o.label}=${o.disabled ? 1 : 0}`).join('\u0001');
  if (elGitBaseSelect.dataset.optSig !== sig) {
    elGitBaseSelect.dataset.optSig = sig;
    const frag = document.createDocumentFragment();
    for (const opt of options) {
      const o = document.createElement('option');
      o.value = opt.value;
      o.textContent = opt.label;
      if (opt.disabled) o.disabled = true;
      frag.appendChild(o);
    }
    elGitBaseSelect.replaceChildren(frag);
  }
  elGitBaseSelect.value = currentBase;
  elGitBaseSelect.disabled = Boolean(state.stagingBusy || state.gitBaseSwitching);
  elGitBaseSelect.title = state.gitCommitsError && (!state.gitCommits || state.gitCommits.length === 0)
    ? '切换 Git 对比基准（未能读取最近提交，重新打开可重试）'
    : '切换 Git 对比基准（工作区或最近 10 条提交）';
}

function syncSelectAllCheckbox(viewState) {
  if (!elChkSelectAll) return;
  const visible = viewState?.visibleItems || [];
  const show = visible.length > 1;
  elChkSelectAll.style.display = show ? 'inline-flex' : 'none';
  if (!show) {
    elChkSelectAll.checked = false;
    elChkSelectAll.indeterminate = false;
    return;
  }
  const checkedCount = (viewState?.visibleCheckedItems || []).length;
  elChkSelectAll.checked = checkedCount === visible.length;
  elChkSelectAll.indeterminate = checkedCount > 0 && checkedCount < visible.length;
  elChkSelectAll.title = checkedCount === visible.length
    ? `取消全选当前 ${visible.length} 项`
    : `全选当前 ${visible.length} 项`;
}

let inlineThumbActiveCount = 0;
const inlineThumbQueue = [];

function applyInlineThumbImg(img, dataUrl) {
  if (!img || img.isConnected === false) return;
  img.src = dataUrl;
  img.classList.add('is-loaded');
  img.parentElement?.classList?.add('has-thumb');
}

function pumpInlineThumbQueue() {
  while (inlineThumbActiveCount < 2 && inlineThumbQueue.length > 0) {
    const task = inlineThumbQueue.shift();
    if (!task || task.gen !== inlineThumbGen || state.disposed) continue;
    const { img, normKey, path } = task;
    if (inlineThumbCache.has(normKey)) {
      applyInlineThumbImg(img, inlineThumbCache.get(normKey));
      continue;
    }
    const existing = inlineThumbInFlight.get(normKey);
    if (existing) {
      existing.imgs.add(img);
      continue;
    }
    inlineThumbActiveCount += 1;
    const flight = { imgs: new Set([img]) };
    inlineThumbInFlight.set(normKey, flight);
    rpc.callServerTool('get_image_preview', { path, maxDim: 80 }, { priority: 'low' })
      .then((res) => {
        if (state.disposed) return;
        const dataUrl = res?.structuredContent?.dataUrl;
        if (typeof dataUrl === 'string' && dataUrl) {
          if (inlineThumbCache.size >= 40) {
            const firstKey = inlineThumbCache.keys().next().value;
            if (firstKey !== undefined) inlineThumbCache.delete(firstKey);
          }
          inlineThumbCache.set(normKey, dataUrl);
          for (const targetImg of flight.imgs) {
            applyInlineThumbImg(targetImg, dataUrl);
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        inlineThumbInFlight.delete(normKey);
        inlineThumbActiveCount = Math.max(0, inlineThumbActiveCount - 1);
        pumpInlineThumbQueue();
      });
  }
}

function observeInlineImageThumbs() {
  inlineThumbGen += 1;
  inlineThumbQueue.length = 0;
  if (inlineThumbObserver) {
    inlineThumbObserver.disconnect();
    inlineThumbObserver = null;
  }
  const IO = typeof IntersectionObserver !== 'undefined'
    ? IntersectionObserver
    : typeof window !== 'undefined' ? window.IntersectionObserver : undefined;
  if (typeof IO !== 'function' || !elList || typeof elList.querySelectorAll !== 'function') return;
  const imgs = Array.from(elList.querySelectorAll('.row-thumb-img')).filter(
    (img) => !img.classList.contains('is-loaded') && img.dataset?.thumbPath
  );
  if (!imgs.length) return;
  const gen = inlineThumbGen;
  inlineThumbObserver = new IO((entries) => {
    if (gen !== inlineThumbGen) return;
    for (const entry of entries) {
      if (!entry || !entry.isIntersecting) continue;
      const img = entry.target;
      inlineThumbObserver?.unobserve?.(img);
      const normKey = img.dataset?.thumbKey || '';
      const path = img.dataset?.thumbPath || '';
      if (!normKey || !path) continue;
      inlineThumbQueue.push({ img, normKey, path, gen });
    }
    pumpInlineThumbQueue();
  }, { root: elList, rootMargin: '80px' });
  for (const img of imgs) {
    inlineThumbObserver.observe(img);
  }
}

function syncInlineHeaderAndCounts(viewState) {
  const { totalAll, filtered, visibleCheckedItems, hasMultipleDirs, grouped } = viewState;
  const checkedItems = visibleCheckedItems;
  const checkedCount = checkedItems.length;
  const actionScope = checkedCount > 0 ? checkedItems : filtered;
  const existingScope = actionScope.filter((it) => it.exists !== false && !it.isBrokenLink);
  const isFiltered = Boolean(state.filterQuery.trim() || state.statusFilter);
  const scopeLabel = isFiltered ? '筛选' : '全部';
  const caps = rpc.getHostCapabilities();
  const { canRescanDir, canRescanArtifacts, canRescanGit } = getRescanCapabilities();

  elTitle.textContent = state.title || '产出文件列表';
  syncSelectAllCheckbox(viewState);
  syncGitBaseSelect();
  elCountPill.classList.toggle('is-checked', checkedCount > 0);
  if (totalAll > 0) {
    if (checkedCount > 0) {
      elCountPill.textContent = `已选 ${checkedCount} / ${totalAll}`;
      elCountPill.title = '';
    } else if (isFiltered) {
      elCountPill.textContent = `${filtered.length} / ${totalAll}`;
      elCountPill.title = '';
    } else if (state.omittedCount > 0) {
      elCountPill.textContent = state.totalCount != null
        ? `${totalAll} / ${state.totalCount}（省略 ${state.omittedCount}）`
        : `共 ${totalAll} 个（省略 ${state.omittedCount}）`;
      elCountPill.title = state.totalCount != null
        ? `目录共 ${state.totalCount} 项，当前展示 ${totalAll} 项，另省略 ${state.omittedCount} 项`
        : `列表已达上限，当前展示 ${totalAll} 项，另省略 ${state.omittedCount} 项`;
    } else if (state.truncated) {
      elCountPill.textContent = `共 ${totalAll} 个（已截断）`;
      elCountPill.title = `列表已截断，当前展示 ${totalAll} 项`;
    } else {
      elCountPill.textContent = `共 ${totalAll} 个`;
      elCountPill.title = '';
    }
    elCountPill.style.display = 'inline-block';
    if (checkedCount !== lastCheckedCount && (checkedCount > 0 || lastCheckedCount > 0)) {
      pulseCount(elCountPill, checkedCount - lastCheckedCount);
    } else if (
      checkedCount === 0 &&
      lastFilteredCount !== null &&
      lastFilteredCount !== filtered.length
    ) {
      pulseCount(elCountPill, filtered.length - lastFilteredCount);
    }
    lastFilteredCount = filtered.length;
  } else {
    elCountPill.title = '';
    elCountPill.style.display = 'none';
    lastFilteredCount = 0;
  }

  if (elGitMetaPill) {
    const git = state.git;
    const parts = [];
    const titleParts = [];
    if (git) {
      if (git.branch === '(detached)' && typeof git.oid === 'string' && git.oid.trim()) {
        const shortOid = git.oid.trim().slice(0, 7);
        parts.push({ cls: 'git-oid', text: `@${shortOid}` });
        titleParts.push(`游离 HEAD：${shortOid}`);
      }
      if (typeof git.ahead === 'number' && git.ahead > 0) {
        parts.push({ cls: 'git-ahead', text: `↑${git.ahead}` });
        titleParts.push(`领先上游 ${git.ahead} 个提交`);
      }
      if (typeof git.behind === 'number' && git.behind > 0) {
        parts.push({ cls: 'git-behind', text: `↓${git.behind}` });
        titleParts.push(`落后上游 ${git.behind} 个提交`);
      }
    }
    if (parts.length > 0) {
      const frag = document.createDocumentFragment();
      for (const part of parts) {
        const span = document.createElement('span');
        span.className = part.cls;
        span.textContent = part.text;
        frag.appendChild(span);
      }
      elGitMetaPill.replaceChildren(frag);
      elGitMetaPill.style.display = 'inline-flex';
      elGitMetaPill.title = titleParts.join(' · ');
    } else {
      elGitMetaPill.replaceChildren();
      elGitMetaPill.style.display = 'none';
      elGitMetaPill.title = '';
    }
  }

  if (elGitSummary) {
    let totalAdded = 0;
    let totalDeleted = 0;
    const seenGitPaths = new Set();
    for (const it of filtered) {
      if (it.git && !it.git.binary) {
        const normPath = normalizeUiPath(it.path);
        if (normPath && seenGitPaths.has(normPath)) continue;
        if (normPath) seenGitPaths.add(normPath);
        if (it.git.added > 0) totalAdded += it.git.added;
        if (it.git.deleted > 0) totalDeleted += it.git.deleted;
      }
    }
    if (totalAdded > 0 || totalDeleted > 0) {
      const gitKey = `${totalAdded}:${totalDeleted}`;
      const totalSum = totalAdded + totalDeleted;
      if (gitKey !== lastGitTotalsKey) {
        const frag = document.createDocumentFragment();
        if (totalAdded > 0) {
          const a = document.createElement('span');
          a.className = 'add';
          a.textContent = `+${totalAdded}`;
          frag.appendChild(a);
        }
        if (totalDeleted > 0) {
          const d = document.createElement('span');
          d.className = 'del';
          d.textContent = `−${totalDeleted}`;
          frag.appendChild(d);
        }
        elGitSummary.replaceChildren(frag);
        elGitSummary.style.display = 'inline-flex';
        elGitSummary.title = `当前列表合计新增 ${totalAdded} 行，删除 ${totalDeleted} 行`;
        if (lastGitTotalsKey !== null) {
          pulseCount(elGitSummary, totalSum - lastGitTotalSum);
        }
        lastGitTotalsKey = gitKey;
        lastGitTotalSum = totalSum;
      } else {
        elGitSummary.style.display = 'inline-flex';
      }
    } else {
      elGitSummary.replaceChildren();
      elGitSummary.style.display = 'none';
      lastGitTotalsKey = null;
      lastGitTotalSum = 0;
    }
  }

  const revealSelectedBtn = ensureInlineRevealSelectedBtn();
  const checkedVisibilityChanged = (checkedCount > 0) !== (lastCheckedCount > 0);
  const hdrFlipBtns = [
    elBtnStageSelected,
    elBtnUnstageSelected,
    elBtnAttachAll,
    elBtnToggleAllDiffs,
    elBtnMoreActions,
    elBtnRefresh,
  ].filter(Boolean);
  const prevHdrRects = checkedVisibilityChanged && window.WinExplorerMotion
    ? window.WinExplorerMotion.captureRects(hdrFlipBtns)
    : null;
  lastCheckedCount = checkedCount;

  const existingUniqueCount = dedupeItemPaths(existingScope).length;
  const sameDirRevealItems = checkedCount >= 2 ? getSameDirRevealableItems(checkedItems) : [];
  elBtnClearCheck.style.display = checkedCount > 0 ? 'inline-flex' : 'none';
  if (elBtnStageSelected) {
    const stageableCount = checkedCount > 0 ? checkedItems.filter(canStageItem).length : 0;
    elBtnStageSelected.style.display = stageableCount > 0 ? 'inline-flex' : 'none';
    setScopedButtonLabel(elBtnStageSelected, stageableCount > 0 ? `暂存 (${stageableCount})` : '暂存');
  }
  if (elBtnUnstageSelected) {
    const unstageableCount = checkedCount > 0 ? checkedItems.filter(canUnstageItem).length : 0;
    elBtnUnstageSelected.style.display = unstageableCount > 0 ? 'inline-flex' : 'none';
    setScopedButtonLabel(elBtnUnstageSelected, unstageableCount > 0 ? `取消暂存 (${unstageableCount})` : '取消暂存');
  }
  setScopedButtonLabel(
    elBtnAttachAll,
    checkedCount > 0 ? `引用到对话 (${checkedCount})` : (isFiltered ? '引用到对话 (筛选)' : '引用到对话')
  );
  elBtnAttachAll.classList.toggle('subtle-fill', checkedCount > 0);
  elBtnAttachAll.style.display = Boolean(caps && caps.updateModelContext) && actionScope.length > 0 ? 'inline-flex' : 'none';
  if (elBtnChatSelected) {
    elBtnChatSelected.style.display =
      Boolean(caps && caps.message) && checkedCount >= 2 && existingUniqueCount >= 2 ? 'inline-flex' : 'none';
  }
  if (revealSelectedBtn) {
    const showBatchReveal = sameDirRevealItems.length >= 2;
    setScopedButtonLabel(revealSelectedBtn, showBatchReveal ? `定位 (${sameDirRevealItems.length})` : '定位');
    revealSelectedBtn.style.display = showBatchReveal ? 'inline-flex' : 'none';
    revealSelectedBtn.title = showBatchReveal
      ? `在资源管理器中同时定位并选中这 ${sameDirRevealItems.length} 项`
      : '在资源管理器中同时定位已选同目录项目';
  }
  setScopedButtonLabel(
    elBtnCopyFiles,
    checkedCount > 0 ? `复制文件 (${existingUniqueCount})` : (isFiltered ? '复制文件 (筛选)' : '复制文件')
  );
  elBtnCopyFiles.style.display = existingUniqueCount > 0 ? 'inline-flex' : 'none';
  setScopedButtonLabel(
    elBtnCopyAll,
    checkedCount > 0 ? `复制路径 (${checkedCount})` : (isFiltered ? '复制路径 (筛选)' : '复制路径')
  );
  elBtnCopyAll.style.display = actionScope.length > 0 ? 'inline-flex' : 'none';
  syncInlineToggleAllDiffsButton(viewState);
  elBtnGroupDir.style.display = hasMultipleDirs ? 'inline-flex' : 'none';
  elBtnGroupDir.setAttribute('aria-pressed', String(grouped));
  elBtnGroupDir.title = grouped ? '当前为按目录分组视图（点击切换为平铺列表，快捷键 G）' : '按目录分组折叠展示文件 (G)';
  elBtnRefresh.style.display = totalAll || canRescanDir || canRescanArtifacts || canRescanGit ? 'inline-flex' : 'none';
  elBtnRefresh.title = canRescanGit
    ? '重新读取 Git 改动列表与行数统计'
    : canRescanDir
    ? '重新扫描当前目录的最新文件列表、大小和修改时间'
    : canRescanArtifacts
      ? '重新扫描最近 Antigravity 产出文件列表、大小和修改时间'
      : '重新检查文件是否存在、大小、修改时间和 Git 状态';
  const showSourceDirBar = Boolean(elSourceDirBar && state.sourceDir);
  elBtnDir.title = state.sourceDir || '';
  elBtnDir.style.display = state.sourceDir && !showSourceDirBar ? 'inline-flex' : 'none';
  if (elSourceDirBar) {
    if (showSourceDirBar) {
      let textSpan = elSourceDirBar.querySelector('.source-dir-text');
      if (!textSpan) {
        textSpan = document.createElement('span');
        textSpan.className = 'source-dir-text';
        elSourceDirBar.replaceChildren(textSpan);
      }
      textSpan.textContent = state.sourceDir;
      elSourceDirBar.title = state.sourceDir;
      elSourceDirBar.setAttribute('aria-label', `打开目录 ${state.sourceDir}`);
      elSourceDirBar.style.display = 'flex';
    } else {
      elSourceDirBar.style.display = 'none';
      elSourceDirBar.title = '';
    }
  }
  if (elBtnMoreActions) {
    const moreItemsCount = getVisibleMoreMenuItems().length;
    const wasMoreFocused =
      document.activeElement === elBtnMoreActions ||
      Boolean(elMoreMenu && document.activeElement && elMoreMenu.contains(document.activeElement));
    elBtnMoreActions.style.display = moreItemsCount > 0 ? 'inline-flex' : 'none';
    if (moreItemsCount === 0) {
      closeMoreMenu({ restoreFocus: false, immediate: true });
      if (wasMoreFocused && isFocusLost()) {
        focusIfAvailable(elBtnRefresh) || focusIfAvailable(elList);
      }
    }
  }
  if (prevHdrRects && window.WinExplorerMotion) {
    window.WinExplorerMotion.playFlip(prevHdrRects, hdrFlipBtns, {
      duration: window.WinExplorerMotion.MOTION_DURATIONS.enterFast,
      easing: window.WinExplorerMotion.MOTION_EASINGS.springCrisp,
    });
  }
}

function syncInlineCheckedUi() {
  const viewState = computeViewState();
  const rows = Array.from(elList.querySelectorAll('.row'));
  if (rows.length !== viewState.renderedItems.length) {
    render();
    return;
  }
  for (let i = 0; i < rows.length; i += 1) {
    if ((rows[i].dataset?.itemKey || '') !== inlineItemKey(viewState.renderedItems[i])) {
      render();
      return;
    }
  }
  const activeEl = document.activeElement;
  const focusedActionRow =
    activeEl &&
    elList.contains(activeEl) &&
    typeof activeEl.closest === 'function' &&
    activeEl.closest('.actions')
      ? activeEl.closest('.row')
      : null;
  ctxMenu.close();
  syncInlineHeaderAndCounts(viewState);
  for (const row of rows) {
    const key = row.dataset?.itemKey || '';
    const isChecked = state.checkedPaths.has(key);
    const isSelected = Boolean(state.selectedPath && state.selectedPath === key);
    row.classList.toggle('checked', isChecked);
    row.classList.toggle('selected', isSelected);
    if (isSelected) row.setAttribute('aria-current', 'true');
    else row.removeAttribute('aria-current');
    const chk = row.querySelector('.row-check');
    if (chk) chk.checked = isChecked;
  }
  if (viewState.grouped) {
    syncDirGroupCheckboxes(viewState.dirGroups);
  }
  const hasChecked = viewState.visibleCheckedItems.length > 0;
  elList.classList.toggle('has-checked', hasChecked);
  syncInlineRowActionTabIndex();
  if (focusedActionRow) {
    const stillVisible =
      !hasChecked &&
      (typeof activeEl.checkVisibility !== 'function' || activeEl.checkVisibility({ visibilityProperty: true }));
    if (!stillVisible) {
      const checkEl = focusedActionRow.querySelector('.row-check');
      focusIfAvailable(checkEl) || focusIfAvailable(elList);
    }
  }
  reportSize();
}

function render() {
  ctxMenu.close();
  closeMoreMenu({ restoreFocus: false, immediate: true });
  const prevScrollTop = typeof elList.scrollTop === 'number' ? elList.scrollTop : 0;
  const activeBeforeRender = document.activeElement;
  const focusedGroupControl =
    activeBeforeRender && elList.contains(activeBeforeRender) && typeof activeBeforeRender.closest === 'function'
      ? activeBeforeRender.closest('.dir-group-toggle')
        ? { kind: 'toggle', key: activeBeforeRender.closest('.dir-group')?.dataset?.groupKey || '' }
        : activeBeforeRender.closest('.group-check')
          ? { kind: 'check', key: activeBeforeRender.closest('.dir-group')?.dataset?.groupKey || '' }
          : null
      : null;
  const focusedDiffBtn = (() => {
    if (!activeBeforeRender || !elList.contains(activeBeforeRender) || typeof activeBeforeRender.closest !== 'function') {
      return null;
    }
    const panel = activeBeforeRender.closest('.diff-panel');
    const key = panel?.dataset?.diffFor || '';
    if (!key) return null;
    if (activeBeforeRender.closest('.diff-wrap-btn')) return { kind: 'diff-btn', key, role: 'wrap' };
    if (activeBeforeRender.closest('.diff-copy-btn')) return { kind: 'diff-btn', key, role: 'copy' };
    if (activeBeforeRender.closest('.diff-attach-btn')) return { kind: 'diff-btn', key, role: 'attach' };
    if (activeBeforeRender.closest('.diff-close-btn')) return { kind: 'diff-btn', key, role: 'close' };
    if (activeBeforeRender.closest('.diff-retry-btn')) return { kind: 'diff-btn', key, role: 'retry' };
    const hunkBtn = activeBeforeRender.closest('.diff-hunk-copy');
    if (hunkBtn) {
      const allHunkBtns = Array.from(panel.querySelectorAll('.diff-hunk-copy'));
      return { kind: 'diff-btn', key, role: 'hunk-copy', hunkIdx: Math.max(0, allHunkBtns.indexOf(hunkBtn)) };
    }
    return null;
  })();
  const diffScrollPositions = new Map();
  const existingReadyPanels = new Map();
  if (elList && typeof elList.querySelectorAll === 'function') {
    for (const panel of elList.querySelectorAll('.diff-panel')) {
      const key = panel.dataset?.diffFor || '';
      if (!key) continue;
      const bodies = Array.from(panel.querySelectorAll('.diff-body'));
      if (bodies.length > 0) {
        diffScrollPositions.set(
          key,
          bodies.map((b) => ({
            scrollTop: typeof b.scrollTop === 'number' ? b.scrollTop : 0,
            scrollLeft: typeof b.scrollLeft === 'number' ? b.scrollLeft : 0,
          }))
        );
      }
      if (panel.dataset?.diffDataToken) {
        existingReadyPanels.set(key, panel);
      }
    }
  }
  let diffSelectionSnapshot = null;
  const winSel = typeof window.getSelection === 'function' ? window.getSelection() : null;
  if (winSel && !winSel.isCollapsed && winSel.anchorNode && winSel.focusNode) {
    const anchorEl = winSel.anchorNode.nodeType === 3 ? winSel.anchorNode.parentElement : winSel.anchorNode;
    const focusEl = winSel.focusNode.nodeType === 3 ? winSel.focusNode.parentElement : winSel.focusNode;
    if (
      anchorEl &&
      focusEl &&
      elList.contains(anchorEl) &&
      elList.contains(focusEl) &&
      typeof anchorEl.closest === 'function' &&
      typeof focusEl.closest === 'function' &&
      anchorEl.closest('.diff-panel') &&
      focusEl.closest('.diff-panel')
    ) {
      diffSelectionSnapshot = {
        anchorNode: winSel.anchorNode,
        anchorOffset: winSel.anchorOffset,
        focusNode: winSel.focusNode,
        focusOffset: winSel.focusOffset,
      };
    }
  }
  const listFocusSnapshot = captureListFocus(elList, '.row', { checkClass: 'row-check' });

  const viewState = computeViewState();
  const {
    totalAll,
    limit,
    hasOverflow,
    grouped,
    dirGroups,
    filtered,
    showFilter,
    showStatusFilter,
    visibleItems,
    visibleCheckedItems,
  } = viewState;
  const checkedCount = visibleCheckedItems.length;
  const { canRescanDir, canRescanArtifacts, canRescanGit } = getRescanCapabilities();

  elCard.classList.toggle('has-open-diff', totalAll > 0 && filtered.length > 0 && hasAnyOpenDiff(viewState.renderedItems));
  syncInlineHeaderAndCounts(viewState);
  const focusInFilterBar = Boolean(
    document.activeElement && elFilterBar.contains(document.activeElement)
  );
  const subbarWasOpen = elStatusFilters.classList.contains('visible') || elFilterBar.classList.contains('visible');
  const statusWillShow = showStatusFilter && getStatusFilterStats().visible;
  const subbarWillOpen = showFilter || statusWillShow;
  const subbarFlipTargets = [elList];
  const prevSubbarRects =
    state.hasPayload &&
    subbarWasOpen !== subbarWillOpen &&
    !pendingDiffMotion &&
    !pendingCollapseFlipRects &&
    window.WinExplorerMotion
      ? window.WinExplorerMotion.captureRects(subbarFlipTargets)
      : null;

  elFilterBar.style.display = showFilter ? 'flex' : 'none';
  elFilterBar.classList.toggle('visible', showFilter);
  if (!showFilter && focusInFilterBar) {
    focusIfAvailable(elBtnRefresh) || focusIfAvailable(elBtnMoreActions) || focusIfAvailable(elList);
  }

  renderStatusFilters(showStatusFilter);

  if (prevSubbarRects && window.WinExplorerMotion) {
    window.WinExplorerMotion.playFlip(prevSubbarRects, subbarFlipTargets, {
      duration: subbarWillOpen
        ? window.WinExplorerMotion.MOTION_DURATIONS.enterBase
        : window.WinExplorerMotion.MOTION_DURATIONS.exitBase,
      easing: subbarWillOpen
        ? window.WinExplorerMotion.MOTION_EASINGS.springCrisp
        : window.WinExplorerMotion.MOTION_EASINGS.exit,
    });
  }

  const revealFrom = pendingExpandRevealFrom;
  pendingExpandRevealFrom = -1;
  const diffMotion = pendingDiffMotion;
  pendingDiffMotion = null;
  const collapseFlipRects = pendingCollapseFlipRects;
  pendingCollapseFlipRects = null;

  if (totalAll === 0) {
    elList.classList.remove('has-checked');
    renderCollapseBar(false, 0, limit);
    const emptyIcon = state.sourceMode === 'git' ? 'check' : 'folder';
    const emptyActions = [];
    const handleEmptyRescan = async (e) => {
      const btn = e && e.currentTarget;
      const idleLabel = canRescanGit ? '重新检查' : '重新扫描';
      if (btn) {
        btn.disabled = true;
        btn.setAttribute('aria-disabled', 'true');
        btn.textContent = canRescanGit ? '正在检查…' : '正在扫描…';
      }
      try {
        await refreshFiles();
      } finally {
        if (btn && btn.isConnected) {
          btn.disabled = false;
          btn.removeAttribute('aria-disabled');
          btn.textContent = idleLabel;
        }
        if (isFocusLost()) focusIfAvailable(elList);
      }
    };
    if (canRescanGit) {
      emptyActions.push({ label: '重新检查', className: 'mini-btn', onClick: handleEmptyRescan });
    } else if (canRescanDir || canRescanArtifacts) {
      emptyActions.push({ label: '重新扫描', className: 'mini-btn', onClick: handleEmptyRescan });
    }
    if (state.sourceDir) {
      emptyActions.push({
        label: '打开目录',
        className: 'mini-btn',
        onClick: () => actions.openFolder(state.sourceDir),
      });
    }
    setEmptyMessage(
      elList,
      state.sourceMode === 'git' ? '没有 Git 改动' : '暂无文件',
      'empty',
      emptyActions.length ? emptyActions : null,
      { icon: emptyIcon }
    );
    if (listFocusSnapshot && isFocusLost()) focusIfAvailable(elList);
    reportSize();
    return;
  }

  if (filtered.length === 0) {
    elList.classList.toggle('has-checked', checkedCount > 0);
    renderCollapseBar(hasOverflow, totalAll, limit);
    setEmptyMessage(elList, '没有匹配当前筛选条件的文件', 'empty', [
      {
        label: '重置筛选',
        className: 'mini-btn',
        onClick: () => {
          resetInlineFilters();
          render();
          focusIfAvailable(elList);
        },
      },
    ], { icon: 'search' });
    if (listFocusSnapshot && isFocusLost()) focusIfAvailable(elList);
    reportSize();
    return;
  }

  renderCollapseBar(hasOverflow, totalAll, limit);

  const frag = document.createDocumentFragment();
  let revealPanelEl = null;
  const staleVisibleDiffItems = [];
  let renderedRowIdx = 0;

  const appendItemWithDiff = (targetParent, item, isGroupedRow) => {
    const row = createInlineRow(item, { grouped: isGroupedRow });
    if (revealFrom >= 0 && renderedRowIdx >= revealFrom && renderedRowIdx - revealFrom < 16) {
      row.classList.add('row-reveal');
    }
    renderedRowIdx += 1;
    targetParent.appendChild(row);
    const key = diffKey(item);
    let diffEntry = state.diffs.get(key);
    if (diffEntry && canShowDiff(item)) {
      if (diffEntry.stale) {
        // Transition inline before building DOM so revealing stale diffs never re-enters render() synchronously.
        const started = beginDiffRefreshEntry(item, diffEntry);
        diffEntry = started.entry;
        staleVisibleDiffItems.push({
          item,
          key: started.key,
          token: started.token,
          isRefresh: diffEntry.status === 'ready',
        });
      }
      row.classList.add('diff-open');
      const expectedDataToken =
        diffEntry.status === 'ready' ? String(diffEntry.dataToken ?? diffEntry.token ?? '') : '';
      const reusablePanel = expectedDataToken ? existingReadyPanels.get(key) : null;
      let panelEl;
      if (reusablePanel && reusablePanel.dataset?.diffDataToken === expectedDataToken) {
        existingReadyPanels.delete(key);
        reusablePanel.dataset.diffFor = key;
        syncDiffPanelState(reusablePanel, diffEntry);
        panelEl = reusablePanel;
      } else {
        panelEl = createDiffPanel(item, diffEntry);
      }
      if (diffMotion && diffMotion.revealKey === key) {
        revealPanelEl = panelEl;
      }
      targetParent.appendChild(panelEl);
    }
  };

  elList.classList.toggle('is-grouped', grouped);
  elList.classList.toggle('has-checked', checkedCount > 0);
  if (grouped) {
    for (const group of dirGroups) {
      const section = createDirGroupSection(group, {
        onRenderItem: (body, item) => appendItemWithDiff(body, item, true),
      });
      frag.appendChild(section);
    }
  } else {
    visibleItems.forEach((item) => appendItemWithDiff(frag, item, false));
  }
  elList.replaceChildren(frag);
  observeInlineImageThumbs();
  syncInlineRowActionTabIndex();
  elList.scrollTop = prevScrollTop;

  if (diffScrollPositions.size > 0) {
    for (const panel of elList.querySelectorAll('.diff-panel')) {
      const key = panel.dataset?.diffFor || '';
      const saved = key ? diffScrollPositions.get(key) : null;
      if (!saved || !saved.length) continue;
      const bodies = panel.querySelectorAll('.diff-body');
      for (let i = 0; i < bodies.length && i < saved.length; i += 1) {
        bodies[i].scrollTop = saved[i].scrollTop;
        bodies[i].scrollLeft = saved[i].scrollLeft;
      }
    }
  }

  if (
    diffSelectionSnapshot &&
    typeof window.getSelection === 'function' &&
    diffSelectionSnapshot.anchorNode?.isConnected &&
    diffSelectionSnapshot.focusNode?.isConnected
  ) {
    try {
      const sel = window.getSelection();
      if (sel && typeof sel.setBaseAndExtent === 'function') {
        sel.setBaseAndExtent(
          diffSelectionSnapshot.anchorNode,
          diffSelectionSnapshot.anchorOffset,
          diffSelectionSnapshot.focusNode,
          diffSelectionSnapshot.focusOffset
        );
      }
    } catch {
      // Ignore selection restoration failures if text offsets changed.
    }
  }

  if (diffMotion && window.WinExplorerMotion) {
    if (revealPanelEl) {
      window.WinExplorerMotion.animateDirectionalEnter(revealPanelEl, 'down', {
        distance: 6,
        duration: window.WinExplorerMotion.MOTION_DURATIONS.enterBase,
        easing: window.WinExplorerMotion.MOTION_EASINGS.springCrisp,
      });
    }
    if (diffMotion.prevRects && diffMotion.prevRects.size > 0) {
      const remapped = remapInlineListRects(diffMotion.prevRects);
      window.WinExplorerMotion.playFlip(remapped, null, {
        duration: diffMotion.isClosing
          ? window.WinExplorerMotion.MOTION_DURATIONS.exitBase
          : window.WinExplorerMotion.MOTION_DURATIONS.enterBase,
        easing: diffMotion.isClosing
          ? window.WinExplorerMotion.MOTION_EASINGS.exit
          : window.WinExplorerMotion.MOTION_EASINGS.springCrisp,
      });
    }
  } else if (collapseFlipRects && collapseFlipRects.size > 0 && window.WinExplorerMotion) {
    const remapped = remapInlineListRects(collapseFlipRects);
    window.WinExplorerMotion.playFlip(remapped, null, {
      duration: state.collapsed
        ? window.WinExplorerMotion.MOTION_DURATIONS.exitBase
        : window.WinExplorerMotion.MOTION_DURATIONS.enterBase,
      easing: state.collapsed
        ? window.WinExplorerMotion.MOTION_EASINGS.exit
        : window.WinExplorerMotion.MOTION_EASINGS.springCrisp,
    });
  }

  if (focusedGroupControl && focusedGroupControl.key) {
    const targetGroup = Array.from(elList.querySelectorAll('.dir-group')).find(
      (g) => g.dataset?.groupKey === focusedGroupControl.key
    );
    const restoreBtn = targetGroup?.querySelector(
      focusedGroupControl.kind === 'check' ? '.group-check' : '.dir-group-toggle'
    );
    if (restoreBtn) focusIfAvailable(restoreBtn);
  }
  if (focusedDiffBtn && focusedDiffBtn.key) {
    const targetPanel = Array.from(elList.querySelectorAll('.diff-panel')).find(
      (p) => (p.dataset?.diffFor || '') === focusedDiffBtn.key
    );
    let restoreBtn = null;
    if (targetPanel) {
      if (focusedDiffBtn.role === 'hunk-copy') {
        const hunkBtns = Array.from(targetPanel.querySelectorAll('.diff-hunk-copy'));
        restoreBtn = hunkBtns[focusedDiffBtn.hunkIdx] || hunkBtns[0] || null;
      } else {
        const roleSelector =
          focusedDiffBtn.role === 'wrap'
            ? '.diff-wrap-btn'
            : focusedDiffBtn.role === 'copy'
              ? '.diff-copy-btn'
              : focusedDiffBtn.role === 'attach'
                ? '.diff-attach-btn'
                : focusedDiffBtn.role === 'close'
                  ? '.diff-close-btn'
                  : '.diff-retry-btn';
        restoreBtn = targetPanel.querySelector(roleSelector);
      }
    }
    if (restoreBtn) focusIfAvailable(restoreBtn);
  }
  restoreListFocus(elList, listFocusSnapshot, {
    rowSelector: '.row',
    actionSelector: '.actions button',
    checkSelector: '.row-check',
    findRow: (container, rowSelector, target) =>
      findRowByKey(container, target, rowSelector) || findRowByPath(container, rowSelector, target),
    getActionCandidates: getRowActionFocusCandidates,
  });
  reportSize();
  for (const pending of staleVisibleDiffItems) {
    fetchDiffForToken(pending.item, pending.key, pending.token, { isRefresh: pending.isRefresh });
  }
}
