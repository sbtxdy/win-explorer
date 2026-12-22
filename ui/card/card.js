// Declarative card shell: RPC bridge, reactive state manager, actions (copy/send/reset), and auto-resize.

const {
  humanizeErrorMessage,
  flashButtonCopied,
  setEmptyMessage,
  createStatusNotifier,
  observeIndicatorResize,
  scheduleRaf,
} = window.WinExplorerUtils;

const elCard = document.getElementById('dcard');
const elHeader = document.getElementById('d-header');
const elBadge = document.getElementById('d-badge');
const elTitle = document.getElementById('d-title');
const elBody = document.getElementById('d-body');
const elSubtitle = document.getElementById('d-subtitle');
const elBlocks = document.getElementById('d-blocks');
const elEmpty = document.getElementById('d-empty');
const elFooter = document.getElementById('d-footer');
const elFooterMeta = document.getElementById('d-footer-meta');
const elFooterActions = document.getElementById('d-footer-actions');
const elStatus = document.getElementById('status-bar');

const cardApp = {
  card: null,
  initialState: {},
  state: {},
  checklists: new Map(),
  initialChecklists: new Map(),
  updaters: [],
  indicatorSyncers: [],
  resetHooks: [],
  disposed: false,
  receivedInitial: false,
  sending: false,
  uidSeq: 0,
};

let sizeReporter = null;
function reportSize() {
  if (sizeReporter) sizeReporter.report();
}

const showStatus = createStatusNotifier(elStatus, { durationMs: 2600 });

const rpc = window.WinExplorerRpc.createBridge({
  appName: 'Win Explorer Declarative Card',
  appVersion: '__APP_VERSION__',
  onToolInput: (params) => {
    const args = params && params.arguments;
    if (args && typeof args.title === 'string' && args.title.trim() && !cardApp.card) {
      elTitle.textContent = args.title.trim();
    }
  },
  onToolResult: (params) => {
    const errMsg = window.WinExplorerRpc.getToolResultError(params);
    if (errMsg) {
      cardApp.receivedInitial = true;
      const cleanErr = humanizeErrorMessage(errMsg, '加载失败');
      if (!cardApp.card) {
        elTitle.textContent = '卡片加载失败';
        setEmptyMessage(elBlocks, `加载失败：${cleanErr}`, { className: 'd-empty' });
        elFooter.hidden = true;
        reportSize();
      } else {
        showStatus(`加载失败：${cleanErr}`, true);
      }
      return;
    }
    const sc = params && params.structuredContent;
    if (!sc?.card) return;
    cardApp.receivedInitial = true;
    mountCard(sc.card);
  },
  onToolCancelled: () => {
    if (!cardApp.receivedInitial) {
      cardApp.receivedInitial = true;
      setEmptyMessage(elBlocks, '卡片展示已取消', { className: 'd-empty' });
      reportSize();
    }
  },
  onHostContext: () => {
    syncAllIndicators(true);
    reportSize();
  },
});

const actions = window.WinExplorerActions.createActions({
  rpc,
  notify: (msg, isError = false) => showStatus(msg, isError),
});

sizeReporter = rpc.createSizeReporter({
  observeEl: elCard,
  scrollEl: elBody,
  minHeight: 96,
  fallbackMaxHeight: 760,
});

function syncAllIndicators(immediate = false) {
  for (const fn of cardApp.indicatorSyncers) {
    try {
      fn(immediate);
    } catch {
      // Ignore layout measurement error before first paint.
    }
  }
}

observeIndicatorResize(elCard, () => syncAllIndicators(true), rpc.onTeardown);

rpc.onTeardown(() => {
  cardApp.disposed = true;
  showStatus.clear();
});

function openExternalLink(url) {
  if (!url || cardApp.disposed) return;
  rpc.sendRequest('ui/open-link', { url }).catch(() => {
    actions.copyText(url, '宿主不支持直接打开外链，已复制链接');
  });
}

function buildDefaultSummaryText() {
  const card = cardApp.card;
  if (!card) return '';
  const lines = [evalCardTemplate(card.title, cardApp.state)];
  const keys = Object.keys(cardApp.state);
  if (keys.length > 0) {
    for (const k of keys) {
      lines.push(`- ${k}: ${cardApp.state[k]}`);
    }
  }
  return lines.join('\n');
}

function renderActionPayload(action) {
  if (action.template) {
    return evalCardTemplate(action.template, cardApp.state);
  }
  return buildDefaultSummaryText();
}

function isStateModified() {
  for (const [k, v] of Object.entries(cardApp.initialState)) {
    if (cardApp.state[k] !== v) return true;
  }
  for (const [listId, initMap] of cardApp.initialChecklists.entries()) {
    const curMap = cardApp.checklists.get(listId);
    if (!curMap) continue;
    for (const [itemId, initChecked] of initMap.entries()) {
      if (Boolean(curMap.get(itemId)) !== Boolean(initChecked)) return true;
    }
  }
  return false;
}

function syncHeaderAndMeta() {
  if (!cardApp.card) return;
  const titleText = evalCardTemplate(cardApp.card.title, cardApp.state);
  if (elTitle.textContent !== titleText) {
    elTitle.textContent = titleText;
  }
  if (cardApp.card.subtitle) {
    const subText = evalCardTemplate(cardApp.card.subtitle, cardApp.state);
    elSubtitle.textContent = subText;
    elSubtitle.hidden = !subText;
  } else {
    elSubtitle.hidden = true;
  }
  if (elFooterMeta && !elFooter.hidden) {
    elFooterMeta.textContent = isStateModified() ? '已按当前调整实时计算' : '';
  }
}

function syncReactiveState(opts = {}) {
  syncHeaderAndMeta();
  for (const update of cardApp.updaters) {
    update(opts);
  }
  reportSize();
}

function resetCardState() {
  for (const [k, v] of Object.entries(cardApp.initialState)) {
    cardApp.state[k] = v;
  }
  for (const [listId, initMap] of cardApp.initialChecklists.entries()) {
    const curMap = cardApp.checklists.get(listId);
    if (!curMap) continue;
    for (const [itemId, val] of initMap.entries()) {
      curMap.set(itemId, val);
    }
  }
  for (const hook of cardApp.resetHooks) hook();
  syncReactiveState({ animateMetric: true });
  showStatus('已恢复默认参数');
}

async function deliverCardMessage(text) {
  const caps = rpc.getHostCapabilities();
  if (caps.message) {
    try {
      const res = await rpc.sendRequest('ui/message', {
        role: 'user',
        content: [{ type: 'text', text }],
      });
      if (!res?.isError) return 'message';
    } catch {
      // Fall through to model context or clipboard fallback.
    }
  }
  if (cardApp.disposed) return 'disposed';
  if (caps.updateModelContext) {
    try {
      const res = await rpc.sendRequest('ui/update-model-context', {
        content: [{ type: 'text', text }],
      });
      if (!res?.isError) return 'context';
    } catch {
      // Fall through to clipboard fallback.
    }
  }
  if (cardApp.disposed) return 'disposed';
  const copied = await actions.copyText(text, '已复制内容，可直接粘贴发送');
  return copied ? 'clipboard' : 'failed';
}

function buildFooterActions(actionDefs) {
  elFooterActions.replaceChildren();
  if (!Array.isArray(actionDefs) || actionDefs.length === 0) {
    elFooter.hidden = true;
    return;
  }

  for (const act of actionDefs) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = act.primary
      ? 'd-btn primary'
      : act.type === 'reset'
        ? 'd-btn subtle'
        : 'd-btn';
    btn.dataset.actionType = act.type;
    btn.dataset.iconStart = act.type === 'copy' ? 'copy' : act.type === 'send' ? 'chat' : 'refresh';
    btn.textContent = act.label;

    btn.addEventListener('click', async () => {
      if (cardApp.disposed || !cardApp.card) return;
      if (act.type === 'reset') {
        resetCardState();
        return;
      }
      if (act.type === 'copy') {
        const payload = renderActionPayload(act);
        const ok = await actions.copyText(payload, '已复制到剪贴板');
        if (ok) flashButtonCopied(btn);
        return;
      }
      if (act.type === 'send') {
        if (cardApp.sending) return;
        cardApp.sending = true;
        btn.disabled = true;
        const origLabel = btn.textContent;
        btn.textContent = '发送中…';
        try {
          const payload = renderActionPayload(act);
          const via = await deliverCardMessage(payload);
          if (via === 'message') showStatus('已发送到当前对话');
          else if (via === 'context') showStatus('已附加到下一条对话上下文');
          else if (via === 'failed') showStatus('发送失败，请稍后重试', true);
        } finally {
          cardApp.sending = false;
          if (!cardApp.disposed) {
            btn.disabled = false;
            btn.textContent = origLabel;
          }
        }
      }
    });
    elFooterActions.appendChild(btn);
  }
  elFooter.hidden = false;
}

function mountCard(card) {
  cardApp.card = card;
  cardApp.initialState = { ...(card.state || {}) };
  cardApp.state = { ...(card.state || {}) };
  cardApp.checklists = new Map();
  cardApp.initialChecklists = new Map();
  cardApp.updaters = [];
  cardApp.indicatorSyncers = [];
  cardApp.resetHooks = [];
  cardApp.uidSeq = 0;

  if (card.badge && card.badge.label) {
    elBadge.textContent = card.badge.label;
    elBadge.dataset.tone = card.badge.tone || 'info';
    elBadge.hidden = false;
  } else {
    elBadge.hidden = true;
  }

  if (elEmpty && elEmpty.parentNode) {
    elEmpty.remove();
  }

  const ctx = {
    state: cardApp.state,
    initialState: cardApp.initialState,
    updaters: cardApp.updaters,
    indicatorSyncers: cardApp.indicatorSyncers,
    resetHooks: cardApp.resetHooks,
    nextUid: () => {
      cardApp.uidSeq += 1;
      return cardApp.uidSeq;
    },
    ensureChecklistState: (listId, items) => {
      const liveMap = new Map();
      const initMap = new Map();
      for (const it of items) {
        const val = Boolean(it.checked);
        liveMap.set(it.id, val);
        initMap.set(it.id, val);
      }
      cardApp.checklists.set(listId, liveMap);
      cardApp.initialChecklists.set(listId, initMap);
      return liveMap;
    },
    isChecklistModified: (listId) => {
      const curMap = cardApp.checklists.get(listId);
      const initMap = cardApp.initialChecklists.get(listId);
      if (!curMap || !initMap) return false;
      for (const [itemId, initVal] of initMap.entries()) {
        if (Boolean(curMap.get(itemId)) !== Boolean(initVal)) return true;
      }
      return false;
    },
    resetChecklist: (listId, bindKey) => {
      const curMap = cardApp.checklists.get(listId);
      const initMap = cardApp.initialChecklists.get(listId);
      if (!curMap || !initMap) return;
      let doneCount = 0;
      for (const [itemId, initVal] of initMap.entries()) {
        curMap.set(itemId, initVal);
        if (initVal) doneCount += 1;
      }
      if (bindKey) {
        cardApp.state[bindKey] = doneCount;
      }
      syncReactiveState({ animateMetric: true });
    },
    resetKey: (key) => {
      if (!Object.prototype.hasOwnProperty.call(cardApp.initialState, key)) return;
      cardApp.state[key] = cardApp.initialState[key];
      syncReactiveState({ animateMetric: true });
    },
    setState: (key, val, opts = {}) => {
      cardApp.state[key] = val;
      if (!opts.skipSync) {
        syncReactiveState(opts);
      }
    },
    syncAll: (opts = {}) => syncReactiveState(opts),
    onLayoutChange: () => reportSize(),
    onOpenLink: openExternalLink,
  };

  const frag = document.createDocumentFragment();
  for (const block of card.blocks || []) {
    frag.appendChild(createBlockElement(block, ctx));
  }
  elBlocks.replaceChildren(frag);
  buildFooterActions(card.actions);

  syncReactiveState({ animateMetric: false });
  scheduleRaf(() => {
    if (!cardApp.disposed) {
      syncAllIndicators(true);
      reportSize();
    }
  });
}

async function init() {
  try {
    await rpc.connect();
    if (cardApp.disposed) return;
    reportSize();
  } catch (err) {
    if (cardApp.disposed || cardApp.card || cardApp.receivedInitial) return;
    elTitle.textContent = '连接失败';
    setEmptyMessage(elBlocks, `连接失败：${humanizeErrorMessage(err)}`, { className: 'd-empty' });
    reportSize();
  }
}

init();
