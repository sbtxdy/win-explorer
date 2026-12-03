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

function isArchiveQuickLookItem(item) {
  if (!item || item.isDirectory || !item.path) return false;
  const probe = String(item.name || item.path).toLowerCase();
  return ARCHIVE_QUICK_LOOK_EXTS.some((ext) => probe.endsWith(ext));
}

function resetArchiveQuickLookState() {
  archiveEntryReqSeq += 1;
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

  el.qlTitle.textContent = metaInfo.name || metaInfo.path || item?.name || '压缩包';
  el.qlBadge.textContent = info.formatLabel || metaInfo.ext || '压缩包';
  el.qlBadge.style.display = 'inline-block';

  const entries = Array.isArray(info.entries) ? info.entries : [];
  const entryTotal = typeof info.totalEntries === 'number' ? info.totalEntries : entries.length;

  const metaNodes = [];
  if (metaInfo.path) {
    const pathSpan = document.createElement('span');
    pathSpan.className = 'ql-meta-path';
    pathSpan.textContent = metaInfo.path;
    metaNodes.push(pathSpan);
  }
  const pushSeg = (text) => {
    const seg = document.createElement('span');
    seg.className = 'ql-meta-seg';
    seg.textContent = metaNodes.length > 0 ? `· ${text}` : text;
    metaNodes.push(seg);
  };
  if (typeof metaInfo.size === 'number') {
    pushSeg(`${formatSize(metaInfo.size)} (${metaInfo.size.toLocaleString()} B)`);
  }
  if (metaInfo.mtimeMs) {
    pushSeg(`修改于 ${formatFullTime(metaInfo.mtimeMs)}`);
  }
  if (!info.unsupported) {
    const truncNote = info.truncated ? ` (仅展示前 ${entries.length} 项)` : '';
    pushSeg(`共 ${entryTotal} 项${truncNote}`);
  }
  el.qlMeta.replaceChildren(...metaNodes);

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

  const searchInput = document.createElement('input');
  searchInput.type = 'search';
  searchInput.className = 'ql-archive-search';
  searchInput.placeholder = '筛选条目...';
  searchInput.setAttribute('aria-label', '筛选压缩包条目');
  toolbar.appendChild(searchInput);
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

  const renderList = (navDir = 'none') => {
    cleanupQuickLookZoomPan();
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
      const empty = document.createElement('div');
      empty.className = 'ql-placeholder';
      empty.textContent = query ? '没有匹配的条目' : (currentDir ? '此文件夹为空' : '压缩包内没有条目');
      content.appendChild(empty);
      return;
    }

    const list = document.createElement('div');
    list.className = 'ql-archive-list';
    const visible = nodes.slice(0, ARCHIVE_FILTER_ROW_LIMIT);

    for (const { node, label } of visible) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'ql-archive-row';
      row.dataset.entryPath = node.entryPath;
      row.title = node.entryPath;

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
          renderCrumbs();
          renderList('forward');
          return;
        }
        if (node.encrypted) {
          const notice = document.createElement('div');
          notice.className = 'ql-placeholder ql-archive-notice';
          notice.textContent = '该条目已加密，请使用系统默认程序解压查看';
          list.replaceChildren();
          const back = document.createElement('button');
          back.type = 'button';
          back.className = 'ql-archive-crumb';
          back.textContent = '返回列表';
          back.addEventListener('click', () => renderList('back'));
          content.replaceChildren(back, notice);
          return;
        }
        if (!canExtract) {
          const notice = document.createElement('div');
          notice.className = 'ql-placeholder ql-archive-notice';
          notice.textContent = '当前压缩包格式不支持条目预览，请使用系统默认程序打开';
          content.replaceChildren(notice);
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
    if (navDir !== 'none' && window.WinExplorerMotion) {
      window.WinExplorerMotion.animateDirectionalEnter(content, navDir, { distance: 10, duration: 170 });
    }
  };

  searchInput.addEventListener('input', () => {
    renderCrumbs();
    renderList('none');
  });

  renderCrumbs();
  renderList('none');
  el.qlBody.replaceChildren(view);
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
  backBtn.className = 'ql-archive-crumb';
  backBtn.textContent = '返回列表';
  backBtn.addEventListener('click', () => {
    archiveEntryReqSeq += 1;
    renderList('back');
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
  copyBtn.className = 'ql-archive-crumb ql-archive-copy';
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
  loading.textContent = '正在读取条目内容...';
  bodyWrap.appendChild(loading);

  content.className = 'ql-archive-content ql-archive-entry';
  content.replaceChildren(head, bodyWrap);
  if (window.WinExplorerMotion) {
    window.WinExplorerMotion.animateDirectionalEnter(content, 'forward', { distance: 10, duration: 170 });
  }

  rpc
    .callServerTool('read_archive_entry', { path: archivePath, entryPath: entry.entryPath })
    .then((res) => {
      if (seq !== archiveEntryReqSeq || state.quickLookItem !== item) return;
      const sc = res?.structuredContent || {};
      const result = sc.entry || sc;
      bodyWrap.replaceChildren();

      if (result.kind === 'image' && result.dataUrl) {
        const wrap = document.createElement('div');
        wrap.className = 'ql-img-wrap';
        const img = document.createElement('img');
        img.className = 'ql-img';
        img.src = result.dataUrl;
        img.alt = archiveEntryBaseName(entry.entryPath) || '图片预览';
        wrap.appendChild(img);
        bodyWrap.appendChild(wrap);
        if (window.WinExplorerMotion) {
          activeQuickLookZoomPan = window.WinExplorerMotion.attachZoomPanSurface(wrap, img, {
            minScale: 1,
            maxScale: 4,
            toggleScale: 2.2,
            allowClickToggle: true,
          });
        }
        return;
      }

      if (result.kind === 'text') {
        if (result.truncated) {
          const note = document.createElement('div');
          note.className = 'ql-trunc-note';
          note.textContent = `条目较大（${formatSize(entry.size)}），仅预览部分内容`;
          bodyWrap.appendChild(note);
        }
        const pre = document.createElement('pre');
        pre.className = 'ql-code';
        const code = document.createElement('code');
        code.textContent = result.text || '（空条目）';
        pre.appendChild(code);
        bodyWrap.appendChild(pre);
        copyBtn.dataset.text = result.text || '';
        copyBtn.style.display = 'inline-flex';
        return;
      }

      if (result.kind === 'binary') {
        const info = document.createElement('div');
        info.className = 'ql-placeholder';
        info.textContent = result.reason || '该条目为二进制内容，暂不支持内置预览，请使用系统默认程序打开';
        bodyWrap.appendChild(info);
        return;
      }

      const info = document.createElement('div');
      info.className = 'ql-placeholder';
      info.textContent = result.error || res?.content?.[0]?.text || '无法读取该条目内容';
      bodyWrap.appendChild(info);
    })
    .catch((err) => {
      if (seq !== archiveEntryReqSeq || state.quickLookItem !== item) return;
      bodyWrap.replaceChildren();
      const info = document.createElement('div');
      info.className = 'ql-placeholder';
      info.textContent = `读取条目失败：${err?.message || '未知错误'}`;
      bodyWrap.appendChild(info);
    });
}
