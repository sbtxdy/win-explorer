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
  'ui/shared/motion.js',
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
      'ui/browser/state.js',
      'ui/browser/quick-look-shared.js',
      'ui/browser/pdf-preview.js',
      'ui/browser/sqlite-preview.js',
      'ui/browser/archive-preview.js',
      'ui/browser/media-preview.js',
      'ui/browser/doc-preview.js',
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
      target.sharedCss,
      target.pageCss,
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

const REQUIRED_BLOCK_PLACEHOLDERS = [
  '/*__SHARED_CSS__*/',
  '/*__PAGE_CSS__*/',
  '/*__SHARED_JS__*/',
  '/*__PAGE_JS__*/',
];
const KNOWN_BLOCK_PLACEHOLDERS = new Set(REQUIRED_BLOCK_PLACEHOLDERS);

export function assembleHtml({ template, sharedCss, pageCss, sharedScripts, pageScripts, version, rootDir = ROOT }) {
  const templateHtml = readText(template, rootDir);
  const sharedCssText = readText(sharedCss, rootDir).trim();
  const pageCssText = readText(pageCss, rootDir).trim();
  const sharedEntries = sharedScripts.map((relPath) => ({ relPath, code: readText(relPath, rootDir).trim() }));
  const pageEntries = pageScripts.map((relPath) => ({ relPath, code: readText(relPath, rootDir).trim() }));

  const allEntries = [...sharedEntries, ...pageEntries];
  validateDomIds(templateHtml, allEntries, template);
  validateAppToolCalls(allEntries);
  validateSharedExports(sharedEntries, pageEntries, template);

  for (const [cssRel, cssText] of [[sharedCss, sharedCssText], [pageCss, pageCssText]]) {
    if (/<\/style(?=[\s/>])/i.test(cssText)) {
      throw new Error(`${cssRel}: CSS asset must not contain closing </style> tag`);
    }
  }
  for (const { relPath, code } of allEntries) {
    if (/<\/script(?=[\s/>])/i.test(code)) {
      throw new Error(`${relPath}: JS asset must not contain closing </script> tag`);
    }
  }

  for (const m of templateHtml.matchAll(/\/\*__[A-Z_]+__\*\//g)) {
    if (!KNOWN_BLOCK_PLACEHOLDERS.has(m[0])) {
      throw new Error(`Unreplaced build placeholder ${m[0]} in ${template}`);
    }
  }

  const sharedJsText = sharedEntries
    .map(({ relPath, code }) => wrapIife(relPath, code))
    .join('\n\n');
  const pageJsJoined = pageEntries
    .map(({ relPath, code }) => `// --- ${relPath} ---\n${code}`)
    .join('\n\n');
  const pageJsText = `(function () {\n${pageJsJoined}\n})();`;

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

export function buildAll({ checkOnly = false, rootDir = ROOT, targets = TARGETS } = {}) {
  const version = getSyncedVersion(rootDir);
  validateUiSourceCoverage(rootDir, targets);
  const assembled = [];
  for (const target of targets) {
    const html = assembleHtml({ ...target, version, rootDir });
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
  const results = buildAll({ checkOnly });
  const verb = checkOnly ? 'Verified' : 'Built';
  for (const r of results) {
    process.stdout.write(`[OK] ${verb} ${r.outPath} (${r.bytes} bytes, v${r.version})\n`);
  }
}
