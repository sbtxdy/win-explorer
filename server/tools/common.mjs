import {
  REMOTE_ACTION_TIMEOUT_MS,
  REMOTE_FALLBACK_TIMEOUT_MS,
  REMOTE_PROBE_TIMEOUT_MS,
  resolvePathWithRemoteTimeout,
} from '../fs-browse.mjs';
import { extractDriveLetter, mapWithConcurrency, pathKey } from '../paths.mjs';
import { getCachedWindowsDrives } from '../shell.mjs';
import { VALID_BROWSER_VIEW_MODES, clampPreviewPaneWidth } from '../state.mjs';

export { REMOTE_ACTION_TIMEOUT_MS, REMOTE_FALLBACK_TIMEOUT_MS, REMOTE_PROBE_TIMEOUT_MS };

function mayResolveToDrivePath(entries) {
  if (!Array.isArray(entries)) return false;
  const pick = (v) => (typeof v === 'string' && v.trim() ? v : '');
  return entries.some((raw) => {
    const p =
      typeof raw === 'string'
        ? raw
        : raw && typeof raw === 'object'
          ? pick(raw.path) || pick(raw.file) || pick(raw.filePath)
          : '';
    if (typeof p !== 'string') return false;
    const t = p.trim().replace(/^["']|["']$/g, '').trim();
    if (!t) return false;
    if (extractDriveLetter(t)) return true;
    return !t.startsWith('\\\\') && !t.startsWith('//');
  });
}

export async function resolveKnownDrives(shell) {
  const fallbackDrives = () =>
    shell && typeof shell.getCachedDrives === 'function'
      ? shell.getCachedDrives()
      : getCachedWindowsDrives();
  if (shell && typeof shell.getDrives === 'function') {
    try {
      const drives = await shell.getDrives(false);
      if (Array.isArray(drives)) return drives;
    } catch {
      // Fall back to cached drives when live drive probing fails.
    }
  }
  const cached = fallbackDrives();
  return Array.isArray(cached) ? cached : [];
}

export async function resolveDrivesForPaths(entries, shell) {
  return mayResolveToDrivePath(entries) ? resolveKnownDrives(shell) : [];
}

export function serializePrefs(appState) {
  return {
    showHidden: appState.showHidden,
    folderDoubleClick: appState.folderDoubleClick,
    pinnedPaths: appState.pinnedPaths,
    sortBy: appState.sortBy || 'name',
    sortDir: appState.sortDir || 'asc',
    terminalApp: appState.terminalApp || 'auto',
    wtMode: appState.wtMode || 'new_tab',
    editorApp: appState.editorApp || 'auto',
    diffWrap: appState.diffWrap !== false,
    groupByDir: Boolean(appState.groupByDir),
    browserViewMode: VALID_BROWSER_VIEW_MODES.has(appState.browserViewMode) ? appState.browserViewMode : 'list',
    previewPaneOpen: appState.previewPaneOpen !== false,
    previewPaneWidth: clampPreviewPaneWidth(appState.previewPaneWidth),
    pinnedConversationIds: Array.isArray(appState.pinnedConversationIds) ? [...appState.pinnedConversationIds] : [],
  };
}

export function errorResult(text) {
  return {
    isError: true,
    content: [{ type: 'text', text }],
  };
}

export function formatMissingNotice(missingItems, label) {
  if (missingItems.length === 0) return '';
  const names = missingItems.slice(0, 5).map((it) => it.name).join('、');
  return `（注意：${missingItems.length} 个${label}不存在：${names}${missingItems.length > 5 ? ' 等' : ''}）`;
}

export async function requireExistingPath(
  rawPath,
  notFoundPrefix = '文件或目录不存在',
  {
    shell = null,
    knownDrives = null,
    remoteTimeoutMs = REMOTE_ACTION_TIMEOUT_MS,
    includeMeta = false,
    literalOnly = false,
  } = {}
) {
  const drives = Array.isArray(knownDrives)
    ? knownDrives
    : await resolveDrivesForPaths([rawPath], shell);
  const info = await resolvePathWithRemoteTimeout(rawPath, {
    knownDrives: drives,
    remoteTimeoutMs,
    includeMeta,
    literalOnly,
  });
  if (!info.path || !info.exists) {
    return {
      ok: false,
      error: errorResult(`${notFoundPrefix}：${rawPath || '(空路径)'}`),
    };
  }
  return {
    ok: true,
    targetPath: info.path,
    isDirectory: info.isDirectory,
    ...(info.meta ? { meta: info.meta } : {}),
  };
}

export async function requireExistingFile(
  rawPath,
  {
    notFoundPrefix = '文件或目录不存在',
    shell = null,
    remoteTimeoutMs = REMOTE_ACTION_TIMEOUT_MS,
    allowDirectory = false,
    dirError = '目标是文件夹，无法作为文件读取',
    brokenLinkError = '符号链接目标已失效',
  } = {}
) {
  const knownDrives = await resolveDrivesForPaths([rawPath], shell);
  const check = await requireExistingPath(rawPath, notFoundPrefix, {
    shell,
    knownDrives,
    remoteTimeoutMs,
    includeMeta: true,
    literalOnly: true,
  });
  if (!check.ok) return check;
  if (!allowDirectory && check.isDirectory) {
    return { ok: false, error: errorResult(dirError) };
  }
  if (!allowDirectory && check.meta?.isBrokenLink) {
    return { ok: false, error: errorResult(brokenLinkError) };
  }
  return { ...check, knownDrives };
}

export function collectRawInputPaths(args) {
  const rawList = [];
  if (Array.isArray(args?.paths)) {
    for (const p of args.paths) {
      if (typeof p === 'string' && p.trim()) rawList.push(p);
    }
  }
  if (rawList.length === 0 && typeof args?.path === 'string' && args.path.trim()) {
    rawList.push(args.path);
  }
  return rawList;
}

export async function resolveBatchExistingPaths(
  args,
  {
    shell = null,
    knownDrives = null,
    remoteTimeoutMs = REMOTE_FALLBACK_TIMEOUT_MS,
    literalOnly = false,
    skipBrokenLinks = false,
  } = {}
) {
  const rawList = collectRawInputPaths(args);
  if (rawList.length === 0) {
    return { ok: false, error: errorResult('文件或目录不存在：(空路径)') };
  }

  const drives = Array.isArray(knownDrives)
    ? knownDrives
    : await resolveDrivesForPaths(rawList, shell);
  const probed = await mapWithConcurrency(rawList, 16, (raw) =>
    resolvePathWithRemoteTimeout(raw, {
      knownDrives: drives,
      remoteTimeoutMs,
      includeMeta: skipBrokenLinks,
      literalOnly,
    })
  );
  const resolved = [];
  const seen = new Set();
  let skipped = 0;
  for (const info of probed) {
    const key = pathKey(info.path);
    if (key) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    if (!info.path || !info.exists || (skipBrokenLinks && info.meta?.isBrokenLink)) {
      skipped += 1;
      continue;
    }
    resolved.push(info.path);
  }
  if (!resolved.length) {
    const allBroken =
      skipBrokenLinks && probed.length > 0 && probed.every((info) => info.exists && info.meta?.isBrokenLink);
    return {
      ok: false,
      error: errorResult((allBroken ? '符号链接目标已失效：' : '文件或目录不存在：') + rawList[0]),
    };
  }
  return { ok: true, paths: resolved, skipped };
}
