function createContextMenu({
  menuEl,
  scrollContainer,
  rowSelector,
  onExpandHeight = null,
  onClose = null,
  getMaxHeight = null,
}) {
  let menuOpen = false;
  let menuFocusIdx = -1;
  let returnFocusEl = null;
  if (menuEl && typeof menuEl.getAttribute === 'function' && !menuEl.getAttribute('aria-label')) {
    menuEl.setAttribute('aria-label', '快捷操作菜单');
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

  function closeMenu(notifyClose, { restoreFocus = false } = {}) {
    if (!menuOpen) return;
    menuOpen = false;
    menuFocusIdx = -1;
    menuEl.classList.remove('open');
    menuEl.classList.remove('kb-focus');
    menuEl.removeAttribute('aria-activedescendant');
    menuEl.style.left = '';
    menuEl.style.top = '';
    menuEl.style.maxHeight = '';
    menuEl.replaceChildren();
    if (restoreFocus) restoreTriggerFocus();
    else returnFocusEl = null;
    if (notifyClose && onClose) onClose();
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
    if (!entries || !entries.length) {
      close();
      return;
    }
    const prevTrigger = menuOpen
      ? returnFocusEl
      : (document.activeElement && document.activeElement !== menuEl ? document.activeElement : null);
    closeMenu(false);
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
            closeMenu(true, { restoreFocus: true });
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
        closeMenu(true, { restoreFocus: true });
        entry.action();
      });
      menuEl.appendChild(btn);
    }

    menuEl.style.visibility = 'hidden';
    menuEl.style.left = '0px';
    menuEl.style.top = '0px';
    menuEl.style.maxHeight = 'none';
    menuEl.classList.add('open');
    menuOpen = true;
    menuFocusIdx = -1;

    const rect = menuEl.getBoundingClientRect();
    const menuW = rect.width || 216;
    const naturalH = rect.height || 180;
    const viewW = document.documentElement.clientWidth || window.innerWidth || 400;
    const initialViewH = window.innerHeight || document.documentElement.clientHeight || 300;
    let viewH = initialViewH;

    if (onExpandHeight && viewH < naturalH + 12) {
      const cap = typeof getMaxHeight === 'function' ? getMaxHeight() : 800;
      const neededH = Math.min(cap, Math.ceil(naturalH) + 16);
      if (neededH > viewH) {
        const expanded = onExpandHeight(neededH);
        if (typeof expanded === 'number' && expanded > viewH) {
          viewH = expanded;
        }
      }
    }

    const maxMenuH = Math.max(60, viewH - 12);
    const menuH = Math.min(naturalH, maxMenuH);

    const left = Math.max(6, Math.min(clientX, viewW - menuW - 8));
    let top = Math.max(6, clientY);
    if (top + menuH + 6 > viewH) {
      if (clientY - menuH - 6 >= 6) {
        top = clientY - menuH;
      } else {
        top = Math.max(6, viewH - menuH - 6);
      }
    }
    top = Math.min(top, Math.max(6, viewH - menuH - 6));
    if (viewH > initialViewH) {
      top = Math.min(top, Math.max(6, initialViewH - 60));
    }

    const topPx = Math.max(6, Math.round(top));
    menuEl.style.left = `${Math.round(left)}px`;
    menuEl.style.top = `${topPx}px`;
    menuEl.style.maxHeight = `calc(100vh - ${topPx + 6}px)`;
    menuEl.style.visibility = 'visible';
    menuEl.focus({ preventScroll: true });
    if (focusFirst) {
      updateFocus(0, { keyboard: true });
    } else {
      menuEl.classList.remove('kb-focus');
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

  menuEl.addEventListener('pointermove', (e) => {
    if (!menuOpen) return;
    const btn = e.target && typeof e.target.closest === 'function' ? e.target.closest('.ctx-menuitem') : null;
    if (!btn || !menuEl.contains(btn)) return;
    const btns = Array.from(menuEl.querySelectorAll('.ctx-menuitem'));
    const idx = btns.indexOf(btn);
    if (idx >= 0 && (idx !== menuFocusIdx || menuEl.classList.contains('kb-focus'))) {
      updateFocus(idx, { keyboard: false, scroll: false });
    }
  });

  document.addEventListener('click', (e) => {
    if (menuOpen && !menuEl.contains(e.target)) {
      close();
    }
  }, true);

  document.addEventListener('contextmenu', (e) => {
    const inRow = e.target && typeof e.target.closest === 'function' ? e.target.closest(rowSelector) : null;
    if (menuOpen && !inRow) {
      close();
    }
  }, true);

  window.addEventListener('blur', close);
  if (scrollContainer) {
    scrollContainer.addEventListener('scroll', close);
  }

  return {
    open,
    close,
    isOpen: () => menuOpen,
    handleKeydown,
  };
}

function isContextMenuShortcut(e) {
  return Boolean(e && ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu'));
}

function openAnchoredMenu(
  anchorEl,
  openFn,
  { offsetX = 8, offsetY = 2, scrollOptions = { block: 'nearest' } } = {}
) {
  if (!anchorEl || typeof openFn !== 'function') return false;
  if (typeof anchorEl.scrollIntoView === 'function') {
    anchorEl.scrollIntoView(scrollOptions);
  }
  const r = anchorEl.getBoundingClientRect();
  openFn(r.left + offsetX, r.bottom + offsetY, { focusFirst: true });
  return true;
}

window.WinExplorerMenu = {
  createContextMenu,
  isContextMenuShortcut,
  openAnchoredMenu,
};
