function applyTheme(theme) {
  if (theme === 'dark' || theme === 'light') {
    document.documentElement.setAttribute('data-theme', theme);
  }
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

function applyHostContext(ctx) {
  if (!ctx || typeof ctx !== 'object') return;
  if (ctx.theme) applyTheme(ctx.theme);
  if (ctx.styles && ctx.styles.variables) {
    applyStyleVariables(ctx.styles.variables);
  }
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
    maxConcurrentToolCalls = 4,
    onToolInput = null,
    onToolResult = null,
    onToolCancelled = null,
    onHostContext = null,
  } = options;

  let rpcId = 1;
  let connected = false;
  let disposed = false;
  const teardownCallbacks = new Set();
  const teardownError = () => new Error('界面资源已卸载');
  let hostCapabilities = {};
  let hostContext = {};
  let lastSize = { width: -1, height: -1 };
  const pending = new Map();
  const maxInFlight = Math.max(
    1,
    Number.isInteger(maxConcurrentToolCalls) ? maxConcurrentToolCalls : 4
  );
  const maxLowInFlight = maxInFlight > 1 ? Math.min(2, maxInFlight - 1) : 1;
  let inFlightToolCalls = 0;
  let inFlightLowCalls = 0;
  const highToolQueue = [];
  const normalToolQueue = [];
  const lowToolQueue = [];

  function postToHost(payload) {
    window.parent.postMessage(payload, '*');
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
        reject(new Error(`请求超时: ${method}`));
      }, timeoutMs);
      pending.set(id, {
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

  function getMaxInlineHeight(fallback = 800) {
    const raw = hostContext && hostContext.containerDimensions && hostContext.containerDimensions.maxHeight;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 150) {
      return Math.min(fallback, Math.floor(raw));
    }
    return fallback;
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

  function handleMessage(event) {
    if (window.parent && event.source && event.source !== window.parent) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.jsonrpc !== undefined && msg.jsonrpc !== '2.0') return;
    if (msg.id === undefined && !msg.method) return;

    if (msg.id !== undefined && msg.id !== null && !msg.method) {
      const entry = pending.get(msg.id);
      if (entry) {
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
        disposed = true;
        connected = false;
        const error = teardownError();
        for (const queue of [highToolQueue, normalToolQueue, lowToolQueue]) {
          for (const entry of queue.splice(0)) entry.reject(error);
        }
        for (const entry of pending.values()) entry.reject(error);
        pending.clear();
        window.removeEventListener('message', handleMessage);
        for (const cleanup of teardownCallbacks) {
          try { cleanup(); } catch (err) { console.error(err); }
        }
        teardownCallbacks.clear();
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
      applyHostContext(msg.params);
      if (onHostContext) onHostContext(hostContext);
    } else if (msg.method === 'ui/notifications/tool-input') {
      if (onToolInput) onToolInput(msg.params || {});
    } else if (msg.method === 'ui/notifications/tool-result') {
      if (onToolResult) onToolResult(msg.params || {});
    } else if (msg.method === 'ui/notifications/tool-cancelled') {
      if (onToolCancelled) onToolCancelled(msg.params || {});
    }
  }
  window.addEventListener('message', handleMessage);

  async function connect() {
    const initRes = await sendRequest('ui/initialize', {
      protocolVersion: '2026-01-26',
      appInfo: { name: appName, version: appVersion },
      appCapabilities: {},
    });
    if (disposed) throw teardownError();
    if (initRes && initRes.hostCapabilities) {
      hostCapabilities = initRes.hostCapabilities;
    }
    if (initRes && initRes.hostContext) {
      hostContext = mergeHostContext(hostContext, initRes.hostContext);
      applyHostContext(initRes.hostContext);
      if (onHostContext) onHostContext(hostContext);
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

  function measureFlexCardHeight(cardEl, scrollEl, maxScrollHeight = Infinity) {
    const borderY =
      cardEl && typeof cardEl.offsetHeight === 'number' && typeof cardEl.clientHeight === 'number'
        ? Math.max(0, cardEl.offsetHeight - cardEl.clientHeight)
        : 0;
    let baseH = cardEl ? (cardEl.scrollHeight || 0) + borderY : 0;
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
      const targetScrollH = Math.min(scrollEl.scrollHeight, maxScrollHeight);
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
    let menuMinHeight = 0;
    function report() {
      if (disposed) return;
      const maxH = getMaxInlineHeight(fallbackMaxHeight);
      const effectiveMin = Math.min(minHeight, maxH);
      const measured = typeof measureHeight === 'function'
        ? measureHeight()
        : measureFlexCardHeight(observeEl, scrollEl, maxScrollHeight);
      const h = Math.min(maxH, Math.max(effectiveMin, measured || 0, menuMinHeight));
      reportSize(document.documentElement.scrollWidth, h);
    }
    if (observeEl && typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(report);
      observer.observe(observeEl);
      onTeardown(() => observer.disconnect());
    }
    return {
      report,
      getMaxHeight: () => getMaxInlineHeight(fallbackMaxHeight),
      expandForMenu(neededH) {
        const maxH = getMaxInlineHeight(fallbackMaxHeight);
        const target = Math.min(maxH, neededH);
        menuMinHeight = Math.min(maxH, Math.max(menuMinHeight, target));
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
    onTeardown,
    isConnected: () => connected,
    getHostCapabilities: () => hostCapabilities,
    getMaxInlineHeight,
    hasConversationSurface,
    canPreview,
  };
}

window.WinExplorerRpc = { createBridge, getToolResultError };
