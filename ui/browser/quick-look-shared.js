// Shared Quick Look helpers used exclusively by the browser card.

function getQuickLookItemExt(item) {
  if (!item) return '';
  if (typeof item.ext === 'string' && item.ext.trim()) {
    const raw = item.ext.trim().toLowerCase();
    return raw.startsWith('.') ? raw : `.${raw}`;
  }
  const p = typeof item.path === 'string' ? item.path : '';
  const idx = p.lastIndexOf('.');
  return idx > 0 ? p.slice(idx).toLowerCase() : '';
}

function setQuickLookHeader(title, badgeText) {
  el.qlTitle.textContent = title;
  el.qlBadge.textContent = badgeText || '';
  el.qlBadge.style.display = badgeText ? 'inline-block' : 'none';
}

function renderQuickLookMeta(meta, extraParts = [], { dotPrefix = true, standardMeta = true } = {}) {
  const safeMeta = meta || {};
  const parts = [...extraParts];
  if (standardMeta) {
    if (!safeMeta.isDirectory && typeof safeMeta.size === 'number') {
      parts.push(`${formatSize(safeMeta.size)} (${safeMeta.size.toLocaleString()} B)`);
    }
    if (safeMeta.mtimeMs) parts.push(`修改于 ${formatFullTime(safeMeta.mtimeMs)}`);
    if (safeMeta.isSymlink) parts.push(safeMeta.isBrokenLink ? '失效符号链接' : '符号链接');
  }

  const metaNodes = [];
  if (safeMeta.path) {
    const pathSpan = document.createElement('span');
    pathSpan.className = 'ql-meta-path';
    pathSpan.textContent = safeMeta.path;
    metaNodes.push(pathSpan);
  }
  for (const part of parts) {
    const seg = document.createElement('span');
    seg.className = 'ql-meta-seg';
    seg.textContent = dotPrefix && metaNodes.length > 0 ? `· ${part}` : part;
    metaNodes.push(seg);
  }
  el.qlMeta.replaceChildren(...metaNodes);
}

function mountZoomableImage(
  container,
  { src, alt, wrapClass = 'ql-img-wrap', imgClass = 'ql-img', zoomOpts = null } = {}
) {
  const wrap = document.createElement('div');
  wrap.className = wrapClass;
  const img = document.createElement('img');
  img.className = imgClass;
  img.setAttribute('alt', alt || '图片预览');
  img.setAttribute('src', src);
  wrap.appendChild(img);
  container.appendChild(wrap);
  const controller =
    window.WinExplorerZoomPan && typeof window.WinExplorerZoomPan.attachZoomPanSurface === 'function'
      ? window.WinExplorerZoomPan.attachZoomPanSurface(wrap, img, {
          minScale: 1,
          maxScale: 4,
          toggleScale: 2.2,
          allowClickToggle: true,
          showHud: true,
          ...zoomOpts,
        })
      : null;
  return { wrap, img, controller };
}

function formatEncodingLabel(enc) {
  switch (enc) {
    case 'utf-8-bom': return 'UTF-8 BOM';
    case 'utf-8': return 'UTF-8';
    case 'gb18030': return 'GB18030';
    case 'utf-16le': return 'UTF-16LE';
    case 'utf-16be': return 'UTF-16BE';
    default: return enc ? String(enc).toUpperCase() : 'UTF-8';
  }
}

function createQuickLookEncodingSelect(
  item,
  preview,
  {
    requestedEncoding = 'auto',
    mode = 'head',
    onReload = null,
    sessionSeq = quickLookSessionSeq,
    forcePlain = false,
    initialMode = null,
  } = {}
) {
  if (!item || !item.path) return null;
  const select = document.createElement('select');
  select.className = 'ql-encoding-select';
  select.setAttribute('aria-label', '文本编码');
  select.title = '切换文本解码编码';
  const detectedLabel = formatEncodingLabel(preview?.encoding);
  const opts = [
    { value: 'auto', label: preview?.encoding ? `自动 (${detectedLabel})` : '自动' },
    { value: 'utf-8', label: 'UTF-8' },
    { value: 'gb18030', label: 'GB18030' },
    { value: 'utf-16le', label: 'UTF-16LE' },
    { value: 'utf-16be', label: 'UTF-16BE' },
  ];
  for (const opt of opts) {
    const o = document.createElement('option');
    o.value = opt.value;
    o.textContent = opt.label;
    select.appendChild(o);
  }
  select.value = requestedEncoding || 'auto';
  select.addEventListener('change', () => {
    const nextEncoding = select.value;
    const reloadOpts = {
      mode: mode === 'tail' ? 'tail' : 'head',
      encoding: nextEncoding,
      forcePlain: Boolean(forcePlain),
      ...(initialMode ? { initialMode } : {}),
      focusSelector: '.ql-encoding-select',
      onError: () => {
        select.value = requestedEncoding || 'auto';
      },
    };
    if (typeof onReload === 'function') {
      onReload(reloadOpts);
    } else {
      reloadQuickLookText(item, reloadOpts, sessionSeq);
    }
  });
  return select;
}

function runQuickLookToolCall(item, seq, toolName, args, { onSuccess, errorPrefix, onStale, onRetry } = {}) {
  return rpc.callServerTool(toolName, args)
    .then((res) => {
      if (seq !== quickLookReqSeq || state.quickLookItem !== item) {
        if (onStale) onStale(res);
        return;
      }
      quickLookInFlight = false;
      state.quickLookStatus = 'ready';
      onSuccess(res);
    })
    .catch((err) => {
      if (seq !== quickLookReqSeq || state.quickLookItem !== item) return;
      quickLookInFlight = false;
      state.quickLookStatus = 'error';
      const retryAction =
        onRetry === false
          ? null
          : [
              {
                label: '重试',
                className: 'pill-btn primary',
                onClick: () => {
                  if (typeof onRetry === 'function') onRetry();
                  else if (typeof openQuickLook === 'function') {
                    const inModal = Boolean(el.quickLookDialog && el.quickLookDialog.open);
                    openQuickLook(item, null, {
                      keepFocus: !inModal && isSplitPreviewActive(),
                      inSplitPane: !inModal && isSplitPreviewActive(),
                      forceModal: inModal,
                    });
                  }
                },
              },
            ];
      const errText = typeof humanizeErrorMessage === 'function' ? humanizeErrorMessage(err) : (err?.message || '未知错误');
      setEmptyMessage(el.qlBody, `${errorPrefix}：${errText}`, 'ql-placeholder', retryAction, { icon: 'warn' });
      if (typeof consumeQuickLookDirEnter === 'function') consumeQuickLookDirEnter();
    });
}
