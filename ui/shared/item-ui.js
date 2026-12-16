const { formatItemRef, formatMarkdownLink, flashButtonCopied, normalizeUiPath, samePath } = window.WinExplorerUtils;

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
  preferQuickLook = mode === 'browser',
  canAttach = false,
  canStartNewChat = false,
  isPinned = false,
  actions,
  onEnterDir = null,
  onTogglePin = null,
  onQuickLook = null,
  onRename = null,
  onTrash = null,
  onCut = null,
  onZip = null,
  onCopyFile = null,
  onDiff = null,
  diffOpen = false,
  onStage = null,
  onUnstage = null,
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
        icon: 'external',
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
    if (exists && !broken && preferQuickLook && typeof onQuickLook === 'function') {
      quickActions.push({ label: '预览', title: '快速预览 (Space)', icon: 'eye', tone: 'preview', action: () => onQuickLook(item, rowEl) });
    } else if (exists && !broken && canPreview && item.fileUri) {
      quickActions.push({ label: '侧栏打开', title: '在宿主侧栏中打开', icon: 'eye', tone: 'preview', action: () => actions.previewInAuxPane(item, rowEl) });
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

  if (exists && !broken && preferQuickLook && typeof onQuickLook === 'function') {
    if (item.isDirectory) {
      entries.push({
        label: '查看属性',
        icon: 'eye',
        hint: 'Space',
        action: () => onQuickLook(item, rowEl),
      });
      entries.push({ type: 'sep' });
    } else if (canPreview && item.fileUri) {
      entries.push({
        label: '侧栏打开',
        icon: 'external',
        action: () => actions.previewInAuxPane(item, rowEl),
      });
      entries.push({ type: 'sep' });
    }
  } else if (exists && !broken && typeof onQuickLook === 'function' && (item.isDirectory || (canPreview && item.fileUri))) {
    entries.push({
      label: item.isDirectory ? '查看属性' : '快速预览',
      icon: 'eye',
      hint: 'Space',
      action: () => onQuickLook(item, rowEl),
    });
    entries.push({ type: 'sep' });
  }

  if (typeof onDiff === 'function' || typeof onStage === 'function' || typeof onUnstage === 'function') {
    if (typeof onDiff === 'function') {
      entries.push({
        label: diffOpen ? '收起 Git 差异' : '查看 Git 差异',
        icon: 'code',
        hint: 'D',
        action: () => onDiff(item, rowEl),
      });
    }
    if (typeof onStage === 'function') {
      entries.push({
        label: '暂存更改',
        icon: 'check',
        hint: 'S',
        action: () => onStage(item, rowEl),
      });
    }
    if (typeof onUnstage === 'function') {
      entries.push({
        label: '取消暂存',
        icon: 'close',
        hint: 'U',
        action: () => onUnstage(item, rowEl),
      });
    }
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
    if (actions && typeof actions.openInEditor === 'function') {
      entries.push({
        label: '用外部编辑器打开',
        icon: 'code',
        action: () => actions.openInEditor(item, rowEl),
      });
    }
    entries.push({
      label: item.isDirectory ? '复制文件夹' : '复制文件',
      icon: 'copy',
      hint: '可 Ctrl+V 发送',
      action: () => (typeof onCopyFile === 'function' ? onCopyFile(item, rowEl) : actions.copyFile(item, rowEl)),
    });
    if (typeof onCut === 'function') {
      entries.push({
        label: '剪切',
        icon: 'cut',
        hint: 'Ctrl+X',
        action: () => onCut(item, rowEl),
      });
    }
    if (typeof onZip === 'function') {
      entries.push({
        label: '打包为 ZIP',
        icon: 'archive',
        action: () => onZip(item, rowEl),
      });
    }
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
        label: '引用到对话',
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

  if (exists && actions && typeof actions.showProperties === 'function') {
    entries.push({ type: 'sep' });
    entries.push({
      label: '属性',
      icon: 'settings',
      hint: mode === 'browser' ? 'Alt+Enter' : null,
      action: () => actions.showProperties(item, rowEl),
    });
  }

  return compactMenuSeparators(entries);
}

function createActionButton({ className, label = '', title = '', ariaLabel = '', rowAction = '', disabled, onClick }) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = className;
  if (rowAction) btn.dataset.rowAction = rowAction;
  if (label) btn.textContent = label;
  if (disabled !== undefined) btn.disabled = disabled;
  if (title) btn.title = title;
  if (ariaLabel) btn.setAttribute('aria-label', ariaLabel);
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    onClick(btn);
  });
  return btn;
}

function openItemDefault(item, rowEl, actions, { onUnreachable = null } = {}) {
  if (item.exists === false) {
    if (item.parentDir && item.parentExists !== false) {
      actions.openFolder(item.parentDir, rowEl);
      return;
    }
    if (onUnreachable) {
      onUnreachable();
      return;
    }
  }
  if (item.isDirectory) actions.openFolder(item.path, rowEl);
  else actions.reveal(item.path, rowEl);
}

function itemKeyFor(item) {
  if (!item || !item.path) return '';
  const base = normalizeUiPath(item.path);
  if (!base) return '';
  const loc = typeof item.location === 'string'
    ? item.location.trim().replace(/^#/, '').toUpperCase()
    : '';
  return loc ? `${base}\0${loc}` : base;
}

function findRowByKey(container, targetKey, selector = '.row') {
  if (!container || !targetKey) return null;
  const rows = Array.from(container.querySelectorAll(selector));
  const exact = rows.find((r) => r.dataset && r.dataset.itemKey === targetKey);
  if (exact) return exact;
  return rows.find((r) => !r.dataset?.itemKey && samePath(r.dataset?.path, targetKey)) || null;
}

function findRowByPath(container, rowSelector, targetPath) {
  return Array.from(container.querySelectorAll(rowSelector)).find((r) => samePath(r.dataset.path, targetPath));
}

function getRowActionFocusCandidates(row, buttonSelector, preferredAction) {
  if (!row) return [];
  const buttons = Array.from(row.querySelectorAll(buttonSelector)).filter((b) => !b.disabled);
  const preferred = buttons.find((b) => b.dataset?.rowAction === preferredAction);
  return preferred ? [preferred, ...buttons.filter((b) => b !== preferred)] : buttons;
}

function createItemRowActions({
  item,
  rowEl,
  canPreview = true,
  preferQuickLook = false,
  actions,
  onQuickLook = null,
  className = 'actions',
  onDiff = null,
  diffOpen = false,
}) {
  const exists = item.exists !== false;
  const broken = Boolean(item.isBrokenLink);
  const canOpenParent = !exists && item.parentDir && item.parentExists !== false;
  const targetName = item.name || item.relativePath || item.path || '';
  const named = (prefix) => (targetName ? `${prefix} ${targetName}` : '');

  const wrap = document.createElement('div');
  wrap.className = className;

  if (exists) {
    wrap.appendChild(createActionButton({
      className: 'mini-btn explorer',
      rowAction: 'reveal',
      label: '定位',
      title: '在资源管理器中定位并高亮显示',
      ariaLabel: named('定位'),
      onClick: () => actions.reveal(item.path, rowEl),
    }));
  } else {
    wrap.appendChild(createActionButton({
      className: 'mini-btn explorer',
      rowAction: 'parent',
      label: '上级目录',
      disabled: !canOpenParent,
      title: canOpenParent ? `打开所在目录：${item.parentDir}` : '所在目录亦不存在',
      ariaLabel: named('上级目录'),
      onClick: () => {
        if (canOpenParent) actions.openFolder(item.parentDir, rowEl);
      },
    }));
  }

  if (!item.isDirectory && exists && !broken) {
    if (preferQuickLook && typeof onQuickLook === 'function') {
      wrap.appendChild(createActionButton({
        className: 'mini-btn preview',
        rowAction: 'preview',
        label: '预览',
        title: '快速预览此文件 (Space)',
        ariaLabel: named('预览'),
        onClick: () => onQuickLook(item, rowEl),
      }));
    } else if (canPreview && item.fileUri) {
      wrap.appendChild(createActionButton({
        className: 'mini-btn preview',
        rowAction: 'preview',
        label: '侧栏打开',
        title: '在宿主侧栏打开此文件',
        ariaLabel: named('侧栏打开'),
        onClick: () => actions.previewInAuxPane(item, rowEl),
      }));
    } else if (typeof onQuickLook === 'function') {
      wrap.appendChild(createActionButton({
        className: 'mini-btn preview',
        rowAction: 'preview',
        label: '预览',
        title: '快速预览此文件 (Space)',
        ariaLabel: named('预览'),
        onClick: () => onQuickLook(item, rowEl),
      }));
    }
  }

  if (typeof onDiff === 'function') {
    const btnDiff = createActionButton({
      className: 'mini-btn diff',
      rowAction: 'diff',
      label: diffOpen ? '收起' : '差异',
      title: diffOpen ? '收起 Git 差异 (D)' : '在卡片内展开 Git 差异 (D)',
      ariaLabel: targetName ? `${diffOpen ? '收起' : '查看'} ${targetName} 的 Git 差异` : '',
      onClick: () => onDiff(item, rowEl),
    });
    btnDiff.setAttribute('aria-expanded', diffOpen ? 'true' : 'false');
    wrap.appendChild(btnDiff);
  }

  if (!item.isDirectory && exists && !broken) {
    wrap.appendChild(createActionButton({
      className: 'mini-btn secondary-action',
      rowAction: 'open',
      label: '打开',
      title: '用系统默认程序打开',
      ariaLabel: named('打开'),
      onClick: () => actions.openDefault(item.path),
    }));
  }

  wrap.appendChild(createActionButton({
    className: 'mini-btn secondary-action',
    rowAction: 'copy',
    label: '路径',
    title: item.location ? `复制路径（含行号 ${item.location}）` : '复制完整路径',
    ariaLabel: named('复制路径'),
    onClick: async (btn) => {
      const ok = await actions.copyText(
        formatItemRef(item),
        item.location ? '已复制路径（含行号）' : '已复制完整路径'
      );
      if (ok) flashButtonCopied(btn);
    },
  }));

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
  createActionButton,
  openItemDefault,
  findRowByPath,
  itemKeyFor,
  findRowByKey,
  getRowActionFocusCandidates,
};
