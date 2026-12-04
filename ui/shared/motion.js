// Unified Apple HIG Motion System — Physics, FLIP, Clip-Reveal, Tactile Press & Direct Manipulation.
// Zero external dependencies; safe no-op degradation inside Node DOM sandboxes and reduced-motion mode.

const SPRING_PRESETS = Object.freeze({
  // Critically damped (zeta ~ 1.003, 0% overshoot) — drawers, diffs, FLIP shifts, directional navigation.
  crisp: Object.freeze({ stiffness: 780, damping: 56, mass: 1, duration: 240 }),
  // High-damped snappy (zeta ~ 0.844, ~0.7% kiss) — button release, sliding indicators, menus, dock, toast.
  snappy: Object.freeze({ stiffness: 680, damping: 44, mass: 1, duration: 260 }),
  // Critically damped gentle (zeta ~ 1.002, 0% overshoot) — modals, zoom/pan settle, rubber-band snapback.
  gentle: Object.freeze({ stiffness: 560, damping: 47.4, mass: 1, duration: 280 }),
  // Tactile micro-pop (zeta ~ 0.725, ~3.6% pop) — strictly for 14-18px icon confirmations only.
  tactile: Object.freeze({ stiffness: 760, damping: 40, mass: 1, duration: 280 }),
});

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
  rubberBandSettle: 90,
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

function motionNow() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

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

// iOS UIScrollView-style nonlinear rubber-banding resistance curve.
function rubberBandOffset(overshoot, dimension, coeff = 0.55) {
  const abs = Math.abs(overshoot);
  if (abs === 0) return 0;
  const dim = Math.max(120, Number(dimension) || 120);
  const damped = (1 - 1 / ((abs * coeff) / dim + 1)) * dim;
  return Math.sign(overshoot) * damped;
}

// Semi-implicit Euler spring integration step for interactive gesture physics.
function stepSpring(pos, vel, target, dtSec, preset = SPRING_PRESETS.gentle) {
  const dt = Math.min(0.032, Math.max(0.001, dtSec));
  const k = preset.stiffness;
  const c = preset.damping;
  const m = preset.mass || 1;
  // Sub-step twice for numerical stability at high stiffness.
  const subDt = dt * 0.5;
  let x = pos;
  let v = vel;
  for (let i = 0; i < 2; i += 1) {
    const force = -k * (x - target) - c * v;
    v += (force / m) * subDt;
    x += v * subDt;
  }
  return { pos: x, vel: v };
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
  if (!prev) return null;
  map.delete(key);
  activeDownwardAnims.delete(prev);
  let progress = null;
  try {
    const timing = prev.effect && typeof prev.effect.getComputedTiming === 'function'
      ? prev.effect.getComputedTiming()
      : null;
    if (timing && typeof timing.progress === 'number' && Number.isFinite(timing.progress)) {
      progress = clamp(timing.progress, 0, 1);
    }
  } catch {
    progress = null;
  }
  try {
    prev.cancel();
  } catch {
    // Ignore already-finished animation cancel errors.
  }
  return progress;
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

// --- 1. Zero-Latency Tactile Press Controller (pointerdown + keyboard Space/Enter) ---
const PRESSABLE_SELECTOR = [
  'button',
  '.q-opt',
  '.row',
  '.file-row',
  '.ql-archive-row',
  '.ql-pdf-tab',
  '.ql-sqlite-btn',
  '.ql-media-rate',
  '.root-chip',
  '.crumb-btn',
  '.filter-chip',
  '.tab-btn',
  '.collapse-bar',
  '.file-chip-thumb-btn',
  '.file-chip-btn',
  '.ctx-item',
  '.ctx-bar-btn',
].join(', ');

const ROW_PRESS_SELECTOR = '.row, .file-row';
const tactileRoots = new WeakSet();

function isControlDisabled(el) {
  if (!el) return true;
  if (el.disabled) return true;
  if (typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true') return true;
  if (el.classList && el.classList.contains('invalid') && el.classList.contains('root-chip')) return true;
  return false;
}

function resolvePressableTarget(rawTarget) {
  if (!rawTarget || typeof rawTarget.closest !== 'function') return null;
  // Never steal press visual on inputs/textareas/checkboxes inside rows.
  if (rawTarget.closest('input, textarea, select')) return null;
  const hit = rawTarget.closest(PRESSABLE_SELECTOR);
  if (!hit || isControlDisabled(hit)) return null;
  // If pressing a row, make sure no inner button was hit (handled naturally by closest).
  if (hit.matches && hit.matches(ROW_PRESS_SELECTOR)) {
    const innerInteractive = rawTarget.closest('button, a, input');
    if (innerInteractive && innerInteractive !== hit) return null;
  }
  return hit;
}

function initTactilePress(root = document) {
  if (!root || typeof root.addEventListener !== 'function' || tactileRoots.has(root)) return;
  tactileRoots.add(root);

  let activePointerEl = null;
  let activePointerId = null;
  let activeKeyEl = null;

  const clearPointerPress = () => {
    if (activePointerEl) {
      activePointerEl.removeAttribute('data-pressed');
      activePointerEl = null;
    }
    activePointerId = null;
  };

  const clearKeyPress = () => {
    if (activeKeyEl) {
      activeKeyEl.removeAttribute('data-pressed');
      activeKeyEl = null;
    }
  };

  root.addEventListener(
    'pointerdown',
    (e) => {
      if (e && typeof e.button === 'number' && e.button !== 0) return;
      clearPointerPress();
      const target = resolvePressableTarget(e && e.target);
      if (!target) return;
      activePointerEl = target;
      activePointerId = e && typeof e.pointerId === 'number' ? e.pointerId : null;
      target.setAttribute('data-pressed', 'true');
    },
    true
  );

  const onPointerEnd = (e) => {
    if (!activePointerEl) return;
    if (activePointerId !== null && e && typeof e.pointerId === 'number' && e.pointerId !== activePointerId) {
      return;
    }
    clearPointerPress();
  };

  root.addEventListener('pointerup', onPointerEnd, true);
  root.addEventListener('pointercancel', onPointerEnd, true);
  root.addEventListener('dragstart', clearPointerPress, true);
  root.addEventListener(
    'pointerout',
    (e) => {
      if (!activePointerEl || !e || e.relatedTarget) return;
      clearPointerPress();
    },
    true
  );
  if (root.documentElement && typeof root.documentElement.addEventListener === 'function') {
    root.documentElement.addEventListener('pointerleave', clearPointerPress);
  }
  root.addEventListener(
    'pointermove',
    (e) => {
      if (!activePointerEl || !e || typeof activePointerEl.getBoundingClientRect !== 'function') return;
      if (activePointerId !== null && typeof e.pointerId === 'number' && e.pointerId !== activePointerId) return;
      const r = activePointerEl.getBoundingClientRect();
      const slop = 10;
      if (
        e.clientX < r.left - slop ||
        e.clientX > r.right + slop ||
        e.clientY < r.top - slop ||
        e.clientY > r.bottom + slop
      ) {
        clearPointerPress();
      }
    },
    true
  );

  root.addEventListener(
    'keydown',
    (e) => {
      if (!e || e.repeat || (e.key !== ' ' && e.key !== 'Enter')) return;
      const target = resolvePressableTarget(e.target);
      if (!target || target.matches?.(ROW_PRESS_SELECTOR)) return;
      clearKeyPress();
      activeKeyEl = target;
      target.setAttribute('data-pressed', 'true');
    },
    true
  );

  root.addEventListener('keyup', clearKeyPress, true);
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('blur', () => {
      clearPointerPress();
      clearKeyPress();
    });
  }
}

// --- 2. Compositor-Only Sliding Indicator (Zero Width Layout Transition!) ---
const indicatorMetrics = new WeakMap();

function moveSlidingIndicator(
  hostEl,
  indicatorEl,
  activeEl,
  { followY = false, mode = 'auto', radius = 'var(--radius-sm)', barHeight = 2, immediate = false } = {}
) {
  if (!hostEl || !indicatorEl) return;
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
    const bottomPx = followY ? Math.max(0, hostH - (y + h)) : Math.max(0, hostH - (y + h));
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

// --- 3. Interruptible Compositor FLIP Engine (translate3d ONLY — zero text/corner distortion) ---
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

// --- 4. Zero-Reflow Container Clip Reveal & Ghost Exit (interruptible by logical key) ---
const activeClipAnims = new WeakMap();
const activeGhostEntries = new Map();

function splitTopLevelWhitespace(text) {
  const parts = [];
  let cur = '';
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(') depth += 1;
    else if (ch === ')' && depth > 0) depth -= 1;
    if (depth === 0 && /\s/.test(ch)) {
      if (cur) {
        parts.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) parts.push(cur);
  return parts;
}

function parseInsetBottomPct(clipPath, rectHeight) {
  if (typeof clipPath !== 'string') return null;
  const openIdx = clipPath.indexOf('inset(');
  if (openIdx === -1) return null;
  let depth = 0;
  let endIdx = -1;
  for (let i = openIdx + 5; i < clipPath.length; i += 1) {
    if (clipPath[i] === '(') depth += 1;
    else if (clipPath[i] === ')') {
      depth -= 1;
      if (depth === 0) {
        endIdx = i;
        break;
      }
    }
  }
  if (endIdx === -1) return null;
  const inner = clipPath.slice(openIdx + 6, endIdx).split(/\bround\b/i)[0].trim();
  const tokens = splitTopLevelWhitespace(inner);
  if (!tokens.length) return null;
  const bottomToken = tokens.length >= 3 ? tokens[2] : tokens[0];
  if (bottomToken === '0' || bottomToken === '0px' || bottomToken === '0%') return 0;
  const pctMatch = bottomToken.match(/^(-?[0-9.]+)%$/);
  if (pctMatch) return clamp(Number(pctMatch[1]), 0, 100);
  const pxMatch = bottomToken.match(/^(-?[0-9.]+)px$/);
  if (pxMatch && rectHeight > 0) return clamp((Number(pxMatch[1]) / rectHeight) * 100, 0, 100);
  if (bottomToken.startsWith('calc(')) {
    let pct = 0;
    const pctMatches = bottomToken.matchAll(/([+-]?\s*[0-9.]+)%/g);
    for (const m of pctMatches) pct += Number(m[1].replace(/\s+/g, ''));
    const pxMatches = bottomToken.matchAll(/([+-]?\s*[0-9.]+)px/g);
    if (rectHeight > 0) {
      for (const m of pxMatches) pct += (Number(m[1].replace(/\s+/g, '')) / rectHeight) * 100;
    }
    return clamp(pct, 0, 100);
  }
  return null;
}

function readLiveClipState(el) {
  if (!el || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return null;
  }
  const cs = window.getComputedStyle(el);
  if (!cs || typeof cs.clipPath !== 'string') return null;
  const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
  const clipPct = parseInsetBottomPct(cs.clipPath, rect ? rect.height : 0);
  if (clipPct === null) return null;
  const op = parseFloat(cs.opacity);
  const opacity = Number.isFinite(op) ? clamp(op, 0, 1) : 1;
  let offsetY = 0;
  if (cs.transform && cs.transform !== 'none') {
    const m = cs.transform.match(/^matrix\(([^)]+)\)$/);
    if (m) {
      const vals = m[1].split(',').map(Number);
      if (vals.length === 6 && Number.isFinite(vals[5])) {
        offsetY = vals[5];
      }
    }
  }
  return { clipPct, opacity, offsetY };
}

function ensureGhostOverlayHost(overlayHost) {
  if (!overlayHost || typeof document === 'undefined' || typeof document.createElement !== 'function') {
    return null;
  }
  let layer = null;
  for (const ch of overlayHost.children || []) {
    if (ch.classList && ch.classList.contains('motion-ghost-layer')) {
      layer = ch;
      break;
    }
  }
  if (!layer) {
    layer = document.createElement('div');
    layer.className = 'motion-ghost-layer';
    layer.setAttribute('aria-hidden', 'true');
    layer.inert = true;
    overlayHost.appendChild(layer);
  }
  return layer;
}

function clearExitGhost(key) {
  if (!key) return null;
  const entry = activeGhostEntries.get(key);
  if (!entry) return null;
  activeGhostEntries.delete(key);
  const live = readLiveClipState(entry.clone);
  let progress = null;
  try {
    const timing = entry.anim && entry.anim.effect && typeof entry.anim.effect.getComputedTiming === 'function'
      ? entry.anim.effect.getComputedTiming()
      : null;
    if (timing && typeof timing.progress === 'number' && Number.isFinite(timing.progress)) {
      progress = clamp(timing.progress, 0, 1);
    }
  } catch {
    progress = null;
  }
  try {
    if (entry.anim) entry.anim.cancel();
  } catch {
    // Ignore cancel failures.
  }
  if (entry.shell && typeof entry.shell.remove === 'function') {
    entry.shell.remove();
  }
  if (progress === null && !live) return null;
  return { progress, live };
}

function stripCloneInteractivity(rootNode, origNode) {
  if (!rootNode) return;
  if (typeof rootNode.removeAttribute === 'function') {
    rootNode.removeAttribute('id');
    rootNode.setAttribute('aria-hidden', 'true');
  }
  rootNode.tabIndex = -1;
  if (typeof rootNode.querySelectorAll === 'function') {
    for (const node of rootNode.querySelectorAll('[id]')) {
      node.removeAttribute('id');
    }
    const origTas = origNode && typeof origNode.querySelectorAll === 'function'
      ? Array.from(origNode.querySelectorAll('textarea'))
      : [];
    const cloneTas = Array.from(rootNode.querySelectorAll('textarea'));
    for (let i = 0; i < cloneTas.length; i += 1) {
      if (origTas[i]) {
        cloneTas[i].value = origTas[i].value;
      }
      cloneTas[i].tabIndex = -1;
    }
  }
}

function spawnExitGhost(
  el,
  {
    key = '',
    scrollContainer = null,
    overlayHost = null,
    mode = 'clip-up',
    radius = '0px',
    duration = MOTION_DURATIONS.exitBase,
    easing = MOTION_EASINGS.exit,
  } = {}
) {
  if (
    !el ||
    !overlayHost ||
    prefersReducedMotion() ||
    !canAnimateElement(el) ||
    typeof el.cloneNode !== 'function' ||
    typeof el.getBoundingClientRect !== 'function' ||
    typeof overlayHost.getBoundingClientRect !== 'function'
  ) {
    if (key) clearExitGhost(key);
    return null;
  }

  const elRect = el.getBoundingClientRect();
  if (!elRect || elRect.width < 1 || elRect.height < 1) {
    if (key) clearExitGhost(key);
    return null;
  }

  const hostRect = overlayHost.getBoundingClientRect();
  const clipEl = scrollContainer && typeof scrollContainer.getBoundingClientRect === 'function'
    ? scrollContainer
    : overlayHost;
  const clipRect = clipEl.getBoundingClientRect();
  const layer = ensureGhostOverlayHost(overlayHost);
  if (!layer) return null;

  if (key) clearExitGhost(key);
  // Read live computed clip/opacity/offset before cancelling so spring mid-flight interrupts stay seamless.
  const liveReveal = activeClipAnims.has(el) ? readLiveClipState(el) : null;
  const interruptedReveal = cancelTrackedAnimation(activeClipAnims, el);

  const shell = document.createElement('div');
  shell.className = 'motion-ghost-clip';
  shell.style.left = `${(clipRect.left - hostRect.left).toFixed(2)}px`;
  shell.style.top = `${(clipRect.top - hostRect.top).toFixed(2)}px`;
  shell.style.width = `${clipRect.width.toFixed(2)}px`;
  shell.style.height = `${clipRect.height.toFixed(2)}px`;

  const clone = el.cloneNode(true);
  stripCloneInteractivity(clone, el);
  clone.style.position = 'absolute';
  clone.style.left = `${(elRect.left - clipRect.left).toFixed(2)}px`;
  clone.style.top = `${(elRect.top - clipRect.top).toFixed(2)}px`;
  clone.style.width = `${elRect.width.toFixed(2)}px`;
  clone.style.height = `${elRect.height.toFixed(2)}px`;
  clone.style.margin = '0';
  clone.style.pointerEvents = 'none';
  clone.style.boxSizing = 'border-box';

  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const cs = window.getComputedStyle(el);
    if (cs) {
      clone.style.background = cs.background;
      clone.style.borderRadius = cs.borderRadius;
      clone.style.border = cs.border;
      clone.style.boxShadow = cs.boxShadow;
      clone.style.padding = cs.padding;
    }
  }

  shell.appendChild(clone);
  layer.appendChild(shell);

  const startOpacity = liveReveal
    ? Number(clamp(liveReveal.opacity, 0.05, 1).toFixed(2))
    : interruptedReveal !== null
      ? Number(clamp(interruptedReveal, 0.05, 1).toFixed(2))
      : 1;
  const startClipPct = liveReveal
    ? Math.round(liveReveal.clipPct)
    : interruptedReveal !== null
      ? Math.round((1 - interruptedReveal) * 100)
      : 0;
  const startOffsetY = liveReveal
    ? Number(liveReveal.offsetY.toFixed(2))
    : interruptedReveal !== null
      ? Number((-4 * (1 - interruptedReveal)).toFixed(2))
      : 0;

  let frames;
  if (mode === 'chip-pop') {
    frames = [
      { opacity: startOpacity, transform: 'scale(1)' },
      { opacity: 0, transform: 'scale(0.90)' },
    ];
  } else if (mode === 'fade-up') {
    frames = [
      { opacity: startOpacity, transform: `translate3d(0, ${startOffsetY}px, 0)` },
      { opacity: 0, transform: 'translate3d(0, -4px, 0)' },
    ];
  } else {
    frames = [
      {
        opacity: startOpacity,
        clipPath: `inset(0px 0px ${startClipPct}% 0px round ${radius})`,
        transform: `translate3d(0, ${startOffsetY}px, 0)`,
      },
      { opacity: 0, clipPath: `inset(0px 0px 100% 0px round ${radius})`, transform: 'translate3d(0, -4px, 0)' },
    ];
  }

  const anim = clone.animate(frames, { duration, easing, fill: 'forwards' });
  const entry = { shell, clone, anim };
  if (key) activeGhostEntries.set(key, entry);

  const cleanup = () => {
    if (key && activeGhostEntries.get(key) === entry) {
      activeGhostEntries.delete(key);
    }
    if (shell.parentElement) shell.remove();
  };
  if (anim && anim.finished && typeof anim.finished.then === 'function') {
    anim.finished.then(cleanup, cleanup);
  } else {
    cleanup();
  }
  return anim;
}

function animateClipReveal(
  el,
  {
    key = '',
    radius = '0px',
    offsetY = -4,
    duration = MOTION_DURATIONS.enterBase,
    easing = MOTION_EASINGS.springCrisp,
  } = {}
) {
  if (!canAnimateElement(el)) {
    if (key) clearExitGhost(key);
    return null;
  }
  const interruptedGhost = key ? clearExitGhost(key) : null;
  cancelTrackedAnimation(activeClipAnims, el);

  if (prefersReducedMotion()) {
    const anim = el.animate([{ opacity: 0 }, { opacity: 1 }], {
      duration: MOTION_DURATIONS.reduced,
      easing: MOTION_EASINGS.out,
    });
    return trackAnimation(activeClipAnims, el, anim);
  }

  // If interrupting a mid-flight collapse, resume seamlessly from live visual coverage (or linear fallback).
  const liveGhost = interruptedGhost?.live || null;
  const interruptedProgress = interruptedGhost?.progress ?? null;
  const startClipPct = liveGhost
    ? Math.round(liveGhost.clipPct)
    : interruptedProgress !== null
      ? Math.round(interruptedProgress * 100)
      : 100;
  const startOpacity = liveGhost
    ? Number(clamp(liveGhost.opacity, 0, 1).toFixed(2))
    : interruptedProgress !== null
      ? Number((1 - interruptedProgress).toFixed(2))
      : 0;
  const startY = liveGhost
    ? Number(liveGhost.offsetY.toFixed(2))
    : interruptedProgress !== null
      ? Number((offsetY * interruptedProgress).toFixed(2))
      : offsetY;

  const anim = el.animate(
    [
      {
        opacity: startOpacity,
        clipPath: `inset(0px 0px ${startClipPct}% 0px round ${radius})`,
        transform: `translate3d(0, ${startY}px, 0)`,
      },
      {
        opacity: 1,
        clipPath: `inset(0px 0px 0% 0px round ${radius})`,
        transform: 'translate3d(0, 0, 0)',
      },
    ],
    { duration, easing }
  );
  return trackAnimation(activeClipAnims, el, anim);
}

// --- 5. Zero-Reflow Drawer Toggle (FLIP siblings + clip reveal / ghost exit) ---
function animateDrawerToggle(
  drawerEl,
  isOpen,
  siblingEls,
  {
    key = 'drawer',
    scrollContainer = null,
    overlayHost = null,
    onMutate = null,
    onDone = null,
    radius = '0px',
  } = {}
) {
  const siblings = Array.isArray(siblingEls) ? siblingEls.filter(Boolean) : [];
  const prevRects = captureRects(siblings);
  let exitAnim = null;

  if (!isOpen && drawerEl && overlayHost) {
    exitAnim = spawnExitGhost(drawerEl, {
      key,
      scrollContainer,
      overlayHost,
      mode: 'clip-up',
      radius,
      duration: MOTION_DURATIONS.exitBase,
      easing: MOTION_EASINGS.exit,
    });
  }

  if (typeof onMutate === 'function') onMutate();

  if (isOpen && drawerEl) {
    const revealAnim = animateClipReveal(drawerEl, {
      key,
      radius,
      offsetY: -6,
      duration: MOTION_DURATIONS.enterBase,
      easing: MOTION_EASINGS.springCrisp,
    });
    playFlip(prevRects, siblings, {
      duration: MOTION_DURATIONS.enterBase,
      easing: MOTION_EASINGS.springCrisp,
    });
    if (typeof onDone === 'function') {
      if (revealAnim && revealAnim.finished && typeof revealAnim.finished.then === 'function') {
        revealAnim.finished.then(() => onDone(), () => onDone());
      } else {
        onDone();
      }
    }
    return revealAnim;
  }

  playFlip(prevRects, siblings, {
    duration: MOTION_DURATIONS.exitBase,
    easing: MOTION_EASINGS.exit,
  });
  if (typeof onDone === 'function') {
    if (exitAnim && exitAnim.finished && typeof exitAnim.finished.then === 'function') {
      exitAnim.finished.then(() => onDone(), () => onDone());
    } else {
      onDone();
    }
  }
  return exitAnim;
}

// --- 6. Interruptible Directional View Transition (Never clobbers CSS scroll() animations!) ---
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

// --- 7. Numeric Micro-Tick (paired with tabular-nums) & Validation Shake ---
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

// --- 8. Dialog Spatial Origin Projection (Direction Conservation) ---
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

function clearDialogOrigin(dialogEl) {
  if (!dialogEl || !dialogEl.style || typeof dialogEl.style.removeProperty !== 'function') return;
  dialogEl.style.removeProperty('--modal-tx');
  dialogEl.style.removeProperty('--modal-ty');
  dialogEl.style.removeProperty('--modal-origin');
}

// --- 9. Direct Manipulation Zoom & Pan Surface (1:1 Drag, Rubber-Banding, Velocity Projection, Interruptible) ---
function attachZoomPanSurface(
  viewportEl,
  contentEl,
  {
    minScale = 1,
    maxScale = 4,
    toggleScale = 2,
    allowClickToggle = true,
    showHud = false,
    onScaleChange = null,
  } = {}
) {
  if (
    !viewportEl ||
    !contentEl ||
    typeof viewportEl.addEventListener !== 'function' ||
    typeof window === 'undefined'
  ) {
    return {
      setZoom() {},
      toggleZoom() {},
      reset() {},
      getState: () => ({ scale: 1, tx: 0, ty: 0 }),
      destroy() {},
    };
  }

  let scale = 1;
  let tx = 0;
  let ty = 0;
  let vs = 0;
  let vx = 0;
  let vy = 0;
  let targetScale = null;
  let targetTx = null;
  let targetTy = null;
  let rafId = 0;
  let lastFrameTime = 0;

  let dragging = false;
  let dragPointerId = null;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragOriginTx = 0;
  let dragOriginTy = 0;
  let dragMoved = false;
  let suppressClick = false;
  const samples = [];
  const activePointers = new Map();
  let pinching = false;
  let pinchStartDist = 0;
  let pinchStartScale = 1;
  let pinchOriginTx = 0;
  let pinchOriginTy = 0;
  let pinchStartMidX = 0;
  let pinchStartMidY = 0;

  viewportEl.classList.add('zoom-pan-viewport');
  contentEl.classList.add('zoom-pan-content');

  let hudBtn = null;
  if (showHud && typeof document !== 'undefined' && typeof document.createElement === 'function' && typeof viewportEl.appendChild === 'function') {
    hudBtn = document.createElement('button');
    hudBtn.type = 'button';
    hudBtn.className = 'zoom-hud';
    hudBtn.dataset.liquidGlass = '1';
    hudBtn.tabIndex = -1;
    hudBtn.inert = true;
    hudBtn.setAttribute('aria-hidden', 'true');
    hudBtn.setAttribute('aria-label', '重置缩放为 100%');
    hudBtn.title = '点击或按 0 恢复 100%';
    hudBtn.textContent = '100% · 重置';
    hudBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setZoom(1);
    });
    viewportEl.appendChild(hudBtn);
    registerLiquidGlass(hudBtn);
  }

  function getBounds(s = scale) {
    const vpW = viewportEl.clientWidth || 1;
    const vpH = viewportEl.clientHeight || 1;
    const baseW = contentEl.offsetWidth || vpW;
    const baseH = contentEl.offsetHeight || vpH;
    return {
      vpW,
      vpH,
      baseW,
      baseH,
      maxTx: Math.max(0, (baseW * s - vpW) * 0.5),
      maxTy: Math.max(0, (baseH * s - vpH) * 0.5),
    };
  }

  function applyTransform() {
    if (!contentEl.style) return;
    if (Math.abs(scale - 1) < 0.001 && Math.abs(tx) < 0.1 && Math.abs(ty) < 0.1) {
      contentEl.style.transform = '';
    } else {
      contentEl.style.transform = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${scale.toFixed(4)})`;
    }
    const zoomed = scale > 1.02;
    viewportEl.classList.toggle('is-zoomed', zoomed);
    viewportEl.classList.toggle('is-dragging', dragging);
    contentEl.classList.toggle('is-zoomed', zoomed);
    if (hudBtn) {
      const pct = Math.round(scale * 100);
      hudBtn.textContent = `${pct}% · 重置`;
      if (!zoomed && typeof document !== 'undefined' && document.activeElement === hudBtn) {
        const focusHost =
          (typeof viewportEl.closest === 'function' && viewportEl.closest('dialog, [tabindex]')) ||
          viewportEl;
        if (focusHost && focusHost !== hudBtn && typeof focusHost.focus === 'function') {
          focusHost.focus({ preventScroll: true });
        }
        if (document.activeElement === hudBtn && typeof hudBtn.blur === 'function') {
          hudBtn.blur();
        }
      }
      hudBtn.inert = !zoomed;
      hudBtn.tabIndex = zoomed ? 0 : -1;
      hudBtn.setAttribute('aria-hidden', String(!zoomed));
      hudBtn.setAttribute('aria-label', `当前缩放 ${pct}%，点击重置为 100%`);
    }
    if (typeof onScaleChange === 'function') {
      onScaleChange({ scale, zoomed, tx, ty });
    }
  }

  function stopLoop() {
    if (rafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
    }
    rafId = 0;
    lastFrameTime = 0;
  }

  function startLoop() {
    if (rafId || typeof requestAnimationFrame !== 'function') return;
    lastFrameTime = motionNow();
    const tick = (now) => {
      rafId = 0;
      const dt = Math.min(0.032, Math.max(0.001, (now - lastFrameTime) / 1000));
      lastFrameTime = now;

      let settled = true;

      if (targetScale !== null) {
        const resS = stepSpring(scale, vs, targetScale, dt, SPRING_PRESETS.crisp);
        scale = resS.pos;
        vs = resS.vel;
        if (Math.abs(scale - targetScale) > 0.002 || Math.abs(vs) > 0.02) settled = false;
        else {
          scale = targetScale;
          vs = 0;
          targetScale = null;
        }
      } else if (scale < minScale || scale > maxScale) {
        const clampedS = clamp(scale, minScale, maxScale);
        const resS = stepSpring(scale, vs, clampedS, dt, SPRING_PRESETS.gentle);
        scale = resS.pos;
        vs = resS.vel;
        if (Math.abs(scale - clampedS) > 0.002 || Math.abs(vs) > 0.02) settled = false;
        else {
          scale = clampedS;
          vs = 0;
        }
      } else {
        vs = 0;
      }

      const { maxTx, maxTy } = getBounds(scale);

      if (targetTx !== null && targetTy !== null) {
        const clampedTargetX = clamp(targetTx, -maxTx, maxTx);
        const clampedTargetY = clamp(targetTy, -maxTy, maxTy);
        const rx = stepSpring(tx, vx, clampedTargetX, dt, SPRING_PRESETS.crisp);
        const ry = stepSpring(ty, vy, clampedTargetY, dt, SPRING_PRESETS.crisp);
        tx = rx.pos;
        vx = rx.vel;
        ty = ry.pos;
        vy = ry.vel;
        if (
          Math.abs(tx - clampedTargetX) > 0.25 ||
          Math.abs(ty - clampedTargetY) > 0.25 ||
          Math.hypot(vx, vy) > 6
        ) {
          settled = false;
        } else {
          tx = clampedTargetX;
          ty = clampedTargetY;
          vx = 0;
          vy = 0;
          targetTx = null;
          targetTy = null;
        }
      } else {
        // X axis: free momentum inside bounds, critically-damped spring outside bounds.
        if (tx < -maxTx || tx > maxTx) {
          const boundX = clamp(tx, -maxTx, maxTx);
          const rx = stepSpring(tx, vx, boundX, dt, SPRING_PRESETS.gentle);
          tx = rx.pos;
          vx = rx.vel;
          if (Math.abs(tx - boundX) > 0.2 || Math.abs(vx) > 5) settled = false;
          else {
            tx = boundX;
            vx = 0;
          }
        } else if (Math.abs(vx) > 6) {
          const decay = Math.exp(-4.5 * dt);
          tx += vx * dt;
          vx *= decay;
          if (tx < -maxTx || tx > maxTx) {
            vx *= 0.45;
          }
          settled = false;
        } else {
          vx = 0;
        }

        // Y axis: free momentum inside bounds, critically-damped spring outside bounds.
        if (ty < -maxTy || ty > maxTy) {
          const boundY = clamp(ty, -maxTy, maxTy);
          const ry = stepSpring(ty, vy, boundY, dt, SPRING_PRESETS.gentle);
          ty = ry.pos;
          vy = ry.vel;
          if (Math.abs(ty - boundY) > 0.2 || Math.abs(vy) > 5) settled = false;
          else {
            ty = boundY;
            vy = 0;
          }
        } else if (Math.abs(vy) > 6) {
          const decay = Math.exp(-4.5 * dt);
          ty += vy * dt;
          vy *= decay;
          if (ty < -maxTy || ty > maxTy) {
            vy *= 0.45;
          }
          settled = false;
        } else {
          vy = 0;
        }
      }

      applyTransform();
      if (!settled) {
        rafId = requestAnimationFrame(tick);
      }
    };
    rafId = requestAnimationFrame(tick);
  }

  function computeAnchoredTranslation(nextScale, anchor) {
    if (!anchor || typeof viewportEl.getBoundingClientRect !== 'function') {
      const { maxTx, maxTy } = getBounds(nextScale);
      return {
        x: clamp(tx * (nextScale / scale), -maxTx, maxTx),
        y: clamp(ty * (nextScale / scale), -maxTy, maxTy),
      };
    }
    const vpRect = viewportEl.getBoundingClientRect();
    const ox = anchor.clientX - (vpRect.left + vpRect.width * 0.5);
    const oy = anchor.clientY - (vpRect.top + vpRect.height * 0.5);
    const ratio = nextScale / scale;
    const { maxTx, maxTy } = getBounds(nextScale);
    return {
      x: clamp(ox - (ox - tx) * ratio, -maxTx, maxTx),
      y: clamp(oy - (oy - ty) * ratio, -maxTy, maxTy),
    };
  }

  function getPinchGeometry() {
    const pts = Array.from(activePointers.values());
    const p1 = pts[0];
    const p2 = pts[1];
    return {
      dist: Math.max(1, Math.hypot(p2.clientX - p1.clientX, p2.clientY - p1.clientY)),
      midX: (p1.clientX + p2.clientX) * 0.5,
      midY: (p1.clientY + p2.clientY) * 0.5,
    };
  }

  function setZoom(nextScale, { anchor = null, immediate = false } = {}) {
    const clamped = clamp(nextScale, minScale, maxScale);
    const nextPos = clamped <= 1.001 ? { x: 0, y: 0 } : computeAnchoredTranslation(clamped, anchor);
    const preserveVelocity = Boolean(rafId && !immediate && !prefersReducedMotion());
    stopLoop();
    dragging = false;
    dragPointerId = null;
    pinching = false;
    activePointers.clear();
    if (!preserveVelocity) {
      vs = 0;
      vx = 0;
      vy = 0;
    }
    if (immediate || prefersReducedMotion() || typeof requestAnimationFrame !== 'function') {
      vs = 0;
      vx = 0;
      vy = 0;
      scale = clamped;
      tx = nextPos.x;
      ty = nextPos.y;
      targetScale = null;
      targetTx = null;
      targetTy = null;
      applyTransform();
      return;
    }
    targetScale = clamped;
    targetTx = nextPos.x;
    targetTy = nextPos.y;
    startLoop();
  }

  function toggleZoom(anchor = null) {
    const effectiveScale = targetScale !== null ? targetScale : scale;
    if (effectiveScale > 1.02) setZoom(1, { anchor });
    else setZoom(toggleScale, { anchor });
  }

  function reset(immediate = true) {
    setZoom(1, { immediate });
  }

  const onPointerDown = (e) => {
    if (!e || (typeof e.button === 'number' && e.button !== 0)) return;
    if (e.target && typeof e.target.closest === 'function' && e.target.closest('button')) return;
    // Immediately interrupt any running momentum glide or spring rebound at current rendered pixel!
    stopLoop();
    targetScale = null;
    targetTx = null;
    targetTy = null;
    vs = 0;
    vx = 0;
    vy = 0;

    const ptrId = typeof e.pointerId === 'number' ? e.pointerId : null;
    if (ptrId !== null) {
      activePointers.set(ptrId, { clientX: e.clientX, clientY: e.clientY });
      if (typeof viewportEl.setPointerCapture === 'function') {
        try {
          viewportEl.setPointerCapture(ptrId);
        } catch {
          // Ignore capture errors on synthetic events.
        }
      }
    }

    if (activePointers.size >= 2) {
      dragging = false;
      dragPointerId = null;
      pinching = true;
      dragMoved = true;
      const geom = getPinchGeometry();
      pinchStartDist = geom.dist;
      pinchStartScale = scale;
      pinchOriginTx = tx;
      pinchOriginTy = ty;
      pinchStartMidX = geom.midX;
      pinchStartMidY = geom.midY;
      samples.length = 0;
      samples.push({ x: tx, y: ty, t: motionNow() });
      applyTransform();
      return;
    }

    dragging = true;
    dragMoved = false;
    dragPointerId = ptrId;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    dragOriginTx = tx;
    dragOriginTy = ty;
    samples.length = 0;
    samples.push({ x: tx, y: ty, t: motionNow() });
    applyTransform();
  };

  const onPointerMove = (e) => {
    if (!e) return;
    const ptrId = typeof e.pointerId === 'number' ? e.pointerId : null;
    if (ptrId !== null && activePointers.has(ptrId)) {
      activePointers.set(ptrId, { clientX: e.clientX, clientY: e.clientY });
    }

    if (pinching && activePointers.size >= 2) {
      const { dist, midX, midY } = getPinchGeometry();
      const rawScale = pinchStartScale * (dist / Math.max(1, pinchStartDist));
      let nextScale;
      if (prefersReducedMotion()) {
        nextScale = clamp(rawScale, minScale, maxScale);
      } else if (rawScale < minScale) {
        nextScale = Math.max(minScale * 0.85, minScale - rubberBandOffset(minScale - rawScale, minScale * 0.45));
      } else if (rawScale > maxScale) {
        nextScale = Math.min(maxScale * 1.15, maxScale + rubberBandOffset(rawScale - maxScale, maxScale * 0.45));
      } else {
        nextScale = rawScale;
      }

      const vpRect = typeof viewportEl.getBoundingClientRect === 'function'
        ? viewportEl.getBoundingClientRect()
        : { left: 0, top: 0, width: viewportEl.clientWidth || 1, height: viewportEl.clientHeight || 1 };
      const ox0 = pinchStartMidX - (vpRect.left + vpRect.width * 0.5);
      const oy0 = pinchStartMidY - (vpRect.top + vpRect.height * 0.5);
      const ratio = nextScale / Math.max(0.01, pinchStartScale);
      const rawTx = ox0 - (ox0 - pinchOriginTx) * ratio + (midX - pinchStartMidX);
      const rawTy = oy0 - (oy0 - pinchOriginTy) * ratio + (midY - pinchStartMidY);
      const { vpW, vpH, maxTx, maxTy } = getBounds(nextScale);

      scale = nextScale;
      if (prefersReducedMotion()) {
        tx = clamp(rawTx, -maxTx, maxTx);
        ty = clamp(rawTy, -maxTy, maxTy);
      } else {
        tx = Math.abs(rawTx) > maxTx
          ? Math.sign(rawTx) * (maxTx + rubberBandOffset(Math.abs(rawTx) - maxTx, vpW * 0.45))
          : rawTx;
        ty = Math.abs(rawTy) > maxTy
          ? Math.sign(rawTy) * (maxTy + rubberBandOffset(Math.abs(rawTy) - maxTy, vpH * 0.45))
          : rawTy;
      }

      const now = motionNow();
      samples.push({ x: tx, y: ty, t: now });
      while (samples.length > 6 && now - samples[0].t > 90) {
        samples.shift();
      }
      applyTransform();
      return;
    }

    if (!dragging) return;
    if (dragPointerId !== null && ptrId !== null && ptrId !== dragPointerId) return;
    const dx = e.clientX - dragStartX;
    const dy = e.clientY - dragStartY;
    if (!dragMoved && Math.hypot(dx, dy) >= 5) {
      dragMoved = true;
    }
    if (!dragMoved) return;

    const { vpW, vpH, maxTx, maxTy } = getBounds(scale);
    const rawTx = dragOriginTx + dx;
    const rawTy = dragOriginTy + dy;

    if (prefersReducedMotion()) {
      tx = clamp(rawTx, -maxTx, maxTx);
      ty = clamp(rawTy, -maxTy, maxTy);
    } else {
      const resistX = Math.abs(rawTx) > maxTx
        ? Math.sign(rawTx) * (maxTx + rubberBandOffset(Math.abs(rawTx) - maxTx, vpW * 0.45))
        : rawTx;
      const resistY = Math.abs(rawTy) > maxTy
        ? Math.sign(rawTy) * (maxTy + rubberBandOffset(Math.abs(rawTy) - maxTy, vpH * 0.45))
        : rawTy;
      tx = resistX;
      ty = resistY;
    }

    const now = motionNow();
    samples.push({ x: tx, y: ty, t: now });
    while (samples.length > 6 && now - samples[0].t > 90) {
      samples.shift();
    }
    applyTransform();
  };

  const onPointerUp = (e) => {
    const ptrId = e && typeof e.pointerId === 'number' ? e.pointerId : null;
    if (ptrId !== null) {
      activePointers.delete(ptrId);
      if (typeof viewportEl.releasePointerCapture === 'function') {
        try {
          viewportEl.releasePointerCapture(ptrId);
        } catch {
          // Ignore release errors.
        }
      }
    }

    if (pinching) {
      suppressClick = true;
      setTimeout(() => {
        suppressClick = false;
      }, 0);
      if (activePointers.size === 1) {
        const [remId, remPos] = activePointers.entries().next().value;
        pinching = false;
        dragging = true;
        dragMoved = true;
        dragPointerId = remId;
        dragStartX = remPos.clientX;
        dragStartY = remPos.clientY;
        dragOriginTx = tx;
        dragOriginTy = ty;
        samples.length = 0;
        samples.push({ x: tx, y: ty, t: motionNow() });
        applyTransform();
        return;
      }
      if (activePointers.size >= 2) {
        const geom = getPinchGeometry();
        pinchStartDist = geom.dist;
        pinchStartScale = scale;
        pinchOriginTx = tx;
        pinchOriginTy = ty;
        pinchStartMidX = geom.midX;
        pinchStartMidY = geom.midY;
        return;
      }
      pinching = false;
      dragging = false;
      dragPointerId = null;
      const { maxTx, maxTy } = getBounds(clamp(scale, minScale, maxScale));
      if (prefersReducedMotion() || typeof requestAnimationFrame !== 'function') {
        scale = clamp(scale, minScale, maxScale);
        const clampedBounds = getBounds(scale);
        tx = clamp(tx, -clampedBounds.maxTx, clampedBounds.maxTx);
        ty = clamp(ty, -clampedBounds.maxTy, clampedBounds.maxTy);
        applyTransform();
      } else if (scale < minScale || scale > maxScale || Math.abs(tx) > maxTx || Math.abs(ty) > maxTy) {
        startLoop();
      } else {
        applyTransform();
      }
      return;
    }

    if (!dragging) return;
    if (dragPointerId !== null && ptrId !== null && ptrId !== dragPointerId) return;
    const wasMoved = dragMoved;
    dragging = false;
    dragPointerId = null;

    if (wasMoved) {
      suppressClick = true;
      setTimeout(() => {
        suppressClick = false;
      }, 0);
      const now = motionNow();
      const oldest = samples.find((s) => now - s.t <= 90) || samples[0];
      const latest = samples[samples.length - 1];
      const dtSec = oldest && latest ? (latest.t - oldest.t) / 1000 : 0;
      if (!prefersReducedMotion() && dtSec > 0.008) {
        vx = clamp((latest.x - oldest.x) / dtSec, -2600, 2600);
        vy = clamp((latest.y - oldest.y) / dtSec, -2600, 2600);
      } else {
        vx = 0;
        vy = 0;
      }
      const { maxTx, maxTy } = getBounds(scale);
      if (prefersReducedMotion()) {
        scale = clamp(scale, minScale, maxScale);
        tx = clamp(tx, -maxTx, maxTx);
        ty = clamp(ty, -maxTy, maxTy);
        applyTransform();
      } else if (scale < minScale || scale > maxScale || Math.abs(tx) > maxTx || Math.abs(ty) > maxTy || Math.hypot(vx, vy) > 12) {
        startLoop();
      } else {
        applyTransform();
      }
    } else {
      applyTransform();
    }
  };

  const onWheel = (e) => {
    if (!e) return;
    const wantZoom = e.ctrlKey || scale > 1.02;
    if (!wantZoom) return;
    e.preventDefault();
    stopLoop();
    targetScale = null;
    targetTx = null;
    targetTy = null;
    vs = 0;
    const factor = Math.exp(-e.deltaY * 0.0022);
    const nextRaw = scale * factor;
    const nextClamped = clamp(nextRaw, minScale, maxScale);
    const nextPos = nextClamped <= 1.001
      ? { x: 0, y: 0 }
      : computeAnchoredTranslation(nextClamped, { clientX: e.clientX, clientY: e.clientY });
    scale = nextClamped;
    tx = nextPos.x;
    ty = nextPos.y;
    applyTransform();
  };

  const onClick = (e) => {
    if (!allowClickToggle || suppressClick) return;
    if (e && e.target && typeof e.target.closest === 'function' && e.target.closest('button')) return;
    toggleZoom(e ? { clientX: e.clientX, clientY: e.clientY } : null);
  };

  const onDragStart = (e) => {
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
  };

  viewportEl.addEventListener('pointerdown', onPointerDown);
  viewportEl.addEventListener('pointermove', onPointerMove);
  viewportEl.addEventListener('pointerup', onPointerUp);
  viewportEl.addEventListener('pointercancel', onPointerUp);
  viewportEl.addEventListener('wheel', onWheel, { passive: false });
  contentEl.addEventListener('click', onClick);
  contentEl.addEventListener('dragstart', onDragStart);

  return {
    setZoom,
    toggleZoom,
    reset,
    getState: () => ({ scale, tx, ty, zoomed: scale > 1.02 }),
    destroy() {
      stopLoop();
      activePointers.clear();
      pinching = false;
      dragging = false;
      if (typeof viewportEl.removeEventListener === 'function') {
        viewportEl.removeEventListener('pointerdown', onPointerDown);
        viewportEl.removeEventListener('pointermove', onPointerMove);
        viewportEl.removeEventListener('pointerup', onPointerUp);
        viewportEl.removeEventListener('pointercancel', onPointerUp);
        viewportEl.removeEventListener('wheel', onWheel);
      }
      if (typeof contentEl.removeEventListener === 'function') {
        contentEl.removeEventListener('click', onClick);
        contentEl.removeEventListener('dragstart', onDragStart);
      }
      viewportEl.classList.remove('zoom-pan-viewport', 'is-zoomed', 'is-dragging');
      contentEl.classList.remove('zoom-pan-content', 'is-zoomed');
      if (hudBtn && typeof hudBtn.remove === 'function') hudBtn.remove();
      hudBtn = null;
      if (contentEl.style) contentEl.style.transform = '';
    },
  };
}

// --- 10. Horizontal Strip Edge Rubber-Banding (Roots Bar / Breadcrumbs) ---
function attachHorizontalRubberBand(scrollEl) {
  if (!scrollEl || typeof scrollEl.addEventListener !== 'function') return () => {};

  let rawOverscroll = 0;
  let overscroll = 0;
  let settleTimer = null;
  const reboundAnims = new Set();

  const cancelReboundAnims = () => {
    for (const anim of reboundAnims) {
      try {
        anim.cancel();
      } catch {
        // Ignore already-finished animations.
      }
    }
    reboundAnims.clear();
  };

  const applyOverscroll = (px) => {
    overscroll = px;
    const children = scrollEl.children || [];
    const transform = Math.abs(px) < 0.1 ? '' : `translate3d(${px.toFixed(2)}px, 0, 0)`;
    for (const ch of children) {
      if (ch.style) ch.style.transform = transform;
    }
  };

  const rebound = () => {
    settleTimer = null;
    rawOverscroll = 0;
    if (Math.abs(overscroll) < 0.2) {
      applyOverscroll(0);
      return;
    }
    const startPx = overscroll;
    overscroll = 0;
    cancelReboundAnims();
    const children = Array.from(scrollEl.children || []);
    for (const ch of children) {
      if (ch.style) ch.style.transform = '';
      if (canAnimateElement(ch) && !prefersReducedMotion()) {
        const anim = ch.animate(
          [
            { transform: `translate3d(${startPx.toFixed(2)}px, 0, 0)` },
            { transform: 'translate3d(0, 0, 0)' },
          ],
          { duration: MOTION_DURATIONS.enterBase, easing: MOTION_EASINGS.springGentle }
        );
        if (anim) {
          reboundAnims.add(anim);
          const done = () => reboundAnims.delete(anim);
          if (anim.finished && typeof anim.finished.then === 'function') {
            anim.finished.then(done, done);
          }
        }
      }
    }
  };

  const readLiveChildOffsetX = () => {
    const first = scrollEl.children && scrollEl.children[0];
    if (!first || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return 0;
    const tr = window.getComputedStyle(first)?.transform;
    if (!tr || tr === 'none') return 0;
    const m = tr.match(/^matrix\(([^)]+)\)$/);
    if (!m) return 0;
    const vals = m[1].split(',').map(Number);
    return vals.length === 6 && Number.isFinite(vals[4]) ? vals[4] : 0;
  };

  const onWheel = (e) => {
    if (!e || e.ctrlKey || prefersReducedMotion()) return;
    const maxScroll = Math.max(0, (scrollEl.scrollWidth || 0) - (scrollEl.clientWidth || 0));
    if (maxScroll <= 0) return;
    const dx = Number(e.deltaX) || 0;
    const dy = Number(e.deltaY) || 0;
    const primary = Math.abs(dx) >= Math.abs(dy) ? dx : dy;
    if (!primary) return;

    const atStart = (scrollEl.scrollLeft || 0) <= 0 && primary < 0;
    const atEnd = (scrollEl.scrollLeft || 0) >= maxScroll - 1 && primary > 0;
    if (!atStart && !atEnd) {
      rawOverscroll = 0;
      if (Math.abs(overscroll) > 0.1) applyOverscroll(0);
      return;
    }

    const rbDim = 120;
    const rbCoeff = 0.55;
    if (reboundAnims.size > 0) {
      // Seamlessly continue from current rendered rebound frame rather than snapping to 0.
      const liveX = clamp(readLiveChildOffsetX(), -14, 14);
      cancelReboundAnims();
      overscroll = liveX;
      const absLive = Math.min(rbDim - 1, Math.abs(liveX));
      rawOverscroll = absLive > 0.1
        ? Math.sign(liveX) * clamp((rbDim * absLive) / (rbCoeff * (rbDim - absLive)), 0, 160)
        : 0;
    } else {
      cancelReboundAnims();
    }
    // Accumulate uncompressed delta first so small consecutive ticks stay strictly monotonic outward.
    rawOverscroll = clamp(rawOverscroll - primary * 0.22, -160, 160);
    const damped = clamp(rubberBandOffset(rawOverscroll, rbDim, rbCoeff), -14, 14);
    applyOverscroll(damped);
    clearTimeout(settleTimer);
    settleTimer = setTimeout(rebound, MOTION_DURATIONS.rubberBandSettle);
  };

  scrollEl.addEventListener('wheel', onWheel, { passive: true });
  return () => {
    clearTimeout(settleTimer);
    settleTimer = null;
    rawOverscroll = 0;
    cancelReboundAnims();
    if (typeof scrollEl.removeEventListener === 'function') {
      scrollEl.removeEventListener('wheel', onWheel);
    }
    applyOverscroll(0);
  };
}

// --- 9. Liquid Glass Surface Refraction Engine (80,000 CSS px² Circuit-Breaker) ---
const GLASS_REFRACT_MAX_AREA = 80000;
const liquidGlassElements = new Set();
let liquidGlassObserver = null;
let liquidGlassInitialized = false;

function allowLiquidGlassRefraction() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return !(
    window.matchMedia('(prefers-reduced-transparency: reduce)').matches ||
    window.matchMedia('(prefers-contrast: more)').matches ||
    window.matchMedia('(prefers-reduced-motion: reduce)').matches ||
    window.matchMedia('(forced-colors: active)').matches
  );
}

function ensureLiquidGlassFilterSvg() {
  if (typeof document === 'undefined' || typeof document.createElementNS !== 'function') return;
  if (typeof document.querySelector === 'function' && document.querySelector('svg[data-win-liquid-glass="1"]')) return;
  const svgNs = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNs, 'svg');
  svg.id = 'win-liquid-glass-svg';
  svg.dataset.winLiquidGlass = '1';
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('width', '0');
  svg.setAttribute('height', '0');
  svg.style.cssText = 'position:fixed;width:0;height:0;pointer-events:none;overflow:hidden;';

  const defs = document.createElementNS(svgNs, 'defs');
  const filter = document.createElementNS(svgNs, 'filter');
  filter.id = 'win-liquid-glass';
  filter.setAttribute('x', '0%');
  filter.setAttribute('y', '0%');
  filter.setAttribute('width', '100%');
  filter.setAttribute('height', '100%');
  filter.setAttribute('color-interpolation-filters', 'sRGB');

  // Neutral #808080 center (~84%) prevents text warping; gentle bezel gradient refracts only the outer rim.
  const bevelDataUri =
    "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100' preserveAspectRatio='none'%3E" +
    "%3Cdefs%3E%3ClinearGradient id='gx' x1='0%25' y1='0%25' x2='100%25' y2='0%25'%3E" +
    "%3Cstop offset='0%25' stop-color='%23ff8080' stop-opacity='0.7'/%3E%3Cstop offset='8%25' stop-color='%23808080' stop-opacity='0'/%3E" +
    "%3Cstop offset='92%25' stop-color='%23808080' stop-opacity='0'/%3E%3Cstop offset='100%25' stop-color='%23008080' stop-opacity='0.7'/%3E%3C/linearGradient%3E" +
    "%3ClinearGradient id='gy' x1='0%25' y1='0%25' x2='0%25' y2='100%25'%3E" +
    "%3Cstop offset='0%25' stop-color='%2380ff80' stop-opacity='0.7'/%3E%3Cstop offset='10%25' stop-color='%23808080' stop-opacity='0'/%3E" +
    "%3Cstop offset='90%25' stop-color='%23808080' stop-opacity='0'/%3E%3Cstop offset='100%25' stop-color='%23800080' stop-opacity='0.7'/%3E%3C/linearGradient%3E%3C/defs%3E" +
    "%3Crect width='100' height='100' fill='%23808080'/%3E" +
    "%3Crect width='100' height='100' fill='url(%23gx)'/%3E" +
    "%3Crect width='100' height='100' fill='url(%23gy)'/%3E%3C/svg%3E";

  const feImage = document.createElementNS(svgNs, 'feImage');
  feImage.setAttribute('href', bevelDataUri);
  feImage.setAttribute('x', '0');
  feImage.setAttribute('y', '0');
  feImage.setAttribute('width', '100%');
  feImage.setAttribute('height', '100%');
  feImage.setAttribute('preserveAspectRatio', 'none');
  feImage.setAttribute('result', 'bevelMap');

  const feDisp = document.createElementNS(svgNs, 'feDisplacementMap');
  feDisp.setAttribute('in', 'SourceGraphic');
  feDisp.setAttribute('in2', 'bevelMap');
  feDisp.setAttribute('scale', '4');
  feDisp.setAttribute('xChannelSelector', 'R');
  feDisp.setAttribute('yChannelSelector', 'G');

  filter.appendChild(feImage);
  filter.appendChild(feDisp);
  defs.appendChild(filter);
  svg.appendChild(defs);
  const host = document.body || document.documentElement;
  if (host && typeof host.appendChild === 'function') {
    host.appendChild(svg);
  }
}

function evaluateLiquidGlassElement(el) {
  if (!el || !el.dataset) return;
  if (el.isConnected === false) {
    liquidGlassElements.delete(el);
    return;
  }
  const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
  const area = rect ? rect.width * rect.height : 0;
  const allow = allowLiquidGlassRefraction();
  el.dataset.glassRefract = allow && area > 0 && area <= GLASS_REFRACT_MAX_AREA ? 'on' : 'off';
}

function registerLiquidGlass(el) {
  if (!el || !el.dataset) return;
  if (!el.dataset.liquidGlass) el.dataset.liquidGlass = '1';
  liquidGlassElements.add(el);
  if (liquidGlassInitialized) {
    if (liquidGlassObserver) liquidGlassObserver.observe(el);
    evaluateLiquidGlassElement(el);
  }
}

function initLiquidGlass() {
  if (
    typeof document === 'undefined' ||
    typeof document.createElementNS !== 'function' ||
    typeof ResizeObserver !== 'function' ||
    typeof window === 'undefined' ||
    typeof window.matchMedia !== 'function'
  ) {
    return;
  }
  ensureLiquidGlassFilterSvg();
  if (!liquidGlassInitialized) {
    liquidGlassInitialized = true;
    liquidGlassObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry && entry.target) evaluateLiquidGlassElement(entry.target);
      }
    });
    const refreshAll = () => {
      for (const el of Array.from(liquidGlassElements)) {
        evaluateLiquidGlassElement(el);
      }
    };
    for (const mq of [
      '(prefers-reduced-transparency: reduce)',
      '(prefers-contrast: more)',
      '(prefers-reduced-motion: reduce)',
      '(forced-colors: active)',
    ]) {
      const mql = window.matchMedia(mq);
      if (mql && typeof mql.addEventListener === 'function') {
        mql.addEventListener('change', refreshAll);
      }
    }
  }
  if (typeof document.querySelectorAll === 'function') {
    for (const el of document.querySelectorAll('[data-liquid-glass]')) {
      registerLiquidGlass(el);
    }
  }
}

// Auto-initialize zero-latency tactile press & liquid glass when loaded in a real document.
if (typeof document !== 'undefined') {
  initTactilePress(document);
  if (document.readyState === 'loading' && typeof document.addEventListener === 'function') {
    document.addEventListener('DOMContentLoaded', initLiquidGlass, { once: true });
  } else {
    initLiquidGlass();
  }
}

window.WinExplorerMotion = {
  SPRING_PRESETS,
  MOTION_DURATIONS,
  MOTION_EASINGS,
  prefersReducedMotion,
  rubberBandOffset,
  stepSpring,
  initTactilePress,
  initLiquidGlass,
  registerLiquidGlass,
  moveSlidingIndicator,
  captureRects,
  playFlip,
  spawnExitGhost,
  clearExitGhost,
  animateClipReveal,
  animateDrawerToggle,
  animateDirectionalEnter,
  animateNumericChange,
  shake,
  setDialogOrigin,
  clearDialogOrigin,
  attachZoomPanSurface,
  attachHorizontalRubberBand,
  hasActiveDownwardMotion,
  onDownwardMotionSettled,
};
