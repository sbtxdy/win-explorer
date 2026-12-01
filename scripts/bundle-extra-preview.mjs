import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const VENDOR_ROOT = path.join(ROOT, 'vendor', 'dsh-preview-extra');

const IMPORT_NAMED = /^import\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"];?$/;
const IMPORT_STAR = /^import\s*\*\s*as\s*([A-Za-z_$][\w$]*)\s*from\s*['"]([^'"]+)['"];?$/;
const IMPORT_SIDE = /^import\s*['"]([^'"]+)['"];?$/;
const EXPORT_FROM = /^export\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"];?$/;
const EXPORT_LIST = /^export\s*\{([^}]*)\};?$/;
const EXPORT_FN = /^export\s+(async\s+)?function\s+([A-Za-z_$][\w$]*)/;
const EXPORT_CLASS = /^export\s+class\s+([A-Za-z_$][\w$]*)/;
const EXPORT_DECL = /^export\s+(const|let|var)\s+([A-Za-z_$][\w$]*)/;

function isComplete(text) {
  if (/^import\s*['"][^'"]+['"];?$/.test(text)) return true;
  if (/^import\s*\*/.test(text)) return /from\s*['"][^'"]+['"];?$/.test(text);
  if (/^import\s*\{/.test(text)) return /from\s*['"][^'"]+['"];?$/.test(text);
  if (/^export\s*\{/.test(text)) {
    if (/^export\s*\{[^}]*\}\s*;?$/.test(text)) return true;
    return /from\s*['"][^'"]+['"];?$/.test(text);
  }
  return true;
}

function takeStatement(lines, start) {
  let text = lines[start].trim();
  let i = start;
  while (i + 1 < lines.length && !isComplete(text) && i - start < 40) {
    i += 1;
    text += ' ' + lines[i].trim();
  }
  return { text, end: i };
}

function clauseOf(list) {
  return list
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const [imported, local] = part.split(/\s+as\s+/);
      return imported === local || local === undefined ? imported : `${imported}: ${local}`;
    })
    .join(', ');
}

function exportList(list) {
  return list
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const [local, exported] = part.split(/\s+as\s+/);
      return { local, exported: exported ?? local };
    });
}

export function buildExtraEnginesScript(vendorRoot = VENDOR_ROOT) {
  const modules = new Map();
  const idOf = (abs) => path.relative(vendorRoot, abs).split(path.sep).join('/');

  function resolveLocal(id, dir, spec) {
    if (!spec.startsWith('./') && !spec.startsWith('../')) {
      throw new Error(`[bundle-extra] ${id}: only relative imports are supported, got ${spec}`);
    }
    return readModule(path.resolve(dir, spec));
  }

  function transform(id, raw, abs) {
    const dir = path.dirname(abs);
    const lines = raw.split(/\r?\n/);
    const prelude = [];
    const exportNames = [];
    const body = [];

    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();

      if (/^import\b/.test(trimmed) || /^export\s*\{/.test(trimmed)) {
        const { text, end } = takeStatement(lines, i);
        i = end;
        let m;
        if ((m = IMPORT_NAMED.exec(text))) {
          const target = resolveLocal(id, dir, m[2]);
          prelude.push(`const { ${clauseOf(m[1])} } = __require(${JSON.stringify(target)});`);
        } else if ((m = IMPORT_STAR.exec(text))) {
          const target = resolveLocal(id, dir, m[2]);
          prelude.push(`const ${m[1]} = __require(${JSON.stringify(target)});`);
        } else if ((m = IMPORT_SIDE.exec(text))) {
          const target = resolveLocal(id, dir, m[1]);
          prelude.push(`__require(${JSON.stringify(target)});`);
        } else if ((m = EXPORT_FROM.exec(text))) {
          const target = resolveLocal(id, dir, m[2]);
          const ns = `__re${prelude.length}`;
          prelude.push(`const ${ns} = __require(${JSON.stringify(target)});`);
          for (const entry of exportList(m[1])) {
            exportNames.push({ exported: entry.exported, local: `${ns}.${entry.local}` });
          }
        } else if ((m = EXPORT_LIST.exec(text))) {
          for (const entry of exportList(m[1])) exportNames.push(entry);
        } else {
          throw new Error(`[bundle-extra] ${id}: unsupported import/export form: ${text}`);
        }
        continue;
      }

      if (trimmed.startsWith('export ')) {
        let m;
        if ((m = EXPORT_FN.exec(trimmed))) {
          exportNames.push({ exported: m[2], local: m[2] });
          body.push(lines[i].replace(/^export\s+/, ''));
          continue;
        }
        if ((m = EXPORT_CLASS.exec(trimmed))) {
          exportNames.push({ exported: m[1], local: m[1] });
          body.push(lines[i].replace(/^export\s+/, ''));
          continue;
        }
        if ((m = EXPORT_DECL.exec(trimmed))) {
          exportNames.push({ exported: m[2], local: m[2] });
          body.push(lines[i].replace(/^export\s+/, ''));
          continue;
        }
        throw new Error(`[bundle-extra] ${id}: unsupported export form: ${trimmed}`);
      }

      body.push(lines[i]);
    }

    const tail = exportNames
      .map((e) => `  __exports[${JSON.stringify(e.exported)}] = ${e.local};`)
      .join('\n');

    return [
      `__modules[${JSON.stringify(id)}] = function (module, exports) {`,
      '  "use strict";',
      '  const __exports = exports;',
      ...prelude.map((line) => `  ${line}`),
      body.join('\n'),
      tail,
      '};',
    ]
      .filter((line) => line !== '')
      .join('\n');
  }

  function readModule(abs) {
    const id = idOf(abs);
    if (modules.has(id)) return id;
    if (!fs.existsSync(abs)) {
      throw new Error(`[bundle-extra] missing module: ${id} (looked for ${abs})`);
    }
    const src = fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n');
    modules.set(id, transform(id, src, abs));
    return id;
  }

  const entryId = readModule(path.join(vendorRoot, 'entry.js'));
  const body = [...modules.values()].join('\n\n');
  const safeBody = body.replace(/<\/(script)/gi, '<\\/$1');

  return [
    'const __modules = Object.create(null);',
    'const __cache = Object.create(null);',
    'function __require(id) {',
    '  if (__cache[id] !== void 0) return __cache[id];',
    '  const factory = __modules[id];',
    '  if (factory === void 0) throw new Error("WinExplorerExtraEngines: unknown module " + id);',
    '  const mod = { exports: {} };',
    '  __cache[id] = mod.exports;',
    '  factory(mod, mod.exports);',
    '  __cache[id] = mod.exports;',
    '  return mod.exports;',
    '}',
    safeBody,
    `window.WinExplorerExtraEngines = __require(${JSON.stringify(entryId)});`,
  ].join('\n');
}
