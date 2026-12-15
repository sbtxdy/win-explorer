import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { extractTemplateIds } from '../../scripts/build-ui.mjs';
import { PLUGIN_ROOT } from '../../server/paths.mjs';
import { TOOLS } from '../../server/tools/index.mjs';

const TOOL_SCHEMA_MAP = new Map(TOOLS.map((tool) => [tool.name, tool.inputSchema || {}]));

function validateValueAgainstSchema(val, schema, pathLabel, errors) {
  if (!schema || typeof schema !== 'object') return;
  const expectedType = schema.type;
  if (expectedType) {
    const types = Array.isArray(expectedType) ? expectedType : [expectedType];
    const matchesType = types.some((t) => {
      if (t === 'string') return typeof val === 'string';
      if (t === 'boolean') return typeof val === 'boolean';
      if (t === 'number') return typeof val === 'number' && Number.isFinite(val);
      if (t === 'integer') return typeof val === 'number' && Number.isInteger(val);
      if (t === 'array') return Array.isArray(val);
      if (t === 'object') return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
      if (t === 'null') return val === null;
      return true;
    });
    if (!matchesType) {
      errors.push(`${pathLabel}: expected ${types.join('|')}, got ${val === null ? 'null' : Array.isArray(val) ? 'array' : typeof val}`);
      return;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(val)) {
    errors.push(`${pathLabel}: value ${JSON.stringify(val)} not in enum [${schema.enum.map((v) => JSON.stringify(v)).join(', ')}]`);
  }
  if (typeof val === 'number') {
    if (typeof schema.minimum === 'number' && val < schema.minimum) {
      errors.push(`${pathLabel}: ${val} < minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && val > schema.maximum) {
      errors.push(`${pathLabel}: ${val} > maximum ${schema.maximum}`);
    }
  }
  if (Array.isArray(val) && schema.items) {
    for (let i = 0; i < val.length; i += 1) {
      validateValueAgainstSchema(val[i], schema.items, `${pathLabel}[${i}]`, errors);
    }
  }
  if (val && typeof val === 'object' && !Array.isArray(val) && schema.properties) {
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (val[reqKey] === undefined) {
          errors.push(`${pathLabel}.${reqKey}: required property missing`);
        }
      }
    }
    for (const [k, v] of Object.entries(val)) {
      if (v === undefined) continue;
      if (Object.prototype.hasOwnProperty.call(schema.properties, k)) {
        validateValueAgainstSchema(v, schema.properties[k], `${pathLabel}.${k}`, errors);
      } else if (schema.additionalProperties === false) {
        errors.push(`${pathLabel}.${k}: unexpected property`);
      }
    }
  }
}

export function validateToolCallAgainstSchema(toolName, args = {}) {
  const errors = [];
  if (typeof toolName !== 'string' || !TOOL_SCHEMA_MAP.has(toolName)) {
    errors.push(`Unknown MCP tool "${String(toolName)}"`);
    return { ok: false, errors };
  }
  const schema = TOOL_SCHEMA_MAP.get(toolName);
  const payload = args === undefined ? {} : args;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    errors.push(`${toolName}: arguments must be an object`);
    return { ok: false, errors };
  }
  const strictSchema = schema.properties && schema.additionalProperties === undefined
    ? { ...schema, additionalProperties: false }
    : schema;
  validateValueAgainstSchema(payload, strictSchema, toolName, errors);
  return { ok: errors.length === 0, errors };
}

function splitSelectorList(selector) {
  const parts = [];
  let cur = '';
  let bracketDepth = 0;
  let parenDepth = 0;
  let quote = '';
  for (let i = 0; i < selector.length; i += 1) {
    const ch = selector[i];
    if (quote) {
      cur += ch;
      if (ch === quote && selector[i - 1] !== '\\') quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '[') bracketDepth += 1;
    else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;
    else if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
    if (ch === ',' && bracketDepth === 0 && parenDepth === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function readElementAttr(el, attrName) {
  const lower = attrName.toLowerCase();
  if (lower === 'id') return el.id ? el.id : null;
  if (lower === 'class') return el.className ? el.className : null;
  if (lower === 'type') return el.type ? el.type : el.getAttribute('type');
  if (lower === 'disabled') return el.disabled ? '' : el.getAttribute('disabled');
  if (lower === 'open') return el.open ? '' : el.getAttribute('open');
  if (lower === 'checked') return el.checked ? '' : el.getAttribute('checked');
  if (lower === 'title') return el.title ? el.title : el.getAttribute('title');
  if (lower === 'value') return el.getAttribute('value') !== null ? el.getAttribute('value') : el.value;
  if (lower.startsWith('data-')) {
    const camel = lower.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (el.dataset && Object.prototype.hasOwnProperty.call(el.dataset, camel) && el.dataset[camel] !== undefined) {
      return String(el.dataset[camel]);
    }
    return el.getAttribute(lower);
  }
  return el.getAttribute(attrName) ?? el.getAttribute(lower);
}

function matchesSimpleSelector(el, token) {
  if (!el || !el.tagName || !token) return false;
  let rest = token.trim();
  if (!rest) return false;
  if (rest === '*') return true;

  const notSelectors = [];
  rest = rest.replace(/:not\(([^)]+)\)/g, (_, inner) => {
    notSelectors.push(inner.trim());
    return '';
  });
  for (const neg of notSelectors) {
    if (matchesSelectorList(el, neg)) return false;
  }

  if (rest.includes(':popover-open')) {
    if (!POPOVER_OPEN_ELEMENTS.has(el)) return false;
    rest = rest.replace(/:popover-open/g, '');
    if (!rest) return true;
  }

  const attrMatches = [...rest.matchAll(/\[([^=\]]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g)];
  rest = rest.replace(/\[[^\]]+\]/g, '');

  for (const [, rawName, dq, sq, bare] of attrMatches) {
    const attrName = rawName.trim();
    const expected = dq !== undefined ? dq : (sq !== undefined ? sq : bare);
    const actual = readElementAttr(el, attrName);
    if (expected === undefined) {
      if (actual === null || actual === undefined) return false;
    } else if (actual === null || actual === undefined || String(actual) !== expected) {
      return false;
    }
  }

  const parts = rest.split(/(?=[.#])/).filter(Boolean);
  for (const part of parts) {
    if (part === '*') continue;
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

function tokenizeCombinatorChain(selector) {
  const steps = [];
  let i = 0;
  const len = selector.length;
  let pendingCombinator = null;
  while (i < len) {
    while (i < len && /\s/.test(selector[i])) {
      if (steps.length > 0 && pendingCombinator === null) pendingCombinator = ' ';
      i += 1;
    }
    if (i >= len) break;
    if (selector[i] === '>') {
      pendingCombinator = '>';
      i += 1;
      continue;
    }
    let token = '';
    let bracketDepth = 0;
    let parenDepth = 0;
    let quote = '';
    while (i < len) {
      const ch = selector[i];
      if (quote) {
        token += ch;
        if (ch === quote && selector[i - 1] !== '\\') quote = '';
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        token += ch;
        i += 1;
        continue;
      }
      if (ch === '[') bracketDepth += 1;
      else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;
      else if (ch === '(') parenDepth += 1;
      else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
      else if (bracketDepth === 0 && parenDepth === 0 && (/\s/.test(ch) || ch === '>')) {
        break;
      }
      token += ch;
      i += 1;
    }
    if (token) {
      steps.push({ combinator: pendingCombinator, simple: token });
      pendingCombinator = null;
    }
  }
  return steps;
}

function matchesCombinatorSteps(el, steps, idx) {
  if (!el || idx < 0) return false;
  if (!matchesSimpleSelector(el, steps[idx].simple)) return false;
  if (idx === 0) return true;
  const combinator = steps[idx].combinator;
  if (combinator === '>') {
    return matchesCombinatorSteps(el.parentElement, steps, idx - 1);
  }
  let cur = el.parentElement;
  while (cur) {
    if (matchesCombinatorSteps(cur, steps, idx - 1)) return true;
    cur = cur.parentElement;
  }
  return false;
}

function matchesSelectorChain(el, selector) {
  const steps = tokenizeCombinatorChain(selector.trim());
  if (steps.length === 0) return false;
  return matchesCombinatorSteps(el, steps, steps.length - 1);
}

function matchesSelectorList(el, selector) {
  if (!el || typeof selector !== 'string' || !selector.trim()) return false;
  const groups = splitSelectorList(selector);
  return groups.some((group) => matchesSelectorChain(el, group));
}

const NON_BUBBLING_EVENTS = new Set([
  'focus',
  'blur',
  'mouseenter',
  'mouseleave',
  'pointerenter',
  'pointerleave',
  'load',
  'error',
  'scroll',
  'close',
  'cancel',
  'toggle',
  'beforetoggle',
]);

const ELEMENT_LISTENERS = new WeakMap();
const POPOVER_OPEN_ELEMENTS = new WeakSet();

export function makeFakeElement(tag = 'div', id = '', focusControl = null) {
  const hooks = typeof focusControl === 'function' ? { onFocus: focusControl } : focusControl || {};
  const listeners = new Map();
  const attrs = new Map();
  const children = [];
  const classSet = new Set();
  let disabled = false;
  let inert = false;
  let value = '';
  let hasExplicitValue = false;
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
  const styleProps = new Map();
  const style = {
    get display() {
      return display;
    },
    set display(val) {
      display = String(val ?? '');
      styleProps.set('display', display);
      if (display.trim().toLowerCase() === 'none') {
        hooks.onBlurSubtree?.(el);
      }
    },
    setProperty(name, val) {
      const key = String(name);
      const strVal = String(val ?? '');
      styleProps.set(key, strVal);
      if (key === 'display') {
        style.display = strVal;
      } else if (!key.startsWith('--')) {
        const camel = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        style[camel] = strVal;
      }
    },
    getPropertyValue(name) {
      const key = String(name);
      if (key === 'display') return display;
      if (styleProps.has(key)) return styleProps.get(key);
      if (!key.startsWith('--')) {
        const camel = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        if (style[camel] !== undefined) return String(style[camel]);
      }
      return '';
    },
    removeProperty(name) {
      const key = String(name);
      const prev = style.getPropertyValue(key);
      styleProps.delete(key);
      if (key === 'display') {
        style.display = '';
      } else if (!key.startsWith('--')) {
        const camel = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        delete style[camel];
      }
      return prev;
    },
  };
  const detachFromOldParent = (node) => {
    if (!node) return;
    const oldParent = node.parentElement || node.parentNode || null;
    if (oldParent && Array.isArray(oldParent.children)) {
      const oldIdx = oldParent.children.indexOf(node);
      if (oldIdx >= 0) oldParent.children.splice(oldIdx, 1);
    }
    node.parentElement = null;
  };
  const attachTree = (node, connected) => {
    if (!node) return;
    node.isConnected = connected;
    for (const g of node.children || []) attachTree(g, connected);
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
    placeholder: '',
    checked: false,
    indeterminate: false,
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
    get parentNode() {
      return el.parentElement;
    },
    set parentNode(val) {
      el.parentElement = val;
    },
    children,
    get firstElementChild() {
      for (let i = 0; i < children.length; i += 1) {
        if (children[i] && children[i].tagName) return children[i];
      }
      return null;
    },
    get lastElementChild() {
      for (let i = children.length - 1; i >= 0; i -= 1) {
        if (children[i] && children[i].tagName) return children[i];
      }
      return null;
    },
    get value() {
      if (!hasExplicitValue && el.tagName === 'SELECT') {
        const firstOpt = children.find((ch) => ch.tagName === 'OPTION');
        if (firstOpt) return firstOpt.value || firstOpt.getAttribute('value') || firstOpt.textContent || '';
      }
      return value;
    },
    set value(val) {
      hasExplicitValue = true;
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
    get popover() {
      return el.getAttribute('popover');
    },
    set popover(val) {
      if (val === null || val === undefined) el.removeAttribute('popover');
      else el.setAttribute('popover', String(val));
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
        const list = child.children.splice(0);
        for (const ch of list) {
          detachFromOldParent(ch);
          ch.parentElement = el;
          attachTree(ch, el.isConnected);
          children.push(ch);
        }
      } else if (child) {
        detachFromOldParent(child);
        child.parentElement = el;
        attachTree(child, el.isConnected);
        children.push(child);
      }
      return child;
    },
    insertBefore(node, refNode = null) {
      const insertSingle = (item) => {
        if (!item || item === refNode) return;
        detachFromOldParent(item);
        item.parentElement = el;
        attachTree(item, el.isConnected);
        if (refNode !== null && refNode !== undefined) {
          const refIdx = children.indexOf(refNode);
          if (refIdx >= 0) {
            children.splice(refIdx, 0, item);
            return;
          }
        }
        children.push(item);
      };
      if (node && node._isFragment) {
        const list = node.children.splice(0);
        for (const ch of list) insertSingle(ch);
      } else if (node) {
        insertSingle(node);
      }
      return node;
    },
    moveBefore(node, refNode = null) {
      if (!node || node === refNode) return;
      detachFromOldParent(node);
      node.parentElement = el;
      attachTree(node, el.isConnected);
      if (refNode !== null && refNode !== undefined) {
        const refIdx = children.indexOf(refNode);
        if (refIdx >= 0) {
          children.splice(refIdx, 0, node);
          return;
        }
      }
      children.push(node);
    },
    setAttribute(name, val) {
      const key = String(name);
      const lower = key.toLowerCase();
      const strVal = String(val);
      attrs.set(key, strVal);
      if (lower !== key) attrs.set(lower, strVal);
      if (lower === 'tabindex') {
        tabIndexVal = Number(strVal);
      } else if (lower === 'class') {
        el.className = strVal;
      } else if (lower === 'type') {
        el.type = strVal;
      } else if (lower === 'title') {
        el.title = strVal;
      } else if (lower === 'placeholder') {
        el.placeholder = strVal;
      } else if (lower === 'disabled') {
        el.disabled = true;
      } else if (lower === 'checked') {
        el.checked = true;
      } else if (lower === 'value') {
        el.value = strVal;
      } else if (lower.startsWith('data-')) {
        const camel = lower.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        el.dataset[camel] = strVal;
      }
    },
    getAttribute(name) {
      const key = String(name);
      if (attrs.has(key)) return attrs.get(key);
      const lower = key.toLowerCase();
      return attrs.has(lower) ? attrs.get(lower) : null;
    },
    removeAttribute(name) {
      const key = String(name);
      const lower = key.toLowerCase();
      attrs.delete(key);
      attrs.delete(lower);
      if (lower === 'disabled') el.disabled = false;
      else if (lower === 'checked') el.checked = false;
      else if (lower === 'popover') POPOVER_OPEN_ELEMENTS.delete(el);
      else if (lower.startsWith('data-')) {
        const camel = lower.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        delete el.dataset[camel];
      }
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      if (!listeners.has(type)) return;
      listeners.set(type, listeners.get(type).filter((handler) => handler !== fn));
    },
    dispatch(type, event = {}) {
      const shouldBubble = event.bubbles !== undefined
        ? Boolean(event.bubbles)
        : !NON_BUBBLING_EVENTS.has(type);
      const userStopPropagation = typeof event.stopPropagation === 'function'
        ? event.stopPropagation
        : null;
      const userStopImmediatePropagation = typeof event.stopImmediatePropagation === 'function'
        ? event.stopImmediatePropagation
        : null;
      let stopped = false;
      let immediateStopped = false;
      const evt = {
        preventDefault() {},
        ...event,
        type,
        bubbles: shouldBubble,
        target: event.target ?? el,
        currentTarget: el,
        stopPropagation() {
          stopped = true;
          if (userStopPropagation) userStopPropagation.call(this);
        },
        stopImmediatePropagation() {
          stopped = true;
          immediateStopped = true;
          if (userStopImmediatePropagation) userStopImmediatePropagation.call(this);
        },
      };

      const path = [el];
      if (shouldBubble) {
        let cur = el.parentElement;
        while (cur) {
          path.push(cur);
          cur = cur.parentElement;
        }
      }

      for (const cur of path) {
        evt.currentTarget = cur;
        const curListeners = ELEMENT_LISTENERS.get(cur)?.get(type);
        if (curListeners && curListeners.length > 0) {
          for (const fn of curListeners.slice()) {
            fn(evt);
            if (immediateStopped) break;
          }
        }
        if (stopped) break;
      }
    },
    dispatchEvent(event) {
      if (!event || !event.type) return true;
      this.dispatch(event.type, event);
      return true;
    },
    click() {
      this.dispatch('click');
    },
    showPopover() {
      if (el.getAttribute('popover') === null) {
        throw new Error('Element does not have a popover attribute');
      }
      if (POPOVER_OPEN_ELEMENTS.has(el)) return;
      POPOVER_OPEN_ELEMENTS.add(el);
      el.dispatch('toggle', { oldState: 'closed', newState: 'open', bubbles: false });
    },
    hidePopover() {
      if (el.getAttribute('popover') === null) {
        throw new Error('Element does not have a popover attribute');
      }
      if (!POPOVER_OPEN_ELEMENTS.has(el)) return;
      POPOVER_OPEN_ELEMENTS.delete(el);
      el.dispatch('toggle', { oldState: 'open', newState: 'closed', bubbles: false });
    },
    togglePopover(force) {
      if (el.getAttribute('popover') === null) {
        throw new Error('Element does not have a popover attribute');
      }
      const shouldOpen = force === undefined ? !POPOVER_OPEN_ELEMENTS.has(el) : Boolean(force);
      if (shouldOpen) {
        el.showPopover();
        return true;
      }
      el.hidePopover();
      return false;
    },
    matches(selector) {
      return matchesSelectorList(this, selector);
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
    querySelectorAll(selector) {
      const matches = [];
      const visit = (node) => {
        for (const ch of node.children || []) {
          if (matchesSelectorList(ch, selector)) matches.push(ch);
          visit(ch);
        }
      };
      visit(this);
      return matches;
    },
    closest(selector) {
      let cur = this;
      while (cur) {
        if (matchesSelectorList(cur, selector)) return cur;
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
      POPOVER_OPEN_ELEMENTS.delete(el);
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
          for (const ch of node.children.splice(0)) flat.push(ch);
        } else if (node !== undefined && node !== null) {
          flat.push(node);
        }
      }
      for (const ch of flat) {
        if (ch !== el) detachFromOldParent(ch);
        ch.parentElement = parent;
        attachTree(ch, parent.isConnected);
      }
      const curIdx = parent.children.indexOf(el);
      if (curIdx < 0) return;
      parent.children.splice(curIdx, 1, ...flat);
      el.parentElement = null;
      POPOVER_OPEN_ELEMENTS.delete(el);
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
  ELEMENT_LISTENERS.set(el, listeners);
  return el;
}

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseRawAttributes(rawAttrs) {
  const attrs = [];
  const re = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(rawAttrs))) {
    const name = m[1];
    const value = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : ''));
    attrs.push([name, decodeHtmlEntities(value)]);
  }
  return attrs;
}

function applyParsedAttributes(el, rawAttrs) {
  for (const [name, value] of parseRawAttributes(rawAttrs)) {
    const lower = name.toLowerCase();
    if (lower === 'id') {
      el.id = value;
      el.setAttribute('id', value);
    } else if (lower === 'style') {
      el.setAttribute('style', value);
      for (const decl of value.split(';')) {
        const colon = decl.indexOf(':');
        if (colon === -1) continue;
        const prop = decl.slice(0, colon).trim().toLowerCase();
        const propVal = decl.slice(colon + 1).trim();
        if (prop === 'display') {
          el.style.display = propVal;
        } else if (prop) {
          const camel = prop.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          el.style[camel] = propVal;
        }
      }
    } else {
      el.setAttribute(name, value);
    }
  }
}

function populateTemplateDom(templateHtml, bodyEl, elements, focusControl) {
  const bodyMatch = templateHtml.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  let bodyContent = bodyMatch ? bodyMatch[1] : templateHtml;
  bodyContent = bodyContent
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');

  const stack = [bodyEl];
  const tokenRe = /<(\/)?([a-zA-Z][a-zA-Z0-9-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*?)(\/)?>|([^<]+)/g;
  let m;
  while ((m = tokenRe.exec(bodyContent))) {
    if (m[5] !== undefined) {
      const text = decodeHtmlEntities(m[5]);
      if (text.trim()) {
        const current = stack[stack.length - 1];
        if (current && current !== bodyEl && current.children.length === 0) {
          current.textContent = (current.textContent || '') + text.trim();
        }
      }
      continue;
    }
    const isClose = Boolean(m[1]);
    const tag = m[2].toLowerCase();
    const rawAttrs = m[3] || '';
    const isSelfClose = Boolean(m[4]) || VOID_TAGS.has(tag);

    if (isClose) {
      for (let i = stack.length - 1; i >= 1; i -= 1) {
        if (stack[i].tagName === tag.toUpperCase()) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const parent = stack[stack.length - 1] || bodyEl;
    const node = makeFakeElement(tag, '', focusControl);
    applyParsedAttributes(node, rawAttrs);
    parent.appendChild(node);
    if (node.id) {
      elements.set(node.id, node);
    }
    if (!isSelfClose) {
      stack.push(node);
    }
  }

  for (const id of extractTemplateIds(templateHtml)) {
    if (!elements.has(id)) {
      const fallback = makeFakeElement('div', id, focusControl);
      bodyEl.appendChild(fallback);
      elements.set(id, fallback);
    }
  }
}

export function createBrowserSandbox(
  elementIds = [],
  { strictIds = false, templateHtml = null, validateToolCalls = false } = {}
) {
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
      if (activeElement && typeof container?.contains === 'function' && container.contains(activeElement)) {
        activeElement = bodyEl;
      }
    },
    isActiveInside(container) {
      return Boolean(activeElement && typeof container?.contains === 'function' && container.contains(activeElement));
    },
    resetFocus() {
      activeElement = bodyEl;
    },
  };
  bodyEl = makeFakeElement('body', '', focusControl);

  const elements = new Map();
  if (typeof templateHtml === 'string' && templateHtml.length > 0) {
    populateTemplateDom(templateHtml, bodyEl, elements, focusControl);
  } else {
    for (const spec of elementIds) {
      if (typeof spec === 'string') {
        const fake = makeFakeElement('div', spec, focusControl);
        bodyEl.appendChild(fake);
        elements.set(spec, fake);
      } else if (spec && spec.id) {
        const fake = makeFakeElement(spec.tag || 'div', spec.id, focusControl);
        if (spec.attrs) {
          for (const [k, v] of Object.entries(spec.attrs)) {
            fake.setAttribute(k, v);
          }
        }
        bodyEl.appendChild(fake);
        elements.set(spec.id, fake);
      }
    }
  }

  const winListeners = new Map();
  const docListeners = new Map();
  const posted = [];
  const toolCallSchemaErrors = [];
  const parentWin = {
    postMessage(payload) {
      if (validateToolCalls && payload && payload.method === 'tools/call') {
        const check = validateToolCallAgainstSchema(payload.params?.name, payload.params?.arguments);
        if (!check.ok) {
          toolCallSchemaErrors.push({ payload, errors: check.errors });
          throw new Error(`Invalid outbound MCP tools/call: ${check.errors.join('; ')}`);
        }
      }
      posted.push(payload);
    },
  };

  const docEl = makeFakeElement('html', '', focusControl);
  docEl.appendChild(bodyEl);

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
          const fake = makeFakeElement('div', id, focusControl);
          bodyEl.appendChild(fake);
          elements.set(id, fake);
        }
        return elements.get(id);
      },
      querySelector: (selector) => bodyEl.querySelector(selector),
      querySelectorAll: (selector) => bodyEl.querySelectorAll(selector),
      createElement: (tag) => makeFakeElement(tag, '', focusControl),
      createTextNode: (text) => ({
        nodeType: 3,
        textContent: String(text ?? ''),
        parentElement: null,
        get parentNode() {
          return this.parentElement;
        },
        set parentNode(val) {
          this.parentElement = val;
        },
        isConnected: false,
        children: [],
      }),
      createDocumentFragment: () => ({ _isFragment: true, children: [], appendChild(c) { this.children.push(c); } }),
      addEventListener(type, fn, options) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        const capture = Boolean(typeof options === 'boolean' ? options : options?.capture);
        docListeners.get(type).push({ fn, capture });
      },
      removeEventListener(type, fn, options) {
        if (!docListeners.has(type)) return;
        const capture = Boolean(typeof options === 'boolean' ? options : options?.capture);
        docListeners.set(
          type,
          docListeners.get(type).filter((entry) => !(entry.fn === fn && entry.capture === capture))
        );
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
    for (const fn of (winListeners.get('message') || []).slice()) {
      fn({ data, source });
    }
  }

  function emitWindowEvent(type, event = {}) {
    const evt = { preventDefault() {}, stopPropagation() {}, target: sandbox.document.body, ...event };
    for (const fn of (winListeners.get(type) || []).slice()) fn(evt);
  }

  function emitDocumentEvent(type, event = {}) {
    const evt = { preventDefault() {}, stopPropagation() {}, target: sandbox.document.body, ...event };
    for (const entry of (docListeners.get(type) || []).slice()) entry.fn(evt);
  }

  function getDocumentListeners(type) {
    return (docListeners.get(type) || []).slice();
  }

  return {
    sandbox,
    elements,
    posted,
    toolCallSchemaErrors,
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

export function createPageSandbox(target, { loadScripts = true, strictIds = true, validateToolCalls = true } = {}) {
  const templateHtml = fs.readFileSync(path.join(PLUGIN_ROOT, target.template), 'utf8');
  const env = createBrowserSandbox([], { strictIds, templateHtml, validateToolCalls });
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

export function installIntersectionObserver(env) {
  const instances = [];
  class MockIntersectionObserver {
    constructor(callback, options = {}) {
      this.callback = callback;
      this.options = options;
      this.observed = new Set();
      this.disconnected = false;
      instances.push(this);
    }
    observe(target) {
      if (this.disconnected || !target) return;
      this.observed.add(target);
    }
    unobserve(target) {
      this.observed.delete(target);
    }
    disconnect() {
      this.disconnected = true;
      this.observed.clear();
    }
    takeRecords() {
      return [];
    }
  }
  const prevGlobal = env.sandbox.IntersectionObserver;
  const prevWin = env.sandbox.window.IntersectionObserver;
  env.sandbox.IntersectionObserver = MockIntersectionObserver;
  env.sandbox.window.IntersectionObserver = MockIntersectionObserver;
  return {
    instances,
    trigger(targets, isIntersecting = true) {
      const targetList = Array.isArray(targets) ? targets : [targets];
      for (const inst of instances.slice()) {
        if (inst.disconnected) continue;
        const entries = [];
        for (const target of targetList) {
          if (inst.observed.has(target)) {
            entries.push({ target, isIntersecting, intersectionRatio: isIntersecting ? 1 : 0 });
          }
        }
        if (entries.length > 0) inst.callback(entries, inst);
      }
    },
    triggerAll(isIntersecting = true) {
      for (const inst of instances.slice()) {
        if (inst.disconnected || inst.observed.size === 0) continue;
        const entries = [...inst.observed].map((target) => ({
          target,
          isIntersecting,
          intersectionRatio: isIntersecting ? 1 : 0,
        }));
        inst.callback(entries, inst);
      }
    },
    restore() {
      env.sandbox.IntersectionObserver = prevGlobal;
      env.sandbox.window.IntersectionObserver = prevWin;
    },
  };
}

export function installResizeObserver(env) {
  const instances = [];
  class MockResizeObserver {
    constructor(callback) {
      this.callback = callback;
      this.observed = new Set();
      this.disconnected = false;
      instances.push(this);
    }
    observe(target) {
      if (this.disconnected || !target) return;
      this.observed.add(target);
    }
    unobserve(target) {
      this.observed.delete(target);
    }
    disconnect() {
      this.disconnected = true;
      this.observed.clear();
    }
  }
  const prevGlobal = env.sandbox.ResizeObserver;
  const prevWin = env.sandbox.window.ResizeObserver;
  env.sandbox.ResizeObserver = MockResizeObserver;
  env.sandbox.window.ResizeObserver = MockResizeObserver;
  return {
    instances,
    trigger(target = null) {
      for (const inst of instances.slice()) {
        if (inst.disconnected) continue;
        if (target && !inst.observed.has(target)) continue;
        const targets = target ? [target] : [...inst.observed];
        if (!targets.length) continue;
        const entries = targets.map((t) => ({
          target: t,
          contentRect: { width: t.clientWidth || 0, height: t.clientHeight || 0 },
        }));
        inst.callback(entries, inst);
      }
    },
    restore() {
      env.sandbox.ResizeObserver = prevGlobal;
      env.sandbox.window.ResizeObserver = prevWin;
    },
  };
}
