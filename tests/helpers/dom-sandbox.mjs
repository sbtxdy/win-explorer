import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { extractTemplateIds } from '../../scripts/build-ui.mjs';
import { PLUGIN_ROOT } from '../../server/paths.mjs';

function matchesSimpleSelector(el, token) {
  if (!el || !token) return false;
  let rest = token.trim();
  const attrMatches = [...rest.matchAll(/\[([^=\]]+)(?:="([^"]*)")?\]/g)];
  rest = rest.replace(/\[[^\]]+\]/g, '');

  for (const [, attrName, attrVal] of attrMatches) {
    if (attrName.startsWith('data-')) {
      const camel = attrName.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      const actual = el.dataset?.[camel];
      if (attrVal === undefined ? actual === undefined : String(actual) !== attrVal) {
        return false;
      }
    }
  }

  const parts = rest.split(/(?=[.#])/).filter(Boolean);
  for (const part of parts) {
    if (part.startsWith('#')) {
      if (el.id !== part.slice(1)) return false;
    } else if (part.startsWith('.')) {
      if (!el.classList?.contains(part.slice(1))) return false;
    } else if (el.tagName !== part.toUpperCase()) {
      return false;
    }
  }
  return true;
}

function matchesSelectorChain(el, selector) {
  const tokens = selector.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  if (!matchesSimpleSelector(el, tokens[tokens.length - 1])) return false;
  let idx = tokens.length - 2;
  let cur = el.parentElement;
  while (idx >= 0 && cur) {
    if (matchesSimpleSelector(cur, tokens[idx])) {
      idx -= 1;
    }
    cur = cur.parentElement;
  }
  return idx < 0;
}

export function makeFakeElement(tag = 'div', id = '', focusControl = null) {
  const hooks = typeof focusControl === 'function' ? { onFocus: focusControl } : focusControl || {};
  const listeners = new Map();
  const attrs = new Map();
  const children = [];
  const classSet = new Set();
  let disabled = false;
  let inert = false;
  let value = '';
  let selectionStart = 0;
  let selectionEnd = 0;
  let selectionDirection = 'none';

  const clearChildren = () => {
    let detachedActive = false;
    const detach = (node) => {
      node.isConnected = false;
      for (const g of node.children || []) detach(g);
    };
    for (const ch of children) {
      if (hooks.isActiveInside?.(ch)) detachedActive = true;
      ch.parentElement = null;
      detach(ch);
    }
    children.length = 0;
    if (detachedActive) hooks.resetFocus?.();
  };
  let display = '';
  const style = {
    get display() {
      return display;
    },
    set display(val) {
      display = String(val ?? '');
      if (display.trim().toLowerCase() === 'none') {
        hooks.onBlurSubtree?.(el);
      }
    },
  };
  let ownText = '';
  let tabIndexVal = ['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'A'].includes(tag.toUpperCase()) ? 0 : -1;
  const el = {
    tagName: tag.toUpperCase(),
    id,
    type: '',
    get textContent() {
      if (children.length > 0) {
        return children.map((ch) => (typeof ch === 'string' ? ch : ch.textContent || '')).join('');
      }
      return ownText;
    },
    set textContent(val) {
      if (children.length > 0) clearChildren();
      ownText = String(val ?? '');
    },
    get tabIndex() {
      return tabIndexVal;
    },
    set tabIndex(val) {
      tabIndexVal = Number(val);
    },
    title: '',
    checked: false,
    dataset: {},
    style,
    scrollTop: 0,
    scrollLeft: 0,
    scrollHeight: 160,
    scrollWidth: 400,
    clientWidth: 400,
    clientHeight: 300,
    isConnected: true,
    parentElement: null,
    children,
    get value() {
      return value;
    },
    set value(val) {
      value = String(val ?? '');
      selectionStart = value.length;
      selectionEnd = value.length;
      selectionDirection = 'none';
    },
    get selectionStart() {
      return selectionStart;
    },
    set selectionStart(val) {
      selectionStart = Number(val) || 0;
    },
    get selectionEnd() {
      return selectionEnd;
    },
    set selectionEnd(val) {
      selectionEnd = Number(val) || 0;
    },
    get selectionDirection() {
      return selectionDirection;
    },
    set selectionDirection(val) {
      selectionDirection = String(val || 'none');
    },
    setSelectionRange(start, end, direction = 'none') {
      selectionStart = Number(start) || 0;
      selectionEnd = Number(end) || 0;
      selectionDirection = String(direction || 'none');
    },
    get disabled() {
      return disabled;
    },
    set disabled(val) {
      disabled = Boolean(val);
      if (disabled) hooks.onBlurElement?.(el);
    },
    get inert() {
      return inert;
    },
    set inert(val) {
      inert = Boolean(val);
      if (inert) hooks.onBlurSubtree?.(el);
    },
    get innerHTML() {
      return '';
    },
    set innerHTML(val) {
      if (val === '') {
        clearChildren();
      }
    },
    replaceChildren(...nodes) {
      clearChildren();
      for (const node of nodes) {
        if (node !== undefined && node !== null) {
          this.appendChild(node);
        }
      }
    },
    get className() {
      return [...classSet].join(' ');
    },
    set className(val) {
      classSet.clear();
      for (const cls of String(val || '').split(/\s+/).filter(Boolean)) {
        classSet.add(cls);
      }
    },
    classList: {
      add: (...names) => names.forEach((n) => classSet.add(n)),
      remove: (...names) => names.forEach((n) => classSet.delete(n)),
      toggle: (n, force) => {
        if (force === undefined) {
          if (classSet.has(n)) classSet.delete(n);
          else classSet.add(n);
        } else if (force) classSet.add(n);
        else classSet.delete(n);
        return classSet.has(n);
      },
      contains: (n) => classSet.has(n),
    },
    appendChild(child) {
      if (child && child._isFragment) {
        for (const ch of child.children) {
          ch.parentElement = el;
          children.push(ch);
        }
      } else if (child) {
        child.parentElement = el;
        children.push(child);
      }
      return child;
    },
    setAttribute(name, val) {
      const key = String(name);
      const strVal = String(val);
      attrs.set(key, strVal);
      if (key.toLowerCase() === 'tabindex') {
        tabIndexVal = Number(strVal);
      }
    },
    getAttribute(name) {
      return attrs.has(String(name)) ? attrs.get(String(name)) : null;
    },
    removeAttribute(name) {
      attrs.delete(String(name));
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, event = {}) {
      const evt = { type, preventDefault() {}, stopPropagation() {}, target: el, ...event };
      for (const fn of listeners.get(type) || []) fn(evt);
    },
    dispatchEvent(event) {
      if (!event || !event.type) return true;
      this.dispatch(event.type, event);
      return true;
    },
    click() {
      this.dispatch('click');
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
    querySelectorAll(selector) {
      const matches = [];
      const visit = (node) => {
        for (const ch of node.children || []) {
          if (matchesSelectorChain(ch, selector)) matches.push(ch);
          visit(ch);
        }
      };
      visit(this);
      return matches;
    },
    closest(selector) {
      let cur = this;
      while (cur) {
        if (matchesSimpleSelector(cur, selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    getBoundingClientRect() {
      return { width: 200, height: 180, left: 0, top: 0, bottom: 180 };
    },
    focus() {
      if (typeof hooks.onFocus === 'function') hooks.onFocus(el);
    },
    select() {},
    scrollIntoView() {},
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    remove() {
      if (!el.parentElement || !Array.isArray(el.parentElement.children)) return;
      const idx = el.parentElement.children.indexOf(el);
      if (idx >= 0) el.parentElement.children.splice(idx, 1);
      if (hooks.isActiveInside?.(el)) hooks.resetFocus?.();
      const detach = (node) => {
        node.isConnected = false;
        for (const g of node.children || []) detach(g);
      };
      el.parentElement = null;
      detach(el);
    },
    replaceWith(...nodes) {
      const parent = el.parentElement;
      if (!parent || !Array.isArray(parent.children)) return;
      const idx = parent.children.indexOf(el);
      if (idx < 0) return;
      if (hooks.isActiveInside?.(el)) hooks.resetFocus?.();
      const detach = (node) => {
        node.isConnected = false;
        for (const g of node.children || []) detach(g);
      };
      const flat = [];
      for (const node of nodes) {
        if (node && node._isFragment) {
          for (const ch of node.children) flat.push(ch);
        } else if (node !== undefined && node !== null) {
          flat.push(node);
        }
      }
      for (const ch of flat) {
        ch.parentElement = parent;
        ch.isConnected = true;
      }
      parent.children.splice(idx, 1, ...flat);
      el.parentElement = null;
      detach(el);
    },
  };
  if (el.tagName === 'DIALOG') {
    el.open = false;
    el.returnValue = '';
    el.showModal = () => {
      if (el.open) return;
      el.open = true;
      el.setAttribute('open', '');
    };
    el.close = (retVal) => {
      if (!el.open) return;
      el.open = false;
      el.removeAttribute('open');
      if (retVal !== undefined) el.returnValue = String(retVal);
      el.dispatch('close');
    };
  }
  return el;
}

export function createBrowserSandbox(elementIds = [], { strictIds = false } = {}) {
  let activeElement = null;
  let bodyEl = null;
  const hasUnfocusableAncestor = (node) => {
    let cur = node;
    while (cur) {
      if (cur.inert || cur.style?.display?.trim().toLowerCase() === 'none') return true;
      cur = cur.parentElement;
    }
    return false;
  };
  const focusControl = {
    onFocus(target) {
      if (!target || target.disabled || target.isConnected === false || hasUnfocusableAncestor(target)) {
        return;
      }
      activeElement = target;
    },
    onBlurElement(target) {
      if (activeElement && activeElement === target) {
        activeElement = bodyEl;
      }
    },
    onBlurSubtree(container) {
      if (activeElement && container.contains(activeElement)) {
        activeElement = bodyEl;
      }
    },
    isActiveInside(container) {
      return Boolean(activeElement && container.contains(activeElement));
    },
    resetFocus() {
      activeElement = bodyEl;
    },
  };
  bodyEl = makeFakeElement('body', '', focusControl);

  const elements = new Map();
  for (const spec of elementIds) {
    if (typeof spec === 'string') {
      elements.set(spec, makeFakeElement('div', spec, focusControl));
    } else if (spec && spec.id) {
      const fake = makeFakeElement(spec.tag || 'div', spec.id, focusControl);
      if (spec.attrs) {
        for (const [k, v] of Object.entries(spec.attrs)) {
          fake.setAttribute(k, v);
        }
      }
      elements.set(spec.id, fake);
    }
  }
  const winListeners = new Map();
  const docListeners = new Map();
  const posted = [];
  const parentWin = {
    postMessage(payload) {
      posted.push(payload);
    },
  };

  const docEl = makeFakeElement('html', '', focusControl);
  docEl.style.setProperty = () => {};

  const sandbox = {
    console,
    Math,
    Date,
    Object,
    Array,
    Map,
    Set,
    Promise,
    Error,
    Number,
    String,
    Boolean,
    JSON,
    Event: class FakeEvent {
      constructor(type, init = {}) {
        this.type = String(type);
        this.bubbles = Boolean(init?.bubbles);
        this.cancelable = Boolean(init?.cancelable);
      }
      preventDefault() {}
      stopPropagation() {}
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
    navigator: {},
    document: {
      documentElement: docEl,
      body: bodyEl,
      get activeElement() {
        return activeElement;
      },
      set activeElement(val) {
        activeElement = val;
      },
      getElementById: (id) => {
        if (!elements.has(id)) {
          if (strictIds) throw new Error(`Unknown DOM element id "#${id}" in sandbox`);
          elements.set(id, makeFakeElement('div', id, focusControl));
        }
        return elements.get(id);
      },
      createElement: (tag) => makeFakeElement(tag, '', focusControl),
      createDocumentFragment: () => ({ _isFragment: true, children: [], appendChild(c) { this.children.push(c); } }),
      addEventListener(type, fn, options) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        const capture = Boolean(typeof options === 'boolean' ? options : options?.capture);
        docListeners.get(type).push({ fn, capture });
      },
    },
    window: {
      parent: parentWin,
      innerWidth: 420,
      innerHeight: 300,
      removeEventListener(type, fn) {
        winListeners.set(type, (winListeners.get(type) || []).filter((handler) => handler !== fn));
      },
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, []);
        winListeners.get(type).push(fn);
      },
    },
  };

  function loadScript(relPath) {
    const code = fs.readFileSync(path.join(PLUGIN_ROOT, relPath), 'utf8');
    vm.runInNewContext(`(function () {\n${code}\n})();`, sandbox, { filename: relPath });
  }

  function loadScriptsTogether(relPaths) {
    const joined = relPaths
      .map((relPath) => `// --- ${relPath} ---\n${fs.readFileSync(path.join(PLUGIN_ROOT, relPath), 'utf8')}`)
      .join('\n\n');
    vm.runInNewContext(`(function () {\n${joined}\n})();`, sandbox, { filename: relPaths.join('+') });
  }

  function loadBuiltHtml(relHtmlPath) {
    const html = fs.readFileSync(path.join(PLUGIN_ROOT, relHtmlPath), 'utf8');
    const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
    scripts.forEach((m, idx) => {
      vm.runInNewContext(m[1], sandbox, { filename: `${relHtmlPath}#script-${idx + 1}.js` });
    });
  }

  function emitWindowMessage(data, source = parentWin) {
    for (const fn of winListeners.get('message') || []) {
      fn({ data, source });
    }
  }

  function emitWindowEvent(type, event = {}) {
    const evt = { preventDefault() {}, stopPropagation() {}, target: sandbox.document.body, ...event };
    for (const fn of winListeners.get(type) || []) fn(evt);
  }

  function emitDocumentEvent(type, event = {}) {
    const evt = { preventDefault() {}, stopPropagation() {}, target: sandbox.document.body, ...event };
    for (const entry of docListeners.get(type) || []) entry.fn(evt);
  }

  function getDocumentListeners(type) {
    return (docListeners.get(type) || []).slice();
  }

  return {
    sandbox,
    elements,
    posted,
    parentWin,
    loadScript,
    loadScriptsTogether,
    loadBuiltHtml,
    emitWindowMessage,
    emitWindowEvent,
    emitDocumentEvent,
    getDocumentListeners,
  };
}

function extractTemplateElementSpecs(templateHtml) {
  const tagsById = new Map();
  const attrsById = new Map();
  for (const m of templateHtml.matchAll(/<([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*)>/g)) {
    const tag = m[1].toLowerCase();
    const rawAttrs = m[2] || '';
    const idMatch = rawAttrs.match(/\bid="([^"]+)"/);
    if (!idMatch) continue;
    const id = idMatch[1];
    tagsById.set(id, tag);
    const parsedAttrs = {};
    for (const am of rawAttrs.matchAll(/\b(role|tabindex|aria-[a-z-]+)="([^"]*)"/gi)) {
      parsedAttrs[am[1].toLowerCase()] = am[2];
    }
    attrsById.set(id, parsedAttrs);
  }
  return [...extractTemplateIds(templateHtml)].map((id) => ({
    id,
    tag: tagsById.get(id) || 'div',
    attrs: attrsById.get(id) || {},
  }));
}

export function createPageSandbox(target, { loadScripts = true, strictIds = true } = {}) {
  const templateHtml = fs.readFileSync(path.join(PLUGIN_ROOT, target.template), 'utf8');
  const specs = extractTemplateElementSpecs(templateHtml);
  const env = createBrowserSandbox(specs, { strictIds });
  if (loadScripts) {
    for (const relPath of target.sharedScripts || []) {
      env.loadScript(relPath);
    }
    if (Array.isArray(target.pageScripts) && target.pageScripts.length === 1) {
      env.loadScript(target.pageScripts[0]);
    } else if (Array.isArray(target.pageScripts) && target.pageScripts.length > 1) {
      env.loadScriptsTogether(target.pageScripts);
    }
  }
  return env;
}
