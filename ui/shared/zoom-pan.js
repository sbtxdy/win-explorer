// Desktop-first Direct Manipulation Zoom & Pan Surface (CSS transitions + 1:1 pointer pan).
// Zero external dependencies; optional reduced-motion check via window.WinExplorerMotion.

function prefersReducedMotion() {
  return Boolean(typeof window !== 'undefined' && window.WinExplorerMotion?.prefersReducedMotion?.());
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function fmt(val, digits) {
  return Number(val.toFixed(digits)) || 0;
}

function safePointerCapture(el, method, ptrId) {
  if (ptrId === null || typeof el[method] !== 'function') return;
  try { el[method](ptrId); } catch { /* Ignore capture errors on synthetic events or sandboxes. */ }
}

function isButtonTarget(e) {
  return Boolean(e && e.target && typeof e.target.closest === 'function' && e.target.closest('button'));
}

function attachZoomPanSurface(viewportEl, contentEl, opts = {}) {
  const {
    minScale = 1, maxScale = 4, toggleScale = 2.2,
    allowClickToggle = true, showHud = false, onChange = null, onScaleChange = null,
  } = opts || {};
  const safeMin = Number.isFinite(minScale) && minScale > 0 ? minScale : 1;
  let currentMax = Number.isFinite(maxScale) && maxScale >= safeMin ? maxScale : Math.max(safeMin, 4);
  const safeToggle = clamp(Number.isFinite(toggleScale) ? toggleScale : 2.2, safeMin, currentMax);

  if (!viewportEl || !contentEl || typeof viewportEl.addEventListener !== 'function') {
    return {
      setZoom() {}, toggleZoom() {}, reset() {}, setMaxScale() {}, destroy() {},
      getState: () => ({ scale: safeMin, tx: 0, ty: 0, zoomed: false }),
    };
  }

  const notifyChange = typeof onChange === 'function' ? onChange : typeof onScaleChange === 'function' ? onScaleChange : null;
  const isZoomed = (s = scale) => s > safeMin + 0.01;
  let scale = safeMin, tx = 0, ty = 0;
  let dragging = false, dragMoved = false, dragPointerId = null, pointerCaptured = false;
  let dragStartX = 0, dragStartY = 0, dragOriginTx = 0, dragOriginTy = 0;
  let suppressClick = false, suppressClickTimer = null, lastDblClickEvent = null, destroyed = false;
  let lastContentClickAt = 0, lastContentClickX = NaN, lastContentClickY = NaN, lastMultiClickAt = 0;
  const DBLCLICK_GUARD_MS = 800;

  viewportEl.classList.add('zoom-pan-viewport');
  contentEl.classList.add('zoom-pan-content');

  let hudBtn = null;
  if (showHud && typeof document !== 'undefined' && typeof document.createElement === 'function' && typeof viewportEl.appendChild === 'function') {
    hudBtn = document.createElement('button');
    hudBtn.type = 'button';
    hudBtn.className = 'zoom-hud';
    hudBtn.tabIndex = -1;
    hudBtn.inert = true;
    hudBtn.setAttribute('aria-hidden', 'true');
    hudBtn.setAttribute('aria-label', '复位缩放为 100%');
    hudBtn.title = '点击或按 0 恢复 100%';
    hudBtn.textContent = `${Math.round(safeMin * 100)}% · 复位`;
    hudBtn.addEventListener('click', (e) => {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      reset();
    });
    viewportEl.appendChild(hudBtn);
  }

  function getBounds(s = scale) {
    const rect = typeof viewportEl.getBoundingClientRect === 'function' ? viewportEl.getBoundingClientRect() : null;
    const vpW = viewportEl.clientWidth || (rect && rect.width) || 0;
    const vpH = viewportEl.clientHeight || (rect && rect.height) || 0;
    if (vpW <= 0 || vpH <= 0) return { maxTx: 0, maxTy: 0 };
    const baseW = contentEl.offsetWidth || vpW;
    const baseH = contentEl.offsetHeight || vpH;
    return { maxTx: Math.max(0, (baseW * s - vpW) * 0.5), maxTy: Math.max(0, (baseH * s - vpH) * 0.5) };
  }

  function computeAnchoredTranslation(nextScale, anchor) {
    const { maxTx, maxTy } = getBounds(nextScale);
    const ratio = nextScale / (scale > 0 ? scale : safeMin);
    const vpRect = anchor && Number.isFinite(anchor.clientX) && Number.isFinite(anchor.clientY) &&
      typeof viewportEl.getBoundingClientRect === 'function' ? viewportEl.getBoundingClientRect() : null;
    if (!vpRect || (!vpRect.width && !vpRect.height)) {
      return { x: clamp(tx * ratio, -maxTx, maxTx), y: clamp(ty * ratio, -maxTy, maxTy) };
    }
    const ox = anchor.clientX - (vpRect.left + vpRect.width * 0.5);
    const oy = anchor.clientY - (vpRect.top + vpRect.height * 0.5);
    return {
      x: clamp(ox - (ox - tx) * ratio, -maxTx, maxTx),
      y: clamp(oy - (oy - ty) * ratio, -maxTy, maxTy),
    };
  }

  function updateHud(zoomed) {
    if (!hudBtn) return;
    const pct = Math.round(scale * 100);
    hudBtn.textContent = `${pct}% · 复位`;
    if (!zoomed && typeof document !== 'undefined' && document.activeElement === hudBtn) {
      const focusHost = (typeof viewportEl.closest === 'function' && viewportEl.closest('dialog, [tabindex]')) || viewportEl;
      if (focusHost && focusHost !== hudBtn && typeof focusHost.focus === 'function') focusHost.focus({ preventScroll: true });
      if (document.activeElement === hudBtn && typeof hudBtn.blur === 'function') hudBtn.blur();
    }
    hudBtn.inert = !zoomed;
    hudBtn.tabIndex = zoomed ? 0 : -1;
    hudBtn.setAttribute('aria-hidden', String(!zoomed));
    hudBtn.setAttribute('aria-label', `当前缩放 ${pct}%，点击复位为 100%`);
  }

  function applyTransform({ immediate = false } = {}) {
    const zoomed = isZoomed(scale);
    if (contentEl.style) {
      const skip = Boolean(immediate || prefersReducedMotion());
      if (skip) contentEl.style.transition = 'none';
      contentEl.style.transform = `translate3d(${fmt(tx, 2)}px, ${fmt(ty, 2)}px, 0) scale(${fmt(scale, 4)})`;
      if (skip) {
        void contentEl.offsetWidth;
        contentEl.style.transition = '';
      }
    }
    viewportEl.classList.toggle('is-zoomed', zoomed);
    viewportEl.classList.toggle('is-dragging', dragging && dragMoved);
    contentEl.classList.toggle('is-zoomed', zoomed);
    updateHud(zoomed);
    if (notifyChange) notifyChange({ scale, tx, ty, zoomed });
  }

  function clearDragState() {
    if (pointerCaptured) {
      safePointerCapture(viewportEl, 'releasePointerCapture', dragPointerId);
      pointerCaptured = false;
    }
    dragging = false;
    dragMoved = false;
    dragPointerId = null;
  }

  function setZoom(nextScale, zoomOpts = {}) {
    if (destroyed) return;
    const { anchor = null, immediate = false } = zoomOpts || {};
    const raw = Number(nextScale);
    if (!Number.isFinite(raw)) return;
    const clamped = clamp(raw, safeMin, currentMax);
    const nextPos = clamped <= safeMin + 0.001 ? { x: 0, y: 0 } : computeAnchoredTranslation(clamped, anchor);
    clearDragState();
    scale = clamped;
    tx = nextPos.x;
    ty = nextPos.y;
    applyTransform({ immediate });
  }

  function setMaxScale(nextMax) {
    if (destroyed) return;
    if (typeof nextMax !== 'number' || !Number.isFinite(nextMax) || nextMax < safeMin) return;
    currentMax = nextMax;
    if (scale > currentMax) {
      setZoom(currentMax, { immediate: true });
    }
  }

  function toggleZoom(anchor = null) {
    if (destroyed) return;
    setZoom(isZoomed(scale) ? safeMin : safeToggle, { anchor });
  }

  function reset(immediate = false) {
    setZoom(safeMin, { immediate: Boolean(immediate) });
  }

  const onPointerDown = (e) => {
    if (destroyed || !e || (typeof e.button === 'number' && e.button !== 0) || isButtonTarget(e) || !isZoomed(scale)) return;
    dragging = true;
    dragMoved = false;
    dragPointerId = typeof e.pointerId === 'number' ? e.pointerId : null;
    dragStartX = Number(e.clientX) || 0;
    dragStartY = Number(e.clientY) || 0;
    dragOriginTx = tx;
    dragOriginTy = ty;
    // Defer setPointerCapture until movement exceeds the 4px drag threshold so clicks stay targeted on contentEl.
  };

  const onPointerMove = (e) => {
    if (!dragging || !e) return;
    const ptrId = typeof e.pointerId === 'number' ? e.pointerId : null;
    if (dragPointerId !== null && ptrId !== null && ptrId !== dragPointerId) return;
    const dx = (Number(e.clientX) || 0) - dragStartX;
    const dy = (Number(e.clientY) || 0) - dragStartY;
    if (!dragMoved && Math.hypot(dx, dy) > 4) {
      dragMoved = true;
      if (dragPointerId !== null) {
        safePointerCapture(viewportEl, 'setPointerCapture', dragPointerId);
        pointerCaptured = true;
      }
      viewportEl.classList.add('is-dragging');
    }
    if (!dragMoved) return;
    const { maxTx, maxTy } = getBounds(scale);
    tx = clamp(dragOriginTx + dx, -maxTx, maxTx);
    ty = clamp(dragOriginTy + dy, -maxTy, maxTy);
    applyTransform();
  };

  const onPointerUp = (e) => {
    if (!dragging) return;
    const ptrId = e && typeof e.pointerId === 'number' ? e.pointerId : null;
    if (dragPointerId !== null && ptrId !== null && ptrId !== dragPointerId) return;
    const wasMoved = dragMoved;
    clearDragState();
    viewportEl.classList.remove('is-dragging');
    if (wasMoved) {
      suppressClick = true;
      clearTimeout(suppressClickTimer);
      suppressClickTimer = setTimeout(() => { suppressClick = false; suppressClickTimer = null; }, 0);
    }
  };

  const onWheel = (e) => {
    if (destroyed || !e) return;
    const deltaY = Number(e.deltaY);
    if (!Number.isFinite(deltaY) || deltaY === 0) return;
    if (typeof e.preventDefault === 'function') e.preventDefault();
    setZoom(scale * Math.exp(-deltaY * 0.0022), {
      anchor: { clientX: e.clientX, clientY: e.clientY },
      immediate: Boolean(e.ctrlKey),
    });
  };

  const onClick = (e) => {
    if (destroyed) return;
    if (suppressClick) {
      suppressClick = false;
      clearTimeout(suppressClickTimer);
      suppressClickTimer = null;
      return;
    }
    if (!allowClickToggle || isButtonTarget(e)) return;
    // Ignore the 2nd+ click of a browser double/triple-click so it doesn't compete with click #1 + dblclick.
    if (e && typeof e.detail === 'number' && e.detail > 1) {
      lastMultiClickAt = Date.now();
      return;
    }
    if (e && e.detail === 1) {
      lastContentClickAt = Date.now();
      lastContentClickX = Number.isFinite(e.clientX) ? e.clientX : NaN;
      lastContentClickY = Number.isFinite(e.clientY) ? e.clientY : NaN;
      lastMultiClickAt = 0;
    }
    toggleZoom(e ? { clientX: e.clientX, clientY: e.clientY } : null);
  };

  const onDblClick = (e) => {
    if (destroyed || (e && e === lastDblClickEvent) || isButtonTarget(e)) return;
    lastDblClickEvent = e || null;
    if (allowClickToggle) {
      const now = Date.now();
      const isMultiDetail = Boolean(e && typeof e.detail === 'number' && e.detail >= 2);
      if (lastMultiClickAt > 0 && now - lastMultiClickAt <= DBLCLICK_GUARD_MS) {
        lastMultiClickAt = 0;
        return;
      }
      if (isMultiDetail && lastContentClickAt > 0 && now - lastContentClickAt <= DBLCLICK_GUARD_MS) {
        const isNearLastClick =
          !Number.isFinite(e?.clientX) ||
          !Number.isFinite(e?.clientY) ||
          !Number.isFinite(lastContentClickX) ||
          !Number.isFinite(lastContentClickY) ||
          Math.hypot(e.clientX - lastContentClickX, e.clientY - lastContentClickY) <= 12;
        if (isNearLastClick) return;
      }
    }
    toggleZoom(e ? { clientX: e.clientX, clientY: e.clientY } : null);
  };

  const onDragStart = (e) => { if (e && typeof e.preventDefault === 'function') e.preventDefault(); };

  const vpListeners = [
    ['pointerdown', onPointerDown], ['pointermove', onPointerMove],
    ['pointerup', onPointerUp], ['pointercancel', onPointerUp],
    ['wheel', onWheel, { passive: false }], ['dblclick', onDblClick],
  ];
  const contentListeners = [['click', onClick], ['dblclick', onDblClick], ['dragstart', onDragStart]];
  for (const [type, fn, opt] of vpListeners) viewportEl.addEventListener(type, fn, opt);
  if (typeof contentEl.addEventListener === 'function') {
    for (const [type, fn] of contentListeners) contentEl.addEventListener(type, fn);
  }

  return {
    setZoom,
    toggleZoom,
    reset,
    setMaxScale,
    getState: () => ({ scale, tx, ty, zoomed: isZoomed(scale) }),
    destroy() {
      if (destroyed) return;
      destroyed = true;
      clearTimeout(suppressClickTimer);
      suppressClickTimer = null;
      suppressClick = false;
      clearDragState();
      lastDblClickEvent = null;
      lastContentClickAt = 0;
      lastContentClickX = NaN;
      lastContentClickY = NaN;
      lastMultiClickAt = 0;
      if (typeof viewportEl.removeEventListener === 'function') {
        for (const [type, fn] of vpListeners) viewportEl.removeEventListener(type, fn);
      }
      if (typeof contentEl.removeEventListener === 'function') {
        for (const [type, fn] of contentListeners) contentEl.removeEventListener(type, fn);
      }
      viewportEl.classList.remove('zoom-pan-viewport', 'is-zoomed', 'is-dragging');
      contentEl.classList.remove('zoom-pan-content', 'is-zoomed');
      if (hudBtn && typeof hudBtn.remove === 'function') hudBtn.remove();
      hudBtn = null;
      if (contentEl.style) {
        contentEl.style.transform = '';
        contentEl.style.transition = '';
      }
    },
  };
}

window.WinExplorerZoomPan = {
  attachZoomPanSurface,
};
