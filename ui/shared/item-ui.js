const { formatItemRef, formatMarkdownLink, flashButtonCopied } = window.WinExplorerUtils;
const { isExtraPreviewFile } = window.WinExplorerExtraPreview || { isExtraPreviewFile: () => false };

function compactMenuSeparators(entries) {
  const out = [];
  for (const entry of entries) {
    if (entry.type === 'sep') {
      if (out.length === 0 || out[out.length - 1].type === 'sep') continue;
    }
    out.push(entry);
  }
  while (out.length > 0 && out[out.length - 1].type === 'sep') {
    out.pop();
  }
  return out;
}

function buildItemContextMenu({
  item,
  rowEl,
  mode = 'inline',
  canPreview = true,
  canAttach = false,
  canStartNewChat = false,
  isPinned = false,
  actions,
  onEnterDir = null,
  onTogglePin = null,
  onQuickLook = null,
  onRename = null,
  onTrash = null,
}) {
  const entries = [];
  const exists = item.exists !== false;
  const broken = Boolean(item.isBrokenLink);
  const relPath = item.relativePath || null;
  const showRelative = Boolean(
    relPath && relPath !== item.path && (mode === 'inline' || relPath !== item.name)
  );
  const copyHint = mode === 'browser' ? 'Ctrl+C' : null;

  const quickActions = [];
  if (item.isDirectory) {
    if (exists && typeof onEnterDir === 'function') {
      quickActions.push({ label: '进入', title: '进入目录 (Enter)', icon: 'folder', tone: 'explorer', action: () => onEnterDir(item) });
    }
    if (exists) {
      quickActions.push({
        label: '打开',
        title: '在资源管理器中打开',
        icon: 'folder',
        tone: typeof onEnterDir === 'function' ? '' : 'explorer',
        action: () => actions.openFolder(item.path, rowEl),
      });
      quickActions.push({ label: '定位', title: '在资源管理器中定位', icon: 'locate', action: () => actions.reveal(item.path, rowEl) });
      quickActions.push({ label: '终端', title: '在此处打开终端', icon: 'terminal', action: () => actions.openTerminal(item.path, rowEl) });
    } else if (item.parentDir && item.parentExists !== false) {
      entries.push({ label: '打开上级目录', icon: 'folder-up', action: () => actions.openFolder(item.parentDir, rowEl) });
    }
  } else {
    if (exists) {
      quickActions.push({ label: '定位', title: '在资源管理器中定位', icon: 'locate', tone: 'explorer', action: () => actions.reveal(item.path, rowEl) });
    } else if (item.parentDir && item.parentExists !== false) {
      entries.push({ label: '打开上级目录', icon: 'folder-up', action: () => actions.openFolder(item.parentDir, rowEl) });
    }
    const preferExtra = exists && !broken && typeof onQuickLook === 'function' && isExtraPreviewFile(item);
    if (preferExtra) {
      quickActions.push({ label: '预览', title: '增强预览此文件', icon: 'eye', tone: 'preview', action: () => onQuickLook(item, rowEl) });
    } else if (exists && !broken && canPreview && item.fileUri) {
      quickActions.push({ label: '预览', title: '在侧栏直接预览', icon: 'eye', tone: 'preview', action: () => actions.previewInAuxPane(item, rowEl) });
    } else if (exists && !broken && typeof onQuickLook === 'function') {
      quickActions.push({ label: '预览', title: '快速预览 (Space)', icon: 'eye', tone: 'preview', action: () => onQuickLook(item, rowEl) });
    }
    if (exists && !broken) {
      quickActions.push({ label: '打开', title: '用系统默认程序打开', icon: 'external', action: () => actions.openDefault(item.path) });
      quickActions.push({ label: '终端', title: '在此处打开终端', icon: 'terminal', action: () => actions.openTerminal(item.path, rowEl) });
    }
  }

  if (quickActions.length >= 2) {
    entries.push({ type: 'bar', items: quickActions });
    entries.push({ type: 'sep' });
  } else if (quickActions.length === 1) {
    entries.push({ label: quickActions[0].title || quickActions[0].label, icon: quickActions[0].icon, action: quickActions[0].action });
    entries.push({ type: 'sep' });
  }

  if (exists && !broken && typeof onQuickLook === 'function' && isExtraPreviewFile(item) && canPreview && item.fileUri) {
    entries.push({
      label: '尝试原生侧栏预览',
      icon: 'eye',
      action: () => actions.previewInAuxPane(item, rowEl),
    });
    entries.push({ type: 'sep' });
  } else if (exists && !broken && typeof onQuickLook === 'function' && (item.isDirectory || (canPreview && item.fileUri))) {
    entries.push({
      label: item.isDirectory ? '查看属性' : '快速预览',
      icon: 'eye',
      hint: 'Space',
      action: () => onQuickLook(item, rowEl),
    });
    entries.push({ type: 'sep' });
  }

  entries.push({
    label: '复制完整路径',
    icon: 'copy',
    hint: copyHint,
    action: () => actions.copyText(item.path, '已复制完整路径'),
  });
  if (item.location) {
    entries.push({
      label: '复制路径（含行号）',
      icon: 'copy',
      hint: item.location,
      action: () => actions.copyText(formatItemRef(item), '已复制路径（含行号）'),
    });
  }
  if (showRelative) {
    entries.push({ label: '复制相对路径', icon: 'copy', action: () => actions.copyText(relPath, '已复制相对路径') });
  }
  entries.push({
    label: '复制 Markdown 链接',
    icon: 'link',
    action: () => actions.copyText(formatMarkdownLink(item), '已复制 Markdown 链接'),
  });
  if (exists && !broken) {
    entries.push({
      label: item.isDirectory ? '复制文件夹' : '复制文件',
      icon: 'copy',
      hint: '可 Ctrl+V 发送',
      action: () => actions.copyFile(item, rowEl),
    });
  }

  if (exists && (typeof onRename === 'function' || typeof onTrash === 'function')) {
    entries.push({ type: 'sep' });
    if (typeof onRename === 'function') {
      entries.push({
        label: '重命名',
        icon: 'edit',
        hint: 'F2',
        action: () => onRename(item, rowEl),
      });
    }
    if (typeof onTrash === 'function') {
      entries.push({
        label: '移入回收站',
        icon: 'trash',
        hint: 'Delete',
        tone: 'danger',
        action: () => onTrash(item, rowEl),
      });
    }
  }

  if (item.isDirectory && exists && typeof onTogglePin === 'function') {
    entries.push({ type: 'sep' });
    entries.push({
      label: isPinned ? '取消收藏此目录' : '收藏到快捷栏',
      icon: isPinned ? 'star-outline' : 'star',
      action: () => onTogglePin(item.path),
    });
  }

  const showNewChat = Boolean(
    canStartNewChat && exists && !broken && actions && typeof actions.startNewConversation === 'function'
  );
  if (canAttach || showNewChat) {
    entries.push({ type: 'sep' });
    const sourceLabel = mode === 'browser' ? '文件浏览器' : '文件卡片';
    if (canAttach) {
      entries.push({
        label: '引用到当前对话',
        icon: 'quote',
        action: () => actions.attachToContext(item, rowEl, sourceLabel),
      });
    }
    if (showNewChat) {
      entries.push({
        label: item.isDirectory ? '新开对话分析此目录' : '新开对话分析此文件',
        icon: 'chat',
        hint: '后台会话',
        action: () => actions.startNewConversation(item, rowEl, sourceLabel),
      });
    }
  }

  return compactMenuSeparators(entries);
}

function createItemRowActions({
  item,
  rowEl,
  canPreview = true,
  actions,
  onQuickLook = null,
  className = 'actions',
}) {
  const exists = item.exists !== false;
  const broken = Boolean(item.isBrokenLink);
  const canOpenParent = !exists && item.parentDir && item.parentExists !== false;
  const targetName = item.name || item.relativePath || item.path || '';

  const wrap = document.createElement('div');
  wrap.className = className;

  if (exists) {
    const btnReveal = document.createElement('button');
    btnReveal.type = 'button';
    btnReveal.className = 'mini-btn explorer';
    btnReveal.dataset.rowAction = 'reveal';
    btnReveal.textContent = '定位';
    btnReveal.title = '在资源管理器中定位并高亮显示';
    if (targetName) btnReveal.setAttribute('aria-label', `定位 ${targetName}`);
    btnReveal.addEventListener('click', (e) => {
      e.stopPropagation();
      actions.reveal(item.path, rowEl);
    });
    wrap.appendChild(btnReveal);
  } else {
    const btnParent = document.createElement('button');
    btnParent.type = 'button';
    btnParent.className = 'mini-btn explorer';
    btnParent.dataset.rowAction = 'parent';
    btnParent.textContent = '上级目录';
    btnParent.disabled = !canOpenParent;
    btnParent.title = canOpenParent ? `打开所在目录：${item.parentDir}` : '所在目录亦不存在';
    if (targetName) btnParent.setAttribute('aria-label', `上级目录 ${targetName}`);
    btnParent.addEventListener('click', (e) => {
      e.stopPropagation();
      if (canOpenParent) actions.openFolder(item.parentDir, rowEl);
    });
    wrap.appendChild(btnParent);
  }

  if (!item.isDirectory && exists && !broken) {
    if (typeof onQuickLook === 'function' && isExtraPreviewFile(item)) {
      const btnExtra = document.createElement('button');
      btnExtra.type = 'button';
      btnExtra.className = 'mini-btn preview';
      btnExtra.dataset.rowAction = 'preview';
      btnExtra.textContent = '预览';
      btnExtra.title = '增强预览此文件';
      if (targetName) btnExtra.setAttribute('aria-label', `预览 ${targetName}`);
      btnExtra.addEventListener('click', (e) => {
        e.stopPropagation();
        onQuickLook(item, rowEl);
      });
      wrap.appendChild(btnExtra);
    } else if (canPreview && item.fileUri) {
      const btnPreview = document.createElement('button');
      btnPreview.type = 'button';
      btnPreview.className = 'mini-btn preview';
      btnPreview.dataset.rowAction = 'preview';
      btnPreview.textContent = '预览';
      btnPreview.title = '在侧栏直接预览此文件';
      if (targetName) btnPreview.setAttribute('aria-label', `预览 ${targetName}`);
      btnPreview.addEventListener('click', (e) => {
        e.stopPropagation();
        actions.previewInAuxPane(item, rowEl);
      });
      wrap.appendChild(btnPreview);
    } else if (typeof onQuickLook === 'function') {
      const btnQuickLook = document.createElement('button');
      btnQuickLook.type = 'button';
      btnQuickLook.className = 'mini-btn preview';
      btnQuickLook.dataset.rowAction = 'preview';
      btnQuickLook.textContent = '预览';
      btnQuickLook.title = '快速预览此文件 (Space)';
      if (targetName) btnQuickLook.setAttribute('aria-label', `预览 ${targetName}`);
      btnQuickLook.addEventListener('click', (e) => {
        e.stopPropagation();
        onQuickLook(item, rowEl);
      });
      wrap.appendChild(btnQuickLook);
    }
  }

  if (!item.isDirectory && exists && !broken) {
    const btnOpen = document.createElement('button');
    btnOpen.type = 'button';
    btnOpen.className = 'mini-btn secondary-action';
    btnOpen.dataset.rowAction = 'open';
    btnOpen.textContent = '打开';
    btnOpen.title = '用系统默认程序打开';
    if (targetName) btnOpen.setAttribute('aria-label', `打开 ${targetName}`);
    btnOpen.addEventListener('click', (e) => {
      e.stopPropagation();
      actions.openDefault(item.path);
    });
    wrap.appendChild(btnOpen);
  }

  const btnCopy = document.createElement('button');
  btnCopy.type = 'button';
  btnCopy.className = 'mini-btn secondary-action';
  btnCopy.dataset.rowAction = 'copy';
  btnCopy.textContent = '路径';
  btnCopy.title = item.location ? `复制路径（含行号 ${item.location}）` : '复制绝对路径';
  if (targetName) btnCopy.setAttribute('aria-label', `复制路径 ${targetName}`);
  btnCopy.addEventListener('click', async (e) => {
    e.stopPropagation();
    const ok = await actions.copyText(
      formatItemRef(item),
      item.location ? '已复制路径（含行号）' : '已复制完整路径'
    );
    if (ok) flashButtonCopied(btnCopy);
  });
  wrap.appendChild(btnCopy);

  return wrap;
}

function openItemContextMenu({
  ctxMenu,
  rpc,
  actions,
  item,
  rowEl,
  clientX,
  clientY,
  options,
  mode = 'inline',
  ...extra
}) {
  const caps = rpc.getHostCapabilities();
  const entries = buildItemContextMenu({
    item,
    rowEl,
    mode,
    canPreview: rpc.canPreview(),
    canAttach: Boolean(caps && caps.updateModelContext),
    canStartNewChat: Boolean(caps && caps.message),
    actions,
    ...extra,
  });
  ctxMenu.open(clientX, clientY, entries, options);
}

window.WinExplorerItemUi = {
  compactMenuSeparators,
  buildItemContextMenu,
  openItemContextMenu,
  createItemRowActions,
};
