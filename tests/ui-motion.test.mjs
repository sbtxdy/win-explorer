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

test('CSS motion tokens enforce Apple HIG exit cadence, spring physics, and zero layout-reflow transitions', () => {
  const cssFiles = [
    'ui/shared/theme.css',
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

  // Active press surface tokens must be defined so [data-pressed] never flashes transparent.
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

test('spring solver and rubberBandOffset satisfy physical invariants', () => {
  const { motion } = loadMotionModule();

  // Rubber-band curve: odd symmetry, monotonic, sublinear resistance, bounded below dimension.
  assert.equal(motion.rubberBandOffset(0, 300), 0);
  const r20 = motion.rubberBandOffset(20, 300);
  const r80 = motion.rubberBandOffset(80, 300);
  const r500 = motion.rubberBandOffset(500, 300);
  assert.ok(r20 > 0 && r20 < 20);
  assert.ok(r80 > r20 && r80 < 80);
  assert.ok(r500 > r80 && r500 < 300);
  assert.equal(motion.rubberBandOffset(-80, 300), -r80);

  // Critically damped crisp & gentle springs converge with 0% overshoot.
  for (const presetName of ['crisp', 'gentle']) {
    const preset = motion.SPRING_PRESETS[presetName];
    let pos = 0;
    let vel = 0;
    let maxPos = 0;
    for (let i = 0; i < 60; i += 1) {
      ({ pos, vel } = motion.stepSpring(pos, vel, 1, 1 / 120, preset));
      if (pos > maxPos) maxPos = pos;
    }
    assert.ok(pos > 0.99, `${presetName} should settle near 1, got ${pos}`);
    assert.ok(maxPos <= 1.001, `${presetName} should not overshoot, max=${maxPos}`);
  }
});

test('initTactilePress applies immediate data-pressed on pointerdown and clears on pointerup', () => {
  const { env, dom } = loadMotionModule();
  const btn = dom.document.createElement('button');
  btn.matches = (sel) => sel.includes('button');
  btn.closest = (sel) => (sel.includes('button') ? btn : null);
  dom.document.body.appendChild(btn);

  env.emitDocumentEvent('pointerdown', { button: 0, pointerId: 1, target: btn });
  assert.equal(btn.getAttribute('data-pressed'), 'true');

  env.emitDocumentEvent('pointerup', { pointerId: 1, target: btn });
  assert.equal(btn.getAttribute('data-pressed'), null);

  // Disabled button must never enter pressed state.
  btn.disabled = true;
  env.emitDocumentEvent('pointerdown', { button: 0, pointerId: 2, target: btn });
  assert.equal(btn.getAttribute('data-pressed'), null);

  // Leaving the iframe edge (pointerout with null relatedTarget) clears pressed state cleanly.
  btn.disabled = false;
  env.emitDocumentEvent('pointerdown', { button: 0, pointerId: 3, target: btn });
  assert.equal(btn.getAttribute('data-pressed'), 'true');
  env.emitDocumentEvent('pointerout', { relatedTarget: null, target: btn });
  assert.equal(btn.getAttribute('data-pressed'), null);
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

test('FLIP, clip-reveal, and ghost exit are interruptible and respect prefers-reduced-motion', () => {
  const { dom, motion, animations } = loadMotionModule({ withAnimations: true });
  const overlayHost = dom.document.createElement('div');
  overlayHost.getBoundingClientRect = () => ({ left: 0, top: 0, width: 500, height: 400 });
  const list = dom.document.createElement('div');
  list.getBoundingClientRect = () => ({ left: 0, top: 40, width: 500, height: 320 });
  const panel = dom.document.createElement('div');
  panel.getBoundingClientRect = () => ({ left: 20, top: 100, width: 460, height: 140 });
  const row = dom.document.createElement('div');
  let rowTop = 250;
  row.getBoundingClientRect = () => ({ left: 0, top: rowTop, width: 500, height: 40 });
  overlayHost.appendChild(list);
  list.appendChild(panel);
  list.appendChild(row);

  // Capture FLIP before collapse + spawn ghost outside `list`.
  const prevRects = motion.captureRects([row]);
  const exitAnim = motion.spawnExitGhost(panel, {
    key: 'diff:a',
    scrollContainer: list,
    overlayHost,
    radius: '10px',
  });
  assert.ok(exitAnim);
  assert.equal(list.children.length, 2, 'ghost must NOT pollute content list');
  assert.ok(overlayHost.children.some((c) => c.classList.contains('motion-ghost-layer')));

  rowTop = 110;
  motion.playFlip(prevRects, [row]);
  const flipAnim = animations.find((a) => a.target === row);
  assert.ok(flipAnim);
  assert.equal(flipAnim.frames[0].transform, 'translate3d(0.00px, 140.00px, 0)');
  assert.equal(flipAnim.frames[1].transform, 'translate3d(0, 0, 0)');

  // Interrupting collapse mid-flight cancels ghost and resumes reveal from live progress (45%).
  const newPanel = dom.document.createElement('div');
  newPanel.getBoundingClientRect = () => ({ left: 20, top: 100, width: 460, height: 140 });
  const revealAnim = motion.animateClipReveal(newPanel, { key: 'diff:a', radius: '10px' });
  assert.equal(exitAnim.cancelled, true);
  assert.equal(revealAnim.frames[0].clipPath, 'inset(0px 0px 45% 0px round 10px)');

  // Reverse interruption: collapsing while reveal is at 45% resumes exit from 55% clip instead of flashing 100% open.
  const reverseExit = motion.spawnExitGhost(newPanel, {
    key: 'diff:a',
    scrollContainer: list,
    overlayHost,
    radius: '10px',
  });
  assert.equal(revealAnim.cancelled, true);
  assert.equal(reverseExit.frames[0].clipPath, 'inset(0px 0px 55% 0px round 10px)');
  assert.equal(reverseExit.frames[0].opacity, 0.45);

  // Reduced motion disables spatial FLIP and ghosts while keeping subtle opacity reveal.
  const reduced = loadMotionModule({ reducedMotion: true, withAnimations: true });
  const rHost = reduced.dom.document.createElement('div');
  const rEl = reduced.dom.document.createElement('div');
  assert.equal(reduced.motion.spawnExitGhost(rEl, { key: 'x', overlayHost: rHost }), null);
  const rReveal = reduced.motion.animateClipReveal(rEl);
  assert.deepEqual(JSON.parse(JSON.stringify(rReveal.frames)), [{ opacity: 0 }, { opacity: 1 }]);
});

test('attachZoomPanSurface handles anchored zoom, bounded rubber-band drag, and clean destroy', () => {
  const { dom, motion } = loadMotionModule();
  const vp = dom.document.createElement('div');
  vp.clientWidth = 400;
  vp.clientHeight = 300;
  vp.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 300 });
  const img = dom.document.createElement('img');
  img.offsetWidth = 300;
  img.offsetHeight = 200;
  vp.appendChild(img);

  const scaleEvents = [];
  const ctrl = motion.attachZoomPanSurface(vp, img, {
    minScale: 1,
    maxScale: 4,
    toggleScale: 2,
    onScaleChange: (s) => scaleEvents.push(s),
  });

  // Toggle zoom synchronously (no rAF in Node sandbox) anchors around click point.
  ctrl.toggleZoom({ clientX: 300, clientY: 150 });
  assert.equal(ctrl.getState().scale, 2);
  assert.equal(ctrl.getState().zoomed, true);
  assert.ok(img.classList.contains('is-zoomed'));
  assert.ok(scaleEvents.some((e) => e.zoomed));

  // Dragging past bounds applies sublinear rubber-band resistance instead of hard teleport.
  vp.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 200, clientY: 150 });
  vp.dispatch('pointermove', { pointerId: 1, clientX: 500, clientY: 150 });
  const overTx = ctrl.getState().tx;
  assert.ok(overTx > 100 && overTx < 260, `expected rubber-banded tx > 100 and < 260, got ${overTx}`);
  vp.dispatch('pointerup', { pointerId: 1, clientX: 500, clientY: 150 });

  // toggleZoom matches zoomed threshold (> 1.02) so zooming to 1.05x then toggling cleanly returns to 1x.
  ctrl.setZoom(1.05, { immediate: true });
  assert.equal(ctrl.getState().zoomed, true);
  ctrl.toggleZoom();
  assert.equal(ctrl.getState().scale, 1);

  // Clean destroy resets classes and inline transform.
  ctrl.destroy();
  assert.equal(img.classList.contains('is-zoomed'), false);
  assert.equal(img.style.transform, '');
});

test('attachZoomPanSurface showHud mounts contextual reset pill that appears only when zoomed', () => {
  const { dom, motion } = loadMotionModule();
  const vp = dom.document.createElement('div');
  vp.clientWidth = 400;
  vp.clientHeight = 300;
  vp.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 300 });
  const img = dom.document.createElement('img');
  img.offsetWidth = 300;
  img.offsetHeight = 200;
  vp.appendChild(img);

  const ctrl = motion.attachZoomPanSurface(vp, img, {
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
  assert.equal(hud.textContent, '200% · 重置');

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
});

test('JS motion callers avoid hardcoded numeric durations and overlay dock avoids layout jump', () => {
  const jsFiles = [
    'ui/shared/actions.js',
    'ui/shared/context-menu.js',
    'ui/inline/state.js',
    'ui/inline/render.js',
    'ui/inline/events.js',
    'ui/browser/state.js',
    'ui/browser/render.js',
    'ui/browser/events.js',
    'ui/browser/quick-look-shared.js',
    'ui/browser/pdf-preview.js',
    'ui/browser/sqlite-preview.js',
    'ui/browser/archive-preview.js',
    'ui/browser/media-preview.js',
    'ui/question/state.js',
    'ui/question/render.js',
    'ui/question/events.js',
  ];
  for (const rel of jsFiles) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.doesNotMatch(
      src,
      /\b(?:animateDirectionalEnter|animateClipReveal|playFlip|spawnExitGhost)\s*\([^)]*duration\s*:\s*\d+/s,
      `${rel} must use WinExplorerMotion.MOTION_DURATIONS instead of literal duration numbers`
    );
  }
  const browserCss = fs.readFileSync(path.join(ROOT, 'ui/browser/browser.css'), 'utf8');
  assert.match(browserCss, /\.batch-bar\s*\{[^}]*position:\s*absolute;/, '.batch-bar must be an absolute overlay to avoid 0-CLS list jumps');
  assert.match(browserCss, /scroll-padding-block-end:\s*78px;/, 'overlay .batch-bar must pad list scrollIntoView clearance');
  assert.match(browserCss, /var\(--reduced-press-filter\)/, 'browser.css reduced motion press must use theme-aware token');
  const questionCss = fs.readFileSync(path.join(ROOT, 'ui/question/question.css'), 'utf8');
  assert.match(questionCss, /var\(--reduced-press-filter\)/, 'question.css reduced motion press must use theme-aware token');
  const inlineCss = fs.readFileSync(path.join(ROOT, 'ui/inline/inline.css'), 'utf8');
  assert.match(inlineCss, /var\(--reduced-press-filter\)/, 'inline.css reduced motion press must use theme-aware token');
});

test('attachHorizontalRubberBand stays monotonic on small wheel ticks and cancels all child animations on interrupt', () => {
  const { dom, motion, animations } = loadMotionModule({ withAnimations: true });
  const timers = [];
  dom.setTimeout = (fn) => {
    timers.push(fn);
    return timers.length;
  };
  const bar = dom.document.createElement('div');
  bar.scrollWidth = 500;
  bar.clientWidth = 200;
  bar.scrollLeft = 0;
  const c1 = dom.document.createElement('button');
  const c2 = dom.document.createElement('button');
  const c3 = dom.document.createElement('button');
  bar.appendChild(c1);
  bar.appendChild(c2);
  bar.appendChild(c3);

  const detach = motion.attachHorizontalRubberBand(bar);
  // Three small consecutive wheel ticks at left edge must monotonically increase positive overscroll.
  const vals = [];
  for (let i = 0; i < 3; i += 1) {
    bar.dispatch('wheel', { deltaX: -20, deltaY: 0, ctrlKey: false });
    const m = String(c1.style.transform || '').match(/translate3d\(([-\d.]+)px/);
    vals.push(Number(m ? m[1] : 0));
  }
  assert.ok(vals[0] > 0 && vals[1] > vals[0] && vals[2] > vals[1], `expected monotonic outward overscroll, got ${vals}`);

  // Trigger rebound across all 3 children, then interrupt with another wheel event -> ALL 3 animations must cancel and continue outward from live offset (6px)!
  timers.at(-1)();
  assert.equal(animations.length, 3);
  bar.dispatch('wheel', { deltaX: -20, deltaY: 0, ctrlKey: false });
  assert.ok(animations.every((a) => a.cancelled), 'all child rebound animations must cancel on interrupt');
  const resumedMatch = String(c1.style.transform || '').match(/translate3d\(([-\d.]+)px/);
  const resumedPx = Number(resumedMatch ? resumedMatch[1] : 0);
  assert.ok(resumedPx > 6 && resumedPx < 9.5, `interrupting rebound at live 6px must continue smoothly outward without jumping, got ${resumedPx}`);

  detach();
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

test('spawnExitGhost and animateClipReveal resume from live computed clipPath/opacity on mid-flight interrupt', () => {
  const { dom, motion, animations } = loadMotionModule({ withAnimations: true });
  let liveClip = 'inset(0px 0px 68% 0px round 10px)';
  let liveOpacity = '0.32';
  dom.window.getComputedStyle = () => ({
    opacity: liveOpacity,
    transform: 'none',
    clipPath: liveClip,
    background: 'transparent',
    borderRadius: '10px',
    border: 'none',
    boxShadow: 'none',
    padding: '0px',
  });

  const overlayHost = dom.document.createElement('div');
  overlayHost.getBoundingClientRect = () => ({ left: 0, top: 0, width: 500, height: 400 });
  const list = dom.document.createElement('div');
  list.getBoundingClientRect = () => ({ left: 0, top: 40, width: 500, height: 320 });
  const panel = dom.document.createElement('div');
  panel.getBoundingClientRect = () => ({ left: 20, top: 100, width: 460, height: 140 });
  overlayHost.appendChild(list);
  list.appendChild(panel);

  const exitAnim = motion.spawnExitGhost(panel, {
    key: 'live:a',
    scrollContainer: list,
    overlayHost,
    radius: '10px',
  });
  assert.ok(exitAnim);

  // Interrupt ghost exit with reveal: must start from live computed clip (68%) & opacity (0.32), not raw timing.progress (0.45).
  const newPanel = dom.document.createElement('div');
  newPanel.getBoundingClientRect = () => ({ left: 20, top: 100, width: 460, height: 140 });
  const revealAnim = motion.animateClipReveal(newPanel, { key: 'live:a', radius: '10px' });
  assert.equal(exitAnim.cancelled, true);
  assert.equal(revealAnim.frames[0].clipPath, 'inset(0px 0px 68% 0px round 10px)');
  assert.equal(revealAnim.frames[0].opacity, 0.32);

  // Reverse interrupt reveal while live clip is at 22% / opacity 0.78 -> exit ghost must start from 22% & 0.78.
  liveClip = 'inset(0px 0px 22% 0px round 10px)';
  liveOpacity = '0.78';
  const reverseExit = motion.spawnExitGhost(newPanel, {
    key: 'live:a',
    scrollContainer: list,
    overlayHost,
    radius: '10px',
  });
  assert.equal(revealAnim.cancelled, true);
  assert.equal(reverseExit.frames[0].clipPath, 'inset(0px 0px 22% 0px round 10px)');
  assert.equal(reverseExit.frames[0].opacity, 0.78);
});

test('attachZoomPanSurface supports two-pointer pinch-to-zoom, 2-to-1 pan handoff, rubber-band bounds, and rAF velocity preservation', () => {
  const { dom, motion } = loadMotionModule();
  const rafQueue = [];
  let nextRafId = 1;
  dom.window.requestAnimationFrame = (cb) => {
    const id = nextRafId++;
    rafQueue.push({ id, cb, cancelled: false });
    return id;
  };
  dom.window.cancelAnimationFrame = (id) => {
    const entry = rafQueue.find((r) => r.id === id);
    if (entry) entry.cancelled = true;
  };
  dom.requestAnimationFrame = dom.window.requestAnimationFrame;
  dom.cancelAnimationFrame = dom.window.cancelAnimationFrame;

  let nowMs = 1000;
  dom.performance = { now: () => nowMs };

  const vp = dom.document.createElement('div');
  vp.clientWidth = 400;
  vp.clientHeight = 300;
  vp.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 300 });
  const img = dom.document.createElement('img');
  img.offsetWidth = 300;
  img.offsetHeight = 200;
  vp.appendChild(img);

  const ctrl = motion.attachZoomPanSurface(vp, img, { minScale: 1, maxScale: 4, toggleScale: 2 });

  // Two-pointer pinch out (distance 100 -> 200 around center (200, 150)) scales to 2x.
  vp.dispatch('pointerdown', { pointerId: 1, button: 0, clientX: 150, clientY: 150 });
  vp.dispatch('pointerdown', { pointerId: 2, button: 0, clientX: 250, clientY: 150 });
  vp.dispatch('pointermove', { pointerId: 1, clientX: 100, clientY: 150 });
  vp.dispatch('pointermove', { pointerId: 2, clientX: 300, clientY: 150 });
  assert.ok(ctrl.getState().scale > 1.8 && ctrl.getState().scale < 2.2, `expected ~2x pinch zoom, got ${ctrl.getState().scale}`);

  // Lifting finger 2 leaves finger 1 for continuous pan without jump.
  vp.dispatch('pointerup', { pointerId: 2, clientX: 300, clientY: 150 });
  const txBeforeOneFingerPan = ctrl.getState().tx;
  vp.dispatch('pointermove', { pointerId: 1, clientX: 140, clientY: 150 });
  assert.ok(ctrl.getState().tx > txBeforeOneFingerPan, '2->1 finger handoff should pan smoothly rightward');
  vp.dispatch('pointerup', { pointerId: 1, clientX: 140, clientY: 150 });

  // Mid-flight setZoom with active rAF preserves running spring loop instead of crashing or snapping to target on first tick.
  ctrl.setZoom(1, { immediate: true });
  ctrl.setZoom(2.5);
  assert.ok(rafQueue.length >= 1);
  nowMs += 16;
  rafQueue.find((r) => !r.cancelled)?.cb(nowMs);
  const midScale = ctrl.getState().scale;
  assert.ok(midScale > 1 && midScale < 2.5, `expected spring step mid-flight, got ${midScale}`);

  // Interrupting mid-flight toward 3x continues cleanly without snapping backwards.
  ctrl.setZoom(3.0);
  nowMs += 16;
  const activeRaf = rafQueue.filter((r) => !r.cancelled).at(-1);
  activeRaf?.cb(nowMs);
  assert.ok(ctrl.getState().scale >= midScale, 'interrupting zoom mid-flight must continue smoothly without velocity snap');

  ctrl.destroy();
  assert.equal(img.style.transform, '');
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
  assert.match(browserCss, /\.tabs,\s*\.ql-pdf-mode-group,\s*\.ql-doc-mode-group,\s*\.ql-media-rates\s*\{[^}]*display:\s*inline-grid;/);
  assert.match(browserCss, /@starting-style\s*\{[\s\S]*\.toast:is\(:popover-open,\s*\.show\)/);
  assert.match(browserCss, /\.toast\s*\{[^}]*translate:\s*-50%\s+0;/, '.toast must decouple horizontal centering via standalone translate so FLIP transform never jumps');
});

test('Liquid Glass SVG refraction engine is removed while pure CSS glass tokens remain intact', () => {
  const { dom, motion } = loadMotionModule();
  assert.equal(motion.initLiquidGlass, undefined);
  assert.equal(motion.registerLiquidGlass, undefined);
  assert.equal(dom.document.querySelector('svg[data-win-liquid-glass="1"]'), null);

  const vp = dom.document.createElement('div');
  vp.clientWidth = 400;
  vp.clientHeight = 300;
  vp.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 300 });
  const img = dom.document.createElement('img');
  vp.appendChild(img);
  const ctrl = motion.attachZoomPanSurface(vp, img, { showHud: true });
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
