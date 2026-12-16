// Shared Motion Primitives — Tokens, Sliding Indicator, FLIP, Directional Enter, Feedback & Dialog Origin.
// Zero external dependencies; safe no-op degradation inside Node DOM sandboxes and reduced-motion mode.

const MOTION_DURATIONS = Object.freeze({
  press: 65,
  micro: 100,
  exitFast: 115,
  enterFast: 160,
  exitBase: 160,
  enterBase: 220,
  exitModal: 175,
  enterModal: 250,
  shake: 280,
  reduced: 80,
  copiedHold: 1150,
});

const MOTION_EASINGS = Object.freeze({
  press: 'cubic-bezier(0.2, 0, 0, 1)',
  out: 'cubic-bezier(0.22, 1, 0.36, 1)',
  exit: 'cubic-bezier(0.32, 0.72, 0, 1)',
  springCrisp:
    'linear(0, 0.0958 7.1%, 0.2776 14.3%, 0.4601 21.4%, 0.6129 28.6%, 0.7302 35.7%, 0.8158 42.9%, 0.8762 50%, 0.9178 57.1%, 0.946 64.3%, 0.9647 71.4%, 0.9772 78.6%, 0.9853 85.7%, 0.9906 92.9%, 1)',
  springSnappy:
    'linear(0, 0.0805 6.3%, 0.249 12.5%, 0.4343 18.8%, 0.6008 25%, 0.7349 31.3%, 0.8348 37.5%, 0.9047 43.8%, 0.9506 50%, 0.9789 56.3%, 0.9951 62.5%, 1.0032 68.8%, 1.0066 75%, 1.0072 81.3%, 1.0064 87.5%, 1.0052 93.8%, 1)',
  springGentle:
    'linear(0, 0.0923 7.1%, 0.2693 14.3%, 0.4489 21.4%, 0.6011 28.6%, 0.7193 35.7%, 0.8064 42.9%, 0.8686 50%, 0.9119 57.1%, 0.9415 64.3%, 0.9615 71.4%, 0.9748 78.6%, 0.9836 85.7%, 0.9894 92.9%, 1)',
  springTactile:
    'linear(0, 0.1034 6.3%, 0.3171 12.5%, 0.5436 18.8%, 0.7345 25%, 0.8735 31.3%, 0.9624 37.5%, 1.0113 43.8%, 1.0323 50%, 1.0363 56.3%, 1.0315 62.5%, 1.0235 68.8%, 1.0153 75%, 1.0087 81.3%, 1.0039 87.5%, 1.001 93.8%, 1)',
});

function prefersReducedMotion() {
  return Boolean(
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function canAnimateElement(el) {
  return Boolean(el && typeof el.animate === 'function');
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

const activeDownwardAnims = new Map();
const downwardSettleListeners = new Set();

function notifyDownwardSettled() {
  if (activeDownwardAnims.size > 0 || downwardSettleListeners.size === 0) return;
  for (const cb of Array.from(downwardSettleListeners)) {
    try {
      cb();
    } catch (err) {
      console.error(err);
    }
  }
}

function trackDownwardAnim(el, anim) {
  if (!el || !anim) return;
  activeDownwardAnims.set(anim, el);
  let settled = false;
  const done = () => {
    if (settled) return;
    settled = true;
    activeDownwardAnims.delete(anim);
    notifyDownwardSettled();
  };
  if (anim.finished && typeof anim.finished.then === 'function') {
    anim.finished.then(done, done);
  } else {
    done();
  }
}

function hasActiveDownwardMotion(rootEl = null) {
  if (activeDownwardAnims.size === 0) return false;
  let found = false;
  for (const [anim, el] of Array.from(activeDownwardAnims)) {
    if (!el || el.isConnected === false || anim.playState === 'finished' || anim.playState === 'idle') {
      activeDownwardAnims.delete(anim);
      continue;
    }
    if (!rootEl || rootEl === el || (typeof rootEl.contains === 'function' && rootEl.contains(el))) {
      found = true;
    }
  }
  return found;
}

function onDownwardMotionSettled(callback) {
  if (typeof callback !== 'function') return () => {};
  downwardSettleListeners.add(callback);
  return () => {
    downwardSettleListeners.delete(callback);
  };
}

function cancelTrackedAnimation(map, key) {
  const prev = map.get(key);
  if (!prev) return;
  map.delete(key);
  // Clear downward tracking synchronously before cancel so rpc.js height measurement sees clean state immediately.
  activeDownwardAnims.delete(prev);
  try {
    prev.cancel();
  } catch {
    // Ignore already-finished animation cancel errors.
  }
}

function trackAnimation(map, key, anim) {
  if (!anim) return null;
  map.set(key, anim);
  const cleanup = () => {
    if (map.get(key) === anim) map.delete(key);
  };
  if (anim.finished && typeof anim.finished.then === 'function') {
    anim.finished.then(cleanup, cleanup);
  }
  return anim;
}

// --- 1. Sliding Indicator (CSS Anchor Positioning zero-reflow fast path + compositor fallback) ---
const indicatorMetrics = new WeakMap();

function supportsCssAnchorPositioning() {
  return Boolean(
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    CSS.supports('anchor-name: --a')
  );
}

function moveSlidingIndicator(
  hostEl,
  indicatorEl,
  activeEl,
  {
    followY = false,
    mode = 'auto',
    radius = 'var(--radius-sm)',
    barHeight = 2,
    immediate = false,
    anchor = true,
  } = {}
) {
  if (!hostEl || !indicatorEl) return;

  if (anchor !== false && supportsCssAnchorPositioning()) {
    if (!activeEl) {
      hostEl.classList.remove('has-indicator');
      indicatorMetrics.delete(indicatorEl);
      return;
    }
    if (indicatorEl.style) {
      if (indicatorEl.style.transform) indicatorEl.style.transform = '';
      if (indicatorEl.style.width) indicatorEl.style.width = '';
      if (indicatorEl.style.clipPath) indicatorEl.style.clipPath = '';
    }
    hostEl.classList.add('has-indicator');
    indicatorMetrics.delete(indicatorEl);
    return;
  }

  const w = activeEl && typeof activeEl.offsetWidth === 'number' ? activeEl.offsetWidth : 0;
  if (w <= 0) {
    hostEl.classList.remove('has-indicator');
    indicatorMetrics.delete(indicatorEl);
    return;
  }

  const x = typeof activeEl.offsetLeft === 'number' ? activeEl.offsetLeft : 0;
  const y = typeof activeEl.offsetTop === 'number' ? activeEl.offsetTop : 0;
  const h = typeof activeEl.offsetHeight === 'number' ? activeEl.offsetHeight : 0;
  const useClip = mode === 'clip' || (mode === 'auto' && followY);
  const wasReady = hostEl.classList.contains('has-indicator');
  const skipTransition = immediate || !wasReady || prefersReducedMotion();

  if (skipTransition && indicatorEl.style) {
    indicatorEl.style.transition = 'none';
  }

  hostEl.classList.add('has-indicator');

  if (useClip) {
    const hostW = typeof hostEl.clientWidth === 'number' && hostEl.clientWidth > 0 ? hostEl.clientWidth : x + w;
    const hostH = typeof hostEl.clientHeight === 'number' && hostEl.clientHeight > 0 ? hostEl.clientHeight : y + h;
    const topPx = followY ? Math.max(0, y + h - barHeight) : Math.max(0, y);
    const bottomPx = Math.max(0, hostH - (y + h));
    const leftPx = Math.max(0, x);
    const rightPx = Math.max(0, hostW - (x + w));
    indicatorEl.style.clipPath = `inset(${topPx}px ${rightPx}px ${bottomPx}px ${leftPx}px round ${radius})`;
  } else {
    const prev = indicatorMetrics.get(indicatorEl);
    // Keep width synced without transitioning width (CSS only transitions transform/opacity).
    if (!prev || Math.abs(prev.w - w) > 0.5) {
      indicatorEl.style.width = `${w}px`;
    }
    const baseTop = typeof indicatorEl.offsetTop === 'number' ? indicatorEl.offsetTop : 0;
    const dy = followY ? Math.max(0, y + h - barHeight - baseTop) : 0;
    indicatorEl.style.transform = dy ? `translate3d(${x}px, ${dy}px, 0)` : `translate3d(${x}px, 0, 0)`;
    indicatorMetrics.set(indicatorEl, { w, x, y });
  }

  if (skipTransition && indicatorEl.style) {
    void indicatorEl.offsetWidth;
    indicatorEl.style.transition = '';
  }
}

// --- 2. Interruptible Compositor FLIP Engine (translate3d ONLY — zero text/corner distortion) ---
const activeFlipAnims = new WeakMap();

function captureRects(elements) {
  const map = new Map();
  if (!elements) return map;
  for (const el of elements) {
    if (!el || typeof el.getBoundingClientRect !== 'function') continue;
    const r = el.getBoundingClientRect();
    if (!r || (!Number.isFinite(r.left) && !Number.isFinite(r.top))) continue;
    map.set(el, { left: r.left, top: r.top, width: r.width, height: r.height });
    cancelTrackedAnimation(activeFlipAnims, el);
  }
  return map;
}

function playFlip(
  prevRects,
  elements,
  { duration = MOTION_DURATIONS.enterBase, easing = MOTION_EASINGS.springCrisp, maxDelta = 480 } = {}
) {
  if (!prevRects || prevRects.size === 0 || prefersReducedMotion()) return;
  const targets = elements ? Array.from(elements) : Array.from(prevRects.keys());
  for (const el of targets) {
    const prev = prevRects.get(el);
    if (!prev || !canAnimateElement(el) || el.isConnected === false) continue;
    if (typeof el.getBoundingClientRect !== 'function') continue;
    const next = el.getBoundingClientRect();
    const dx = prev.left - next.left;
    const dy = prev.top - next.top;
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
    if (Math.abs(dx) > maxDelta || Math.abs(dy) > maxDelta) continue;
    cancelTrackedAnimation(activeFlipAnims, el);
    const anim = el.animate(
      [
        { transform: `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0)` },
        { transform: 'translate3d(0, 0, 0)' },
      ],
      { duration, easing }
    );
    trackAnimation(activeFlipAnims, el, anim);
    if (dy > 0) trackDownwardAnim(el, anim);
  }
}

// --- 3. Interruptible Directional View Transition (Never clobbers CSS scroll() animations!) ---
const activeDirAnims = new WeakMap();

function animateDirectionalEnter(
  el,
  direction = 'fade',
  { distance = 10, duration = MOTION_DURATIONS.enterFast, easing = MOTION_EASINGS.springCrisp } = {}
) {
  if (!canAnimateElement(el) || !direction || direction === 'none') return null;

  // Read live visual offset before cancelling so rapid switches redirect smoothly.
  let startX = 0;
  let startY = 0;
  let startOpacity = 0.55;
  const hadActive = activeDirAnims.has(el);
  if (hadActive && typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const cs = window.getComputedStyle(el);
    if (cs) {
      const op = parseFloat(cs.opacity);
      if (Number.isFinite(op)) startOpacity = op;
      if (cs.transform && cs.transform !== 'none') {
        const m = cs.transform.match(/^matrix\(([^)]+)\)$/);
        if (m) {
          const vals = m[1].split(',').map(Number);
          if (vals.length === 6 && Number.isFinite(vals[4]) && Number.isFinite(vals[5])) {
            startX = vals[4];
            startY = vals[5];
          }
        }
      }
    }
  }
  cancelTrackedAnimation(activeDirAnims, el);

  if (prefersReducedMotion()) {
    const anim = el.animate([{ opacity: Math.min(startOpacity, 0.72) }, { opacity: 1 }], {
      duration: MOTION_DURATIONS.reduced,
      easing: MOTION_EASINGS.out,
    });
    return trackAnimation(activeDirAnims, el, anim);
  }

  if (!hadActive) {
    if (direction === 'forward' || direction === 'tab-right') startX = distance;
    else if (direction === 'back' || direction === 'tab-left') startX = -distance;
    else if (direction === 'up') startY = Math.min(distance, 6);
    else if (direction === 'down') startY = -Math.min(distance, 6);
  } else {
    // Nudge smoothly from current rendered position toward target without snapping.
    if (direction === 'forward' || direction === 'tab-right') startX = clamp(startX + distance * 0.5, -distance, distance);
    else if (direction === 'back' || direction === 'tab-left') startX = clamp(startX - distance * 0.5, -distance, distance);
    else if (direction === 'up') startY = clamp(startY + 4, -6, 6);
    else if (direction === 'down') startY = clamp(startY - 4, -6, 6);
  }

  const fromFrame = direction === 'fade'
    ? { opacity: startOpacity }
    : { opacity: startOpacity, transform: `translate3d(${startX.toFixed(2)}px, ${startY.toFixed(2)}px, 0)` };
  const toFrame = direction === 'fade'
    ? { opacity: 1 }
    : { opacity: 1, transform: 'translate3d(0, 0, 0)' };

  const anim = el.animate([fromFrame, toFrame], {
    duration: direction === 'fade' ? MOTION_DURATIONS.enterFast : duration,
    easing: direction === 'fade' ? MOTION_EASINGS.out : easing,
  });
  if (direction !== 'fade' && startY > 0) trackDownwardAnim(el, anim);
  return trackAnimation(activeDirAnims, el, anim);
}

// --- 4. Numeric Micro-Tick (paired with tabular-nums) & Validation Shake ---
const activeNumericAnims = new WeakMap();

function animateNumericChange(el, delta = 0) {
  if (!canAnimateElement(el) || prefersReducedMotion()) return null;
  cancelTrackedAnimation(activeNumericAnims, el);
  const dy = delta > 0 ? 3 : delta < 0 ? -3 : 0;
  const frames = dy !== 0
    ? [
        { opacity: 0.68, transform: `translate3d(0, ${dy}px, 0) scale(0.97)` },
        { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
      ]
    : [
        { opacity: 0.72, transform: 'scale(1.04)' },
        { opacity: 1, transform: 'scale(1)' },
      ];
  const anim = el.animate(frames, {
    duration: MOTION_DURATIONS.enterFast,
    easing: MOTION_EASINGS.springSnappy,
  });
  return trackAnimation(activeNumericAnims, el, anim);
}

const activeShakeAnims = new WeakMap();

function shake(el) {
  if (!canAnimateElement(el)) return null;
  cancelTrackedAnimation(activeShakeAnims, el);
  if (prefersReducedMotion()) {
    const anim = el.animate(
      [{ opacity: 1 }, { opacity: 0.72, offset: 0.4 }, { opacity: 1 }],
      { duration: MOTION_DURATIONS.enterFast, easing: MOTION_EASINGS.out }
    );
    return trackAnimation(activeShakeAnims, el, anim);
  }
  const anim = el.animate(
    [
      { transform: 'translate3d(0, 0, 0)' },
      { transform: 'translate3d(-4.5px, 0, 0)', offset: 0.18 },
      { transform: 'translate3d(3.8px, 0, 0)', offset: 0.42 },
      { transform: 'translate3d(-2.2px, 0, 0)', offset: 0.66 },
      { transform: 'translate3d(1px, 0, 0)', offset: 0.85 },
      { transform: 'translate3d(0, 0, 0)' },
    ],
    { duration: MOTION_DURATIONS.shake, easing: MOTION_EASINGS.out }
  );
  return trackAnimation(activeShakeAnims, el, anim);
}

// --- 5. Dialog Spatial Origin Projection (Direction Conservation) ---
function setDialogOrigin(dialogEl, triggerEl) {
  if (!dialogEl || !dialogEl.style || typeof dialogEl.style.setProperty !== 'function') return;
  if (!triggerEl || typeof triggerEl.getBoundingClientRect !== 'function') {
    clearDialogOrigin(dialogEl);
    return;
  }
  const vw = (typeof window !== 'undefined' && window.innerWidth) || 640;
  const vh = (typeof window !== 'undefined' && window.innerHeight) || 480;
  const rect = triggerEl.getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0)) {
    clearDialogOrigin(dialogEl);
    return;
  }
  const cx = rect.left + rect.width * 0.5;
  const cy = rect.top + rect.height * 0.5;
  const tx = clamp((cx - vw * 0.5) * 0.14, -24, 24);
  const ty = clamp((cy - vh * 0.5) * 0.14, -20, 20);
  const originX = clamp(Math.round((cx / Math.max(1, vw)) * 100), 25, 75);
  const originY = clamp(Math.round((cy / Math.max(1, vh)) * 100), 25, 75);
  dialogEl.style.setProperty('--modal-tx', `${tx.toFixed(1)}px`);
  dialogEl.style.setProperty('--modal-ty', `${ty.toFixed(1)}px`);
  dialogEl.style.setProperty('--modal-origin', `${originX}% ${originY}%`);
}

function scrollBehavior() {
  return prefersReducedMotion() ? 'auto' : 'smooth';
}

function onExitAnimationsSettled(
  el,
  { maxWaitMs, onSettled, isStillValid = null, immediate = false, filter = null } = {}
) {
  const noop = () => {};
  if (typeof onSettled !== 'function') return noop;
  const runIfValid = () => {
    if (!isStillValid || isStillValid()) onSettled();
  };
  if (immediate || !el || typeof el.getAnimations !== 'function') {
    runIfValid();
    return noop;
  }
  const matchFn = typeof filter === 'function' ? filter : (a) => Boolean(a && a.playState !== 'finished');
  let anims = [];
  try {
    anims = el.getAnimations().filter(matchFn);
  } catch {
    anims = [];
  }
  if (anims.length === 0) {
    runIfValid();
    return noop;
  }
  let settled = false;
  let timer = null;
  const fallbackMs =
    typeof maxWaitMs === 'number' && Number.isFinite(maxWaitMs) && maxWaitMs > 0
      ? maxWaitMs
      : MOTION_DURATIONS.exitFast + 60;
  const finish = () => {
    if (settled) return;
    settled = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    runIfValid();
  };
  timer = setTimeout(finish, fallbackMs);
  Promise.allSettled(anims.map((a) => a.finished)).then(finish);
  return () => {
    settled = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
}

function clearDialogOrigin(dialogEl) {
  if (!dialogEl || !dialogEl.style || typeof dialogEl.style.removeProperty !== 'function') return;
  dialogEl.style.removeProperty('--modal-tx');
  dialogEl.style.removeProperty('--modal-ty');
  dialogEl.style.removeProperty('--modal-origin');
}

window.WinExplorerMotion = {
  MOTION_DURATIONS,
  MOTION_EASINGS,
  prefersReducedMotion,
  scrollBehavior,
  onExitAnimationsSettled,
  moveSlidingIndicator,
  captureRects,
  playFlip,
  animateDirectionalEnter,
  animateNumericChange,
  shake,
  setDialogOrigin,
  clearDialogOrigin,
  hasActiveDownwardMotion,
  onDownwardMotionSettled,
};
