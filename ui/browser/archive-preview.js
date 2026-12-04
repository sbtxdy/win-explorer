const ARCHIVE_QUICK_LOOK_EXTS = [
  '.tar.gz',
  '.tar.bz2',
  '.tar.xz',
  '.tar.zst',
  '.zip',
  '.jar',
  '.war',
  '.apk',
  '.epub',
  '.cbz',
  '.xpi',
  '.tar',
  '.gz',
  '.tgz',
  '.tbz2',
  '.txz',
  '.7z',
  '.rar',
  '.bz2',
  '.xz',
  '.zst',
];

const ARCHIVE_FILTER_ROW_LIMIT = 500;

let archiveEntryReqSeq = 0;
let activeArchiveNav = null;

function isArchiveQuickLookItem(item) {
  if (!item || item.isDirectory || !item.path) return false;
  const probe = String(item.name || item.path).toLowerCase();
  return ARCHIVE_QUICK_LOOK_EXTS.some((ext) => probe.endsWith(ext));
}

function resetArchiveQuickLookState() {
  archiveEntryReqSeq += 1;
  activeArchiveNav = null;
}

function handleArchiveQuickLookKeydown(e) {
  if (!activeArchiveNav || !el.quickLookDialog.open) return false;
  const tag = ((e.target && e.target.tagName) || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return false;
  const isBackShortcut = (e.altKey && e.key === 'ArrowLeft') || (!e.altKey && !e.ctrlKey && !e.metaKey && e.key === 'Backspace');
  if (!isBackShortcut) return false;
  if (activeArchiveNav.goBack()) {
    e.preventDefault();
    e.stopPropagation();
    return true;
  }
  return false;
}

function normalizeArchiveEntryPath(rawPath) {
  let clean = String(rawPath || '')
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/');
  while (clean.startsWith('./') || clean.startsWith('/')) {
    clean = clean.startsWith('./') ? clean.slice(2) : clean.slice(1);
  }
  clean = clean.replace(/\/+$/, '');
  return clean === '.' ? '' : clean;
}

function archiveEntryBaseName(entryPath) {
  const clean = normalizeArchiveEntryPath(entryPath);
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function archiveEntryParentDir(entryPath) {
  const clean = normalizeArchiveEntryPath(entryPath);
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(0, idx) : '';
}

function archiveEntryExtLabel(entryPath) {
  const base = archiveEntryBaseName(entryPath).toLowerCase();
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '文件';
  return base.slice(dot + 1).toUpperCase();
}

function buildArchiveFolderIndex(entries) {
  const folderMap = new Map();
  const fileEntries = [];
  const ensureFolder = (dirPath) => {
    const clean = normalizeArchiveEntryPath(dirPath);
    if (!clean) return null;
    if (!folderMap.has(clean)) {
      folderMap.set(clean, {
        kind: 'folder',
        entryPath: clean,
        name: archiveEntryBaseName(clean),
        parentDir: archiveEntryParentDir(clean),
        isDirectory: true,
        encrypted: false,
      });
    }
    return folderMap.get(clean);
  };

  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry) continue;
    const clean = normalizeArchiveEntryPath(entry.entryPath || entry.name);
    if (!clean) continue;
    const isDirEntry = Boolean(entry.isDirectory) || String(entry.entryPath || '').replace(/\\/g, '/').endsWith('/');
    const parentDir = archiveEntryParentDir(clean);

    // Create implicit intermediate folders (a, a/b) before the leaf.
    if (parentDir) {
      const segments = parentDir.split('/');
      let acc = '';
      for (const seg of segments) {
        acc = acc ? `${acc}/${seg}` : seg;
        ensureFolder(acc);
      }
    }

    if (isDirEntry) {
      ensureFolder(clean);
      continue;
    }

    fileEntries.push({
      kind: 'file',
      entryPath: clean,
      name: archiveEntryBaseName(clean) || clean,
      parentDir,
      isDirectory: false,
      encrypted: Boolean(entry.encrypted),
      size: typeof entry.size === 'number' ? entry.size : null,
      raw: entry,
    });
  }

  const folders = Array.from(folderMap.values());
  return { folders, files: fileEntries };
}

function archiveEntrySortKey(node) {
  return `${node.isDirectory ? '0' : '1'}${String(node.name || '').toLowerCase()}`;
}

function compareArchiveNodes(a, b) {
  const ka = archiveEntrySortKey(a);
  const kb = archiveEntrySortKey(b);
  if (ka < kb) return -1;
  if (ka > kb) return 1;
  return 0;
}

function createArchiveTag(text) {
  const tag = document.createElement('span');
  tag.className = 'ql-archive-tag';
  tag.textContent = text;
  return tag;
}

function renderArchiveQuickLook(item, archive, meta) {
  const info = archive || {};
  const metaInfo = meta || item || {};
  const archivePath = item?.path || metaInfo.path || '';

  setQuickLookHeader(
    metaInfo.name || metaInfo.path || item?.name || '压缩包',
    info.formatLabel || metaInfo.ext || '压缩包'
  );

  const entries = Array.isArray(info.entries) ? info.entries : [];
  const entryTotal = typeof info.totalEntries === 'number' ? info.totalEntries : entries.length;
  const metaExtras = [];
  if (typeof metaInfo.size === 'number') {
    metaExtras.push(`${formatSize(metaInfo.size)} (${metaInfo.size.toLocaleString()} B)`);
  }
  if (metaInfo.mtimeMs) metaExtras.push(`修改于 ${formatFullTime(metaInfo.mtimeMs)}`);
  if (!info.unsupported) {
    const truncNote = info.truncated ? ` (仅展示前 ${entries.length} 项)` : '';
    metaExtras.push(`共 ${entryTotal} 项${truncNote}`);
  }
  renderQuickLookMeta({ path: metaInfo.path }, metaExtras, { standardMeta: false });

  const view = document.createElement('div');
  view.className = 'ql-archive-view ql-content-enter';

  const toolbar = document.createElement('div');
  toolbar.className = 'ql-archive-toolbar';
  const formatBadge = document.createElement('span');
  formatBadge.className = 'ql-archive-tag ql-archive-format';
  formatBadge.textContent = info.formatLabel || metaInfo.ext || '压缩包';
  toolbar.appendChild(formatBadge);

  if (info.unsupported) {
    const hint = document.createElement('div');
    hint.className = 'ql-placeholder';
    hint.textContent = info.hint || '暂不支持直接浏览该压缩包，请使用系统默认程序打开';
    const wrap = document.createElement('div');
    wrap.append(toolbar, hint);
    view.appendChild(wrap);
    el.qlBody.replaceChildren(view);
    return;
  }

  const summary = document.createElement('span');
  summary.className = 'ql-archive-summary';
  const truncNote = info.truncated ? `（仅展示前 ${entries.length} 项）` : '';
  summary.textContent = `共 ${entryTotal} 项${truncNote}`;
  toolbar.appendChild(summary);

  const searchWrap = document.createElement('div');
  searchWrap.className = 'ql-archive-search-wrap search-field';
  const searchInput = document.createElement('input');
  searchInput.type = 'text';
  searchInput.className = 'ql-archive-search search-field-input';
  searchInput.placeholder = '筛选条目…';
  searchInput.setAttribute('aria-label', '筛选压缩包条目');
  searchInput.setAttribute('autocomplete', 'off');
  searchInput.setAttribute('spellcheck', 'false');
  const clearSearchBtn = document.createElement('button');
  clearSearchBtn.type = 'button';
  clearSearchBtn.className = 'search-field-clear ui-icon';
  clearSearchBtn.dataset.icon = 'close';
  clearSearchBtn.setAttribute('aria-label', '清除压缩包筛选');
  clearSearchBtn.style.display = 'none';
  searchWrap.appendChild(searchInput);
  searchWrap.appendChild(clearSearchBtn);
  toolbar.appendChild(searchWrap);
  view.appendChild(toolbar);

  const crumbs = document.createElement('div');
  crumbs.className = 'ql-archive-crumbs';
  view.appendChild(crumbs);

  const content = document.createElement('div');
  content.className = 'ql-archive-content';
  view.appendChild(content);

  const index = buildArchiveFolderIndex(entries);
  const canExtract = Boolean(info.canExtract);
  let currentDir = '';

  const childrenOf = (dirPath) => {
    const nodes = [];
    for (const folder of index.folders) {
      if (folder.parentDir === dirPath) nodes.push(folder);
    }
    for (const file of index.files) {
      if (file.parentDir === dirPath) nodes.push(file);
    }
    nodes.sort(compareArchiveNodes);
    return nodes;
  };

  const renderCrumbs = () => {
    const query = searchInput.value.trim();
    crumbs.replaceChildren();
    crumbs.hidden = query.length > 0;
    if (crumbs.hidden) return;

    if (currentDir) {
      const upBtn = document.createElement('button');
      upBtn.type = 'button';
      upBtn.className = 'ql-archive-crumb ql-archive-up';
      upBtn.textContent = '返回上级';
      upBtn.addEventListener('click', () => {
        currentDir = archiveEntryParentDir(currentDir);
        renderCrumbs();
        renderList('back');
      });
      crumbs.appendChild(upBtn);
    }

    const rootBtn = document.createElement('button');
    rootBtn.type = 'button';
    rootBtn.className = 'ql-archive-crumb' + (currentDir ? '' : ' last');
    rootBtn.textContent = '根目录';
    rootBtn.addEventListener('click', () => {
      const moved = Boolean(currentDir);
      currentDir = '';
      renderCrumbs();
      renderList(moved ? 'back' : 'none');
    });
    crumbs.appendChild(rootBtn);

    if (currentDir) {
      const segments = currentDir.split('/');
      let acc = '';
      segments.forEach((seg, idx) => {
        acc = acc ? `${acc}/${seg}` : seg;
        const targetPath = acc;
        const sep = document.createElement('span');
        sep.className = 'ql-archive-crumb-sep';
        sep.setAttribute('aria-hidden', 'true');
        sep.textContent = '›';
        crumbs.appendChild(sep);
        const btn = document.createElement('button');
        btn.type = 'button';
        const isLast = idx === segments.length - 1;
        btn.className = 'ql-archive-crumb' + (isLast ? ' last' : '');
        btn.textContent = seg;
        btn.title = targetPath;
        btn.addEventListener('click', () => {
          const moved = currentDir !== targetPath;
          currentDir = targetPath;
          renderCrumbs();
          renderList(moved ? 'back' : 'none');
        });
        crumbs.appendChild(btn);
      });
    }
  };

  const openArchiveEntryPreview = (entry) => {
    renderArchiveEntryPreview({
      item,
      archivePath,
      canExtract,
      entry,
      content,
      renderList,
      renderCrumbs,
    });
  };

  const syncArchiveSearchClear = () => {
    clearSearchBtn.style.display = searchInput.value ? 'inline-flex' : 'none';
  };

  const renderList = (navDir = 'none', focusEntryPath = null) => {
    archiveEntryReqSeq += 1;
    cleanupQuickLookZoomPan();
    const focusWasInContent = Boolean(document.activeElement && content.contains(document.activeElement));
    const query = searchInput.value.trim().toLowerCase();
    content.replaceChildren();
    content.className = 'ql-archive-content';

    const nodes = [];
    if (!query) {
      for (const node of childrenOf(currentDir)) nodes.push({ node, label: node.name });
    } else {
      for (const node of [...index.folders, ...index.files].sort(compareArchiveNodes)) {
        if (node.entryPath.toLowerCase().includes(query)) {
          nodes.push({ node, label: node.entryPath });
        }
      }
    }

    if (!nodes.length) {
      if (query) {
        setEmptyMessage(
          content,
          '没有匹配的条目',
          'ql-placeholder',
          [
            {
              label: '清除筛选',
              className: 'pill-btn',
              onClick: () => {
                searchInput.value = '';
                syncArchiveSearchClear();
                renderCrumbs();
                renderList();
                focusIfAvailable(searchInput);
              },
            },
          ],
          { icon: 'search' }
        );
      } else {
        const empty = document.createElement('div');
        empty.className = 'ql-placeholder';
        empty.textContent = currentDir ? '此文件夹为空' : '压缩包内没有条目';
        content.appendChild(empty);
      }
      if ((focusWasInContent || navDir === 'back') && isFocusLost()) {
        focusIfAvailable(el.quickLookDialog);
      }
      return;
    }

    const list = document.createElement('div');
    list.className = 'ql-archive-list';
    const visible = nodes.slice(0, ARCHIVE_FILTER_ROW_LIMIT);
    let restoreRow = null;

    for (const { node, label } of visible) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'ql-archive-row';
      row.dataset.entryPath = node.entryPath;
      row.title = node.entryPath;
      if (focusEntryPath && node.entryPath === focusEntryPath) {
        restoreRow = row;
      }

      let tagText;
      if (node.isDirectory) tagText = '目录';
      else if (node.encrypted) tagText = '加密';
      else tagText = archiveEntryExtLabel(node.entryPath);
      row.appendChild(createArchiveTag(tagText));

      const nameEl = document.createElement('span');
      nameEl.className = 'ql-archive-name';
      nameEl.textContent = label;
      row.appendChild(nameEl);

      const sizeEl = document.createElement('span');
      sizeEl.className = 'ql-archive-size';
      sizeEl.textContent = node.isDirectory ? '' : (typeof node.size === 'number' ? formatSize(node.size) : '');
      row.appendChild(sizeEl);

      row.addEventListener('click', () => {
        if (node.isDirectory) {
          currentDir = node.entryPath;
          searchInput.value = '';
          syncArchiveSearchClear();
          renderCrumbs();
          renderList('forward');
          return;
        }
        if (node.encrypted || !canExtract) {
          archiveEntryReqSeq += 1;
          const wrap = document.createElement('div');
          wrap.className = 'ql-archive-notice-wrap';
          const notice = document.createElement('div');
          notice.className = 'ql-placeholder ql-archive-notice';
          notice.textContent = node.encrypted
            ? '该条目已加密，请使用系统默认程序解压查看'
            : '当前压缩包格式不支持条目预览，请使用默认程序打开';
          const actRow = document.createElement('div');
          actRow.className = 'ql-archive-notice-actions';
          const back = document.createElement('button');
          back.type = 'button';
          back.className = 'pill-btn ql-archive-back';
          back.textContent = '返回列表';
          back.addEventListener('click', () => renderList('back', node.entryPath));
          const openBtn = document.createElement('button');
          openBtn.type = 'button';
          openBtn.className = 'pill-btn primary';
          openBtn.textContent = '默认程序打开';
          openBtn.addEventListener('click', () => actions.openDefault(item.path));
          actRow.appendChild(back);
          actRow.appendChild(openBtn);
          wrap.appendChild(notice);
          wrap.appendChild(actRow);
          content.replaceChildren(wrap);
          if (window.WinExplorerMotion) {
            window.WinExplorerMotion.animateDirectionalEnter(wrap, 'forward', {
              distance: 12,
              duration: window.WinExplorerMotion.MOTION_DURATIONS.enterFast,
            });
          }
          back.focus();
          return;
        }
        openArchiveEntryPreview(node);
      });

      list.appendChild(row);
    }

    if (nodes.length > visible.length) {
      const note = document.createElement('div');
      note.className = 'ql-archive-summary ql-archive-more';
      note.textContent = `仅展示前 ${visible.length} 项（共 ${nodes.length} 项匹配），请细化筛选条件`;
      list.appendChild(note);
    }

    content.appendChild(list);
    if (focusWasInContent || navDir === 'back') {
      const targetFocus = restoreRow || list.querySelector('.ql-archive-row') || el.quickLookDialog;
      focusIfAvailable(targetFocus);
    }
    if (navDir !== 'none' && window.WinExplorerMotion) {
      window.WinExplorerMotion.animateDirectionalEnter(content, navDir, {
        distance: 10,
        duration: window.WinExplorerMotion.MOTION_DURATIONS.enterFast,
      });
    }
  };

  activeArchiveNav = {
    goBack() {
      const backBtn = content.querySelector('.ql-archive-back');
      if (backBtn && typeof backBtn.click === 'function') {
        backBtn.click();
        return true;
      }
      if (!searchInput.value.trim() && currentDir) {
        currentDir = archiveEntryParentDir(currentDir);
        renderCrumbs();
        renderList('back');
        return true;
      }
      return false;
    },
  };

  searchInput.addEventListener('input', () => {
    syncArchiveSearchClear();
    renderCrumbs();
    renderList('none');
  });
  searchInput.addEventListener('keydown', (e) => {
    if (isImeComposing(e)) return;
    if (e.key === 'Escape' && searchInput.value) {
      e.preventDefault();
      e.stopPropagation();
      searchInput.value = '';
      syncArchiveSearchClear();
      renderCrumbs();
      renderList('none');
    }
  });
  clearSearchBtn.addEventListener('click', () => {
    searchInput.value = '';
    syncArchiveSearchClear();
    renderCrumbs();
    renderList('none');
    focusIfAvailable(searchInput);
  });

  renderCrumbs();
  renderList('none');
  el.qlBody.replaceChildren(view);
  consumeQuickLookDirEnter(view);
}

function renderArchiveEntryPreview({ item, archivePath, entry, content, renderList }) {
  const seq = ++archiveEntryReqSeq;
  cleanupQuickLookZoomPan();

  const head = document.createElement('div');
  head.className = 'ql-archive-entry-head';

  const actionsWrap = document.createElement('div');
  actionsWrap.className = 'ql-archive-entry-actions';

  const backBtn = document.createElement('button');
  backBtn.type = 'button';
  backBtn.className = 'pill-btn ql-archive-back';
  backBtn.textContent = '返回列表';
  backBtn.addEventListener('click', () => {
    archiveEntryReqSeq += 1;
    renderList('back', entry.entryPath);
  });
  actionsWrap.appendChild(backBtn);

  const pathEl = document.createElement('span');
  pathEl.className = 'ql-archive-entry-path';
  pathEl.textContent = entry.entryPath;
  pathEl.title = entry.entryPath;
  actionsWrap.appendChild(pathEl);

  const sizeEl = document.createElement('span');
  sizeEl.className = 'ql-archive-entry-size';
  sizeEl.textContent = typeof entry.size === 'number' ? formatSize(entry.size) : '';
  actionsWrap.appendChild(sizeEl);

  const bodyWrap = document.createElement('div');

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'pill-btn ql-archive-copy';
  copyBtn.dataset.iconStart = 'copy';
  copyBtn.textContent = '复制内容';
  copyBtn.style.display = 'none';
  copyBtn.addEventListener('click', async () => {
    const text = copyBtn.dataset.text || '';
    if (text) {
      const ok = await actions.copyText(text, '已复制条目内容');
      if (ok) flashButtonCopied(copyBtn);
    }
  });
  actionsWrap.appendChild(copyBtn);

  head.appendChild(actionsWrap);

  const loading = document.createElement('div');
  loading.className = 'ql-placeholder';
  loading.textContent = '正在读取条目内容…';
  bodyWrap.appendChild(loading);

  content.className = 'ql-archive-content ql-archive-entry';
  content.replaceChildren(head, bodyWrap);
  if (window.WinExplorerMotion) {
    window.WinExplorerMotion.animateDirectionalEnter(content, 'forward', {
      distance: 10,
      duration: window.WinExplorerMotion.MOTION_DURATIONS.enterFast,
    });
  }

  rpc
    .callServerTool('read_archive_entry', { path: archivePath, entryPath: entry.entryPath })
    .then((res) => {
      if (seq !== archiveEntryReqSeq || state.quickLookItem !== item) return;
      const sc = res?.structuredContent || {};
      const result = sc.entry || sc;
      bodyWrap.replaceChildren();

      if (result.kind === 'image' && result.dataUrl) {
        activeQuickLookZoomPan = mountZoomableImage(bodyWrap, {
          src: result.dataUrl,
          alt: archiveEntryBaseName(entry.entryPath) || '图片预览',
        }).controller;
      } else if (result.kind === 'text') {
        appendCodePreview(bodyWrap, result.text || '（空条目）', {
          truncNote: result.truncated ? `条目较大（${formatSize(entry.size)}），仅预览部分内容` : '',
        });
        copyBtn.dataset.text = result.text || '';
        copyBtn.style.display = 'inline-flex';
      } else if (result.kind === 'binary') {
        const info = document.createElement('div');
        info.className = 'ql-placeholder';
        info.textContent = result.reason || '该条目为二进制内容，暂不支持内置预览，请使用系统默认程序打开';
        bodyWrap.appendChild(info);
      } else {
        const info = document.createElement('div');
        info.className = 'ql-placeholder';
        info.textContent = result.error || res?.content?.[0]?.text || '无法读取该条目内容';
        bodyWrap.appendChild(info);
      }

      if (window.WinExplorerMotion) {
        window.WinExplorerMotion.animateDirectionalEnter(bodyWrap, 'fade', {
          duration: window.WinExplorerMotion.MOTION_DURATIONS.enterFast,
        });
      }
    })
    .catch((err) => {
      if (seq !== archiveEntryReqSeq || state.quickLookItem !== item) return;
      bodyWrap.replaceChildren();
      setEmptyMessage(
        bodyWrap,
        `读取条目失败：${err?.message || '未知错误'}`,
        'ql-placeholder',
        [
          {
            label: '重试',
            className: 'pill-btn',
            onClick: () => {
              const focusInBody = Boolean(
                document.activeElement &&
                typeof bodyWrap.contains === 'function' &&
                bodyWrap.contains(document.activeElement)
              );
              renderArchiveEntryPreview({
                item,
                archivePath,
                entry,
                content,
                renderList,
              });
              if ((focusInBody || isFocusLost()) && el.quickLookDialog.open) {
                focusIfAvailable(el.quickLookDialog);
              }
            },
          },
        ],
        { icon: 'warn' }
      );
    });
}
