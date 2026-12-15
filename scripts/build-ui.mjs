#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { TOOLS } from '../server/tools/index.mjs';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const GENERATED_BANNER = '<!-- GENERATED FILE: DO NOT EDIT. Edit ui/ and run "npm run build". -->';

const SHARED_SCRIPTS_BASE = [
  'ui/shared/motion.js',
  'ui/shared/rpc.js',
  'ui/shared/actions.js',
  'ui/shared/context-menu.js',
  'ui/shared/item-ui.js',
];

const SHARED_SCRIPTS_WITH_ZOOM = [
  ...SHARED_SCRIPTS_BASE,
  'ui/shared/zoom-pan.js',
];

export const TARGETS = [
  {
    name: 'inline',
    outPath: 'dist/inline.html',
    template: 'ui/inline/template.html',
    sharedCss: ['ui/shared/theme.css'],
    pageCss: 'ui/inline/inline.css',
    sharedScripts: SHARED_SCRIPTS_BASE,
    pageScripts: [
      'ui/inline/state.js',
      'ui/inline/render.js',
      'ui/inline/events.js',
    ],
  },
  {
    name: 'browser',
    outPath: 'dist/app.html',
    template: 'ui/browser/template.html',
    sharedCss: ['ui/shared/theme.css', 'ui/shared/zoom-pan.css'],
    pageCss: 'ui/browser/browser.css',
    sharedScripts: SHARED_SCRIPTS_WITH_ZOOM,
    pageScripts: [
      'ui/browser/state.js',
      'ui/browser/quick-look-shared.js',
      'ui/browser/doc-preview.js',
      'ui/browser/render.js',
      'ui/browser/events.js',
    ],
  },
  {
    name: 'question',
    outPath: 'dist/question.html',
    template: 'ui/question/template.html',
    sharedCss: ['ui/shared/theme.css', 'ui/shared/zoom-pan.css'],
    pageCss: 'ui/question/question.css',
    sharedScripts: SHARED_SCRIPTS_WITH_ZOOM,
    pageScripts: [
      'ui/question/state.js',
      'ui/question/render.js',
      'ui/question/events.js',
    ],
  },
];

function toPathList(value) {
  if (!value) return [];
  return Array.isArray(value) ? value.filter(Boolean) : [value];
}

function readText(relPath, rootDir = ROOT) {
  return fs.readFileSync(path.join(rootDir, relPath), 'utf8').replace(/\r\n/g, '\n');
}

export function getSyncedVersion(rootDir = ROOT) {
  const pluginMeta = JSON.parse(readText('plugin.json', rootDir));
  const pkgMeta = JSON.parse(readText('package.json', rootDir));
  const pluginVer = typeof pluginMeta.version === 'string' ? pluginMeta.version.trim() : '';
  const pkgVer = typeof pkgMeta.version === 'string' ? pkgMeta.version.trim() : '';

  if (!pluginVer) {
    throw new Error('plugin.json is missing a valid "version" field');
  }
  if (!pkgVer || pkgVer !== pluginVer) {
    throw new Error(
      !pkgVer
        ? 'package.json is missing a valid "version" field'
        : `Version mismatch: plugin.json (${pluginVer}) !== package.json (${pkgVer})`
    );
  }
  return pluginVer;
}

export function extractTemplateIds(templateHtml) {
  const stripped = String(templateHtml).replace(/<!--[\s\S]*?-->/g, '');
  const ids = new Set();
  for (const m of stripped.matchAll(/\bid="([^"]+)"/g)) {
    ids.add(m[1]);
  }
  return ids;
}

function walkUiFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkUiFiles(full, out);
    else if (ent.isFile() && /\.(?:html|css|js)$/i.test(ent.name)) out.push(full);
  }
  return out;
}

export function validateUiSourceCoverage(rootDir = ROOT, targets = TARGETS) {
  const referenced = new Set();
  for (const target of targets) {
    for (const rel of [
      target.template,
      ...toPathList(target.sharedCss),
      ...toPathList(target.pageCss),
      ...(target.sharedScripts || []),
      ...(target.pageScripts || []),
    ]) {
      if (rel) referenced.add(rel.replace(/\\/g, '/'));
    }
  }
  const orphaned = [];
  for (const absPath of walkUiFiles(path.join(rootDir, 'ui'))) {
    const rel = path.relative(rootDir, absPath).replace(/\\/g, '/');
    if (!referenced.has(rel)) orphaned.push(rel);
  }
  if (orphaned.length > 0) {
    throw new Error(
      `Unreferenced UI source file(s) under ui/ (register in scripts/build-ui.mjs TARGETS or remove):\n- ${orphaned.join('\n- ')}`
    );
  }
}

export function validateDomIds(templateHtml, scriptEntries, label) {
  const templateIds = extractTemplateIds(templateHtml);
  const missing = [];
  for (const { relPath, code } of scriptEntries) {
    for (const m of code.matchAll(/document\.getElementById\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      const id = m[1];
      if (!templateIds.has(id)) {
        missing.push(`${relPath}: missing DOM id "#${id}" in ${label}`);
      }
    }
  }
  if (missing.length > 0) {
    throw new Error(`DOM ID contract violation:\n- ${missing.join('\n- ')}`);
  }
}

function extractSharedExports(sharedEntries) {
  const context = vm.createContext({ window: {} });
  for (const { relPath, code } of sharedEntries) {
    vm.runInContext(wrapIife(relPath, code), context, { filename: relPath, timeout: 1000 });
  }
  return new Map(Object.entries(context.window)
    .filter(([name]) => name.startsWith('WinExplorer'))
    .map(([name, api]) => [name, new Set(Object.keys(api))]));
}

export function validateSharedExports(sharedEntries, pageEntries, label) {
  const exportsMap = extractSharedExports(sharedEntries);
  const errors = [];

  for (const { relPath, code } of [...sharedEntries, ...pageEntries]) {
    for (const m of code.matchAll(/const\s*\{([^}]+)\}\s*=\s*window(?:\?\.|\.)(WinExplorer[A-Za-z0-9_]+)/g)) {
      const ns = m[2];
      const known = exportsMap.get(ns);
      if (!known) {
        errors.push(`${relPath} (${label}): unknown shared namespace window.${ns}`);
        continue;
      }
      for (const token of m[1].split(',')) {
        const cleaned = token.replace(/\/\/[^\n]*/g, '').trim();
        if (!cleaned) continue;
        const keyMatch = cleaned.match(/^([A-Za-z_$][A-Za-z0-9_$]*)/);
        if (keyMatch && !known.has(keyMatch[1])) {
          errors.push(`${relPath} (${label}): window.${ns}.${keyMatch[1]} is not exported`);
        }
      }
    }
    for (const m of code.matchAll(/window(?:\?\.|\.)(WinExplorer[A-Za-z0-9_]+)(?:\?\.|\.)([A-Za-z_$][A-Za-z0-9_$]*)/g)) {
      const ns = m[1];
      const prop = m[2];
      const known = exportsMap.get(ns);
      if (!known) {
        errors.push(`${relPath} (${label}): unknown shared namespace window.${ns}`);
      } else if (!known.has(prop)) {
        errors.push(`${relPath} (${label}): window.${ns}.${prop} is not exported`);
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(`Shared UI export contract violation:\n- ${errors.join('\n- ')}`);
  }
}

export function validateAppToolCalls(entries, tools = TOOLS) {
  const callable = new Set(tools
    .filter((tool) => !tool._meta?.ui?.visibility || tool._meta.ui.visibility.includes('app'))
    .map((tool) => tool.name));
  const patterns = [
    /\bcallServerTool\s*\(\s*(['"`])([^'"`]+)\1/g,
    /\brunQuickLookToolCall\s*\(\s*(?:[^,();]|\([^()]*\))+,\s*(?:[^,();]|\([^()]*\))+,\s*(['"`])([^'"`]+)\1/g,
  ];
  for (const { relPath, code } of entries) {
    for (const pattern of patterns) {
      for (const match of code.matchAll(pattern)) {
        if (!callable.has(match[2])) {
          throw new Error(`${relPath}: tool "${match[2]}" is unknown or unavailable to the app`);
        }
      }
    }
  }
}

function wrapIife(label, code) {
  return `// --- ${label} ---\n(function () {\n${code}\n})();`;
}

function validateInlineScripts(html, label) {
  const matches = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  if (matches.length === 0) {
    throw new Error(`${label}: expected at least one inline <script> block`);
  }
  matches.forEach((m, idx) => {
    new vm.Script(m[1], { filename: `${label}#script-${idx + 1}.js` });
  });
}

function insertGeneratedBanner(html) {
  if (/^<!DOCTYPE html>/i.test(html)) {
    return html.replace(/^<!DOCTYPE html>\n?/i, (m) => `${m.trimEnd()}\n${GENERATED_BANNER}\n`);
  }
  return `${GENERATED_BANNER}\n${html}`;
}

function isCssIdentChar(ch) {
  return Boolean(ch) && /[A-Za-z0-9_-]/.test(ch);
}

const CSS_COMMENT_LEFT_RE = /[A-Za-z0-9_%)'"-]/;
const CSS_COMMENT_RIGHT_RE = /[A-Za-z0-9_#"'-]/;

export function minifyCss(css) {
  const src = String(css).replace(/\r\n/g, '\n');
  const len = src.length;
  const tokens = [];
  let i = 0;

  while (i < len) {
    const ch = src[i];

    // Strip block comments, emitting a single separator space only when adjacent tokens would otherwise glue together.
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end === -1 ? len : end + 2;
      const prevTok = tokens[tokens.length - 1];
      if (prevTok && prevTok.type !== 'ws') {
        const prevChar = prevTok.value[prevTok.value.length - 1];
        let nextIdx = i;
        while (nextIdx < len && /\s/.test(src[nextIdx])) nextIdx += 1;
        const nextChar = nextIdx < len ? src[nextIdx] : '';
        if (CSS_COMMENT_LEFT_RE.test(prevChar) && CSS_COMMENT_RIGHT_RE.test(nextChar)) {
          tokens.push({ type: 'ws', value: ' ' });
        }
      }
      continue;
    }

    // Collapse runs of whitespace outside strings and url(...).
    if (/\s/.test(ch)) {
      while (i < len && /\s/.test(src[i])) i += 1;
      if (tokens.length === 0 || tokens[tokens.length - 1].type !== 'ws') {
        tokens.push({ type: 'ws', value: ' ' });
      }
      continue;
    }

    // Preserve quoted strings verbatim.
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < len) {
        if (src[i] === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (src[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      tokens.push({ type: 'string', value: src.slice(start, i) });
      continue;
    }

    // Preserve url(...) verbatim (both quoted and unquoted, e.g. data:image/svg+xml).
    if (
      (ch === 'u' || ch === 'U') &&
      src.slice(i, i + 4).toLowerCase() === 'url(' &&
      (i === 0 || !isCssIdentChar(src[i - 1]))
    ) {
      const start = i;
      i += 4;
      while (i < len && /\s/.test(src[i])) i += 1;
      if (i < len && (src[i] === '"' || src[i] === "'")) {
        const quote = src[i];
        i += 1;
        while (i < len) {
          if (src[i] === '\\' && i + 1 < len) {
            i += 2;
            continue;
          }
          if (src[i] === quote) {
            i += 1;
            break;
          }
          i += 1;
        }
        while (i < len && src[i] !== ')') i += 1;
        if (i < len && src[i] === ')') i += 1;
      } else {
        while (i < len) {
          if (src[i] === '\\' && i + 1 < len) {
            i += 2;
            continue;
          }
          if (src[i] === ')') {
            i += 1;
            break;
          }
          i += 1;
        }
      }
      tokens.push({ type: 'url', value: src.slice(start, i) });
      continue;
    }

    // Structural punctuation (spaces around +, -, *, / stay untouched to protect calc()/min()/max()/clamp()).
    if (
      ch === '{' ||
      ch === '}' ||
      ch === ';' ||
      ch === ',' ||
      ch === ':' ||
      ch === '(' ||
      ch === ')'
    ) {
      tokens.push({ type: 'punct', value: ch });
      i += 1;
      continue;
    }

    // Plain text run.
    const start = i;
    while (i < len) {
      const c = src[i];
      if (
        /\s/.test(c) ||
        c === '"' ||
        c === "'" ||
        c === '{' ||
        c === '}' ||
        c === ';' ||
        c === ',' ||
        c === ':' ||
        c === '(' ||
        c === ')' ||
        (c === '/' && src[i + 1] === '*')
      ) {
        break;
      }
      if (
        (c === 'u' || c === 'U') &&
        src.slice(i, i + 4).toLowerCase() === 'url(' &&
        !isCssIdentChar(src[i - 1])
      ) {
        break;
      }
      i += 1;
    }
    tokens.push({ type: 'text', value: src.slice(start, i) });
  }

  // Drop leading/trailing whitespace.
  while (tokens.length > 0 && tokens[0].type === 'ws') tokens.shift();
  while (tokens.length > 0 && tokens[tokens.length - 1].type === 'ws') tokens.pop();

  // Filter redundant whitespace without touching space before `:`, before `(`, after `)`, or around `+`/`-`.
  const filtered = [];
  for (let k = 0; k < tokens.length; k += 1) {
    const tok = tokens[k];
    if (tok.type === 'ws') {
      const prev = filtered[filtered.length - 1];
      const next = tokens[k + 1];
      if (!prev || !next) continue;
      // Preserve single space in CSS custom-property space-toggle (e.g. `--flag: ;`).
      if (
        prev.type === 'punct' &&
        prev.value === ':' &&
        next.type === 'punct' &&
        (next.value === ';' || next.value === '}')
      ) {
        filtered.push(tok);
        continue;
      }
      const dropAfterPrev =
        prev.type === 'punct' &&
        (prev.value === '{' ||
          prev.value === '}' ||
          prev.value === ';' ||
          prev.value === ',' ||
          prev.value === ':' ||
          prev.value === '(');
      const dropBeforeNext =
        next.type === 'punct' &&
        (next.value === '{' ||
          next.value === '}' ||
          next.value === ';' ||
          next.value === ',' ||
          next.value === ')');
      if (dropAfterPrev || dropBeforeNext) continue;
    }
    filtered.push(tok);
  }

  // Remove redundant semicolons immediately before `}` (or duplicate `;`).
  let out = '';
  for (let k = 0; k < filtered.length; k += 1) {
    const tok = filtered[k];
    if (tok.type === 'punct' && tok.value === ';') {
      const next = filtered[k + 1];
      if (next && next.type === 'punct' && (next.value === '}' || next.value === ';')) {
        continue;
      }
    }
    out += tok.value;
  }
  return out;
}

const JS_CONTROL_HEADER_KEYWORDS = new Set(['if', 'while', 'with']);
const JS_STATEMENT_END_KEYWORDS = new Set(['break', 'continue', 'debugger']);
const JS_EXPR_EXPECTING_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'delete',
  'void',
  'typeof',
  'yield',
  'await',
  'in',
  'instanceof',
  'new',
  'else',
  'do',
  'export',
  'default',
]);

function isJsIdentStart(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36 ||
    code >= 128
  );
}

function isJsIdentPart(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || isJsIdentStart(ch);
}

function canStartJsRegex(prevType) {
  return (
    prevType === 'start' ||
    prevType === 'op' ||
    prevType === 'expr-kw' ||
    prevType === 'control-kw' ||
    prevType === 'for'
  );
}

function needsJsSeparator(lastChar, nextChar) {
  if (!lastChar || !nextChar) return false;
  if (isJsIdentPart(lastChar) && isJsIdentPart(nextChar)) return true;
  if (lastChar >= '0' && lastChar <= '9' && nextChar === '.') return true;
  if (lastChar === '+' && nextChar === '+') return true;
  if (lastChar === '-' && nextChar === '-') return true;
  if (lastChar === '/' && (nextChar === '/' || nextChar === '*')) return true;
  return false;
}

export function minifyJs(js) {
  const src = String(js).replace(/\r\n/g, '\n');
  const len = src.length;
  let out = '';
  let protectedLen = 0;
  let atLineStart = true;
  let mode = 'code'; // 'code' | 'template'
  const templateStack = [];
  const parenStack = [];
  let prevType = 'start';
  let i = 0;

  const trimTrailingHorizontalWs = () => {
    let end = out.length;
    while (end > protectedLen && (out[end - 1] === ' ' || out[end - 1] === '\t')) {
      end -= 1;
    }
    if (end !== out.length) out = out.slice(0, end);
  };

  while (i < len) {
    if (mode === 'template') {
      const ch = src[i];
      if (ch === '\\' && i + 1 < len) {
        out += src.slice(i, i + 2);
        i += 2;
        atLineStart = false;
        protectedLen = out.length;
        continue;
      }
      if (ch === '`') {
        out += '`';
        i += 1;
        atLineStart = false;
        protectedLen = out.length;
        prevType = 'ident';
        mode = 'code';
        continue;
      }
      if (ch === '$' && src[i + 1] === '{') {
        out += '${';
        i += 2;
        atLineStart = false;
        protectedLen = out.length;
        templateStack.push({ braceDepth: 0 });
        prevType = 'op';
        mode = 'code';
        continue;
      }
      out += ch;
      i += 1;
      atLineStart = false;
      protectedLen = out.length;
      continue;
    }

    const ch = src[i];

    // Newlines in normal code: strip trailing horizontal whitespace and drop blank lines.
    if (ch === '\n') {
      trimTrailingHorizontalWs();
      if (!atLineStart) {
        out += '\n';
        atLineStart = true;
      }
      if (prevType === 'stmt-kw') prevType = 'op';
      i += 1;
      continue;
    }

    // Horizontal whitespace in normal code: strip leading indent, preserve inline spacing.
    if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v') {
      if (!atLineStart) {
        out += ch;
      }
      i += 1;
      continue;
    }

    // Line comments: strip up to (not including) newline.
    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < len && src[i] !== '\n') i += 1;
      continue;
    }

    // Block comments: strip; preserve 1 newline when multiline (ASI safety).
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      const commentBody = end === -1 ? src.slice(i + 2) : src.slice(i + 2, end);
      i = end === -1 ? len : end + 2;
      if (commentBody.includes('\n')) {
        trimTrailingHorizontalWs();
        if (!atLineStart) {
          out += '\n';
          atLineStart = true;
        }
        if (prevType === 'stmt-kw') prevType = 'op';
      } else {
        const lastChar = out.length > 0 ? out[out.length - 1] : '';
        const nextChar = i < len ? src[i] : '';
        if (lastChar === ' ' || lastChar === '\t') {
          if (nextChar === ' ' || nextChar === '\t') {
            i += 1;
          }
        } else if (needsJsSeparator(lastChar, nextChar)) {
          out += ' ';
          atLineStart = false;
        }
      }
      continue;
    }

    // Quoted strings (single / double): preserve verbatim.
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < len) {
        if (src[i] === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (src[i] === quote || src[i] === '\n') {
          if (src[i] === quote) i += 1;
          break;
        }
        i += 1;
      }
      out += src.slice(start, i);
      atLineStart = false;
      protectedLen = out.length;
      prevType = 'ident';
      continue;
    }

    // Template literal entry.
    if (ch === '`') {
      out += '`';
      i += 1;
      atLineStart = false;
      protectedLen = out.length;
      mode = 'template';
      continue;
    }

    // Slash: regex literal vs division operator.
    if (ch === '/') {
      if (canStartJsRegex(prevType)) {
        const start = i;
        i += 1;
        let inCharClass = false;
        while (i < len) {
          const rc = src[i];
          if (rc === '\\' && i + 1 < len) {
            i += 2;
            continue;
          }
          if (rc === '\n') break;
          if (rc === '[') {
            inCharClass = true;
          } else if (rc === ']' && inCharClass) {
            inCharClass = false;
          } else if (rc === '/' && !inCharClass) {
            i += 1;
            while (i < len && /[a-zA-Z]/.test(src[i])) i += 1;
            break;
          }
          i += 1;
        }
        out += src.slice(start, i);
        atLineStart = false;
        protectedLen = out.length;
        prevType = 'ident';
      } else {
        out += '/';
        i += 1;
        atLineStart = false;
        protectedLen = out.length;
        prevType = 'op';
      }
      continue;
    }

    // Numbers (including decimals like `.5`, hex/oct/bin, exponents, BigInt `n`).
    if (
      (ch >= '0' && ch <= '9') ||
      (ch === '.' && i + 1 < len && src[i + 1] >= '0' && src[i + 1] <= '9')
    ) {
      const start = i;
      if (ch === '0' && i + 1 < len && /[xXbBoO]/.test(src[i + 1])) {
        i += 2;
        while (i < len && /[0-9a-fA-F_]/.test(src[i])) i += 1;
      } else {
        while (i < len && /[0-9_]/.test(src[i])) i += 1;
        if (i < len && src[i] === '.') {
          i += 1;
          while (i < len && /[0-9_]/.test(src[i])) i += 1;
        }
        if (i < len && (src[i] === 'e' || src[i] === 'E')) {
          i += 1;
          if (i < len && (src[i] === '+' || src[i] === '-')) i += 1;
          while (i < len && /[0-9_]/.test(src[i])) i += 1;
        }
      }
      if (i < len && src[i] === 'n') i += 1;
      out += src.slice(start, i);
      atLineStart = false;
      protectedLen = out.length;
      prevType = 'ident';
      continue;
    }

    // Identifiers, keywords, and private fields (`#foo`).
    if (isJsIdentStart(ch) || (ch === '#' && isJsIdentStart(src[i + 1]))) {
      const start = i;
      i += 1;
      while (i < len && isJsIdentPart(src[i])) i += 1;
      const word = src.slice(start, i);
      out += word;
      atLineStart = false;
      protectedLen = out.length;
      if (prevType === 'dot') {
        prevType = 'ident';
      } else if (word === 'for') {
        prevType = 'for';
      } else if (word === 'await' && prevType === 'for') {
        prevType = 'control-kw';
      } else if (word === 'of' && parenStack[parenStack.length - 1] === 'for') {
        prevType = 'expr-kw';
      } else if (JS_CONTROL_HEADER_KEYWORDS.has(word)) {
        prevType = 'control-kw';
      } else if (JS_STATEMENT_END_KEYWORDS.has(word)) {
        prevType = 'stmt-kw';
      } else if (JS_EXPR_EXPECTING_KEYWORDS.has(word)) {
        prevType = 'expr-kw';
      } else {
        prevType = 'ident';
      }
      continue;
    }

    // Multi-char punctuators relevant to regex/dot/division disambiguation.
    if (ch === '.' && src[i + 1] === '.' && src[i + 2] === '.') {
      out += '...';
      i += 3;
      atLineStart = false;
      protectedLen = out.length;
      prevType = 'op';
      continue;
    }
    if (ch === '?' && src[i + 1] === '.' && !(src[i + 2] >= '0' && src[i + 2] <= '9')) {
      out += '?.';
      i += 2;
      atLineStart = false;
      protectedLen = out.length;
      prevType = 'dot';
      continue;
    }
    if (ch === '=' && src[i + 1] === '>') {
      out += '=>';
      i += 2;
      atLineStart = false;
      protectedLen = out.length;
      prevType = 'op';
      continue;
    }
    if ((ch === '+' && src[i + 1] === '+') || (ch === '-' && src[i + 1] === '-')) {
      out += src.slice(i, i + 2);
      i += 2;
      atLineStart = false;
      protectedLen = out.length;
      prevType = 'ident';
      continue;
    }

    // Delimiters with paren / template brace stacks.
    if (ch === '(') {
      parenStack.push(prevType === 'for' ? 'for' : prevType === 'control-kw' ? 'ctrl' : 'other');
      out += '(';
      i += 1;
      atLineStart = false;
      protectedLen = out.length;
      prevType = 'op';
      continue;
    }
    if (ch === ')') {
      const parenKind = parenStack.length > 0 ? parenStack.pop() : 'other';
      out += ')';
      i += 1;
      atLineStart = false;
      protectedLen = out.length;
      prevType = parenKind === 'for' || parenKind === 'ctrl' ? 'op' : 'ident';
      continue;
    }
    if (ch === '[') {
      out += '[';
      i += 1;
      atLineStart = false;
      protectedLen = out.length;
      prevType = 'op';
      continue;
    }
    if (ch === ']') {
      out += ']';
      i += 1;
      atLineStart = false;
      protectedLen = out.length;
      prevType = 'ident';
      continue;
    }
    if (ch === '{') {
      if (templateStack.length > 0) {
        templateStack[templateStack.length - 1].braceDepth += 1;
      }
      out += '{';
      i += 1;
      atLineStart = false;
      protectedLen = out.length;
      prevType = 'op';
      continue;
    }
    if (ch === '}') {
      if (templateStack.length > 0) {
        const top = templateStack[templateStack.length - 1];
        if (top.braceDepth > 0) {
          top.braceDepth -= 1;
          out += '}';
          i += 1;
          atLineStart = false;
          protectedLen = out.length;
          prevType = 'op';
        } else {
          templateStack.pop();
          out += '}';
          i += 1;
          atLineStart = false;
          protectedLen = out.length;
          mode = 'template';
        }
      } else {
        out += '}';
        i += 1;
        atLineStart = false;
        protectedLen = out.length;
        prevType = 'op';
      }
      continue;
    }
    if (ch === '.') {
      out += '.';
      i += 1;
      atLineStart = false;
      protectedLen = out.length;
      prevType = 'dot';
      continue;
    }

    // All other single operators/punctuators.
    out += ch;
    i += 1;
    atLineStart = false;
    protectedLen = out.length;
    prevType = 'op';
  }

  // Trim trailing whitespace/newlines outside protected literals.
  let end = out.length;
  while (end > protectedLen && (out[end - 1] === ' ' || out[end - 1] === '\t' || out[end - 1] === '\n')) {
    end -= 1;
  }
  return end === out.length ? out : out.slice(0, end);
}

export function minifyHtmlTemplate(html) {
  const src = String(html).replace(/\r\n/g, '\n');
  const tokenRe = /<!--[\s\S]*?-->|<(style|script|pre|textarea)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;

  const minifySegment = (seg, { preserveLeadingOnFirst = false, preserveTrailingOnLast = false } = {}) => {
    const lines = seg.split('\n');
    const kept = [];
    for (let idx = 0; idx < lines.length; idx += 1) {
      let line = lines[idx];
      const keepStart = preserveLeadingOnFirst && idx === 0;
      const keepEnd = preserveTrailingOnLast && idx === lines.length - 1;
      if (!keepStart) line = line.replace(/^[ \t]+/, '');
      if (!keepEnd) line = line.replace(/[ \t]+$/, '');
      if (line.trim().length > 0 || (keepStart && keepEnd && line.length > 0)) {
        kept.push(line);
      }
    }
    return kept.join('\n');
  };

  let out = '';
  let plainBuf = '';
  let lastIdx = 0;
  let prevWasProtected = false;
  let match;

  while ((match = tokenRe.exec(src))) {
    plainBuf += src.slice(lastIdx, match.index);
    lastIdx = match.index + match[0].length;

    if (!match[1]) {
      // HTML comment: keep exact GENERATED_BANNER verbatim, strip all other comments (including any fake tags inside).
      if (match[0] === GENERATED_BANNER) {
        plainBuf += match[0];
      }
      continue;
    }

    const before = plainBuf;
    plainBuf = '';
    const beforeHasNewline = before.includes('\n');
    const inlineBefore = before.length > 0 && !/\n[ \t]*$/.test(before) && before.trim().length > 0;
    const inlineAfterPrev = prevWasProtected && before.length > 0 && !/^[ \t]*\n/.test(before);
    const minBefore = minifySegment(before, {
      preserveLeadingOnFirst: inlineAfterPrev,
      preserveTrailingOnLast: inlineBefore,
    });

    if (minBefore) {
      if (out && !inlineAfterPrev && !out.endsWith('\n')) out += '\n';
      out += minBefore;
    }
    if (out && !inlineBefore && (beforeHasNewline || !out.endsWith('\n'))) {
      if (!out.endsWith('\n')) out += '\n';
    }
    out += match[0];
    prevWasProtected = true;
  }

  const tail = plainBuf + src.slice(lastIdx);
  const inlineAfterPrev = prevWasProtected && tail.length > 0 && !/^[ \t]*\n/.test(tail);
  const minTail = minifySegment(tail, {
    preserveLeadingOnFirst: inlineAfterPrev,
    preserveTrailingOnLast: false,
  });
  if (minTail) {
    if (out && !inlineAfterPrev && !out.endsWith('\n')) out += '\n';
    out += minTail;
  }
  return out;
}

const REQUIRED_BLOCK_PLACEHOLDERS = [
  '/*__SHARED_CSS__*/',
  '/*__PAGE_CSS__*/',
  '/*__SHARED_JS__*/',
  '/*__PAGE_JS__*/',
];
const KNOWN_BLOCK_PLACEHOLDERS = new Set(REQUIRED_BLOCK_PLACEHOLDERS);

export function assembleHtml({
  template,
  sharedCss,
  pageCss,
  sharedScripts,
  pageScripts,
  version,
  rootDir = ROOT,
  minify = true,
}) {
  const rawTemplateHtml = readText(template, rootDir);
  const sharedCssEntries = toPathList(sharedCss).map((relPath) => ({
    relPath,
    css: readText(relPath, rootDir).trim(),
  }));
  const pageCssEntries = toPathList(pageCss).map((relPath) => ({
    relPath,
    css: readText(relPath, rootDir).trim(),
  }));
  const sharedEntries = sharedScripts.map((relPath) => ({ relPath, code: readText(relPath, rootDir).trim() }));
  const pageEntries = pageScripts.map((relPath) => ({ relPath, code: readText(relPath, rootDir).trim() }));

  const allEntries = [...sharedEntries, ...pageEntries];
  validateDomIds(rawTemplateHtml, allEntries, template);
  validateAppToolCalls(allEntries);
  validateSharedExports(sharedEntries, pageEntries, template);

  for (const { relPath: cssRel, css: cssText } of [...sharedCssEntries, ...pageCssEntries]) {
    if (/<\/style(?=[\s/>])/i.test(cssText)) {
      throw new Error(`${cssRel}: CSS asset must not contain closing </style> tag`);
    }
  }
  for (const { relPath, code } of allEntries) {
    if (/<\/script(?=[\s/>])/i.test(code)) {
      throw new Error(`${relPath}: JS asset must not contain closing </script> tag`);
    }
  }

  for (const m of rawTemplateHtml.matchAll(/\/\*__[A-Z_]+__\*\//g)) {
    if (!KNOWN_BLOCK_PLACEHOLDERS.has(m[0])) {
      throw new Error(`Unreplaced build placeholder ${m[0]} in ${template}`);
    }
  }

  const sharedCssText = minify
    ? sharedCssEntries.map((e) => minifyCss(e.css)).filter(Boolean).join('\n')
    : sharedCssEntries.map((e) => e.css).filter(Boolean).join('\n\n');
  const pageCssText = minify
    ? pageCssEntries.map((e) => minifyCss(e.css)).filter(Boolean).join('\n')
    : pageCssEntries.map((e) => e.css).filter(Boolean).join('\n\n');
  const sharedJsText = minify
    ? sharedEntries.map(({ code }) => `(function () {\n${minifyJs(code)}\n})();`).join('\n')
    : sharedEntries.map(({ relPath, code }) => wrapIife(relPath, code)).join('\n\n');
  const pageJsJoined = minify
    ? pageEntries.map(({ code }) => minifyJs(code)).filter(Boolean).join('\n')
    : pageEntries.map(({ relPath, code }) => `// --- ${relPath} ---\n${code}`).join('\n\n');
  const pageJsText = `(function () {\n${pageJsJoined}\n})();`;
  const templateHtml = minify ? minifyHtmlTemplate(rawTemplateHtml) : rawTemplateHtml;

  const replaceVersion = (text) => text.replace(/__APP_VERSION__/g, () => version);
  const placeholderValues = {
    '/*__SHARED_CSS__*/': replaceVersion(sharedCssText),
    '/*__PAGE_CSS__*/': replaceVersion(pageCssText),
    '/*__SHARED_JS__*/': replaceVersion(sharedJsText),
    '/*__PAGE_JS__*/': replaceVersion(pageJsText),
    '__APP_VERSION__': version,
  };
  const seen = new Set();
  const html = insertGeneratedBanner(templateHtml).replace(
    /\/\*__(?:SHARED_CSS|PAGE_CSS|SHARED_JS|PAGE_JS)__\*\/|__APP_VERSION__/g,
    (token) => {
      seen.add(token);
      return placeholderValues[token];
    }
  );

  for (const required of REQUIRED_BLOCK_PLACEHOLDERS) {
    if (!seen.has(required)) {
      throw new Error(`Missing placeholder ${required} in ${template}`);
    }
  }
  if (html.includes('__APP_VERSION__')) {
    throw new Error(`Unreplaced build placeholder __APP_VERSION__ in ${template}`);
  }
  return `${html.trimEnd()}\n`;
}

function findExtraDistEntries(rootDir, targets) {
  const distDir = path.join(rootDir, 'dist');
  if (!fs.existsSync(distDir)) return [];
  const expectedFiles = new Set(
    targets.map((target) => path.relative(distDir, path.resolve(rootDir, target.outPath)).replace(/\\/g, '/'))
  );
  const expectedDirs = new Set();
  for (const rel of expectedFiles) {
    let dir = path.dirname(rel);
    while (dir && dir !== '.' && dir !== '/') {
      expectedDirs.add(dir);
      dir = path.dirname(dir);
    }
  }
  const extras = [];
  const walk = (absDir, relPrefix) => {
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const abs = path.join(absDir, ent.name);
      if (ent.isDirectory()) {
        if (!expectedDirs.has(rel)) {
          extras.push({ rel: `dist/${rel}`, abs });
        } else {
          walk(abs, rel);
        }
      } else if (!expectedFiles.has(rel)) {
        extras.push({ rel: `dist/${rel}`, abs });
      }
    }
  };
  walk(distDir, '');
  return extras;
}

export function buildAll({ checkOnly = false, minify = true, rootDir = ROOT, targets = TARGETS } = {}) {
  const version = getSyncedVersion(rootDir);
  validateUiSourceCoverage(rootDir, targets);
  const assembled = [];
  for (const target of targets) {
    const html = assembleHtml({ ...target, version, rootDir, minify });
    validateInlineScripts(html, target.outPath);
    assembled.push({ target, html });
  }
  const extras = findExtraDistEntries(rootDir, targets);
  if (checkOnly) {
    if (extras.length > 0) {
      throw new Error(
        `Extra artifact(s) in dist/ not listed in TARGETS: ${extras.map((e) => e.rel).join(', ')} (run "npm run build")`
      );
    }
    const results = [];
    for (const { target, html } of assembled) {
      const absOut = path.join(rootDir, target.outPath);
      if (!fs.existsSync(absOut)) {
        throw new Error(`Missing built artifact: ${target.outPath}`);
      }
      const existing = fs.readFileSync(absOut, 'utf8').replace(/\r\n/g, '\n');
      if (existing !== html) {
        throw new Error(`Out-of-date artifact: ${target.outPath} (run "npm run build")`);
      }
      results.push({ outPath: target.outPath, bytes: Buffer.byteLength(html, 'utf8'), version });
    }
    return results;
  }

  for (const extra of extras) {
    fs.rmSync(extra.abs, { recursive: true, force: true });
  }
  const results = [];
  for (const { target, html } of assembled) {
    const absOut = path.join(rootDir, target.outPath);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, html, 'utf8');
    results.push({ outPath: target.outPath, bytes: Buffer.byteLength(html, 'utf8'), version });
  }
  return results;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const checkOnly = process.argv.includes('--check');
  const minify = !process.argv.includes('--pretty');
  const results = buildAll({ checkOnly, minify });
  const verb = checkOnly ? 'Verified' : 'Built';
  for (const r of results) {
    process.stdout.write(`[OK] ${verb} ${r.outPath} (${r.bytes} bytes, v${r.version})\n`);
  }
}
