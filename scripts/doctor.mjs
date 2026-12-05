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

function findDynamicImportSpecs(content) {
  const specs = [];
  let i = 0;
  const len = content.length;
  let state = 'code';
  let quote = '';
  const isIdentChar = (ch) => /[A-Za-z0-9_$.]/.test(ch);

  while (i < len) {
    const ch = content[i];
    const next = content[i + 1];
    if (state === 'line_comment') {
      if (ch === '\n') state = 'code';
      i += 1;
      continue;
    }
    if (state === 'block_comment') {
      if (ch === '*' && next === '/') {
        state = 'code';
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (state === 'string') {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) state = 'code';
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      state = 'line_comment';
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      state = 'block_comment';
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      state = 'string';
      quote = ch;
      i += 1;
      continue;
    }
    if ((ch === 'i' || ch === 'r') && (i === 0 || !isIdentChar(content[i - 1]))) {
      const kw = content.startsWith('import', i) ? 'import' : content.startsWith('require', i) ? 'require' : '';
      if (kw && !isIdentChar(content[i + kw.length] || '')) {
        let j = i + kw.length;
        while (j < len && /\s/.test(content[j])) j += 1;
        if (content[j] === '(') {
          j += 1;
          while (j < len && /\s/.test(content[j])) j += 1;
          const q = content[j];
          if (q === "'" || q === '"') {
            let k = j + 1;
            let spec = '';
            while (k < len && content[k] !== q && content[k] !== '\n') {
              if (content[k] === '\\') {
                k += 2;
                continue;
              }
              spec += content[k];
              k += 1;
            }
            if (content[k] === q) {
              let m = k + 1;
              while (m < len && /\s/.test(content[m])) m += 1;
              if (content[m] === ')') specs.push(spec);
            }
          }
        }
        i += kw.length;
        continue;
      }
    }
    i += 1;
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

export function checkMarkdownLinks({
  rootDir = PLUGIN_ROOT,
  files = ['README.md', 'AGENTS.md', 'rules/AGENTS.md'],
} = {}) {
  const issues = [];
  let scannedFiles = 0;

  for (const rel of files) {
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
