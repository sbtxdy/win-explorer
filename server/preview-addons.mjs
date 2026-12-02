import fs from 'node:fs';
import { win32 as path } from 'node:path';
import {
  REMOTE_ACTION_TIMEOUT_MS,
  getRemoteProbeTimeoutMs,
  isRemoteOrNetworkPath,
} from './fs-browse.mjs';
import { PLUGIN_ROOT, TIMEOUT_SENTINEL, inspectFilePathAsync, runRemoteIo } from './paths.mjs';

export const ADDON_INJECTION_MARKER = '<!-- win-explorer:optional-addons -->';

export const PREVIEW_ADDON_CATALOG = Object.freeze([
  Object.freeze({
    id: 'model3d',
    title: '3D 模型预览',
    shortLabel: '3D 模型',
    description: '离线零依赖 3D 软件渲染器（支持 STL / OBJ / PLY / GLB / GLTF 交互旋转缩放与线框模式）',
    exts: Object.freeze(['.stl', '.obj', '.ply', '.glb', '.gltf']),
    scriptRelPath: 'ui/browser/addons/addon-3d.js',
    maxBytes: 16 * 1024 * 1024,
  }),
  Object.freeze({
    id: 'hardware',
    title: '硬件与科研工程格式',
    shortLabel: '硬件/科研',
    description: '离线解析与可视化 KiCad 原理图/PCB、VCD 波形、JCAMP-DX 光谱、Intel HEX 与 DFU 固件',
    exts: Object.freeze(['.kicad_sch', '.kicad_pcb', '.vcd', '.jdx', '.dx', '.jcamp', '.hex', '.ihex', '.dfu']),
    scriptRelPath: 'ui/browser/addons/addon-hardware.js',
    maxBytes: 8 * 1024 * 1024,
  }),
]);

export const PREVIEW_ADDON_MAP = new Map(PREVIEW_ADDON_CATALOG.map((item) => [item.id, item]));
export const VALID_PREVIEW_ADDON_IDS = new Set(PREVIEW_ADDON_CATALOG.map((item) => item.id));

const BINARY_ADDON_EXTS = new Set(['.stl', '.ply', '.glb', '.dfu']);

const addonScriptCache = new Map();

export function sanitizePreviewAddons(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const id = typeof item === 'string' ? item.trim() : '';
    if (!id || !VALID_PREVIEW_ADDON_IDS.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function matchPreviewAddonByExt(ext) {
  const normalized = String(ext || '').trim().toLowerCase();
  if (!normalized) return null;
  for (const addon of PREVIEW_ADDON_CATALOG) {
    if (addon.exts.includes(normalized)) return addon;
  }
  return null;
}

export function readAddonScript(addonId, { rootDir = PLUGIN_ROOT } = {}) {
  const addon = PREVIEW_ADDON_MAP.get(addonId);
  if (!addon) return null;
  const distPath = path.resolve(rootDir, 'dist/addons', path.basename(addon.scriptRelPath));
  const srcPath = path.resolve(rootDir, addon.scriptRelPath);
  const fullPath = fs.existsSync(distPath) ? distPath : srcPath;
  if (!fs.existsSync(fullPath)) return null;
  const stat = fs.statSync(fullPath);
  const cached = addonScriptCache.get(fullPath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.code;
  }
  const code = fs.readFileSync(fullPath, 'utf8').replace(/\r\n/g, '\n');
  addonScriptCache.set(fullPath, { mtimeMs: stat.mtimeMs, size: stat.size, code });
  return code;
}

function escapeInlineScript(code) {
  return String(code || '').replace(/<\/script/gi, '<\\/script');
}

/**
 * Dynamically injects enabled offline preview addon scripts into `app.html` on `resources/read`.
 * When `enabledIds` is empty (the default), returns `baseHtml` untouched (+0 bytes).
 */
export function injectEnabledAddonsIntoAppHtml(baseHtml, enabledIds, { rootDir = PLUGIN_ROOT } = {}) {
  const ids = sanitizePreviewAddons(enabledIds);
  if (ids.length === 0) return baseHtml;
  if (!baseHtml || !baseHtml.includes(ADDON_INJECTION_MARKER)) return baseHtml;

  const blocks = [];
  for (const id of ids) {
    const code = readAddonScript(id, { rootDir });
    if (!code) continue;
    blocks.push(
      `<script data-win-explorer-addon="${id}">\n(function () {\n${escapeInlineScript(code)}\n})();\n</script>`
    );
  }
  if (blocks.length === 0) return baseHtml;
  return baseHtml.replace(ADDON_INJECTION_MARKER, () => blocks.join('\n'));
}

export async function readAddonPreviewPayload(
  targetPath,
  {
    addonId = '',
    knownDrives = [],
    remoteTimeoutMs = REMOTE_ACTION_TIMEOUT_MS,
    prefetchedMeta = null,
  } = {}
) {
  const ext = path.extname(String(targetPath || '')).toLowerCase();
  const matched = matchPreviewAddonByExt(ext);
  if (!matched) {
    return { ok: false, error: `扩展名 ${ext || '(无)'} 不属于任何已注册的扩展预览模块` };
  }
  if (addonId && addonId !== matched.id) {
    return { ok: false, error: `扩展名 ${ext} 属于模块 ${matched.id}，与请求的 ${addonId} 不匹配` };
  }

  const remote = isRemoteOrNetworkPath(targetPath, knownDrives);
  const timeoutMs = remote ? getRemoteProbeTimeoutMs(targetPath, knownDrives, remoteTimeoutMs) : 0;
  const meta = prefetchedMeta && typeof prefetchedMeta.size === 'number'
    ? prefetchedMeta
    : await inspectFilePathAsync(targetPath, { timeoutMs });

  if (!meta || !meta.exists) {
    return { ok: false, error: '文件不存在或暂不可访问' };
  }
  if (meta.isDirectory || meta.isBrokenLink) {
    return { ok: false, error: '目标不是可读取的常规文件' };
  }
  if (meta.size > matched.maxBytes) {
    const limitMb = Math.round(matched.maxBytes / (1024 * 1024));
    return {
      ok: false,
      error: `文件过大（超过 ${matched.title} 的 ${limitMb} MB 预览上限），请使用系统默认程序打开`,
      meta,
    };
  }

  const isBinary = BINARY_ADDON_EXTS.has(ext);
  const readRes = await runRemoteIo(targetPath, timeoutMs, () => fs.promises.readFile(targetPath));
  if (readRes === TIMEOUT_SENTINEL) {
    return { ok: false, timedOut: true, error: '读取远程扩展预览文件超时，请稍后重试或用系统默认程序打开', meta };
  }

  const buf = Buffer.isBuffer(readRes) ? readRes : Buffer.from(readRes || '');
  return {
    ok: true,
    addonId: matched.id,
    addonTitle: matched.title,
    ext,
    encoding: isBinary ? 'base64' : 'utf8',
    data: isBinary ? buf.toString('base64') : buf.toString('utf8'),
    size: buf.length,
    meta: {
      path: meta.path || targetPath,
      name: meta.name || path.basename(targetPath),
      ext,
      size: meta.size,
      mtimeMs: meta.mtimeMs || 0,
      isDirectory: false,
      isSymlink: Boolean(meta.isSymlink),
      isBrokenLink: false,
    },
  };
}
