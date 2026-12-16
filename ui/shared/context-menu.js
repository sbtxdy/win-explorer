const activeScrollMenuWatchers = new Set();
let pendingAnchoredScrollContainers = null;

function createContextMenu({
  menuEl,
  scrollContainer,
  rowSelector,
  onExpandHeight = null,
  onClose = null,
  getMaxHeight = null,
  onTeardown = null,
}) {
  let menuOpen = false;
  let menuFocusIdx = -1;
  let returnFocusEl = null;
  let closeCleanupSeq = 0;
  let cancelCloseWait = null;
  let hasExpandedHeight = false;
  let lastExpandedH = 0;
  let pendingCloseNotify = false;
  let destroyed = false;
  let suppressScrollClose = false;
  let suppressScrollTop = 0;
  let suppressScrollLeft = 0;
  let suppressScrollRafId = 0;
  let suppressScrollTimerId = 0;
  const listenerController = typeof AbortController === 'function' ? new AbortController() : null;
  const listenerSignal = listenerController ? listenerController.signal : undefined;
  const detachListeners = [];
  const scrollWatcher = scrollContainer
    ? { scrollContainer, watchingSyncScroll: false, syncScrollSeen: false }
    : null;
  if (scrollWatcher) {
    activeScrollMenuWatchers.add(scrollWatcher);
  }

  function clearScrollCloseSuppression() {
    suppressScrollClose = false;
    const caf = typeof cancelAnimationFrame === 'function'
      ? cancelAnimationFrame
      : (typeof window.cancelAnimationFrame === 'function' ? window.cancelAnimationFrame.bind(window) : null);
    if (suppressScrollRafId && caf) {
      caf(suppressScrollRafId);
    }
    suppressScrollRafId = 0;
    if (suppressScrollTimerId && typeof clearTimeout === 'function') {
      clearTimeout(suppressScrollTimerId);
    }
    suppressScrollTimerId = 0;
  }

  function armScrollCloseSuppression() {
    if (!scrollContainer) return;
    clearScrollCloseSuppression();
    suppressScrollClose = true;
    suppressScrollTop = scrollContainer.scrollTop || 0;
    suppressScrollLeft = scrollContainer.scrollLeft || 0;
    const raf = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame
      : (typeof window.requestAnimationFrame === 'function' ? window.requestAnimationFrame.bind(window) : null);
    if (raf) {
      suppressScrollRafId = raf(() => {
        suppressScrollRafId = 0;
        clearScrollCloseSuppression();
      });
    } else if (typeof setTimeout === 'function') {
      suppressScrollTimerId = setTimeout(() => {
        suppressScrollTimerId = 0;
        clearScrollCloseSuppression();
      }, 100);
    }
  }

  function bindListener(target, type, handler, capture = false) {
    if (!target || typeof target.addEventListener !== 'function') return;
    const options = listenerSignal
      ? (capture ? { capture: true, signal: listenerSignal } : { signal: listenerSignal })
      : capture;
    target.addEventListener(type, handler, options);
    detachListeners.push(() => {
      if (typeof target.removeEventListener === 'function') {
        target.removeEventListener(type, handler, capture);
      }
    });
  }

  function isPopoverOpen() {
    return Boolean(menuEl && typeof menuEl.matches === 'function' && menuEl.matches(':popover-open'));
  }

  function showPopoverSafe() {
    if (!menuEl || typeof menuEl.showPopover !== 'function') return;
    try {
      if (!isPopoverOpen()) menuEl.showPopover();
    } catch {
      // Fall back to .ctx-menu.open styling when Popover API is unavailable or blocked.
    }
  }

  function hidePopoverSafe() {
    if (!menuEl || typeof menuEl.hidePopover !== 'function') return;
    try {
      if (typeof menuEl.matches !== 'function' || menuEl.matches(':popover-open')) {
        menuEl.hidePopover();
      }
    } catch {
      // Ignore already-closed or unsupported popover errors.
    }
  }

  if (menuEl) {
    if (typeof menuEl.setAttribute === 'function') {
      if (typeof menuEl.getAttribute !== 'function' || menuEl.getAttribute('popover') === null) {
        menuEl.setAttribute('popover', 'auto');
      }
      if (typeof menuEl.getAttribute !== 'function' || !menuEl.getAttribute('aria-label')) {
        menuEl.setAttribute('aria-label', '快捷操作菜单');
      }
      menuEl.setAttribute('aria-hidden', 'true');
    }
    menuEl.inert = true;
    menuEl.dataset.liquidGlass = '1';
  }

  function restoreTriggerFocus() {
    const target = returnFocusEl;
    returnFocusEl = null;
    if (
      target &&
      target !== menuEl &&
      target.isConnected !== false &&
      typeof target.focus === 'function'
    ) {
      target.focus({ preventScroll: true });
    }
  }

  function finalizeClosedMenuDom() {
    menuEl.style.left = '';
    menuEl.style.top = '';
    menuEl.style.maxHeight = '';
    menuEl.style.transformOrigin = '';
    menuEl.removeAttribute('data-placement');
    menuEl.replaceChildren();
  }

  function notifyMenuClosed() {
    pendingCloseNotify = false;
    hasExpandedHeight = false;
    lastExpandedH = 0;
    if (onClose) onClose();
  }

  function clearPendingCloseWait() {
    if (typeof cancelCloseWait === 'function') {
      cancelCloseWait();
      cancelCloseWait = null;
    }
  }

  function closeMenu(notifyClose, { restoreFocus = false, immediate = false } = {}) {
    clearScrollCloseSuppression();
    clearPendingCloseWait();
    if (!menuOpen) return;
    menuOpen = false;
    menuFocusIdx = -1;
    const seq = ++closeCleanupSeq;
    if (restoreFocus) restoreTriggerFocus();
    else returnFocusEl = null;
    menuEl.inert = true;
    if (typeof menuEl.setAttribute === 'function') {
      menuEl.setAttribute('aria-hidden', 'true');
    }
    menuEl.classList.remove('open');
    menuEl.classList.remove('kb-focus');
    menuEl.removeAttribute('aria-activedescendant');
    hidePopoverSafe();

    const finalize = () => {
      cancelCloseWait = null;
      finalizeClosedMenuDom();
      if (notifyClose) notifyMenuClosed();
    };
    const motion = window.WinExplorerMotion;
    const hasRunning =
      !immediate &&
      typeof menuEl.getAnimations === 'function' &&
      menuEl.getAnimations().some((a) => a && a.playState !== 'finished');
    if (hasRunning && motion && typeof motion.onExitAnimationsSettled === 'function') {
      if (notifyClose) pendingCloseNotify = true;
      cancelCloseWait = motion.onExitAnimationsSettled(menuEl, {
        maxWaitMs: (motion.MOTION_DURATIONS?.exitFast || 115) + 60,
        isStillValid: () => !menuOpen && seq === closeCleanupSeq && !destroyed,
        onSettled: finalize,
      });
    } else {
      finalize();
    }
  }

  function close() {
    closeMenu(true);
  }

  function updateFocus(nextIdx, { keyboard = true, scroll = true } = {}) {
    const btns = Array.from(menuEl.querySelectorAll('.ctx-menuitem'));
    if (!btns.length) return;
    const clamped = ((nextIdx % btns.length) + btns.length) % btns.length;
    menuFocusIdx = clamped;
    menuEl.classList.toggle('kb-focus', Boolean(keyboard));
    btns.forEach((b, i) => b.classList.toggle('active', i === clamped));
    const activeBtn = btns[clamped];
    if (activeBtn.id) {
      menuEl.setAttribute('aria-activedescendant', activeBtn.id);
    }
    if (scroll && typeof activeBtn.scrollIntoView === 'function') {
      activeBtn.scrollIntoView({ block: 'nearest' });
    }
  }

  function open(clientX, clientY, entries, { focusFirst = false } = {}) {
    if (destroyed) return;
    if (!entries || !entries.length) {
      close();
      return;
    }
    const prevTrigger = menuOpen
      ? returnFocusEl
      : (document.activeElement && document.activeElement !== menuEl ? document.activeElement : null);
    closeCleanupSeq += 1;
    clearPendingCloseWait();
    pendingCloseNotify = false;
    closeMenu(false, { immediate: true });
    returnFocusEl = prevTrigger;

    menuEl.replaceChildren();
    menuEl.removeAttribute('aria-activedescendant');
    const idPrefix = menuEl.id || 'ctx-menu';
    let itemSeq = 0;
    for (const entry of entries) {
      if (entry.type === 'sep') {
        const sep = document.createElement('div');
        sep.className = 'ctx-sep';
        sep.setAttribute('role', 'separator');
        menuEl.appendChild(sep);
        continue;
      }
      if (entry.type === 'bar' && Array.isArray(entry.items) && entry.items.length > 0) {
        const bar = document.createElement('div');
        bar.className = 'ctx-bar';
        bar.setAttribute('role', 'group');
        for (const act of entry.items) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.id = `${idPrefix}-item-${itemSeq++}`;
          btn.className = 'ctx-bar-btn ctx-menuitem' + (act.tone ? ` ${act.tone}` : '');
          btn.setAttribute('role', 'menuitem');
          btn.setAttribute('tabindex', '-1');
          if (act.icon) {
            const ico = document.createElement('span');
            ico.className = 'ui-icon ctx-bar-ico';
            ico.dataset.icon = act.icon;
            ico.setAttribute('aria-hidden', 'true');
            btn.appendChild(ico);
            const lbl = document.createElement('span');
            lbl.textContent = act.label;
            btn.appendChild(lbl);
          } else {
            btn.textContent = act.label;
          }
          if (act.title) btn.title = act.title;
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (!menuOpen) return;
            closeMenu(true, { restoreFocus: true, immediate: true });
            act.action();
          });
          bar.appendChild(btn);
        }
        menuEl.appendChild(bar);
        continue;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = `${idPrefix}-item-${itemSeq++}`;
      btn.className = 'ctx-item ctx-menuitem' + (entry.tone ? ` ${entry.tone}` : '');
      btn.setAttribute('role', 'menuitem');
      btn.setAttribute('tabindex', '-1');

      const main = document.createElement('span');
      main.className = 'ctx-item-main';
      if (entry.icon) {
        const ico = document.createElement('span');
        ico.className = 'ui-icon ctx-item-ico';
        ico.dataset.icon = entry.icon;
        ico.setAttribute('aria-hidden', 'true');
        main.appendChild(ico);
      }
      const lbl = document.createElement('span');
      lbl.textContent = entry.label;
      main.appendChild(lbl);
      btn.appendChild(main);

      if (entry.hint) {
        const hint = document.createElement('span');
        hint.className = 'ctx-item-hint';
        hint.textContent = entry.hint;
        btn.appendChild(hint);
      }

      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!menuOpen) return;
        closeMenu(true, { restoreFocus: true, immediate: true });
        entry.action();
      });
      menuEl.appendChild(btn);
    }

    menuEl.style.transition = 'none';
    menuEl.style.visibility = 'hidden';
    menuEl.style.display = 'block';
    menuEl.style.transform = 'none';
    menuEl.style.left = '0px';
    menuEl.style.top = '0px';
    menuEl.style.maxHeight = 'none';
    menuEl.inert = false;
    if (typeof menuEl.setAttribute === 'function') {
      menuEl.setAttribute('aria-hidden', 'false');
    }
    menuOpen = true;
    menuFocusIdx = -1;

    const rect = menuEl.getBoundingClientRect();
    const menuW = Math.ceil(Math.max(menuEl.offsetWidth || 0, rect.width || 0)) || 216;
    const naturalH = Math.ceil(Math.max(menuEl.offsetHeight || 0, rect.height || 0)) || 180;
    const viewW = document.documentElement.clientWidth || window.innerWidth || 400;
    const initialViewH = window.innerHeight || document.documentElement.clientHeight || 300;
    let viewH = initialViewH;

    let expandedByMenu = false;
    if (onExpandHeight) {
      const cap = typeof getMaxHeight === 'function' ? getMaxHeight() : 800;
      const neededH = Math.min(cap, Math.ceil(naturalH) + 16);
      if (viewH < naturalH + 12) {
        if (neededH > viewH) {
          const expanded = onExpandHeight(neededH);
          if (typeof expanded === 'number' && expanded > viewH) {
            viewH = expanded;
            expandedByMenu = true;
            hasExpandedHeight = true;
            lastExpandedH = expanded;
          }
        }
      } else if (hasExpandedHeight) {
        if (initialViewH > lastExpandedH) {
          notifyMenuClosed();
        } else if (neededH < lastExpandedH) {
          const expanded = onExpandHeight(neededH);
          if (typeof expanded === 'number' && expanded > 0) {
            viewH = Math.min(viewH, expanded);
            lastExpandedH = expanded;
            expandedByMenu = true;
          }
        }
      }
    }

    const maxMenuH = Math.max(60, viewH - 12);
    const menuH = Math.min(naturalH, maxMenuH);

    const left = Math.max(6, Math.min(clientX, viewW - menuW - 8));
    let top = Math.max(6, clientY);
    let flippedUp = false;
    if (top + menuH + 6 > viewH) {
      if (clientY - menuH - 6 >= 6) {
        top = clientY - menuH;
        flippedUp = true;
      } else {
        top = Math.max(6, viewH - menuH - 6);
        flippedUp = clientY > top + menuH * 0.5;
      }
    }
    top = Math.min(top, Math.max(6, viewH - menuH - 6));
    if (viewH > initialViewH) {
      top = Math.min(top, Math.max(6, initialViewH - 60));
    }

    const topPx = Math.max(6, Math.round(top));
    const leftPx = Math.round(left);
    const originX = Math.max(8, Math.min(menuW - 8, Math.round(clientX - leftPx)));
    const originY = flippedUp ? 'bottom' : 'top';
    menuEl.setAttribute('data-placement', flippedUp ? 'top' : 'bottom');
    menuEl.style.transformOrigin = `${originX}px ${originY}`;
    menuEl.style.left = `${leftPx}px`;
    menuEl.style.top = `${topPx}px`;
    menuEl.style.maxHeight = expandedByMenu
      ? `${Math.max(80, Math.min(maxMenuH, naturalH))}px`
      : `calc(100vh - ${topPx + 6}px)`;
    menuEl.style.transform = '';
    menuEl.style.display = '';
    void menuEl.offsetWidth;
    menuEl.style.transition = '';
    menuEl.style.visibility = '';
    menuEl.classList.add('open');
    showPopoverSafe();
    menuEl.focus({ preventScroll: true });
    if (focusFirst) {
      updateFocus(0, { keyboard: true });
    } else {
      menuEl.classList.remove('kb-focus');
    }
    if (scrollContainer && pendingAnchoredScrollContainers && pendingAnchoredScrollContainers.has(scrollContainer)) {
      armScrollCloseSuppression();
    }
  }

  function handleKeydown(e) {
    if (!menuOpen) return false;
    if (e.key === 'Escape') {
      e.preventDefault();
      closeMenu(true, { restoreFocus: true });
      return true;
    }
    if (e.key === 'Tab') {
      closeMenu(true, { restoreFocus: true });
      return true;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
      e.preventDefault();
      updateFocus(menuFocusIdx + 1);
      return true;
    }
    if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
      e.preventDefault();
      updateFocus(menuFocusIdx <= 0 ? -1 : menuFocusIdx - 1);
      return true;
    }
    if (e.key === 'Home') {
      e.preventDefault();
      updateFocus(0);
      return true;
    }
    if (e.key === 'End') {
      e.preventDefault();
      updateFocus(-1);
      return true;
    }
    if ((e.key === 'Enter' || e.key === ' ') && menuFocusIdx >= 0) {
      e.preventDefault();
      const btns = menuEl.querySelectorAll('.ctx-menuitem');
      if (btns[menuFocusIdx]) btns[menuFocusIdx].click();
      return true;
    }
    return true;
  }

  bindListener(menuEl, 'toggle', (e) => {
    if (!e || e.newState !== 'closed') return;
    if (isPopoverOpen()) return;
    if (!menuOpen) return;
    const active = document.activeElement;
    const focusStillInside = Boolean(
      active && (active === menuEl || (typeof menuEl.contains === 'function' && menuEl.contains(active)))
    );
    closeMenu(true, { restoreFocus: focusStillInside });
  });

  bindListener(menuEl, 'pointermove', (e) => {
    if (!menuOpen) return;
    const btn = e.target && typeof e.target.closest === 'function' ? e.target.closest('.ctx-menuitem') : null;
    if (!btn || !menuEl.contains(btn)) return;
    const btns = Array.from(menuEl.querySelectorAll('.ctx-menuitem'));
    const idx = btns.indexOf(btn);
    if (idx >= 0 && (idx !== menuFocusIdx || menuEl.classList.contains('kb-focus'))) {
      updateFocus(idx, { keyboard: false, scroll: false });
    }
  });

  bindListener(document, 'click', (e) => {
    if (menuOpen && !menuEl.contains(e.target)) {
      close();
    }
  }, true);

  bindListener(document, 'contextmenu', (e) => {
    const inRow = e.target && typeof e.target.closest === 'function' ? e.target.closest(rowSelector) : null;
    if (menuOpen && !inRow) {
      close();
    }
  }, true);

  bindListener(window, 'blur', close);
  if (scrollContainer) {
    bindListener(scrollContainer, 'scroll', () => {
      if (scrollWatcher && scrollWatcher.watchingSyncScroll) {
        scrollWatcher.syncScrollSeen = true;
      }
      if (!menuOpen) return;
      if (suppressScrollClose) {
        const curTop = scrollContainer.scrollTop || 0;
        const curLeft = scrollContainer.scrollLeft || 0;
        clearScrollCloseSuppression();
        if (curTop === suppressScrollTop && curLeft === suppressScrollLeft) {
          return;
        }
      }
      close();
    });
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    clearScrollCloseSuppression();
    if (scrollWatcher) {
      activeScrollMenuWatchers.delete(scrollWatcher);
    }
    const shouldNotifyClose = menuOpen || pendingCloseNotify || hasExpandedHeight;
    closeCleanupSeq += 1;
    menuOpen = false;
    menuFocusIdx = -1;
    returnFocusEl = null;
    pendingCloseNotify = false;
    hasExpandedHeight = false;
    lastExpandedH = 0;
    clearPendingCloseWait();
    if (menuEl) {
      menuEl.inert = true;
      if (typeof menuEl.setAttribute === 'function') {
        menuEl.setAttribute('aria-hidden', 'true');
      }
      menuEl.classList.remove('open');
      menuEl.classList.remove('kb-focus');
      menuEl.removeAttribute('aria-activedescendant');
      hidePopoverSafe();
      finalizeClosedMenuDom();
    }
    listenerController?.abort();
    for (const detach of detachListeners) detach();
    detachListeners.length = 0;
    if (shouldNotifyClose && onClose) onClose();
  }

  const registerTeardown =
    typeof onTeardown === 'function'
      ? onTeardown
      : onTeardown && typeof onTeardown.onTeardown === 'function'
        ? onTeardown.onTeardown.bind(onTeardown)
        : null;
  if (registerTeardown) {
    registerTeardown(destroy);
  }

  return {
    open,
    close,
    destroy,
    isOpen: () => menuOpen,
    handleKeydown,
  };
}

function isContextMenuShortcut(e) {
  return Boolean(e && ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu'));
}

function closestShortcutTarget(e, selector) {
  const targetEl = e.target && typeof e.target.closest === 'function' ? e.target : document.activeElement;
  return targetEl && typeof targetEl.closest === 'function' ? targetEl.closest(selector) : null;
}

function openAnchoredMenu(
  anchorEl,
  openFn,
  { offsetX = 8, offsetY = 2, scrollOptions = { block: 'nearest' } } = {}
) {
  if (!anchorEl || typeof openFn !== 'function') return false;
  const snapshots = [];
  if (typeof anchorEl.scrollIntoView === 'function') {
    for (const watcher of activeScrollMenuWatchers) {
      const sc = watcher.scrollContainer;
      if (!sc) continue;
      watcher.watchingSyncScroll = true;
      watcher.syncScrollSeen = false;
      snapshots.push({
        watcher,
        scrollContainer: sc,
        top: sc.scrollTop || 0,
        left: sc.scrollLeft || 0,
      });
    }
    try {
      anchorEl.scrollIntoView(scrollOptions);
    } finally {
      for (const snap of snapshots) {
        snap.watcher.watchingSyncScroll = false;
      }
    }
  }
  const scrolledContainers = new Set();
  for (const snap of snapshots) {
    const curTop = snap.scrollContainer.scrollTop || 0;
    const curLeft = snap.scrollContainer.scrollLeft || 0;
    if ((curTop !== snap.top || curLeft !== snap.left) && !snap.watcher.syncScrollSeen) {
      scrolledContainers.add(snap.scrollContainer);
    }
  }
  const r = anchorEl.getBoundingClientRect();
  const prevPending = pendingAnchoredScrollContainers;
  pendingAnchoredScrollContainers = scrolledContainers.size > 0 ? scrolledContainers : null;
  try {
    openFn(r.left + offsetX, r.bottom + offsetY, { focusFirst: true });
  } finally {
    pendingAnchoredScrollContainers = prevPending;
  }
  return true;
}

window.WinExplorerMenu = {
  createContextMenu,
  isContextMenuShortcut,
  closestShortcutTarget,
  openAnchoredMenu,
};
