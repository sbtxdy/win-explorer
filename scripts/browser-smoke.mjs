#!/usr/bin/env node
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { buildAll } from './build-ui.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, '..');

export const VALID_CARDS = ['inline', 'browser', 'question', 'card'];
export const VALID_THEMES = ['dark', 'light'];

export const CARD_DIST_FILES = {
  inline: 'dist/inline.html',
  browser: 'dist/app.html',
  question: 'dist/question.html',
  card: 'dist/card.html',
};

const CARD_FRAME_SPECS = {
  inline: { width: 680, initialHeight: 540, minHeight: 240, maxHeight: 820 },
  browser: { width: 980, initialHeight: 620, minHeight: 540, maxHeight: 740 },
  question: { width: 680, initialHeight: 720, minHeight: 300, maxHeight: 980 },
  card: { width: 680, initialHeight: 620, minHeight: 240, maxHeight: 920 },
};

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// ---------- CLI Parsing ----------

function splitListValues(raw) {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function parseCliArgs(argv = process.argv.slice(2), { rootDir = REPO_ROOT } = {}) {
  const rawCards = [];
  const rawThemes = [];
  let screenshots = false;
  let outDir = path.join(rootDir, 'docs');
  let build = false;
  let json = false;
  let browserPath = null;
  let help = false;

  const takeValue = (args, idx, flag) => {
    const val = args[idx + 1];
    if (val === undefined || val.startsWith('--')) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--screenshots') {
      screenshots = true;
    } else if (arg === '--build') {
      build = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--card') {
      rawCards.push(...splitListValues(takeValue(argv, i, '--card')));
      i += 1;
    } else if (arg.startsWith('--card=')) {
      rawCards.push(...splitListValues(arg.slice('--card='.length)));
    } else if (arg === '--theme') {
      rawThemes.push(...splitListValues(takeValue(argv, i, '--theme')));
      i += 1;
    } else if (arg.startsWith('--theme=')) {
      rawThemes.push(...splitListValues(arg.slice('--theme='.length)));
    } else if (arg === '--out-dir') {
      outDir = path.resolve(takeValue(argv, i, '--out-dir'));
      i += 1;
    } else if (arg.startsWith('--out-dir=')) {
      const val = arg.slice('--out-dir='.length).trim();
      if (!val) throw new Error('Missing value for --out-dir');
      outDir = path.resolve(val);
    } else if (arg === '--browser') {
      browserPath = takeValue(argv, i, '--browser').trim();
      i += 1;
    } else if (arg.startsWith('--browser=')) {
      const val = arg.slice('--browser='.length).trim();
      if (!val) throw new Error('Missing value for --browser');
      browserPath = val;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  const dedupeValidate = (items, valid, kind) => {
    if (items.length === 0) return [...valid];
    const out = [];
    for (const item of items) {
      if (!valid.includes(item)) {
        throw new Error(`Invalid ${kind} "${item}". Expected one of: ${valid.join(', ')}`);
      }
      if (!out.includes(item)) out.push(item);
    }
    return out;
  };

  return {
    cards: dedupeValidate(rawCards, VALID_CARDS, 'card'),
    themes: dedupeValidate(rawThemes, VALID_THEMES, 'theme'),
    screenshots,
    outDir,
    build,
    json,
    browserPath,
    help,
  };
}

// ---------- Browser Detection ----------

export function getBrowserCandidates({ env = process.env, platform = process.platform } = {}) {
  const candidates = [];
  if (platform === 'win32') {
    const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const pf = env.ProgramFiles || 'C:\\Program Files';
    const localAppData = env.LOCALAPPDATA || '';
    candidates.push(
      path.win32.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.win32.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
    );
    if (localAppData) {
      candidates.push(path.win32.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    }
    candidates.push(
      path.win32.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.win32.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe')
    );
    if (localAppData) {
      candidates.push(path.win32.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    }
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium'
    );
  } else {
    candidates.push(
      '/usr/bin/microsoft-edge',
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser'
    );
  }
  return [...new Set(candidates.filter(Boolean))];
}

export function resolveBrowserPath({
  env = process.env,
  existsSync = fs.existsSync,
  platform = process.platform,
  explicitPath = null,
} = {}) {
  const override = (explicitPath || env.WIN_EXPLORER_BROWSER || '').trim();
  if (override) {
    if (!existsSync(override)) {
      throw new Error(`Configured browser binary not found: ${override}`);
    }
    return override;
  }
  for (const candidate of getBrowserCandidates({ env, platform })) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

// ---------- Pure-Node PNG Helpers ----------

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

export function createSamplePngBuffer({ width = 128, height = 84, theme = 'dark' } = {}) {
  const isDark = theme === 'dark';
  const bg = isDark ? [20, 22, 28] : [245, 247, 251];
  const card = isDark ? [32, 35, 44] : [255, 255, 255];
  const border = isDark ? [56, 62, 78] : [214, 220, 232];
  const accent = isDark ? [64, 156, 255] : [0, 113, 227];
  const green = isDark ? [48, 209, 88] : [27, 127, 75];
  const line = isDark ? [74, 80, 96] : [188, 196, 210];
  const subLine = isDark ? [52, 57, 70] : [222, 227, 236];

  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  const pad = Math.max(4, Math.floor(Math.min(width, height) * 0.1));

  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter: None
    for (let x = 0; x < width; x += 1) {
      let rgb = bg;
      const inCard = x >= pad && x < width - pad && y >= pad && y < height - pad;
      if (inCard) {
        const onBorder = x === pad || x === width - pad - 1 || y === pad || y === height - pad - 1;
        if (onBorder) {
          rgb = border;
        } else {
          rgb = card;
          const ry = y - pad;
          const rx = x - pad;
          const cw = width - pad * 2;
          const ch = height - pad * 2;
          // Header strip
          if (ry < Math.floor(ch * 0.24)) {
            rgb = isDark ? [39, 43, 54] : [244, 246, 250];
            // Accent pill on top-left
            if (ry >= 5 && ry <= 10 && rx >= 8 && rx <= Math.floor(cw * 0.28)) {
              rgb = accent;
            }
          } else if (ry >= Math.floor(ch * 0.36) && ry <= Math.floor(ch * 0.44)) {
            if (rx >= 8 && rx <= 14) rgb = green;
            else if (rx >= 20 && rx <= Math.floor(cw * 0.72)) rgb = line;
          } else if (ry >= Math.floor(ch * 0.56) && ry <= Math.floor(ch * 0.64)) {
            if (rx >= 8 && rx <= 14) rgb = accent;
            else if (rx >= 20 && rx <= Math.floor(cw * 0.58)) rgb = subLine;
          } else if (ry >= Math.floor(ch * 0.76) && ry <= Math.floor(ch * 0.84)) {
            if (rx >= 8 && rx <= 14) rgb = accent;
            else if (rx >= 20 && rx <= Math.floor(cw * 0.66)) rgb = line;
          }
        }
      }
      const px = rowStart + 1 + x * 4;
      raw[px] = rgb[0];
      raw[px + 1] = rgb[1];
      raw[px + 2] = rgb[2];
      raw[px + 3] = 255;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = deflateSync(raw, { level: 6 });
  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export function createSamplePngDataUrl(options = {}) {
  return `data:image/png;base64,${createSamplePngBuffer(options).toString('base64')}`;
}

export function isValidPngBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 24 && buf.subarray(0, 8).equals(PNG_SIGNATURE);
}

export function readPngDimensions(buf) {
  if (!isValidPngBuffer(buf)) return null;
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

// ---------- Theme Variables & Mock Payloads ----------

export function getThemeVariables(theme) {
  if (theme === 'light') {
    return {
      '--color-background-primary': '#ffffff',
      '--color-background-secondary': '#f5f5f7',
      '--color-background-tertiary': '#e8e8ed',
      '--color-background-info': '#ebf3fe',
      '--color-background-danger': '#ffefef',
      '--color-background-success': '#eaf8ef',
      '--color-background-warning': '#fff4e0',
      '--color-text-primary': '#1d1d1f',
      '--color-text-secondary': '#515154',
      '--color-text-tertiary': '#636366',
      '--color-text-info': '#0066cc',
      '--color-text-danger': '#c92a2a',
      '--color-text-success': '#1b7f4b',
      '--color-text-warning': '#ad5700',
      '--color-ring-primary': '#0071e3',
      '--color-accent-solid': '#0071e3',
      '--color-danger-solid': '#d70015',
      '--color-border-primary': 'rgba(0, 0, 0, 0.115)',
      '--color-border-secondary': 'rgba(0, 0, 0, 0.068)',
      '--color-border-strong': '#86868b',
    };
  }
  return {
    '--color-background-primary': '#141416',
    '--color-background-secondary': '#1c1c1e',
    '--color-background-tertiary': '#2c2c2e',
    '--color-background-info': '#14263d',
    '--color-background-danger': '#35181b',
    '--color-background-success': '#142c1e',
    '--color-background-warning': '#30220f',
    '--color-text-primary': '#f5f5f7',
    '--color-text-secondary': '#a1a1a6',
    '--color-text-tertiary': '#98989d',
    '--color-text-info': '#409cff',
    '--color-text-danger': '#ff6961',
    '--color-text-success': '#30d158',
    '--color-text-warning': '#ff9f0a',
    '--color-ring-primary': '#2997ff',
    '--color-accent-solid': '#0066cc',
    '--color-danger-solid': '#c81e2b',
    '--color-border-primary': 'rgba(255, 255, 255, 0.13)',
    '--color-border-secondary': 'rgba(255, 255, 255, 0.08)',
    '--color-border-strong': '#8e8e93',
  };
}

export function buildMockPayloads({ theme = 'dark', nowMs = Date.now() } = {}) {
  const repoRoot = 'D:\\workspace\\win-explorer';
  const pngThumb = createSamplePngDataUrl({ width: 140, height: 92, theme });
  const pngLarge = createSamplePngDataUrl({ width: 320, height: 200, theme });

  const min = 60 * 1000;
  const hour = 60 * min;

  // 1. Inline card payload (Git mode with branch ahead/behind, rich statuses, line badges, image thumb, word-level diff)
  const inlineItems = [
    {
      name: 'theme.css',
      path: `${repoRoot}\\ui\\shared\\theme.css`,
      relativePath: 'ui/shared/theme.css',
      parentDir: `${repoRoot}\\ui\\shared`,
      parentExists: true,
      ext: '.css',
      size: 46820,
      mtimeMs: nowMs - 2 * min,
      exists: true,
      isDirectory: false,
      fileUri: 'file:///D:/workspace/win-explorer/ui/shared/theme.css',
      location: 'L75-L128',
      status: { key: 'modified', label: '修改' },
      note: 'Apple HIG 表面层级与暗/亮对比度微调',
      git: {
        added: 42,
        deleted: 11,
        stage: 'unstaged',
        badge: { key: 'modified', label: '修改' },
        note: '未暂存',
      },
    },
    {
      name: 'browser-smoke.mjs',
      path: `${repoRoot}\\scripts\\browser-smoke.mjs`,
      relativePath: 'scripts/browser-smoke.mjs',
      parentDir: `${repoRoot}\\scripts`,
      parentExists: true,
      ext: '.mjs',
      size: 18420,
      mtimeMs: nowMs - 4 * min,
      exists: true,
      isDirectory: false,
      fileUri: 'file:///D:/workspace/win-explorer/scripts/browser-smoke.mjs',
      location: 'L1-L48',
      status: { key: 'added', label: '新增' },
      note: '零依赖 Chromium CDP 冒烟测试与截图生成器',
      git: {
        added: 186,
        deleted: 0,
        stage: 'staged',
        badge: { key: 'added', label: '新增' },
        note: '已暂存',
      },
    },
    {
      name: 'git.mjs',
      path: `${repoRoot}\\server\\git.mjs`,
      relativePath: 'server/git.mjs',
      parentDir: `${repoRoot}\\server`,
      parentExists: true,
      ext: '.mjs',
      size: 31240,
      mtimeMs: nowMs - 9 * min,
      exists: true,
      isDirectory: false,
      fileUri: 'file:///D:/workspace/win-explorer/server/git.mjs',
      location: 'L214-L246',
      status: { key: 'modified', label: '修改' },
      note: '补充分支 ahead/behind 状态与词级差异输出',
      git: {
        added: 28,
        deleted: 9,
        stage: 'partial',
        badge: { key: 'modified', label: '修改' },
        note: '部分暂存',
      },
    },
    {
      name: 'preview-inline-dark.png',
      path: `${repoRoot}\\docs\\preview-inline-dark.png`,
      relativePath: 'docs/preview-inline-dark.png',
      parentDir: `${repoRoot}\\docs`,
      parentExists: true,
      ext: '.png',
      size: 142600,
      mtimeMs: nowMs - 14 * min,
      exists: true,
      isDirectory: false,
      fileUri: 'file:///D:/workspace/win-explorer/docs/preview-inline-dark.png',
      status: { key: 'modified', label: '修改' },
      note: '更新暗色行内卡片高分预览图',
      git: {
        binary: true,
        added: 0,
        deleted: 0,
        stage: 'unstaged',
        badge: { key: 'modified', label: '修改' },
        note: '二进制改动',
      },
    },
    {
      name: 'doc-preview.js',
      path: `${repoRoot}\\ui\\browser\\doc-preview.js`,
      relativePath: 'ui/browser/doc-preview.js',
      parentDir: `${repoRoot}\\ui\\browser`,
      parentExists: true,
      ext: '.js',
      size: 39480,
      mtimeMs: nowMs - 28 * min,
      exists: true,
      isDirectory: false,
      fileUri: 'file:///D:/workspace/win-explorer/ui/browser/doc-preview.js',
      status: { key: 'renamed', label: '重命名' },
      note: '由 markdown-preview.js 合并重命名',
      git: {
        added: 14,
        deleted: 6,
        oldPath: `${repoRoot}\\ui\\browser\\markdown-preview.js`,
        stage: 'staged',
        badge: { key: 'renamed', label: '重命名' },
      },
    },
    {
      name: 'legacy-shot.mjs',
      path: `${repoRoot}\\scripts\\legacy-shot.mjs`,
      relativePath: 'scripts/legacy-shot.mjs',
      parentDir: `${repoRoot}\\scripts`,
      parentExists: true,
      ext: '.mjs',
      size: 0,
      mtimeMs: nowMs - 2 * hour,
      exists: false,
      isDirectory: false,
      status: { key: 'deleted', label: '删除' },
      note: '移除旧版手工截图辅助脚本',
      git: {
        added: 0,
        deleted: 64,
        stage: 'unstaged',
        badge: { key: 'deleted', label: '删除' },
      },
    },
  ];

  const inlineStructuredContent = {
    title: 'Git 改动：win-explorer@main',
    sourceDir: repoRoot,
    sourceMode: 'git',
    maxVisible: 8,
    diffWrap: true,
    groupByDir: false,
    items: inlineItems,
    git: {
      root: repoRoot,
      scope: repoRoot,
      base: null,
      branch: 'main',
      oid: '64bc86d',
      ahead: 2,
      behind: 1,
    },
    totalCount: inlineItems.length,
  };

  const inlineDiffsByPath = {
    [`${repoRoot}\\ui\\shared\\theme.css`.toLowerCase()]: {
      path: `${repoRoot}\\ui\\shared\\theme.css`,
      sections: [
        {
          label: '工作区未暂存改动',
          added: 3,
          deleted: 2,
          binary: false,
          truncated: false,
          hunks: [
            {
              header: '@@ -74,5 +74,6 @@ :root {',
              lines: [
                { t: ' ', o: 74, n: 74, s: '  /* Surface hierarchy (Apple HIG neutral grays) */' },
                { t: '-', o: 75, n: null, s: '  --bg-primary: light-dark(#ffffff, #121214);' },
                { t: '+', o: null, n: 75, s: '  --bg-primary: light-dark(#ffffff, #141416);' },
                { t: '-', o: 76, n: null, s: '  --bg-secondary: light-dark(#f4f4f6, #1b1b1d);' },
                { t: '+', o: null, n: 76, s: '  --bg-secondary: light-dark(#f5f5f7, #1c1c1e);' },
                { t: '+', o: null, n: 77, s: '  --surface-stage: light-dark(#efeff4, #0d0d0f);' },
              ],
            },
          ],
        },
      ],
    },
    [`${repoRoot}\\scripts\\browser-smoke.mjs`.toLowerCase()]: {
      path: `${repoRoot}\\scripts\\browser-smoke.mjs`,
      sections: [
        {
          label: '暂存区新增文件',
          added: 5,
          deleted: 0,
          binary: false,
          truncated: false,
          hunks: [
            {
              header: '@@ -0,0 +1,5 @@',
              lines: [
                { t: '+', o: null, n: 1, s: "import { execFile, spawn } from 'node:child_process';" },
                { t: '+', o: null, n: 2, s: "import http from 'node:http';" },
                { t: '+', o: null, n: 3, s: 'export async function runSmokeSuite(options = {}) {' },
                { t: '+', o: null, n: 4, s: '  return { ok: true, results: [] };' },
                { t: '+', o: null, n: 5, s: '}' },
              ],
            },
          ],
        },
      ],
    },
  };

  // 2. Browser card payload (directory mode with folders, .mjs/.md/.css/.png files, split-pane preview)
  const browserEntries = [
    {
      name: 'server',
      path: `${repoRoot}\\server`,
      ext: '',
      isDirectory: true,
      size: 0,
      mtimeMs: nowMs - 12 * min,
      exists: true,
    },
    {
      name: 'ui',
      path: `${repoRoot}\\ui`,
      ext: '',
      isDirectory: true,
      size: 0,
      mtimeMs: nowMs - 3 * min,
      exists: true,
    },
    {
      name: 'scripts',
      path: `${repoRoot}\\scripts`,
      ext: '',
      isDirectory: true,
      size: 0,
      mtimeMs: nowMs - 6 * min,
      exists: true,
    },
    {
      name: 'tests',
      path: `${repoRoot}\\tests`,
      ext: '',
      isDirectory: true,
      size: 0,
      mtimeMs: nowMs - 19 * min,
      exists: true,
    },
    {
      name: 'README.md',
      path: `${repoRoot}\\README.md`,
      ext: '.md',
      isDirectory: false,
      size: 6420,
      mtimeMs: nowMs - 5 * min,
      exists: true,
      fileUri: 'file:///D:/workspace/win-explorer/README.md',
    },
    {
      name: 'browser-smoke.mjs',
      path: `${repoRoot}\\browser-smoke.mjs`,
      ext: '.mjs',
      isDirectory: false,
      size: 18420,
      mtimeMs: nowMs - 2 * min,
      exists: true,
      fileUri: 'file:///D:/workspace/win-explorer/browser-smoke.mjs',
    },
    {
      name: 'theme.css',
      path: `${repoRoot}\\theme.css`,
      ext: '.css',
      isDirectory: false,
      size: 46820,
      mtimeMs: nowMs - 8 * min,
      exists: true,
      fileUri: 'file:///D:/workspace/win-explorer/theme.css',
    },
    {
      name: 'preview-banner.png',
      path: `${repoRoot}\\preview-banner.png`,
      ext: '.png',
      isDirectory: false,
      size: 98420,
      mtimeMs: nowMs - 22 * min,
      exists: true,
      fileUri: 'file:///D:/workspace/win-explorer/preview-banner.png',
    },
    {
      name: 'package.json',
      path: `${repoRoot}\\package.json`,
      ext: '.json',
      isDirectory: false,
      size: 1580,
      mtimeMs: nowMs - 45 * min,
      exists: true,
      fileUri: 'file:///D:/workspace/win-explorer/package.json',
    },
  ];

  const browserRoots = [
    { label: 'win-explorer', path: repoRoot, category: 'pinned', badge: '工作区' },
    { label: '最近产出', path: 'C:\\Users\\demo\\.gemini\\antigravity\\brain', category: 'artifacts', badge: 'Brain' },
    { label: '桌面', path: 'C:\\Users\\demo\\Desktop', category: 'system', badge: '系统' },
    { label: 'C:', path: 'C:\\', category: 'drive' },
    { label: 'D:', path: 'D:\\', category: 'drive' },
  ];

  const browserPrefs = {
    showHidden: false,
    folderDoubleClick: 'enter',
    pinnedPaths: [repoRoot],
    sortBy: 'name',
    sortDir: 'asc',
    terminalApp: 'wt',
    wtMode: 'new_tab',
    editorApp: 'vscode',
    browserViewMode: 'list',
    previewPaneOpen: true,
    previewPaneWidth: 410,
    pinnedConversationIds: [],
  };

  const browserStructuredContent = {
    mode: 'directory',
    roots: browserRoots,
    prefs: browserPrefs,
    highlightPath: `${repoRoot}\\README.md`,
    listing: {
      currentPath: repoRoot,
      parentPath: 'D:\\workspace',
      breadcrumbs: [
        { name: 'D:', path: 'D:\\' },
        { name: 'workspace', path: 'D:\\workspace' },
        { name: 'win-explorer', path: repoRoot },
      ],
      entries: browserEntries,
      totalCount: browserEntries.length,
      truncated: false,
      recursive: false,
      searchTimedOut: false,
    },
  };

  const mockReadmeText = [
    '# win-explorer',
    '',
    'Windows Antigravity 原生 MCP App 文件工具卡与交互浏览器，零外部依赖。',
    '',
    '> [!TIP]',
    '> 宽屏模式（>= 860px）自动开启右侧实时预览窗格，支持 Markdown 渲染、代码高亮与图片缩放。',
    '',
    '## 核心能力',
    '',
    '- **行内文件卡片**：Git 分支状态、词级差异展开、按目录分组与状态筛选',
    '- **文件浏览器**：快捷收藏栏、列表/缩略图网格切换、分栏实时预览',
    '- **交互提问卡片**：单/多选推荐项、参考文件快览、Ctrl+V 截图粘贴',
    '',
    '```bash',
    'npm run build && npm test',
    '```',
  ].join('\n');

  const mockSmokeCode = [
    "import { execFile, spawn } from 'node:child_process';",
    "import http from 'node:http';",
    '',
    '// Zero-dependency Chromium CDP smoke runner',
    'export async function runSmokeCard(card, theme) {',
    '  const metrics = { card, theme, errors: 0 };',
    '  const ok = metrics.errors === 0;',
    '  return { ok, metrics };',
    '}',
  ].join('\n');

  const mockCssText = [
    ':root {',
    '  color-scheme: light dark;',
    '  --bg-primary: var(--color-background-primary, light-dark(#ffffff, #141416));',
    '  --ring-primary: var(--color-ring-primary, light-dark(#0071e3, #2997ff));',
    '}',
  ].join('\n');

  const mockPackageJson = JSON.stringify(
    {
      name: 'win-explorer',
      version: '3.2.0',
      type: 'module',
      scripts: {
        build: 'node scripts/build-ui.mjs',
        test: 'node scripts/run-tests.mjs',
      },
    },
    null,
    2
  );

  const filePreviewsByPath = {
    [`${repoRoot}\\README.md`.toLowerCase()]: {
      kind: 'text',
      text: mockReadmeText,
      encoding: 'utf-8',
      lineCount: mockReadmeText.split('\n').length,
      truncated: false,
      meta: browserEntries.find((e) => e.name === 'README.md'),
    },
    [`${repoRoot}\\browser-smoke.mjs`.toLowerCase()]: {
      kind: 'text',
      text: mockSmokeCode,
      encoding: 'utf-8',
      lineCount: mockSmokeCode.split('\n').length,
      truncated: false,
      meta: browserEntries.find((e) => e.name === 'browser-smoke.mjs'),
    },
    [`${repoRoot}\\scripts\\browser-smoke.mjs`.toLowerCase()]: {
      kind: 'text',
      text: mockSmokeCode,
      encoding: 'utf-8',
      lineCount: mockSmokeCode.split('\n').length,
      truncated: false,
      meta: inlineItems[1],
    },
    [`${repoRoot}\\theme.css`.toLowerCase()]: {
      kind: 'text',
      text: mockCssText,
      encoding: 'utf-8',
      lineCount: mockCssText.split('\n').length,
      truncated: false,
      meta: browserEntries.find((e) => e.name === 'theme.css'),
    },
    [`${repoRoot}\\package.json`.toLowerCase()]: {
      kind: 'text',
      text: mockPackageJson,
      encoding: 'utf-8',
      lineCount: mockPackageJson.split('\n').length,
      truncated: false,
      meta: browserEntries.find((e) => e.name === 'package.json'),
    },
    [`${repoRoot}\\preview-banner.png`.toLowerCase()]: {
      kind: 'image',
      dataUrl: pngLarge,
      width: 320,
      height: 200,
      meta: browserEntries.find((e) => e.name === 'preview-banner.png'),
    },
    [`${repoRoot}\\docs\\preview-inline-dark.png`.toLowerCase()]: {
      kind: 'image',
      dataUrl: pngLarge,
      width: 320,
      height: 200,
      meta: inlineItems[3],
    },
  };

  // 3. Question card payload (single with recommended+hint, multi unselected initially so clicking updates count, text input, ref files with code + PNG thumb)
  const questionCard = {
    cardId: 'smoke-qcard-v3',
    title: '发布前验收与双主题预览确认',
    subtitle: '已完成零依赖 **Chromium CDP** 冒烟测试与高 DPI 预览截图脚本，请确认默认验收范围。',
    files: [
      {
        name: 'browser-smoke.mjs',
        path: `${repoRoot}\\scripts\\browser-smoke.mjs`,
        relativePath: 'scripts/browser-smoke.mjs',
        ext: '.mjs',
        size: 18420,
        exists: true,
        isDirectory: false,
        location: 'L1-L48',
        note: 'CDP 冒烟测试主脚本',
        gitBase: 'HEAD~1',
        fileUri: 'file:///D:/workspace/win-explorer/scripts/browser-smoke.mjs',
      },
      {
        name: 'preview-inline-dark.png',
        path: `${repoRoot}\\docs\\preview-inline-dark.png`,
        relativePath: 'docs/preview-inline-dark.png',
        ext: '.png',
        size: 142600,
        exists: true,
        isDirectory: false,
        note: '暗色主题视觉参考',
        thumbDataUrl: pngThumb,
        fileUri: 'file:///D:/workspace/win-explorer/docs/preview-inline-dark.png',
      },
    ],
    questions: [
      {
        id: 'q1',
        type: 'single',
        prompt: '本次发布默认启用哪套质量验证流程？',
        recommended: 'full',
        optional: false,
        allowCustom: true,
        options: [
          {
            value: 'full',
            label: '全量单测 + Chromium 双主题冒烟',
            hint: '自动校验 3 张卡片暗/亮色渲染与核心交互，零控制台报错',
          },
          {
            value: 'fast',
            label: '仅运行快速单元测试 (test:fast)',
            hint: '跳过无头浏览器拉起，适合本地高频编辑迭代',
          },
          {
            value: 'static',
            label: '仅执行构建校验与 Doctor 体检',
            hint: '核对零外部依赖、DOM ID 契约与规则同步',
          },
        ],
      },
      {
        id: 'q2',
        type: 'multi',
        prompt: '需要同步生成并更新哪些文档预览图？',
        optional: false,
        allowCustom: true,
        options: [
          {
            value: 'inline',
            label: '行内文件卡片（暗色 / 亮色）',
            hint: '覆盖分支 ahead/behind、词级差异与图片缩略图',
          },
          {
            value: 'browser',
            label: '文件浏览器宽屏分栏预览',
            hint: '展示目录浏览与右侧实时 Markdown / 代码预览窗格',
          },
          {
            value: 'question',
            label: '交互提问卡片与参考文件栏',
            hint: '展示推荐徽章、多选进度的实时联动与参考图缩略图',
          },
        ],
      },
      {
        id: 'q3',
        type: 'text',
        prompt: '补充发布说明或特别验收点（选填）',
        optional: true,
        placeholder: '例如：确认宽屏分栏与高 DPI 截图清晰无裁切…',
      },
    ],
    limits: {
      maxAnswerLen: 12000,
      maxAttachmentsPerQ: 10,
      maxCardAttachments: 15,
    },
  };

  const questionStructuredContent = {
    card: questionCard,
    submission: null,
    draft: null,
    filesTruncated: false,
    filesOmittedCount: 0,
  };

  return {
    inline: {
      toolInput: { git: repoRoot, title: inlineStructuredContent.title },
      toolResult: {
        content: [{ type: 'text', text: `Git 改动：${inlineItems.length} 项` }],
        structuredContent: inlineStructuredContent,
      },
    },
    browser: {
      toolInput: { path: repoRoot, mode: 'directory' },
      toolResult: {
        content: [{ type: 'text', text: `目录：${repoRoot}` }],
        structuredContent: browserStructuredContent,
      },
    },
    question: {
      toolInput: { title: questionCard.title, questions: questionCard.questions },
      toolResult: {
        content: [{ type: 'text', text: questionCard.title }],
        structuredContent: questionStructuredContent,
      },
    },
    card: {
      toolInput: { title: '部署资源估算与方案对比' },
      toolResult: {
        content: [{ type: 'text', text: '已在消息中展示声明式卡片「部署资源估算与方案对比」' }],
        structuredContent: {
          card: {
            title: '部署资源估算与方案对比',
            subtitle: '拖动节点数或切换方案实时查看月度预算与吞吐预估',
            badge: { label: '实时估算', tone: 'info' },
            state: {
              nodes: 4,
              ha: false,
              plan: 'pro',
              tab: 'overview',
              doneSteps: 1,
            },
            blocks: [
              {
                type: 'grid',
                columns: 2,
                blocks: [
                  {
                    type: 'slider',
                    bind: 'nodes',
                    label: '计算节点数',
                    min: 1,
                    max: 12,
                    step: 1,
                    unit: '台',
                    showValue: true,
                  },
                  {
                    type: 'segmented',
                    bind: 'plan',
                    label: '实例规格',
                    options: [
                      { value: 'std', label: '标准版' },
                      { value: 'pro', label: '专业版' },
                    ],
                  },
                ],
              },
              {
                type: 'toggle',
                bind: 'ha',
                label: '开启跨区双活容灾',
                hint: '开启后预算按 1.5 倍冗余计算，SLA 提升至 99.99%',
              },
              {
                type: 'grid',
                columns: 3,
                blocks: [
                  {
                    type: 'metric',
                    label: '预估月费',
                    value: '{{fmt(round(nodes * (plan == "pro" ? 320 : 180) * (ha ? 1.5 : 1)))}}',
                    unit: '元/月',
                    tone: 'info',
                    delta: '{{ha ? "双活 +50%" : "单区基线"}}',
                  },
                  {
                    type: 'metric',
                    label: '峰值 QPS',
                    value: '{{fmt(nodes * (plan == "pro" ? 1200 : 700))}}',
                    unit: 'req/s',
                    tone: 'success',
                  },
                  {
                    type: 'metric',
                    label: '检查项进度',
                    value: '{{pct(doneSteps, 2)}}',
                    progress: '{{round(doneSteps / 2 * 100)}}',
                    tone: 'neutral',
                    hint: '已完成 {{doneSteps}} / 2 项',
                  },
                ],
              },
              {
                type: 'callout',
                when: 'ha',
                tone: 'success',
                title: '已开启跨区双活',
                text: '当前 **{{nodes}} 台** 节点将跨可用区分布，支持单机房故障秒级切换。',
              },
              {
                type: 'tabs',
                bind: 'tab',
                items: [
                  {
                    value: 'overview',
                    label: '成本分布',
                    blocks: [
                      {
                        type: 'bar',
                        label: '月度开销拆分',
                        unit: '元',
                        items: [
                          {
                            label: '计算资源',
                            value: '{{round(nodes * (plan == "pro" ? 260 : 140) * (ha ? 1.5 : 1))}}',
                            tone: 'info',
                          },
                          {
                            label: '网络与日志',
                            value: '{{round(nodes * (plan == "pro" ? 60 : 40) * (ha ? 1.5 : 1))}}',
                            tone: 'success',
                          },
                        ],
                      },
                    ],
                  },
                  {
                    value: 'compare',
                    label: '方案对比',
                    blocks: [
                      {
                        type: 'table',
                        columns: ['规格', '单节点 QPS', '当前 {{nodes}} 节点月费'],
                        rows: [
                          ['专业版（推荐）', '1,200', '{{fmt(round(nodes * 320 * (ha ? 1.5 : 1)))}} 元'],
                          ['入门版', '400', '{{fmt(round(nodes * 110 * (ha ? 1.5 : 1)))}} 元'],
                          ['标准版', '700', '{{fmt(round(nodes * 180 * (ha ? 1.5 : 1)))}} 元'],
                        ],
                        highlightColumn: 2,
                        sortable: true,
                      },
                    ],
                  },
                ],
              },
              {
                type: 'checklist',
                id: 'deploy_checks',
                bind: 'doneSteps',
                label: '上线前核对',
                items: [
                  { id: 'c1', label: '确认告警阈值与自动扩容策略', checked: true },
                  { id: 'c2', label: '完成预发环境压测与回滚演练', checked: false },
                ],
              },
              {
                type: 'timeline',
                label: '发布阶段',
                items: [
                  { label: '资源容量评估', status: 'done', time: '已完成', detail: '当前按 **{{nodes}} 节点** 预留配额' },
                  { label: '上线前核对', status: '{{doneSteps >= 2 ? "done" : "active"}}', time: '{{doneSteps}}/2', detail: '勾选完上方核对清单后自动转绿' },
                  { label: '灰度切流上线', status: 'pending', time: '待执行' },
                ],
              },
            ],
            actions: [
              { type: 'reset', label: '恢复默认' },
              {
                type: 'copy',
                label: '复制配置',
                template: '方案={{plan}}, 节点={{nodes}}, 双活={{ha}}',
              },
              {
                type: 'send',
                label: '按此方案推进',
                primary: true,
                template: '请按 {{plan}} 规格、{{nodes}} 节点（双活={{ha}}）生成部署清单。',
              },
            ],
          },
        },
      },
    },
    sharedMocks: {
      pngThumb,
      pngLarge,
      diffsByPath: inlineDiffsByPath,
      filePreviewsByPath,
      browserStructuredContent,
      inlineStructuredContent,
      questionStructuredContent,
      gitCommits: [
        { hash: '64bc86d', subject: 'feat(batch3c): add IFileOperation copy/cut/paste, ZIP archive' },
        { hash: 'f0f5474', subject: 'feat(batch3b): add cross-card navigation and resource links' },
        { hash: '11c0ec4', subject: 'feat(batch3a): add Quick Look tail/encoding/line-numbers' },
      ],
    },
  };
}

// ---------- Host Harness HTML Builder ----------

function safeInlineJson(obj) {
  return JSON.stringify(obj).replace(/<\//g, '<\\/').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

export function buildHarnessHtml({ card, theme, payloads }) {
  const spec = CARD_FRAME_SPECS[card];
  const themeVars = getThemeVariables(theme);
  const stageBg = theme === 'dark' ? '#0d0d0f' : '#efeff4';
  const shellBorder = theme === 'dark' ? 'rgba(255, 255, 255, 0.13)' : 'rgba(0, 0, 0, 0.1)';
  const shellShadow =
    theme === 'dark'
      ? '0 14px 36px rgba(0, 0, 0, 0.5), 0 2px 8px rgba(0, 0, 0, 0.32)'
      : '0 14px 36px rgba(0, 0, 0, 0.08), 0 2px 8px rgba(0, 0, 0, 0.04)';

  const config = {
    card,
    theme,
    spec,
    themeVars,
    cardPayload: payloads[card],
    sharedMocks: payloads.sharedMocks,
  };

  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="${theme}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="color-scheme" content="${theme}" />
  <link rel="icon" href="data:," />
  <title>Win Explorer Smoke Harness (${card} · ${theme})</title>
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      background: ${stageBg};
      min-height: 100%;
      font-family: "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
    }
    #stage {
      display: inline-block;
      padding: 24px;
      background: ${stageBg};
    }
    #frame-shell {
      width: ${spec.width}px;
      border-radius: 16px;
      overflow: hidden;
      border: 1px solid ${shellBorder};
      box-shadow: ${shellShadow};
      background: ${themeVars['--color-background-primary']};
    }
    #card-frame {
      display: block;
      width: 100%;
      height: ${spec.initialHeight}px;
      border: 0;
      background: transparent;
    }
  </style>
</head>
<body>
  <div id="stage">
    <div id="frame-shell">
      <iframe id="card-frame" src="/card/${card}" title="${card} card"></iframe>
    </div>
  </div>
  <script>
    (function () {
      const CONFIG = ${safeInlineJson(config)};
      const iframe = document.getElementById('card-frame');
      const livePrefs = Object.assign({}, CONFIG.sharedMocks.browserStructuredContent.prefs);

      const hostState = {
        ready: false,
        initialized: false,
        toolResultSent: false,
        lastSize: { width: CONFIG.spec.width, height: CONFIG.spec.initialHeight },
        rpcLog: [],
        hostErrors: [],
        sendHostContext(partial) {
          postToCard({
            jsonrpc: '2.0',
            method: 'ui/notifications/host-context-changed',
            params: partial || {},
          });
        },
      };
      window.__smokeHost = hostState;

      function recordError(source, detail) {
        hostState.hostErrors.push(source + ': ' + String(detail || 'unknown error'));
      }

      window.addEventListener('error', (e) => {
        recordError('host.error', e.message || e.error);
      });
      window.addEventListener('unhandledrejection', (e) => {
        recordError('host.unhandledrejection', e.reason && e.reason.message ? e.reason.message : e.reason);
      });

      iframe.addEventListener('load', () => {
        try {
          const cw = iframe.contentWindow;
          if (cw) {
            cw.addEventListener('error', (e) => {
              recordError('iframe.error', e.message || e.error);
            });
            cw.addEventListener('unhandledrejection', (e) => {
              recordError('iframe.unhandledrejection', e.reason && e.reason.message ? e.reason.message : e.reason);
            });
          }
        } catch (err) {
          recordError('iframe.attach', err.message || err);
        }
      });

      function postToCard(msg) {
        if (!iframe.contentWindow) return;
        hostState.rpcLog.push({ dir: 'host->card', method: msg.method || null, id: msg.id ?? null });
        iframe.contentWindow.postMessage(msg, '*');
      }

      function normalizeKey(p) {
        return String(p || '').replace(/\\//g, '\\\\').toLowerCase();
      }

      function handleMockToolCall(name, args) {
        const mocks = CONFIG.sharedMocks;
        const pKey = normalizeKey(args && args.path);

        if (name === 'get_git_diff') {
          const diff = mocks.diffsByPath[pKey] || {
            path: args && args.path || '',
            sections: [
              {
                label: '工作区改动',
                added: 1,
                deleted: 1,
                binary: false,
                truncated: false,
                hunks: [
                  {
                    header: '@@ -1,2 +1,2 @@',
                    lines: [
                      { t: '-', o: 1, n: null, s: 'const mode = "legacy";' },
                      { t: '+', o: null, n: 1, s: 'const mode = "modern";' },
                    ],
                  },
                ],
              },
            ],
          };
          return { content: [{ type: 'text', text: 'diff ready' }], structuredContent: diff };
        }

        if (name === 'get_image_preview') {
          return {
            content: [{ type: 'text', text: 'image thumb' }],
            structuredContent: {
              dataUrl: mocks.pngThumb,
              width: 140,
              height: 92,
              origWidth: 320,
              origHeight: 200,
              size: 98420,
            },
          };
        }

        if (name === 'preview_file_content') {
          const preview = mocks.filePreviewsByPath[pKey] || {
            kind: 'text',
            text: '// Mock preview for ' + ((args && args.path) || 'file'),
            encoding: 'utf-8',
            lineCount: 1,
            truncated: false,
            meta: { name: String((args && args.path) || 'file').split(/[\\\\/]/).pop(), path: args && args.path },
          };
          return {
            content: [{ type: 'text', text: 'preview ready' }],
            structuredContent: { preview },
          };
        }

        if (name === 'update_browser_prefs') {
          if (args && typeof args === 'object') {
            Object.assign(livePrefs, args);
          }
          return {
            content: [{ type: 'text', text: 'prefs updated' }],
            structuredContent: {
              prefs: Object.assign({}, livePrefs),
              roots: mocks.browserStructuredContent.roots,
            },
          };
        }

        if (name === 'list_directory') {
          return {
            content: [{ type: 'text', text: 'directory listing' }],
            structuredContent: Object.assign({}, mocks.browserStructuredContent, {
              prefs: Object.assign({}, livePrefs),
            }),
          };
        }

        if (name === 'get_recent_artifacts') {
          return {
            content: [{ type: 'text', text: 'artifacts' }],
            structuredContent: {
              mode: 'artifacts',
              roots: mocks.browserStructuredContent.roots,
              prefs: Object.assign({}, livePrefs),
              artifacts: { items: [], conversations: [], activeConversationId: null },
            },
          };
        }

        if (name === 'manage_pasted_cache') {
          return {
            content: [{ type: 'text', text: 'cache stats' }],
            structuredContent: { unreferencedCount: 0, unreferencedBytes: 0, removed: 0, freedBytes: 0 },
          };
        }

        if (name === 'list_git_commits') {
          return {
            content: [{ type: 'text', text: 'commits' }],
            structuredContent: { commits: mocks.gitCommits },
          };
        }

        if (name === 'refresh_inline_files') {
          return {
            content: [{ type: 'text', text: 'refreshed' }],
            structuredContent: {
              mode: 'git',
              git: mocks.inlineStructuredContent.git,
              items: mocks.inlineStructuredContent.items,
              totalCount: mocks.inlineStructuredContent.totalCount,
            },
          };
        }

        if (name === 'get_question_state') {
          return {
            content: [{ type: 'text', text: 'question state' }],
            structuredContent: mocks.questionStructuredContent,
          };
        }

        if (name === 'save_question_draft') {
          return {
            content: [{ type: 'text', text: 'draft saved' }],
            structuredContent: { saved: true },
          };
        }

        if (name === 'show_files_inline') return CONFIG.cardPayload.toolResult;
        if (name === 'open_explorer_browser') return CONFIG.cardPayload.toolResult;

        return {
          content: [{ type: 'text', text: 'ok' }],
          structuredContent: { ok: true },
        };
      }

      function applyReportedSize(width, height) {
        if (typeof height !== 'number' || !Number.isFinite(height) || height <= 0) return;
        const clamped = Math.max(CONFIG.spec.minHeight, Math.min(CONFIG.spec.maxHeight, Math.ceil(height)));
        hostState.lastSize = { width: Math.round(width || CONFIG.spec.width), height: clamped };
        iframe.style.height = clamped + 'px';
      }

      window.addEventListener('message', (event) => {
        if (event.source !== iframe.contentWindow) return;
        const msg = event.data;
        if (!msg || typeof msg !== 'object') return;
        hostState.rpcLog.push({
          dir: 'card->host',
          method: msg.method || null,
          name: msg.params && msg.params.name ? msg.params.name : null,
          id: msg.id ?? null,
        });

        if (msg.method === 'ui/initialize' && msg.id !== undefined) {
          postToCard({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '2026-01-26',
              hostInfo: { name: 'Win Explorer Smoke Host', version: '1.0.0' },
              hostCapabilities: {
                message: true,
                updateModelContext: true,
                openLinks: true,
              },
              hostContext: {
                theme: CONFIG.theme,
                styles: { variables: CONFIG.themeVars },
                containerDimensions: {
                  width: CONFIG.spec.width,
                  maxHeight: CONFIG.spec.maxHeight,
                },
              },
            },
          });
          return;
        }

        if (msg.method === 'ui/notifications/initialized') {
          hostState.initialized = true;
          postToCard({
            jsonrpc: '2.0',
            method: 'ui/notifications/tool-input',
            params: { arguments: CONFIG.cardPayload.toolInput || {} },
          });
          postToCard({
            jsonrpc: '2.0',
            method: 'ui/notifications/tool-result',
            params: CONFIG.cardPayload.toolResult,
          });
          hostState.toolResultSent = true;
          hostState.ready = true;
          return;
        }

        if (msg.method === 'ui/notifications/size-changed') {
          if (msg.params) {
            applyReportedSize(msg.params.width, msg.params.height);
          }
          return;
        }

        if (msg.method === 'tools/call' && msg.id !== undefined) {
          const toolName = msg.params && msg.params.name;
          const toolArgs = (msg.params && msg.params.arguments) || {};
          try {
            const res = handleMockToolCall(toolName, toolArgs);
            postToCard({ jsonrpc: '2.0', id: msg.id, result: res });
          } catch (err) {
            postToCard({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32000, message: err && err.message ? err.message : String(err) },
            });
          }
          return;
        }

        if (msg.id !== undefined && msg.method) {
          postToCard({ jsonrpc: '2.0', id: msg.id, result: {} });
        }
      });
    })();
  </script>
</body>
</html>`;
}

// ---------- Ephemeral Local HTTP Server ----------

async function startHarnessServer({ rootDir = REPO_ROOT, distHtmlCache }) {
  const payloadsByTheme = {
    dark: buildMockPayloads({ theme: 'dark' }),
    light: buildMockPayloads({ theme: 'light' }),
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (url.pathname === '/harness') {
      const card = url.searchParams.get('card') || 'inline';
      const theme = url.searchParams.get('theme') || 'dark';
      if (!VALID_CARDS.includes(card) || !VALID_THEMES.includes(theme)) {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Invalid card or theme');
        return;
      }
      const html = buildHarnessHtml({ card, theme, payloads: payloadsByTheme[theme] });
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(html);
      return;
    }

    const cardMatch = /^\/card\/([a-z]+)$/.exec(url.pathname);
    if (cardMatch && VALID_CARDS.includes(cardMatch[1])) {
      const cardName = cardMatch[1];
      let html = distHtmlCache.get(cardName);
      if (!html) {
        const absFile = path.join(rootDir, CARD_DIST_FILES[cardName]);
        html = fs.readFileSync(absFile, 'utf8');
        distHtmlCache.set(cardName, html);
      }
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(html);
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}

// ---------- Minimal Zero-Dep CDP Client over Native WebSocket ----------

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function removeDirWithRetry(dirPath, attempts = 12) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
      return;
    } catch {
      await sleep(120);
    }
  }
}

function waitForChildExit(child, timeoutMs = 1500) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (exited) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('exit', onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    child.once('exit', onExit);
  });
}

function defaultRunTaskkill(pid, timeoutMs = 5000) {
  return new Promise((resolve) => {
    execFile(
      'taskkill.exe',
      ['/T', '/F', '/PID', String(pid)],
      { windowsHide: true, timeout: timeoutMs },
      (err) => resolve(!err)
    );
  });
}

export async function terminateProcessTree(
  child,
  { platform = process.platform, waitExitMs = 1500, runTaskkill = defaultRunTaskkill } = {}
) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return true;
  }

  if (platform === 'win32' && Number.isInteger(child.pid) && child.pid > 0) {
    let taskkillOk = false;
    try {
      taskkillOk = Boolean(await runTaskkill(child.pid));
    } catch {
      taskkillOk = false;
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      return true;
    }
    if (taskkillOk && (await waitForChildExit(child, waitExitMs))) {
      return true;
    }
  }

  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill('SIGKILL');
    } catch {
      try {
        child.kill();
      } catch {
        // Ignore kill errors.
      }
    }
  }
  return waitForChildExit(child, waitExitMs);
}

export function waitForDevToolsUrl(child, { launchTimeoutMs = 15000, maxStderrBytes = 65536 } = {}) {
  if (!child || !child.stderr) {
    return Promise.reject(new Error('Browser process is missing stderr stream'));
  }
  let stderrBuf = '';
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stderr?.off('data', onData);
      child.off('error', onError);
      child.off('exit', onExit);
      // Keep stderr flowing into the void after unbinding so Chromium never blocks on a full pipe buffer.
      child.stderr?.resume();
      fn(val);
    };
    const timer = setTimeout(() => {
      finish(reject, new Error(`Timed out waiting for DevTools WebSocket URL. stderr:\n${stderrBuf}`));
    }, launchTimeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    const onData = (chunk) => {
      stderrBuf += chunk.toString('utf8');
      if (stderrBuf.length > maxStderrBytes) {
        stderrBuf = stderrBuf.slice(stderrBuf.length - maxStderrBytes);
      }
      const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrBuf);
      if (m) finish(resolve, m[1].trim());
    };
    const onError = (err) => finish(reject, err);
    const onExit = (code, signal) => {
      finish(
        reject,
        new Error(`Browser exited before DevTools ready (code=${code}, signal=${signal}). stderr:\n${stderrBuf}`)
      );
    };

    child.stderr.on('data', onData);
    child.on('error', onError);
    child.on('exit', onExit);
  });
}

export function createCdpClient(ws) {
  const openState = typeof ws.OPEN === 'number' ? ws.OPEN : (globalThis.WebSocket?.OPEN ?? 1);
  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();
  let closedError = null;
  let disposed = false;

  const failPending = (reason) => {
    const err = reason instanceof Error ? reason : new Error(String(reason || 'CDP WebSocket disconnected'));
    if (!closedError) closedError = err;
    if (pending.size === 0) return;
    const entries = [...pending.values()];
    pending.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`CDP ${entry.method} failed: ${err.message}`));
    }
  };

  const onMessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
    } catch {
      return;
    }
    if (msg.id !== undefined) {
      const entry = pending.get(msg.id);
      if (entry) {
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(`CDP ${entry.method} failed: ${msg.error.message || JSON.stringify(msg.error)}`));
        } else {
          entry.resolve(msg.result || {});
        }
      }
      return;
    }
    if (msg.method) {
      const set = listeners.get(msg.method);
      if (set) {
        for (const fn of set) {
          try {
            fn(msg.params || {}, msg.sessionId || null);
          } catch {
            // Ignore listener exceptions.
          }
        }
      }
    }
  };

  const onClose = (event) => {
    const code = event?.code ?? 'unknown';
    const reason = event?.reason ? `, reason=${event.reason}` : '';
    failPending(new Error(`CDP WebSocket closed (code=${code}${reason})`));
  };

  const onError = (event) => {
    const msg = event?.message || event?.error?.message || 'connection error';
    failPending(new Error(`CDP WebSocket error: ${msg}`));
  };

  ws.addEventListener('message', onMessage);
  ws.addEventListener('close', onClose);
  ws.addEventListener('error', onError);

  function send(method, params = {}, sessionId = undefined, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      if (disposed || closedError || ws.readyState !== openState) {
        const suffix = closedError ? ` (${closedError.message})` : '';
        reject(new Error(`CDP WebSocket not open for ${method}${suffix}`));
        return;
      }
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      pending.set(id, { method, resolve, reject, timer });
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
      try {
        ws.send(JSON.stringify(payload));
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        reject(new Error(`CDP ${method} send failed: ${err instanceof Error ? err.message : String(err)}`));
      }
    });
  }

  function on(method, fn) {
    let set = listeners.get(method);
    if (!set) {
      set = new Set();
      listeners.set(method, set);
    }
    set.add(fn);
    return () => set.delete(fn);
  }

  function dispose(reason = 'CDP client closed') {
    if (disposed) return;
    disposed = true;
    ws.removeEventListener('message', onMessage);
    ws.removeEventListener('close', onClose);
    ws.removeEventListener('error', onError);
    failPending(new Error(reason));
    listeners.clear();
  }

  return { send, on, failPending, dispose };
}

export function buildChromiumLaunchArgs({ userDataDir, platform = process.platform } = {}) {
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-mode',
  ];
  if (platform === 'win32') {
    // Prevent headless Microsoft Edge from registering ephemeral smoke tabs
    // with Windows 11 Alt+Tab / Task View via Windows.UI.Shell.WindowTabManager,
    // which otherwise leaves unclickable ghost entries in explorer.exe after exit.
    args.push('--disable-features=msWindowTabManagerPublic');
  }
  args.push('--window-size=1280,900', 'about:blank');
  return args;
}

async function launchChromiumCdp(browserBinary, { launchTimeoutMs = 15000 } = {}) {
  if (typeof globalThis.WebSocket !== 'function') {
    throw new Error('Node native WebSocket is required (Node >= 22)');
  }
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'win-explorer-smoke-'));
  const args = buildChromiumLaunchArgs({ userDataDir });

  let child = null;
  let ws = null;
  let wsUrl = null;
  try {
    child = spawn(browserBinary, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });

    wsUrl = await waitForDevToolsUrl(child, { launchTimeoutMs });

    ws = new globalThis.WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('error', onError);
        ws.removeEventListener('close', onClose);
        fn(val);
      };
      const onOpen = () => finish(resolve);
      const onError = (err) => finish(reject, new Error(`CDP WebSocket error: ${err?.message || 'connection failed'}`));
      const onClose = (event) =>
        finish(reject, new Error(`CDP WebSocket closed before open (code=${event?.code ?? 'unknown'})`));
      const timer = setTimeout(() => finish(reject, new Error(`Timed out connecting to ${wsUrl}`)), 10000);
      ws.addEventListener('open', onOpen);
      ws.addEventListener('error', onError);
      ws.addEventListener('close', onClose);
    });
  } catch (err) {
    if (ws) {
      try {
        ws.close();
      } catch {
        // Ignore close errors.
      }
    }
    if (child) {
      await terminateProcessTree(child, { waitExitMs: 1500 });
      try {
        child.stderr?.destroy();
      } catch {
        // Ignore stream cleanup errors.
      }
    }
    await removeDirWithRetry(userDataDir);
    throw err;
  }

  const client = createCdpClient(ws);
  const onUnexpectedChildExit = (code, signal) => {
    client.failPending(new Error(`Browser process exited unexpectedly (code=${code}, signal=${signal})`));
  };
  child.once('exit', onUnexpectedChildExit);

  async function close() {
    child.off('exit', onUnexpectedChildExit);
    try {
      if (ws.readyState === globalThis.WebSocket.OPEN) {
        await client.send('Browser.close', {}, undefined, 3000).catch(() => {});
      }
    } catch {
      // Ignore close errors.
    }
    client.dispose('CDP client closed');
    try {
      ws.close();
    } catch {
      // Ignore close errors.
    }

    if (child.exitCode === null && child.signalCode === null) {
      const cleanExit = await waitForChildExit(child, 2500);
      if (!cleanExit) {
        await terminateProcessTree(child, { waitExitMs: 1500 });
      }
    }
    try {
      child.stderr?.destroy();
    } catch {
      // Ignore stream cleanup errors.
    }
    await removeDirWithRetry(userDataDir);
  }

  return { send: client.send, on: client.on, close, wsUrl, userDataDir };
}

function formatRemoteArg(arg) {
  if (!arg || typeof arg !== 'object') return String(arg);
  if (arg.value !== undefined) return String(arg.value);
  if (arg.description) return String(arg.description);
  return arg.type || '[object]';
}

// ---------- Per-Card Verification & Screenshot Logic ----------

async function evaluateInSession(cdp, sessionId, expression) {
  const res = await cdp.send(
    'Runtime.evaluate',
    {
      expression,
      awaitPromise: true,
      returnByValue: true,
    },
    sessionId
  );
  if (res.exceptionDetails) {
    const desc =
      res.exceptionDetails.exception?.description ||
      res.exceptionDetails.text ||
      'Runtime evaluation exception';
    throw new Error(desc);
  }
  return res.result ? res.result.value : undefined;
}

async function waitForCondition(cdp, sessionId, expression, { timeoutMs = 8000, intervalMs = 60, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastVal;
  while (Date.now() < deadline) {
    lastVal = await evaluateInSession(cdp, sessionId, expression);
    if (lastVal) return lastVal;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label} (last value: ${JSON.stringify(lastVal)})`);
}

async function runCardChecks(cdp, sessionId, { card, theme, screenshots }) {
  const checks = [];

  // 1. Wait for host handshake + card theme & host-ready attribute
  await waitForCondition(
    cdp,
    sessionId,
    `(() => {
      const h = window.__smokeHost;
      const doc = document.getElementById('card-frame')?.contentDocument;
      if (!h || !h.ready || !doc) return false;
      const root = doc.documentElement;
      return root.hasAttribute('data-host-ready') && root.getAttribute('data-theme') === ${JSON.stringify(theme)};
    })()`,
    { label: `${card}/${theme} host-ready & theme` }
  );
  checks.push('handshake+theme');

  if (card === 'inline') {
    await waitForCondition(
      cdp,
      sessionId,
      `(() => {
        const doc = document.getElementById('card-frame').contentDocument;
        const rows = doc.querySelectorAll('.row');
        const thumb = doc.querySelector('.row-thumb-img.is-loaded');
        const gitPill = doc.getElementById('git-meta-pill');
        return rows.length === 6 && Boolean(thumb && thumb.naturalWidth > 0) && gitPill && gitPill.style.display !== 'none';
      })()`,
      { label: 'inline initial render + image thumb + git meta' }
    );
    checks.push('rows(6)+gitMeta+thumb');

    // Test status filter interaction
    const filteredCount = await evaluateInSession(
      cdp,
      sessionId,
      `(() => {
        const doc = document.getElementById('card-frame').contentDocument;
        const modChip = doc.querySelector('.filter-chip[data-filter-label="修改"]');
        if (!modChip) throw new Error('Missing status filter chip "修改"');
        modChip.click();
        const modRows = doc.querySelectorAll('.row').length;
        const allChip = doc.querySelector('.filter-chip[data-filter-all="true"]');
        if (!allChip) throw new Error('Missing status filter chip "全部"');
        allChip.click();
        const restoredRows = doc.querySelectorAll('.row').length;
        return { modRows, restoredRows };
      })()`
    );
    if (filteredCount.modRows !== 3 || filteredCount.restoredRows !== 6) {
      throw new Error(`Inline status filter mismatch: ${JSON.stringify(filteredCount)}`);
    }
    checks.push('statusFilter(3->6)');

    // Expand inline word-level diff on first item (theme.css)
    await evaluateInSession(
      cdp,
      sessionId,
      `(() => {
        const doc = document.getElementById('card-frame').contentDocument;
        const diffBtn = doc.querySelector('.row .diffstat.is-clickable');
        if (!diffBtn) throw new Error('Missing clickable diffstat button');
        diffBtn.click();
      })()`
    );
    const diffInfo = await waitForCondition(
      cdp,
      sessionId,
      `(() => {
        const doc = document.getElementById('card-frame').contentDocument;
        const panel = doc.querySelector('.diff-panel');
        if (!panel) return false;
        const lines = panel.querySelectorAll('.diff-line').length;
        const wordAdds = panel.querySelectorAll('.diff-word-add').length;
        const wordDels = panel.querySelectorAll('.diff-word-del').length;
        if (lines === 0 || wordAdds === 0 || wordDels === 0) return false;
        return { lines, wordAdds, wordDels };
      })()`,
      { label: 'inline word-level diff expansion' }
    );
    checks.push(`diffPanel(lines=${diffInfo.lines},word=${diffInfo.wordAdds}/${diffInfo.wordDels})`);
  } else if (card === 'browser') {
    await waitForCondition(
      cdp,
      sessionId,
      `(() => {
        const doc = document.getElementById('card-frame').contentDocument;
        const rows = doc.querySelectorAll('.file-row');
        const crumbs = Array.from(doc.querySelectorAll('#breadcrumbs .crumb-btn')).map((b) => b.textContent.trim());
        const pane = doc.getElementById('preview-pane');
        const qlBody = doc.getElementById('ql-body');
        const qlTitle = doc.getElementById('ql-title');
        const paneVisible = pane && getComputedStyle(pane).display !== 'none';
        const hasRenderedMd = Boolean(qlBody && qlBody.textContent && qlBody.textContent.includes('win-explorer'));
        return (
          rows.length >= 8 &&
          crumbs.includes('win-explorer') &&
          paneVisible &&
          qlTitle &&
          qlTitle.textContent.includes('README.md') &&
          hasRenderedMd
        );
      })()`,
      { label: 'browser initial listing + wide split preview' }
    );
    checks.push('listing+splitPane+markdown');

    // Click code file (.mjs) and verify preview pane updates to code view
    await evaluateInSession(
      cdp,
      sessionId,
      `(() => {
        const doc = document.getElementById('card-frame').contentDocument;
        const row = Array.from(doc.querySelectorAll('.file-row')).find((r) =>
          (r.dataset.path || '').toLowerCase().endsWith('browser-smoke.mjs')
        );
        if (!row) throw new Error('Missing browser-smoke.mjs row');
        row.click();
      })()`
    );
    await waitForCondition(
      cdp,
      sessionId,
      `(() => {
        const doc = document.getElementById('card-frame').contentDocument;
        const title = doc.getElementById('ql-title')?.textContent || '';
        const code = doc.querySelector('#ql-body .ql-code')?.textContent || '';
        return title.includes('browser-smoke.mjs') && code.includes('runSmokeCard');
      })()`,
      { label: 'browser split preview update on code selection' }
    );
    checks.push('selectCode->previewUpdate');

    // Toggle grid view and back to list view
    await evaluateInSession(
      cdp,
      sessionId,
      `(() => {
        const doc = document.getElementById('card-frame').contentDocument;
        const btn = doc.getElementById('btn-view-mode');
        if (!btn) throw new Error('Missing #btn-view-mode');
        btn.click();
      })()`
    );
    await waitForCondition(
      cdp,
      sessionId,
      `(() => {
        const doc = document.getElementById('card-frame').contentDocument;
        const list = doc.getElementById('list-container');
        const tiles = doc.querySelectorAll('.file-row.is-grid-tile').length;
        return Boolean(list && list.classList.contains('is-grid-view') && tiles >= 8);
      })()`,
      { label: 'browser grid view toggle' }
    );
    await evaluateInSession(
      cdp,
      sessionId,
      `(() => {
        const doc = document.getElementById('card-frame').contentDocument;
        doc.getElementById('btn-view-mode').click();
      })()`
    );
    await waitForCondition(
      cdp,
      sessionId,
      `(() => {
        const doc = document.getElementById('card-frame').contentDocument;
        const list = doc.getElementById('list-container');
        return Boolean(list && !list.classList.contains('is-grid-view'));
      })()`,
      { label: 'browser list view restore' }
    );
    checks.push('grid<->list');

    if (screenshots) {
      // Re-select README.md so the split preview shows rich rendered Markdown in screenshots
      await evaluateInSession(
        cdp,
        sessionId,
        `(() => {
          const doc = document.getElementById('card-frame').contentDocument;
          const row = Array.from(doc.querySelectorAll('.file-row')).find((r) =>
            (r.dataset.path || '').toLowerCase().endsWith('readme.md')
          );
          if (row) row.click();
        })()`
      );
      await waitForCondition(
        cdp,
        sessionId,
        `(() => {
          const doc = document.getElementById('card-frame').contentDocument;
          const title = doc.getElementById('ql-title')?.textContent || '';
          const qlBody = doc.getElementById('ql-body');
          return title.includes('README.md') && Boolean(qlBody && qlBody.textContent.includes('核心能力'));
        })()`,
        { label: 'browser README markdown preview for screenshot' }
      );
    }
  } else if (card === 'question') {
    await waitForCondition(
      cdp,
      sessionId,
      `(() => {
        const doc = document.getElementById('card-frame').contentDocument;
        const items = doc.querySelectorAll('.q-item').length;
        const countText = (doc.getElementById('q-count')?.textContent || '').trim();
        const recBadge = doc.querySelector('.q-rec-badge');
        const refChips = doc.querySelectorAll('#ref-files-list .file-chip').length;
        const refThumb = doc.querySelector('#ref-files-list .file-chip-thumb.is-loaded');
        return (
          items === 3 &&
          countText === '已答 1 / 3 题' &&
          Boolean(recBadge) &&
          refChips === 2 &&
          Boolean(refThumb && refThumb.naturalWidth > 0)
        );
      })()`,
      { label: 'question initial render + ref files + thumb' }
    );
    checks.push('questions(3)+refFiles(2)+thumb');

    // Click option in q2 and verify progress count updates
    const progressAfterClick = await evaluateInSession(
      cdp,
      sessionId,
      `(() => {
        const doc = document.getElementById('card-frame').contentDocument;
        const opt1 = doc.querySelector('.q-opt[data-qid="q2"][data-opt="inline"]');
        const opt2 = doc.querySelector('.q-opt[data-qid="q2"][data-opt="browser"]');
        if (!opt1 || !opt2) throw new Error('Missing q2 option buttons');
        opt1.click();
        const afterFirst = (doc.getElementById('q-count')?.textContent || '').trim();
        opt2.click();
        const ta = doc.querySelector('.q-item[data-qid="q3"] .q-textarea');
        if (!ta) throw new Error('Missing q3 textarea');
        ta.value = '确认宽屏分栏预览与高 DPI 双主题截图均无视觉裁切。';
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        const afterText = (doc.getElementById('q-count')?.textContent || '').trim();
        return {
          afterFirst,
          afterText,
          selectedCount: doc.querySelectorAll('.q-opt[data-qid="q2"].selected').length,
        };
      })()`
    );
    if (
      !progressAfterClick.afterFirst.includes('2 / 3') ||
      !progressAfterClick.afterText.includes('3 / 3') ||
      progressAfterClick.selectedCount !== 2
    ) {
      throw new Error(`Question progress update mismatch: ${JSON.stringify(progressAfterClick)}`);
    }
    checks.push('clickOption(1->2->3/3)');
  } else if (card === 'card') {
    await waitForCondition(
      cdp,
      sessionId,
      `(() => {
        const doc = document.getElementById('card-frame').contentDocument;
        const title = (doc.getElementById('d-title')?.textContent || '').trim();
        const metrics = doc.querySelectorAll('.d-metric-value');
        const calloutHidden = doc.querySelector('.d-block[data-block-type="callout"]')?.hidden === true;
        return (
          title === '部署资源估算与方案对比' &&
          metrics.length === 3 &&
          metrics[0].textContent.trim() === '1,280' &&
          calloutHidden
        );
      })()`,
      { label: 'card initial render + formula evaluation' }
    );
    checks.push('initialMetrics(1,280)+whenHidden');

    const reactiveResult = await evaluateInSession(
      cdp,
      sessionId,
      `(() => {
        const doc = document.getElementById('card-frame').contentDocument;
        const range = doc.querySelector('.d-range');
        range.value = '8';
        range.dispatchEvent(new Event('input', { bubbles: true }));
        const afterSlider = doc.querySelectorAll('.d-metric-value')[0].textContent.trim();

        const sw = doc.querySelector('.d-switch');
        sw.click();
        const afterToggle = doc.querySelectorAll('.d-metric-value')[0].textContent.trim();
        const calloutVisible = doc.querySelector('.d-block[data-block-type="callout"]')?.hidden === false;

        const tabBtns = doc.querySelectorAll('.d-tabs .d-seg-btn');
        tabBtns[1].click();
        const tableHighlight = doc.querySelectorAll('.d-table th.is-highlight').length;
        const thBtns = doc.querySelectorAll('.d-table .d-th-btn');
        thBtns[1].click();
        const firstSortedRow = doc.querySelector('.d-table tbody tr td')?.textContent?.trim() || '';

        const valBtn = doc.querySelector('.d-slider-val');
        valBtn.click();
        const editInput = doc.querySelector('.d-slider-edit');
        editInput.value = '3*2';
        editInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        const afterInlineEdit = doc.querySelector('.d-slider-val')?.textContent?.trim() || '';

        const sliderDot = doc.querySelector('.d-control-card .d-reset-dot');
        const dotVisible = sliderDot?.hidden === false;
        sliderDot.click();
        const afterSingleReset = doc.querySelector('.d-slider-val')?.textContent?.trim() || '';

        const checkRows = doc.querySelectorAll('.d-check-row');
        checkRows[1].click();
        const progressMetric = doc.querySelectorAll('.d-metric-value')[2].textContent.trim();
        const tlStatusDone = doc.querySelectorAll('.d-tl-item')[1]?.dataset?.status || '';
        const ringOffsetZero = Number(doc.querySelector('.d-ring-fg')?.getAttribute('stroke-dashoffset') || '99');

        const resetBtn = doc.querySelector('button[data-action-type="reset"]');
        resetBtn.click();
        const afterReset = doc.querySelectorAll('.d-metric-value')[0].textContent.trim();
        const calloutHiddenAgain = doc.querySelector('.d-block[data-block-type="callout"]')?.hidden === true;

        return {
          afterSlider,
          afterToggle,
          calloutVisible,
          tableHighlight,
          firstSortedRow,
          afterInlineEdit,
          dotVisible,
          afterSingleReset,
          progressMetric,
          tlStatusDone,
          ringOffsetZero,
          afterReset,
          calloutHiddenAgain,
        };
      })()`
    );
    if (
      reactiveResult.afterSlider !== '2,560' ||
      reactiveResult.afterToggle !== '3,840' ||
      !reactiveResult.calloutVisible ||
      reactiveResult.tableHighlight !== 1 ||
      reactiveResult.firstSortedRow !== '入门版' ||
      reactiveResult.afterInlineEdit !== '6 台' ||
      !reactiveResult.dotVisible ||
      reactiveResult.afterSingleReset !== '4 台' ||
      reactiveResult.progressMetric !== '100%' ||
      reactiveResult.tlStatusDone !== 'done' ||
      reactiveResult.ringOffsetZero !== 0 ||
      reactiveResult.afterReset !== '1,280' ||
      !reactiveResult.calloutHiddenAgain
    ) {
      throw new Error(`Declarative card reactive check mismatch: ${JSON.stringify(reactiveResult)}`);
    }
    checks.push('slider+toggle+when+tabs+checklist+reset');
    checks.push('ring+timeline+sort+inlineEdit+resetDot');
  }

  // Wait for animations and size-changed notifications to settle
  await sleep(260);

  // Verify zero host/iframe errors
  const hostReport = await evaluateInSession(
    cdp,
    sessionId,
    `(() => ({
      hostErrors: window.__smokeHost?.hostErrors || [],
      lastSize: window.__smokeHost?.lastSize || null,
      rpcCount: window.__smokeHost?.rpcLog?.length || 0,
      stageRect: document.getElementById('stage').getBoundingClientRect().toJSON(),
    }))()`
  );

  return { checks, hostReport };
}

async function runSingleCardScenario(cdp, { baseUrl, card, theme, screenshots, outDir }) {
  const startedAt = Date.now();
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });

  const consoleErrors = [];
  const runtimeExceptions = [];

  const offConsole = cdp.on('Runtime.consoleAPICalled', (params, sid) => {
    if (sid !== sessionId) return;
    if (params.type === 'error') {
      const text = Array.isArray(params.args) ? params.args.map(formatRemoteArg).join(' ') : 'console.error';
      consoleErrors.push(text);
    }
  });
  const offException = cdp.on('Runtime.exceptionThrown', (params, sid) => {
    if (sid !== sessionId) return;
    const d = params.exceptionDetails || {};
    const text = d.exception?.description || d.text || 'Uncaught exception';
    runtimeExceptions.push(text);
  });
  const offLog = cdp.on('Log.entryAdded', (params, sid) => {
    if (sid !== sessionId) return;
    if (params.entry?.level === 'error') {
      consoleErrors.push(params.entry.text || 'Log error');
    }
  });

  try {
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Log.enable', {}, sessionId);

    const spec = CARD_FRAME_SPECS[card];
    const viewportWidth = Math.max(1280, spec.width + 120);
    const viewportHeight = Math.max(1100, spec.maxHeight + 120);

    await cdp.send(
      'Emulation.setDeviceMetricsOverride',
      {
        width: viewportWidth,
        height: viewportHeight,
        deviceScaleFactor: 2,
        mobile: false,
      },
      sessionId
    );
    await cdp.send(
      'Emulation.setEmulatedMedia',
      {
        features: [{ name: 'prefers-color-scheme', value: theme }],
      },
      sessionId
    );

    const url = `${baseUrl}/harness?card=${encodeURIComponent(card)}&theme=${encodeURIComponent(theme)}`;
    await cdp.send('Page.navigate', { url }, sessionId);

    const { checks, hostReport } = await runCardChecks(cdp, sessionId, { card, theme, screenshots });

    const allErrors = [
      ...consoleErrors.map((e) => `console.error: ${e}`),
      ...runtimeExceptions.map((e) => `exception: ${e}`),
      ...(hostReport.hostErrors || []),
    ];

    let screenshotInfo = null;
    if (screenshots && allErrors.length === 0) {
      const rect = hostReport.stageRect;
      const neededHeight = Math.ceil(rect.y + rect.height + 40);
      if (neededHeight > viewportHeight) {
        await cdp.send(
          'Emulation.setDeviceMetricsOverride',
          {
            width: viewportWidth,
            height: neededHeight,
            deviceScaleFactor: 2,
            mobile: false,
          },
          sessionId
        );
        await sleep(80);
      }
      const shot = await cdp.send(
        'Page.captureScreenshot',
        {
          format: 'png',
          clip: {
            x: Math.max(0, Math.floor(rect.x)),
            y: Math.max(0, Math.floor(rect.y)),
            width: Math.ceil(rect.width),
            height: Math.ceil(rect.height),
            scale: 1,
          },
        },
        sessionId
      );
      const pngBuf = Buffer.from(shot.data, 'base64');
      if (!isValidPngBuffer(pngBuf)) {
        throw new Error(`Captured screenshot for ${card}/${theme} is not a valid PNG`);
      }
      fs.mkdirSync(outDir, { recursive: true });
      const fileName = `preview-${card}-${theme}.png`;
      const outPath = path.join(outDir, fileName);
      fs.writeFileSync(outPath, pngBuf);
      const dims = readPngDimensions(pngBuf);
      screenshotInfo = {
        fileName,
        path: outPath,
        bytes: pngBuf.length,
        width: dims?.width || 0,
        height: dims?.height || 0,
      };
    }

    return {
      card,
      theme,
      ok: allErrors.length === 0,
      durationMs: Date.now() - startedAt,
      checks,
      errors: allErrors,
      rpcCount: hostReport.rpcCount,
      size: hostReport.lastSize,
      screenshot: screenshotInfo,
    };
  } finally {
    offConsole();
    offException();
    offLog();
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
  }
}

// ---------- Main Runner ----------

export async function runSmokeSuite(options = {}) {
  const {
    cards = [...VALID_CARDS],
    themes = [...VALID_THEMES],
    screenshots = false,
    outDir = path.join(REPO_ROOT, 'docs'),
    build = false,
    browserPath = null,
    rootDir = REPO_ROOT,
  } = options;

  const missingDist = cards.some((card) => !fs.existsSync(path.join(rootDir, CARD_DIST_FILES[card])));
  if (build || missingDist) {
    buildAll({ rootDir });
  }

  const browserBinary = resolveBrowserPath({ explicitPath: browserPath });
  if (!browserBinary) {
    throw new Error(
      'No Chromium browser found (msedge.exe / chrome.exe). Set WIN_EXPLORER_BROWSER to a valid Chromium executable.'
    );
  }

  const distHtmlCache = new Map();
  const server = await startHarnessServer({ rootDir, distHtmlCache });
  let cdp = null;

  const results = [];
  try {
    cdp = await launchChromiumCdp(browserBinary);
    for (const card of cards) {
      for (const theme of themes) {
        try {
          const res = await runSingleCardScenario(cdp, {
            baseUrl: server.baseUrl,
            card,
            theme,
            screenshots,
            outDir,
          });
          results.push(res);
        } catch (err) {
          results.push({
            card,
            theme,
            ok: false,
            durationMs: 0,
            checks: [],
            errors: [err instanceof Error ? err.message : String(err)],
            rpcCount: 0,
            size: null,
            screenshot: null,
          });
        }
      }
    }
  } finally {
    await cdp?.close();
    await server.close();
  }

  const ok = results.every((r) => r.ok);
  return {
    ok,
    browser: browserBinary,
    screenshots,
    outDir: screenshots ? outDir : null,
    results,
  };
}

function printUsage() {
  process.stdout.write(
    [
      'Usage: node scripts/browser-smoke.mjs [options]',
      '',
      'Options:',
      '  --screenshots          Capture preview-<card>-<theme>.png screenshots',
      '  --out-dir <dir>        Output directory for screenshots (default: docs/)',
      '  --card <list>          Filter cards (inline|browser|question|card, comma-separated or repeatable)',
      '  --theme <list>         Filter themes (dark|light, comma-separated or repeatable)',
      '  --build                Run buildAll() before launching smoke checks',
      '  --browser <path>       Explicit Chromium/Edge executable path',
      '  --json                 Output machine-readable JSON summary',
      '  -h, --help             Show this help message',
      '',
    ].join('\n')
  );
}

function printHumanSummary(summary) {
  process.stdout.write(`Browser: ${summary.browser}\n`);
  for (const r of summary.results) {
    const status = r.ok ? 'PASS' : 'FAIL';
    const checkStr = r.checks.length > 0 ? r.checks.join(', ') : 'none';
    const shotStr = r.screenshot
      ? ` | png=${r.screenshot.fileName} (${r.screenshot.width}x${r.screenshot.height}, ${(r.screenshot.bytes / 1024).toFixed(1)} KB)`
      : '';
    process.stdout.write(
      `[${status}] ${r.card.padEnd(8)} ${r.theme.padEnd(5)} (${r.durationMs}ms, rpc=${r.rpcCount}) ${checkStr}${shotStr}\n`
    );
    if (!r.ok) {
      for (const e of r.errors) {
        process.stderr.write(`  ERROR [${r.card}/${r.theme}]: ${e}\n`);
      }
    }
  }
  const passed = summary.results.filter((r) => r.ok).length;
  process.stdout.write(
    `\nSummary: ${passed}/${summary.results.length} passed${summary.screenshots ? ` (screenshots -> ${summary.outDir})` : ''}\n`
  );
}

async function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`Argument error: ${err.message}\n`);
    process.exitCode = 2;
    return;
  }

  if (opts.help) {
    printUsage();
    return;
  }

  try {
    const summary = await runSmokeSuite(opts);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      printHumanSummary(summary);
    }
    if (!summary.ok) process.exitCode = 1;
  } catch (err) {
    process.stderr.write(`Smoke test failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
