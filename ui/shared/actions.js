function getBaseName(p) {
  if (!p) return '';
  const parts = String(p).split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : String(p);
}

function getParentDirPath(p) {
  if (!p) return '';
  let str = String(p).replace(/\//g, '\\');
  if (str.length > 3) {
    str = str.replace(/\\+$/, '');
  }
  if (/^[a-zA-Z]:\\?$/.test(str) || str === '\\') return '';
  const idx = str.lastIndexOf('\\');
  if (idx < 0) return '';
  if (idx === 2 && /^[a-zA-Z]:/.test(str)) return `${str.slice(0, 2)}\\`;
  return str.slice(0, idx);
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
const SHELL_THUMB_EXTS = new Set([
  '.pdf', '.mp4', '.mkv', '.mov', '.avi', '.wmv', '.webm',
  '.docx', '.xlsx', '.pptx', '.psd', '.heic', '.heif', '.avif', '.ico',
]);
const COPY_PIXEL_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico']);

function getNormalizedItemExt(item) {
  if (!item || item.isDirectory) return '';
  if (typeof item.ext === 'string' && item.ext) return item.ext.toLowerCase();
  const raw = typeof item.name === 'string' && item.name
    ? item.name
    : (typeof item.path === 'string' ? item.path : '');
  const base = raw.split(/[\\/]/).pop() || '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
}

function isImageFile(item) {
  if (!item || item.isDirectory) return false;
  return IMAGE_EXTS.has((item.ext || '').toLowerCase());
}

function isThumbnailableFile(item) {
  if (!item || item.isDirectory) return false;
  const ext = getNormalizedItemExt(item);
  return IMAGE_EXTS.has(ext) || SHELL_THUMB_EXTS.has(ext);
}

function isCopyablePixelImage(item) {
  if (!item || item.isDirectory) return false;
  return COPY_PIXEL_IMAGE_EXTS.has(getNormalizedItemExt(item));
}

function openModalDialog(dialogEl, triggerEl = null) {
  if (!dialogEl) return;
  if (window.WinExplorerMotion && typeof window.WinExplorerMotion.setDialogOrigin === 'function') {
    window.WinExplorerMotion.setDialogOrigin(dialogEl, triggerEl);
  }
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

let ariaLivePoliteEl = null;
let ariaLiveAssertiveEl = null;

function ensureAriaLiveRegion(isError = false) {
  if (typeof document === 'undefined' || !document.body || typeof document.createElement !== 'function') {
    return null;
  }
  const existing = isError ? ariaLiveAssertiveEl : ariaLivePoliteEl;
  if (existing && existing.isConnected !== false) return existing;
  const region = document.createElement('div');
  region.className = 'sr-only';
  region.setAttribute('aria-live', isError ? 'assertive' : 'polite');
  region.setAttribute('aria-atomic', 'true');
  region.dataset.ariaLiveFallback = isError ? 'assertive' : 'polite';
  document.body.appendChild(region);
  if (isError) ariaLiveAssertiveEl = region;
  else ariaLivePoliteEl = region;
  return region;
}

function announceAria(text, isError = false) {
  const msg = typeof text === 'string' ? text.trim() : '';
  if (!msg) return;
  if (typeof document !== 'undefined' && typeof document.ariaNotify === 'function') {
    try {
      document.ariaNotify(msg, { priority: isError ? 'high' : 'normal' });
      return;
    } catch {
      // Fall back to live region when ariaNotify options are unsupported.
    }
  }
  const region = ensureAriaLiveRegion(isError);
  if (!region) return;
  region.textContent = '';
  scheduleRaf(() => {
    if (region.isConnected !== false) region.textContent = msg;
  });
}

function humanizeErrorMessage(errOrMsg, fallback = '操作失败') {
  const raw = typeof errOrMsg === 'string'
    ? errOrMsg.trim()
    : (errOrMsg && typeof errOrMsg.message === 'string' ? errOrMsg.message.trim() : '');
  if (!raw) return fallback;
  const lower = raw.toLowerCase();
  const hasRawTechNoise =
    /\b(eacces|eperm|enoent|ebusy|enotdir|eisdir|enametoolong|enospc|exited with code|permission denied|no such file or directory|not a git repository|unknown revision)\b/i.test(raw);
  if (/[\u4e00-\u9fff]/.test(raw) && !hasRawTechNoise) {
    return raw;
  }
  if (/\b(eacces|eperm)\b|permission denied|access is denied/i.test(raw)) {
    return '权限不足，无法访问该路径';
  }
  if (/\benoent\b|no such file or directory/i.test(raw)) {
    return '文件或目录不存在（可能已被移动或删除）';
  }
  if (/\bebusy\b|resource busy|sharing violation|being used by another process/i.test(raw)) {
    return '文件正被其他程序占用，请关闭后重试';
  }
  if (/\benotdir\b/i.test(raw)) {
    return '目标路径不是有效目录';
  }
  if (/\beisdir\b/i.test(raw)) {
    return '目标是一个目录，无法按文件读取';
  }
  if (/\benametoolong\b/i.test(raw)) {
    return '文件路径过长，超出系统限制';
  }
  if (/\benospc\b/i.test(raw)) {
    return '磁盘空间不足，无法完成操作';
  }
  if (/not a git repository/i.test(raw)) {
    return '当前目录不是 Git 仓库';
  }
  if (/unknown revision or path not in the working tree/i.test(raw)) {
    return '对比基准无效或路径不在仓库中';
  }
  if (/git\b[\s\S]*\bexited with code\b/i.test(lower)) {
    return '无法读取 Git 差异，请确认当前目录位于有效仓库中';
  }
  if (/timeout|timed out/i.test(lower)) {
    return '操作响应超时，请稍后重试';
  }
  return raw;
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

function positionSlidingIndicator(hostEl, indicatorEl, activeEl, opts = {}) {
  window.WinExplorerMotion?.moveSlidingIndicator?.(hostEl, indicatorEl, activeEl, opts);
}

const flashRowCleanupMap = new WeakMap();

function flashRow(rowEl) {
  if (!rowEl || !rowEl.classList) return;
  const prevCancel = flashRowCleanupMap.get(rowEl);
  if (typeof prevCancel === 'function') {
    prevCancel();
    flashRowCleanupMap.delete(rowEl);
  }
  const wasFlashing = rowEl.classList.contains('flash');
  rowEl.classList.remove('flash');
  if (wasFlashing) {
    void rowEl.offsetWidth;
  }
  rowEl.classList.add('flash');

  let active = true;
  let fallbackTimer = null;
  let onAnimEnd = null;
  const clearClass = () => {
    if (!active) return;
    active = false;
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    if (onAnimEnd && typeof rowEl.removeEventListener === 'function') {
      rowEl.removeEventListener('animationend', onAnimEnd);
      onAnimEnd = null;
    }
    flashRowCleanupMap.delete(rowEl);
    rowEl.classList.remove('flash');
  };

  const motion = window.WinExplorerMotion;
  const maxWaitMs = prefersReducedMotion()
    ? (motion?.MOTION_DURATIONS?.enterFast || 160) + 60
    : 760;
  const runningFlash =
    typeof rowEl.getAnimations === 'function'
      ? rowEl
          .getAnimations()
          .filter((a) => a && a.playState !== 'finished' && (!a.animationName || a.animationName === 'flashOk'))
      : [];
  if (runningFlash.length > 0 && motion && typeof motion.onExitAnimationsSettled === 'function') {
    const cancelWait = motion.onExitAnimationsSettled(rowEl, {
      maxWaitMs,
      filter: (a) => Boolean(a && a.playState !== 'finished' && (!a.animationName || a.animationName === 'flashOk')),
      isStillValid: () => active,
      onSettled: clearClass,
    });
    flashRowCleanupMap.set(rowEl, () => {
      active = false;
      cancelWait();
    });
  } else if (typeof rowEl.addEventListener === 'function') {
    onAnimEnd = (e) => {
      if (e && e.target && e.target !== rowEl) return;
      if (e && e.animationName && e.animationName !== 'flashOk') return;
      clearClass();
    };
    rowEl.addEventListener('animationend', onAnimEnd);
    fallbackTimer = setTimeout(clearClass, maxWaitMs);
    flashRowCleanupMap.set(rowEl, () => {
      active = false;
      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      if (onAnimEnd && typeof rowEl.removeEventListener === 'function') {
        rowEl.removeEventListener('animationend', onAnimEnd);
        onAnimEnd = null;
      }
    });
  }
}

function prefersReducedMotion() {
  if (window.WinExplorerMotion && typeof window.WinExplorerMotion.prefersReducedMotion === 'function') {
    return window.WinExplorerMotion.prefersReducedMotion();
  }
  return Boolean(
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function replayAnimClass(el, className) {
  if (!el || !el.classList) return;
  el.classList.remove(className);
  if (!prefersReducedMotion()) {
    void el.offsetWidth;
  }
  el.classList.add(className);
}

function pulseCount(el, delta = 0) {
  if (!el || prefersReducedMotion()) return;
  if (
    typeof el.animate === 'function' &&
    window.WinExplorerMotion &&
    typeof window.WinExplorerMotion.animateNumericChange === 'function'
  ) {
    window.WinExplorerMotion.animateNumericChange(el, delta);
    return;
  }
  replayAnimClass(el, 'ui-count-pop');
}

function triggerShake(el) {
  if (!el) return;
  window.WinExplorerMotion?.shake?.(el);
}

function isImeComposing(e) {
  return Boolean(e && (e.isComposing || e.keyCode === 229));
}

function isInteractiveControlTarget(target, { includeInput = false, includeAnchors = true } = {}) {
  if (!target) return false;
  const tag = String(target.tagName || '').toUpperCase();
  if (tag === 'BUTTON' || (includeAnchors && tag === 'A') || (includeInput && tag === 'INPUT')) return true;
  if (typeof target.closest !== 'function') return false;
  return Boolean(target.closest('button') || (includeAnchors && target.closest('a')));
}

function scheduleRaf(fn) {
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(fn);
  } else {
    fn();
  }
}

function observeIndicatorResize(hostEl, onResize, onTeardown) {
  if (!hostEl || typeof ResizeObserver === 'undefined') return;
  const observer = new ResizeObserver(onResize);
  observer.observe(hostEl);
  const registerTeardown =
    typeof onTeardown === 'function'
      ? onTeardown
      : onTeardown && typeof onTeardown.onTeardown === 'function'
        ? onTeardown.onTeardown.bind(onTeardown)
        : null;
  if (registerTeardown) {
    registerTeardown(() => observer.disconnect());
  }
}

function createDelayedSpinner(btnEl, { delayMs = 160, onDelayedStart = null, onEnd = null } = {}) {
  let timer = null;
  return {
    start({ spinOnce = true, shouldActivate = null } = {}) {
      clearTimeout(timer);
      if (spinOnce && btnEl) replayAnimClass(btnEl, 'is-spin-once');
      timer = setTimeout(() => {
        timer = null;
        if (typeof shouldActivate === 'function' && !shouldActivate()) return;
        if (onDelayedStart) onDelayedStart();
        if (btnEl) {
          btnEl.classList.remove('is-spin-once');
          btnEl.classList.add('is-spinning');
        }
      }, delayMs);
    },
    stop({ clearOnce = false } = {}) {
      clearTimeout(timer);
      timer = null;
      if (onEnd) onEnd();
      if (btnEl) {
        btnEl.classList.remove('is-spinning');
        if (clearOnce) btnEl.classList.remove('is-spin-once');
      }
    },
  };
}

function captureListFocus(container, rowSelector, { checkClass = null } = {}) {
  const activeEl = document.activeElement;
  if (!activeEl || !container || !container.contains(activeEl)) return null;
  const activeRow = typeof activeEl.closest === 'function' ? activeEl.closest(rowSelector) : null;
  if (activeRow?.dataset?.path || activeRow?.dataset?.itemKey) {
    const itemKey = activeRow.dataset.itemKey || null;
    if (checkClass && activeEl.classList.contains(checkClass)) {
      return { kind: 'check', path: activeRow.dataset.path || '', itemKey };
    }
    if (activeEl.dataset?.rowAction) {
      return { kind: 'row', path: activeRow.dataset.path || '', itemKey, action: activeEl.dataset.rowAction };
    }
  }
  return { kind: 'container' };
}

function restoreListFocus(
  container,
  snapshot,
  { rowSelector, actionSelector, checkSelector = null, findRow, getActionCandidates }
) {
  if (!snapshot || !container) return;
  if (snapshot.kind === 'check' || snapshot.kind === 'row') {
    let targetRow = null;
    if (snapshot.itemKey) {
      const rows = Array.from(container.querySelectorAll(rowSelector));
      targetRow =
        rows.find((r) => r.dataset?.itemKey === snapshot.itemKey) ||
        rows.find((r) => !r.dataset?.itemKey && samePath(r.dataset?.path, snapshot.path)) ||
        null;
    } else if (typeof findRow === 'function') {
      targetRow = findRow(container, rowSelector, snapshot.path);
    } else {
      targetRow =
        Array.from(container.querySelectorAll(rowSelector)).find((r) =>
          samePath(r.dataset?.path, snapshot.path)
        ) || null;
    }
    const candidates = [];
    if (targetRow) {
      if (snapshot.kind === 'check') {
        if (checkSelector) candidates.push(targetRow.querySelector(checkSelector));
      } else {
        candidates.push(...getActionCandidates(targetRow, actionSelector, snapshot.action));
        if (checkSelector) candidates.push(targetRow.querySelector(checkSelector));
      }
    }
    if (!candidates.some((node) => focusIfAvailable(node)) && isFocusLost()) {
      focusIfAvailable(container);
    }
  } else if (isFocusLost()) {
    focusIfAvailable(container);
  }
}

const copiedBtnCleanups = new WeakMap();

function flashButtonCopied(btnEl) {
  if (!btnEl || !btnEl.classList) return;
  const prevCleanup = copiedBtnCleanups.get(btnEl);
  if (prevCleanup) prevCleanup();

  if (prefersReducedMotion()) {
    btnEl.classList.add('is-copied');
    const holdMs = window.WinExplorerMotion?.MOTION_DURATIONS?.copiedHold || 1150;
    const timerId = setTimeout(() => {
      btnEl.classList.remove('is-copied');
      if (copiedBtnCleanups.get(btnEl) === cancelTimer) {
        copiedBtnCleanups.delete(btnEl);
      }
    }, holdMs);
    const cancelTimer = () => {
      clearTimeout(timerId);
      if (copiedBtnCleanups.get(btnEl) === cancelTimer) {
        copiedBtnCleanups.delete(btnEl);
      }
    };
    copiedBtnCleanups.set(btnEl, cancelTimer);
    return;
  }

  replayAnimClass(btnEl, 'is-copied');
  const holdMs = window.WinExplorerMotion?.MOTION_DURATIONS?.copiedHold || 1150;
  const fallbackMs = holdMs + 120;
  const anim = typeof btnEl.getAnimations === 'function'
    ? btnEl.getAnimations().find((a) => a.animationName === 'uiCopiedHold')
    : null;
  if (anim && anim.finished && typeof anim.finished.then === 'function') {
    let active = true;
    let fallbackTimer = null;
    const cancel = () => {
      active = false;
      clearTimeout(fallbackTimer);
      if (copiedBtnCleanups.get(btnEl) === cancel) {
        copiedBtnCleanups.delete(btnEl);
      }
    };
    const settle = () => {
      if (!active) return;
      cancel();
      btnEl.classList.remove('is-copied');
    };
    fallbackTimer = setTimeout(settle, fallbackMs);
    copiedBtnCleanups.set(btnEl, cancel);
    anim.finished.then(settle, settle);
  } else {
    let fallbackTimer = null;
    const onDone = (e) => {
      if (e && e.target && e.target !== btnEl) return;
      cleanup();
      btnEl.classList.remove('is-copied');
    };
    const cleanup = () => {
      clearTimeout(fallbackTimer);
      if (typeof btnEl.removeEventListener === 'function') {
        btnEl.removeEventListener('animationend', onDone);
        btnEl.removeEventListener('animationcancel', onDone);
      }
      if (copiedBtnCleanups.get(btnEl) === cleanup) {
        copiedBtnCleanups.delete(btnEl);
      }
    };
    fallbackTimer = setTimeout(() => {
      cleanup();
      btnEl.classList.remove('is-copied');
    }, fallbackMs);
    if (typeof btnEl.addEventListener === 'function') {
      btnEl.addEventListener('animationend', onDone);
      btnEl.addEventListener('animationcancel', onDone);
    }
    copiedBtnCleanups.set(btnEl, cleanup);
  }
}

function setEmptyMessage(container, text, className, actions = null, options = null) {
  const div = document.createElement('div');
  div.className = className;
  const hasActions = Array.isArray(actions) && actions.length > 0;
  const icon = options && typeof options.icon === 'string' ? options.icon : '';
  const detail = options && typeof options.detail === 'string' ? options.detail : '';
  if (!hasActions && !icon && !detail) {
    div.textContent = text;
    container.replaceChildren(div);
    return div;
  }
  if (icon) {
    const ico = document.createElement('span');
    ico.className = 'ui-icon empty-icon';
    ico.dataset.icon = icon;
    ico.setAttribute('aria-hidden', 'true');
    div.appendChild(ico);
  }
  const msg = document.createElement('div');
  msg.className = 'empty-msg';
  msg.textContent = text;
  div.appendChild(msg);

  if (detail) {
    const sub = document.createElement('div');
    sub.className = 'empty-detail';
    sub.textContent = detail;
    div.appendChild(sub);
  }

  if (hasActions) {
    const actWrap = document.createElement('div');
    actWrap.className = 'empty-actions';
    for (const act of actions) {
      if (!act || !act.label || typeof act.onClick !== 'function') continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = act.className || 'mini-btn';
      btn.textContent = act.label;
      btn.addEventListener('click', act.onClick);
      actWrap.appendChild(btn);
    }
    if (actWrap.children.length > 0) {
      div.appendChild(actWrap);
    }
  }
  container.replaceChildren(div);
  return div;
}

const STATUS_DURATIONS = {
  normal: 2800,
  error: 4500,
  action: 5000,
};

function createStatusNotifier(
  statusEl,
  {
    durationMs = STATUS_DURATIONS.normal,
    errorDurationMs = STATUS_DURATIONS.error,
    actionDurationMs = STATUS_DURATIONS.action,
    onToggle = null,
  } = {}
) {
  let timer = null;
  let cancelHideWait = null;
  let hideSeq = 0;
  let remainingMs = 0;
  let startedAt = 0;
  let activePersist = false;
  let hovered = false;
  let focusedInside = false;

  function clearPendingHideWait() {
    if (typeof cancelHideWait === 'function') {
      cancelHideWait();
      cancelHideWait = null;
    }
  }

  function finishHide(seq) {
    if (seq !== hideSeq) return;
    cancelHideWait = null;
    if (!String(statusEl.className || '').includes('show')) {
      statusEl.textContent = '';
      if (onToggle) onToggle();
    }
  }

  function hideStatusEl(immediate = false) {
    const seq = ++hideSeq;
    clearPendingHideWait();
    if (statusEl.className === 'status-bar' && !statusEl.textContent) return;
    statusEl.inert = true;
    statusEl.className = 'status-bar';
    const motion = window.WinExplorerMotion;
    if (motion && typeof motion.onExitAnimationsSettled === 'function') {
      cancelHideWait = motion.onExitAnimationsSettled(statusEl, {
        immediate,
        maxWaitMs: (motion.MOTION_DURATIONS?.exitFast || 115) + 45,
        filter: (a) => Boolean(a && a.playState === 'running'),
        isStillValid: () => seq === hideSeq,
        onSettled: () => finishHide(seq),
      });
      return;
    }
    statusEl.textContent = '';
    if (onToggle) onToggle();
  }

  function clearNow() {
    clearTimeout(timer);
    timer = null;
    remainingMs = 0;
    activePersist = false;
    hovered = false;
    focusedInside = false;
    hideStatusEl(false);
  }

  function scheduleDismiss(waitMs) {
    clearTimeout(timer);
    timer = null;
    if (activePersist || hovered || focusedInside || waitMs <= 0) return;
    remainingMs = waitMs;
    startedAt = Date.now();
    timer = setTimeout(() => {
      timer = null;
      const hasFocus =
        focusedInside ||
        (typeof statusEl.contains === 'function' &&
          document.activeElement &&
          statusEl.contains(document.activeElement));
      if (hovered || hasFocus) {
        focusedInside = hasFocus;
        remainingMs = Math.max(800, remainingMs);
        return;
      }
      remainingMs = 0;
      hovered = false;
      focusedInside = false;
      hideStatusEl(false);
    }, waitMs);
  }

  function pauseTimer() {
    if (!timer) return;
    clearTimeout(timer);
    timer = null;
    const elapsed = Math.max(0, Date.now() - startedAt);
    remainingMs = Math.max(800, remainingMs - elapsed);
  }

  function resumeTimer() {
    if (timer || activePersist || hovered || focusedInside || remainingMs <= 0) return;
    if (!statusEl.className || !String(statusEl.className).includes('show')) return;
    scheduleDismiss(Math.max(800, remainingMs));
  }

  if (typeof statusEl.addEventListener === 'function') {
    statusEl.addEventListener('pointerenter', () => {
      hovered = true;
      pauseTimer();
    });
    statusEl.addEventListener('pointerleave', () => {
      hovered = false;
      resumeTimer();
    });
    statusEl.addEventListener('focusin', () => {
      focusedInside = true;
      pauseTimer();
    });
    statusEl.addEventListener('focusout', (e) => {
      const next = e && e.relatedTarget;
      if (next && typeof statusEl.contains === 'function' && statusEl.contains(next)) return;
      focusedInside = false;
      resumeTimer();
    });
  }

  function showStatus(
    text,
    isError = false,
    { persist = false, actionLabel = '', onAction = null, actions = null, duration = null } = {}
  ) {
    hideSeq += 1;
    clearPendingHideWait();
    statusEl.inert = false;
    const actionList = Array.isArray(actions)
      ? actions.filter((a) => a && a.label && typeof a.onClick === 'function')
      : [];
    if (actionList.length > 0) {
      const textSpan = document.createElement('span');
      textSpan.className = 'status-bar-text';
      textSpan.textContent = text;
      const actWrap = document.createElement('span');
      actWrap.className = 'status-bar-actions';
      for (const act of actionList) {
        const actBtn = document.createElement('button');
        actBtn.type = 'button';
        actBtn.className = act.primary ? 'status-bar-action primary' : 'status-bar-action';
        actBtn.textContent = act.label;
        actBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          clearNow();
          act.onClick();
        });
        actWrap.appendChild(actBtn);
      }
      statusEl.replaceChildren(textSpan, actWrap);
    } else if (actionLabel && typeof onAction === 'function') {
      const textSpan = document.createElement('span');
      textSpan.className = 'status-bar-text';
      textSpan.textContent = text;
      const actBtn = document.createElement('button');
      actBtn.type = 'button';
      actBtn.className = 'status-bar-action';
      actBtn.textContent = actionLabel;
      actBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        clearNow();
        onAction();
      });
      statusEl.replaceChildren(textSpan, actBtn);
    } else {
      statusEl.textContent = text;
    }
    statusEl.className = isError ? 'status-bar show error' : 'status-bar show';
    focusedInside = Boolean(
      document.activeElement &&
      typeof statusEl.contains === 'function' &&
      statusEl.contains(document.activeElement)
    );
    if (onToggle) onToggle();
    clearTimeout(timer);
    timer = null;
    activePersist = Boolean(persist);
    if (!activePersist) {
      const hasAction = actionList.length > 0 || Boolean(actionLabel && typeof onAction === 'function');
      const fallbackMs = hasAction ? actionDurationMs : isError ? errorDurationMs : durationMs;
      const waitMs = Number.isFinite(duration) && duration > 0 ? duration : fallbackMs;
      remainingMs = waitMs;
      if (!hovered && !focusedInside) {
        scheduleDismiss(waitMs);
      }
    } else {
      remainingMs = 0;
    }
  }
  showStatus.clear = clearNow;
  return showStatus;
}

function createAsyncQueue() {
  let inFlight = false;
  const waiters = [];

  function enqueue(fn) {
    const start = () => {
      inFlight = true;
      let p;
      try {
        p = Promise.resolve(fn());
      } catch (err) {
        p = Promise.reject(err);
      }
      return p.finally(() => {
        const next = waiters.shift();
        if (next) next();
        else inFlight = false;
      });
    };
    if (!inFlight) {
      return start();
    }
    return new Promise((resolve, reject) => {
      waiters.push(() => {
        start().then(resolve, reject);
      });
    });
  }

  enqueue.isBusy = () => inFlight;
  return enqueue;
}

function toContextEntry(item) {
  return {
    path: item.path,
    location: item.location || null,
    name: item.name || getBaseName(item.path),
    isDirectory: Boolean(item.isDirectory),
    ...(item.resourceLink ? { resourceLink: item.resourceLink } : {}),
  };
}

const ACTION_PENDING_DELAY_MS = 220;
const ACTION_PENDING_TIMEOUT_MS = 15000;

function createActions({ rpc, notify }) {
  const enqueueAttachOp = createAsyncQueue();
  const inFlightActions = new Set();
  const inFlightAttachKeys = new Set();
  const pendingTimers = new Set();
  let disposed = false;

  if (rpc && typeof rpc.onTeardown === 'function') {
    rpc.onTeardown(() => {
      disposed = true;
      for (const t of pendingTimers) clearTimeout(t);
      pendingTimers.clear();
    });
  }

  async function withPendingNotice(pendingText, run) {
    let settled = false;
    let pendingShown = false;
    let finalNotified = false;
    const emit = (msg, isError = false, opts = undefined) => {
      if (disposed) return;
      finalNotified = true;
      notify(msg, isError, opts);
    };
    let timer = null;
    if (pendingText && !disposed) {
      timer = setTimeout(() => {
        pendingTimers.delete(timer);
        if (settled || disposed) return;
        pendingShown = true;
        notify(pendingText, false, { duration: ACTION_PENDING_TIMEOUT_MS });
      }, ACTION_PENDING_DELAY_MS);
      pendingTimers.add(timer);
    }
    try {
      return await run(emit);
    } finally {
      settled = true;
      if (timer) {
        clearTimeout(timer);
        pendingTimers.delete(timer);
      }
      if (!disposed && pendingShown && !finalNotified && typeof notify.clear === 'function') {
        notify.clear();
      }
    }
  }

  async function runTrackedAction(lockKey, pendingText, run, fallbackValue = undefined) {
    if (lockKey && inFlightActions.has(lockKey)) {
      notify(pendingText || '操作正在执行，请稍候…');
      return fallbackValue;
    }
    if (lockKey) inFlightActions.add(lockKey);
    try {
      return await withPendingNotice(pendingText, run);
    } finally {
      if (lockKey) inFlightActions.delete(lockKey);
    }
  }

  function buildContextPillLabel(items) {
    const first = items[0];
    const base = (first && (first.name || getBaseName(first.path) || first.path)) || '文件';
    const head = first && first.location ? `${base}#${first.location}` : base;
    const clipped = head.length > 44 ? `${head.slice(0, 41)}…` : head;
    return items.length === 1 ? clipped : `${clipped} 等 ${items.length} 项`;
  }

  async function pushModelContext(items, sourceLabel) {
    const text = items.length === 1
      ? `用户从${sourceLabel}引用了${items[0].isDirectory ? '目录' : '文件'}：${formatItemRef(items[0])}`
      : `用户从${sourceLabel}引用了 ${items.length} 个路径：\n${items.map((it) => `- ${formatItemRef(it)}`).join('\n')}`;
    const label = buildContextPillLabel(items);
    const content = [
      { type: 'text', text, _meta: { 'com.google.antigravity/ui': { label } } },
    ];
    const seenUris = new Set();
    for (const it of items) {
      const rl = it && it.resourceLink;
      if (rl && rl.type === 'resource_link' && typeof rl.uri === 'string' && rl.uri && !seenUris.has(rl.uri)) {
        seenUris.add(rl.uri);
        content.push(rl);
      }
    }
    const result = await rpc.sendRequest('ui/update-model-context', { content });
    if (result?.isError) throw new Error('当前对话暂不支持引用文件，请稍后重试');
  }

  function attachDiffToContext(item, rowEl, sourceLabel = '文件卡片') {
    if (!item || !item.path) return Promise.resolve();
    const base = item.git?.base || '';
    const oldPath = item.git?.oldPath || '';
    const labelName = item.name || getBaseName(item.path) || item.path;
    const label = base ? `Diff: ${labelName} (${base})` : `Diff: ${labelName}`;
    return enqueueAttachOp(() =>
      withPendingNotice('正在引用差异到对话…', async (emit) => {
        try {
          let links = [];
          try {
            const rlRes = await rpc.callServerTool('create_context_resource_links', {
              items: [{ kind: 'diff', path: item.path, ...(oldPath ? { oldPath } : {}), ...(base ? { base } : {}), name: labelName }],
            });
            if (Array.isArray(rlRes?.structuredContent?.links)) {
              links = rlRes.structuredContent.links;
            }
          } catch {
            links = [];
          }
          const baseText = base ? `（对比 ${base}）` : '（工作区）';
          const text = `用户从${sourceLabel}引用了文件的 Git 差异${baseText}：${formatItemRef(item)}`;
          const content = [
            { type: 'text', text, _meta: { 'com.google.antigravity/ui': { label } } },
            ...links,
          ];
          const result = await rpc.sendRequest('ui/update-model-context', { content });
          if (result?.isError) throw new Error('当前对话暂不支持引用差异');
          emit(`已引用差异到下一条消息：${labelName}`);
          flashRow(rowEl);
        } catch (err) {
          emit(`引用差异失败：${humanizeErrorMessage(err)}`, true);
        }
      })
    );
  }

  function reveal(targetPath, rowEl) {
    const key = `reveal:${normalizeUiPath(targetPath).toLowerCase()}`;
    return runTrackedAction(key, '正在资源管理器中定位…', async (emit) => {
      try {
        await rpc.callServerTool('reveal_in_explorer', { path: targetPath });
        emit(`已在资源管理器中定位：${getBaseName(targetPath)}`);
        flashRow(rowEl);
      } catch (err) {
        emit(`定位失败：${humanizeErrorMessage(err)}`, true);
      }
    });
  }

  function revealMany(items, triggerEl) {
    const rawList = Array.isArray(items) ? items : [items];
    const valid = [];
    const seen = new Set();
    for (const raw of rawList) {
      if (!raw) continue;
      const isObj = typeof raw === 'object';
      if (isObj && (raw.exists === false || raw.isBrokenLink)) continue;
      const p = isObj ? raw.path : (typeof raw === 'string' ? raw : '');
      if (typeof p !== 'string' || !p.trim()) continue;
      const key = normalizeUiPath(p);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      valid.push({ path: p, name: isObj ? (raw.name || getBaseName(p)) : getBaseName(p) });
    }
    if (!valid.length) {
      notify('没有可定位的现存文件或目录', true);
      return Promise.resolve(false);
    }
    const firstParent = normalizeUiPath(getParentDirPath(valid[0].path));
    const sameParent = Boolean(
      firstParent &&
      valid.length > 1 &&
      valid.every((it) => normalizeUiPath(getParentDirPath(it.path)) === firstParent)
    );
    if (!sameParent) {
      return reveal(valid[0].path, triggerEl);
    }
    const paths = valid.map((it) => it.path);
    const key = `revealMany:${firstParent}`;
    return runTrackedAction(key, '正在资源管理器中定位…', async (emit) => {
      try {
        const res = await rpc.callServerTool('reveal_in_explorer', { path: paths[0], paths });
        const count = res?.structuredContent?.count || paths.length;
        emit(`已在资源管理器中定位 ${count} 项`);
        if (triggerEl) {
          if (String(triggerEl.tagName || '').toUpperCase() === 'BUTTON') {
            flashButtonCopied(triggerEl);
          } else {
            flashRow(triggerEl);
          }
        }
        return true;
      } catch (err) {
        emit(`定位失败：${humanizeErrorMessage(err)}`, true);
        return false;
      }
    }, false);
  }

  function openFolder(targetPath, rowEl) {
    const key = `openFolder:${normalizeUiPath(targetPath).toLowerCase()}`;
    return runTrackedAction(key, '正在资源管理器中打开目录…', async (emit) => {
      try {
        await rpc.callServerTool('open_folder_in_explorer', { path: targetPath });
        emit(`已在资源管理器中打开目录：${getBaseName(targetPath)}`);
        flashRow(rowEl);
      } catch (err) {
        emit(`打开目录失败：${humanizeErrorMessage(err)}`, true);
      }
    });
  }

  function previewInAuxPane(item, rowEl) {
    if (!item || !item.fileUri) {
      notify('该条目暂不支持侧栏打开', true);
      return Promise.resolve();
    }
    const key = `preview:${normalizeUiPath(item.path || item.fileUri).toLowerCase()}`;
    return runTrackedAction(key, '正在侧栏打开…', async (emit) => {
      try {
        const res = await rpc.sendRequest('com.google.antigravity/toggle-aux-pane', {
          tabType: 'fileView',
          uri: item.fileUri,
        });
        if (res && res.isError) {
          emit('当前视图不支持侧栏打开，可双击定位或用默认程序打开', true);
          return;
        }
        emit(`已在侧栏打开：${item.name}`);
        flashRow(rowEl);
      } catch (err) {
        emit(`侧栏打开不可用：${humanizeErrorMessage(err)}`, true);
      }
    });
  }

  function openDefault(targetPath) {
    const key = `openDefault:${normalizeUiPath(targetPath).toLowerCase()}`;
    return runTrackedAction(key, '正在用默认程序打开…', async (emit) => {
      try {
        const res = await rpc.callServerTool('open_in_system', { path: targetPath });
        const name = getBaseName(targetPath);
        const mode = res && res.structuredContent && res.structuredContent.mode;
        if (mode === 'openas') {
          emit(`未关联默认程序，已弹出系统「打开方式」：${name}`);
        } else {
          emit(`已用默认程序打开：${name}`);
        }
      } catch (err) {
        emit(`打开失败：${humanizeErrorMessage(err)}`, true);
      }
    });
  }

  function openTerminal(targetPath, rowEl) {
    const key = `openTerminal:${normalizeUiPath(targetPath).toLowerCase()}`;
    return runTrackedAction(key, '正在打开终端…', async (emit) => {
      try {
        const res = await rpc.callServerTool('open_terminal', { path: targetPath });
        const dir = (res && res.structuredContent && res.structuredContent.path) || targetPath;
        emit(`已在终端打开：${getBaseName(dir) || dir}`);
        flashRow(rowEl);
      } catch (err) {
        emit(`打开终端失败：${humanizeErrorMessage(err)}`, true);
      }
    });
  }

  function copyFile(item, rowEl, { cut = false } = {}) {
    if (!item || !item.path) return Promise.resolve(false);
    const key = `${cut ? 'cutFile' : 'copyFile'}:${normalizeUiPath(item.path).toLowerCase()}`;
    return runTrackedAction(key, cut ? '正在剪切文件到剪贴板…' : '正在复制文件到剪贴板…', async (emit) => {
      try {
        await rpc.callServerTool('copy_file_to_clipboard', { path: item.path, ...(cut ? { cut: true } : {}) });
        emit(
          cut
            ? `已剪切文件（Ctrl+V 粘贴移动）：${item.name}`
            : `已复制文件（可直接 Ctrl+V 粘贴）：${item.name}`
        );
        flashRow(rowEl);
        return true;
      } catch (err) {
        emit(`${cut ? '剪切' : '复制'}文件失败：${humanizeErrorMessage(err)}`, true);
        return false;
      }
    }, false);
  }

  function copyFiles(paths, okLabel, { cut = false } = {}) {
    const valid = [];
    const seen = new Set();
    if (Array.isArray(paths)) {
      for (const p of paths) {
        if (typeof p !== 'string' || !p.trim()) continue;
        const key = normalizeUiPath(p);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        valid.push(p);
      }
    }
    if (!valid.length) {
      notify(cut ? '没有可剪切的现存文件' : '没有可复制的现存文件', true);
      return Promise.resolve(false);
    }
    return runTrackedAction(cut ? 'cutFiles' : 'copyFiles', cut ? '正在剪切文件到剪贴板…' : '正在复制文件到剪贴板…', async (emit) => {
      try {
        const res = await rpc.callServerTool('copy_file_to_clipboard', {
          paths: valid,
          ...(cut ? { cut: true } : {}),
        });
        const count = (res && res.structuredContent && res.structuredContent.count) || valid.length;
        const skipped = res?.structuredContent?.skipped || 0;
        const verb = cut ? '剪切' : '复制';
        emit(
          skipped
            ? `已${verb} ${count} 个文件，跳过 ${skipped} 个失效路径`
            : (okLabel || (cut ? `已剪切 ${count} 个文件（Ctrl+V 粘贴移动）` : `已复制 ${count} 个文件（可直接 Ctrl+V 粘贴）`))
        );
        return true;
      } catch (err) {
        emit(`批量${cut ? '剪切' : '复制'}文件失败：${humanizeErrorMessage(err)}`, true);
        return false;
      }
    }, false);
  }

  function copyImagePixels(itemOrPath, triggerEl) {
    const targetPath = typeof itemOrPath === 'string' ? itemOrPath : itemOrPath?.path;
    if (!targetPath) {
      notify('没有可复制的图片路径', true);
      return Promise.resolve(false);
    }
    const key = `copyImagePixels:${normalizeUiPath(targetPath)}`;
    return runTrackedAction(key, '正在复制图片到剪贴板…', async (emit) => {
      try {
        const res = await rpc.callServerTool('copy_image_to_clipboard', { path: targetPath });
        const sc = res?.structuredContent || {};
        const dims = sc.width && sc.height ? `（${sc.width}×${sc.height}）` : '';
        emit(`已复制图片到剪贴板${dims}`);
        if (triggerEl) {
          if (String(triggerEl.tagName || '').toUpperCase() === 'BUTTON') {
            flashButtonCopied(triggerEl);
          } else {
            flashRow(triggerEl);
          }
        }
        return true;
      } catch (err) {
        emit(`复制图片失败：${humanizeErrorMessage(err)}`, true);
        return false;
      }
    }, false);
  }

  function showProperties(itemOrPath, rowEl) {
    const targetPath = typeof itemOrPath === 'string' ? itemOrPath : itemOrPath?.path;
    if (!targetPath) return Promise.resolve(false);
    const key = `props:${normalizeUiPath(targetPath).toLowerCase()}`;
    return runTrackedAction(key, '正在打开系统属性窗口…', async (emit) => {
      try {
        await rpc.callServerTool('show_properties', { path: targetPath });
        emit(`已弹出属性窗口：${getBaseName(targetPath) || targetPath}`);
        flashRow(rowEl);
        return true;
      } catch (err) {
        emit(`打开属性失败：${humanizeErrorMessage(err)}`, true);
        return false;
      }
    }, false);
  }

  function openInEditor(item, rowEl) {
    const targetPath = typeof item === 'string' ? item : item?.path;
    if (!targetPath) return Promise.resolve(false);
    const key = `editor:${normalizeUiPath(targetPath).toLowerCase()}`;
    return runTrackedAction(key, '正在用外部编辑器打开…', async (emit) => {
      try {
        const args = { path: targetPath };
        if (item && typeof item === 'object' && item.location) {
          args.location = item.location;
        }
        const res = await rpc.callServerTool('open_in_editor', args);
        const label = res?.structuredContent?.label || '外部编辑器';
        emit(`已用 ${label} 打开：${getBaseName(targetPath) || targetPath}`);
        flashRow(rowEl);
        return true;
      } catch (err) {
        emit(`外部编辑器打开失败：${humanizeErrorMessage(err)}`, true);
        return false;
      }
    }, false);
  }

  function compareFiles(itemA, itemB) {
    const leftPath = typeof itemA === 'string' ? itemA : itemA?.path;
    const rightPath = typeof itemB === 'string' ? itemB : itemB?.path;
    if (!leftPath || !rightPath) {
      notify('请选择两个有效的文件进行对比', true);
      return Promise.resolve(false);
    }
    return runTrackedAction('compareFiles', '正在启动外部对比工具…', async (emit) => {
      try {
        const res = await rpc.callServerTool('compare_files', { leftPath, rightPath });
        const label = res?.structuredContent?.label || '外部对比工具';
        emit(`已用 ${label} 对比：${getBaseName(leftPath)} ↔ ${getBaseName(rightPath)}`);
        return true;
      } catch (err) {
        emit(`对比文件失败：${humanizeErrorMessage(err)}`, true);
        return false;
      }
    }, false);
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
    const entry = toContextEntry(item);
    return enqueueAttachOp(() =>
      withPendingNotice('正在引用到对话…', async (emit) => {
        try {
          await pushModelContext([entry], sourceLabel);
          emit(`已引用到下一条消息：${entry.name}`);
          flashRow(rowEl);
        } catch (err) {
          emit(`引用到对话失败：${humanizeErrorMessage(err)}`, true);
        }
      })
    );
  }

  function attachManyToContext(items, sourceLabel = '文件卡片', options = {}) {
    const raw = Array.isArray(items) ? items.filter((it) => it && it.path) : [];
    const entries = [];
    for (const it of raw) {
      if (!entries.some((ex) => samePath(ex.path, it.path) && (ex.location || '') === (it.location || ''))) {
        entries.push(toContextEntry(it));
      }
    }
    if (!entries.length) {
      notify('没有可引用的文件', true);
      return Promise.resolve(false);
    }
    const triggerEl = options && options.triggerEl ? options.triggerEl : null;
    const snapshotKey = entries
      .map((e) => `${normalizeUiPath(e.path)}\0${e.location || ''}`)
      .sort()
      .join('\n');
    if (inFlightAttachKeys.has(snapshotKey)) {
      notify('正在引用到对话，请稍候…');
      return Promise.resolve(false);
    }
    inFlightAttachKeys.add(snapshotKey);
    return enqueueAttachOp(() =>
      withPendingNotice('正在引用到对话…', async (emit) => {
        try {
          await pushModelContext(entries, sourceLabel);
          emit(
            entries.length === 1
              ? `已引用到下一条消息：${entries[0].name}`
              : `已引用 ${entries.length} 项到下一条消息`
          );
          if (triggerEl) {
            if (String(triggerEl.tagName || '').toUpperCase() === 'BUTTON') {
              flashButtonCopied(triggerEl);
            } else {
              flashRow(triggerEl);
            }
          }
          return true;
        } catch (err) {
          emit(`批量引用失败：${humanizeErrorMessage(err)}`, true);
          return false;
        }
      })
    ).finally(() => {
      inFlightAttachKeys.delete(snapshotKey);
    });
  }

  function buildOpenConversationToastOpts(convId) {
    if (!convId) return undefined;
    const caps = rpc && typeof rpc.getHostCapabilities === 'function' ? rpc.getHostCapabilities() : null;
    if (!caps || !(caps.openLink || caps.openLinks)) return undefined;
    return {
      actionLabel: '打开会话',
      onAction: () => {
        Promise.resolve(rpc.sendRequest('ui/open-link', { url: `conversation://${convId}` }))
          .then((openRes) => {
            if (openRes && openRes.isError) {
              notify('打开会话失败：宿主拒绝打开链接', true);
            }
          })
          .catch((err) => {
            notify(`打开会话失败：${err?.message || '未知错误'}`, true);
          });
      },
    };
  }

  function startNewConversation(item, rowEl, sourceLabel = '文件卡片') {
    if (!item || !item.path) return Promise.resolve();
    const kindLabel = item.isDirectory ? '目录' : '文件';
    const refStr = formatItemRef(item);
    const promptText = item.isDirectory
      ? `请结合目录「${refStr}」（来自${sourceLabel}）梳理其结构、主要文件与核心内容，并给出简要说明。`
      : `请阅读并分析文件「${refStr}」（来自${sourceLabel}），概括其核心内容、关键结构与值得关注的问题。`;
    const key = `newConv:${normalizeUiPath(item.path).toLowerCase()}`;
    return runTrackedAction(key, '正在新开后台对话…', async (emit) => {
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
          emit('新开对话失败：宿主拒绝发送消息', true);
          return;
        }
        const meta = res && res._meta && res._meta['com.google.antigravity/message'];
        const convId = meta && typeof meta.conversationId === 'string' ? meta.conversationId : '';
        const suffix = convId ? `（${convId.slice(0, 8)}）` : '';
        emit(`已针对此${kindLabel}新开后台对话${suffix}：${item.name}`, false, buildOpenConversationToastOpts(convId));
        flashRow(rowEl);
      } catch (err) {
        emit(`新开对话失败：${humanizeErrorMessage(err)}`, true);
      }
    });
  }

  function startNewConversationMany(items, triggerEl = null, sourceLabel = '文件卡片') {
    const caps = rpc && typeof rpc.getHostCapabilities === 'function' ? rpc.getHostCapabilities() : null;
    if (!caps || !caps.message) {
      notify('当前视图暂不支持新开后台对话', true);
      return Promise.resolve(false);
    }
    const entries = [];
    const seen = new Set();
    if (Array.isArray(items)) {
      for (const it of items) {
        if (!it || !it.path || it.exists === false || it.isBrokenLink) continue;
        const loc = typeof it.location === 'string'
          ? it.location.trim().replace(/^#/, '').toUpperCase()
          : '';
        const dedupeKey = loc ? `${normalizeUiPath(it.path)}\0${loc}` : normalizeUiPath(it.path);
        if (!dedupeKey || seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        entries.push(toContextEntry(loc ? { ...it, location: loc } : it));
      }
    }
    if (!entries.length) {
      notify('没有可用于新开对话的现存文件或目录', true);
      return Promise.resolve(false);
    }
    const MAX_BATCH_CONV_ITEMS = 30;
    const included = entries.slice(0, MAX_BATCH_CONV_ITEMS);
    const omitted = entries.length - included.length;
    const listLines = included.map((it) => `- ${formatItemRef(it)}`).join('\n');
    const omitNote = omitted > 0 ? `\n（已达单次上限，另有 ${omitted} 项已省略，共 ${entries.length} 项）` : '';
    const promptText = `请阅读并综合审查以下 ${included.length} 项（来自${sourceLabel}），梳理核心变更、关联关系与值得关注的问题：\n${listLines}${omitNote}`;
    return runTrackedAction('newConv:batch', '正在新开后台对话…', async (emit) => {
      try {
        const res = await rpc.sendRequest(
          'ui/message',
          {
            role: 'user',
            content: [{ type: 'text', text: promptText }],
            _meta: {
              'com.google.antigravity/message': {
                target: 'new',
              },
            },
          },
          { timeoutMs: 15000 }
        );
        if (res && res.isError) {
          emit('新开对话失败：宿主拒绝发送消息', true);
          return false;
        }
        const meta = res && res._meta && res._meta['com.google.antigravity/message'];
        const convId = meta && typeof meta.conversationId === 'string' ? meta.conversationId : '';
        const suffix = convId ? `（${convId.slice(0, 8)}）` : '';
        emit(`已针对这 ${included.length} 项新开后台对话${suffix}`, false, buildOpenConversationToastOpts(convId));
        if (triggerEl) {
          if (String(triggerEl.tagName || '').toUpperCase() === 'BUTTON') {
            flashButtonCopied(triggerEl);
          } else {
            flashRow(triggerEl);
          }
        }
        return true;
      } catch (err) {
        emit(`新开对话失败：${humanizeErrorMessage(err)}`, true);
        return false;
      }
    }, false);
  }

  return {
    reveal,
    revealMany,
    openFolder,
    previewInAuxPane,
    openDefault,
    openTerminal,
    copyFile,
    copyFiles,
    copyImagePixels,
    copyText,
    showProperties,
    openInEditor,
    compareFiles,
    attachToContext,
    attachManyToContext,
    attachDiffToContext,
    startNewConversation,
    startNewConversationMany,
  };
}

window.WinExplorerUtils = {
  getParentDirPath,
  normalizeUiPath,
  samePath,
  formatSize,
  formatTime,
  formatFullTime,
  formatItemRef,
  formatMarkdownLink,
  SHELL_THUMB_EXTS,
  isImageFile,
  isThumbnailableFile,
  isCopyablePixelImage,
  openModalDialog,
  closeModalDialog,
  announceAria,
  humanizeErrorMessage,
  isFocusLost,
  focusIfAvailable,
  getIconName,
  positionSlidingIndicator,
  replayAnimClass,
  pulseCount,
  triggerShake,
  isImeComposing,
  isInteractiveControlTarget,
  scheduleRaf,
  observeIndicatorResize,
  createDelayedSpinner,
  captureListFocus,
  restoreListFocus,
  flashButtonCopied,
  setEmptyMessage,
  STATUS_DURATIONS,
  createStatusNotifier,
  createAsyncQueue,
};
window.WinExplorerActions = { createActions };
