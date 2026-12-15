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

function appendCodePreview(container, text, { truncNote = '' } = {}) {
  if (truncNote) {
    const note = document.createElement('div');
    note.className = 'ql-trunc-note';
    note.textContent = truncNote;
    container.appendChild(note);
  }
  const pre = document.createElement('pre');
  pre.className = 'ql-code';
  const code = document.createElement('code');
  code.textContent = String(text);
  pre.appendChild(code);
  container.appendChild(pre);
  return pre;
}

function runQuickLookToolCall(item, seq, toolName, args, { onSuccess, errorPrefix, onStale, onRetry } = {}) {
  return rpc.callServerTool(toolName, args)
    .then((res) => {
      if (seq !== quickLookReqSeq || state.quickLookItem !== item) {
        if (onStale) onStale(res);
        return;
      }
      quickLookInFlight = false;
      onSuccess(res);
    })
    .catch((err) => {
      if (seq !== quickLookReqSeq || state.quickLookItem !== item) return;
      quickLookInFlight = false;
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
                    openQuickLook(item, null, {
                      keepFocus: isSplitPreviewActive(),
                      inSplitPane: isSplitPreviewActive(),
                    });
                  }
                },
              },
            ];
      setEmptyMessage(el.qlBody, `${errorPrefix}：${err.message}`, 'ql-placeholder', retryAction, { icon: 'warn' });
      if (typeof consumeQuickLookDirEnter === 'function') consumeQuickLookDirEnter();
    });
}
