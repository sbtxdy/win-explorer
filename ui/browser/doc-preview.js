// Quick Look previewers for Markdown (pure DOM, zero innerHTML) and HTML (zero-port sandboxed srcdoc iframe).

const DOC_HTML_EXTS = new Set(['.html', '.htm']);
const DOC_MARKDOWN_EXTS = new Set(['.md', '.markdown', '.mkd']);
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp|x-icon|vnd\.microsoft\.icon);base64,[a-z0-9+/=\s]+$/i;
const SAFE_SVG_DATA_URL_RE = /^data:image\/svg\+xml;base64,[a-z0-9+/=\s]+$/i;
const MAX_STRUCT_CSV_ROWS = 200;
const MAX_STRUCT_CSV_COLS = 50;
const MAX_STRUCT_JSONL_LINES = 100;
const MAX_STRUCT_JSON_NODES = 1500;
const GITHUB_ALERT_TYPES = new Map([
  ['NOTE', { cls: 'note', label: 'NOTE' }],
  ['TIP', { cls: 'tip', label: 'TIP' }],
  ['IMPORTANT', { cls: 'important', label: 'IMPORTANT' }],
  ['WARNING', { cls: 'warning', label: 'WARNING' }],
  ['CAUTION', { cls: 'caution', label: 'CAUTION' }],
]);

let activeHtmlPreview = null;

function isHtmlQuickLookItem(item) {
  if (!item || item.isDirectory || item.isBrokenLink) return false;
  return DOC_HTML_EXTS.has(getQuickLookItemExt(item));
}

function isMarkdownQuickLookItem(item) {
  if (!item || item.isDirectory || item.isBrokenLink) return false;
  return DOC_MARKDOWN_EXTS.has(getQuickLookItemExt(item));
}

function getActiveBrowserTheme() {
  const attr = document.documentElement?.getAttribute?.('data-theme');
  if (attr === 'dark' || attr === 'light') return attr;
  if (typeof window.matchMedia === 'function') {
    try {
      if (window.matchMedia('(prefers-color-scheme: dark)').matches) return 'dark';
    } catch {
      // Ignore matchMedia errors in headless sandboxes.
    }
  }
  return 'light';
}

function cleanupActiveHtmlPreview() {
  if (!activeHtmlPreview) return;
  const { iframe } = activeHtmlPreview;
  activeHtmlPreview = null;
  if (iframe && typeof iframe.removeAttribute === 'function') {
    try {
      iframe.removeAttribute('srcdoc');
    } catch {
      // Ignore detached iframe cleanup errors.
    }
  }
}

function syncHtmlQuickLookTheme() {
  if (!activeHtmlPreview || !isQuickLookActive()) return;
  const nextTheme = getActiveBrowserTheme();
  if (activeHtmlPreview.theme === nextTheme) return;
  if (typeof activeHtmlPreview.reloadForTheme === 'function') {
    activeHtmlPreview.reloadForTheme(nextTheme);
  }
}

function createDocModeSwitch(initialMode, onChange, { renderLabel = '渲染', sourceLabel = '源码' } = {}) {
  const group = document.createElement('div');
  group.className = 'ql-doc-mode-group';
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', '预览模式');

  const indicator = document.createElement('span');
  indicator.className = 'ql-doc-mode-indicator';
  indicator.setAttribute('aria-hidden', 'true');
  group.appendChild(indicator);

  const btnRender = document.createElement('button');
  btnRender.type = 'button';
  btnRender.className = 'ql-doc-tab';
  btnRender.dataset.docMode = 'render';
  btnRender.textContent = renderLabel;

  const btnSource = document.createElement('button');
  btnSource.type = 'button';
  btnSource.className = 'ql-doc-tab';
  btnSource.dataset.docMode = 'source';
  btnSource.textContent = sourceLabel;

  group.appendChild(btnRender);
  group.appendChild(btnSource);

  let mode = initialMode === 'source' ? 'source' : 'render';
  const sync = (immediate = false) => {
    const isRender = mode === 'render';
    btnRender.classList.toggle('active', isRender);
    btnRender.setAttribute('aria-pressed', String(isRender));
    btnSource.classList.toggle('active', !isRender);
    btnSource.setAttribute('aria-pressed', String(!isRender));
    positionSlidingIndicator(group, indicator, isRender ? btnRender : btnSource, {
      mode: 'translate',
      immediate,
    });
  };

  const setMode = (nextMode, { notify = true, immediate = false } = {}) => {
    const normalized = nextMode === 'source' ? 'source' : 'render';
    if (normalized === mode) return;
    mode = normalized;
    sync(immediate);
    if (notify && typeof onChange === 'function') onChange(mode);
  };

  btnRender.addEventListener('click', () => setMode('render'));
  btnSource.addEventListener('click', () => setMode('source'));

  return {
    el: group,
    btnRender,
    btnSource,
    getMode: () => mode,
    setMode,
    sync,
  };
}

function safeExternalUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return null;
  if (typeof URL === 'function') {
    try {
      const parsed = new URL(trimmed);
      const proto = parsed.protocol.toLowerCase();
      if (proto === 'http:' || proto === 'https:' || proto === 'mailto:') {
        return parsed.href;
      }
      return null;
    } catch {
      return null;
    }
  }
  if (/^https?:\/\/[^\s<>]+$/i.test(trimmed)) {
    return /^https?:\/\/[^/?#]+$/i.test(trimmed) ? `${trimmed}/` : trimmed;
  }
  if (/^mailto:[^\s<>]+$/i.test(trimmed)) {
    return trimmed;
  }
  return null;
}

const SAFE_MD_LOCAL_IMG_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico']);
const MAX_MD_AUTO_IMAGES = 12;
const MD_IMG_CONCURRENCY = 3;
let activeMarkdownCtx = null;

function slugifyMarkdownHeading(rawText) {
  const base = String(rawText || '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]+/gu, '')
    .replace(/[\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return base || 'section';
}

function allocateMarkdownAnchor(rawText, usedSlugs) {
  const base = slugifyMarkdownHeading(rawText);
  if (!usedSlugs) return base;
  const count = usedSlugs.get(base) || 0;
  usedSlugs.set(base, count + 1);
  return count === 0 ? base : `${base}-${count}`;
}

function resolveMarkdownLocalImagePath(docPath, rawSrc) {
  if (typeof docPath !== 'string' || !docPath.trim()) return null;
  const cleaned = String(rawSrc || '').trim().split(/[?#]/)[0].trim();
  if (!cleaned) return null;
  let decoded = cleaned;
  try {
    decoded = decodeURIComponent(cleaned);
  } catch {
    decoded = cleaned;
  }
  const trimmed = decoded.trim();
  if (!trimmed || /[\x00-\x1f]/.test(trimmed)) return null;
  // Block any URL scheme, absolute Windows drive paths, root-relative paths, or UNC paths.
  if (
    /^[a-z][a-z0-9+.-]*:/i.test(cleaned) ||
    /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ||
    trimmed.startsWith('\\') ||
    trimmed.startsWith('/')
  ) {
    return null;
  }
  const dotIdx = trimmed.lastIndexOf('.');
  const ext = dotIdx >= 0 ? trimmed.slice(dotIdx).toLowerCase() : '';
  if (!SAFE_MD_LOCAL_IMG_EXTS.has(ext)) return null;

  const docNorm = docPath.replace(/\//g, '\\');
  const lastSlash = docNorm.lastIndexOf('\\');
  if (lastSlash <= 0) return null;
  const docDir = docNorm.slice(0, lastSlash);
  const driveMatch = /^([a-zA-Z]:)(?:\\(.*))?$/.exec(docDir);
  if (!driveMatch) return null;
  const drive = driveMatch[1];
  const stack = (driveMatch[2] || '').split('\\').filter(Boolean);
  const relParts = trimmed.replace(/\//g, '\\').split('\\');
  for (const part of relParts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  if (stack.length === 0) return null;
  return `${drive}\\${stack.join('\\')}`;
}

function jumpToMarkdownAnchor(stage, rawHash) {
  if (!stage || typeof rawHash !== 'string' || !rawHash.startsWith('#')) return false;
  const rawTarget = rawHash.slice(1).trim();
  if (!rawTarget) return false;
  let decoded = rawTarget;
  try {
    decoded = decodeURIComponent(rawTarget);
  } catch {
    decoded = rawTarget;
  }
  const candidates = new Set([
    rawTarget.toLowerCase(),
    decoded.toLowerCase(),
    slugifyMarkdownHeading(decoded),
  ]);
  const headings = stage.querySelectorAll('[data-md-anchor]');
  for (const h of headings) {
    const anchor = String(h.dataset?.mdAnchor || '').toLowerCase();
    if (anchor && candidates.has(anchor)) {
      if (typeof h.scrollIntoView === 'function') {
        h.scrollIntoView({ block: 'start' });
      }
      replayAnimClass(h, 'is-anchor-target');
      return true;
    }
  }
  return false;
}

function loadSingleMarkdownImage(slot, resolvedPath, alt, rawSrc, mdCtx) {
  const isAlive = () =>
    mdCtx &&
    mdCtx.sessionSeq === quickLookSessionSeq &&
    state.quickLookItem === mdCtx.item &&
    isQuickLookActive() &&
    slot.isConnected !== false;
  if (!isAlive()) return Promise.resolve(false);
  const cacheKey = normalizeUiPath(resolvedPath);
  const applyDataUrl = (dataUrl) => {
    if (!isAlive()) return;
    const img = document.createElement('img');
    img.className = 'ql-md-img';
    img.setAttribute('src', dataUrl);
    img.setAttribute('alt', alt || '图片');
    if (rawSrc) img.title = rawSrc;
    slot.replaceChildren(img);
  };
  const renderRetryChip = (errMsg = '') => {
    if (!isAlive()) return;
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'ql-md-img-chip ql-md-img-load-btn is-error';
    const labelBase = alt ? `图片加载失败: ${alt}` : '图片加载失败';
    retryBtn.textContent = `[${labelBase} · 点击重试]`;
    retryBtn.title = errMsg ? `${errMsg}${rawSrc ? `\n${rawSrc}` : ''}` : (rawSrc || '点击重试加载图片');
    retryBtn.addEventListener('click', () => {
      if (retryBtn.getAttribute('aria-disabled') === 'true') return;
      retryBtn.setAttribute('aria-disabled', 'true');
      retryBtn.textContent = alt ? `[正在加载图片: ${alt}…]` : '[正在加载图片…]';
      loadSingleMarkdownImage(slot, resolvedPath, alt, rawSrc, mdCtx);
    });
    slot.replaceChildren(retryBtn);
  };
  if (mdCtx.imageCache && mdCtx.imageCache.has(cacheKey)) {
    const cached = mdCtx.imageCache.get(cacheKey);
    if (cached) {
      applyDataUrl(cached);
      return Promise.resolve(true);
    }
  }
  return rpc.callServerTool('preview_file_content', { path: resolvedPath }, { priority: 'low' })
    .then((res) => {
      if (!isAlive()) return false;
      const p = res?.structuredContent?.preview;
      if (p?.kind === 'image' && typeof p.dataUrl === 'string' && SAFE_DATA_IMAGE_RE.test(p.dataUrl)) {
        if (mdCtx.imageCache) mdCtx.imageCache.set(cacheKey, p.dataUrl);
        applyDataUrl(p.dataUrl);
        return true;
      }
      renderRetryChip(p?.reason || '图片格式不受支持或无法读取');
      return false;
    })
    .catch((err) => {
      if (!isAlive()) return false;
      renderRetryChip(humanizeErrorMessage(err, '图片加载失败'));
      return false;
    });
}

function hydrateMarkdownLocalImages(mdCtx) {
  if (!mdCtx || !Array.isArray(mdCtx.pendingImages) || mdCtx.pendingImages.length === 0) return;
  const autoList = mdCtx.pendingImages.slice(0, MAX_MD_AUTO_IMAGES);
  const deferredList = mdCtx.pendingImages.slice(MAX_MD_AUTO_IMAGES);
  for (const entry of deferredList) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ql-md-img-chip ql-md-img-load-btn';
    btn.textContent = entry.alt ? `[点击加载图片: ${entry.alt}]` : '[点击加载图片]';
    if (entry.src) btn.title = entry.src;
    btn.addEventListener('click', () => {
      if (btn.getAttribute('aria-disabled') === 'true') return;
      btn.setAttribute('aria-disabled', 'true');
      btn.textContent = entry.alt ? `[正在加载图片: ${entry.alt}…]` : '[正在加载图片…]';
      loadSingleMarkdownImage(entry.slot, entry.resolvedPath, entry.alt, entry.src, mdCtx);
    });
    entry.slot.replaceChildren(btn);
  }
  let cursor = 0;
  const worker = async () => {
    while (cursor < autoList.length) {
      if (mdCtx.sessionSeq !== quickLookSessionSeq || state.quickLookItem !== mdCtx.item || !isQuickLookActive()) {
        return;
      }
      const next = autoList[cursor];
      cursor += 1;
      await loadSingleMarkdownImage(next.slot, next.resolvedPath, next.alt, next.src, mdCtx);
    }
  };
  const workers = Math.min(MD_IMG_CONCURRENCY, autoList.length);
  for (let w = 0; w < workers; w += 1) {
    worker();
  }
}

function handleMarkdownLinkClick(href) {
  const caps = rpc && typeof rpc.getHostCapabilities === 'function' ? rpc.getHostCapabilities() : null;
  if (/^https?:\/\//i.test(href) && caps && (caps.openLink || caps.openLinks)) {
    Promise.resolve(rpc.sendRequest('ui/open-link', { url: href }))
      .then((res) => {
        if (res && res.isError) {
          actions.copyText(href, '已复制链接地址');
        }
      })
      .catch(() => {
        actions.copyText(href, '已复制链接地址');
      });
    return;
  }
  actions.copyText(href, '已复制链接地址');
}

function findUnescapedDelimiter(text, delim, startIdx) {
  let idx = startIdx;
  while (idx < text.length) {
    const pos = text.indexOf(delim, idx);
    if (pos < 0) return -1;
    let slashes = 0;
    for (let k = pos - 1; k >= startIdx && text[k] === '\\'; k -= 1) {
      slashes += 1;
    }
    if (slashes % 2 === 0) return pos;
    idx = pos + 1;
  }
  return -1;
}

function buildBracketMatchMap(text) {
  if (!text.includes('[') || !text.includes(']')) return null;
  const map = new Map();
  const stack = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '[') {
      stack.push(i);
    } else if (ch === ']' && stack.length > 0) {
      map.set(stack.pop(), i);
    }
  }
  return map;
}

function parseMarkdownParenTarget(text, openParenIdx) {
  if (text[openParenIdx] !== '(') return null;
  let i = openParenIdx + 1;
  while (i < text.length && /\s/.test(text[i])) i += 1;
  let url = '';
  if (text[i] === '<') {
    const gt = text.indexOf('>', i + 1);
    if (gt < 0) return null;
    url = text.slice(i + 1, gt);
    i = gt + 1;
  } else {
    let depth = 0;
    const start = i;
    while (i < text.length) {
      const ch = text[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        if (depth === 0) break;
        depth -= 1;
      } else if (/\s/.test(ch) && depth === 0) {
        break;
      }
      i += 1;
    }
    url = text.slice(start, i);
  }
  while (i < text.length && /\s/.test(text[i])) i += 1;
  // Optional quoted title before closing parenthesis.
  if (text[i] === '"' || text[i] === "'") {
    const quote = text[i];
    const endQuote = findUnescapedDelimiter(text, quote, i + 1);
    if (endQuote < 0) return null;
    i = endQuote + 1;
    while (i < text.length && /\s/.test(text[i])) i += 1;
  }
  if (text[i] !== ')') return null;
  return { url: url.trim(), endIdx: i };
}

function appendMarkdownInline(parent, rawText, depth = 0, inLink = false) {
  const text = String(rawText || '');
  if (!text) return;
  if (depth > 8) {
    parent.appendChild(document.createTextNode(text));
    return;
  }
  let buf = '';
  const flushBuf = () => {
    if (!buf) return;
    parent.appendChild(document.createTextNode(buf));
    buf = '';
  };

  let i = 0;
  const len = text.length;
  const deadDelims = new Set();
  const bracketMatches = buildBracketMatchMap(text);
  while (i < len) {
    const ch = text[i];

    // Backslash escape for punctuation.
    if (ch === '\\' && i + 1 < len && /[\\`*_{}[\]()#+\-.!|~>]/.test(text[i + 1])) {
      buf += text[i + 1];
      i += 2;
      continue;
    }

    // Inline code span: `...` or ``...``
    if (ch === '`') {
      let ticks = 1;
      while (i + ticks < len && text[i + ticks] === '`') ticks += 1;
      const delim = '`'.repeat(ticks);
      const deadKey = `code:${ticks}`;
      if (!deadDelims.has(deadKey)) {
        const close = text.indexOf(delim, i + ticks);
        if (close > i + ticks) {
          flushBuf();
          let inner = text.slice(i + ticks, close);
          if (inner.length >= 2 && inner.startsWith(' ') && inner.endsWith(' ') && inner.trim()) {
            inner = inner.slice(1, -1);
          }
          const codeEl = document.createElement('code');
          codeEl.textContent = inner;
          parent.appendChild(codeEl);
          i = close + ticks;
          continue;
        }
        deadDelims.add(deadKey);
      }
      buf += delim;
      i += ticks;
      continue;
    }

    // Image: ![alt](src)
    if (ch === '!' && text[i + 1] === '[' && bracketMatches) {
      const closeBracket = bracketMatches.get(i + 1);
      if (closeBracket !== undefined && closeBracket > i + 1 && text[closeBracket + 1] === '(') {
        const parsedTarget = parseMarkdownParenTarget(text, closeBracket + 1);
        if (parsedTarget) {
          flushBuf();
          const alt = text.slice(i + 2, closeBracket).trim();
          const src = parsedTarget.url;
          if (SAFE_DATA_IMAGE_RE.test(src)) {
            const img = document.createElement('img');
            img.className = 'ql-md-img';
            img.setAttribute('src', src);
            img.setAttribute('alt', alt || '图片');
            parent.appendChild(img);
          } else {
            const resolvedLocal = activeMarkdownCtx?.docPath
              ? resolveMarkdownLocalImagePath(activeMarkdownCtx.docPath, src)
              : null;
            const chip = document.createElement('span');
            chip.className = 'ql-md-img-chip';
            chip.textContent = alt ? `[图片: ${alt}]` : '[图片]';
            if (src) chip.title = src;
            if (resolvedLocal && activeMarkdownCtx) {
              const slot = document.createElement('span');
              slot.className = 'ql-md-img-slot';
              slot.appendChild(chip);
              parent.appendChild(slot);
              activeMarkdownCtx.pendingImages.push({ slot, resolvedPath: resolvedLocal, alt, src });
            } else {
              parent.appendChild(chip);
            }
          }
          i = parsedTarget.endIdx + 1;
          continue;
        }
      }
    }

    // Link: [label](href)
    if (ch === '[' && bracketMatches) {
      const closeBracket = bracketMatches.get(i);
      if (closeBracket !== undefined && closeBracket > i && text[closeBracket + 1] === '(') {
        const parsedTarget = parseMarkdownParenTarget(text, closeBracket + 1);
        if (parsedTarget) {
          flushBuf();
          const label = text.slice(i + 1, closeBracket);
          const rawUrl = parsedTarget.url;
          const isLocalAnchor = !inLink && rawUrl.startsWith('#') && rawUrl.length > 1;
          const safeHref = isLocalAnchor ? null : safeExternalUrl(rawUrl);
          if (isLocalAnchor) {
            const a = document.createElement('a');
            a.className = 'ql-md-link ql-md-anchor-link';
            a.setAttribute('href', rawUrl);
            a.title = `跳转到章节 ${rawUrl}`;
            appendMarkdownInline(a, label || rawUrl, depth + 1, true);
            const targetStage = activeMarkdownCtx?.stage || null;
            a.addEventListener('click', (e) => {
              e.preventDefault();
              e.stopPropagation();
              if (!jumpToMarkdownAnchor(targetStage, rawUrl)) {
                showToast(`未找到对应标题：${rawUrl}`);
              }
            });
            parent.appendChild(a);
          } else if (!inLink && safeHref) {
            const a = document.createElement('a');
            a.className = 'ql-md-link';
            a.setAttribute('href', safeHref);
            a.setAttribute('rel', 'noopener noreferrer');
            a.title = safeHref;
            appendMarkdownInline(a, label || safeHref, depth + 1, true);
            a.addEventListener('click', (e) => {
              e.preventDefault();
              e.stopPropagation();
              handleMarkdownLinkClick(safeHref);
            });
            parent.appendChild(a);
          } else {
            const span = document.createElement('span');
            span.className = 'ql-md-link-plain';
            if (rawUrl) span.title = rawUrl;
            appendMarkdownInline(span, label || rawUrl, depth + 1, inLink);
            parent.appendChild(span);
          }
          i = parsedTarget.endIdx + 1;
          continue;
        }
      }
    }

    // Bold (** or __) and strikethrough (~~)
    const pair = text.slice(i, i + 2);
    if ((pair === '**' || pair === '__' || pair === '~~') && !deadDelims.has(pair)) {
      const close = findUnescapedDelimiter(text, pair, i + 2);
      if (close > i + 2) {
        const inner = text.slice(i + 2, close);
        if (inner.trim()) {
          flushBuf();
          const tag = pair === '~~' ? 'del' : 'strong';
          const node = document.createElement(tag);
          appendMarkdownInline(node, inner, depth + 1, inLink);
          parent.appendChild(node);
          i = close + 2;
          continue;
        }
      } else if (close < 0) {
        deadDelims.add(pair);
      }
    }

    // Italic (* or _)
    if ((ch === '*' || ch === '_') && text[i + 1] !== ch && text[i + 1] !== ' ' && !deadDelims.has(ch)) {
      const prev = i > 0 ? text[i - 1] : '';
      const validUnderscoreStart = ch !== '_' || !/[a-zA-Z0-9]/.test(prev);
      if (validUnderscoreStart) {
        const close = findUnescapedDelimiter(text, ch, i + 1);
        const afterClose = close >= 0 && close + 1 < len ? text[close + 1] : '';
        const validUnderscoreEnd = ch !== '_' || !/[a-zA-Z0-9]/.test(afterClose);
        if (close > i + 1 && text[close - 1] !== ' ' && validUnderscoreEnd) {
          flushBuf();
          const em = document.createElement('em');
          appendMarkdownInline(em, text.slice(i + 1, close), depth + 1, inLink);
          parent.appendChild(em);
          i = close + 1;
          continue;
        }
        if (close < 0) {
          deadDelims.add(ch);
        }
      }
    }

    buf += ch;
    i += 1;
  }
  flushBuf();
}

function findClosingBackticks(str, startIdx, ticks) {
  let j = startIdx;
  while (j < str.length) {
    if (str[j] !== '`') {
      j += 1;
      continue;
    }
    let run = 1;
    while (j + run < str.length && str[j + run] === '`') run += 1;
    if (run === ticks) return j;
    j += run;
  }
  return -1;
}

function splitMarkdownTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);
  const cells = [];
  const deadTicks = new Set();
  let cur = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '\\' && trimmed[i + 1] === '|') {
      cur += '|';
      i += 1;
      continue;
    }
    if (ch === '\\' && trimmed[i + 1] === '`') {
      cur += '\\`';
      i += 1;
      continue;
    }
    if (ch === '`') {
      let ticks = 1;
      while (i + ticks < trimmed.length && trimmed[i + ticks] === '`') ticks += 1;
      if (!deadTicks.has(ticks)) {
        const closeIdx = findClosingBackticks(trimmed, i + ticks, ticks);
        if (closeIdx >= 0) {
          cur += trimmed.slice(i, closeIdx + ticks);
          i = closeIdx + ticks - 1;
          continue;
        }
        deadTicks.add(ticks);
      }
      cur += trimmed.slice(i, i + ticks);
      i += ticks - 1;
      continue;
    }
    if (ch === '|') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function parseMarkdownTableAligns(sepLine) {
  if (!sepLine || !sepLine.includes('-')) return null;
  const raw = splitMarkdownTableRow(sepLine);
  if (!raw.length) return null;
  const aligns = [];
  for (const cell of raw) {
    if (!/^:?-{3,}:?$/.test(cell)) return null;
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    aligns.push(left && right ? 'center' : right ? 'right' : left ? 'left' : '');
  }
  return aligns;
}

function isMarkdownHorizontalRule(line) {
  return /^\s*(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(line);
}

function isMarkdownBlockStarter(lines, idx) {
  const line = lines[idx];
  if (line === undefined) return true;
  if (!line.trim()) return true;
  if (/^\s{0,3}(`{3,}|~{3,})/.test(line)) return true;
  if (/^\s{0,3}#{1,6}(?:\s|$)/.test(line)) return true;
  if (/^\s{0,3}>/.test(line)) return true;
  if (isMarkdownHorizontalRule(line)) return true;
  if (/^\s*(?:[-*+]|\d{1,9}[.)])\s+/.test(line)) return true;
  if (line.includes('|') && idx + 1 < lines.length && parseMarkdownTableAligns(lines[idx + 1])) return true;
  return false;
}

function createMarkdownCodeBlock(lang, codeText) {
  const wrap = document.createElement('div');
  wrap.className = 'ql-md-code-wrap';

  const head = document.createElement('div');
  head.className = 'ql-md-code-head';
  const langSpan = document.createElement('span');
  langSpan.className = 'ql-md-code-lang';
  langSpan.textContent = lang || 'text';
  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'mini-btn ql-md-code-copy';
  copyBtn.textContent = '复制';
  copyBtn.addEventListener('click', async () => {
    if (await actions.copyText(codeText, '已复制代码块')) {
      flashButtonCopied(copyBtn);
    }
  });
  head.appendChild(langSpan);
  head.appendChild(copyBtn);
  wrap.appendChild(head);

  const pre = document.createElement('pre');
  pre.className = 'ql-md-pre';
  const code = document.createElement('code');
  code.textContent = codeText;
  pre.appendChild(code);
  wrap.appendChild(pre);
  return wrap;
}

function renderMarkdownBlocks(container, lines, startIdx = 0, depth = 0) {
  let i = startIdx;
  const total = lines.length;

  while (i < total) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // YAML Frontmatter at the very top of the document.
    if (depth === 0 && i === 0 && line.trim() === '---') {
      let endIdx = -1;
      for (let j = 1; j < Math.min(total, 60); j += 1) {
        if (lines[j].trim() === '---' || lines[j].trim() === '...') {
          endIdx = j;
          break;
        }
      }
      if (endIdx > 1) {
        const fmLines = lines.slice(1, endIdx);
        const hasKv = fmLines.some((l) => /^[a-zA-Z0-9_-]+\s*:/.test(l.trim()));
        if (hasKv) {
          const details = document.createElement('details');
          details.className = 'ql-md-frontmatter';
          const summary = document.createElement('summary');
          summary.textContent = `文档属性 (${fmLines.length} 行)`;
          const pre = document.createElement('pre');
          pre.textContent = fmLines.join('\n');
          details.appendChild(summary);
          details.appendChild(pre);
          container.appendChild(details);
          i = endIdx + 1;
          continue;
        }
      }
    }

    // Fenced code block.
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})\s*([^\s`~]*).*$/.exec(line);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1][0];
      const fenceLen = fenceMatch[1].length;
      const lang = fenceMatch[2] || '';
      const codeLines = [];
      i += 1;
      const closeRe = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`);
      while (i < total && !closeRe.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < total) i += 1;
      container.appendChild(createMarkdownCodeBlock(lang, codeLines.join('\n')));
      continue;
    }

    // Heading (# .. ######).
    const headMatch = /^\s{0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/.exec(line);
    if (headMatch) {
      const level = headMatch[1].length;
      const h = document.createElement(`h${level}`);
      appendMarkdownInline(h, headMatch[2] || '');
      const slug = allocateMarkdownAnchor(h.textContent, activeMarkdownCtx?.usedSlugs);
      if (slug) h.dataset.mdAnchor = slug;
      container.appendChild(h);
      i += 1;
      continue;
    }

    // Horizontal rule.
    if (isMarkdownHorizontalRule(line)) {
      container.appendChild(document.createElement('hr'));
      i += 1;
      continue;
    }

    // Blockquote / GitHub Alert.
    if (/^\s{0,3}>/.test(line)) {
      const quoteLines = [];
      while (i < total && (/^\s{0,3}>/.test(lines[i]) || (lines[i].trim() && !isMarkdownBlockStarter(lines, i)))) {
        quoteLines.push(lines[i].replace(/^\s{0,3}>\s?/, ''));
        i += 1;
      }
      const bq = document.createElement('blockquote');
      const alertMatch = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i.exec(quoteLines[0] || '');
      if (alertMatch) {
        const alertMeta = GITHUB_ALERT_TYPES.get(alertMatch[1].toUpperCase());
        bq.className = `ql-md-alert is-${alertMeta.cls}`;
        const titleEl = document.createElement('div');
        titleEl.className = 'ql-md-alert-title';
        titleEl.textContent = alertMeta.label;
        bq.appendChild(titleEl);
        const restLines = alertMatch[2] ? [alertMatch[2], ...quoteLines.slice(1)] : quoteLines.slice(1);
        if (depth < 4) renderMarkdownBlocks(bq, restLines, 0, depth + 1);
      } else if (depth < 4) {
        renderMarkdownBlocks(bq, quoteLines, 0, depth + 1);
      } else {
        const p = document.createElement('p');
        p.textContent = quoteLines.join('\n');
        bq.appendChild(p);
      }
      container.appendChild(bq);
      continue;
    }

    // GFM Table.
    if (line.includes('|') && i + 1 < total) {
      const aligns = parseMarkdownTableAligns(lines[i + 1]);
      if (aligns) {
        const headerCells = splitMarkdownTableRow(line);
        const tableWrap = document.createElement('div');
        tableWrap.className = 'ql-md-table-wrap';
        const table = document.createElement('table');
        table.className = 'ql-md-table';
        const thead = document.createElement('thead');
        const headRow = document.createElement('tr');
        const colCount = Math.max(headerCells.length, aligns.length);
        for (let c = 0; c < colCount; c += 1) {
          const th = document.createElement('th');
          if (aligns[c]) th.style.textAlign = aligns[c];
          appendMarkdownInline(th, headerCells[c] || '');
          headRow.appendChild(th);
        }
        thead.appendChild(headRow);
        table.appendChild(thead);

        const tbody = document.createElement('tbody');
        i += 2;
        while (i < total && lines[i].trim() && lines[i].includes('|')) {
          const cells = splitMarkdownTableRow(lines[i]);
          const tr = document.createElement('tr');
          for (let c = 0; c < colCount; c += 1) {
            const td = document.createElement('td');
            if (aligns[c]) td.style.textAlign = aligns[c];
            appendMarkdownInline(td, cells[c] || '');
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
          i += 1;
        }
        table.appendChild(tbody);
        tableWrap.appendChild(table);
        container.appendChild(tableWrap);
        continue;
      }
    }

    // Unordered / Ordered list.
    const listMatch = /^(\s*)(?:([-*+])|(\d{1,9})[.)])\s+(.*)$/.exec(line);
    if (listMatch) {
      const ordered = Boolean(listMatch[3]);
      const baseIndent = listMatch[1].length;
      const listEl = document.createElement(ordered ? 'ol' : 'ul');
      if (ordered && Number(listMatch[3]) > 1) {
        listEl.setAttribute('start', String(Number(listMatch[3])));
      }
      while (i < total) {
        const curLine = lines[i];
        if (!curLine.trim() && i + 1 < total && listEl.lastElementChild) {
          const nextList = /^(\s*)(?:([-*+])|(\d{1,9})[.)])\s+(.*)$/.exec(lines[i + 1]);
          if (nextList && nextList[1].length > baseIndent) {
            i += 1;
            continue;
          }
        }
        const anyList = /^(\s*)(?:([-*+])|(\d{1,9})[.)])\s+(.*)$/.exec(curLine);
        if (!anyList) break;
        const curIndent = anyList[1].length;
        if (curIndent < baseIndent) break;
        if (curIndent > baseIndent) {
          // Nested sub-list (allows mixed ordered/unordered nesting) attached to previous li.
          const lastLi = listEl.lastElementChild;
          const subLines = [];
          const subIndent = curIndent;
          while (i < total && (lines[i].trim() === '' || /^(\s*)/.exec(lines[i])[1].length >= subIndent)) {
            if (!lines[i].trim() && (i + 1 >= total || /^(\s*)/.exec(lines[i + 1])[1].length < subIndent)) break;
            subLines.push(lines[i].slice(subIndent));
            i += 1;
          }
          if (lastLi) {
            if (depth < 4) {
              renderMarkdownBlocks(lastLi, subLines, 0, depth + 1);
            } else {
              const p = document.createElement('p');
              p.textContent = subLines.join('\n');
              lastLi.appendChild(p);
            }
          }
          continue;
        }
        const curOrdered = Boolean(anyList[3]);
        if (curOrdered !== ordered) break;
        const li = document.createElement('li');
        let itemText = anyList[4];
        i += 1;
        while (i < total && lines[i].trim() && !isMarkdownBlockStarter(lines, i)) {
          itemText += `\n${lines[i].trim()}`;
          i += 1;
        }
        const taskMatch = /^\[([ xX])\]\s+(.*)$/s.exec(itemText);
        if (!ordered && taskMatch) {
          li.className = 'ql-md-task';
          const box = document.createElement('span');
          const checked = taskMatch[1].toLowerCase() === 'x';
          box.className = `ql-md-task-box${checked ? ' is-checked' : ''}`;
          box.setAttribute('aria-hidden', 'true');
          box.textContent = checked ? '✓' : '';
          li.appendChild(box);
          const span = document.createElement('span');
          span.className = 'ql-md-task-text';
          appendMarkdownInline(span, taskMatch[2]);
          li.appendChild(span);
        } else {
          appendMarkdownInline(li, itemText);
        }
        listEl.appendChild(li);
      }
      container.appendChild(listEl);
      continue;
    }

    // Paragraph (join contiguous non-block lines).
    const paraLines = [line.trim()];
    i += 1;
    while (i < total && lines[i].trim() && !isMarkdownBlockStarter(lines, i)) {
      paraLines.push(lines[i].trim());
      i += 1;
    }
    const p = document.createElement('p');
    paraLines.forEach((pLine, idx) => {
      if (idx > 0) p.appendChild(document.createElement('br'));
      appendMarkdownInline(p, pLine);
    });
    container.appendChild(p);
  }
}

function renderMarkdownInto(container, rawMarkdown, mdCtx = null) {
  container.replaceChildren();
  const normalized = String(rawMarkdown || '').replace(/\r\n?/g, '\n');
  if (!normalized.trim()) {
    const empty = document.createElement('div');
    empty.className = 'ql-placeholder';
    empty.textContent = '（空文件）';
    container.appendChild(empty);
    return;
  }
  const frag = document.createDocumentFragment();
  if (mdCtx) {
    mdCtx.stage = container;
    mdCtx.usedSlugs = new Map();
    mdCtx.pendingImages = [];
  }
  const prevCtx = activeMarkdownCtx;
  activeMarkdownCtx = mdCtx;
  try {
    renderMarkdownBlocks(frag, normalized.split('\n'), 0, 0);
  } finally {
    activeMarkdownCtx = prevCtx;
  }
  container.appendChild(frag);
  if (mdCtx) {
    hydrateMarkdownLocalImages(mdCtx);
  }
}

function createDocSourceStage(
  preview,
  item,
  seq,
  sessionSeq,
  { requestedEncoding = 'auto', onAppendChunk = null } = {}
) {
  const sourceStage = document.createElement('div');
  sourceStage.className = 'ql-doc-source';
  sourceStage.style.display = 'none';
  const api = renderQuickLookText(sourceStage, preview, item, seq, {
    forcePlain: true,
    sessionSeq,
    requestedEncoding,
    onReload: (opts) =>
      reloadQuickLookText(
        item,
        {
          ...opts,
          forcePlain: opts.mode === 'tail',
          initialMode: opts.mode === 'tail' ? null : 'source',
        },
        sessionSeq
      ),
    onAppendChunk,
  });
  const pre = sourceStage.querySelector('.ql-code');
  if (pre) pre.style.display = 'none';
  return {
    el: sourceStage,
    pre,
    setVisible(visible) {
      sourceStage.style.display = visible ? 'block' : 'none';
      if (pre) pre.style.display = visible ? 'block' : 'none';
    },
    appendExtraText: api?.appendExtraText || null,
    syncContinuationState: api?.syncContinuationState || null,
  };
}

function renderMarkdownQuickLook(
  container,
  preview,
  item,
  seq,
  sessionSeq = seq,
  { requestedEncoding = 'auto', initialMode = 'render' } = {}
) {
  let fullText = typeof preview.text === 'string' ? preview.text : '';
  const hasTextContent = Boolean(fullText);

  const mdStage = document.createElement('article');
  mdStage.className = 'ql-md-view ql-content-enter';
  const mdCtx = {
    docPath: item?.path || preview?.meta?.path || '',
    item,
    sessionSeq,
    stage: mdStage,
    imageCache: new Map(),
    usedSlugs: new Map(),
    pendingImages: [],
  };
  renderMarkdownInto(mdStage, fullText, mdCtx);

  const toolbar = document.createElement('div');
  toolbar.className = 'ql-text-toolbar ql-doc-toolbar';
  const renderOnlyEls = [];

  let cursor = preview.nextCursor;
  const formatProgress = (page) => page.nextCursor
    ? `已读取 ${formatSize(page.bytesRead)} / ${formatSize(page.meta?.size)}`
    : '已读到文件末尾';
  let renderNextBtn = null;
  let renderStatusEl = null;

  const source = createDocSourceStage(preview, item, seq, sessionSeq, {
    requestedEncoding,
    onAppendChunk: (chunk, page) => {
      fullText += chunk;
      renderMarkdownInto(mdStage, fullText, mdCtx);
      cursor = page.nextCursor;
      if (renderStatusEl) renderStatusEl.textContent = formatProgress(page);
      if (!cursor && renderNextBtn) {
        renderNextBtn.style.display = 'none';
        renderNextBtn.disabled = true;
      }
    },
  });

  const applyMode = (nextMode) => {
    const isRender = nextMode === 'render';
    mdStage.style.display = isRender ? 'block' : 'none';
    source.setVisible(!isRender);
    for (const node of renderOnlyEls) {
      if (!node) continue;
      if (node === renderNextBtn && !cursor) {
        node.style.display = 'none';
      } else {
        node.style.display = isRender ? '' : 'none';
      }
    }
  };

  const modeSwitch = createDocModeSwitch(initialMode === 'source' ? 'source' : 'render', applyMode);
  toolbar.appendChild(modeSwitch.el);

  if (preview.truncated && cursor && item) {
    const nextBtn = document.createElement('button');
    nextBtn.className = 'pill-btn ql-text-next';
    nextBtn.type = 'button';
    nextBtn.textContent = '读取下一段';
    const status = document.createElement('span');
    status.className = 'ql-text-status';
    status.setAttribute('role', 'status');
    status.textContent = formatProgress(preview);
    renderNextBtn = nextBtn;
    renderStatusEl = status;
    toolbar.appendChild(nextBtn);
    toolbar.appendChild(status);
    renderOnlyEls.push(nextBtn, status);

    let pending = false;
    nextBtn.addEventListener('click', async () => {
      if (!cursor || pending) return;
      pending = true;
      nextBtn.setAttribute('aria-disabled', 'true');
      status.textContent = '正在读取下一段…';
      const isCurrent = () => sessionSeq === quickLookSessionSeq && state.quickLookItem === item && isQuickLookActive();
      try {
        const res = await rpc.callServerTool('preview_file_content', { path: item.path, cursor });
        if (!isCurrent()) return;
        const page = res?.structuredContent?.preview;
        if (page?.kind !== 'text' || typeof page.text !== 'string' || page.nextCursor === cursor) {
          throw new Error(page?.reason || res?.content?.find((part) => part.type === 'text')?.text || '无法读取后续内容');
        }
        fullText += page.text;
        source.appendExtraText?.(page.text);
        source.syncContinuationState?.(page);
        renderMarkdownInto(mdStage, fullText, mdCtx);
        cursor = page.nextCursor;
        status.textContent = formatProgress(page);
      } catch (err) {
        if (!isCurrent()) return;
        status.textContent = `读取失败：${humanizeErrorMessage(err)}`;
      } finally {
        pending = false;
        if (isCurrent()) {
          if (cursor) {
            nextBtn.removeAttribute('aria-disabled');
          } else {
            const wasFocused = document.activeElement === nextBtn;
            nextBtn.style.display = 'none';
            nextBtn.disabled = true;
            if ((wasFocused || isFocusLost()) && isQuickLookActive()) {
              const copyBtnEl = toolbar.querySelector('.ql-text-copy');
              if (!focusIfAvailable(copyBtnEl)) focusIfAvailable(getQuickLookFocusHost());
            }
          }
        }
      }
    });
  } else if (preview.truncated) {
    const status = document.createElement('span');
    status.className = 'ql-text-status';
    status.textContent = `文件较大（${formatSize(preview.meta?.size)}），仅预览前 128 KB（约 ${preview.lineCount} 行）`;
    renderStatusEl = status;
    toolbar.appendChild(status);
    renderOnlyEls.push(status);
  } else if (typeof preview.lineCount === 'number' && preview.lineCount > 0) {
    const status = document.createElement('span');
    status.className = 'ql-text-status';
    status.textContent = `共 ${preview.lineCount} 行`;
    renderStatusEl = status;
    toolbar.appendChild(status);
    renderOnlyEls.push(status);
  }

  const encSelect = createQuickLookEncodingSelect(item, preview, {
    requestedEncoding,
    sessionSeq,
    initialMode: 'render',
  });
  if (encSelect) {
    toolbar.appendChild(encSelect);
    renderOnlyEls.push(encSelect);
  }

  if (hasTextContent) {
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'pill-btn ql-text-copy';
    copyBtn.dataset.iconStart = 'copy';
    copyBtn.textContent = '复制内容';
    copyBtn.addEventListener('click', async () => {
      if (!fullText) return;
      const ok = await actions.copyText(fullText, '已复制 Markdown 原文');
      if (ok) flashButtonCopied(copyBtn);
    });
    toolbar.appendChild(copyBtn);
    renderOnlyEls.push(copyBtn);
  }

  applyMode(initialMode === 'source' ? 'source' : 'render');
  container.appendChild(toolbar);
  container.appendChild(mdStage);
  container.appendChild(source.el);
  scheduleRaf(() => modeSwitch.sync(true));
}

function openHtmlQuickLook(item, seq, sessionSeq = seq) {
  cleanupActiveHtmlPreview();
  if (el.quickLookDialog) el.quickLookDialog.classList.remove('is-compact');
  // Enable sandboxed scripts by default for Antigravity artifacts (e.g. Generative UI widgets);
  // default to zero-script static sandbox for arbitrary local HTML files.
  let allowScripts = state.mode === 'artifacts';
  let currentTheme = getActiveBrowserTheme();
  let htmlLoadSeq = 0;
  let sourceLoaded = false;
  let sourceLoading = false;

  const isCurrent = () => sessionSeq === quickLookSessionSeq && state.quickLookItem === item && isQuickLookActive();

  const wrap = document.createElement('div');
  wrap.className = 'ql-html-wrap ql-content-enter';

  const toolbar = document.createElement('div');
  toolbar.className = 'ql-text-toolbar ql-doc-toolbar ql-html-toolbar';

  const renderStage = document.createElement('div');
  renderStage.className = 'ql-html-stage';

  const sourceStage = document.createElement('div');
  sourceStage.className = 'ql-html-source';
  sourceStage.style.display = 'none';

  const scriptBtn = document.createElement('button');
  scriptBtn.type = 'button';
  scriptBtn.className = 'pill-btn ql-html-script-toggle';

  const statusText = document.createElement('span');
  statusText.className = 'ql-text-status ql-doc-status';
  statusText.setAttribute('role', 'status');

  const syncScriptControls = () => {
    scriptBtn.setAttribute('aria-pressed', String(allowScripts));
    scriptBtn.classList.toggle('active', allowScripts);
    scriptBtn.textContent = allowScripts ? '交互脚本：开' : '交互脚本：关';
    scriptBtn.title = allowScripts
      ? '当前允许在无同源隔离沙箱中运行内联与内置样式脚本，禁止数据外联（点击切换为纯静态）'
      : '当前为纯静态安全沙箱，不执行脚本（点击允许沙箱交互脚本）';
    statusText.textContent = allowScripts ? '沙箱隔离 · 禁数据外联' : '纯静态沙箱 · 已禁脚本';
  };

  let sourceReqSeq = 0;
  let sourceReloading = false;
  const loadHtmlSource = ({ mode = 'head', encoding = 'auto', onError = null, focusSelector = null } = {}) => {
    if (sourceReloading) return Promise.resolve(false);
    sourceReloading = true;
    const reqId = ++sourceReqSeq;
    const focusWasInSource = Boolean(
      document.activeElement &&
        typeof sourceStage.contains === 'function' &&
        sourceStage.contains(document.activeElement)
    );
    const statusEl = sourceStage.querySelector ? sourceStage.querySelector('.ql-text-status') : null;
    const prevStatusText = statusEl ? statusEl.textContent : '';
    if (statusEl) statusEl.textContent = '正在加载…';
    const args = { path: item.path };
    if (mode === 'tail') args.mode = 'tail';
    if (encoding && encoding !== 'auto') args.encoding = encoding;
    return rpc.callServerTool('preview_file_content', args)
      .then((res) => {
        if (reqId === sourceReqSeq) sourceReloading = false;
        if (!isCurrent() || reqId !== sourceReqSeq) return false;
        const preview = res?.structuredContent?.preview;
        if (!preview || preview.kind !== 'text') {
          if (statusEl && statusEl.isConnected !== false) statusEl.textContent = prevStatusText;
          if (typeof onError === 'function') onError();
          else setEmptyMessage(sourceStage, preview?.reason || '无法读取 HTML 源码', 'ql-placeholder');
          return false;
        }
        sourceLoaded = true;
        sourceStage.replaceChildren();
        renderQuickLookText(sourceStage, preview, item, seq, {
          forcePlain: true,
          sessionSeq,
          requestedEncoding: encoding || 'auto',
          onReload: (opts) => loadHtmlSource(opts),
        });
        if (focusWasInSource && isFocusLost()) {
          const target = focusSelector ? sourceStage.querySelector(focusSelector) : null;
          if (!focusIfAvailable(target)) focusIfAvailable(getQuickLookFocusHost());
        }
        return true;
      })
      .catch((err) => {
        if (reqId === sourceReqSeq) sourceReloading = false;
        if (!isCurrent() || reqId !== sourceReqSeq) return false;
        const errText = humanizeErrorMessage(err);
        if (statusEl && statusEl.isConnected !== false) statusEl.textContent = prevStatusText;
        if (typeof onError === 'function') {
          onError();
          showToast(`重新加载源码失败：${errText}`, true);
        } else {
          setEmptyMessage(sourceStage, `读取源码失败：${errText}`, 'ql-placeholder', [
            { label: '重试', className: 'pill-btn primary', onClick: ensureSourceLoaded },
          ], { icon: 'warn' });
        }
        return false;
      });
  };

  const ensureSourceLoaded = () => {
    if (sourceLoaded || sourceLoading) return;
    sourceLoading = true;
    setEmptyMessage(sourceStage, '正在读取源码…', 'ql-placeholder');
    loadHtmlSource().finally(() => {
      sourceLoading = false;
    });
  };

  const modeSwitch = createDocModeSwitch('render', (nextMode) => {
    const isRender = nextMode === 'render';
    const activeEl = document.activeElement;
    const hidingFocusedEl = Boolean(
      activeEl && (isRender ? sourceStage.contains(activeEl) : renderStage.contains(activeEl))
    );
    renderStage.style.display = isRender ? 'flex' : 'none';
    sourceStage.style.display = isRender ? 'none' : 'block';
    scriptBtn.style.display = isRender ? 'inline-flex' : 'none';
    statusText.style.display = isRender ? 'inline' : 'none';
    if (hidingFocusedEl) {
      if (!focusIfAvailable(isRender ? modeSwitch.btnRender : modeSwitch.btnSource)) {
        focusIfAvailable(getQuickLookFocusHost());
      }
    }
    if (!isRender) ensureSourceLoaded();
  });

  toolbar.appendChild(modeSwitch.el);
  toolbar.appendChild(scriptBtn);
  toolbar.appendChild(statusText);
  syncScriptControls();

  wrap.appendChild(toolbar);
  wrap.appendChild(renderStage);
  wrap.appendChild(sourceStage);

  setQuickLookHeader(item.name || item.path || 'HTML 预览', item.ext || '.html');
  renderQuickLookMeta(item);
  el.qlBody.replaceChildren(wrap);
  consumeQuickLookDirEnter(wrap);
  scheduleRaf(() => modeSwitch.sync(true));

  const loadSandboxFrame = (nextAllowScripts = allowScripts, nextTheme = currentTheme) => {
    allowScripts = Boolean(nextAllowScripts);
    currentTheme = nextTheme === 'dark' ? 'dark' : 'light';
    syncScriptControls();
    cleanupActiveHtmlPreview();

    const myLoad = ++htmlLoadSeq;
    setEmptyMessage(renderStage, '正在准备安全沙箱预览…', 'ql-placeholder');

    rpc.callServerTool('prepare_html_preview', {
      path: item.path,
      allowScripts,
      theme: currentTheme,
    })
      .then((res) => {
        const html = res?.structuredContent?.html;
        if (!isCurrent() || myLoad !== htmlLoadSeq) return;
        if (seq === quickLookReqSeq) quickLookInFlight = false;
        if (!html || typeof html.srcdoc !== 'string') {
          state.quickLookStatus = 'error';
          setEmptyMessage(renderStage, '无法准备 HTML 渲染预览', 'ql-placeholder', [
            { label: '查看源码', className: 'pill-btn primary', onClick: () => modeSwitch.setMode('source') },
          ]);
          return;
        }
        state.quickLookStatus = 'ready';
        if (html.meta) {
          setQuickLookHeader(html.meta.name || item.name || 'HTML 预览', html.meta.ext || '.html');
          renderQuickLookMeta(html.meta);
        }

        const iframe = document.createElement('iframe');
        iframe.className = 'ql-html-frame';
        // Never grant allow-same-origin, allow-popups, allow-forms, or allow-top-navigation.
        iframe.setAttribute('sandbox', html.allowScripts ? 'allow-scripts' : '');
        iframe.setAttribute('referrerpolicy', 'no-referrer');
        iframe.setAttribute('title', `${html.meta?.name || item.name || 'HTML'} 沙箱预览`);
        iframe.setAttribute('srcdoc', html.srcdoc);

        activeHtmlPreview = {
          iframe,
          theme: html.theme || currentTheme,
          reloadForTheme: (updatedTheme) => {
            if (!isCurrent()) return;
            loadSandboxFrame(allowScripts, updatedTheme);
          },
        };
        renderStage.replaceChildren(iframe);
      })
      .catch((err) => {
        if (!isCurrent() || myLoad !== htmlLoadSeq) return;
        if (seq === quickLookReqSeq) quickLookInFlight = false;
        state.quickLookStatus = 'error';
        setEmptyMessage(renderStage, `HTML 渲染预览失败：${humanizeErrorMessage(err)}`, 'ql-placeholder', [
          { label: '查看源码', className: 'pill-btn primary', onClick: () => modeSwitch.setMode('source') },
          {
            label: '默认程序打开',
            className: 'pill-btn',
            onClick: () => actions.openDefault(item.path),
          },
        ], { icon: 'warn' });
      });
  };

  scriptBtn.addEventListener('click', () => {
    loadSandboxFrame(!allowScripts, currentTheme);
  });

  loadSandboxFrame(allowScripts, currentTheme);
}

// RFC 4180 quote-aware delimited text parser (CSV / TSV).
function parseDelimitedText(text, delimiter = ',', { maxRows = MAX_STRUCT_CSV_ROWS, maxCols = MAX_STRUCT_CSV_COLS } = {}) {
  const input = String(text || '');
  if (!input) {
    return { rows: [], colCount: 0, truncatedRows: false, truncatedCols: false };
  }
  const delim = delimiter || ',';
  const rowCap = Math.max(1, Number(maxRows) || MAX_STRUCT_CSV_ROWS);
  const colCap = Math.max(1, Number(maxCols) || MAX_STRUCT_CSV_COLS);
  // Keep 1 header row + up to rowCap data rows.
  const totalRowLimit = rowCap + 1;
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let colIndex = 0;
  let maxSeenCols = 0;
  let truncatedRows = false;
  let truncatedCols = false;

  const pushField = () => {
    if (colIndex < colCap) {
      row.push(field);
    } else {
      truncatedCols = true;
    }
    colIndex += 1;
    field = '';
  };

  const commitRow = () => {
    pushField();
    if (rows.length >= totalRowLimit) {
      truncatedRows = true;
      row = [];
      colIndex = 0;
      return false;
    }
    if (row.length > maxSeenCols) maxSeenCols = row.length;
    rows.push(row);
    row = [];
    colIndex = 0;
    return true;
  };

  const len = input.length;
  for (let i = 0; i < len; i += 1) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < len && input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field.length === 0) {
      inQuotes = true;
      continue;
    }
    if (ch === delim) {
      pushField();
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && i + 1 < len && input[i + 1] === '\n') {
        i += 1;
      }
      if (!commitRow()) {
        return { rows, colCount: maxSeenCols, truncatedRows, truncatedCols };
      }
      // If EOF immediately follows a trailing newline, do not emit an extra empty row.
      if (i + 1 >= len) {
        return { rows, colCount: maxSeenCols, truncatedRows, truncatedCols };
      }
      continue;
    }
    field += ch;
  }

  if (field.length > 0 || row.length > 0 || colIndex > 0) {
    commitRow();
  }
  return { rows, colCount: maxSeenCols, truncatedRows, truncatedCols };
}

function createStructuredSourcePre(rawText, truncated = false) {
  const pre = document.createElement('pre');
  pre.className = 'ql-code';
  pre.style.display = 'none';
  const code = document.createElement('code');
  code.textContent = rawText || (truncated ? '' : '（空文件）');
  pre.appendChild(code);
  return pre;
}

function createStructuredCopyButton(getText, toastLabel = '已复制预览内容', btnLabel = '复制内容') {
  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'pill-btn ql-text-copy';
  copyBtn.dataset.iconStart = 'copy';
  copyBtn.textContent = btnLabel;
  copyBtn.addEventListener('click', async () => {
    const text = typeof getText === 'function' ? getText() : '';
    if (!text) return;
    const ok = await actions.copyText(text, toastLabel);
    if (ok) flashButtonCopied(copyBtn);
  });
  return copyBtn;
}

function renderDelimitedQuickLook(
  container,
  preview,
  item,
  seq,
  sessionSeq = seq,
  { requestedEncoding = 'auto', initialMode = 'render' } = {}
) {
  const rawText = typeof preview.text === 'string' ? preview.text : '';
  const isTsv = preview.structuredFormat === 'tsv';
  const parsed = parseDelimitedText(rawText, isTsv ? '\t' : ',', {
    maxRows: MAX_STRUCT_CSV_ROWS,
    maxCols: MAX_STRUCT_CSV_COLS,
  });

  const stage = document.createElement('div');
  stage.className = 'ql-table-view ql-content-enter';

  const dataRowCount = Math.max(0, parsed.rows.length - 1);
  if (parsed.truncatedRows || parsed.truncatedCols || preview.truncated) {
    const notice = document.createElement('div');
    notice.className = 'ql-struct-notice';
    const reasons = [];
    if (parsed.truncatedRows) reasons.push(`仅展示前 ${MAX_STRUCT_CSV_ROWS} 行数据`);
    if (parsed.truncatedCols) reasons.push(`仅展示前 ${MAX_STRUCT_CSV_COLS} 列`);
    if (preview.truncated) reasons.push('源文件较大，仅读取前段内容');
    notice.textContent = `${reasons.join(' · ')}，可切换「源码」查看原始文本`;
    stage.appendChild(notice);
  }

  if (parsed.rows.length === 0 || parsed.colCount === 0) {
    const empty = document.createElement('div');
    empty.className = 'ql-placeholder';
    empty.textContent = '（空表格文件）';
    stage.appendChild(empty);
  } else {
    const wrap = document.createElement('div');
    wrap.className = 'ql-csv-wrap';
    const table = document.createElement('table');
    table.className = 'ql-csv-table';

    const thead = document.createElement('thead');
    const headTr = document.createElement('tr');
    const headerRow = parsed.rows[0] || [];
    for (let c = 0; c < parsed.colCount; c += 1) {
      const th = document.createElement('th');
      th.textContent = headerRow[c] !== undefined ? headerRow[c] : '';
      headTr.appendChild(th);
    }
    thead.appendChild(headTr);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    for (let r = 1; r < parsed.rows.length; r += 1) {
      const tr = document.createElement('tr');
      const cells = parsed.rows[r];
      for (let c = 0; c < parsed.colCount; c += 1) {
        const td = document.createElement('td');
        td.textContent = cells[c] !== undefined ? cells[c] : '';
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
    stage.appendChild(wrap);
  }

  const source = createDocSourceStage(preview, item, seq, sessionSeq, { requestedEncoding });
  const toolbar = document.createElement('div');
  toolbar.className = 'ql-text-toolbar ql-doc-toolbar';
  const renderOnlyEls = [];

  const applyMode = (nextMode) => {
    const isTable = nextMode === 'render';
    stage.style.display = isTable ? 'block' : 'none';
    source.setVisible(!isTable);
    for (const node of renderOnlyEls) {
      if (node) node.style.display = isTable ? '' : 'none';
    }
  };

  const modeSwitch = createDocModeSwitch(
    initialMode === 'source' ? 'source' : 'render',
    applyMode,
    { renderLabel: '表格', sourceLabel: '源码' }
  );
  toolbar.appendChild(modeSwitch.el);

  const status = document.createElement('span');
  status.className = 'ql-text-status';
  status.textContent = `${isTsv ? 'TSV' : 'CSV'} · ${dataRowCount}${parsed.truncatedRows ? '+' : ''} 行 · ${parsed.colCount}${parsed.truncatedCols ? '+' : ''} 列`;
  toolbar.appendChild(status);
  renderOnlyEls.push(status);

  const encSelect = createQuickLookEncodingSelect(item, preview, {
    requestedEncoding,
    sessionSeq,
    initialMode: 'render',
  });
  if (encSelect) {
    toolbar.appendChild(encSelect);
    renderOnlyEls.push(encSelect);
  }

  if (rawText) {
    const copyBtn = createStructuredCopyButton(() => rawText, `已复制 ${isTsv ? 'TSV' : 'CSV'} 原文`);
    toolbar.appendChild(copyBtn);
    renderOnlyEls.push(copyBtn);
  }

  applyMode(initialMode === 'source' ? 'source' : 'render');
  container.appendChild(toolbar);
  container.appendChild(stage);
  container.appendChild(source.el);
  scheduleRaf(() => modeSwitch.sync(true));
}

function buildJsonTreeNode(key, value, depth, ctx) {
  if (ctx.count >= MAX_STRUCT_JSON_NODES) {
    ctx.truncated = true;
    return null;
  }
  ctx.count += 1;

  const isArray = Array.isArray(value);
  const isObj = value !== null && typeof value === 'object';
  if (isObj) {
    const entries = isArray ? value : Object.entries(value);
    const size = entries.length;
    const details = document.createElement('details');
    details.className = 'ql-json-node';
    if (depth < 2) {
      details.open = true;
      details.setAttribute('open', '');
    }

    const summary = document.createElement('summary');
    summary.className = 'ql-json-summary';
    if (key !== null) {
      const keySpan = document.createElement('span');
      keySpan.className = 'ql-json-key';
      keySpan.textContent = key;
      const punct = document.createElement('span');
      punct.className = 'ql-json-punct';
      punct.textContent = ': ';
      summary.appendChild(keySpan);
      summary.appendChild(punct);
    }
    const metaSpan = document.createElement('span');
    metaSpan.className = 'ql-json-meta';
    metaSpan.textContent = isArray ? `[${size}]` : `{${size}}`;
    summary.appendChild(metaSpan);
    details.appendChild(summary);

    const childrenWrap = document.createElement('div');
    childrenWrap.className = 'ql-json-children';
    if (isArray) {
      for (let i = 0; i < size; i += 1) {
        const child = buildJsonTreeNode(String(i), value[i], depth + 1, ctx);
        if (!child) break;
        childrenWrap.appendChild(child);
      }
    } else {
      for (const [k, v] of entries) {
        const child = buildJsonTreeNode(k, v, depth + 1, ctx);
        if (!child) break;
        childrenWrap.appendChild(child);
      }
    }
    details.appendChild(childrenWrap);
    return details;
  }

  const leaf = document.createElement('div');
  leaf.className = 'ql-json-leaf';
  if (key !== null) {
    const keySpan = document.createElement('span');
    keySpan.className = 'ql-json-key';
    keySpan.textContent = key;
    const punct = document.createElement('span');
    punct.className = 'ql-json-punct';
    punct.textContent = ': ';
    leaf.appendChild(keySpan);
    leaf.appendChild(punct);
  }
  const valSpan = document.createElement('span');
  if (value === null) {
    valSpan.className = 'ql-json-val is-null';
    valSpan.textContent = 'null';
  } else if (typeof value === 'string') {
    valSpan.className = 'ql-json-val is-string';
    valSpan.textContent = JSON.stringify(value);
  } else if (typeof value === 'number') {
    valSpan.className = 'ql-json-val is-number';
    valSpan.textContent = String(value);
  } else if (typeof value === 'boolean') {
    valSpan.className = 'ql-json-val is-boolean';
    valSpan.textContent = String(value);
  } else {
    valSpan.className = 'ql-json-val';
    valSpan.textContent = String(value);
  }
  leaf.appendChild(valSpan);
  return leaf;
}

function renderJsonQuickLook(
  container,
  preview,
  item,
  seq,
  sessionSeq,
  { requestedEncoding = 'auto', initialMode = 'render' } = {}
) {
  const rawText = typeof preview.text === 'string' ? preview.text : '';
  const isJsonl = preview.structuredFormat === 'jsonl';

  let parsedRoot = null;
  let parseOk = false;
  let jsonlTotalLines = 0;
  let jsonlTruncatedLines = false;
  let jsonlErrorCount = 0;

  if (rawText.trim()) {
    if (isJsonl) {
      const nonEmptyLines = rawText.split(/\r?\n/).filter((line) => line.trim().length > 0);
      jsonlTotalLines = nonEmptyLines.length;
      jsonlTruncatedLines = nonEmptyLines.length > MAX_STRUCT_JSONL_LINES;
      const sample = nonEmptyLines.slice(0, MAX_STRUCT_JSONL_LINES);
      const parsedLines = [];
      for (const line of sample) {
        try {
          parsedLines.push({ ok: true, value: JSON.parse(line) });
        } catch {
          jsonlErrorCount += 1;
          parsedLines.push({ ok: false, raw: line });
        }
      }
      if (parsedLines.some((entry) => entry.ok)) {
        parsedRoot = parsedLines;
        parseOk = true;
      }
    } else {
      try {
        parsedRoot = JSON.parse(rawText);
        parseOk = true;
      } catch {
        parseOk = false;
      }
    }
  }

  if (!parseOk) {
    const notice = document.createElement('div');
    notice.className = 'ql-struct-notice';
    notice.textContent = preview.truncated
      ? 'JSON 文件较大已被截断，无法完整构建树状视图，已切换为源码显示'
      : 'JSON 解析失败或内容为空，已自动回退为源码视图';
    container.appendChild(notice);
    renderQuickLookText(container, preview, item, seq, { forcePlain: true, sessionSeq, requestedEncoding });
    return;
  }

  const ctx = { count: 0, truncated: false };
  const treeWrap = document.createElement('div');
  treeWrap.className = 'ql-json-tree ql-content-enter';

  if (isJsonl) {
    parsedRoot.forEach((entry, idx) => {
      if (ctx.count >= MAX_STRUCT_JSON_NODES) {
        ctx.truncated = true;
        return;
      }
      if (entry.ok) {
        const node = buildJsonTreeNode(`#${idx + 1}`, entry.value, 0, ctx);
        if (node) treeWrap.appendChild(node);
      } else {
        ctx.count += 1;
        const leaf = document.createElement('div');
        leaf.className = 'ql-json-leaf';
        const keySpan = document.createElement('span');
        keySpan.className = 'ql-json-key';
        keySpan.textContent = `#${idx + 1}: `;
        const errSpan = document.createElement('span');
        errSpan.className = 'ql-json-val is-error';
        errSpan.textContent = `[无效 JSON] ${entry.raw}`;
        leaf.appendChild(keySpan);
        leaf.appendChild(errSpan);
        treeWrap.appendChild(leaf);
      }
    });
  } else {
    const rootNode = buildJsonTreeNode(null, parsedRoot, 0, ctx);
    if (rootNode) treeWrap.appendChild(rootNode);
  }
  if (ctx.truncated) {
    const limitNote = document.createElement('div');
    limitNote.className = 'ql-json-limit';
    limitNote.textContent = `… 已达 ${MAX_STRUCT_JSON_NODES.toLocaleString()} 节点展示上限`;
    treeWrap.appendChild(limitNote);
  }

  const stage = document.createElement('div');
  stage.className = 'ql-json-stage';
  if (ctx.truncated || jsonlTruncatedLines || jsonlErrorCount > 0 || preview.truncated) {
    const notice = document.createElement('div');
    notice.className = 'ql-struct-notice';
    const notes = [];
    if (jsonlTruncatedLines) notes.push(`仅解析前 ${MAX_STRUCT_JSONL_LINES} 条记录`);
    if (jsonlErrorCount > 0) notes.push(`${jsonlErrorCount} 行解析失败`);
    if (ctx.truncated) notes.push(`树状视图已达 ${MAX_STRUCT_JSON_NODES.toLocaleString()} 节点上限`);
    if (preview.truncated) notes.push('源文件已截断');
    notice.textContent = `${notes.join(' · ')}，可切换「源码」查看原文`;
    stage.appendChild(notice);
  }
  stage.appendChild(treeWrap);

  const source = createDocSourceStage(preview, item, seq, sessionSeq, { requestedEncoding });
  const toolbar = document.createElement('div');
  toolbar.className = 'ql-text-toolbar ql-doc-toolbar';
  const renderOnlyEls = [];

  const applyMode = (nextMode) => {
    const isTree = nextMode === 'render';
    stage.style.display = isTree ? 'block' : 'none';
    source.setVisible(!isTree);
    for (const node of renderOnlyEls) {
      if (node) node.style.display = isTree ? '' : 'none';
    }
  };

  const modeSwitch = createDocModeSwitch(
    initialMode === 'source' ? 'source' : 'render',
    applyMode,
    { renderLabel: '树状', sourceLabel: '源码' }
  );
  toolbar.appendChild(modeSwitch.el);

  const status = document.createElement('span');
  status.className = 'ql-text-status';
  status.textContent = isJsonl
    ? `JSONL · ${Math.min(jsonlTotalLines, MAX_STRUCT_JSONL_LINES)}${jsonlTruncatedLines ? '+' : ''} 条`
    : `JSON · ${ctx.count}${ctx.truncated ? '+' : ''} 节点`;
  toolbar.appendChild(status);
  renderOnlyEls.push(status);

  const encSelect = createQuickLookEncodingSelect(item, preview, {
    requestedEncoding,
    sessionSeq,
    initialMode: 'render',
  });
  if (encSelect) {
    toolbar.appendChild(encSelect);
    renderOnlyEls.push(encSelect);
  }

  if (rawText) {
    const copyBtn = createStructuredCopyButton(() => rawText, `已复制 ${isJsonl ? 'JSONL' : 'JSON'} 原文`);
    toolbar.appendChild(copyBtn);
    renderOnlyEls.push(copyBtn);
  }

  applyMode(initialMode === 'source' ? 'source' : 'render');
  container.appendChild(toolbar);
  container.appendChild(stage);
  container.appendChild(source.el);
  scheduleRaf(() => modeSwitch.sync(true));
}

function renderSvgQuickLook(
  container,
  preview,
  item,
  seq,
  sessionSeq = seq,
  { requestedEncoding = 'auto', initialMode = 'render' } = {}
) {
  const rawText = typeof preview.text === 'string' ? preview.text : '';
  const stage = document.createElement('div');
  stage.className = 'ql-svg-stage ql-content-enter';

  const checker = document.createElement('div');
  checker.className = 'ql-svg-checker';
  const img = document.createElement('img');
  img.className = 'ql-svg-img';
  img.setAttribute('src', preview.svgDataUrl);
  img.setAttribute('alt', item?.name || preview.meta?.name || 'SVG 预览');
  checker.appendChild(img);
  stage.appendChild(checker);

  const source = createDocSourceStage(preview, item, seq, sessionSeq, { requestedEncoding });
  const toolbar = document.createElement('div');
  toolbar.className = 'ql-text-toolbar ql-doc-toolbar';
  const renderOnlyEls = [];

  const applyMode = (nextMode) => {
    const isRender = nextMode === 'render';
    stage.style.display = isRender ? 'flex' : 'none';
    source.setVisible(!isRender);
    for (const node of renderOnlyEls) {
      if (node) node.style.display = isRender ? '' : 'none';
    }
  };

  const modeSwitch = createDocModeSwitch(
    initialMode === 'source' ? 'source' : 'render',
    applyMode,
    { renderLabel: '渲染', sourceLabel: '源码' }
  );
  toolbar.appendChild(modeSwitch.el);

  const status = document.createElement('span');
  status.className = 'ql-text-status';
  status.textContent = 'SVG 安全静态渲染';
  toolbar.appendChild(status);
  renderOnlyEls.push(status);

  const encSelect = createQuickLookEncodingSelect(item, preview, {
    requestedEncoding,
    sessionSeq,
    initialMode: 'render',
  });
  if (encSelect) {
    toolbar.appendChild(encSelect);
    renderOnlyEls.push(encSelect);
  }

  if (rawText) {
    const copyBtn = createStructuredCopyButton(() => rawText, '已复制 SVG 源码', '复制源码');
    toolbar.appendChild(copyBtn);
    renderOnlyEls.push(copyBtn);
  }

  applyMode(initialMode === 'source' ? 'source' : 'render');
  container.appendChild(toolbar);
  container.appendChild(stage);
  container.appendChild(source.el);
  scheduleRaf(() => modeSwitch.sync(true));
}

function renderStructuredQuickLook(
  container,
  preview,
  item,
  seq,
  sessionSeq = seq,
  opts = {}
) {
  const fmt = preview?.structuredFormat;
  if (fmt === 'csv' || fmt === 'tsv') {
    renderDelimitedQuickLook(container, preview, item, seq, sessionSeq, opts);
    return true;
  }
  if (fmt === 'json' || fmt === 'jsonl') {
    renderJsonQuickLook(container, preview, item, seq, sessionSeq, opts);
    return true;
  }
  if (fmt === 'svg' && typeof preview.svgDataUrl === 'string' && SAFE_SVG_DATA_URL_RE.test(preview.svgDataUrl)) {
    renderSvgQuickLook(container, preview, item, seq, sessionSeq, opts);
    return true;
  }
  return false;
}
