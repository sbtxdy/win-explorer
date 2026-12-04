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

  return {
    issues,
    toolCount: tools.length,
    modelVisibleCount: modelVisibleTools.length,
    eagerCount: Object.values(explorerTools).filter((t) => t?.eager).length,
  };
}

function walkScriptFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkScriptFiles(full, out);
    else if (ent.isFile() && (ent.name.endsWith('.mjs') || ent.name.endsWith('.js'))) out.push(full);
  }
  return out;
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

  const files = [
    ...walkScriptFiles(path.join(rootDir, 'server')),
    ...walkScriptFiles(path.join(rootDir, 'scripts')),
  ];

  const staticRe = /^\s*(?:import|export)\s+(?:[^;'"`]*?\s+from\s+)?(['"])([^'"]+)\1/gm;
  const dynamicRe = /(?<![.$\w])(?:import|require)\s*\(\s*(['"])([^'"]+)\1\s*\)/g;

  for (const absPath of files) {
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
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
      for (const match of line.matchAll(dynamicRe)) {
        recordSpec(match[2]);
      }
    }
  }

  return { issues, scannedFiles: files.length };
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
      process.stdout.write(`[OK] Zero-dependency check passed (${scannedFiles} server/scripts modules)\n`);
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
