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

const SHARED_SCRIPTS = [
  'ui/shared/rpc.js',
  'ui/shared/actions.js',
  'ui/shared/context-menu.js',
  'ui/shared/item-ui.js',
];

export const TARGETS = [
  {
    name: 'inline',
    outPath: 'dist/inline.html',
    template: 'ui/inline/template.html',
    sharedCss: 'ui/shared/theme.css',
    pageCss: 'ui/inline/inline.css',
    sharedScripts: SHARED_SCRIPTS,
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
    sharedCss: 'ui/shared/theme.css',
    pageCss: 'ui/browser/browser.css',
    sharedScripts: SHARED_SCRIPTS,
    pageScripts: [
      'ui/browser/addon-host.js',
      'ui/browser/state.js',
      'ui/browser/render.js',
      'ui/browser/events.js',
    ],
  },
  {
    name: 'question',
    outPath: 'dist/question.html',
    template: 'ui/question/template.html',
    sharedCss: 'ui/shared/theme.css',
    pageCss: 'ui/question/question.css',
    sharedScripts: SHARED_SCRIPTS,
    pageScripts: [
      'ui/question/state.js',
      'ui/question/render.js',
      'ui/question/events.js',
    ],
  },
];

function readText(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8').replace(/\r\n/g, '\n');
}

export function getSyncedVersion() {
  const pluginMeta = JSON.parse(readText('plugin.json'));
  const pkgMeta = JSON.parse(readText('package.json'));
  const pluginVer = typeof pluginMeta.version === 'string' ? pluginMeta.version.trim() : '';
  const pkgVer = typeof pkgMeta.version === 'string' ? pkgMeta.version.trim() : '';

  if (!pluginVer) {
    throw new Error('plugin.json is missing a valid "version" field');
  }
  if (pkgVer && pkgVer !== pluginVer) {
    throw new Error(`Version mismatch: plugin.json (${pluginVer}) !== package.json (${pkgVer})`);
  }
  return pluginVer;
}

export function extractTemplateIds(templateHtml) {
  const ids = new Set();
  for (const m of templateHtml.matchAll(/\bid="([^"]+)"/g)) {
    ids.add(m[1]);
  }
  return ids;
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
    for (const m of code.matchAll(/const\s*\{([^}]+)\}\s*=\s*window\.(WinExplorer[A-Za-z0-9_]+)/g)) {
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
    for (const m of code.matchAll(/window\.(WinExplorer[A-Za-z0-9_]+)\.([A-Za-z_$][A-Za-z0-9_$]*)/g)) {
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
  for (const { relPath, code } of entries) {
    for (const match of code.matchAll(/\bcallServerTool\s*\(\s*(['"`])([^'"`]+)\1/g)) {
      if (!callable.has(match[2])) {
        throw new Error(`${relPath}: tool "${match[2]}" is unknown or unavailable to the app`);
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

function assembleHtml({ template, sharedCss, pageCss, sharedScripts, pageScripts, version }) {
  const templateHtml = readText(template);
  const sharedCssText = readText(sharedCss).trim();
  const pageCssText = readText(pageCss).trim();
  const sharedEntries = sharedScripts.map((relPath) => ({ relPath, code: readText(relPath).trim() }));
  const pageEntries = pageScripts.map((relPath) => ({ relPath, code: readText(relPath).trim() }));

  const allEntries = [...sharedEntries, ...pageEntries];
  validateDomIds(templateHtml, allEntries, template);
  validateAppToolCalls(allEntries);
  validateSharedExports(sharedEntries, pageEntries, template);

  const sharedJsText = sharedEntries
    .map(({ relPath, code }) => wrapIife(relPath, code))
    .join('\n\n');
  const pageJsJoined = pageEntries
    .map(({ relPath, code }) => `// --- ${relPath} ---\n${code}`)
    .join('\n\n');
  const pageJsText = `(function () {\n${pageJsJoined}\n})();`;

  let html = insertGeneratedBanner(templateHtml);
  const replacements = [
    ['/*__SHARED_CSS__*/', sharedCssText],
    ['/*__PAGE_CSS__*/', pageCssText],
    ['/*__SHARED_JS__*/', sharedJsText],
    ['/*__PAGE_JS__*/', pageJsText],
  ];

  for (const [token, value] of replacements) {
    if (!html.includes(token)) {
      throw new Error(`Missing placeholder ${token} in ${template}`);
    }
    html = html.replace(token, () => value);
  }

  html = html.replaceAll('__APP_VERSION__', version);

  const leftover = html.match(/\/\*__[A-Z_]+__\*\/|__APP_VERSION__/);
  if (leftover) {
    throw new Error(`Unreplaced build placeholder ${leftover[0]} in ${template}`);
  }
  return `${html.trimEnd()}\n`;
}

export function buildAll({ checkOnly = false } = {}) {
  const version = getSyncedVersion();
  const results = [];
  for (const target of TARGETS) {
    const html = assembleHtml({ ...target, version });
    validateInlineScripts(html, target.outPath);
    const absOut = path.join(ROOT, target.outPath);

    if (checkOnly) {
      if (!fs.existsSync(absOut)) {
        throw new Error(`Missing built artifact: ${target.outPath}`);
      }
      const existing = fs.readFileSync(absOut, 'utf8').replace(/\r\n/g, '\n');
      if (existing !== html) {
        throw new Error(`Out-of-date artifact: ${target.outPath} (run "npm run build")`);
      }
    } else {
      fs.mkdirSync(path.dirname(absOut), { recursive: true });
      fs.writeFileSync(absOut, html, 'utf8');
    }

    results.push({ outPath: target.outPath, bytes: Buffer.byteLength(html, 'utf8'), version });
  }
  validateOptionalAddons({ checkOnly });
  return results;
}

export function validateOptionalAddons({ checkOnly = false } = {}) {
  const addonsDir = path.join(ROOT, 'ui/browser/addons');
  if (!fs.existsSync(addonsDir)) return [];
  const distAddonsDir = path.join(ROOT, 'dist/addons');
  const checked = [];
  for (const name of fs.readdirSync(addonsDir).sort()) {
    if (!name.endsWith('.js')) continue;
    const rel = `ui/browser/addons/${name}`;
    const code = readText(rel);
    new vm.Script(`(function () {\n${code}\n})();`, { filename: rel });
    const dstPath = path.join(distAddonsDir, name);
    if (checkOnly) {
      if (!fs.existsSync(dstPath)) {
        throw new Error(`Missing built addon artifact: dist/addons/${name}`);
      }
      const existing = fs.readFileSync(dstPath, 'utf8').replace(/\r\n/g, '\n');
      if (existing !== code) {
        throw new Error(`Out-of-date addon artifact: dist/addons/${name} (run "npm run build")`);
      }
    } else {
      fs.mkdirSync(distAddonsDir, { recursive: true });
      fs.writeFileSync(dstPath, code, 'utf8');
    }
    checked.push({ rel, bytes: Buffer.byteLength(code, 'utf8') });
  }
  return checked;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const checkOnly = process.argv.includes('--check');
  const results = buildAll({ checkOnly });
  const verb = checkOnly ? 'Verified' : 'Built';
  for (const r of results) {
    process.stdout.write(`[OK] ${verb} ${r.outPath} (${r.bytes} bytes, v${r.version})\n`);
  }
}
