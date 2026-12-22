// Zero-dependency safe expression parser & evaluator for declarative cards.
// Supports arithmetic, comparisons, boolean logic, ternary, and pure math/format helpers without eval/Function.

export const MAX_EXPR_LENGTH = 256;
export const MAX_EXPR_TOKENS = 128;
export const MAX_EXPR_DEPTH = 16;

const FORBIDDEN_IDENTIFIERS = new Set([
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

function toFiniteNumber(val, fallback = 0) {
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

export function cleanNumericPrecision(num) {
  if (typeof num !== 'number' || !Number.isFinite(num)) return 0;
  if (Object.is(num, -0) || Math.abs(num) < 1e-12) return 0;
  const cleaned = Number(num.toPrecision(12));
  return Object.is(cleaned, -0) ? 0 : cleaned;
}

const HELPER_FUNCTIONS = Object.freeze({
  round(x, digits = 0) {
    const n = toFiniteNumber(x, 0);
    const d = Math.max(0, Math.min(6, Math.trunc(toFiniteNumber(digits, 0))));
    if (d === 0) return cleanNumericPrecision(Math.round(n));
    const factor = 10 ** d;
    return cleanNumericPrecision(Math.round((n + Number.EPSILON) * factor) / factor);
  },
  floor(x) {
    return cleanNumericPrecision(Math.floor(toFiniteNumber(x, 0)));
  },
  ceil(x) {
    return cleanNumericPrecision(Math.ceil(toFiniteNumber(x, 0)));
  },
  abs(x) {
    return cleanNumericPrecision(Math.abs(toFiniteNumber(x, 0)));
  },
  min(...args) {
    if (args.length === 0) return 0;
    let best = toFiniteNumber(args[0], 0);
    for (let i = 1; i < args.length; i += 1) {
      const v = toFiniteNumber(args[i], 0);
      if (v < best) best = v;
    }
    return cleanNumericPrecision(best);
  },
  max(...args) {
    if (args.length === 0) return 0;
    let best = toFiniteNumber(args[0], 0);
    for (let i = 1; i < args.length; i += 1) {
      const v = toFiniteNumber(args[i], 0);
      if (v > best) best = v;
    }
    return cleanNumericPrecision(best);
  },
  clamp(x, lo, hi) {
    const v = toFiniteNumber(x, 0);
    const a = toFiniteNumber(lo, 0);
    const b = toFiniteNumber(hi, a);
    const low = Math.min(a, b);
    const high = Math.max(a, b);
    return cleanNumericPrecision(Math.min(high, Math.max(low, v)));
  },
  pow(a, b) {
    const res = toFiniteNumber(a, 0) ** toFiniteNumber(b, 0);
    return Number.isFinite(res) ? cleanNumericPrecision(res) : 0;
  },
  sqrt(x) {
    const v = toFiniteNumber(x, 0);
    return v <= 0 ? 0 : cleanNumericPrecision(Math.sqrt(v));
  },
  fixed(x, digits = 2) {
    const n = cleanNumericPrecision(toFiniteNumber(x, 0));
    const d = Math.max(0, Math.min(6, Math.trunc(toFiniteNumber(digits, 2))));
    return n.toFixed(d);
  },
  pct(part, total, digits = 0) {
    let ratio;
    let d;
    if (total === undefined) {
      ratio = toFiniteNumber(part, 0) * 100;
      d = 0;
    } else {
      const den = toFiniteNumber(total, 0);
      ratio = den === 0 ? 0 : (toFiniteNumber(part, 0) / den) * 100;
      d = Math.max(0, Math.min(4, Math.trunc(toFiniteNumber(digits, 0))));
    }
    const clean = cleanNumericPrecision(ratio);
    return `${d > 0 ? clean.toFixed(d) : Math.round(clean)}%`;
  },
  fmt(x, digits) {
    const n = cleanNumericPrecision(toFiniteNumber(x, 0));
    if (digits !== undefined) {
      const d = Math.max(0, Math.min(6, Math.trunc(toFiniteNumber(digits, 0))));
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

export const ALLOWED_EXPR_FUNCTIONS = Object.freeze(Object.keys(HELPER_FUNCTIONS));

function tokenizeExpression(source) {
  const src = String(source ?? '').trim();
  if (!src) throw new Error('表达式不能为空');
  if (src.length > MAX_EXPR_LENGTH) {
    throw new Error(`表达式过长（上限 ${MAX_EXPR_LENGTH} 字符）`);
  }

  const tokens = [];
  let i = 0;
  const len = src.length;

  const pushTok = (type, value) => {
    if (tokens.length >= MAX_EXPR_TOKENS) {
      throw new Error(`表达式过于复杂（上限 ${MAX_EXPR_TOKENS} 个词法单元）`);
    }
    tokens.push({ type, value });
  };

  while (i < len) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    // Number literal
    if ((ch >= '0' && ch <= '9') || (ch === '.' && src[i + 1] >= '0' && src[i + 1] <= '9')) {
      const start = i;
      let sawDot = false;
      while (i < len) {
        const c = src[i];
        if (c >= '0' && c <= '9') {
          i += 1;
        } else if (c === '.' && !sawDot) {
          sawDot = true;
          i += 1;
        } else {
          break;
        }
      }
      const raw = src.slice(start, i);
      const num = Number(raw);
      if (!Number.isFinite(num)) throw new Error(`无效数字 "${raw}"`);
      pushTok('number', num);
      continue;
    }

    // String literal
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i += 1;
      let val = '';
      let closed = false;
      while (i < len) {
        const c = src[i];
        if (c === '\\' && i + 1 < len) {
          const next = src[i + 1];
          if (next === 'n') val += '\n';
          else if (next === 't') val += '\t';
          else val += next;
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
      if (!closed) throw new Error('字符串字面量未闭合');
      pushTok('string', val);
      continue;
    }

    // Identifier / keyword
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_]/.test(src[i])) i += 1;
      const word = src.slice(start, i);
      if (word === 'true') pushTok('boolean', true);
      else if (word === 'false') pushTok('boolean', false);
      else if (word === 'null') pushTok('null', null);
      else if (FORBIDDEN_IDENTIFIERS.has(word)) {
        throw new Error(`不允许在表达式中访问标识符 "${word}"`);
      } else {
        pushTok('ident', word);
      }
      continue;
    }

    // Multi-char operators
    const three = src.slice(i, i + 3);
    if (three === '===' || three === '!==') {
      pushTok('op', three);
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
      pushTok('op', two);
      i += 2;
      continue;
    }

    if ('+-*/%<>!?:(),'.includes(ch)) {
      pushTok(ch === '(' || ch === ')' || ch === ',' || ch === '?' || ch === ':' ? ch : 'op', ch);
      i += 1;
      continue;
    }

    throw new Error(`表达式包含不支持的字符 "${ch}"`);
  }

  return tokens;
}

export function parseExpression(source) {
  const tokens = tokenizeExpression(source);
  let pos = 0;

  const peek = () => tokens[pos] || null;
  const consume = () => tokens[pos++] || null;

  function guardDepth(depth) {
    if (depth > MAX_EXPR_DEPTH) {
      throw new Error(`表达式嵌套过深（上限 ${MAX_EXPR_DEPTH}）`);
    }
  }

  function parseTernary(depth) {
    guardDepth(depth);
    const cond = parseOr(depth);
    if (peek()?.type === '?') {
      consume();
      const consequent = parseTernary(depth + 1);
      if (peek()?.type !== ':') {
        throw new Error('三元表达式缺少 ":"');
      }
      consume();
      const alternate = parseTernary(depth + 1);
      return { kind: 'ternary', cond, consequent, alternate };
    }
    return cond;
  }

  function parseOr(depth) {
    let left = parseAnd(depth);
    while (peek()?.type === 'op' && peek().value === '||') {
      consume();
      left = { kind: 'logical', op: '||', left, right: parseAnd(depth) };
    }
    return left;
  }

  function parseAnd(depth) {
    let left = parseEquality(depth);
    while (peek()?.type === 'op' && peek().value === '&&') {
      consume();
      left = { kind: 'logical', op: '&&', left, right: parseEquality(depth) };
    }
    return left;
  }

  function parseEquality(depth) {
    let left = parseComparison(depth);
    while (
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
    while (peek()?.type === 'op' && (peek().value === '+' || peek().value === '-')) {
      const op = consume().value;
      left = { kind: 'binary', op, left, right: parseMultiplicative(depth) };
    }
    return left;
  }

  function parseMultiplicative(depth) {
    let left = parseUnary(depth);
    while (
      peek()?.type === 'op' &&
      (peek().value === '*' || peek().value === '/' || peek().value === '%')
    ) {
      const op = consume().value;
      left = { kind: 'binary', op, left, right: parseUnary(depth) };
    }
    return left;
  }

  function parseUnary(depth) {
    guardDepth(depth);
    const tok = peek();
    if (tok?.type === 'op' && (tok.value === '!' || tok.value === '-' || tok.value === '+')) {
      consume();
      return { kind: 'unary', op: tok.value, arg: parseUnary(depth + 1) };
    }
    return parsePrimary(depth);
  }

  function parsePrimary(depth) {
    guardDepth(depth);
    const tok = peek();
    if (!tok) throw new Error('表达式意外结束');

    if (tok.type === 'number' || tok.type === 'string' || tok.type === 'boolean' || tok.type === 'null') {
      consume();
      return { kind: 'literal', value: tok.value };
    }

    if (tok.type === 'ident') {
      consume();
      if (peek()?.type === '(') {
        if (!Object.hasOwn(HELPER_FUNCTIONS, tok.value)) {
          throw new Error(`不支持的函数 "${tok.value}()"`);
        }
        consume(); // '('
        const args = [];
        if (peek()?.type !== ')') {
          while (true) {
            args.push(parseTernary(depth + 1));
            if (peek()?.type === ',') {
              consume();
              continue;
            }
            break;
          }
        }
        if (peek()?.type !== ')') {
          throw new Error(`函数 "${tok.value}()" 缺少右括号 ")"`);
        }
        consume();
        return { kind: 'call', name: tok.value, args };
      }
      return { kind: 'ident', name: tok.value };
    }

    if (tok.type === '(') {
      consume();
      const expr = parseTernary(depth + 1);
      if (peek()?.type !== ')') {
        throw new Error('缺少右括号 ")"');
      }
      consume();
      return expr;
    }

    throw new Error(`表达式存在意外符号 "${tok.value}"`);
  }

  const ast = parseTernary(0);
  if (pos < tokens.length) {
    throw new Error(`表达式末尾存在多余符号 "${tokens[pos].value}"`);
  }
  return ast;
}

export function evaluateAst(node, scope = {}) {
  if (!node) return '';
  switch (node.kind) {
    case 'literal':
      return node.value;
    case 'ident':
      return scope && Object.hasOwn(scope, node.name) ? scope[node.name] : 0;
    case 'unary': {
      const v = evaluateAst(node.arg, scope);
      if (node.op === '!') return !v;
      if (node.op === '-') return cleanNumericPrecision(-toFiniteNumber(v, 0));
      if (node.op === '+') return cleanNumericPrecision(toFiniteNumber(v, 0));
      return v;
    }
    case 'logical': {
      const left = evaluateAst(node.left, scope);
      if (node.op === '&&') return left ? evaluateAst(node.right, scope) : left;
      if (node.op === '||') return left ? left : evaluateAst(node.right, scope);
      return false;
    }
    case 'ternary': {
      return evaluateAst(node.cond, scope)
        ? evaluateAst(node.consequent, scope)
        : evaluateAst(node.alternate, scope);
    }
    case 'binary': {
      const l = evaluateAst(node.left, scope);
      const r = evaluateAst(node.right, scope);
      switch (node.op) {
        case '+':
          if (typeof l === 'string' || typeof r === 'string') {
            return `${l ?? ''}${r ?? ''}`;
          }
          return cleanNumericPrecision(toFiniteNumber(l, 0) + toFiniteNumber(r, 0));
        case '-':
          return cleanNumericPrecision(toFiniteNumber(l, 0) - toFiniteNumber(r, 0));
        case '*':
          return cleanNumericPrecision(toFiniteNumber(l, 0) * toFiniteNumber(r, 0));
        case '/': {
          const den = toFiniteNumber(r, 0);
          return den === 0 ? 0 : cleanNumericPrecision(toFiniteNumber(l, 0) / den);
        }
        case '%': {
          const den = toFiniteNumber(r, 0);
          return den === 0 ? 0 : cleanNumericPrecision(toFiniteNumber(l, 0) % den);
        }
        case '==':
        case '===':
          return l === r;
        case '!=':
        case '!==':
          return l !== r;
        case '<':
          return toFiniteNumber(l, 0) < toFiniteNumber(r, 0);
        case '<=':
          return toFiniteNumber(l, 0) <= toFiniteNumber(r, 0);
        case '>':
          return toFiniteNumber(l, 0) > toFiniteNumber(r, 0);
        case '>=':
          return toFiniteNumber(l, 0) >= toFiniteNumber(r, 0);
        default:
          return 0;
      }
    }
    case 'call': {
      const fn = Object.hasOwn(HELPER_FUNCTIONS, node.name) ? HELPER_FUNCTIONS[node.name] : null;
      if (!fn) return 0;
      if (node.name === 'if') {
        const cond = evaluateAst(node.args[0], scope);
        if (cond) return node.args[1] ? evaluateAst(node.args[1], scope) : '';
        return node.args[2] ? evaluateAst(node.args[2], scope) : '';
      }
      const evaluatedArgs = node.args.map((arg) => evaluateAst(arg, scope));
      return fn(...evaluatedArgs);
    }
    default:
      return '';
  }
}

export function evaluateExpression(source, scope = {}) {
  const ast = parseExpression(source);
  return evaluateAst(ast, scope);
}

export function formatEvaluatedValue(val) {
  if (val === null || val === undefined) return '';
  if (typeof val === 'number') return String(cleanNumericPrecision(val));
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  return String(val);
}

export function parseTemplate(template) {
  const raw = template == null ? '' : String(template);
  const parts = [];
  let i = 0;
  let textBuf = '';
  const flushText = () => {
    if (textBuf) {
      parts.push({ kind: 'text', value: textBuf });
      textBuf = '';
    }
  };

  while (i < raw.length) {
    if (raw[i] === '\\' && raw[i + 1] === '{' && raw[i + 2] === '{') {
      textBuf += '{{';
      i += 3;
      continue;
    }
    if (raw[i] === '{' && raw[i + 1] === '{') {
      const end = raw.indexOf('}}', i + 2);
      if (end !== -1) {
        const exprSrc = raw.slice(i + 2, end).trim();
        const ast = parseExpression(exprSrc);
        flushText();
        parts.push({ kind: 'expr', source: exprSrc, ast });
        i = end + 2;
        continue;
      }
    }
    textBuf += raw[i];
    i += 1;
  }
  flushText();
  return parts;
}

export function renderTemplate(template, scope = {}) {
  const parts = Array.isArray(template) ? template : parseTemplate(template);
  let out = '';
  for (const part of parts) {
    if (part.kind === 'text') out += part.value;
    else out += formatEvaluatedValue(evaluateAst(part.ast, scope));
  }
  return out;
}

export function validateTemplateExpressions(text) {
  if (typeof text !== 'string' || !text.includes('{{')) return { ok: true };
  try {
    parseTemplate(text);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function validateConditionExpression(expr) {
  if (typeof expr !== 'string' || !expr.trim()) return { ok: true };
  try {
    parseExpression(expr);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
