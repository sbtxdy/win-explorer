import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createBrowserSandbox, createPageSandbox } from './helpers/dom-sandbox.mjs';
import { answerInitialize, emitToolResult, flush, getTarget, installManualTimers, reply } from './helpers/ui-host.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

function loadMotionModule({ reducedMotion = false, withAnimations = false } = {}) {
  const env = createBrowserSandbox([], { strictIds: false });
  const { document, window } = env.sandbox;
  const animations = [];
  if (withAnimations) {
    const patchAnimate = (node) => {
      if (!node || typeof node !== 'object') return node;
      if (typeof node.animate !== 'function') {
        node.animate = (frames, opts) => {
          let cancelled = false;
          const anim = {
            target: node,
            frames,
            opts,
            playState: 'running',
            effect: {
              getComputedTiming: () => ({ progress: 0.45 }),
            },
            finished: new Promise(() => {}),
            cancel() {
              cancelled = true;
              anim.playState = 'idle';
            },
            get cancelled() {
              return cancelled;
            },
          };
          animations.push(anim);
          return anim;
        };
      }
      if (typeof node.cloneNode !== 'function') {
        node.cloneNode = () => {
          const clone = document.createElement(node.tagName || 'div');
          clone.className = node.className;
          patchAnimate(clone);
          return clone;
        };
      }
      return node;
    };
    const origCreate = document.createElement.bind(document);
    document.createElement = (tag) => patchAnimate(origCreate(tag));
  }

  window.matchMedia = (q) => ({
    matches: reducedMotion && String(q).includes('prefers-reduced-motion: reduce'),
  });
  window.innerWidth = 800;
  window.innerHeight = 600;
  window.getComputedStyle = () => ({
    opacity: '0.8',
    transform: 'matrix(1, 0, 0, 1, 6, 0)',
    background: 'transparent',
    borderRadius: '8px',
    border: 'none',
    boxShadow: 'none',
    padding: '0px',
  });
  env.sandbox.performance = { now: () => Date.now() };
  env.sandbox.WeakMap = WeakMap;
  env.sandbox.WeakSet = WeakSet;
  env.loadScript('ui/shared/motion.js');
  return { env, dom: env.sandbox, motion: window.WinExplorerMotion, animations };
}

function loadZoomPanModule({ reducedMotion = false } = {}) {
  const ctx = loadMotionModule({ reducedMotion });
  ctx.env.loadScript('ui/shared/zoom-pan.js');
  return { ...ctx, zoomPan: ctx.dom.window.WinExplorerZoomPan };
}

test('CSS motion tokens enforce Apple HIG exit cadence, spring physics, and zero layout-reflow transitions', () => {
  const cssFiles = [
    'ui/shared/theme.css',
    'ui/shared/zoom-pan.css',
    'ui/inline/inline.css',
    'ui/question/question.css',
    'ui/browser/browser.css',
  ];

  const themeCss = fs.readFileSync(path.join(ROOT, 'ui/shared/theme.css'), 'utf8');
  const readMs = (name) => {
    const m = themeCss.match(new RegExp(`${name}:\\s*(\\d+)ms`));
    assert.ok(m, `missing token ${name}`);
    return Number(m[1]);
  };

  // Exit cadence must be brisker than enter cadence (roughly 65-80%).
  assert.ok(readMs('--motion-dur-exit-fast') < readMs('--motion-dur-enter-fast'));
  assert.ok(readMs('--motion-dur-exit-base') < readMs('--motion-dur-enter-base'));
  assert.ok(readMs('--motion-dur-exit-modal') < readMs('--motion-dur-enter-modal'));

  // Active press surface tokens must be defined so :active states never flash transparent.
  for (const token of ['--surface-active', '--row-bg-active', '--row-bg-selected-active']) {
    assert.match(themeCss, new RegExp(`${token}:\\s*`), `missing active surface token ${token}`);
  }

  // Calibrated linear() spring presets must exist.
  for (const spring of [
    '--motion-ease-spring-crisp',
    '--motion-ease-spring-snappy',
    '--motion-ease-spring-gentle',
    '--motion-ease-spring-tactile',
  ]) {
    assert.match(themeCss, new RegExp(`${spring}:\\s*linear\\(`), `missing spring ${spring}`);
  }

  // Reduced motion must NOT sledgehammer all state feedback with `* { transition: none !important }`.
  assert.doesNotMatch(
    themeCss,
    /prefers-reduced-motion:\s*reduce[\s\S]*?\*,\s*\*::before,\s*\*::after\s*\{[^}]*transition:\s*none\s*!important/
  );

  for (const rel of cssFiles) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    // No layout-reflowing transitions on width/height/block-size/padding/margin/top/left.
    assert.doesNotMatch(
      src,
      /transition-property:[^;]*\b(width|height|block-size|padding|margin|top|left)\b/,
      `${rel} must not transition layout properties`
    );
    assert.doesNotMatch(
      src,
      /transition:[^;]*\b(width|height|block-size|padding|margin|top|left)\b/,
      `${rel} must not use shorthand layout transition`
    );
    // No hardcoded ms/s durations inside transition/animation rules (must use --motion-* tokens).
    assert.doesNotMatch(
      src,
      /(?:transition|animation)[^;\n]*\b\d+(?:\.\d+)?m?s\b/,
      `${rel} must use --motion-dur-* tokens instead of hardcoded durations`
    );
    // No will-change abuse.
    assert.doesNotMatch(src, /will-change\s*:/, `${rel} must not hardcode will-change`);
  }
});

test('moveSlidingIndicator uses clip-path for clip mode and translate3d for translate mode', () => {
  const { dom, motion } = loadMotionModule();
  const host = dom.document.createElement('div');
  host.clientWidth = 300;
  host.clientHeight = 32;
  const indicator = dom.document.createElement('span');
  const chip = dom.document.createElement('button');
  chip.offsetLeft = 40;
  chip.offsetTop = 2;
  chip.offsetWidth = 80;
  chip.offsetHeight = 28;

  motion.moveSlidingIndicator(host, indicator, chip, { followY: true, mode: 'clip', radius: '999px', barHeight: 2 });
  assert.ok(host.classList.contains('has-indicator'));
  assert.equal(indicator.style.clipPath, 'inset(28px 180px 2px 40px round 999px)');
  assert.equal(indicator.style.width, undefined);

  const tabHost = dom.document.createElement('div');
  const tabInd = dom.document.createElement('span');
  const tab = dom.document.createElement('button');
  tab.offsetLeft = 96;
  tab.offsetTop = 2;
  tab.offsetWidth = 88;
  tab.offsetHeight = 26;
  motion.moveSlidingIndicator(tabHost, tabInd, tab, { mode: 'translate' });
  assert.equal(tabInd.style.transform, 'translate3d(96px, 0, 0)');
  assert.equal(tabInd.style.width, '88px');
});

test('playFlip and animateDirectionalEnter are interruptible, respect prefers-reduced-motion, and keep removed motion APIs absent', () => {
  const { dom, motion, animations } = loadMotionModule({ withAnimations: true });

  // Removed legacy motion helpers must not remain exported on WinExplorerMotion.
  for (const removed of [
    'SPRING_PRESETS',
    'rubberBandOffset',
    'stepSpring',
    'initTactilePress',
    'spawnExitGhost',
    'clearExitGhost',
    'animateClipReveal',
    'animateDrawerToggle',
    'attachZoomPanSurface',
    'attachHorizontalRubberBand',
  ]) {
    assert.equal(motion[removed], undefined, `WinExplorerMotion.${removed} should be removed`);
  }

  const list = dom.document.createElement('div');
  const row = dom.document.createElement('div');
  let rowTop = 250;
  row.getBoundingClientRect = () => ({ left: 0, top: rowTop, width: 500, height: 40 });
  list.appendChild(row);
  dom.document.body.appendChild(list);

  // FLIP translates from prior rect to new rect using translate3d only.
  const prevRects = motion.captureRects([row]);
  rowTop = 110;
  motion.playFlip(prevRects, [row]);
  const flipAnim = animations.find((a) => a.target === row);
  assert.ok(flipAnim);
  assert.equal(flipAnim.frames[0].transform, 'translate3d(0.00px, 140.00px, 0)');
  assert.equal(flipAnim.frames[1].transform, 'translate3d(0, 0, 0)');

  // Re-capturing rects mid-flight cancels the active FLIP cleanly.
  const prevRects2 = motion.captureRects([row]);
  assert.equal(flipAnim.cancelled, true);
  rowTop = 160;
  motion.playFlip(prevRects2, [row]);
  const flipAnim2 = animations.filter((a) => a.target === row).at(-1);
  assert.ok(flipAnim2 && flipAnim2 !== flipAnim);
  assert.equal(flipAnim2.frames[0].transform, 'translate3d(0.00px, -50.00px, 0)');

  // animateDirectionalEnter redirects mid-flight using live computed transform/opacity.
  const panel = dom.document.createElement('div');
  dom.document.body.appendChild(panel);
  const firstDir = motion.animateDirectionalEnter(panel, 'forward', { distance: 10 });
  assert.equal(firstDir.frames[0].transform, 'translate3d(10.00px, 0.00px, 0)');
  const redirected = motion.animateDirectionalEnter(panel, 'back', { distance: 10 });
  assert.equal(firstDir.cancelled, true);
  assert.equal(redirected.frames[0].opacity, 0.8);
  assert.equal(redirected.frames[0].transform, 'translate3d(1.00px, 0.00px, 0)');

  // Reduced motion disables spatial FLIP while keeping opacity-only directional enter.
  const reduced = loadMotionModule({ reducedMotion: true, withAnimations: true });
  const rRow = reduced.dom.document.createElement('div');
  let rTop = 200;
  rRow.getBoundingClientRect = () => ({ left: 0, top: rTop, width: 300, height: 40 });
  const rPrev = reduced.motion.captureRects([rRow]);
  rTop = 100;
  reduced.motion.playFlip(rPrev, [rRow]);
  assert.equal(reduced.animations.length, 0, 'playFlip must skip spatial animation under prefers-reduced-motion');
  const rEnter = reduced.motion.animateDirectionalEnter(rRow, 'forward', { distance: 10 });
  assert.ok(rEnter);
  assert.equal(rEnter.frames[0].transform, undefined);
  assert.equal(rEnter.frames[1].opacity, 1);
});

test('WinExplorerZoomPan.attachZoomPanSurface handles wheel anchored zoom, click toggleZoom, bounded clamped drag, sync setZoom/reset, and clean destroy', () => {
  const { dom, zoomPan } = loadZoomPanModule();
  let rafCalls = 0;
  dom.window.requestAnimationFrame = () => {
    rafCalls += 1;
    return rafCalls;
  };
  dom.requestAnimationFrame = dom.window.requestAnimationFrame;

  const vp = dom.document.createElement('div');
  vp.clientWidth = 400;
  vp.clientHeight = 300;
  vp.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 300 });
  const img = dom.document.createElement('img');
  img.offsetWidth = 300;
  img.offsetHeight = 200;
  vp.appendChild(img);

  const scaleEvents = [];
  const ctrl = zoomPan.attachZoomPanSurface(vp, img, {
    minScale: 1,
    maxScale: 4,
    toggleScale: 2,
    allowClickToggle: true,
    onScaleChange: (s) => scaleEvents.push(s),
  });

  assert.equal(vp.classList.contains('zoom-pan-viewport'), true);
  assert.equal(img.classList.contains('zoom-pan-content'), true);
  assert.equal(ctrl.getState().zoomed, false);

  // 1) Click toggleZoom synchronously anchors around click point without scheduling rAF.
  img.dispatch('click', { clientX: 300, clientY: 150 });
  assert.equal(ctrl.getState().scale, 2);
  assert.equal(ctrl.getState().zoomed, true);
  assert.equal(ctrl.getState().tx, -100, 'anchoring zoom on right half shifts content left');
  assert.equal(vp.classList.contains('is-zoomed'), true);
  assert.equal(img.classList.contains('is-zoomed'), true);
  assert.ok(scaleEvents.some((e) => e.zoomed));

  // Second click toggles synchronously back to 1x.
  img.dispatch('click', { clientX: 200, clientY: 150 });
  assert.equal(ctrl.getState().scale, 1);
  assert.equal(ctrl.getState().zoomed, false);
  assert.equal(ctrl.getState().tx, 0);
  assert.equal(vp.classList.contains('is-zoomed'), false);
  assert.equal(img.classList.contains('is-zoomed'), false);

  // Double-click also toggles zoom cleanly without duplicate triggers.
  img.dispatch('dblclick', { clientX: 200, clientY: 150 });
  assert.equal(ctrl.getState().scale, 2);
  assert.equal(ctrl.getState().zoomed, true);
  img.dispatch('dblclick', { clientX: 200, clientY: 150 });
  assert.equal(ctrl.getState().scale, 1);
  assert.equal(ctrl.getState().zoomed, false);

  // 2) Ctrl+wheel zooms around pointer anchor and clamps to [minScale, maxScale].
  let wheelPrevented = false;
  vp.dispatch('wheel', {
    ctrlKey: true,
    deltaY: -220,
    clientX: 300,
    clientY: 150,
    preventDefault() {
      wheelPrevented = true;
    },
  });
  assert.equal(wheelPrevented, true);
  assert.ok(ctrl.getState().scale > 1.02);
  assert.equal(ctrl.getState().zoomed, true);
  assert.ok(ctrl.getState().tx < 0, 'wheel zoom at right anchor must shift tx negative');

  vp.dispatch('wheel', { ctrlKey: true, deltaY: 2000, clientX: 200, clientY: 150 });
  assert.equal(ctrl.getState().scale, 1);
  assert.equal(ctrl.getState().zoomed, false);
  assert.equal(ctrl.getState().tx, 0);
  assert.equal(ctrl.getState().ty, 0);

  // 3) Dragging past bounds clamps strictly to maxTx (100) / maxTy (50) with no rubber-band overshoot,
  // defers setPointerCapture until >4px move, and suppresses the trailing click.
  let capturedPointerId = null;
  let captureCalls = 0;
  let releaseCalls = 0;
  vp.setPointerCapture = (id) => {
    capturedPointerId = id;
    captureCalls += 1;
  };
  vp.releasePointerCapture = (id) => {
    if (capturedPointerId === id) capturedPointerId = null;
    releaseCalls += 1;
  };

  ctrl.toggleZoom({ clientX: 200, clientY: 150 });
  assert.equal(ctrl.getState().scale, 2);
  // Click without moving >4px must NOT capture pointer on viewportEl, so click reaches contentEl and zooms back to 1x.
  vp.dispatch('pointerdown', { button: 0, pointerId: 7, clientX: 200, clientY: 150 });
  assert.equal(captureCalls, 0, 'pointerdown must not prematurely capture pointer before >4px drag');
  assert.equal(vp.classList.contains('is-dragging'), false);
  vp.dispatch('pointermove', { pointerId: 7, clientX: 202, clientY: 151 });
  assert.equal(captureCalls, 0, '<=4px jitter must not enter drag capture');
  vp.dispatch('pointerup', { pointerId: 7, clientX: 202, clientY: 151 });
  img.dispatch('click', { clientX: 202, clientY: 151 });
  assert.equal(ctrl.getState().scale, 1, 'click while zoomed without drag must zoom back out to 1x');

  // Re-zoom and drag >4px: captures pointer, clamps to bounds, releases on pointerup, and suppresses immediate click.
  ctrl.toggleZoom({ clientX: 200, clientY: 150 });
  assert.equal(ctrl.getState().scale, 2);
  vp.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 200, clientY: 150 });
  assert.equal(captureCalls, 0);
  vp.dispatch('pointermove', { pointerId: 1, clientX: 500, clientY: 400 });
  assert.equal(captureCalls, 1, '>4px move must engage pointer capture');
  assert.equal(vp.classList.contains('is-dragging'), true);
  assert.equal(ctrl.getState().tx, 100, 'positive X drag must clamp at maxTx=100');
  assert.equal(ctrl.getState().ty, 50, 'positive Y drag must clamp at maxTy=50');
  vp.dispatch('pointermove', { pointerId: 1, clientX: -300, clientY: -200 });
  assert.equal(ctrl.getState().tx, -100, 'negative X drag must clamp at -maxTx=-100');
  assert.equal(ctrl.getState().ty, -50, 'negative Y drag must clamp at -maxTy=-50');
  vp.dispatch('pointerup', { pointerId: 1, clientX: -300, clientY: -200 });
  assert.equal(releaseCalls, 1, 'pointerup after drag must release pointer capture');
  assert.equal(vp.classList.contains('is-dragging'), false);
  img.dispatch('click', { clientX: -300, clientY: -200 });
  assert.equal(ctrl.getState().scale, 2, 'immediate click after >4px drag must be suppressed');

  // 4) setZoom / toggleZoom threshold (> safeMin + 0.01) / reset all update state synchronously without rAF.
  ctrl.setZoom(1.05);
  assert.equal(ctrl.getState().scale, 1.05);
  assert.equal(ctrl.getState().zoomed, true);
  ctrl.toggleZoom();
  assert.equal(ctrl.getState().scale, 1);
  assert.equal(ctrl.getState().zoomed, false);
  ctrl.setZoom(3);
  assert.equal(ctrl.getState().scale, 3);
  ctrl.reset();
  assert.equal(ctrl.getState().scale, 1);
  assert.equal(ctrl.getState().tx, 0);
  assert.equal(ctrl.getState().ty, 0);
  assert.equal(rafCalls, 0, 'zoom-pan must not start a persistent rAF loop');

  // 5) destroy() strips classes, inline transform, and detaches event listeners.
  ctrl.setZoom(2);
  ctrl.destroy();
  assert.equal(vp.classList.contains('zoom-pan-viewport'), false);
  assert.equal(vp.classList.contains('is-zoomed'), false);
  assert.equal(img.classList.contains('zoom-pan-content'), false);
  assert.equal(img.classList.contains('is-zoomed'), false);
  assert.equal(img.style.transform, '');
  img.dispatch('click', { clientX: 200, clientY: 150 });
  vp.dispatch('wheel', { ctrlKey: true, deltaY: -220, clientX: 200, clientY: 150 });
  assert.equal(img.style.transform, '', 'destroyed zoom-pan listeners must not react to subsequent events');
});

test('WinExplorerZoomPan.attachZoomPanSurface showHud mounts reset pill and works cleanly under prefers-reduced-motion', () => {
  const { dom, zoomPan } = loadZoomPanModule();
  const vp = dom.document.createElement('div');
  vp.clientWidth = 400;
  vp.clientHeight = 300;
  vp.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 300 });
  const img = dom.document.createElement('img');
  img.offsetWidth = 300;
  img.offsetHeight = 200;
  vp.appendChild(img);

  const ctrl = zoomPan.attachZoomPanSurface(vp, img, {
    minScale: 1,
    maxScale: 4,
    toggleScale: 2,
    showHud: true,
  });
  const hud = vp.querySelector('.zoom-hud');
  assert.ok(hud, 'showHud must mount .zoom-hud reset pill');
  assert.equal(hud.getAttribute('aria-hidden'), 'true');
  assert.equal(hud.tabIndex, -1);

  ctrl.toggleZoom({ clientX: 200, clientY: 150 });
  assert.equal(hud.getAttribute('aria-hidden'), 'false');
  assert.equal(hud.tabIndex, 0);
  assert.equal(hud.inert, false);
  assert.match(hud.textContent, /^200% · (?:复位|重置)$/);

  // Focusing & clicking .zoom-hud must move focus off the hidden button before setting aria-hidden="true".
  const dialogHost = dom.document.createElement('dialog');
  dialogHost.tabIndex = -1;
  dialogHost.appendChild(vp);
  dom.document.body.appendChild(dialogHost);
  hud.focus();
  assert.strictEqual(dom.document.activeElement, hud);

  hud.click();
  assert.equal(ctrl.getState().scale, 1);
  assert.equal(hud.getAttribute('aria-hidden'), 'true');
  assert.equal(hud.tabIndex, -1);
  assert.equal(hud.inert, true);
  assert.notStrictEqual(dom.document.activeElement, hud, 'hiding .zoom-hud must not leave focus trapped on aria-hidden button');

  ctrl.destroy();
  assert.equal(vp.querySelector('.zoom-hud'), null, 'destroy must remove .zoom-hud');

  // Reduced-motion mode keeps synchronous zoom, bounded pan, and clean reset/destroy.
  const reduced = loadZoomPanModule({ reducedMotion: true });
  const rVp = reduced.dom.document.createElement('div');
  rVp.clientWidth = 400;
  rVp.clientHeight = 300;
  rVp.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 300 });
  const rImg = reduced.dom.document.createElement('img');
  rImg.offsetWidth = 300;
  rImg.offsetHeight = 200;
  rVp.appendChild(rImg);
  const rCtrl = reduced.zoomPan.attachZoomPanSurface(rVp, rImg, { minScale: 1, maxScale: 4, toggleScale: 2, showHud: true });
  rCtrl.setZoom(2);
  assert.equal(rCtrl.getState().scale, 2);
  assert.equal(rCtrl.getState().zoomed, true);
  rVp.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 200, clientY: 150 });
  rVp.dispatch('pointermove', { pointerId: 1, clientX: 450, clientY: 150 });
  assert.equal(rCtrl.getState().tx, 100);
  rVp.dispatch('pointerup', { pointerId: 1, clientX: 450, clientY: 150 });
  rCtrl.reset();
  assert.equal(rCtrl.getState().scale, 1);
  assert.equal(rCtrl.getState().tx, 0);
  rCtrl.destroy();
  assert.equal(rVp.querySelector('.zoom-hud'), null);
});

test('JS motion callers avoid hardcoded numeric durations and overlay dock avoids layout jump', () => {
  const jsFiles = [
    'ui/shared/actions.js',
    'ui/shared/context-menu.js',
    'ui/shared/zoom-pan.js',
    'ui/inline/state.js',
    'ui/inline/render.js',
    'ui/inline/events.js',
    'ui/browser/state.js',
    'ui/browser/render.js',
    'ui/browser/events.js',
    'ui/browser/quick-look-shared.js',
    'ui/question/state.js',
    'ui/question/render.js',
    'ui/question/events.js',
  ];
  for (const rel of jsFiles) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.doesNotMatch(
      src,
      /\b(?:animateDirectionalEnter|playFlip)\s*\([^)]*duration\s*:\s*\d+/s,
      `${rel} must use WinExplorerMotion.MOTION_DURATIONS instead of literal duration numbers`
    );
  }
  const browserCss = fs.readFileSync(path.join(ROOT, 'ui/browser/browser.css'), 'utf8');
  assert.match(browserCss, /\.batch-bar\s*\{[^}]*position:\s*absolute;/, '.batch-bar must be an absolute overlay to avoid 0-CLS list jumps');
  assert.match(
    browserCss,
    /scroll-padding-block-end:\s*(?:78px|calc\(var\(--batch-bar-offset,\s*72px\)\s*\+\s*6px\));/,
    'overlay .batch-bar must pad list scrollIntoView clearance'
  );
  assert.match(browserCss, /var\(--reduced-press-filter\)/, 'browser.css reduced motion press must use theme-aware token');
  const questionCss = fs.readFileSync(path.join(ROOT, 'ui/question/question.css'), 'utf8');
  assert.match(questionCss, /var\(--reduced-press-filter\)/, 'question.css reduced motion press must use theme-aware token');
  const inlineCss = fs.readFileSync(path.join(ROOT, 'ui/inline/inline.css'), 'utf8');
  assert.match(inlineCss, /var\(--reduced-press-filter\)/, 'inline.css reduced motion press must use theme-aware token');
});

test('setDialogOrigin projects bounded trigger offsets and clearDialogOrigin resets them', () => {
  const { dom, motion } = loadMotionModule();
  const dialog = dom.document.createElement('dialog');
  const props = new Map();
  dialog.style.setProperty = (k, v) => props.set(k, v);
  dialog.style.removeProperty = (k) => props.delete(k);

  const trigger = dom.document.createElement('button');
  trigger.getBoundingClientRect = () => ({ left: 40, top: 30, width: 60, height: 28 });
  motion.setDialogOrigin(dialog, trigger);

  const tx = parseFloat(props.get('--modal-tx'));
  const ty = parseFloat(props.get('--modal-ty'));
  assert.ok(tx >= -24 && tx < 0, `expected negative bounded tx, got ${tx}`);
  assert.ok(ty >= -20 && ty < 0, `expected negative bounded ty, got ${ty}`);
  assert.ok(props.get('--modal-origin'));

  motion.clearDialogOrigin(dialog);
  assert.equal(props.size, 0);
});

test('hasActiveDownwardMotion and onDownwardMotionSettled track positive-Y FLIP/enter transforms and clear synchronously on cancel', async () => {
  const { dom, motion } = loadMotionModule();
  const makeDeferredAnim = () => {
    let resolveFinished;
    const finished = new Promise((resolve) => {
      resolveFinished = resolve;
    });
    const anim = {
      playState: 'running',
      effect: { getComputedTiming: () => ({ progress: 0.5 }) },
      finished,
      cancel() {
        anim.playState = 'idle';
        resolveFinished();
      },
      finish() {
        anim.playState = 'finished';
        resolveFinished();
      },
    };
    return anim;
  };
  const anims = [];
  const attachAnimate = (node) => {
    node.animate = (frames, opts) => {
      const anim = makeDeferredAnim();
      anim.target = node;
      anim.frames = frames;
      anim.opts = opts;
      anims.push(anim);
      return anim;
    };
    return node;
  };

  const container = dom.document.createElement('div');
  const row = attachAnimate(dom.document.createElement('div'));
  const other = attachAnimate(dom.document.createElement('div'));
  container.appendChild(row);
  dom.document.body.appendChild(container);
  dom.document.body.appendChild(other);

  let settledCount = 0;
  const off = motion.onDownwardMotionSettled(() => {
    settledCount += 1;
  });

  // Expanding downward (prev.top < next.top => dy < 0, upward transform) must NOT mark downward motion.
  let rowTop = 100;
  row.getBoundingClientRect = () => ({ left: 0, top: rowTop, width: 300, height: 40 });
  const prevExpand = motion.captureRects([row]);
  rowTop = 260;
  motion.playFlip(prevExpand, [row]);
  assert.equal(motion.hasActiveDownwardMotion(container), false);

  // Collapsing upward (prev.top > next.top => dy > 0, downward translate3d) MUST mark downward motion.
  const prevCollapse = motion.captureRects([row]);
  rowTop = 100;
  motion.playFlip(prevCollapse, [row]);
  assert.equal(motion.hasActiveDownwardMotion(container), true);
  assert.equal(motion.hasActiveDownwardMotion(other), false);

  // Finishing the animation clears tracking and invokes settle listeners once.
  anims.at(-1).finish();
  await Promise.resolve();
  assert.equal(motion.hasActiveDownwardMotion(container), false);
  assert.equal(settledCount, 1);

  // Synchronous cancel via captureRects clears hasActiveDownwardMotion immediately (before microtasks flush).
  rowTop = 260;
  const prev2 = motion.captureRects([row]);
  rowTop = 100;
  motion.playFlip(prev2, [row]);
  assert.equal(motion.hasActiveDownwardMotion(container), true);
  motion.captureRects([row]);
  assert.equal(motion.hasActiveDownwardMotion(container), false);
  await Promise.resolve();
  assert.equal(settledCount, 2);

  // animateDirectionalEnter('up') applies positive startY and is also tracked, whereas 'down' is not.
  motion.animateDirectionalEnter(other, 'down', { distance: 6 });
  assert.equal(motion.hasActiveDownwardMotion(other), false);
  motion.animateDirectionalEnter(other, 'up', { distance: 6 });
  assert.equal(motion.hasActiveDownwardMotion(other), true);
  anims.at(-1).finish();
  await Promise.resolve();
  assert.equal(motion.hasActiveDownwardMotion(other), false);
  assert.equal(settledCount, 3);

  off();
});

test('flashButtonCopied clears .is-copied via failsafe timeout when CSS animationend never fires', async () => {
  const env = createPageSandbox(getTarget('inline'));
  const { timers } = installManualTimers(env);
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const btn = env.elements.get('btn-copy-all');
  const { flashButtonCopied } = env.sandbox.window.WinExplorerUtils;
  flashButtonCopied(btn);
  assert.equal(btn.classList.contains('is-copied'), true);

  const failsafe = timers.findLast((t) => !t.cleared && t.ms >= 1000);
  assert.ok(failsafe, 'flashButtonCopied must arm a failsafe timeout');
  failsafe.fn();
  assert.equal(btn.classList.contains('is-copied'), false, 'failsafe timer must clear .is-copied when animationend never fires');
});

test('question file-chip and browser root-chip preserve untouched DOM node identity on incremental updates', async () => {
  // 1) Question card keeps existing .file-chip DOM node identity when a second extra file is pasted.
  const qEnv = createPageSandbox(getTarget('question'));
  answerInitialize(qEnv, { message: {}, updateModelContext: {} });
  await flush();
  emitToolResult(qEnv, {
    card: {
      cardId: 'q_reuse_1',
      title: '附件复用',
      questions: [{ id: 'q1', prompt: '选择', type: 'single', options: [{ label: 'A', value: 'a' }] }],
    },
  });
  qEnv.elements.get('btn-paste-global').dispatch('click');
  const paste1 = qEnv.posted.findLast((m) => m.method === 'tools/call' && m.params?.name === 'read_clipboard_files');
  reply(qEnv, paste1.id, {
    structuredContent: {
      kind: 'files',
      items: [{ name: 'a.md', path: 'D:\\repo\\a.md', exists: true, isDirectory: false, ext: '.md' }],
    },
  });
  await flush();
  const chipBefore = qEnv.elements.get('extra-files-list').querySelector('.file-chip');
  assert.ok(chipBefore);

  qEnv.elements.get('btn-paste-global').dispatch('click');
  const paste2 = qEnv.posted.findLast((m) => m.method === 'tools/call' && m.params?.name === 'read_clipboard_files');
  reply(qEnv, paste2.id, {
    structuredContent: {
      kind: 'files',
      items: [{ name: 'b.md', path: 'D:\\repo\\b.md', exists: true, isDirectory: false, ext: '.md' }],
    },
  });
  await flush();
  const chipsAfter = qEnv.elements.get('extra-files-list').querySelectorAll('.file-chip');
  assert.equal(chipsAfter.length, 2);
  assert.strictEqual(chipsAfter[0], chipBefore, 'untouched .file-chip must reuse exact DOM node');

  // 2) Browser card reuses .root-chip buttons across directory changes when roots signature is unchanged.
  const bEnv = createPageSandbox(getTarget('browser'));
  answerInitialize(bEnv, { updateModelContext: {} });
  await flush();
  const roots = [
    { name: 'C:', path: 'C:\\', category: 'drive', label: 'C:', badge: '磁盘' },
    { name: 'repo', path: 'D:\\repo', category: 'pinned', label: 'repo', badge: '收藏' },
  ];
  emitToolResult(bEnv, {
    mode: 'directory',
    listing: { currentPath: 'D:\\repo', parentPath: 'D:\\', breadcrumbs: [], entries: [], totalCount: 0, truncated: false },
    roots,
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: ['D:\\repo'] },
  });
  const rootBefore = bEnv.elements.get('roots-bar').querySelectorAll('.root-chip')[1];
  emitToolResult(bEnv, {
    mode: 'directory',
    listing: { currentPath: 'D:\\repo\\sub', parentPath: 'D:\\repo', breadcrumbs: [], entries: [], totalCount: 0, truncated: false },
    roots,
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: ['D:\\repo'] },
  });
  const rootAfter = bEnv.elements.get('roots-bar').querySelectorAll('.root-chip')[1];
  assert.strictEqual(rootAfter, rootBefore, 'unchanged .root-chip must reuse DOM node across directory navigation');
  assert.equal(rootAfter.classList.contains('active'), false);
});

test('CSS regression guards preserve reduced-motion, exit fade, segmented grid, and focus mask rules', () => {
  const themeCss = fs.readFileSync(path.join(ROOT, 'ui/shared/theme.css'), 'utf8');
  const questionCss = fs.readFileSync(path.join(ROOT, 'ui/question/question.css'), 'utf8');
  const browserCss = fs.readFileSync(path.join(ROOT, 'ui/browser/browser.css'), 'utf8');

  assert.match(themeCss, /:focus-visible\s*\{[^}]*mask:\s*none;/, 'scroll containers must clear edge mask on :focus-visible');
  assert.match(
    questionCss,
    /\.q-opt-indicator::after\s*\{[^}]*background-color:\s*var\(--text-on-solid\);/,
    '.q-opt-indicator::after must retain background-color so uncheck opacity/scale transition plays smoothly'
  );
  assert.match(questionCss, /@starting-style\s*\{[\s\S]*\.file-chip-thumb\.is-loaded\s*\{[^}]*opacity:\s*0;/);
  assert.match(browserCss, /\.tabs,\s*\.ql-doc-mode-group\s*\{[^}]*display:\s*inline-grid;/);
  assert.match(browserCss, /@starting-style\s*\{[\s\S]*\.toast:is\(:popover-open,\s*\.show\)/);
  assert.match(browserCss, /\.toast\s*\{[^}]*translate:\s*-50%\s+0;/, '.toast must decouple horizontal centering via standalone translate so FLIP transform never jumps');
});

test('Liquid Glass SVG refraction engine is removed while pure CSS glass tokens remain intact', () => {
  const { dom, motion, zoomPan } = loadZoomPanModule();
  assert.equal(motion.initLiquidGlass, undefined);
  assert.equal(motion.registerLiquidGlass, undefined);
  assert.equal(dom.document.querySelector('svg[data-win-liquid-glass="1"]'), null);

  const vp = dom.document.createElement('div');
  vp.clientWidth = 400;
  vp.clientHeight = 300;
  vp.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 300 });
  const img = dom.document.createElement('img');
  vp.appendChild(img);
  const ctrl = zoomPan.attachZoomPanSurface(vp, img, { showHud: true });
  const hud = vp.querySelector('.zoom-hud');
  assert.ok(hud);
  assert.equal(hud.dataset.liquidGlass, undefined);
  ctrl.destroy();

  const themeCss = fs.readFileSync(path.join(ROOT, 'ui/shared/theme.css'), 'utf8');
  assert.equal(themeCss.includes('url("#win-liquid-glass")'), false, 'theme.css must not reference SVG displacement filter');
  assert.equal(themeCss.includes('data-glass-refract'), false, 'theme.css must not keep dead refraction selectors');
  assert.match(themeCss, /--glass-blur\s*:/);
  assert.match(themeCss, /--glass-specular-rim\s*:/);
  assert.match(themeCss, /backdrop-filter:\s*var\(--glass-blur\)/);
});

test('WinExplorerZoomPan.attachZoomPanSurface setMaxScale lifts zoom cap above 4x and clamps active scale when lowered', () => {
  const { dom, zoomPan } = loadZoomPanModule();
  const vp = dom.document.createElement('div');
  vp.clientWidth = 400;
  vp.clientHeight = 300;
  vp.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 300 });
  const img = dom.document.createElement('img');
  img.offsetWidth = 300;
  img.offsetHeight = 200;
  vp.appendChild(img);

  const ctrl = zoomPan.attachZoomPanSurface(vp, img, {
    minScale: 1,
    maxScale: 4,
    showHud: true,
  });

  // Initial ceiling clamps at 4x.
  ctrl.setZoom(6);
  assert.equal(ctrl.getState().scale, 4);

  // Raising ceiling via setMaxScale allows zooming above 4x.
  ctrl.setMaxScale(8);
  ctrl.setZoom(6.5);
  assert.equal(ctrl.getState().scale, 6.5);
  assert.match(vp.querySelector('.zoom-hud').textContent, /^650%/);

  // Invalid setMaxScale inputs are ignored.
  ctrl.setMaxScale(NaN);
  ctrl.setMaxScale(0.5);
  ctrl.setMaxScale('2');
  assert.equal(ctrl.getState().scale, 6.5);

  // Lowering ceiling below current scale immediately clamps active scale and updates transform/HUD.
  ctrl.setMaxScale(2.5);
  assert.equal(ctrl.getState().scale, 2.5);
  assert.ok(img.style.transform.includes('scale(2.5)'));
  assert.match(vp.querySelector('.zoom-hud').textContent, /^250%/);

  // Early-return no-op controller also exposes setMaxScale safely.
  const noopCtrl = zoomPan.attachZoomPanSurface(null, null);
  assert.equal(typeof noopCtrl.setMaxScale, 'function');
  noopCtrl.setMaxScale(10);

  ctrl.destroy();
});

test('moveSlidingIndicator uses zero-reflow fast path under CSS Anchor Positioning and CSS sheets declare anchor + popover rules', () => {
  const { dom, motion } = loadMotionModule();
  dom.CSS = {
    supports: (cond) => String(cond).includes('anchor-name'),
  };

  const host = dom.document.createElement('div');
  const indicator = dom.document.createElement('span');
  indicator.style.transform = 'translate3d(24px, 0, 0)';
  indicator.style.width = '88px';
  indicator.style.clipPath = 'inset(2px 4px 2px 4px round 999px)';

  const activeChip = dom.document.createElement('button');
  for (const prop of ['offsetWidth', 'offsetLeft', 'offsetTop', 'offsetHeight']) {
    Object.defineProperty(activeChip, prop, {
      get() {
        throw new Error(`unexpected layout read: activeChip.${prop}`);
      },
      configurable: true,
    });
  }
  for (const prop of ['clientWidth', 'clientHeight']) {
    Object.defineProperty(host, prop, {
      get() {
        throw new Error(`unexpected layout read: host.${prop}`);
      },
      configurable: true,
    });
  }

  // Anchor-supported path adds .has-indicator and clears stale inline geometry with ZERO layout reads.
  motion.moveSlidingIndicator(host, indicator, activeChip, { mode: 'translate' });
  assert.equal(host.classList.contains('has-indicator'), true);
  assert.equal(indicator.style.transform, '');
  assert.equal(indicator.style.width, '');
  assert.equal(indicator.style.clipPath, '');

  // Null activeEl removes .has-indicator without layout reads.
  motion.moveSlidingIndicator(host, indicator, null, { mode: 'translate' });
  assert.equal(host.classList.contains('has-indicator'), false);

  // Explicit { anchor: false } opts back into JS compositor fallback.
  const fbHost = dom.document.createElement('div');
  const fbInd = dom.document.createElement('span');
  const fbTab = dom.document.createElement('button');
  fbTab.offsetLeft = 64;
  fbTab.offsetTop = 2;
  fbTab.offsetWidth = 72;
  fbTab.offsetHeight = 26;
  motion.moveSlidingIndicator(fbHost, fbInd, fbTab, { mode: 'translate', anchor: false });
  assert.equal(fbHost.classList.contains('has-indicator'), true);
  assert.equal(fbInd.style.transform, 'translate3d(64px, 0, 0)');
  assert.equal(fbInd.style.width, '72px');

  // CSS Anchor Positioning rules exist in browser.css and inline.css with forced-colors support.
  const browserCss = fs.readFileSync(path.join(ROOT, 'ui/browser/browser.css'), 'utf8');
  assert.match(browserCss, /anchor-scope:\s*--active-tab;/);
  assert.match(browserCss, /anchor-scope:\s*--active-doc-tab;/);
  assert.match(browserCss, /anchor-name:\s*--active-tab;/);
  assert.match(browserCss, /anchor-name:\s*--active-doc-tab;/);
  assert.match(browserCss, /position-anchor:\s*--active-tab;/);
  assert.match(browserCss, /position-anchor:\s*--active-doc-tab;/);
  assert.match(browserCss, /@supports\s*\(anchor-name:\s*--a\)/);
  assert.match(browserCss, /inset-inline-start:\s*anchor\(self-start\);/);
  assert.match(browserCss, /inset-inline-end:\s*anchor\(self-end\);/);
  assert.match(browserCss, /@media\s*\(forced-colors:\s*active\)[\s\S]*\.tabs-indicator,\s*\.ql-doc-mode-indicator\s*\{[^}]*Highlight/);

  const inlineCss = fs.readFileSync(path.join(ROOT, 'ui/inline/inline.css'), 'utf8');
  assert.match(inlineCss, /anchor-scope:\s*--active-filter;/);
  assert.match(inlineCss, /anchor-name:\s*--active-filter;/);
  assert.match(inlineCss, /position-anchor:\s*--active-filter;/);
  assert.match(inlineCss, /@supports\s*\(anchor-name:\s*--a\)/);
  assert.match(inlineCss, /inset-block-start:\s*calc\(anchor\(self-end\)\s*-\s*2px\);/);
  assert.match(inlineCss, /@media\s*\(forced-colors:\s*active\)[\s\S]*\.filter-indicator\s*\{[^}]*background:\s*CanvasText;/);

  // Native popover context menu rules exist in theme.css.
  const themeCss = fs.readFileSync(path.join(ROOT, 'ui/shared/theme.css'), 'utf8');
  assert.match(themeCss, /\[popover\]\.ctx-menu\s*\{[^}]*margin:\s*0;[^}]*inset:\s*auto;/s);
  assert.match(themeCss, /\.ctx-menu:is\(:popover-open,\s*\.open\)/);
  assert.match(themeCss, /@starting-style\s*\{[\s\S]*\.ctx-menu:is\(:popover-open,\s*\.open\)/);
  assert.match(themeCss, /\.ctx-menu\s*\{[^}]*transition-behavior:\s*allow-discrete;/s);
});

test('Step 3: onExitAnimationsSettled and scrollBehavior handle animations, failsafe, cancel, and reduced motion', async () => {
  const { env, dom, motion } = loadMotionModule({ reducedMotion: false });
  const { timers } = installManualTimers(env);
  assert.equal(motion.scrollBehavior(), 'smooth');

  // 1) No running animations -> synchronous settlement.
  let syncCalled = 0;
  const plainEl = dom.document.createElement('div');
  plainEl.getAnimations = () => [];
  motion.onExitAnimationsSettled(plainEl, {
    onSettled: () => {
      syncCalled += 1;
    },
  });
  assert.equal(syncCalled, 1);

  // 2) Running animation resolves cleanly once finished.
  let resolveAnim;
  const runningEl = dom.document.createElement('div');
  runningEl.getAnimations = () => [
    {
      playState: 'running',
      finished: new Promise((r) => {
        resolveAnim = r;
      }),
    },
  ];
  let settledCount = 0;
  motion.onExitAnimationsSettled(runningEl, {
    maxWaitMs: 300,
    onSettled: () => {
      settledCount += 1;
    },
  });
  assert.equal(settledCount, 0);
  resolveAnim();
  await flush();
  assert.equal(settledCount, 1);

  // 3) Cancel handle suppresses settlement even if animation resolves or timer runs later.
  let resolveCanceled;
  const cancelEl = dom.document.createElement('div');
  cancelEl.getAnimations = () => [
    {
      playState: 'running',
      finished: new Promise((r) => {
        resolveCanceled = r;
      }),
    },
  ];
  let canceledCount = 0;
  const cancel = motion.onExitAnimationsSettled(cancelEl, {
    maxWaitMs: 40,
    onSettled: () => {
      canceledCount += 1;
    },
  });
  cancel();
  resolveCanceled();
  await flush();
  assert.equal(canceledCount, 0);

  // 4) Failsafe fires when animation never settles, and isStillValid guards stale runs.
  const stuckEl = dom.document.createElement('div');
  stuckEl.getAnimations = () => [{ playState: 'running', finished: new Promise(() => {}) }];
  let failsafeCount = 0;
  motion.onExitAnimationsSettled(stuckEl, {
    maxWaitMs: 25,
    onSettled: () => {
      failsafeCount += 1;
    },
  });
  let staleCount = 0;
  motion.onExitAnimationsSettled(stuckEl, {
    maxWaitMs: 20,
    isStillValid: () => false,
    onSettled: () => {
      staleCount += 1;
    },
  });
  for (const t of timers) {
    if (!t.cleared) t.fn();
  }
  assert.equal(failsafeCount, 1);
  assert.equal(staleCount, 0);

  // 5) Reduced motion forces scrollBehavior() to 'auto'.
  const { motion: reducedMotion } = loadMotionModule({ reducedMotion: true });
  assert.equal(reducedMotion.scrollBehavior(), 'auto');
});

test('Step 3: openModalDialog clears stale origin without trigger and flashRow cleans up .flash cleanly', async () => {
  const env = createPageSandbox(getTarget('browser'));
  answerInitialize(env, { updateModelContext: {} });
  await flush();
  const { openModalDialog } = env.sandbox.window.WinExplorerUtils;
  const actions = env.sandbox.window.WinExplorerActions.createActions({
    rpc: { callServerTool: async () => ({ structuredContent: { ok: true } }) },
    notify: () => {},
  });
  const doc = env.sandbox.document;

  const dlg = doc.createElement('dialog');
  dlg.showModal = () => {
    dlg.open = true;
  };
  const trigger = doc.createElement('button');
  trigger.getBoundingClientRect = () => ({ left: 520, top: 30, width: 60, height: 28 });

  openModalDialog(dlg, trigger);
  assert.notEqual(dlg.style.getPropertyValue('--modal-tx'), '');
  assert.notEqual(dlg.style.getPropertyValue('--modal-origin'), '');
  dlg.open = false;

  // Re-opening without triggerEl must clear previous trigger offsets instead of keeping stale coordinates.
  openModalDialog(dlg, null);
  assert.equal(dlg.style.getPropertyValue('--modal-tx'), '');
  assert.equal(dlg.style.getPropertyValue('--modal-ty'), '');
  assert.equal(dlg.style.getPropertyValue('--modal-origin'), '');

  // actions.reveal triggers flashRow, adding .flash and cleaning it up after animation finishes without racing rapid retriggers.
  const row = doc.createElement('div');
  let finishFirst;
  let finishSecond;
  let activeAnim = {
    animationName: 'flashOk',
    playState: 'running',
    finished: new Promise((r) => {
      finishFirst = r;
    }),
  };
  row.getAnimations = () => [activeAnim];
  await actions.reveal('D:\\repo\\a.txt', row);
  assert.equal(row.classList.contains('flash'), true);

  activeAnim = {
    animationName: 'flashOk',
    playState: 'running',
    finished: new Promise((r) => {
      finishSecond = r;
    }),
  };
  await actions.reveal('D:\\repo\\b.txt', row);
  finishFirst();
  await flush();
  assert.equal(row.classList.contains('flash'), true, 'stale first flash finish must not clear active retriggered flash');
  finishSecond();
  await flush();
  assert.equal(row.classList.contains('flash'), false, 'latest flash finish must clean up .flash class');
});

test('Step 3: CSS motion contracts protect flashOk row-bg, prefs/OCR/cliphist entry, press feedback, and file-ql anchor slider', () => {
  const themeCss = fs.readFileSync(path.join(ROOT, 'ui/shared/theme.css'), 'utf8');
  const browserCss = fs.readFileSync(path.join(ROOT, 'ui/browser/browser.css'), 'utf8');
  const inlineCss = fs.readFileSync(path.join(ROOT, 'ui/inline/inline.css'), 'utf8');
  const questionCss = fs.readFileSync(path.join(ROOT, 'ui/question/question.css'), 'utf8');

  // flashOk settles back to row background instead of transparent flicker, and shortens under reduced motion.
  assert.match(themeCss, /@keyframes\s+flashOk\s*\{[\s\S]*100%\s*\{\s*background:\s*var\(--row-bg,\s*transparent\);/);
  assert.match(themeCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*--motion-dur-feedback-flash:/);
  assert.match(themeCss, /\.inline-more-menu\[data-placement="top"\]/);
  assert.match(themeCss, /\.batch-more-menu\[data-placement="bottom"\]/);
  assert.match(themeCss, /\.more-menu-item,\s*\.batch-menu-item/);

  // Browser prefs-bar, batch-bar base display:none, artifact chevron cadence & reduced motion, and OCR entry.
  assert.match(browserCss, /@starting-style\s*\{\s*\.prefs-bar\.open\s*\{/);
  assert.match(browserCss, /\.batch-bar\s*\{[^}]*display:\s*none;/s);
  assert.match(browserCss, /\.artifact-group-arrow\s*\{[^}]*var\(--motion-dur-enter-fast\)/s);
  assert.match(browserCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.artifact-group-arrow\s*\{\s*transition:\s*none;/);
  assert.match(browserCss, /@starting-style\s*\{\s*\.ql-ocr-panel\s*\{/);

  // Inline toggle-all-diffs icon transition & reduced motion, plus dir-group-toggle press feedback.
  assert.match(inlineCss, /#btn-toggle-all-diffs::before\s*\{\s*transition:\s*transform\s+var\(--motion-dur-enter-base\)/);
  assert.match(inlineCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*#btn-toggle-all-diffs::before\s*\{\s*transition:\s*none;/);
  assert.match(inlineCss, /\.dir-group-toggle:active\s*\{/);

  // Question cliphist & OCR entry, cliphist item press feedback, and file-ql-tabs anchor slider.
  assert.match(questionCss, /@starting-style\s*\{\s*\.q-cliphist-panel\s*\{/);
  assert.match(questionCss, /\.q-cliphist-item:active\s*\{/);
  assert.match(questionCss, /@starting-style\s*\{\s*:where\(\.img-lightbox-ocr-panel\)\s*\{/);
  assert.match(questionCss, /anchor-scope:\s*--active-file-ql-tab;/);
  assert.match(questionCss, /anchor-name:\s*--active-file-ql-tab;/);
  assert.match(questionCss, /position-anchor:\s*--active-file-ql-tab;/);
  assert.match(questionCss, /@media\s*\(forced-colors:\s*active\)[\s\S]*\.file-ql-tabs-indicator\s*\{[^}]*Highlight/);
});

test('Step 3: in-place accordion preserves chevron DOM identity and question nav pill respects reduced-motion scroll', async () => {
  // 1) Inline directory group collapse/expand preserves chevron DOM node identity.
  const inlineEnv = createPageSandbox(getTarget('inline'));
  answerInitialize(inlineEnv, { updateModelContext: {} });
  await flush();
  emitToolResult(inlineEnv, {
    title: '测试分组',
    baseDir: 'D:\\repo',
    items: [
      { path: 'D:\\repo\\src\\a.js', name: 'a.js', relativePath: 'src/a.js', exists: true },
      { path: 'D:\\repo\\docs\\b.md', name: 'b.md', relativePath: 'docs/b.md', exists: true },
    ],
  });
  await flush();
  const btnGroup = inlineEnv.elements.get('btn-group-dir');
  if (btnGroup.getAttribute('aria-pressed') !== 'true') btnGroup.dispatch('click');
  const firstToggle = inlineEnv.elements.get('list').querySelector('.dir-group-toggle');
  assert.ok(firstToggle, 'expected rendered dir-group-toggle');
  const firstChev = firstToggle.querySelector('.dir-group-chevron');
  firstToggle.dispatch('click');
  const afterToggle = inlineEnv.elements.get('list').querySelector('.dir-group-toggle');
  assert.equal(afterToggle, firstToggle, 'dir-group-toggle node must stay mounted across collapse for chevron CSS transition');
  assert.equal(afterToggle.querySelector('.dir-group-chevron'), firstChev);
  assert.equal(afterToggle.getAttribute('aria-expanded'), 'false');
  afterToggle.dispatch('click');
  assert.equal(afterToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(inlineEnv.elements.get('list').querySelector('.dir-group-chevron'), firstChev);

  // 2) Question nav pill uses behavior: 'auto' under prefers-reduced-motion: reduce.
  const qEnv = createPageSandbox(getTarget('question'));
  qEnv.sandbox.window.matchMedia = (query) => ({
    matches: String(query).includes('prefers-reduced-motion: reduce'),
    media: String(query),
    addEventListener() {},
    removeEventListener() {},
  });
  answerInitialize(qEnv, { message: {}, updateModelContext: {} });
  await flush();
  emitToolResult(qEnv, {
    card: {
      cardId: 'reduced-scroll-card',
      title: '滚动降级测试',
      questions: [
        { id: 'q1', type: 'single', prompt: '题1', options: [{ label: 'A', value: 'a' }] },
        { id: 'q2', type: 'single', prompt: '题2', options: [{ label: 'B', value: 'b' }] },
      ],
    },
  });
  await flush();
  const scrollCalls = [];
  const secondBlock = qEnv.elements.get('q-questions').querySelectorAll('.q-item')[1];
  secondBlock.scrollIntoView = (opts) => scrollCalls.push(opts);
  const secondPill = qEnv.elements.get('q-nav-bar').querySelectorAll('.q-nav-pill')[1];
  secondPill.dispatch('click');
  assert.equal(scrollCalls.length, 1);
  assert.equal(scrollCalls[0].behavior, 'auto', 'nav pill scroll must honor prefers-reduced-motion: reduce');
});

test('Step 3 reviewer regressions: browser accordion aria-current/selection sync, inline toggle-all-diffs sync, flashRow child animationend, and directional enter tokens', async () => {
  // 1) Browser in-place artifact accordion must keep single aria-current across collapse/select/re-expand.
  const bEnv = createPageSandbox(getTarget('browser'));
  answerInitialize(bEnv, { updateModelContext: {} });
  await flush();
  emitToolResult(bEnv, {
    mode: 'artifacts',
    artifacts: {
      items: [
        { path: 'D:\\art\\a1.md', name: 'a1.md', relativePath: 'a1.md', conversationId: 'conv-1', conversationTitle: '会话一', artifactCategory: 'doc', ext: '.md', size: 100, mtimeMs: 3000 },
        { path: 'D:\\art\\b1.md', name: 'b1.md', relativePath: 'b1.md', conversationId: 'conv-2', conversationTitle: '会话二', artifactCategory: 'doc', ext: '.md', size: 100, mtimeMs: 2000 },
        { path: 'D:\\art\\c1.md', name: 'c1.md', relativePath: 'c1.md', conversationId: 'conv-2', conversationTitle: '会话二', artifactCategory: 'doc', ext: '.md', size: 100, mtimeMs: 1000 },
      ],
    },
    roots: [],
  });
  await flush();
  const listEl = bEnv.elements.get('list-container');
  const headers = listEl.querySelectorAll('.artifact-group-header');
  assert.equal(headers.length, 2);
  // Select A1, collapse group 1, select B1, re-expand group 1, then select C1 -> only C1 may carry aria-current.
  const rowA1 = listEl.querySelectorAll('.file-row')[0];
  rowA1.dispatch('click');
  headers[0].dispatch('click');
  const rowB1 = listEl.querySelectorAll('.file-row')[0];
  rowB1.dispatch('click');
  headers[0].dispatch('click');
  const rowsAfterReopen = listEl.querySelectorAll('.file-row');
  rowsAfterReopen[rowsAfterReopen.length - 1].dispatch('click');
  const currentRows = Array.from(listEl.querySelectorAll('.file-row')).filter(
    (r) => r.getAttribute('aria-current') === 'true'
  );
  assert.equal(currentRows.length, 1, 'only the active row may carry aria-current="true" after collapse/re-expand');
  assert.equal(currentRows[0].dataset.path, 'D:\\art\\c1.md');

  // 2) Inline in-place dir-group collapse must sync #btn-toggle-all-diffs visibility and state.
  const iEnv = createPageSandbox(getTarget('inline'));
  answerInitialize(iEnv, { updateModelContext: {} });
  await flush();
  emitToolResult(iEnv, {
    title: 'Git 变更',
    sourceMode: 'git',
    baseDir: 'D:\\repo',
    git: { isRepo: true, base: '' },
    items: [
      { path: 'D:\\repo\\src\\a.js', name: 'a.js', relativePath: 'src/a.js', exists: true, status: { code: 'M', label: '修改' }, git: { added: 2, deleted: 1 } },
      { path: 'D:\\repo\\src\\b.js', name: 'b.js', relativePath: 'src/b.js', exists: true, status: { code: 'M', label: '修改' }, git: { added: 1, deleted: 0 } },
      { path: 'D:\\repo\\docs\\c.md', name: 'c.md', relativePath: 'docs/c.md', exists: true, status: { code: 'M', label: '修改' }, git: { added: 1, deleted: 0 } },
    ],
  });
  await flush();
  const btnGroupDir = iEnv.elements.get('btn-group-dir');
  if (btnGroupDir.getAttribute('aria-pressed') !== 'true') btnGroupDir.dispatch('click');
  const btnToggleAll = iEnv.elements.get('btn-toggle-all-diffs');
  assert.equal(btnToggleAll.style.display, 'inline-flex');
  // Collapsing src/ leaves only 1 diffable file visible -> #btn-toggle-all-diffs must hide immediately.
  const firstDirToggle = iEnv.elements.get('list').querySelector('.dir-group-toggle');
  firstDirToggle.dispatch('click');
  assert.equal(btnToggleAll.style.display, 'none', 'collapsing dir group with <2 remaining diffable rows must hide #btn-toggle-all-diffs');
  firstDirToggle.dispatch('click');
  assert.equal(btnToggleAll.style.display, 'inline-flex', 're-expanding dir group must restore #btn-toggle-all-diffs');

  // 3) flashRow fallback ignores bubbling child animationend and cleans up via flashOk animationend or failsafe timer.
  const { timers } = installManualTimers(bEnv);
  const actions = bEnv.sandbox.window.WinExplorerActions.createActions({
    rpc: { callServerTool: async () => ({ structuredContent: { ok: true } }) },
    notify: () => {},
  });
  const row = bEnv.sandbox.document.createElement('div');
  const child = bEnv.sandbox.document.createElement('button');
  row.appendChild(child);
  row.getAnimations = () => [];
  await actions.reveal('D:\\art\\a1.md', row);
  assert.equal(row.classList.contains('flash'), true);
  // Bubbling non-flashOk animationend from child must NOT drop listener or clear .flash.
  row.dispatch('animationend', { target: child, animationName: 'uiCopiedHold' });
  assert.equal(row.classList.contains('flash'), true);
  // Real flashOk animationend on row clears .flash cleanly.
  row.dispatch('animationend', { target: row, animationName: 'flashOk' });
  assert.equal(row.classList.contains('flash'), false);
  // And when animationend never fires, failsafe timer cleans up .flash.
  await actions.reveal('D:\\art\\b1.md', row);
  assert.equal(row.classList.contains('flash'), true);
  const flashFallback = timers.findLast((t) => !t.cleared);
  assert.ok(flashFallback, 'flashRow fallback path must arm a failsafe cleanup timer');
  flashFallback.fn();
  assert.equal(row.classList.contains('flash'), false);

  // 4) Static guard: animateDirectionalEnter callers must only pass supported direction tokens (never raw 'left'/'right').
  for (const rel of ['ui/browser/state.js', 'ui/browser/render.js', 'ui/inline/state.js', 'ui/inline/render.js', 'ui/question/events.js', 'ui/question/render.js']) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.doesNotMatch(
      src,
      /animateDirectionalEnter\([^,]+,\s*['"](?:left|right)['"]/,
      `${rel} must use supported animateDirectionalEnter directions ('tab-left'/'tab-right'/'forward'/'back'/'up'/'down'/'fade')`
    );
  }
});
