// Browser-side zero-eval expression engine + safe lightweight Markdown DOM renderer.
// Mirrors server/card-expr.mjs semantics so server validation and client rendering always match.

const CARD_EXPR_MAX_LENGTH = 256;
const CARD_EXPR_MAX_TOKENS = 128;
const CARD_EXPR_MAX_DEPTH = 16;

const CARD_FORBIDDEN_IDENTS = new Set([
  '__proto__',
  'prototype',
  'constructor',
  'window',
  'document',
  'globalThis',
  'process',
  'Function',
  'eval',
]);

function cardToFiniteNumber(val, fallback = 0) {
  if (typeof val === 'number') return Number.isFinite(val) ? val : fallback;
  if (typeof val === 'boolean') return val ? 1 : 0;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return fallback;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

function cardCleanNum(num) {
  if (typeof num !== 'number' || !Number.isFinite(num)) return 0;
  if (Object.is(num, -0) || Math.abs(num) < 1e-12) return 0;
  const cleaned = Number(num.toPrecision(12));
  return Object.is(cleaned, -0) ? 0 : cleaned;
}

const CARD_HELPERS = Object.freeze({
  round(x, digits = 0) {
    const n = cardToFiniteNumber(x, 0);
    const d = Math.max(0, Math.min(6, Math.trunc(cardToFiniteNumber(digits, 0))));
    if (d === 0) return cardCleanNum(Math.round(n));
    const factor = 10 ** d;
    return cardCleanNum(Math.round((n + Number.EPSILON) * factor) / factor);
  },
  floor(x) {
    return cardCleanNum(Math.floor(cardToFiniteNumber(x, 0)));
  },
  ceil(x) {
    return cardCleanNum(Math.ceil(cardToFiniteNumber(x, 0)));
  },
  abs(x) {
    return cardCleanNum(Math.abs(cardToFiniteNumber(x, 0)));
  },
  min(...args) {
    if (args.length === 0) return 0;
    let best = cardToFiniteNumber(args[0], 0);
    for (let i = 1; i < args.length; i += 1) {
      const v = cardToFiniteNumber(args[i], 0);
      if (v < best) best = v;
    }
    return cardCleanNum(best);
  },
  max(...args) {
    if (args.length === 0) return 0;
    let best = cardToFiniteNumber(args[0], 0);
    for (let i = 1; i < args.length; i += 1) {
      const v = cardToFiniteNumber(args[i], 0);
      if (v > best) best = v;
    }
    return cardCleanNum(best);
  },
  clamp(x, lo, hi) {
    const v = cardToFiniteNumber(x, 0);
    const a = cardToFiniteNumber(lo, 0);
    const b = cardToFiniteNumber(hi, a);
    const low = Math.min(a, b);
    const high = Math.max(a, b);
    return cardCleanNum(Math.min(high, Math.max(low, v)));
  },
  pow(a, b) {
    const res = cardToFiniteNumber(a, 0) ** cardToFiniteNumber(b, 0);
    return Number.isFinite(res) ? cardCleanNum(res) : 0;
  },
  sqrt(x) {
    const v = cardToFiniteNumber(x, 0);
    return v <= 0 ? 0 : cardCleanNum(Math.sqrt(v));
  },
  fixed(x, digits = 2) {
    const n = cardCleanNum(cardToFiniteNumber(x, 0));
    const d = Math.max(0, Math.min(6, Math.trunc(cardToFiniteNumber(digits, 2))));
    return n.toFixed(d);
  },
  pct(part, total, digits = 0) {
    let ratio;
    let d;
    if (total === undefined) {
      ratio = cardToFiniteNumber(part, 0) * 100;
      d = 0;
    } else {
      const den = cardToFiniteNumber(total, 0);
      ratio = den === 0 ? 0 : (cardToFiniteNumber(part, 0) / den) * 100;
      d = Math.max(0, Math.min(4, Math.trunc(cardToFiniteNumber(digits, 0))));
    }
    const clean = cardCleanNum(ratio);
    return `${d > 0 ? clean.toFixed(d) : Math.round(clean)}%`;
  },
  fmt(x, digits) {
    const n = cardCleanNum(cardToFiniteNumber(x, 0));
    if (digits !== undefined) {
      const d = Math.max(0, Math.min(6, Math.trunc(cardToFiniteNumber(digits, 0))));
      return n.toLocaleString('en-US', {
        minimumFractionDigits: d,
        maximumFractionDigits: d,
      });
    }
    return n.toLocaleString('en-US', { maximumFractionDigits: 6 });
  },
  if(cond, whenTrue, whenFalse = '') {
    return cond ? whenTrue : whenFalse;
  },
});

const exprAstCache = new Map();

function cardTokenize(source) {
  const src = String(source ?? '').trim();
  if (!src || src.length > CARD_EXPR_MAX_LENGTH) return null;
  const tokens = [];
  let i = 0;
  const len = src.length;

  const pushTok = (type, value) => {
    if (tokens.length >= CARD_EXPR_MAX_TOKENS) return false;
    tokens.push({ type, value });
    return true;
  };

  while (i < len) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if ((ch >= '0' && ch <= '9') || (ch === '.' && src[i + 1] >= '0' && src[i + 1] <= '9')) {
      const start = i;
      let sawDot = false;
      while (i < len) {
        const c = src[i];
        if (c >= '0' && c <= '9') i += 1;
        else if (c === '.' && !sawDot) {
          sawDot = true;
          i += 1;
        } else break;
      }
      const num = Number(src.slice(start, i));
      if (!Number.isFinite(num) || !pushTok('number', num)) return null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i += 1;
      let val = '';
      let closed = false;
      while (i < len) {
        const c = src[i];
        if (c === '\\' && i + 1 < len) {
          const next = src[i + 1];
          val += next === 'n' ? '\n' : next === 't' ? '\t' : next;
          i += 2;
          continue;
        }
        if (c === quote) {
          i += 1;
          closed = true;
          break;
        }
        val += c;
        i += 1;
      }
      if (!closed || !pushTok('string', val)) return null;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_]/.test(src[i])) i += 1;
      const word = src.slice(start, i);
      if (word === 'true') {
        if (!pushTok('boolean', true)) return null;
      } else if (word === 'false') {
        if (!pushTok('boolean', false)) return null;
      } else if (word === 'null') {
        if (!pushTok('null', null)) return null;
      } else if (CARD_FORBIDDEN_IDENTS.has(word)) {
        return null;
      } else if (!pushTok('ident', word)) {
        return null;
      }
      continue;
    }
    const three = src.slice(i, i + 3);
    if (three === '===' || three === '!==') {
      if (!pushTok('op', three)) return null;
      i += 3;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (
      two === '==' ||
      two === '!=' ||
      two === '<=' ||
      two === '>=' ||
      two === '&&' ||
      two === '||'
    ) {
      if (!pushTok('op', two)) return null;
      i += 2;
      continue;
    }
    if ('+-*/%<>!?:(),'.includes(ch)) {
      const kind = ch === '(' || ch === ')' || ch === ',' || ch === '?' || ch === ':' ? ch : 'op';
      if (!pushTok(kind, ch)) return null;
      i += 1;
      continue;
    }
    return null;
  }
  return tokens;
}

function cardParseExpr(source) {
  const key = String(source ?? '').trim();
  if (!key) return null;
  if (exprAstCache.has(key)) return exprAstCache.get(key);
  const tokens = cardTokenize(key);
  if (!tokens) {
    exprAstCache.set(key, null);
    return null;
  }
  let pos = 0;
  let failed = false;
  const peek = () => tokens[pos] || null;
  const consume = () => tokens[pos++] || null;

  function parseTernary(depth) {
    if (failed || depth > CARD_EXPR_MAX_DEPTH) {
      failed = true;
      return null;
    }
    const cond = parseOr(depth);
    if (!failed && peek()?.type === '?') {
      consume();
      const consequent = parseTernary(depth + 1);
      if (peek()?.type !== ':') {
        failed = true;
        return null;
      }
      consume();
      const alternate = parseTernary(depth + 1);
      return { kind: 'ternary', cond, consequent, alternate };
    }
    return cond;
  }

  function parseOr(depth) {
    let left = parseAnd(depth);
    while (!failed && peek()?.type === 'op' && peek().value === '||') {
      consume();
      left = { kind: 'logical', op: '||', left, right: parseAnd(depth) };
    }
    return left;
  }

  function parseAnd(depth) {
    let left = parseEquality(depth);
    while (!failed && peek()?.type === 'op' && peek().value === '&&') {
      consume();
      left = { kind: 'logical', op: '&&', left, right: parseEquality(depth) };
    }
    return left;
  }

  function parseEquality(depth) {
    let left = parseComparison(depth);
    while (
      !failed &&
      peek()?.type === 'op' &&
      (peek().value === '==' ||
        peek().value === '!=' ||
        peek().value === '===' ||
        peek().value === '!==')
    ) {
      const op = consume().value;
      left = { kind: 'binary', op, left, right: parseComparison(depth) };
    }
    return left;
  }

  function parseComparison(depth) {
    let left = parseAdditive(depth);
    while (
      !failed &&
      peek()?.type === 'op' &&
      (peek().value === '<' ||
        peek().value === '<=' ||
        peek().value === '>' ||
        peek().value === '>=')
    ) {
      const op = consume().value;
      left = { kind: 'binary', op, left, right: parseAdditive(depth) };
    }
    return left;
  }

  function parseAdditive(depth) {
    let left = parseMultiplicative(depth);
    while (!failed && peek()?.type === 'op' && (peek().value === '+' || peek().value === '-')) {
      const op = consume().value;
      left = { kind: 'binary', op, left, right: parseMultiplicative(depth) };
    }
    return left;
  }

  function parseMultiplicative(depth) {
    let left = parseUnary(depth);
    while (
      !failed &&
      peek()?.type === 'op' &&
      (peek().value === '*' || peek().value === '/' || peek().value === '%')
    ) {
      const op = consume().value;
      left = { kind: 'binary', op, left, right: parseUnary(depth) };
    }
    return left;
  }

  function parseUnary(depth) {
    if (failed || depth > CARD_EXPR_MAX_DEPTH) {
      failed = true;
      return null;
    }
    const tok = peek();
    if (tok?.type === 'op' && (tok.value === '!' || tok.value === '-' || tok.value === '+')) {
      consume();
      return { kind: 'unary', op: tok.value, arg: parseUnary(depth + 1) };
    }
    return parsePrimary(depth);
  }

  function parsePrimary(depth) {
    if (failed || depth > CARD_EXPR_MAX_DEPTH) {
      failed = true;
      return null;
    }
    const tok = peek();
    if (!tok) {
      failed = true;
      return null;
    }
    if (tok.type === 'number' || tok.type === 'string' || tok.type === 'boolean' || tok.type === 'null') {
      consume();
      return { kind: 'literal', value: tok.value };
    }
    if (tok.type === 'ident') {
      consume();
      if (peek()?.type === '(') {
        if (!Object.prototype.hasOwnProperty.call(CARD_HELPERS, tok.value)) {
          failed = true;
          return null;
        }
        consume();
        const args = [];
        if (peek()?.type !== ')') {
          while (!failed) {
            args.push(parseTernary(depth + 1));
            if (peek()?.type === ',') {
              consume();
              continue;
            }
            break;
          }
        }
        if (peek()?.type !== ')') {
          failed = true;
          return null;
        }
        consume();
        return { kind: 'call', name: tok.value, args };
      }
      return { kind: 'ident', name: tok.value };
    }
    if (tok.type === '(') {
      consume();
      const inner = parseTernary(depth + 1);
      if (peek()?.type !== ')') {
        failed = true;
        return null;
      }
      consume();
      return inner;
    }
    failed = true;
    return null;
  }

  const ast = parseTernary(0);
  const valid = !failed && pos === tokens.length ? ast : null;
  if (exprAstCache.size > 400) exprAstCache.clear();
  exprAstCache.set(key, valid);
  return valid;
}

function cardEvalAst(node, scope) {
  if (!node) return '';
  switch (node.kind) {
    case 'literal':
      return node.value;
    case 'ident':
      return scope && Object.prototype.hasOwnProperty.call(scope, node.name) ? scope[node.name] : 0;
    case 'unary': {
      const v = cardEvalAst(node.arg, scope);
      if (node.op === '!') return !v;
      if (node.op === '-') return cardCleanNum(-cardToFiniteNumber(v, 0));
      if (node.op === '+') return cardCleanNum(cardToFiniteNumber(v, 0));
      return v;
    }
    case 'logical': {
      const l = cardEvalAst(node.left, scope);
      if (node.op === '&&') return l ? cardEvalAst(node.right, scope) : l;
      if (node.op === '||') return l ? l : cardEvalAst(node.right, scope);
      return false;
    }
    case 'ternary':
      return cardEvalAst(node.cond, scope)
        ? cardEvalAst(node.consequent, scope)
        : cardEvalAst(node.alternate, scope);
    case 'binary': {
      const l = cardEvalAst(node.left, scope);
      const r = cardEvalAst(node.right, scope);
      switch (node.op) {
        case '+':
          if (typeof l === 'string' || typeof r === 'string') return `${l ?? ''}${r ?? ''}`;
          return cardCleanNum(cardToFiniteNumber(l, 0) + cardToFiniteNumber(r, 0));
        case '-':
          return cardCleanNum(cardToFiniteNumber(l, 0) - cardToFiniteNumber(r, 0));
        case '*':
          return cardCleanNum(cardToFiniteNumber(l, 0) * cardToFiniteNumber(r, 0));
        case '/': {
          const den = cardToFiniteNumber(r, 0);
          return den === 0 ? 0 : cardCleanNum(cardToFiniteNumber(l, 0) / den);
        }
        case '%': {
          const den = cardToFiniteNumber(r, 0);
          return den === 0 ? 0 : cardCleanNum(cardToFiniteNumber(l, 0) % den);
        }
        case '==':
        case '===':
          return l === r;
        case '!=':
        case '!==':
          return l !== r;
        case '<':
          return cardToFiniteNumber(l, 0) < cardToFiniteNumber(r, 0);
        case '<=':
          return cardToFiniteNumber(l, 0) <= cardToFiniteNumber(r, 0);
        case '>':
          return cardToFiniteNumber(l, 0) > cardToFiniteNumber(r, 0);
        case '>=':
          return cardToFiniteNumber(l, 0) >= cardToFiniteNumber(r, 0);
        default:
          return 0;
      }
    }
    case 'call': {
      const fn = Object.prototype.hasOwnProperty.call(CARD_HELPERS, node.name)
        ? CARD_HELPERS[node.name]
        : null;
      if (!fn) return 0;
      if (node.name === 'if') {
        const cond = cardEvalAst(node.args[0], scope);
        if (cond) return node.args[1] ? cardEvalAst(node.args[1], scope) : '';
        return node.args[2] ? cardEvalAst(node.args[2], scope) : '';
      }
      return fn(...node.args.map((arg) => cardEvalAst(arg, scope)));
    }
    default:
      return '';
  }
}

function cardFormatValue(val) {
  if (val === null || val === undefined) return '';
  if (typeof val === 'number') return String(cardCleanNum(val));
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  return String(val);
}

function evalCardCondition(expr, scope) {
  if (!expr) return true;
  const ast = cardParseExpr(expr);
  if (!ast) return true;
  return Boolean(cardEvalAst(ast, scope));
}

function evalCardTemplate(template, scope) {
  const raw = template == null ? '' : String(template);
  if (!raw.includes('{{')) return raw;
  let out = '';
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === '\\' && raw[i + 1] === '{' && raw[i + 2] === '{') {
      out += '{{';
      i += 3;
      continue;
    }
    if (raw[i] === '{' && raw[i + 1] === '{') {
      const end = raw.indexOf('}}', i + 2);
      if (end !== -1) {
        const exprSrc = raw.slice(i + 2, end).trim();
        const ast = cardParseExpr(exprSrc);
        if (ast) {
          out += cardFormatValue(cardEvalAst(ast, scope));
        } else {
          out += raw.slice(i, end + 2);
        }
        i = end + 2;
        continue;
      }
    }
    out += raw[i];
    i += 1;
  }
  return out;
}

function evalCardNumber(rawExpr, scope, fallback = 0) {
  const raw = rawExpr == null ? '' : String(rawExpr).trim();
  if (!raw) return fallback;
  if (raw.startsWith('{{') && raw.endsWith('}}') && raw.indexOf('{{', 2) === -1) {
    const ast = cardParseExpr(raw.slice(2, -2).trim());
    if (ast) return cardToFiniteNumber(cardEvalAst(ast, scope), fallback);
  }
  const rendered = evalCardTemplate(raw, scope);
  return cardToFiniteNumber(rendered, fallback);
}

function isSafeExternalUrl(url) {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  return /^https?:\/\/[^\s]+$/i.test(trimmed);
}

function renderInlineMarkdown(container, text, onOpenLink) {
  const raw = text == null ? '' : String(text);
  const frag = document.createDocumentFragment();
  const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\(([^)]+)\))/g;
  let lastIndex = 0;
  let match;

  while ((match = tokenRe.exec(raw)) !== null) {
    if (match.index > lastIndex) {
      frag.appendChild(document.createTextNode(raw.slice(lastIndex, match.index)));
    }
    const token = match[0];
    if (token.startsWith('`') && token.endsWith('`')) {
      const code = document.createElement('code');
      code.className = 'd-md-code';
      code.textContent = token.slice(1, -1);
      frag.appendChild(code);
    } else if (token.startsWith('**') && token.endsWith('**')) {
      const strong = document.createElement('strong');
      strong.textContent = token.slice(2, -2);
      frag.appendChild(strong);
    } else if (token.startsWith('*') && token.endsWith('*')) {
      const em = document.createElement('em');
      em.textContent = token.slice(1, -1);
      frag.appendChild(em);
    } else if (token.startsWith('[')) {
      const closeBracket = token.indexOf('](');
      const label = token.slice(1, closeBracket);
      const href = (match[2] || '').trim();
      if (isSafeExternalUrl(href)) {
        const a = document.createElement('a');
        a.className = 'd-md-link';
        a.href = href;
        a.textContent = label;
        a.rel = 'noopener noreferrer';
        a.addEventListener('click', (e) => {
          e.preventDefault();
          if (typeof onOpenLink === 'function') onOpenLink(href);
        });
        frag.appendChild(a);
      } else {
        frag.appendChild(document.createTextNode(label));
      }
    }
    lastIndex = tokenRe.lastIndex;
  }

  if (lastIndex < raw.length) {
    frag.appendChild(document.createTextNode(raw.slice(lastIndex)));
  }
  container.replaceChildren(frag);
}

function renderLightMarkdown(container, markdownText, onOpenLink) {
  const lines = String(markdownText ?? '').replace(/\r\n/g, '\n').split('\n');
  const frag = document.createDocumentFragment();
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    const hMatch = /^#{1,4}\s+(.+)$/.exec(trimmed);
    if (hMatch) {
      const h = document.createElement('div');
      h.className = 'd-md-h';
      renderInlineMarkdown(h, hMatch[1], onOpenLink);
      frag.appendChild(h);
      i += 1;
      continue;
    }

    if (trimmed.startsWith('>')) {
      const quoteLines = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      const bq = document.createElement('blockquote');
      bq.className = 'd-md-quote';
      renderInlineMarkdown(bq, quoteLines.join(' '), onOpenLink);
      frag.appendChild(bq);
      continue;
    }

    if (/^[-*•]\s+/.test(trimmed)) {
      const ul = document.createElement('ul');
      ul.className = 'd-md-list';
      while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
        const li = document.createElement('li');
        renderInlineMarkdown(li, lines[i].trim().replace(/^[-*•]\s+/, ''), onOpenLink);
        ul.appendChild(li);
        i += 1;
      }
      frag.appendChild(ul);
      continue;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      const ol = document.createElement('ol');
      ol.className = 'd-md-list';
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        const li = document.createElement('li');
        renderInlineMarkdown(li, lines[i].trim().replace(/^\d+\.\s+/, ''), onOpenLink);
        ol.appendChild(li);
        i += 1;
      }
      frag.appendChild(ol);
      continue;
    }

    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^#{1,4}\s+/.test(lines[i].trim()) &&
      !lines[i].trim().startsWith('>') &&
      !/^[-*•]\s+/.test(lines[i].trim()) &&
      !/^\d+\.\s+/.test(lines[i].trim())
    ) {
      paraLines.push(lines[i].trim());
      i += 1;
    }
    const p = document.createElement('p');
    p.className = 'd-md-p';
    renderInlineMarkdown(p, paraLines.join(' '), onOpenLink);
    frag.appendChild(p);
  }

  container.replaceChildren(frag);
}
