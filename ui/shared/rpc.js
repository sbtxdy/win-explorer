function applyTheme(theme) {
  if (theme === 'dark' || theme === 'light') {
    document.documentElement.setAttribute('data-theme', theme);
  }
}

function parseRgbChannel(token) {
  const s = token.trim();
  if (s.endsWith('%')) {
    const pct = parseFloat(s);
    return Number.isFinite(pct) ? Math.max(0, Math.min(255, (pct / 100) * 255)) : NaN;
  }
  const num = parseFloat(s);
  return Number.isFinite(num) ? Math.max(0, Math.min(255, num)) : NaN;
}

function parseAlphaChannel(token) {
  if (token == null) return 1;
  const s = token.trim();
  if (s.endsWith('%')) {
    const pct = parseFloat(s);
    return Number.isFinite(pct) ? Math.max(0, Math.min(1, pct / 100)) : 1;
  }
  const num = parseFloat(s);
  return Number.isFinite(num) ? Math.max(0, Math.min(1, num)) : 1;
}

function srgbToTheme(r, g, b) {
  if (![r, g, b].every(Number.isFinite)) return null;
  const toLinear = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  const lum = 0.2126 * toLinear(r / 255) + 0.7152 * toLinear(g / 255) + 0.0722 * toLinear(b / 255);
  return lum < 0.2 ? 'dark' : 'light';
}

function inferThemeFromColor(rawColor) {
  if (typeof rawColor !== 'string') return null;
  const trimmed = rawColor.trim().toLowerCase();
  if (!trimmed) return null;

  const hexMatch = trimmed.match(/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/);
  if (hexMatch) {
    const hex = hexMatch[1];
    if (hex.length === 3 || hex.length === 4) {
      const a = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1;
      if (a === 0) return null;
      return srgbToTheme(
        parseInt(hex[0] + hex[0], 16),
        parseInt(hex[1] + hex[1], 16),
        parseInt(hex[2] + hex[2], 16)
      );
    }
    const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
    if (a === 0) return null;
    return srgbToTheme(
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16)
    );
  }

  const rgbMatch = trimmed.match(/^rgba?\(\s*([^)]+)\)$/);
  if (rgbMatch) {
    const parts = rgbMatch[1].replace(/\s*\/\s*/, ' ').split(/[\s,]+/).filter(Boolean);
    if (parts.length < 3) return null;
    if (parts.length >= 4 && parseAlphaChannel(parts[3]) === 0) return null;
    return srgbToTheme(parseRgbChannel(parts[0]), parseRgbChannel(parts[1]), parseRgbChannel(parts[2]));
  }

  const hslMatch = trimmed.match(/^hsla?\(\s*([^)]+)\)$/);
  if (hslMatch) {
    const parts = hslMatch[1].replace(/\s*\/\s*/, ' ').split(/[\s,]+/).filter(Boolean);
    if (parts.length < 3) return null;
    if (parts.length >= 4 && parseAlphaChannel(parts[3]) === 0) return null;
    const hRaw = parseFloat(parts[0]);
    const s = Math.max(0, Math.min(1, parseFloat(parts[1]) / 100));
    const l = Math.max(0, Math.min(1, parseFloat(parts[2]) / 100));
    if (![hRaw, s, l].every(Number.isFinite)) return null;
    const h = ((hRaw % 360) + 360) % 360;
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = l - c / 2;
    let r1 = 0;
    let g1 = 0;
    let b1 = 0;
    if (h < 60) [r1, g1, b1] = [c, x, 0];
    else if (h < 120) [r1, g1, b1] = [x, c, 0];
    else if (h < 180) [r1, g1, b1] = [0, c, x];
    else if (h < 240) [r1, g1, b1] = [0, x, c];
    else if (h < 300) [r1, g1, b1] = [x, 0, c];
    else [r1, g1, b1] = [c, 0, x];
    return srgbToTheme((r1 + m) * 255, (g1 + m) * 255, (b1 + m) * 255);
  }

  const okMatch = trimmed.match(/^ok(?:lch|lab)\(\s*([^)]+)\)$/);
  if (okMatch) {
    const parts = okMatch[1].replace(/\s*\/\s*/, ' ').split(/[\s,]+/).filter(Boolean);
    if (parts.length < 3) return null;
    if (parts.length >= 4 && parseAlphaChannel(parts[3]) === 0) return null;
    const rawL = parts[0];
    const l = rawL.endsWith('%') ? parseFloat(rawL) / 100 : parseFloat(rawL);
    if (!Number.isFinite(l)) return null;
    return l < 0.55 ? 'dark' : 'light';
  }

  return null;
}

function inferThemeFromStyleVariables(vars) {
  if (!vars || typeof vars !== 'object') return null;
  return (
    inferThemeFromColor(vars['--color-background-primary']) ||
    inferThemeFromColor(vars['--color-background-secondary'])
  );
}

function applyStyleVariables(vars) {
  if (!vars || typeof vars !== 'object') return;
  const root = document.documentElement;
  for (const [k, v] of Object.entries(vars)) {
    if (typeof v === 'string' && k.startsWith('--')) {
      root.style.setProperty(k, v);
    }
  }
}

function applyHostContext(ctx, { hasExplicitTheme = false } = {}) {
  if (!ctx || typeof ctx !== 'object') return false;
  let explicitApplied = false;
  if (ctx.theme === 'dark' || ctx.theme === 'light') {
    applyTheme(ctx.theme);
    explicitApplied = true;
  }
  if (ctx.styles && ctx.styles.variables) {
    applyStyleVariables(ctx.styles.variables);
    if (!explicitApplied && !hasExplicitTheme) {
      const inferred = inferThemeFromStyleVariables(ctx.styles.variables);
      if (inferred) applyTheme(inferred);
    }
  }
  return explicitApplied;
}

function mergeHostContext(prev, next) {
  if (!next || typeof next !== 'object') return prev;
  return {
    ...prev,
    ...next,
    styles: next.styles
      ? {
          ...(prev.styles || {}),
          ...next.styles,
          variables: {
            ...((prev.styles && prev.styles.variables) || {}),
            ...(next.styles.variables || {}),
          },
        }
      : prev.styles,
    containerDimensions: next.containerDimensions
      ? { ...(prev.containerDimensions || {}), ...next.containerDimensions }
      : prev.containerDimensions,
  };
}

function getToolResultError(res, fallback = '工具调用失败') {
  if (!res || !res.isError) return null;
  const text = Array.isArray(res.content)
    ? res.content
        .map((item) => (item && typeof item.text === 'string' ? item.text.trim() : ''))
        .filter(Boolean)
        .join('\n')
    : '';
  return text || fallback;
}

function createBridge(options = {}) {
  const {
    appName = 'Win Explorer',
    appVersion = '__APP_VERSION__',
    maxConcurrentToolCalls = 8,
    onToolInput = null,
    onToolResult = null,
    onToolCancelled = null,
    onHostContext = null,
  } = options;

  let rpcId = 1;
  let connected = false;
  let disposed = false;
  let disposing = false;
  let hasExplicitTheme = false;
  let hostReady = false;
  let hostReadyTimer = null;
  let targetOrigin = '*';
  const beforeTeardownCallbacks = new Set();
  const teardownCallbacks = new Set();
  const teardownError = () => {
    const err = new Error('界面资源已卸载');
    err.code = 'DISPOSED';
    return err;
  };
  let hostCapabilities = {};
  let hostContext = {};
  let lastSize = { width: -1, height: -1 };

  function markHostReady() {
    if (hostReadyTimer) {
      clearTimeout(hostReadyTimer);
      hostReadyTimer = null;
    }
    if (hostReady) return;
    hostReady = true;
    if (document.documentElement && typeof document.documentElement.setAttribute === 'function') {
      document.documentElement.setAttribute('data-host-ready', '');
    }
  }

  hostReadyTimer = setTimeout(markHostReady, 180);
  teardownCallbacks.add(() => {
    if (hostReadyTimer) {
      clearTimeout(hostReadyTimer);
      hostReadyTimer = null;
    }
  });
  const pending = new Map();
  const maxInFlight = Math.max(
    1,
    Number.isInteger(maxConcurrentToolCalls) ? maxConcurrentToolCalls : 8
  );
  const maxLowInFlight = maxInFlight > 1 ? Math.min(4, maxInFlight - 1) : 1;
  let inFlightToolCalls = 0;
  let inFlightLowCalls = 0;
  const highToolQueue = [];
  const normalToolQueue = [];
  const lowToolQueue = [];

  function postToHost(payload) {
    window.parent.postMessage(payload, targetOrigin);
  }

  function formatTimeoutError(method) {
    if (method === 'ui/initialize') return '与宿主建立连接超时，请重试';
    if (method === 'ui/message') return '发送消息响应超时，请稍后重试';
    if (method === 'ui/update-model-context') return '引用到对话响应超时，请稍后重试';
    if (method === 'com.google.antigravity/toggle-aux-pane') return '侧栏预览响应超时，请稍后重试';
    if (method === 'tools/call') return '操作响应超时，请稍后重试';
    return '请求响应超时，请稍后重试';
  }

  function createTimeoutError(method) {
    const err = new Error(formatTimeoutError(method));
    err.code = 'TIMEOUT';
    return err;
  }

  function sendRequest(method, params, requestOptions = {}) {
    if (disposed) return Promise.reject(teardownError());
    const id = rpcId++;
    const timeoutMs =
      Number.isFinite(requestOptions?.timeoutMs) && requestOptions.timeoutMs > 0
        ? requestOptions.timeoutMs
        : 15000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(createTimeoutError(method));
      }, timeoutMs);
      pending.set(id, {
        method,
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      postToHost({ jsonrpc: '2.0', id, method, params: params || {} });
    });
  }

  function popNextToolCall() {
    if (highToolQueue.length > 0) return highToolQueue.shift();
    if (normalToolQueue.length > 0) return normalToolQueue.shift();
    if (lowToolQueue.length > 0 && inFlightLowCalls < maxLowInFlight) {
      return lowToolQueue.shift();
    }
    return null;
  }

  function drainToolCallQueue() {
    while (!disposed && inFlightToolCalls < maxInFlight) {
      const next = popNextToolCall();
      if (!next) break;
      inFlightToolCalls += 1;
      if (next.isLow) inFlightLowCalls += 1;
      sendRequest('tools/call', { name: next.name, arguments: next.args }, next.options)
        .then((res) => {
          const errMsg = getToolResultError(res);
          if (errMsg) {
            next.reject(new Error(errMsg));
            return;
          }
          next.resolve(res);
        }, next.reject)
        .finally(() => {
          inFlightToolCalls -= 1;
          if (next.isLow) inFlightLowCalls -= 1;
          drainToolCallQueue();
        });
    }
  }

  function callServerTool(name, args, callOptions = {}) {
    if (disposed) return Promise.reject(teardownError());
    const opts = callOptions || {};
    const priority = opts.priority === 'high' || opts.priority === 'low' ? opts.priority : 'normal';
    const isLow = priority === 'low';
    const targetQueue = priority === 'high' ? highToolQueue : isLow ? lowToolQueue : normalToolQueue;
    return new Promise((resolve, reject) => {
      targetQueue.push({ name, args: args || {}, options: opts, isLow, resolve, reject });
      drainToolCallQueue();
    });
  }

  function reportSize(width, height) {
    if (!connected) return;
    const w = Math.round(width);
    const h = Math.round(height);
    if (w === lastSize.width && h === lastSize.height) return;
    lastSize = { width: w, height: h };
    postToHost({
      jsonrpc: '2.0',
      method: 'ui/notifications/size-changed',
      params: { width: w, height: h },
    });
  }

  function getHostContext() {
    return { ...hostContext };
  }

  function getMaxInlineHeight(fallback = 800) {
    const raw = hostContext && hostContext.containerDimensions && hostContext.containerDimensions.maxHeight;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 150) {
      return Math.min(Math.max(fallback, 4096), Math.floor(raw));
    }
    return fallback;
  }

  function onBeforeTeardown(callback) {
    if (!disposed && !disposing) beforeTeardownCallbacks.add(callback);
  }

  function onTeardown(callback) {
    if (disposed) callback();
    else teardownCallbacks.add(callback);
  }

  function createBootstrapRecovery(callback, delay = 700) {
    let timer = null;
    let generation = 0;

    function cancel() {
      clearTimeout(timer);
      timer = null;
      generation += 1;
    }

    function schedule(wait = delay) {
      cancel();
      if (disposed) return;
      const current = generation;
      timer = setTimeout(() => {
        timer = null;
        callback(() => !disposed && current === generation);
      }, wait);
    }

    onTeardown(cancel);
    return { schedule, cancel };
  }

  function dispose() {
    if (disposed || disposing) return;
    disposing = true;
    for (const before of beforeTeardownCallbacks) {
      try { before(); } catch (err) { console.error(err); }
    }
    beforeTeardownCallbacks.clear();
    disposed = true;
    connected = false;
    const error = teardownError();
    for (const queue of [highToolQueue, normalToolQueue, lowToolQueue]) {
      for (const entry of queue.splice(0)) entry.reject(error);
    }
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
    window.removeEventListener('message', handleMessage);
    window.removeEventListener('pagehide', dispose);
    for (const cleanup of teardownCallbacks) {
      try { cleanup(); } catch (err) { console.error(err); }
    }
    teardownCallbacks.clear();
  }

  function handleMessage(event) {
    if (window.parent && event.source && event.source !== window.parent) return;
    if (
      targetOrigin !== '*' &&
      typeof event.origin === 'string' &&
      event.origin &&
      event.origin !== targetOrigin
    ) {
      return;
    }
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.jsonrpc !== undefined && msg.jsonrpc !== '2.0') return;
    if (msg.id === undefined && !msg.method) return;

    if (msg.id !== undefined && msg.id !== null && !msg.method) {
      const entry = pending.get(msg.id);
      if (entry) {
        if (
          entry.method === 'ui/initialize' &&
          !msg.error &&
          targetOrigin === '*' &&
          typeof event.origin === 'string' &&
          event.origin &&
          event.origin !== 'null'
        ) {
          targetOrigin = event.origin;
        }
        pending.delete(msg.id);
        if (msg.error) {
          entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          entry.resolve(msg.result);
        }
      }
      return;
    }

    if (msg.id !== undefined && msg.id !== null && msg.method) {
      if (msg.method === 'ping') {
        postToHost({ jsonrpc: '2.0', id: msg.id, result: {} });
      } else if (msg.method === 'ui/resource-teardown') {
        dispose();
        postToHost({ jsonrpc: '2.0', id: msg.id, result: {} });
      } else {
        postToHost({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${msg.method}` },
        });
      }
      return;
    }

    if (msg.method === 'ui/notifications/host-context-changed') {
      hostContext = mergeHostContext(hostContext, msg.params);
      if (applyHostContext(msg.params, { hasExplicitTheme })) {
        hasExplicitTheme = true;
      }
      markHostReady();
      if (onHostContext) onHostContext(getHostContext());
    } else if (msg.method === 'ui/notifications/tool-input') {
      if (onToolInput) onToolInput(msg.params || {});
    } else if (msg.method === 'ui/notifications/tool-result') {
      if (onToolResult) onToolResult(msg.params || {});
    } else if (msg.method === 'ui/notifications/tool-cancelled') {
      if (onToolCancelled) onToolCancelled(msg.params || {});
    } else if (msg.method === 'ui/resource-teardown') {
      dispose();
    }
  }
  window.addEventListener('message', handleMessage);
  window.addEventListener('pagehide', dispose);

  async function connect() {
    let initRes;
    try {
      initRes = await sendRequest('ui/initialize', {
        protocolVersion: '2026-01-26',
        appInfo: { name: appName, version: appVersion },
        appCapabilities: {},
      });
    } catch (err) {
      markHostReady();
      throw err;
    }
    if (disposed) throw teardownError();
    if (initRes && initRes.hostCapabilities) {
      hostCapabilities = initRes.hostCapabilities;
    }
    if (initRes && initRes.hostContext) {
      hostContext = mergeHostContext(hostContext, initRes.hostContext);
      if (applyHostContext(initRes.hostContext, { hasExplicitTheme })) {
        hasExplicitTheme = true;
      }
      markHostReady();
      if (onHostContext) onHostContext(getHostContext());
    } else {
      markHostReady();
    }
    postToHost({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} });
    connected = true;
    return initRes;
  }

  function hasConversationSurface() {
    return Boolean(hostCapabilities.updateModelContext || hostCapabilities.message);
  }

  function canPreview() {
    if (!connected) return true;
    return hasConversationSurface();
  }

  function hasActiveDownwardMotion(rootEl) {
    const motion = typeof window !== 'undefined' ? window.WinExplorerMotion : null;
    return Boolean(
      motion &&
      typeof motion.hasActiveDownwardMotion === 'function' &&
      motion.hasActiveDownwardMotion(rootEl)
    );
  }

  function measureUntransformedScrollHeight(containerEl) {
    if (!containerEl) return 0;
    const rawScrollH = typeof containerEl.scrollHeight === 'number' ? containerEl.scrollHeight : 0;
    if (!hasActiveDownwardMotion(containerEl)) return rawScrollH;
    const children = containerEl.children;
    if (!children || !children.length) return rawScrollH;

    let padBottom = 0;
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const cs = window.getComputedStyle(containerEl);
      const pb = parseFloat(cs?.paddingBottom);
      if (Number.isFinite(pb)) padBottom = pb;
    }
    const containerTop = typeof containerEl.offsetTop === 'number' ? containerEl.offsetTop : 0;
    const containerBorderTop = typeof containerEl.clientTop === 'number' ? containerEl.clientTop : 0;
    const containerParent = containerEl.offsetParent;

    let maxBottom = 0;
    let sawFlowChild = false;
    for (let i = 0; i < children.length; i += 1) {
      const ch = children[i];
      if (!ch || typeof ch.offsetHeight !== 'number' || typeof ch.offsetTop !== 'number') continue;
      let marginBottom = 0;
      if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        const chStyle = window.getComputedStyle(ch);
        if (chStyle) {
          if (chStyle.display === 'none' || chStyle.position === 'absolute' || chStyle.position === 'fixed') {
            continue;
          }
          const mb = parseFloat(chStyle.marginBottom);
          if (Number.isFinite(mb)) marginBottom = mb;
        }
      } else if (ch.style && ch.style.display === 'none') {
        continue;
      }
      const chParent = ch.offsetParent;
      let relTop;
      if (chParent === containerEl) {
        relTop = ch.offsetTop;
      } else if (chParent === containerParent) {
        relTop = ch.offsetTop - containerTop - containerBorderTop;
      } else {
        return rawScrollH;
      }
      sawFlowChild = true;
      const bottom = relTop + ch.offsetHeight + marginBottom;
      if (bottom > maxBottom) maxBottom = bottom;
    }
    if (!sawFlowChild) return rawScrollH;
    const clientH = typeof containerEl.clientHeight === 'number' ? containerEl.clientHeight : 0;
    const measured = Math.ceil(maxBottom + padBottom);
    return Math.min(rawScrollH, Math.max(clientH, measured));
  }

  function measureFlexCardHeight(cardEl, scrollEl, maxScrollHeight = Infinity) {
    const borderY =
      cardEl && typeof cardEl.offsetHeight === 'number' && typeof cardEl.clientHeight === 'number'
        ? Math.max(0, cardEl.offsetHeight - cardEl.clientHeight)
        : 0;
    let baseH = cardEl ? measureUntransformedScrollHeight(cardEl) + borderY : 0;
    if (cardEl && typeof cardEl.getBoundingClientRect === 'function') {
      const rectH = cardEl.getBoundingClientRect()?.height;
      if (Number.isFinite(rectH) && rectH > baseH && rectH - baseH < 1) {
        baseH = Math.ceil(rectH);
      }
    }
    if (
      cardEl &&
      scrollEl &&
      typeof scrollEl.clientHeight === 'number' &&
      typeof scrollEl.scrollHeight === 'number' &&
      baseH >= scrollEl.clientHeight
    ) {
      const targetScrollH = Math.min(measureUntransformedScrollHeight(scrollEl), maxScrollHeight);
      if (targetScrollH > scrollEl.clientHeight) {
        return baseH + (targetScrollH - scrollEl.clientHeight);
      }
    }
    return baseH;
  }

  function createSizeReporter({
    measureHeight = null,
    scrollEl = null,
    maxScrollHeight = Infinity,
    minHeight = 96,
    fallbackMaxHeight = 800,
    observeEl = null,
  } = {}) {
    const OSC_WINDOW_MS = 600;
    const OSC_HOLD_MS = 1500;
    let menuMinHeight = 0;
    let lastReportedH = -1;
    let lastObservedDir = 0;
    let lastObservedAt = 0;
    let holdHeight = 0;
    let holdUntil = 0;
    let observedRafId = 0;
    let observedRafSeq = 0;
    let observedDirty = false;
    let pendingMotionSettleMode = null;

    function cancelObservedFrame() {
      observedRafSeq += 1;
      observedDirty = false;
      if (observedRafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(observedRafId);
      }
      observedRafId = 0;
    }

    function clearOscillationHold() {
      lastObservedDir = 0;
      lastObservedAt = 0;
      holdHeight = 0;
      holdUntil = 0;
    }

    function measureTarget() {
      const maxH = getMaxInlineHeight(fallbackMaxHeight);
      const effectiveMin = Math.min(minHeight, maxH);
      const rawMaxScrollH =
        typeof maxScrollHeight === 'function' ? maxScrollHeight(maxH) : maxScrollHeight;
      const resolvedMaxScrollH =
        typeof rawMaxScrollH === 'number' && !Number.isNaN(rawMaxScrollH) ? rawMaxScrollH : Infinity;
      const measured = typeof measureHeight === 'function'
        ? measureHeight({
            measureFlexCardHeight: () => measureFlexCardHeight(observeEl, scrollEl, resolvedMaxScrollH),
            measureScrollHeight: measureUntransformedScrollHeight,
            maxHeight: maxH,
          })
        : measureFlexCardHeight(observeEl, scrollEl, resolvedMaxScrollH);
      const h = Math.round(Math.min(maxH, Math.max(effectiveMin, measured || 0, menuMinHeight)));
      return { maxH, h };
    }

    function report() {
      if (disposed) return;
      cancelObservedFrame();
      clearOscillationHold();
      pendingMotionSettleMode = hasActiveDownwardMotion(observeEl) ? 'explicit' : null;
      const { h } = measureTarget();
      if (connected) {
        lastReportedH = h;
      }
      reportSize(document.documentElement.scrollWidth, h);
    }

    function flushObserved() {
      if (disposed) return;
      if (hasActiveDownwardMotion(observeEl) && !pendingMotionSettleMode) {
        pendingMotionSettleMode = 'observed';
      }
      const { maxH, h: rawH } = measureTarget();
      if (!connected) return;
      let h = rawH;
      const now = Date.now();
      if (holdHeight > 0 && now >= holdUntil) {
        holdHeight = 0;
        holdUntil = 0;
      }
      if (holdHeight > 0) {
        const clampedHold = Math.min(maxH, holdHeight);
        if (h < clampedHold) {
          h = clampedHold;
        } else if (h > clampedHold) {
          holdHeight = h;
          holdUntil = now + OSC_HOLD_MS;
        }
      } else if (lastReportedH >= 0 && h !== lastReportedH) {
        const dir = h > lastReportedH ? 1 : -1;
        if (lastObservedDir !== 0 && dir !== lastObservedDir && now - lastObservedAt <= OSC_WINDOW_MS) {
          // Break ResizeObserver <-> host-iframe feedback loops by holding the taller bound briefly.
          holdHeight = Math.max(lastReportedH, h);
          holdUntil = now + OSC_HOLD_MS;
          h = Math.min(maxH, Math.max(h, holdHeight));
          lastObservedDir = 0;
          lastObservedAt = now;
        } else {
          lastObservedDir = dir;
          lastObservedAt = now;
        }
      }
      lastReportedH = h;
      reportSize(document.documentElement.scrollWidth, h);
    }

    function reportObserved() {
      if (disposed) return;
      if (observedRafId) {
        observedDirty = true;
        return;
      }
      flushObserved();
      if (typeof requestAnimationFrame === 'function' && !disposed) {
        const seq = ++observedRafSeq;
        observedRafId = requestAnimationFrame(() => {
          if (seq !== observedRafSeq) return;
          observedRafId = 0;
          if (!observedDirty || disposed) return;
          observedDirty = false;
          flushObserved();
        });
      }
    }

    if (observeEl && typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(reportObserved);
      observer.observe(observeEl);
      onTeardown(() => observer.disconnect());
    }
    const motion = typeof window !== 'undefined' ? window.WinExplorerMotion : null;
    if (motion && typeof motion.onDownwardMotionSettled === 'function') {
      const offMotionSettled = motion.onDownwardMotionSettled(() => {
        if (disposed || !pendingMotionSettleMode) return;
        const mode = pendingMotionSettleMode;
        pendingMotionSettleMode = null;
        if (mode === 'explicit') report();
        else reportObserved();
      });
      onTeardown(() => {
        pendingMotionSettleMode = null;
        offMotionSettled();
      });
    }
    onTeardown(cancelObservedFrame);

    return {
      report,
      reportObserved,
      getMaxHeight: () => getMaxInlineHeight(fallbackMaxHeight),
      expandForMenu(neededH) {
        const maxH = getMaxInlineHeight(fallbackMaxHeight);
        const safeNeeded = Number.isFinite(neededH) ? Math.ceil(neededH) : 0;
        menuMinHeight = Math.min(maxH, Math.max(0, safeNeeded));
        report();
        return menuMinHeight;
      },
      resetMenuHeight() {
        if (menuMinHeight) {
          menuMinHeight = 0;
          report();
        }
      },
    };
  }

  return {
    connect,
    sendRequest,
    callServerTool,
    createSizeReporter,
    createBootstrapRecovery,
    onBeforeTeardown,
    onTeardown,
    isConnected: () => connected,
    getHostCapabilities: () => hostCapabilities,
    getHostContext,
    getMaxInlineHeight,
    hasConversationSurface,
    canPreview,
  };
}

window.WinExplorerRpc = { createBridge, getToolResultError };
