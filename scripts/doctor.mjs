#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildAll, getSyncedVersion } from './build-ui.mjs';
import { diffRuntimeSync, reportRuntimeSync } from './check-sync.mjs';
import { IS_WIN, PLUGIN_ROOT, getAppDataDir } from '../server/paths.mjs';
import { TOOLS } from '../server/tools/index.mjs';

const __filename = fileURLToPath(import.meta.url);

// Non-plugin snake_case tokens legitimately referenced in rules/AGENTS.md prose.
const RULES_NON_TOOL_TOKENS = new Set([
  'node_modules',
  'ask_question',
  'call_mcp_tool',
  'update_steps',
  'enter_plan_mode',
]);

function modelVisible(tool) {
  const visibility = tool._meta?.ui?.visibility;
  return visibility === undefined || visibility.includes('model');
}

export function collectSchemaIssues(schema, label, issues = []) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    issues.push(`${label}: expected a schema object`);
    return issues;
  }
  if (typeof schema.type !== 'string' || !schema.type.trim()) {
    issues.push(`${label}: missing concrete type declaration`);
  }
  for (const keyword of ['anyOf', 'oneOf', 'allOf']) {
    if (schema[keyword] !== undefined) {
      issues.push(`${label}.${keyword}: union keywords are stripped by Gemini hosts; declare a concrete type`);
    }
  }
  if (schema.type === 'array') {
    collectSchemaIssues(schema.items, `${label}.items`, issues);
  }
  for (const [key, value] of Object.entries(schema.properties || {})) {
    collectSchemaIssues(value, `${label}.properties.${key}`, issues);
  }
  for (const key of schema.required || []) {
    if (!Object.hasOwn(schema.properties || {}, key)) issues.push(`${label}: unknown required key "${key}"`);
  }
  return issues;
}

export function checkConfigAndRulesConsistency({
  rootDir = PLUGIN_ROOT,
  mcpCfg = null,
  rulesText = null,
  tools = TOOLS,
} = {}) {
  const issues = [];
  const toolNames = new Set(tools.map((t) => t.name));

  const resolvedMcpCfg =
    mcpCfg || JSON.parse(fs.readFileSync(path.join(rootDir, 'mcp_config.json'), 'utf8'));
  const explorerTools = resolvedMcpCfg?.mcpServers?.explorer?.tools || {};
  const modelVisibleTools = tools.filter(modelVisible);
  const modelNames = new Set(modelVisibleTools.map((tool) => tool.name));
  for (const tool of tools) collectSchemaIssues(tool.inputSchema, tool.name, issues);
  for (const [name, settings] of Object.entries(explorerTools)) {
    if (!toolNames.has(name)) {
      issues.push(`mcp_config.json references unknown tool "${name}"`);
    } else if (settings?.eager && !modelNames.has(name)) {
      issues.push(`mcp_config.json eager tool "${name}" must be model-visible`);
    }
  }

  const resolvedRules =
    typeof rulesText === 'string'
      ? rulesText
      : fs.readFileSync(path.join(rootDir, 'rules', 'AGENTS.md'), 'utf8');

  for (const tool of modelVisibleTools) {
    if (!resolvedRules.includes(`\`${tool.name}\``)) {
      issues.push(`rules/AGENTS.md is missing documentation for model-visible tool "${tool.name}"`);
    }
  }

  const seenUnknown = new Set();
  for (const match of resolvedRules.matchAll(/`([a-z][a-z0-9]*_[a-z0-9_]+)`/g)) {
    const token = match[1];
    if (modelNames.has(token) || RULES_NON_TOOL_TOKENS.has(token) || seenUnknown.has(token)) {
      continue;
    }
    seenUnknown.add(token);
    issues.push(`rules/AGENTS.md references unknown tool or identifier "${token}"`);
  }

  const modelToolsByName = new Map(modelVisibleTools.map((tool) => [tool.name, tool]));
  for (const match of resolvedRules.matchAll(/^\s*-\s*`([a-z][a-z0-9_]*)`\s*:\s*`\{([^}]*)\}`/gm)) {
    const toolName = match[1];
    const sigBody = match[2].trim();
    const tool = modelToolsByName.get(toolName);
    if (!tool) continue;
    const props = tool.inputSchema?.properties || {};
    const requiredSet = new Set(tool.inputSchema?.required || []);
    const seenParams = new Set();
    for (const rawPart of sigBody.split(',')) {
      const part = rawPart.trim();
      if (!part) continue;
      const pm = part.match(/^([A-Za-z_][A-Za-z0-9_]*)(\?)?\s*:\s*(.+)$/);
      if (!pm) {
        issues.push(`rules/AGENTS.md has malformed parameter signature "${part}" for "${toolName}"`);
        continue;
      }
      const [, key, optMark, typeSpec] = pm;
      seenParams.add(key);
      if (!Object.hasOwn(props, key)) {
        issues.push(`rules/AGENTS.md documents unknown parameter "${key}" for "${toolName}"`);
        continue;
      }
      const isRequired = requiredSet.has(key);
      const isOptional = Boolean(optMark);
      if (isRequired && isOptional) {
        issues.push(`rules/AGENTS.md marks required parameter "${toolName}.${key}" as optional`);
      } else if (!isRequired && !isOptional) {
        issues.push(`rules/AGENTS.md marks optional parameter "${toolName}.${key}" as required`);
      }
      if (/^"[^"]+"(?:\s*\|\s*"[^"]+")*$/.test(typeSpec.trim())) {
        const docEnum = [...typeSpec.matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();
        const schemaEnum = Array.isArray(props[key].enum) ? [...props[key].enum].sort() : null;
        if (!schemaEnum || docEnum.length !== schemaEnum.length || docEnum.some((v, idx) => v !== schemaEnum[idx])) {
          issues.push(`rules/AGENTS.md enum for "${toolName}.${key}" does not match inputSchema`);
        }
      }
    }
    for (const reqKey of requiredSet) {
      if (!seenParams.has(reqKey)) {
        issues.push(`rules/AGENTS.md signature for "${toolName}" omits required parameter "${reqKey}"`);
      }
    }
  }

  return {
    issues,
    toolCount: tools.length,
    modelVisibleCount: modelVisibleTools.length,
    eagerCount: Object.values(explorerTools).filter((t) => t?.eager).length,
  };
}

function walkFilesByExt(dir, exts, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFilesByExt(full, exts, out);
    else if (ent.isFile() && exts.some((ext) => ent.name.endsWith(ext))) out.push(full);
  }
  return out;
}

const SCAN_CONTROL_HEADER_KEYWORDS = new Set(['if', 'while', 'with', 'switch', 'catch']);
const SCAN_BLOCK_STATEMENT_KEYWORDS = new Set(['else', 'do', 'try', 'finally']);
const SCAN_LABELABLE_STATEMENT_KEYWORDS = new Set(['break', 'continue']);
const SCAN_STATEMENT_END_KEYWORDS = new Set(['debugger']);
const SCAN_ASI_EXPR_KEYWORDS = new Set(['return', 'yield']);
const SCAN_EXPR_EXPECTING_KEYWORDS = new Set([
  'case',
  'throw',
  'delete',
  'void',
  'typeof',
  'await',
  'in',
  'instanceof',
  'new',
  'extends',
  'default',
]);

function isScanIdentStart(ch) {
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

function isScanIdentPart(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || isScanIdentStart(ch);
}

function canStartScanRegex(prevType) {
  return (
    prevType === 'stmt-start' ||
    prevType === 'expr-op' ||
    prevType === 'expr-kw' ||
    prevType === 'asi-expr-kw' ||
    prevType === 'export-default' ||
    prevType === 'control-kw' ||
    prevType === 'for'
  );
}

function canStartScanObjectBrace(prevType) {
  return (
    prevType === 'expr-op' ||
    prevType === 'expr-kw' ||
    prevType === 'asi-expr-kw' ||
    prevType === 'export-default'
  );
}

function isScanAsiNewlineReset(prevType) {
  return (
    prevType === 'stmt-kw' ||
    prevType === 'labelable-stmt-kw' ||
    prevType === 'stmt-kw-label' ||
    prevType === 'asi-expr-kw'
  );
}

function skipJsWsAndComments(src, startIdx) {
  const len = src.length;
  let j = startIdx;
  while (j < len) {
    if (/\s/.test(src[j])) {
      j += 1;
      continue;
    }
    if (src[j] === '/' && src[j + 1] === '/') {
      j += 2;
      while (j < len && src[j] !== '\n') j += 1;
      continue;
    }
    if (src[j] === '/' && src[j + 1] === '*') {
      const end = src.indexOf('*/', j + 2);
      j = end === -1 ? len : end + 2;
      continue;
    }
    break;
  }
  return j;
}

function peekCallLiteralSpec(src, afterKwIdx, allowSecondArg) {
  const len = src.length;
  let j = skipJsWsAndComments(src, afterKwIdx);
  if (src[j] !== '(') return null;
  j = skipJsWsAndComments(src, j + 1);
  const q = src[j];
  if (q !== "'" && q !== '"' && q !== '`') return null;

  let k = j + 1;
  let spec = '';
  while (k < len && src[k] !== q) {
    if (q !== '`' && src[k] === '\n') return null;
    if (q === '`' && src[k] === '$' && src[k + 1] === '{') return null;
    if (src[k] === '\\') {
      if (k + 1 >= len) return null;
      if (src[k + 1] !== '\n') spec += src[k + 1];
      k += 2;
      continue;
    }
    spec += src[k];
    k += 1;
  }
  if (src[k] !== q) return null;

  const afterLit = skipJsWsAndComments(src, k + 1);
  if (src[afterLit] === ')' || (allowSecondArg && src[afterLit] === ',')) {
    return spec;
  }
  return null;
}

export function findDynamicImportSpecs(content) {
  const src = String(content).replace(/\r\n/g, '\n');
  const len = src.length;
  const specs = [];
  let i = 0;
  let mode = 'code'; // 'code' | 'template'
  const delimStack = [{ kind: 'root', ternaryDepth: 0, pendingClassExpr: false }];
  let prevType = 'stmt-start';

  // Skip optional ES2023 hashbang line (`#!/usr/bin/env node`).
  if (src.startsWith('#!')) {
    const nl = src.indexOf('\n');
    i = nl === -1 ? len : nl + 1;
  }

  while (i < len) {
    if (mode === 'template') {
      const ch = src[i];
      if (ch === '\\' && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === '`') {
        i += 1;
        prevType = 'ident';
        mode = 'code';
        continue;
      }
      if (ch === '$' && src[i + 1] === '{') {
        i += 2;
        delimStack.push({ kind: 'template-expr', ternaryDepth: 0, pendingClassExpr: false });
        prevType = 'expr-op';
        mode = 'code';
        continue;
      }
      i += 1;
      continue;
    }

    const ch = src[i];

    if (ch === '\n') {
      if (isScanAsiNewlineReset(prevType)) {
        prevType = 'stmt-start';
      } else if (prevType === 'async-expr') {
        prevType = 'ident';
      }
      i += 1;
      continue;
    }

    if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v' || ch === '\r') {
      i += 1;
      continue;
    }

    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < len && src[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      const body = end === -1 ? src.slice(i + 2) : src.slice(i + 2, end);
      i = end === -1 ? len : end + 2;
      if (body.includes('\n')) {
        if (isScanAsiNewlineReset(prevType)) {
          prevType = 'stmt-start';
        } else if (prevType === 'async-expr') {
          prevType = 'ident';
        }
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      const quote = ch;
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
      prevType = 'ident';
      continue;
    }

    if (ch === '`') {
      i += 1;
      mode = 'template';
      continue;
    }

    if (ch === '/') {
      if (canStartScanRegex(prevType)) {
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
        prevType = 'ident';
      } else {
        i += 1;
        prevType = 'expr-op';
      }
      continue;
    }

    if (
      (ch >= '0' && ch <= '9') ||
      (ch === '.' && i + 1 < len && src[i + 1] >= '0' && src[i + 1] <= '9')
    ) {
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
      prevType = 'ident';
      continue;
    }

    if (isScanIdentStart(ch) || (ch === '#' && isScanIdentStart(src[i + 1]))) {
      const start = i;
      i += 1;
      while (i < len && isScanIdentPart(src[i])) i += 1;
      const word = src.slice(start, i);

      if (prevType !== 'dot' && (word === 'import' || word === 'require')) {
        const spec = peekCallLiteralSpec(src, i, word === 'import');
        if (spec !== null) specs.push(spec);
      }

      const top = delimStack[delimStack.length - 1];
      const isExprPos = canStartScanObjectBrace(prevType) && prevType !== 'export-default';
      if (prevType === 'dot') {
        prevType = 'ident';
      } else if (prevType === 'labelable-stmt-kw') {
        prevType = 'stmt-kw-label';
      } else if (prevType === 'fn-expr') {
        prevType = 'fn-expr';
      } else if (word === 'for') {
        prevType = 'for';
      } else if (word === 'await' && prevType === 'for') {
        prevType = 'for';
      } else if (word === 'of' && top.kind === 'paren-for') {
        prevType = 'expr-kw';
      } else if (word === 'export') {
        prevType = 'export';
      } else if (word === 'default' && prevType === 'export') {
        prevType = 'export-default';
      } else if (word === 'async') {
        prevType = isExprPos ? 'async-expr' : 'ident';
      } else if (word === 'function') {
        prevType = isExprPos || prevType === 'async-expr' ? 'fn-expr' : 'ident';
      } else if (word === 'class') {
        if (isExprPos) {
          top.pendingClassExpr = true;
          prevType = 'class-kw';
        } else {
          prevType = 'ident';
        }
      } else if (SCAN_CONTROL_HEADER_KEYWORDS.has(word)) {
        prevType = 'control-kw';
      } else if (SCAN_BLOCK_STATEMENT_KEYWORDS.has(word)) {
        prevType = 'stmt-start';
      } else if (SCAN_LABELABLE_STATEMENT_KEYWORDS.has(word)) {
        prevType = 'labelable-stmt-kw';
      } else if (SCAN_STATEMENT_END_KEYWORDS.has(word)) {
        prevType = 'stmt-kw';
      } else if (SCAN_ASI_EXPR_KEYWORDS.has(word)) {
        prevType = 'asi-expr-kw';
      } else if (SCAN_EXPR_EXPECTING_KEYWORDS.has(word)) {
        prevType = 'expr-kw';
      } else {
        prevType = 'ident';
      }
      continue;
    }

    if (ch === '.' && src[i + 1] === '.' && src[i + 2] === '.') {
      i += 3;
      prevType = 'expr-op';
      continue;
    }
    if (ch === '?' && src[i + 1] === '.' && !(src[i + 2] >= '0' && src[i + 2] <= '9')) {
      i += 2;
      prevType = 'dot';
      continue;
    }
    if (ch === '?' && src[i + 1] === '?') {
      i += 2;
      prevType = 'expr-op';
      continue;
    }
    if (ch === '=' && src[i + 1] === '>') {
      i += 2;
      prevType = 'stmt-start';
      continue;
    }
    if ((ch === '+' && src[i + 1] === '+') || (ch === '-' && src[i + 1] === '-')) {
      i += 2;
      prevType = 'ident';
      continue;
    }

    if (ch === '(') {
      const top = delimStack[delimStack.length - 1];
      if (prevType === 'class-kw') top.pendingClassExpr = false;
      const parenKind =
        prevType === 'for'
          ? 'paren-for'
          : prevType === 'control-kw'
            ? 'paren-ctrl'
            : prevType === 'fn-expr'
              ? 'paren-fn-expr'
              : 'paren-other';
      delimStack.push({ kind: parenKind, ternaryDepth: 0, pendingClassExpr: false });
      i += 1;
      prevType = 'expr-op';
      continue;
    }
    if (ch === ')') {
      const top = delimStack[delimStack.length - 1];
      const parenKind = top.kind.startsWith('paren-') ? delimStack.pop().kind : 'paren-other';
      i += 1;
      prevType =
        parenKind === 'paren-for' || parenKind === 'paren-ctrl'
          ? 'stmt-start'
          : parenKind === 'paren-fn-expr'
            ? 'fn-expr-body'
            : 'ident';
      continue;
    }
    if (ch === '[') {
      delimStack.push({ kind: 'bracket', ternaryDepth: 0, pendingClassExpr: false });
      i += 1;
      prevType = 'expr-op';
      continue;
    }
    if (ch === ']') {
      const top = delimStack[delimStack.length - 1];
      if (top.kind === 'bracket') delimStack.pop();
      i += 1;
      prevType = 'ident';
      continue;
    }
    if (ch === '{') {
      const top = delimStack[delimStack.length - 1];
      let braceKind = 'block';
      if (prevType === 'fn-expr-body') {
        braceKind = 'expr-block';
      } else if (canStartScanObjectBrace(prevType)) {
        braceKind = 'obj-brace';
      } else if (top.pendingClassExpr) {
        top.pendingClassExpr = false;
        braceKind = 'expr-block';
      }
      delimStack.push({ kind: braceKind, ternaryDepth: 0, pendingClassExpr: false });
      i += 1;
      prevType = braceKind === 'obj-brace' ? 'expr-op' : 'stmt-start';
      continue;
    }
    if (ch === '}') {
      const top = delimStack[delimStack.length - 1];
      if (top.kind === 'template-expr') {
        delimStack.pop();
        i += 1;
        mode = 'template';
      } else {
        const braceKind =
          top.kind === 'obj-brace' || top.kind === 'expr-block' || top.kind === 'block'
            ? delimStack.pop().kind
            : 'block';
        i += 1;
        prevType = braceKind === 'obj-brace' || braceKind === 'expr-block' ? 'ident' : 'stmt-start';
      }
      continue;
    }
    if (ch === '.') {
      i += 1;
      prevType = 'dot';
      continue;
    }
    if (ch === ';') {
      delimStack[delimStack.length - 1].pendingClassExpr = false;
      i += 1;
      prevType = 'stmt-start';
      continue;
    }
    if (ch === ',') {
      delimStack[delimStack.length - 1].pendingClassExpr = false;
      i += 1;
      prevType = 'expr-op';
      continue;
    }
    if (ch === '?') {
      delimStack[delimStack.length - 1].ternaryDepth += 1;
      i += 1;
      prevType = 'expr-op';
      continue;
    }
    if (ch === ':') {
      const top = delimStack[delimStack.length - 1];
      top.pendingClassExpr = false;
      i += 1;
      if (top.ternaryDepth > 0) {
        top.ternaryDepth -= 1;
        prevType = 'expr-op';
      } else if (top.kind === 'obj-brace') {
        prevType = 'expr-op';
      } else {
        prevType = 'stmt-start';
      }
      continue;
    }
    if (ch === '*' && src[i + 1] !== '*' && prevType === 'fn-expr') {
      i += 1;
      prevType = 'fn-expr';
      continue;
    }

    i += 1;
    prevType = 'expr-op';
  }

  return specs;
}

export function checkZeroExternalDependencies({ rootDir = PLUGIN_ROOT, pkg = null } = {}) {
  const issues = [];
  const resolvedPkg =
    pkg || JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));

  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    const bag = resolvedPkg?.[field];
    if (bag && typeof bag === 'object' && !Array.isArray(bag)) {
      const keys = Object.keys(bag);
      if (keys.length > 0) {
        issues.push(`package.json declares disallowed ${field}: ${keys.join(', ')}`);
      }
    }
  }

  const jsFiles = [
    ...walkFilesByExt(path.join(rootDir, 'server'), ['.mjs', '.js']),
    ...walkFilesByExt(path.join(rootDir, 'scripts'), ['.mjs', '.js']),
    ...walkFilesByExt(path.join(rootDir, 'tests'), ['.mjs', '.js']),
    ...walkFilesByExt(path.join(rootDir, 'ui'), ['.mjs', '.js']),
  ];
  const uiMarkupFiles = walkFilesByExt(path.join(rootDir, 'ui'), ['.html', '.css']);

  const staticRe = /^\s*(?:import|export)\s+(?:[^;'"`]*?\s+from\s+)?(['"])([^'"]+)\1/gm;

  for (const absPath of jsFiles) {
    const relPath = path.relative(rootDir, absPath).replace(/\\/g, '/');
    const content = fs.readFileSync(absPath, 'utf8');
    const seen = new Set();
    const recordSpec = (spec) => {
      if (spec.startsWith('node:') || spec.startsWith('./') || spec.startsWith('../')) return;
      if (seen.has(spec)) return;
      seen.add(spec);
      issues.push(
        `${relPath}: disallowed external import "${spec}" (only node:* and relative imports are permitted)`
      );
    };

    for (const match of content.matchAll(staticRe)) {
      recordSpec(match[2]);
    }
    for (const spec of findDynamicImportSpecs(content)) {
      recordSpec(spec);
    }
  }

  for (const absPath of uiMarkupFiles) {
    const relPath = path.relative(rootDir, absPath).replace(/\\/g, '/');
    const content = fs.readFileSync(absPath, 'utf8');
    if (relPath.endsWith('.html')) {
      for (const m of content.matchAll(/<(?:script|link)\b[^>]*(?:src|href)\s*=\s*['"](https?:\/\/[^'"]+)['"]/gi)) {
        issues.push(`${relPath}: disallowed external UI resource "${m[1]}" (UI must stay offline and zero-dependency)`);
      }
    } else if (relPath.endsWith('.css')) {
      for (const m of content.matchAll(/@import\s+(?:url\s*\(\s*)?['"]?(https?:\/\/[^'"\s)]+)/gi)) {
        issues.push(`${relPath}: disallowed external CSS @import "${m[1]}" (UI must stay offline and zero-dependency)`);
      }
    }
  }

  return { issues, scannedFiles: jsFiles.length + uiMarkupFiles.length };
}

function slugifyGithubHeading(text) {
  return text
    .trim()
    .toLowerCase()
    .replace(/[`*_~[\]()]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-');
}

export function listSkillMarkdownFiles(rootDir = PLUGIN_ROOT) {
  const skillsDir = path.join(rootDir, 'skills');
  if (!fs.existsSync(skillsDir)) return [];
  const results = [];
  for (const ent of fs.readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!ent.isDirectory()) continue;
    const skillPath = path.join(skillsDir, ent.name, 'SKILL.md');
    if (fs.existsSync(skillPath) && fs.statSync(skillPath).isFile()) {
      results.push(`skills/${ent.name}/SKILL.md`);
    }
  }
  return results;
}

export function checkSkillsConsistency({
  rootDir = PLUGIN_ROOT,
  tools = TOOLS,
  skillFiles = null,
} = {}) {
  const issues = [];
  const targetFiles = Array.isArray(skillFiles) ? skillFiles : listSkillMarkdownFiles(rootDir);
  const allToolNames = new Set(tools.map((tool) => tool.name));
  const modelNames = new Set(tools.filter(modelVisible).map((tool) => tool.name));
  const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
  let scannedFiles = 0;

  for (const rel of targetFiles) {
    const absPath = path.join(rootDir, ...rel.split('/'));
    if (!fs.existsSync(absPath)) {
      issues.push(`${rel}: skill file does not exist`);
      continue;
    }
    scannedFiles += 1;
    const rawBytes = fs.readFileSync(absPath);
    if (rawBytes.length >= 3 && rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf) {
      issues.push(`${rel}: must not have a UTF-8 BOM`);
    }
    if (rawBytes.includes(0x0d)) {
      issues.push(`${rel}: must use LF line endings`);
    }
    let text;
    try {
      text = utf8Decoder.decode(rawBytes);
    } catch {
      issues.push(`${rel}: invalid UTF-8 encoding`);
      continue;
    }
    const normalized = text.replace(/\r\n/g, '\n');
    const fmMatch = normalized.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
    if (!fmMatch) {
      issues.push(`${rel}: missing valid YAML frontmatter`);
      continue;
    }
    const frontmatter = {};
    for (const line of fmMatch[1].split('\n')) {
      if (!line.trim()) continue;
      const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.+)$/);
      if (!kv) {
        issues.push(`${rel}: invalid frontmatter line "${line}"`);
        continue;
      }
      frontmatter[kv[1]] = kv[2].trim();
    }
    const dirName = path.basename(path.dirname(absPath));
    if (frontmatter.name !== dirName) {
      issues.push(`${rel}: frontmatter name "${frontmatter.name || ''}" does not match directory "${dirName}"`);
    }
    if (typeof frontmatter.description !== 'string' || !frontmatter.description.trim()) {
      issues.push(`${rel}: frontmatter description is required`);
    }
    const body = fmMatch[2];
    if (!body.trim()) {
      issues.push(`${rel}: markdown instructions body is empty`);
    }

    const seenBad = new Set();
    const recordToolRef = (token) => {
      if (modelNames.has(token) || RULES_NON_TOOL_TOKENS.has(token) || seenBad.has(token)) {
        return;
      }
      seenBad.add(token);
      if (allToolNames.has(token)) {
        issues.push(`${rel}: references app-only tool "${token}" (must be model-visible)`);
      } else {
        issues.push(`${rel}: references unknown tool or identifier "${token}"`);
      }
    };

    const bodyNoFences = body.replace(/^```[\s\S]*?^```/gm, '');
    for (const match of bodyNoFences.matchAll(/`([a-z][a-z0-9]*_[a-z0-9_]+)`/g)) {
      recordToolRef(match[1]);
    }
    for (const match of body.matchAll(/\bToolName\s*:\s*['"]([a-z][a-z0-9_]+)['"]/g)) {
      recordToolRef(match[1]);
    }
  }

  return { issues, scannedFiles };
}

export function checkMarkdownLinks({
  rootDir = PLUGIN_ROOT,
  files = null,
} = {}) {
  const targetFiles = Array.isArray(files)
    ? files
    : ['README.md', 'AGENTS.md', 'rules/AGENTS.md', ...listSkillMarkdownFiles(rootDir)];
  const issues = [];
  let scannedFiles = 0;

  for (const rel of targetFiles) {
    const absPath = path.join(rootDir, rel);
    if (!fs.existsSync(absPath)) continue;
    scannedFiles += 1;
    const raw = fs.readFileSync(absPath, 'utf8');
    const withoutFences = raw.replace(/^```[\s\S]*?^```/gm, '');
    const anchors = new Set();
    const counts = new Map();
    for (const m of withoutFences.matchAll(/^#{1,6}\s+(.+)$/gm)) {
      const base = slugifyGithubHeading(m[1]);
      if (!base) continue;
      const n = counts.get(base) || 0;
      counts.set(base, n + 1);
      anchors.add(n === 0 ? base : `${base}-${n}`);
    }

    const scannable = withoutFences.replace(/`[^`\n]+`/g, '');
    const linkRe = /(?:\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)|\b(?:src|srcset)="([^"]+)")/g;
    for (const m of scannable.matchAll(linkRe)) {
      const rawTarget = (m[1] || m[2] || '').trim();
      if (!rawTarget || /^(?:https?:|mailto:|data:)/i.test(rawTarget)) continue;
      if (rawTarget.startsWith('#')) {
        let slug = rawTarget.slice(1);
        try {
          slug = decodeURIComponent(slug);
        } catch {
          // Keep raw fragment if malformed percent-encoding.
        }
        if (!anchors.has(slug.toLowerCase())) {
          issues.push(`${rel}: broken heading anchor "${rawTarget}"`);
        }
        continue;
      }
      const [filePart] = rawTarget.split('#');
      if (!filePart) continue;
      const resolved = path.resolve(path.dirname(absPath), filePart);
      if (!fs.existsSync(resolved)) {
        issues.push(`${rel}: broken relative link "${rawTarget}"`);
      }
    }
  }

  return { issues, scannedFiles };
}

export function checkPowerShellHelper({ rootDir = PLUGIN_ROOT, parseAst = IS_WIN } = {}) {
  const helperPath = path.join(rootDir, 'server', 'win-shell-helper.ps1');
  const buf = fs.readFileSync(helperPath);
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] > 0x7f) {
      throw new Error(`win-shell-helper.ps1 has non-ASCII byte 0x${buf[i].toString(16)} at offset ${i}`);
    }
  }
  if (parseAst && IS_WIN) {
    const parseCmd = [
      '$errors = $null;',
      '$tokens = $null;',
      `[void][System.Management.Automation.Language.Parser]::ParseFile('${helperPath.replace(/'/g, "''")}', [ref]$tokens, [ref]$errors);`,
      'if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 }',
    ].join(' ');
    execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', parseCmd], {
      stdio: 'pipe',
    });
  }
}

function inspectPluginDataDir() {
  const candidates = [
    path.join(getAppDataDir(), 'plugin_data', 'win-explorer'),
    path.join(os.homedir(), '.gemini', 'config', 'plugin_data', 'win-explorer'),
  ];
  const existing = candidates.find((p) => fs.existsSync(p));
  if (!existing) return null;

  let pastedCount = 0;
  let pastedBytes = 0;
  const imgDir = path.join(existing, 'pasted-images');
  if (fs.existsSync(imgDir)) {
    for (const ent of fs.readdirSync(imgDir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      pastedCount += 1;
      try {
        pastedBytes += fs.statSync(path.join(imgDir, ent.name)).size;
      } catch {
        // Ignore stat failure.
      }
    }
  }
  return { dir: existing, pastedCount, pastedBytes };
}

export function runDoctor({ strict = false, skipPs = false, skipBuildCheck = false, destDirOverride = null } = {}) {
  const errors = [];

  if (!skipBuildCheck) {
    try {
      const version = getSyncedVersion();
      const built = buildAll({ checkOnly: true });
      process.stdout.write(`[OK] Version v${version} synced; ${built.length} dist/*.html artifacts & UI contracts valid\n`);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  try {
    const { issues, toolCount, modelVisibleCount, eagerCount } = checkConfigAndRulesConsistency();
    if (issues.length > 0) {
      errors.push(...issues);
    } else {
      process.stdout.write(
        `[OK] Config & rules aligned (${toolCount} MCP tools, ${modelVisibleCount} model-visible, ${eagerCount} eager)\n`
      );
    }
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }

  try {
    const { issues, scannedFiles } = checkZeroExternalDependencies();
    if (issues.length > 0) {
      errors.push(...issues);
    } else {
      process.stdout.write(`[OK] Zero-dependency check passed (${scannedFiles} server/scripts/tests/ui files)\n`);
    }
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }

  try {
    const { issues, scannedFiles } = checkSkillsConsistency();
    if (issues.length > 0) {
      errors.push(...issues);
    } else {
      process.stdout.write(`[OK] Skills valid (${scannedFiles} files)\n`);
    }
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }

  try {
    const { issues, scannedFiles } = checkMarkdownLinks();
    if (issues.length > 0) {
      errors.push(...issues);
    } else {
      process.stdout.write(`[OK] Markdown links valid (${scannedFiles} files)\n`);
    }
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }

  try {
    checkPowerShellHelper({ parseAst: !skipPs });
    process.stdout.write(
      skipPs
        ? '[OK] server/win-shell-helper.ps1 pure ASCII valid (PowerShell AST skipped)\n'
        : '[OK] server/win-shell-helper.ps1 pure ASCII & PowerShell AST valid\n'
    );
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }

  const syncProblem = reportRuntimeSync(diffRuntimeSync(PLUGIN_ROOT, destDirOverride));
  if (syncProblem && strict) errors.push(syncProblem);

  const dataStats = inspectPluginDataDir();
  if (dataStats) {
    const kb = (dataStats.pastedBytes / 1024).toFixed(1);
    process.stdout.write(`[INFO] Plugin data: ${dataStats.dir} (pasted-images: ${dataStats.pastedCount} files, ${kb} KB)\n`);
  }

  if (errors.length > 0) {
    for (const e of errors) process.stderr.write(`[FAIL] ${e}\n`);
    return { ok: false, errors };
  }
  return { ok: true, errors: [] };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const strict = process.argv.includes('--strict');
  const skipPs = process.argv.includes('--skip-ps');
  const res = runDoctor({ strict, skipPs });
  if (!res.ok) process.exit(1);
}
