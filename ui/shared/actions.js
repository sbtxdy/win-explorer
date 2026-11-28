function getBaseName(p) {
  if (!p) return '';
  const parts = String(p).split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : String(p);
}

function normalizeUiPath(p) {
  let str = String(p || '').replace(/\//g, '\\');
  if (str.length > 3) {
    str = str.replace(/\\+$/, '');
  }
  return str.toLowerCase();
}

function samePath(a, b) {
  if (!a || !b) return false;
  return normalizeUiPath(a) === normalizeUiPath(b);
}

function formatSize(bytes) {
  if (bytes === undefined || bytes === null) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function formatTime(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const diff = Date.now() - ms;
  if (diff < 60 * 1000 && diff >= 0) return '刚刚';
  if (diff < 3600 * 1000 && diff >= 0) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 24 * 3600 * 1000 && diff >= 0) return `${Math.floor(diff / 3600000)} 小时前`;
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatFullTime(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatItemRef(item) {
  if (!item || !item.path) return '';
  return item.location ? `${item.path}#${item.location}` : item.path;
}

function formatMarkdownLink(item) {
  if (!item || !item.path) return '';
  const rawName = item.name || getBaseName(item.path) || item.path;
  const safeName = String(rawName).replace(/([\[\]])/g, '\\$1');
  let uri = item.fileUri;
  if (!uri) {
    const slashed = String(item.path).replace(/\\/g, '/');
    const extUncMatch = /^\/\/\?\/UNC\/(.+)$/i.exec(slashed);
    const extDriveMatch = /^\/\/\?\/([a-zA-Z]:\/.*)$/.exec(slashed);
    if (extUncMatch) {
      const encoded = extUncMatch[1].split('/').map((seg) => encodeURIComponent(seg)).join('/');
      uri = `file://${encoded}`;
    } else if (extDriveMatch) {
      const encoded = extDriveMatch[1]
        .split('/')
        .map((seg, idx) => (idx === 0 && /^[a-zA-Z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
        .join('/');
      uri = `file:///${encoded}`;
    } else if (slashed.startsWith('//')) {
      const uncBody = slashed.replace(/^\/+/, '');
      const encoded = uncBody.split('/').map((seg) => encodeURIComponent(seg)).join('/');
      uri = `file://${encoded}`;
    } else {
      const encoded = slashed
        .split('/')
        .map((seg, idx) => (idx === 0 && /^[a-zA-Z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
        .join('/');
      uri = encoded.startsWith('/') ? `file://${encoded}` : `file:///${encoded}`;
    }
  }
  const safeUri = String(uri).replace(/\(/g, '%28').replace(/\)/g, '%29');
  const suffix = item.location ? `#${item.location}` : '';
  return `[${safeName}](${safeUri}${suffix})`;
}

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.svg']);

function isImageFile(item) {
  if (!item || item.isDirectory) return false;
  return IMAGE_EXTS.has((item.ext || '').toLowerCase());
}

function openModalDialog(dialogEl) {
  if (!dialogEl) return;
  if (!dialogEl.open && typeof dialogEl.showModal === 'function') {
    dialogEl.showModal();
  }
}

function closeModalDialog(dialogEl, returnValue) {
  if (!dialogEl) return;
  if (dialogEl.open && typeof dialogEl.close === 'function') {
    dialogEl.close(returnValue);
  }
}

function isFocusLost(activeEl = document.activeElement) {
  return (
    !activeEl ||
    activeEl === document.body ||
    activeEl === document.documentElement ||
    activeEl.isConnected === false ||
    activeEl.style?.display === 'none' ||
    (typeof activeEl.checkVisibility === 'function' && !activeEl.checkVisibility({ visibilityProperty: true }))
  );
}

function focusIfAvailable(el, options = { preventScroll: true }) {
  if (
    !el ||
    el.isConnected === false ||
    el.disabled ||
    el.inert ||
    el.style?.display === 'none' ||
    typeof el.focus !== 'function'
  ) {
    return false;
  }
  if (
    typeof el.checkVisibility === 'function' &&
    !el.checkVisibility({ visibilityProperty: true })
  ) {
    return false;
  }
  el.focus(options);
  return document.activeElement === el;
}

function announceAria(text, isError = false) {
  if (typeof document.ariaNotify === 'function') {
    try {
      document.ariaNotify(text, { priority: isError ? 'high' : 'normal' });
    } catch {
      // Ignore unsupported ariaNotify options.
    }
  }
}

function getIconName(item) {
  if (item && item.isDirectory) return 'folder';
  const ext = ((item && item.ext) || '').toLowerCase();
  if (['.md', '.mdx', '.txt', '.rtf'].includes(ext)) return 'doc';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java', '.c', '.cpp', '.cs', '.ps1', '.bat', '.cmd', '.sh'].includes(ext)) return 'code';
  if (['.json', '.yaml', '.yml', '.toml', '.xml', '.env', '.ini'].includes(ext)) return 'config';
  if (['.pdf'].includes(ext)) return 'pdf';
  if (['.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.csv'].includes(ext)) return 'sheet';
  if (['.zip', '.7z', '.rar', '.tar', '.gz', '.exe', '.msi'].includes(ext)) return 'archive';
  if (['.mp4', '.mov', '.mkv', '.webm', '.mp3', '.wav', '.flac'].includes(ext)) return 'media';
  if (['.html', '.css', '.scss'].includes(ext)) return 'web';
  return 'file';
}

function flashRow(rowEl) {
  if (!rowEl) return;
  rowEl.classList.remove('flash');
  void rowEl.offsetWidth;
  rowEl.classList.add('flash');
}

function setEmptyMessage(container, text, className) {
  const div = document.createElement('div');
  div.className = className;
  div.textContent = text;
  container.replaceChildren(div);
}

function createStatusNotifier(statusEl, { durationMs = 2800, onToggle = null } = {}) {
  let timer = null;
  function showStatus(text, isError = false, { persist = false } = {}) {
    statusEl.textContent = text;
    statusEl.className = isError ? 'status-bar show error' : 'status-bar show';
    if (onToggle) onToggle();
    clearTimeout(timer);
    timer = null;
    if (!persist) {
      timer = setTimeout(() => {
        timer = null;
        statusEl.className = 'status-bar';
        statusEl.textContent = '';
        if (onToggle) onToggle();
      }, durationMs);
    }
  }
  showStatus.clear = () => {
    clearTimeout(timer);
    timer = null;
    if (statusEl.className !== 'status-bar' || statusEl.textContent) {
      statusEl.className = 'status-bar';
      statusEl.textContent = '';
      if (onToggle) onToggle();
    }
  };
  return showStatus;
}

function createActions({ rpc, notify }) {
  let attachInFlight = false;
  const attachWaiters = [];

  function enqueueAttachOp(fn) {
    const start = () => {
      attachInFlight = true;
      let p;
      try {
        p = Promise.resolve(fn());
      } catch (err) {
        p = Promise.reject(err);
      }
      return p.finally(() => {
        const next = attachWaiters.shift();
        if (next) next();
        else attachInFlight = false;
      });
    };
    if (!attachInFlight) {
      return start();
    }
    return new Promise((resolve, reject) => {
      attachWaiters.push(() => {
        start().then(resolve, reject);
      });
    });
  }

  async function pushModelContext(items, sourceLabel) {
    const text = items.length === 1
      ? `用户从${sourceLabel}引用了${items[0].isDirectory ? '目录' : '文件'}：${formatItemRef(items[0])}`
      : `用户从${sourceLabel}引用了 ${items.length} 个路径：\n${items.map((it) => `- ${formatItemRef(it)}`).join('\n')}`;
    const result = await rpc.sendRequest('ui/update-model-context', {
      content: [{ type: 'text', text }],
    });
    if (result?.isError) throw new Error('宿主拒绝更新引用');
  }

  async function reveal(targetPath, rowEl) {
    try {
      await rpc.callServerTool('reveal_in_explorer', { path: targetPath });
      notify(`已在资源管理器中定位：${getBaseName(targetPath)}`);
      flashRow(rowEl);
    } catch (err) {
      notify(`定位失败：${err.message}`, true);
    }
  }

  async function openFolder(targetPath, rowEl) {
    try {
      await rpc.callServerTool('open_folder_in_explorer', { path: targetPath });
      notify(`已在资源管理器中打开目录：${getBaseName(targetPath)}`);
      flashRow(rowEl);
    } catch (err) {
      notify(`打开目录失败：${err.message}`, true);
    }
  }

  async function previewInAuxPane(item, rowEl) {
    if (!item || !item.fileUri) {
      notify('该条目缺少可预览的文件 URI', true);
      return;
    }
    try {
      const res = await rpc.sendRequest('com.google.antigravity/toggle-aux-pane', {
        tabType: 'fileView',
        uri: item.fileUri,
      });
      if (res && res.isError) {
        notify('当前视图不支持侧栏预览，可双击定位或用默认程序打开', true);
        return;
      }
      notify(`已在反重力侧栏预览：${item.name}`);
      flashRow(rowEl);
    } catch (err) {
      notify(`侧栏预览不可用：${err.message}`, true);
    }
  }

  async function openDefault(targetPath) {
    try {
      const res = await rpc.callServerTool('open_in_system', { path: targetPath });
      const name = getBaseName(targetPath);
      const mode = res && res.structuredContent && res.structuredContent.mode;
      if (mode === 'openas') {
        notify(`未关联默认程序，已弹出系统「打开方式」：${name}`);
      } else {
        notify(`已用默认程序打开：${name}`);
      }
    } catch (err) {
      notify(`打开失败：${err.message}`, true);
    }
  }

  async function openTerminal(targetPath, rowEl) {
    try {
      const res = await rpc.callServerTool('open_terminal', { path: targetPath });
      const dir = (res && res.structuredContent && res.structuredContent.path) || targetPath;
      notify(`已在终端打开：${getBaseName(dir) || dir}`);
      flashRow(rowEl);
    } catch (err) {
      notify(`打开终端失败：${err.message}`, true);
    }
  }

  async function copyFile(item, rowEl) {
    try {
      await rpc.callServerTool('copy_file_to_clipboard', { path: item.path });
      notify(`已复制文件本体（可直接 Ctrl+V 发送/粘贴）：${item.name}`);
      flashRow(rowEl);
    } catch (err) {
      notify(`复制文件失败：${err.message}`, true);
    }
  }

  async function copyFiles(paths, okLabel) {
    const valid = Array.isArray(paths) ? paths.filter(Boolean) : [];
    if (!valid.length) {
      notify('没有可复制的现存文件', true);
      return;
    }
    try {
      const res = await rpc.callServerTool('copy_file_to_clipboard', { paths: valid });
      const count = (res && res.structuredContent && res.structuredContent.count) || valid.length;
      const skipped = res?.structuredContent?.skipped || 0;
      notify(skipped ? `已复制 ${count} 个文件，跳过 ${skipped} 个失效路径` : (okLabel || `已复制 ${count} 个文件本体（可直接 Ctrl+V 发送/粘贴）`));
    } catch (err) {
      notify(`批量复制文件失败：${err.message}`, true);
    }
  }

  async function copyText(text, okLabel) {
    let copied = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch {
      copied = false;
    }
    if (!copied) {
      try {
        await rpc.callServerTool('copy_text_to_clipboard', { text });
        copied = true;
      } catch {
        copied = false;
      }
    }
    if (copied) notify(okLabel || '已复制完整路径');
    else notify('复制失败', true);
    return copied;
  }

  function attachToContext(item, rowEl, sourceLabel = '文件卡片') {
    if (!item || !item.path) return Promise.resolve();
    const entry = {
      path: item.path,
      location: item.location || null,
      name: item.name || getBaseName(item.path),
      isDirectory: Boolean(item.isDirectory),
    };
    return enqueueAttachOp(async () => {
      try {
        await pushModelContext([entry], sourceLabel);
        notify(`已挂载到下一条消息上下文：${entry.name}`);
        flashRow(rowEl);
      } catch (err) {
        notify(`引用到对话失败：${err.message}`, true);
      }
    });
  }

  function attachManyToContext(items, sourceLabel = '文件卡片') {
    const raw = Array.isArray(items) ? items.filter((it) => it && it.path) : [];
    const entries = [];
    for (const it of raw) {
      if (!entries.some((ex) => samePath(ex.path, it.path) && (ex.location || '') === (it.location || ''))) {
        entries.push({
          path: it.path,
          location: it.location || null,
          name: it.name || getBaseName(it.path),
          isDirectory: Boolean(it.isDirectory),
        });
      }
    }
    if (!entries.length) {
      notify('没有可引用的文件', true);
      return Promise.resolve();
    }
    return enqueueAttachOp(async () => {
      try {
        await pushModelContext(entries, sourceLabel);
        notify(
          entries.length === 1
            ? `已挂载到下一条消息上下文：${entries[0].name}`
            : `已引用 ${entries.length} 个路径到下一条消息上下文`
        );
      } catch (err) {
        notify(`批量引用失败：${err.message}`, true);
      }
    });
  }

  async function startNewConversation(item, rowEl, sourceLabel = '文件卡片') {
    if (!item || !item.path) return;
    const kindLabel = item.isDirectory ? '目录' : '文件';
    const refStr = formatItemRef(item);
    const promptText = item.isDirectory
      ? `请结合目录「${refStr}」（来自${sourceLabel}）梳理其结构、主要文件与核心内容，并给出简要说明。`
      : `请阅读并分析文件「${refStr}」（来自${sourceLabel}），概括其核心内容、关键结构与值得关注的问题。`;
    try {
      const res = await rpc.sendRequest('ui/message', {
        role: 'user',
        content: [{ type: 'text', text: promptText }],
        _meta: {
          'com.google.antigravity/message': {
            target: 'new',
          },
        },
      });
      if (res && res.isError) {
        notify('新开对话失败：宿主拒绝发送消息', true);
        return;
      }
      const meta = res && res._meta && res._meta['com.google.antigravity/message'];
      const convId = meta && typeof meta.conversationId === 'string' ? meta.conversationId : '';
      const suffix = convId ? `（${convId.slice(0, 8)}）` : '';
      notify(`已针对此${kindLabel}新开后台对话${suffix}：${item.name}`);
      flashRow(rowEl);
    } catch (err) {
      notify(`新开对话失败：${err.message}`, true);
    }
  }

  return {
    reveal,
    openFolder,
    previewInAuxPane,
    openDefault,
    openTerminal,
    copyFile,
    copyFiles,
    copyText,
    attachToContext,
    attachManyToContext,
    startNewConversation,
  };
}

window.WinExplorerUtils = {
  normalizeUiPath,
  samePath,
  formatSize,
  formatTime,
  formatFullTime,
  formatItemRef,
  formatMarkdownLink,
  isImageFile,
  openModalDialog,
  closeModalDialog,
  announceAria,
  isFocusLost,
  focusIfAvailable,
  getIconName,
  setEmptyMessage,
  createStatusNotifier,
};
window.WinExplorerActions = { createActions };
