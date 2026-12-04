let pdfPageReqSeq = 0;
let activePdfNav = null;
let activePdfZoomPan = null;

function cleanupPdfZoomPan() {
  if (activePdfZoomPan) {
    activePdfZoomPan.destroy();
    activePdfZoomPan = null;
  }
}

function isPdfQuickLookItem(item) {
  if (!item || item.isDirectory || !item.path) return false;
  return getQuickLookItemExt(item) === '.pdf' || String(item.name || '').toLowerCase().endsWith('.pdf');
}

function resetPdfQuickLookState() {
  pdfPageReqSeq += 1;
  activePdfNav = null;
  cleanupPdfZoomPan();
}

function handlePdfQuickLookKeydown(e) {
  if (!activePdfNav || !e) return false;
  if (e.ctrlKey || e.metaKey || e.altKey) return false;
  const tag = e.target && e.target.tagName ? String(e.target.tagName).toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return false;
  if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
    e.preventDefault();
    activePdfNav.goDelta(-1);
    return true;
  }
  if (e.key === 'ArrowRight' || e.key === 'PageDown') {
    e.preventDefault();
    activePdfNav.goDelta(1);
    return true;
  }
  return false;
}

function makePdfButton(label, className) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = className;
  btn.textContent = label;
  return btn;
}

function buildPdfMetaBar(info) {
  const bar = document.createElement('div');
  bar.className = 'ql-pdf-info';
  const fields = [
    ['Title', '标题'],
    ['Author', '作者'],
    ['Subject', '主题'],
    ['Creator', '创建者'],
  ];
  let count = 0;
  for (const [key, label] of fields) {
    const val = info && typeof info[key] === 'string' ? info[key].trim() : '';
    if (!val) continue;
    const item = document.createElement('span');
    item.className = 'ql-pdf-info-item';
    const keyEl = document.createElement('span');
    keyEl.className = 'ql-pdf-info-key';
    keyEl.textContent = label;
    const valEl = document.createElement('span');
    valEl.className = 'ql-pdf-info-value';
    valEl.textContent = val;
    item.appendChild(keyEl);
    item.appendChild(valEl);
    bar.appendChild(item);
    count += 1;
  }
  return count > 0 ? bar : null;
}

function renderPdfQuickLook(item, pdf, meta) {
  const data = pdf && typeof pdf === 'object' ? pdf : {};
  const metaObj = meta && typeof meta === 'object' ? meta : item;
  const filePath = data.path || (metaObj && metaObj.path) || (item && item.path) || '';

  setQuickLookHeader(
    (metaObj && metaObj.name) || (item && item.name) || filePath || 'PDF 预览',
    data.version ? 'PDF ' + data.version : 'PDF'
  );

  const metaParts = [];
  if (typeof data.pageCount === 'number' && data.pageCount > 0) metaParts.push(`${data.pageCount} 页`);
  const sizeVal = metaObj && typeof metaObj.size === 'number' ? metaObj.size : null;
  if (sizeVal !== null) metaParts.push(formatSize(sizeVal));
  const mtimeVal = metaObj && (metaObj.mtimeMs || metaObj.mtime);
  if (mtimeVal) metaParts.push(`修改于 ${formatFullTime(mtimeVal)}`);
  if (data.encrypted) metaParts.push('已加密');
  if (data.remote) metaParts.push('远程文件');
  renderQuickLookMeta({ path: filePath }, metaParts, { dotPrefix: false, standardMeta: false });

  const view = document.createElement('div');
  view.className = 'ql-pdf-view ql-content-enter';

  const canPage = Boolean(data.canRenderPages) && !data.encrypted;
  let totalPages = typeof data.pageCount === 'number' && data.pageCount > 0 ? data.pageCount : null;
  let currentPage = 0;
  let zoomed = false;
  let mode = canPage ? 'page' : 'text';
  const pageCache = new Map();

  const toolbar = document.createElement('div');
  toolbar.className = 'ql-pdf-toolbar';

  const modeGroup = document.createElement('div');
  modeGroup.className = 'ql-pdf-mode-group';
  const modeIndicator = canPage ? document.createElement('span') : null;
  if (modeIndicator) {
    modeIndicator.className = 'ql-pdf-mode-indicator';
    modeIndicator.setAttribute('aria-hidden', 'true');
  }
  const tabPage = canPage ? makePdfButton('页面视图', 'ql-pdf-tab') : null;
  const tabText = canPage ? makePdfButton('提取文本', 'ql-pdf-tab') : null;
  if (tabPage && tabText) {
    if (modeIndicator) modeGroup.appendChild(modeIndicator);
    modeGroup.appendChild(tabPage);
    modeGroup.appendChild(tabText);
    toolbar.appendChild(modeGroup);
  }

  const pager = document.createElement('div');
  pager.className = 'ql-pdf-pager';
  const btnPrev = makePdfButton('上一页', 'pill-btn');
  const pageInput = document.createElement('input');
  pageInput.type = 'number';
  pageInput.className = 'ql-pdf-page-input';
  pageInput.min = '1';
  pageInput.setAttribute('aria-label', '页码');
  pageInput.value = '1';
  const pageTotal = document.createElement('span');
  pageTotal.className = 'ql-pdf-page-total';
  pageTotal.textContent = totalPages ? `/ ${totalPages} 页` : '/ ? 页';
  const btnNext = makePdfButton('下一页', 'pill-btn');
  const btnZoom = makePdfButton('放大', 'pill-btn');
  pager.appendChild(btnPrev);
  pager.appendChild(pageInput);
  pager.appendChild(pageTotal);
  pager.appendChild(btnNext);
  pager.appendChild(btnZoom);
  toolbar.appendChild(pager);

  const textCopyBtn = makePdfButton('复制文本', 'pill-btn ql-pdf-copy');
  textCopyBtn.dataset.iconStart = 'copy';
  toolbar.appendChild(textCopyBtn);

  const infoBar = buildPdfMetaBar(data.info);
  const stage = document.createElement('div');
  stage.className = 'ql-pdf-stage';

  view.appendChild(toolbar);
  if (infoBar) view.appendChild(infoBar);
  view.appendChild(stage);

  const syncModeIndicator = (immediate = false) => {
    if (!modeIndicator || !tabPage || !tabText) return;
    positionSlidingIndicator(modeGroup, modeIndicator, mode === 'page' ? tabPage : tabText, {
      mode: 'translate',
      immediate,
    });
  };

  const syncToolbar = ({ immediateIndicator = false } = {}) => {
    if (tabPage) tabPage.classList.toggle('active', mode === 'page');
    if (tabText) tabText.classList.toggle('active', mode === 'text');
    pager.style.display = mode === 'page' ? 'flex' : 'none';
    textCopyBtn.style.display = mode === 'text' && data.hasText ? 'inline-flex' : 'none';
    btnPrev.disabled = currentPage <= 0;
    btnNext.disabled = Boolean(totalPages) && currentPage >= totalPages - 1;
    pageInput.value = String(currentPage + 1);
    pageTotal.textContent = totalPages ? `/ ${totalPages} 页` : '/ ? 页';
    syncModeIndicator(immediateIndicator);
  };

  const applyZoom = () => {
    if (activePdfZoomPan) {
      activePdfZoomPan.setZoom(zoomed ? 1.65 : 1);
      return;
    }
    for (const img of stage.querySelectorAll('.ql-pdf-page-img')) {
      img.classList.toggle('is-zoomed', zoomed);
    }
    btnZoom.textContent = zoomed ? '适应' : '放大';
  };

  function showPdfTextMode(navDir = 'none') {
    pdfPageReqSeq += 1;
    activePdfNav = null;
    cleanupPdfZoomPan();
    stage.replaceChildren();
    if (data.encrypted) {
      setEmptyMessage(stage, '该 PDF 受密码保护，请使用系统默认程序打开', 'ql-placeholder');
      return;
    }
    if (data.hasText) {
      appendCodePreview(stage, data.text || '', {
        truncNote: data.textTruncated || data.partialRead
          ? '文本较长，已截断显示（可使用系统默认程序查看完整内容）'
          : '',
      });
      if (navDir !== 'none' && window.WinExplorerMotion) {
        window.WinExplorerMotion.animateDirectionalEnter(stage, navDir, {
          distance: 10,
          duration: window.WinExplorerMotion.MOTION_DURATIONS.enterFast,
        });
      }
      return;
    }
    if (data.textUnreadable) {
      setEmptyMessage(stage, '该 PDF 使用了未嵌入 Unicode 映射的字体，无法直接提取可读文本，请使用页面视图或系统默认程序查看', 'ql-placeholder');
      return;
    }
    setEmptyMessage(stage, '未在该 PDF 中检测到可提取文本层（可能是扫描图片版），请使用页面视图或系统默认程序查看', 'ql-placeholder');
  }

  function cachePage(pageIndex, dataUrl) {
    if (pageCache.has(pageIndex)) pageCache.delete(pageIndex);
    while (pageCache.size >= 12) {
      const oldest = pageCache.keys().next().value;
      pageCache.delete(oldest);
    }
    pageCache.set(pageIndex, dataUrl);
  }

  function renderPageImage(dataUrl, navDir = 'none') {
    cleanupPdfZoomPan();
    stage.replaceChildren();
    const { img, controller } = mountZoomableImage(stage, {
      src: dataUrl,
      alt: `第 ${currentPage + 1} 页`,
      wrapClass: 'ql-pdf-page-wrap',
      imgClass: 'ql-pdf-page-img',
      zoomOpts: {
        maxScale: 3.5,
        toggleScale: 1.65,
        onScaleChange: ({ zoomed: nextZoomed }) => {
          zoomed = Boolean(nextZoomed);
          btnZoom.textContent = zoomed ? '适应' : '放大';
        },
      },
    });
    img.classList.toggle('is-zoomed', zoomed);
    activePdfZoomPan = controller;
    if (activePdfZoomPan) {
      if (zoomed) activePdfZoomPan.setZoom(1.65, { immediate: true });
    } else {
      img.addEventListener('click', () => {
        zoomed = !zoomed;
        applyZoom();
      });
    }

    if (navDir !== 'none' && window.WinExplorerMotion) {
      window.WinExplorerMotion.animateDirectionalEnter(stage, navDir, {
        distance: 10,
        duration: window.WinExplorerMotion.MOTION_DURATIONS.enterFast,
      });
    }
  }

  function renderPdfPageMode(navDir = 'none') {
    const seq = ++pdfPageReqSeq;
    activePdfNav = {
      goDelta(delta) {
        const next = currentPage + delta;
        if (next < 0) return;
        if (totalPages && next > totalPages - 1) return;
        currentPage = next;
        renderPdfPageMode(delta > 0 ? 'forward' : 'back');
      },
    };
    const cached = pageCache.get(currentPage);
    if (cached) {
      renderPageImage(cached, navDir);
      syncToolbar();
      return;
    }
    cleanupPdfZoomPan();
    const focusInStage = Boolean(
      document.activeElement &&
      typeof stage.contains === 'function' &&
      stage.contains(document.activeElement)
    );
    stage.replaceChildren();
    setEmptyMessage(stage, '正在渲染页面…', 'ql-placeholder');
    if ((focusInStage || isFocusLost()) && el.quickLookDialog.open) {
      focusIfAvailable(el.quickLookDialog);
    }
    syncToolbar();
    rpc.callServerTool(
      'render_pdf_page',
      {
        path: filePath,
        pageIndex: currentPage,
        maxDim: 1400,
      },
      { timeoutMs: 30000 }
    )
      .then((res) => {
        if (seq !== pdfPageReqSeq || state.quickLookItem !== item || mode !== 'page') return;
        const page = res && res.structuredContent ? res.structuredContent.page : null;
        const dataUrl = page && page.dataUrl;
        if (!dataUrl) {
          syncToolbar();
          showPageError((res && res.content && res.content[0] && res.content[0].text) || '无法渲染该 PDF 页面');
          return;
        }
        if (typeof page.pageCount === 'number' && page.pageCount > 0) totalPages = page.pageCount;
        if (typeof page.pageIndex === 'number') currentPage = page.pageIndex;
        cachePage(currentPage, dataUrl);
        syncToolbar();
        renderPageImage(dataUrl, navDir === 'none' ? 'fade' : navDir);
      })
      .catch((err) => {
        if (seq !== pdfPageReqSeq || state.quickLookItem !== item || mode !== 'page') return;
        syncToolbar();
        showPageError(`页面渲染失败：${err && err.message ? err.message : '未知错误'}`);
      });
  }

  function showPageError(message) {
    cleanupPdfZoomPan();
    const focusInStage = Boolean(
      document.activeElement &&
      typeof stage.contains === 'function' &&
      stage.contains(document.activeElement)
    );
    stage.replaceChildren();
    const errActions = [
      {
        label: '重试本页',
        className: 'pill-btn',
        onClick: () => renderPdfPageMode('none'),
      },
    ];
    if (data.hasText) {
      errActions.push({
        label: '切换到提取文本',
        className: 'pill-btn',
        onClick: () => {
          mode = 'text';
          syncToolbar();
          renderCurrentMode('tab-right');
        },
      });
    }
    setEmptyMessage(stage, message, 'ql-placeholder', errActions, { icon: 'warn' });
    if ((focusInStage || isFocusLost()) && el.quickLookDialog.open) {
      focusIfAvailable(el.quickLookDialog);
    }
  }

  function renderCurrentMode(navDir = 'none') {
    if (mode === 'page') renderPdfPageMode(navDir);
    else showPdfTextMode(navDir);
  }

  const switchMode = (nextMode, navDir) => {
    if (mode === nextMode) return;
    mode = nextMode;
    syncToolbar();
    renderCurrentMode(navDir);
  };
  if (tabPage) tabPage.addEventListener('click', () => switchMode('page', 'tab-left'));
  if (tabText) tabText.addEventListener('click', () => switchMode('text', 'tab-right'));

  btnPrev.addEventListener('click', () => {
    if (currentPage <= 0) return;
    currentPage -= 1;
    renderPdfPageMode('back');
  });
  btnNext.addEventListener('click', () => {
    if (totalPages && currentPage >= totalPages - 1) return;
    currentPage += 1;
    renderPdfPageMode('forward');
  });
  btnZoom.addEventListener('click', () => {
    if (activePdfZoomPan) {
      activePdfZoomPan.toggleZoom();
      return;
    }
    zoomed = !zoomed;
    applyZoom();
  });
  const jumpToPage = () => {
    const raw = Number.parseInt(String(pageInput.value || ''), 10);
    if (!Number.isFinite(raw)) {
      pageInput.value = String(currentPage + 1);
      return;
    }
    let next = raw - 1;
    if (next < 0) next = 0;
    if (totalPages && next > totalPages - 1) next = totalPages - 1;
    pageInput.value = String(next + 1);
    if (next === currentPage) return;
    const dir = next > currentPage ? 'forward' : 'back';
    currentPage = next;
    renderPdfPageMode(dir);
  };
  pageInput.addEventListener('change', jumpToPage);
  pageInput.addEventListener('keydown', (e) => {
    if (isImeComposing(e)) return;
    if (e.key !== 'Enter') return;
    e.preventDefault();
    jumpToPage();
  });
  textCopyBtn.addEventListener('click', async () => {
    const ok = await actions.copyText(String(data.text || ''), '已复制 PDF 文本');
    if (ok) flashButtonCopied(textCopyBtn);
  });

  syncToolbar({ immediateIndicator: true });
  renderCurrentMode('none');
  el.qlBody.replaceChildren(view);
  consumeQuickLookDirEnter(view);
  scheduleRaf(() => syncModeIndicator(true));
}
