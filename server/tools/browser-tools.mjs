import fs from 'node:fs';
import os from 'node:os';
import { win32 as path } from 'node:path';
import { isHtmlExt, readHtmlPreview, readQuickLookPreview, validateWindowsEntryName } from '../file-preview.mjs';
import {
  findDriveByPath,
  getRemoteProbeTimeoutMs,
  isRemoteOrNetworkPath,
  resolvePathWithRemoteTimeout,
} from '../fs-browse.mjs';
import {
  APP_URI,
  SYMLINK_TARGET_TIMEOUT_MS,
  TIMEOUT_SENTINEL,
  formatFsError,
  isFsRoot,
  normalizePathValue,
  parsePathReferenceLexical,
  pathExistsAsync,
  runRemoteIo,
  samePath,
} from '../paths.mjs';
import { resolveRealPathSafe } from '../preview-common.mjs';
import {
  PASTED_IMAGE_RECENT_GRACE_MS,
  getSessionPastedImages,
  inspectPastedImagesCache,
  prunePastedImages,
} from '../questions.mjs';
import { attachFileResourceLinks } from '../resource-links.mjs';
import {
  MAX_PINNED_CONVERSATIONS,
  MAX_PINNED_PATHS,
  VALID_BROWSER_VIEW_MODES,
  VALID_EDITOR_APPS,
  VALID_SORT_BY,
  VALID_TERMINAL_APPS,
  clampPreviewPaneWidth,
} from '../state.mjs';
import {
  REMOTE_ACTION_TIMEOUT_MS,
  REMOTE_FALLBACK_TIMEOUT_MS,
  collectRawInputPaths,
  errorResult,
  requireExistingFile,
  requireExistingPath,
  resolveBatchExistingPaths,
  resolveDrivesForPaths,
  serializePrefs,
} from './common.mjs';

function saveLastPath(stateStore, dirPath) {
  return typeof stateStore.setLastPathAsync === 'function'
    ? stateStore.setLastPathAsync(dirPath)
    : Promise.resolve().then(() => stateStore.setLastPath(dirPath));
}

function mutateState(stateStore, updater) {
  return typeof stateStore.mutateAsync === 'function'
    ? stateStore.mutateAsync(updater)
    : Promise.resolve().then(() => stateStore.mutate(updater));
}

const BROWSER_TARGET_TTL_MS = 5 * 60 * 1000;
const MAX_BROWSER_TARGET_WAIT_MS = 12000;
const RECENT_LISTENER_GRACE_MS = 600;
const DELIVERY_WAIT_MS = 250;

function getBrowserTargetWaiters(browserTargetState) {
  if (!browserTargetState || typeof browserTargetState !== 'object') return null;
  if (!(browserTargetState.waiters instanceof Set)) {
    browserTargetState.waiters = new Set();
  }
  return browserTargetState.waiters;
}

function getBrowserTargetDeliveryWaiters(browserTargetState) {
  if (!browserTargetState || typeof browserTargetState !== 'object') return null;
  if (!(browserTargetState.deliveryWaiters instanceof Set)) {
    browserTargetState.deliveryWaiters = new Set();
  }
  return browserTargetState.deliveryWaiters;
}

function notifyTargetDelivered(browserTargetState, seq) {
  const waiters = getBrowserTargetDeliveryWaiters(browserTargetState);
  if (!waiters || waiters.size === 0) return;
  for (const waiter of Array.from(waiters)) {
    if (seq >= waiter.seq) {
      waiter.resolve(true);
    }
  }
}

function waitForTargetDelivery(browserTargetState, seq, timeoutMs, signal) {
  if (!browserTargetState || timeoutMs <= 0 || signal?.aborted) {
    return Promise.resolve(false);
  }
  const waiters = getBrowserTargetDeliveryWaiters(browserTargetState);
  if (!waiters) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (delivered) => {
      if (settled) return;
      settled = true;
      waiters.delete(entry);
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      resolve(delivered);
    };
    const onAbort = () => finish(false);
    const entry = { seq, resolve: finish };
    waiters.add(entry);
    timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    if (signal && typeof signal.addEventListener === 'function') {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function readFreshBrowserTarget(browserTargetState) {
  const target = browserTargetState?.target;
  if (!target || typeof target !== 'object') return null;
  if (Date.now() - Number(target.at || 0) > BROWSER_TARGET_TTL_MS) {
    browserTargetState.target = null;
    return null;
  }
  return target;
}

async function handleOpenExplorerBrowser(args, { stateStore, shell, browserService, browserTargetState, resourceLinkStore }) {
  shell.warmUp();
  const appState = stateStore.getState();
  const hasExplicitPath = typeof args.path === 'string' && Boolean(args.path.trim());
  const hasExplicitMode = args.mode === 'artifacts' || args.mode === 'directory';
  const pendingTarget = !hasExplicitPath && !hasExplicitMode ? readFreshBrowserTarget(browserTargetState) : null;
  const effectiveMode = hasExplicitMode
    ? args.mode
    : (pendingTarget?.mode === 'artifacts' ? 'artifacts' : 'directory');
  const effectivePath = hasExplicitPath ? args.path : (pendingTarget?.path || '');
  if (pendingTarget && browserTargetState) {
    browserTargetState.target = null;
    notifyTargetDelivered(browserTargetState, Number(pendingTarget.seq) || 0);
  }
  const mode = effectiveMode;
  const roots = await browserService.getQuickRoots();

  if (mode === 'artifacts') {
    const artifacts = await browserService.collectRecentArtifacts();
    return {
      content: [
        {
          type: 'text',
          text: `已打开文件浏览器（最近产出，共 ${artifacts.items.length} 个文件）。`,
        },
      ],
      structuredContent: {
        mode,
        listing: null,
        artifacts: { ...artifacts, items: attachFileResourceLinks(resourceLinkStore, artifacts.items, { limit: 30 }) },
        roots,
        prefs: serializePrefs(stateStore.getState()),
        highlightPath: null,
      },
    };
  }

  const hasRequestedPath = typeof effectivePath === 'string' && Boolean(effectivePath.trim());
  const requestedInfo = hasRequestedPath
    ? await resolvePathWithRemoteTimeout(effectivePath, {
        knownDrives: await resolveDrivesForPaths([effectivePath], shell),
        remoteTimeoutMs: REMOTE_FALLBACK_TIMEOUT_MS,
      })
    : null;
  const requestedExists = requestedInfo ? requestedInfo.exists : true;
  const missingRequestedPath = requestedInfo && requestedInfo.path && !requestedInfo.exists ? effectivePath : null;
  const requestedTargetDir = requestedInfo && requestedInfo.exists
    ? (requestedInfo.isDirectory ? requestedInfo.path : normalizePathValue(path.dirname(requestedInfo.path)))
    : null;

  const listing = await browserService.readDefaultDirectory(requestedTargetDir, {
    showHidden: appState.showHidden,
    sortBy: appState.sortBy || 'name',
    sortDir: appState.sortDir || 'asc',
    limit: 800,
    requestedDirVerified: Boolean(requestedTargetDir),
  });

  if (effectivePath && requestedExists && listing.currentPath) {
    try {
      await saveLastPath(stateStore, listing.currentPath);
    } catch (err) {
      process.stderr.write(`[win-explorer:browser] Failed to persist lastPath: ${err.message}\n`);
    }
  }

  const highlightPath =
    requestedInfo && requestedInfo.exists && !requestedInfo.isDirectory
      ? requestedInfo.path
      : null;

  const missingNotice = missingRequestedPath
    ? `（注意：指定路径不存在：${missingRequestedPath}，已回退到当前目录）`
    : '';

  const linkedListing = listing && Array.isArray(listing.entries)
    ? { ...listing, entries: attachFileResourceLinks(resourceLinkStore, listing.entries, { limit: 30 }) }
    : listing;
  return {
    content: [
      {
        type: 'text',
        text: `已打开文件浏览器，当前目录：${listing.currentPath}（共 ${listing.totalCount} 项）。${missingNotice}`,
      },
    ],
    structuredContent: {
      mode,
      listing: linkedListing,
      artifacts: null,
      roots,
      prefs: serializePrefs(stateStore.getState()),
      highlightPath,
      missingRequestedPath,
    },
  };
}

async function handleListDirectory(args, { stateStore, shell, browserService, resourceLinkStore }) {
  const appState = stateStore.getState();
  const showHidden = typeof args.showHidden === 'boolean' ? args.showHidden : appState.showHidden;
  const nextSortBy = VALID_SORT_BY.has(args.sortBy) ? args.sortBy : (appState.sortBy || 'name');
  const nextSortDir = args.sortDir === 'desc' ? 'desc' : args.sortDir === 'asc' ? 'asc' : (appState.sortDir || 'asc');
  const offset = Number.isInteger(args.offset) && args.offset >= 0 ? args.offset : 0;
  const limit = Number.isInteger(args.limit) && args.limit > 0 ? Math.min(5000, args.limit) : 800;
  const listOpts = {
    showHidden,
    sortBy: nextSortBy,
    sortDir: nextSortDir,
    query: args.query || '',
    recursive: Boolean(args.recursive),
    offset,
    limit,
  };

  const hasExplicitPath = typeof args.path === 'string' && Boolean(args.path.trim());
  let listing;
  let highlightPath = null;
  if (hasExplicitPath) {
    const knownDrives = await resolveDrivesForPaths([args.path], shell);
    const resolved = await browserService.resolveExplicitPath(args.path, {
      knownDrives,
      remoteTimeoutMs: REMOTE_ACTION_TIMEOUT_MS,
      bypassRemoteCache: true,
    });
    highlightPath = resolved.highlightPath;
    listing = await browserService.readDirectoryEntries(resolved.dirPath, {
      ...listOpts,
      knownDrives,
      bypassRemoteCache: true,
    });
  } else {
    listing = await browserService.readDefaultDirectory(null, {
      ...listOpts,
      bypassRemoteCache: Boolean(args.forceRefresh),
    });
  }

  try {
    if (args.saveSort) {
      const resolvedPath = listing.currentPath ? normalizePathValue(listing.currentPath) : null;
      await mutateState(stateStore, (draft) => {
        let changed = false;
        if (resolvedPath && !samePath(draft.lastPath, resolvedPath)) {
          draft.lastPath = resolvedPath;
          changed = true;
        }
        if (draft.sortBy !== nextSortBy || draft.sortDir !== nextSortDir) {
          draft.sortBy = nextSortBy;
          draft.sortDir = nextSortDir;
          changed = true;
        }
        return changed;
      });
    } else {
      await saveLastPath(stateStore, listing.currentPath);
    }
  } catch (err) {
    process.stderr.write(
      `[win-explorer:browser] Failed to persist ${args.saveSort ? 'lastPath/sort' : 'lastPath'}: ${err.message}\n`
    );
  }
  const includeRoots = Boolean(args.forceRefresh) || !hasExplicitPath;
  const roots = includeRoots ? await browserService.getQuickRoots(Boolean(args.forceRefresh)) : undefined;

  const linkedListing = listing && Array.isArray(listing.entries)
    ? { ...listing, entries: attachFileResourceLinks(resourceLinkStore, listing.entries, { limit: 30 }) }
    : listing;
  return {
    content: [{ type: 'text', text: `${listing.currentPath} (${listing.totalCount})` }],
    structuredContent: {
      mode: 'directory',
      listing: linkedListing,
      ...(includeRoots ? { roots } : {}),
      prefs: serializePrefs(stateStore.getState()),
      highlightPath,
    },
  };
}

async function handleGetRecentArtifacts(args, { browserService, resourceLinkStore }) {
  const artifacts = await browserService.collectRecentArtifacts({
    includeInternal: Boolean(args.includeInternal),
    forceRefresh: Boolean(args.forceRefresh),
    query: args.query || '',
  });
  return {
    content: [{ type: 'text', text: `共找到 ${artifacts.items.length} 个最近产出文件。` }],
    structuredContent: {
      mode: 'artifacts',
      artifacts: { ...artifacts, items: attachFileResourceLinks(resourceLinkStore, artifacts.items, { limit: 30 }) },
      roots: await browserService.getQuickRoots(Boolean(args.forceRefresh)),
    },
  };
}

const PREF_VALIDATORS = {
  showHidden: (v) => typeof v === 'boolean',
  folderDoubleClick: (v) => v === 'enter' || v === 'reveal',
  sortBy: (v) => VALID_SORT_BY.has(v),
  sortDir: (v) => v === 'asc' || v === 'desc',
  terminalApp: (v) => VALID_TERMINAL_APPS.has(v),
  wtMode: (v) => v === 'new_tab' || v === 'new_window',
  editorApp: (v) => VALID_EDITOR_APPS.has(v),
  diffWrap: (v) => typeof v === 'boolean',
  groupByDir: (v) => typeof v === 'boolean',
  browserViewMode: (v) => VALID_BROWSER_VIEW_MODES.has(v),
  previewPaneOpen: (v) => typeof v === 'boolean',
  previewPaneWidth: (v) => typeof v === 'number' && Number.isFinite(v),
};

const PREF_NORMALIZERS = {
  previewPaneWidth: clampPreviewPaneWidth,
};

export async function handleUpdateBrowserPrefs(args, { stateStore, shell, browserService }) {
  const pinInfo = args.pinPath
    ? await resolvePathWithRemoteTimeout(args.pinPath, {
        knownDrives: await resolveDrivesForPaths([args.pinPath], shell),
        remoteTimeoutMs: REMOTE_ACTION_TIMEOUT_MS,
        literalOnly: true,
      })
    : null;
  if (args.pinPath && (!pinInfo || !pinInfo.isDirectory)) {
    return errorResult(
      pinInfo && pinInfo.exists
        ? '只能收藏目录，无法收藏文件'
        : '目录不存在或暂不可访问，无法收藏'
    );
  }
  const unpinTarget = args.unpinPath ? parsePathReferenceLexical(args.unpinPath).literal : '';
  const pinConvId = typeof args.pinConversationId === 'string' ? args.pinConversationId.trim().slice(0, 128) : '';
  const unpinConvId = typeof args.unpinConversationId === 'string' ? args.unpinConversationId.trim().slice(0, 128) : '';
  let pinLimitExceeded = false;
  await mutateState(stateStore, (draft) => {
    let nextPinned = draft.pinnedPaths;
    if (unpinTarget) {
      const filtered = nextPinned.filter((p) => !samePath(p, unpinTarget));
      if (filtered.length !== nextPinned.length) {
        nextPinned = filtered;
      }
    }
    if (pinInfo && pinInfo.isDirectory && !nextPinned.some((p) => samePath(p, pinInfo.path))) {
      if (nextPinned.length >= MAX_PINNED_PATHS) {
        pinLimitExceeded = true;
        return false;
      }
      nextPinned = [...nextPinned, pinInfo.path];
    }
    let changed = nextPinned !== draft.pinnedPaths;
    if (changed) {
      draft.pinnedPaths = nextPinned;
    }
    let nextPinnedConvs = Array.isArray(draft.pinnedConversationIds) ? draft.pinnedConversationIds : [];
    if (unpinConvId && nextPinnedConvs.includes(unpinConvId)) {
      nextPinnedConvs = nextPinnedConvs.filter((id) => id !== unpinConvId);
      draft.pinnedConversationIds = nextPinnedConvs;
      changed = true;
    }
    if (pinConvId && !nextPinnedConvs.includes(pinConvId)) {
      nextPinnedConvs = [pinConvId, ...nextPinnedConvs].slice(0, MAX_PINNED_CONVERSATIONS);
      draft.pinnedConversationIds = nextPinnedConvs;
      changed = true;
    }
    for (const [key, isValid] of Object.entries(PREF_VALIDATORS)) {
      if (!isValid(args[key])) continue;
      const normalize = PREF_NORMALIZERS[key];
      const nextValue = normalize ? normalize(args[key]) : args[key];
      if (draft[key] !== nextValue) {
        draft[key] = nextValue;
        changed = true;
      }
    }
    return changed;
  });
  if (pinLimitExceeded) {
    return errorResult(`收藏目录已达 ${MAX_PINNED_PATHS} 个上限，请先移除部分收藏后再添加`);
  }
  const removedPins = args.clearInvalidPins ? await browserService.clearInvalidPins() : 0;
  const includeRoots = Boolean(args.pinPath || args.unpinPath || args.clearInvalidPins);
  // stateStore version bump automatically invalidates quick roots without re-probing Windows drives.
  return {
    content: [{ type: 'text', text: '偏好已保存' }],
    structuredContent: {
      removedPins,
      prefs: serializePrefs(stateStore.getState()),
      ...(includeRoots ? { roots: await browserService.getQuickRoots(false) } : {}),
    },
  };
}

const LOCK_ERROR_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const LOCK_ERROR_TEXT_RE = /\b(?:EBUSY|EPERM|EACCES|SHARING_VIOLATION|0x80070020|0x80070021|0x80270025|0x80270026|0x80270027|0x80270028)\b|used by another process|being used by another process|正由另一进程使用|被占用|正被.*占用|无法访问.*另一进程/i;

function isFileLockError(errOrMessage) {
  if (!errOrMessage) return false;
  if (typeof errOrMessage === 'object' && typeof errOrMessage.code === 'string') {
    if (LOCK_ERROR_CODES.has(errOrMessage.code.toUpperCase())) return true;
  }
  const msg = typeof errOrMessage === 'string'
    ? errOrMessage
    : (errOrMessage?.message || String(errOrMessage));
  return LOCK_ERROR_TEXT_RE.test(msg);
}

function normalizeLockingProcesses(raw) {
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.processes) ? raw.processes : []);
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const pid = Number.isFinite(Number(item.pid)) ? Math.trunc(Number(item.pid)) : null;
    const name = String(item.name || item.appName || item.processName || '').trim();
    if (!name && pid === null) continue;
    const key = `${pid ?? ''}:${name.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const appType = typeof item.appType === 'string' && item.appType.trim()
      ? item.appType.trim()
      : (typeof item.type === 'string' && item.type.trim() ? item.type.trim() : '');
    out.push({
      ...(pid !== null ? { pid } : {}),
      name: name || `PID ${pid}`,
      ...(typeof item.appName === 'string' && item.appName.trim() ? { appName: item.appName.trim() } : {}),
      ...(appType ? { appType } : {}),
    });
  }
  return out;
}

function formatLockingHint(processes) {
  if (!Array.isArray(processes) || processes.length === 0) return '';
  const parts = processes.slice(0, 8).map((p) => {
    const label = p.name || p.appName || '未知进程';
    return p.pid !== undefined && p.pid !== null ? `${label} (PID ${p.pid})` : label;
  });
  const suffix = processes.length > 8 ? ` 等 ${processes.length} 个进程` : '';
  return `占用进程：${parts.join('、')}${suffix}`;
}

export async function attachLockingProcessHint(err, paths, shell) {
  const baseMessage = typeof err === 'string'
    ? err
    : (err instanceof Error ? err.message : String(err || ''));
  const targetPaths = (Array.isArray(paths) ? paths : [paths])
    .filter((p) => typeof p === 'string' && p.trim());
  if (!isFileLockError(err) || targetPaths.length === 0 || typeof shell?.findLockingProcesses !== 'function') {
    return { message: baseMessage, hint: '', lockingProcesses: [] };
  }
  try {
    const raw = await shell.findLockingProcesses(targetPaths, { timeoutMs: 1500 });
    const lockingProcesses = normalizeLockingProcesses(raw);
    if (lockingProcesses.length === 0) {
      return { message: baseMessage, hint: '', lockingProcesses: [] };
    }
    const hint = formatLockingHint(lockingProcesses);
    const message = baseMessage ? `${baseMessage}（${hint}）` : hint;
    return { message, hint, lockingProcesses };
  } catch {
    return { message: baseMessage, hint: '', lockingProcesses: [] };
  }
}

function lockErrorResult(text, lockingProcesses = []) {
  if (Array.isArray(lockingProcesses) && lockingProcesses.length > 0) {
    return {
      isError: true,
      content: [{ type: 'text', text }],
      structuredContent: { ok: false, lockingProcesses },
    };
  }
  return errorResult(text);
}

async function writeNewEntryWithTimeout({ checkPath, ioPath, ioTimeoutMs, write, timeoutText, existsText, failPrefix, onError = null }) {
  try {
    if (checkPath) {
      const existsRes = await runRemoteIo(checkPath, ioTimeoutMs, () =>
        pathExistsAsync(checkPath, { throwOnAccessError: true })
      );
      if (existsRes === TIMEOUT_SENTINEL) return errorResult(timeoutText);
      if (existsRes) return errorResult(existsText);
    }
    const res = await runRemoteIo(ioPath, ioTimeoutMs, write);
    if (res === TIMEOUT_SENTINEL) return errorResult(timeoutText);
  } catch (err) {
    if (typeof onError === 'function') {
      return await onError(err);
    }
    return errorResult(`${failPrefix}：${formatFsError(err)}`);
  }
  return null;
}

async function handleCreateDirectory(args, { shell, remoteTimeoutMs = REMOTE_ACTION_TIMEOUT_MS }) {
  const initialDrives = await resolveDrivesForPaths([args.parentDir], shell);
  const check = await requireExistingPath(args.parentDir, '父目录不存在', {
    shell,
    knownDrives: initialDrives,
    remoteTimeoutMs,
    literalOnly: true,
  });
  if (!check.ok) return check.error;
  if (!check.isDirectory) {
    return errorResult('目标父路径不是文件夹');
  }
  const nameCheck = validateWindowsEntryName(args.name);
  if (!nameCheck.ok) return errorResult(nameCheck.error);
  const targetPath = normalizePathValue(path.join(check.targetPath, nameCheck.name));
  const ioTimeoutMs = getRemoteProbeTimeoutMs(targetPath, initialDrives, remoteTimeoutMs);
  const writeError = await writeNewEntryWithTimeout({
    checkPath: targetPath,
    ioPath: targetPath,
    ioTimeoutMs,
    write: () => fs.promises.mkdir(targetPath),
    timeoutText: `新建文件夹超时（网络路径暂不可达）：${nameCheck.name}`,
    existsText: `同名文件或文件夹已存在：${nameCheck.name}`,
    failPrefix: '新建文件夹失败',
  });
  if (writeError) return writeError;
  return {
    content: [{ type: 'text', text: `已新建文件夹：${nameCheck.name}` }],
    structuredContent: { ok: true, path: targetPath, name: nameCheck.name },
  };
}

async function handleCreateFile(args, { shell, remoteTimeoutMs = REMOTE_ACTION_TIMEOUT_MS }) {
  const initialDrives = await resolveDrivesForPaths([args.parentDir], shell);
  const check = await requireExistingPath(args.parentDir, '父目录不存在', {
    shell,
    knownDrives: initialDrives,
    remoteTimeoutMs,
    literalOnly: true,
  });
  if (!check.ok) return check.error;
  if (!check.isDirectory) {
    return errorResult('目标父路径不是文件夹');
  }
  const nameCheck = validateWindowsEntryName(args.name);
  if (!nameCheck.ok) return errorResult(nameCheck.error);
  const targetPath = normalizePathValue(path.join(check.targetPath, nameCheck.name));
  const ioTimeoutMs = getRemoteProbeTimeoutMs(targetPath, initialDrives, remoteTimeoutMs);
  const writeError = await writeNewEntryWithTimeout({
    checkPath: targetPath,
    ioPath: targetPath,
    ioTimeoutMs,
    write: () => fs.promises.writeFile(targetPath, '', { flag: 'wx' }),
    timeoutText: `新建文件超时（网络路径暂不可达）：${nameCheck.name}`,
    existsText: `同名文件或文件夹已存在：${nameCheck.name}`,
    failPrefix: '新建文件失败',
  });
  if (writeError) return writeError;
  return {
    content: [{ type: 'text', text: `已新建文件：${nameCheck.name}` }],
    structuredContent: { ok: true, path: targetPath, name: nameCheck.name },
  };
}

const MAX_TRANSFER_BATCH = 100;
let pasteSerialQueue = Promise.resolve();

function enqueuePasteOp(fn) {
  const run = pasteSerialQueue.then(fn, fn);
  pasteSerialQueue = run.catch(() => {});
  return run;
}

function samePathListIgnoringCase(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  const setA = new Set(a.map((p) => normalizePathValue(p).toLowerCase()));
  if (setA.size !== b.length) return false;
  for (const p of b) {
    if (!setA.has(normalizePathValue(p).toLowerCase())) return false;
  }
  return true;
}

async function handlePasteEntries(args, ctx) {
  return enqueuePasteOp(() => handlePasteEntriesInner(args, ctx));
}

async function handlePasteEntriesInner(args, { shell, remoteTimeoutMs = REMOTE_ACTION_TIMEOUT_MS }) {
  const destDrives = await resolveDrivesForPaths([args.destDir], shell);
  const destCheck = await requireExistingPath(args.destDir, '目标目录不存在', {
    shell,
    knownDrives: destDrives,
    remoteTimeoutMs,
    literalOnly: true,
  });
  if (!destCheck.ok) return destCheck.error;
  if (!destCheck.isDirectory) {
    return errorResult('粘贴目标路径不是文件夹');
  }

  const destDir = destCheck.targetPath;
  let rawSources = collectRawInputPaths(args);
  let mode = args.mode === 'move' ? 'move' : args.mode === 'copy' ? 'copy' : null;
  let fromClipboard = false;
  if (rawSources.length === 0) {
    fromClipboard = true;
    if (typeof shell.readFilesFromSystemClipboard !== 'function') {
      return errorResult('当前环境不支持读取剪贴板文件');
    }
    const clip = await shell.readFilesFromSystemClipboard(destDir, {
      preferText: false,
      imageNameStyle: 'timestamp',
    });
    if (clip && clip.kind === 'image') {
      const clipImagePath = (typeof clip.path === 'string' && clip.path.trim())
        ? clip.path.trim()
        : (Array.isArray(clip.paths) && typeof clip.paths[0] === 'string' ? clip.paths[0].trim() : '');
      if (clipImagePath) {
        const savedPath = normalizePathValue(clipImagePath);
        return {
          content: [{ type: 'text', text: `已将剪贴板图片保存为 ${path.basename(savedPath)}` }],
          structuredContent: {
            ok: true,
            mode: 'image',
            destDir,
            count: 1,
            skipped: 0,
            createdPaths: [savedPath],
            highlightPath: savedPath,
          },
        };
      }
    }
    if (!clip || clip.kind !== 'files' || !Array.isArray(clip.paths) || clip.paths.length === 0) {
      return errorResult('剪贴板中没有可粘贴的文件、文件夹或图片');
    }
    rawSources = clip.paths;
    if (!mode) {
      mode = clip.dropEffect === 'move' ? 'move' : 'copy';
    }
  }
  if (!mode) mode = 'copy';

  if (rawSources.length > MAX_TRANSFER_BATCH) {
    return errorResult(`单次最多粘贴 ${MAX_TRANSFER_BATCH} 项（当前 ${rawSources.length} 项）`);
  }

  const check = await resolveBatchExistingPaths(
    { paths: rawSources },
    { shell, literalOnly: true, skipBrokenLinks: true }
  );
  if (!check.ok) return check.error;

  let meta;
  try {
    meta = await shell.transferFiles(check.paths, destDir, {
      mode,
      renameOnCollision: args.renameOnCollision !== false,
    });
  } catch (err) {
    const verb = mode === 'move' ? '移动' : '复制';
    const rawMsg = err instanceof Error ? err.message : String(err || '未知错误');
    const baseMsg = rawMsg.includes(verb) ? rawMsg : `${verb}失败：${rawMsg}`;
    const lockCandidates = args.renameOnCollision === false
      ? [...check.paths, ...check.paths.map((p) => normalizePathValue(path.join(destDir, path.basename(p))))]
      : check.paths;
    const lockInfo = await attachLockingProcessHint(err, lockCandidates, shell);
    const finalMsg = lockInfo.hint ? `${baseMsg}（${lockInfo.hint}）` : baseMsg;
    return lockErrorResult(finalMsg, lockInfo.lockingProcesses);
  }

  if (mode === 'move' && fromClipboard && typeof shell.copyTextToSystemClipboard === 'function') {
    try {
      let shouldClear = true;
      if (typeof shell.readFilesFromSystemClipboard === 'function') {
        const curClip = await shell.readFilesFromSystemClipboard('', { preferText: false });
        if (
          !curClip ||
          curClip.kind !== 'files' ||
          curClip.dropEffect !== 'move' ||
          !samePathListIgnoringCase(curClip.paths, rawSources)
        ) {
          shouldClear = false;
        }
      }
      if (shouldClear) {
        await shell.copyTextToSystemClipboard('');
      }
    } catch {
      // Non-fatal clipboard cleanup failure.
    }
  }

  const verb = mode === 'move' ? '移动' : '复制';
  const createdPaths = Array.isArray(meta.createdPaths) ? meta.createdPaths : [];
  const count = typeof meta.count === 'number' ? meta.count : check.paths.length;
  const skipped = check.skipped + (meta.skipped || 0);
  const msg = mode === 'move' && count === 0 && skipped === 0
    ? '文件已在当前目录，无需移动'
    : skipped
      ? `已${verb} ${count} 项到 ${path.basename(destDir) || destDir}（跳过 ${skipped} 项）`
      : `已${verb} ${count} 项到 ${path.basename(destDir) || destDir}`;
  return {
    content: [{ type: 'text', text: msg }],
    structuredContent: {
      ok: true,
      mode,
      destDir,
      count,
      skipped,
      createdPaths,
      highlightPath: createdPaths[0] || null,
    },
  };
}

async function resolveUniqueZipDest(destDir, rawArchiveName, firstSourcePath, sourceCount, knownDrives, remoteTimeoutMs) {
  let baseStem = '';
  if (typeof rawArchiveName === 'string' && rawArchiveName.trim()) {
    const cleaned = rawArchiveName.trim().replace(/\.zip$/i, '').trim();
    if (!cleaned) return { ok: false, error: errorResult('压缩包名称不能为空') };
    const check = validateWindowsEntryName(`${cleaned}.zip`);
    if (!check.ok) return { ok: false, error: errorResult(check.error) };
    baseStem = check.name.replace(/\.zip$/i, '');
  } else if (sourceCount === 1 && firstSourcePath) {
    const base = path.basename(firstSourcePath.replace(/[\\/]+$/, ''));
    const ext = path.extname(base);
    baseStem = (ext && base.length > ext.length ? base.slice(0, -ext.length) : base) || 'archive';
  } else {
    const dirBase = path.basename(destDir.replace(/[\\/]+$/, ''));
    baseStem = dirBase && !/^[a-zA-Z]:$/.test(dirBase) ? dirBase : 'archive';
  }

  const nameCheck = validateWindowsEntryName(`${baseStem}.zip`);
  if (!nameCheck.ok) baseStem = 'archive';

  const ioTimeoutMs = getRemoteProbeTimeoutMs(destDir, knownDrives, remoteTimeoutMs);
  for (let idx = 1; idx <= 50; idx += 1) {
    const candidateName = idx === 1 ? `${baseStem}.zip` : `${baseStem} (${idx}).zip`;
    const candidatePath = normalizePathValue(path.join(destDir, candidateName));
    const existsRes = await runRemoteIo(candidatePath, ioTimeoutMs, () => pathExistsAsync(candidatePath));
    if (existsRes === TIMEOUT_SENTINEL) {
      return { ok: false, error: errorResult(`检查目标压缩包超时：${candidateName}`) };
    }
    if (!existsRes) {
      return { ok: true, zipPath: candidatePath, zipName: candidateName };
    }
  }
  return { ok: false, error: errorResult('目标目录存在过多同名压缩包，请指定新名称') };
}

async function handleCompressToZip(args, { shell, remoteTimeoutMs = REMOTE_ACTION_TIMEOUT_MS }) {
  const rawSources = collectRawInputPaths(args);
  if (rawSources.length === 0) {
    return errorResult('缺少要打包的文件或文件夹路径');
  }
  if (rawSources.length > MAX_TRANSFER_BATCH) {
    return errorResult(`单次最多打包 ${MAX_TRANSFER_BATCH} 项`);
  }
  const check = await resolveBatchExistingPaths(
    { paths: rawSources },
    { shell, literalOnly: true, skipBrokenLinks: true }
  );
  if (!check.ok) return check.error;

  const rawDestDir = typeof args.destDir === 'string' && args.destDir.trim()
    ? args.destDir.trim()
    : path.dirname(check.paths[0]);
  const destDrives = await resolveDrivesForPaths([rawDestDir], shell);
  const destCheck = await requireExistingPath(rawDestDir, '目标目录不存在', {
    shell,
    knownDrives: destDrives,
    remoteTimeoutMs,
    literalOnly: true,
  });
  if (!destCheck.ok) return destCheck.error;
  if (!destCheck.isDirectory) {
    return errorResult('压缩包输出目录不是文件夹');
  }

  const dest = await resolveUniqueZipDest(
    destCheck.targetPath,
    args.archiveName,
    check.paths[0],
    check.paths.length,
    destDrives,
    remoteTimeoutMs
  );
  if (!dest.ok) return dest.error;

  const meta = await shell.createZipArchive(check.paths, dest.zipPath);
  const zipPath = meta.path || dest.zipPath;
  const entryCount = meta.entryCount || check.paths.length;
  const wantCopy = Boolean(args.copyToClipboard);
  let copiedToClipboard = false;
  let clipboardError = '';
  if (wantCopy) {
    if (typeof shell.copyFilesToSystemClipboard === 'function') {
      try {
        await shell.copyFilesToSystemClipboard([zipPath], { cut: false });
        copiedToClipboard = true;
      } catch (err) {
        clipboardError = err?.message || String(err);
      }
    } else {
      clipboardError = '当前环境不支持复制文件到剪贴板';
    }
  }
  const text = wantCopy
    ? copiedToClipboard
      ? `已打包生成 ${dest.zipName} 并复制到剪贴板（共 ${entryCount} 项）`
      : `已打包生成 ${dest.zipName}（共 ${entryCount} 项），但复制到剪贴板失败：${clipboardError}`
    : `已打包生成 ${dest.zipName}（共 ${entryCount} 项）`;
  return {
    content: [{ type: 'text', text }],
    structuredContent: {
      ok: true,
      path: zipPath,
      name: dest.zipName,
      entryCount,
      bytes: meta.bytes || 0,
      skipped: check.skipped,
      ...(wantCopy ? { copiedToClipboard, ...(clipboardError ? { clipboardError } : {}) } : {}),
    },
  };
}

async function handleRenameEntry(args, { shell, remoteTimeoutMs = REMOTE_ACTION_TIMEOUT_MS }) {
  const initialDrives = await resolveDrivesForPaths([args.path], shell);
  const check = await requireExistingPath(args.path, '文件或目录不存在', {
    shell,
    knownDrives: initialDrives,
    remoteTimeoutMs,
    literalOnly: true,
  });
  if (!check.ok) return check.error;
  if (isFsRoot(check.targetPath)) {
    return errorResult('不能重命名磁盘根目录');
  }
  const nameCheck = validateWindowsEntryName(args.newName);
  if (!nameCheck.ok) return errorResult(nameCheck.error);
  const parentDir = normalizePathValue(path.dirname(check.targetPath));
  const nextPath = normalizePathValue(path.join(parentDir, nameCheck.name));
  if (check.targetPath === nextPath) {
    return {
      content: [{ type: 'text', text: '名称未变化' }],
      structuredContent: { ok: true, oldPath: check.targetPath, newPath: nextPath, name: nameCheck.name },
    };
  }
  const ioTimeoutMs = getRemoteProbeTimeoutMs(check.targetPath, initialDrives, remoteTimeoutMs);
  const caseOnlyChange = samePath(check.targetPath, nextPath);
  if (caseOnlyChange) {
    const sourceName = path.basename(check.targetPath);
    let siblingNames;
    try {
      siblingNames = await runRemoteIo(parentDir, ioTimeoutMs, () => fs.promises.readdir(parentDir));
    } catch (err) {
      return errorResult(`重命名失败：${formatFsError(err)}`);
    }
    if (siblingNames === TIMEOUT_SENTINEL) {
      return errorResult(`重命名超时（网络路径暂不可达）：${nameCheck.name}`);
    }
    if (Array.isArray(siblingNames)) {
      const hasExactTarget = siblingNames.some(
        (entryName) => entryName === nameCheck.name && entryName !== sourceName
      );
      const hasExactSource = siblingNames.includes(sourceName);
      const matchingCaseInsensitive = siblingNames.filter(
        (entryName) => entryName.toLowerCase() === nameCheck.name.toLowerCase()
      );
      if (hasExactTarget && (hasExactSource || matchingCaseInsensitive.length > 1)) {
        return errorResult(`目标名称已存在：${nameCheck.name}`);
      }
    }
  }
  const writeError = await writeNewEntryWithTimeout({
    checkPath: caseOnlyChange ? null : nextPath,
    ioPath: check.targetPath,
    ioTimeoutMs,
    write: () => fs.promises.rename(check.targetPath, nextPath),
    timeoutText: `重命名超时（网络路径暂不可达）：${nameCheck.name}`,
    existsText: `目标名称已存在：${nameCheck.name}`,
    failPrefix: '重命名失败',
    onError: async (err) => {
      const baseMsg = `重命名失败：${formatFsError(err)}`;
      const lockInfo = await attachLockingProcessHint(err, [check.targetPath], shell);
      const finalMsg = lockInfo.hint ? `${baseMsg}（${lockInfo.hint}）` : baseMsg;
      return lockErrorResult(finalMsg, lockInfo.lockingProcesses);
    },
  });
  if (writeError) return writeError;
  return {
    content: [{ type: 'text', text: `已重命名为：${nameCheck.name}` }],
    structuredContent: { ok: true, oldPath: check.targetPath, newPath: nextPath, name: nameCheck.name },
  };
}

const MAX_TRASH_BATCH = 200;

function getProtectedTrashRoots() {
  const home = os.homedir();
  const sysDrive = (process.env.SystemDrive || 'C:').replace(/[\\/]+$/, '');
  const candidates = [
    home,
    home ? path.join(home, '.gemini') : '',
    process.env.SystemRoot || `${sysDrive}\\Windows`,
    process.env.ProgramFiles || `${sysDrive}\\Program Files`,
    process.env['ProgramFiles(x86)'] || `${sysDrive}\\Program Files (x86)`,
    process.env.ProgramData || `${sysDrive}\\ProgramData`,
  ];
  return candidates.map((p) => normalizePathValue(p)).filter(Boolean);
}

function isProtectedTrashRoot(targetPath, protectedRoots) {
  return protectedRoots.some((rootPath) => samePath(targetPath, rootPath));
}

function getUnsupportedRecycleReason(targetPath, knownDrives = []) {
  if (isRemoteOrNetworkPath(targetPath, knownDrives)) {
    return `网络路径不支持安全移入回收站（为防止永久删除已拦截）：${targetPath}`;
  }
  const matched = findDriveByPath(targetPath, knownDrives);
  if (matched && matched.driveType && matched.driveType !== 'fixed') {
    return `非本地固定磁盘不支持安全移入回收站（为防止永久删除已拦截）：${targetPath}`;
  }
  return null;
}

async function handleTrashEntries(args, { shell }) {
  const rawCandidates = collectRawInputPaths(args);
  if (rawCandidates.length > MAX_TRASH_BATCH) {
    return errorResult(`单次移入回收站最多支持 ${MAX_TRASH_BATCH} 项，请分批操作`);
  }
  const protectedRoots = getProtectedTrashRoots();
  const knownDrives = await resolveDrivesForPaths(rawCandidates, shell);
  for (const raw of rawCandidates) {
    const parsed = parsePathReferenceLexical(raw).literal || raw;
    if (isProtectedTrashRoot(parsed, protectedRoots)) {
      return errorResult(`拒绝将受保护的系统或用户根目录移入回收站：${parsed}`);
    }
    const blocked = getUnsupportedRecycleReason(parsed, knownDrives);
    if (blocked) {
      return errorResult(blocked);
    }
  }
  const check = await resolveBatchExistingPaths(args, { shell, knownDrives, literalOnly: true });
  if (!check.ok) return check.error;
  for (const p of check.paths) {
    if (isFsRoot(p)) {
      return errorResult(`拒绝将磁盘根目录移入回收站：${p}`);
    }
    if (isProtectedTrashRoot(p, protectedRoots)) {
      return errorResult(`拒绝将受保护的系统或用户根目录移入回收站：${p}`);
    }
    const blocked = getUnsupportedRecycleReason(p, knownDrives);
    if (blocked) {
      return errorResult(blocked);
    }
  }
  if (!shell || typeof shell.moveToRecycleBin !== 'function') {
    return errorResult('当前环境不支持安全移入回收站');
  }
  let meta;
  try {
    meta = await shell.moveToRecycleBin(check.paths);
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err || '未知错误');
    const baseMsg = rawMsg.includes('移入回收站') ? rawMsg : `移入回收站失败：${rawMsg}`;
    const lockInfo = await attachLockingProcessHint(err, check.paths, shell);
    const finalMsg = lockInfo.hint ? `${baseMsg}（${lockInfo.hint}）` : baseMsg;
    return lockErrorResult(finalMsg, lockInfo.lockingProcesses);
  }
  const failedItems = Array.isArray(meta?.failed) ? meta.failed : [];
  const failedPaths = failedItems
    .map((it) => (typeof it === 'string' ? it : it?.path))
    .filter((p) => typeof p === 'string' && p.trim());
  const failedErrText = failedItems
    .map((it) => (typeof it === 'string' ? '' : (it?.error || it?.message || '')))
    .filter(Boolean)
    .join('; ') || (typeof meta?.error === 'string' ? meta.error : '');
  let lockingProcesses = [];
  let lockHint = '';
  if ((failedItems.length > 0 || meta?.error) && isFileLockError(failedErrText)) {
    const lockInfo = await attachLockingProcessHint(
      failedErrText,
      failedPaths.length > 0 ? failedPaths : check.paths,
      shell
    );
    lockingProcesses = lockInfo.lockingProcesses;
    lockHint = lockInfo.hint;
  }
  const count = meta?.count || 0;
  if (count === 0 && (failedItems.length > 0 || meta?.error)) {
    const baseMsg = failedErrText ? `移入回收站失败：${failedErrText}` : '移入回收站失败';
    const finalMsg = lockHint ? `${baseMsg}（${lockHint}）` : baseMsg;
    return lockErrorResult(finalMsg, lockingProcesses);
  }
  const skipped = check.skipped + (meta?.skipped || 0);
  const baseMsg = count > 1
    ? `已将 ${count} 项移入回收站`
    : count === 1
      ? `已移入回收站：${path.basename(meta.paths?.[0] || check.paths[0])}`
      : '没有项目被移入回收站';
  const details = [];
  if (skipped) details.push(`跳过 ${skipped} 个失效路径`);
  if (failedItems.length > 0) details.push(`${failedItems.length} 项失败`);
  if (lockHint) details.push(lockHint);
  return {
    content: [{ type: 'text', text: details.length > 0 ? `${baseMsg}（${details.join('，')}）` : baseMsg }],
    structuredContent: {
      ok: true,
      ...meta,
      skipped,
      ...(lockingProcesses.length > 0 ? { lockingProcesses } : {}),
    },
  };
}

async function handleOcrImage(args, { shell }) {
  const check = await requireExistingFile(args.path, {
    shell,
    notFoundPrefix: '图片文件不存在',
  });
  if (!check.ok) return check.error;
  if (!shell || typeof shell.ocrImageFile !== 'function') {
    return errorResult('当前环境不支持 Windows OCR 文字识别');
  }
  const rp = await resolveRealPathSafe(check.targetPath, {
    knownDrives: check.knownDrives,
    knownIsSymlink: typeof check.meta?.isSymlink === 'boolean' ? check.meta.isSymlink : undefined,
    timeoutMs: SYMLINK_TARGET_TIMEOUT_MS,
    remoteTimeoutMs: REMOTE_ACTION_TIMEOUT_MS,
  });
  if (rp.timedOut) {
    return errorResult('图片文件位于网络路径且读取超时');
  }
  const isRemote = isRemoteOrNetworkPath(check.targetPath, check.knownDrives) || rp.isRemote;
  const ioTarget = rp.isSymlink || rp.isRemote ? (rp.realPath || check.targetPath) : check.targetPath;
  if (!isRemote && typeof shell.isCloudPlaceholder === 'function') {
    try {
      if (await shell.isCloudPlaceholder(ioTarget)) {
        return errorResult('该文件为 OneDrive 仅联机占位文件，未下载到本地，请先在资源管理器中下载后再识别');
      }
    } catch {
      // Fail-open when placeholder check fails (helper still guards Invoke-OcrImageFile).
    }
  }
  let res;
  try {
    res = await shell.ocrImageFile(ioTarget);
  } catch (err) {
    return errorResult(err instanceof Error ? err.message : String(err || '图片 OCR 识别失败'));
  }
  if (!res || res.ok === false) {
    return errorResult(res?.error || '图片 OCR 识别失败');
  }
  const text = typeof res.text === 'string' ? res.text : '';
  const language = typeof res.language === 'string' ? res.language : '';
  const lineCount = Number.isInteger(res.lineCount)
    ? res.lineCount
    : (text ? text.split(/\r?\n/).filter(Boolean).length : 0);
  return {
    content: [{ type: 'text', text: text ? `已识别图片文字（${lineCount} 行）` : '未在图片中识别到文字' }],
    structuredContent: {
      ok: true,
      path: check.targetPath,
      text,
      language,
      lineCount,
    },
  };
}

async function handlePreviewFileContent(args, { shell }) {
  const check = await requireExistingFile(args.path, { shell, allowDirectory: true });
  if (!check.ok) return check.error;
  const res = await readQuickLookPreview(check.targetPath, {
    shell,
    knownDrives: check.knownDrives,
    remoteTimeoutMs: REMOTE_ACTION_TIMEOUT_MS,
    prefetchedMeta: check.meta,
    cursor: args.cursor,
    mode: args.mode,
    encoding: args.encoding,
  });
  if (!res.ok) return errorResult(res.error);
  const previewName = res.preview?.meta?.name || res.preview?.name || check.meta?.name || '';
  return {
    content: [{ type: 'text', text: `已读取文件预览：${previewName}` }],
    structuredContent: { ok: true, preview: res.preview },
  };
}

async function handlePrepareHtmlPreview(args, { shell }) {
  const check = await requireExistingFile(args.path, {
    shell,
    notFoundPrefix: 'HTML 文件不存在',
    dirError: '目标不是有效的 HTML 文件',
    brokenLinkError: '目标不是有效的 HTML 文件',
  });
  if (!check.ok) return check.error;
  const ext = check.meta?.ext || path.extname(check.targetPath).toLowerCase();
  if (!isHtmlExt(ext)) {
    return errorResult(`不支持的 HTML 预览格式：${ext || '未知扩展名'}`);
  }
  const res = await readHtmlPreview(check.targetPath, {
    allowScripts: args.allowScripts === true,
    theme: args.theme === 'dark' ? 'dark' : 'light',
    shell,
    knownDrives: check.knownDrives,
    remoteTimeoutMs: REMOTE_ACTION_TIMEOUT_MS,
    prefetchedMeta: check.meta,
  });
  if (!res.ok) return errorResult(res.error);
  return {
    content: [{ type: 'text', text: `已准备 HTML 渲染预览：${check.meta.name}` }],
    structuredContent: {
      ok: true,
      html: res.html,
    },
  };
}

async function handleManagePastedCache(args, { questionStore, pastedImagesDir }) {
  const action = args.action === 'prune' ? 'prune' : 'stats';
  const keepPaths = [
    ...(questionStore?.getReferencedFilePaths?.() || []),
    ...getSessionPastedImages(),
  ];
  const minAgeMs = PASTED_IMAGE_RECENT_GRACE_MS;
  let removed = 0;
  let freedBytes = 0;
  if (action === 'prune' && pastedImagesDir) {
    const pruned = prunePastedImages(pastedImagesDir, {
      maxFiles: 0,
      maxAgeMs: 0,
      minAgeMs,
      keepPaths,
    });
    removed = pruned.removed;
    freedBytes = pruned.freedBytes || 0;
  }
  const stats = inspectPastedImagesCache(pastedImagesDir, { keepPaths, minAgeMs });
  return {
    content: [
      {
        type: 'text',
        text: action === 'prune'
          ? `已清理 ${removed} 个未引用截图缓存`
          : `截图缓存共 ${stats.totalCount} 个（未引用 ${stats.unreferencedCount} 个）`,
      },
    ],
    structuredContent: {
      ok: true,
      action,
      removed,
      freedBytes,
      ...stats,
    },
  };
}

async function handleSetBrowserTarget(args, { stateStore, shell, browserTargetState, signal }) {
  const mode = args.mode === 'artifacts' ? 'artifacts' : 'directory';
  const assignedSeq = browserTargetState ? ((Number(browserTargetState.seq) || 0) + 1) : 1;
  if (browserTargetState) browserTargetState.seq = assignedSeq;
  let targetPath = '';
  let dirPath = '';
  let highlightPath = null;
  if (mode === 'directory') {
    const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
    if (!rawPath) {
      return errorResult('缺少要跳转的文件或目录路径');
    }
    const check = await requireExistingPath(rawPath, '目标路径不存在', { shell, literalOnly: true });
    if (!check.ok) return check.error;
    targetPath = check.targetPath;
    dirPath = check.isDirectory ? check.targetPath : normalizePathValue(path.dirname(check.targetPath));
    highlightPath = check.isDirectory ? null : check.targetPath;
    if (dirPath && stateStore) {
      try {
        await saveLastPath(stateStore, dirPath);
      } catch {
        // Non-fatal persistence failure.
      }
    }
  }
  const entry = {
    mode,
    path: targetPath || null,
    dirPath: dirPath || null,
    highlightPath,
    seq: assignedSeq,
    at: Date.now(),
  };
  let delivered = false;
  if (browserTargetState && assignedSeq >= (Number(browserTargetState.target?.seq) || 0)) {
    browserTargetState.target = entry;
    const waiters = getBrowserTargetWaiters(browserTargetState);
    if (waiters && waiters.size > 0) {
      let consumedByWaiter = false;
      for (const waiter of Array.from(waiters)) {
        if (entry.seq > waiter.afterSeq && waiter.deliver(entry)) {
          delivered = true;
          if (waiter.consume) consumedByWaiter = true;
        }
      }
      if (consumedByWaiter && browserTargetState.target?.seq === entry.seq) {
        browserTargetState.target = null;
      }
    }
    // Cover the few-millisecond gap while an open browser panel reconnects between long-poll cycles.
    if (
      !delivered &&
      browserTargetState.lastWaiterEndedAt > 0 &&
      Date.now() - browserTargetState.lastWaiterEndedAt <= RECENT_LISTENER_GRACE_MS
    ) {
      delivered = await waitForTargetDelivery(browserTargetState, entry.seq, DELIVERY_WAIT_MS, signal);
    }
  }
  return {
    content: [
      {
        type: 'text',
        text: mode === 'artifacts'
          ? (delivered ? '已在文件浏览器中切换到最近产出' : '已设定浏览器跳转目标：最近产出')
          : (delivered ? `已在文件浏览器中定位：${targetPath}` : `已设定浏览器定位目标：${targetPath}`),
      },
    ],
    structuredContent: { ok: true, target: entry, delivered },
  };
}

function buildBrowserTargetResult(target) {
  return {
    content: [{ type: 'text', text: `已读取跳转目标：${target.path || target.mode}` }],
    structuredContent: { ok: true, hasTarget: true, target },
  };
}

function buildEmptyBrowserTargetResult() {
  return {
    content: [{ type: 'text', text: '无待处理跳转目标' }],
    structuredContent: { ok: true, hasTarget: false, target: null },
  };
}

async function handleConsumeBrowserTarget(args, { browserTargetState, signal }) {
  const afterSeq = Number.isInteger(args.afterSeq) ? args.afterSeq : 0;
  const consume = args.consume !== false;
  const rawWaitMs = Number(args.waitMs);
  const waitMs = Number.isFinite(rawWaitMs) && rawWaitMs > 0
    ? Math.min(MAX_BROWSER_TARGET_WAIT_MS, Math.trunc(rawWaitMs))
    : 0;
  const target = readFreshBrowserTarget(browserTargetState);
  if (target && target.seq > afterSeq) {
    if (consume && browserTargetState) {
      browserTargetState.target = null;
      notifyTargetDelivered(browserTargetState, target.seq);
    }
    if (waitMs > 0 && browserTargetState) {
      browserTargetState.lastWaiterEndedAt = Date.now();
    }
    return buildBrowserTargetResult(target);
  }
  if (!browserTargetState || waitMs <= 0 || signal?.aborted) {
    return buildEmptyBrowserTargetResult();
  }
  const waiters = getBrowserTargetWaiters(browserTargetState);
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const cleanup = () => {
      waiters.delete(waiter);
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
    };
    const waiter = {
      afterSeq,
      consume,
      deliver(nextTarget) {
        if (settled) return false;
        settled = true;
        cleanup();
        browserTargetState.lastWaiterEndedAt = Date.now();
        resolve(buildBrowserTargetResult(nextTarget));
        return true;
      },
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (waiters.size === 0) {
        browserTargetState.lastWaiterEndedAt = 0;
      }
      resolve(buildEmptyBrowserTargetResult());
    };
    waiters.add(waiter);
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      browserTargetState.lastWaiterEndedAt = Date.now();
      resolve(buildEmptyBrowserTargetResult());
    }, waitMs);
    timer.unref?.();
    if (signal && typeof signal.addEventListener === 'function') {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

const MAX_CONTEXT_RESOURCE_LINKS = 15;

async function handleCreateContextResourceLinks(args, { resourceLinkStore, shell }) {
  if (!resourceLinkStore) {
    return {
      content: [{ type: 'text', text: '动态资源链接未启用' }],
      structuredContent: { ok: true, links: [] },
    };
  }
  const rawItems = Array.isArray(args.items) ? args.items.slice(0, MAX_CONTEXT_RESOURCE_LINKS) : [];
  if (rawItems.length === 0) {
    return {
      content: [{ type: 'text', text: '无需要生成的资源链接' }],
      structuredContent: { ok: true, links: [] },
    };
  }
  const candidatePaths = rawItems
    .map((it) => (it && typeof it.path === 'string' ? it.path : ''))
    .filter(Boolean);
  const knownDrives = await resolveDrivesForPaths(candidatePaths, shell);
  const links = [];
  for (const item of rawItems) {
    if (!item || typeof item !== 'object' || typeof item.path !== 'string' || !item.path.trim()) continue;
    const kind = item.kind === 'diff' ? 'diff' : 'file';
    if (kind === 'diff') {
      const link = resourceLinkStore.registerDiff({
        path: item.path,
        oldPath: typeof item.oldPath === 'string' ? item.oldPath : '',
        base: typeof item.base === 'string' ? item.base : '',
        name: typeof item.name === 'string' ? item.name : '',
      });
      if (link) links.push(link);
      continue;
    }
    const info = await resolvePathWithRemoteTimeout(item.path, {
      knownDrives,
      remoteTimeoutMs: REMOTE_FALLBACK_TIMEOUT_MS,
      literalOnly: true,
    });
    if (!info.path || !info.exists || info.isDirectory) continue;
    const link = resourceLinkStore.registerFile({
      path: info.path,
      name: typeof item.name === 'string' ? item.name : '',
      location: typeof item.location === 'string' ? item.location : null,
    });
    if (link) links.push(link);
  }
  return {
    content: [{ type: 'text', text: `已生成 ${links.length} 个上下文资源链接` }],
    structuredContent: { ok: true, links },
  };
}

export const BROWSER_TOOLS = [
  {
    schema: {
      name: 'open_explorer_browser',
      title: '文件浏览器',
      description: '打开侧边栏/全局文件浏览器，浏览 Windows 本地盘符、工作区与反重力产出目录。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '可选：初始目录或文件路径' },
          mode: {
            type: 'string',
            enum: ['directory', 'artifacts'],
            description: '可选：视图模式（directory 目录浏览，artifacts 最近产出）',
          },
        },
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: APP_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: '文件浏览器', hideFloatingComposer: true },
            { type: 'global', title: '文件浏览器' },
          ],
        },
      },
    },
    handler: handleOpenExplorerBrowser,
  },
  {
    schema: {
      name: 'list_directory',
      title: '列出目录内容',
      description: '列出指定目录下的文件与子文件夹，供文件浏览器面板使用。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          showHidden: { type: 'boolean' },
          sortBy: { type: 'string', enum: ['name', 'mtime', 'size', 'ext'] },
          sortDir: { type: 'string', enum: ['asc', 'desc'] },
          saveSort: { type: 'boolean' },
          query: { type: 'string' },
          recursive: { type: 'boolean' },
          forceRefresh: { type: 'boolean' },
          offset: { type: 'integer', description: '可选：分页偏移量（默认 0）' },
          limit: { type: 'integer', description: '可选：每页返回条数（1-5000，默认 800）' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleListDirectory,
  },
  {
    schema: {
      name: 'get_recent_artifacts',
      title: '获取最近反重力产出',
      description: '扫描 ~/.gemini/antigravity/brain 下的最近产出文件列表。',
      inputSchema: {
        type: 'object',
        properties: {
          includeInternal: { type: 'boolean' },
          query: { type: 'string' },
          forceRefresh: { type: 'boolean' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleGetRecentArtifacts,
  },
  {
    schema: {
      name: 'update_browser_prefs',
      title: '保存面板偏好',
      description: '保存收藏路径、隐藏文件、排序、视图与双栏预览、终端/外部编辑器引擎、差异换行、目录分组、会话置顶及双击文件夹行为等偏好。',
      inputSchema: {
        type: 'object',
        properties: {
          pinPath: { type: 'string' },
          unpinPath: { type: 'string' },
          clearInvalidPins: { type: 'boolean', description: '清理确认已失效的本地目录收藏' },
          showHidden: { type: 'boolean' },
          folderDoubleClick: { type: 'string', enum: ['enter', 'reveal'] },
          sortBy: { type: 'string', enum: ['name', 'mtime', 'size', 'ext'] },
          sortDir: { type: 'string', enum: ['asc', 'desc'] },
          terminalApp: { type: 'string', enum: ['auto', 'wt', 'pwsh', 'gitbash', 'powershell'] },
          wtMode: { type: 'string', enum: ['new_tab', 'new_window'] },
          editorApp: { type: 'string', enum: ['auto', 'vscode', 'cursor', 'notepadpp', 'default'] },
          diffWrap: { type: 'boolean' },
          groupByDir: { type: 'boolean' },
          browserViewMode: { type: 'string', enum: ['list', 'grid'] },
          previewPaneOpen: { type: 'boolean' },
          previewPaneWidth: { type: 'integer' },
          pinConversationId: { type: 'string' },
          unpinConversationId: { type: 'string' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleUpdateBrowserPrefs,
  },
  {
    schema: {
      name: 'create_directory',
      title: '新建文件夹',
      description: '在指定父目录下创建新文件夹。',
      inputSchema: {
        type: 'object',
        properties: {
          parentDir: { type: 'string' },
          name: { type: 'string' },
        },
        required: ['parentDir', 'name'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleCreateDirectory,
  },
  {
    schema: {
      name: 'create_file',
      title: '新建空白文件',
      description: '在指定父目录下新建一个空白文件（同名不覆盖）。',
      inputSchema: {
        type: 'object',
        properties: {
          parentDir: { type: 'string' },
          name: { type: 'string' },
        },
        required: ['parentDir', 'name'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleCreateFile,
  },
  {
    schema: {
      name: 'paste_entries',
      title: '粘贴文件或文件夹',
      description: '从系统剪贴板（CF_HDROP 文件或位图/PNG 图片）或指定路径列表，使用 Windows 原生 IFileOperation 复制/移动项目，或将剪贴板图片保存为 PNG 到目标目录。',
      inputSchema: {
        type: 'object',
        properties: {
          destDir: { type: 'string' },
          paths: { type: 'array', items: { type: 'string' } },
          mode: { type: 'string', enum: ['copy', 'move'] },
          renameOnCollision: { type: 'boolean' },
        },
        required: ['destDir'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handlePasteEntries,
  },
  {
    schema: {
      name: 'compress_to_zip',
      title: '打包为 ZIP 压缩包',
      description: '将选中的一个或多个文件/文件夹原子打包为目标目录下的 ZIP 压缩包。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          paths: { type: 'array', items: { type: 'string' } },
          destDir: { type: 'string' },
          archiveName: { type: 'string' },
          copyToClipboard: { type: 'boolean', description: '可选：打包成功后同时将生成的 ZIP 文件复制到系统剪贴板' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleCompressToZip,
  },
  {
    schema: {
      name: 'rename_entry',
      title: '重命名文件或文件夹',
      description: '在同级目录下安全重命名单个文件或文件夹。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          newName: { type: 'string' },
        },
        required: ['path', 'newName'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleRenameEntry,
  },
  {
    schema: {
      name: 'trash_entries',
      title: '安全移入回收站',
      description: '将一个或多个文件/文件夹移入 Windows 系统回收站（不永久删除）。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          paths: { type: 'array', items: { type: 'string' } },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleTrashEntries,
  },
  {
    schema: {
      name: 'preview_file_content',
      title: '内置快速预览文件',
      description: '读取图片缩略图、分段文本（支持 head/tail 与手动编码）、结构化预览（CSV/JSON/SVG/LNK）、目录 Top-8 体积分布或文件属性，供 Quick Look 预览使用。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          cursor: { type: 'string', maxLength: 96, description: '续读时传入上一段返回的 nextCursor' },
          mode: { type: 'string', enum: ['head', 'tail'], description: '文本预览位置（默认 head，大日志可传 tail 直达末尾）' },
          encoding: {
            type: 'string',
            enum: ['auto', 'utf-8', 'gb18030', 'utf-16le', 'utf-16be'],
            description: '手动指定文本解码编码（默认 auto 自动检测）',
          },
        },
        required: ['path'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handlePreviewFileContent,
  },
  {
    schema: {
      name: 'prepare_html_preview',
      title: '准备沙箱 HTML 渲染预览',
      description: '读取白名单 HTML 文件并注入严格 CSP 与主题变量，返回零端口 srcdoc 沙箱渲染预览内容，仅供文件浏览器 Quick Look 使用。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          allowScripts: { type: 'boolean', description: '是否启用沙箱内交互脚本（仍禁用外联与同源访问）' },
          theme: { type: 'string', enum: ['light', 'dark'], description: '同步宿主主题的默认配色模式' },
        },
        required: ['path'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handlePrepareHtmlPreview,
  },
  {
    schema: {
      name: 'manage_pasted_cache',
      title: '查看或清理截图缓存',
      description: '查看或清理 pasted-images 目录中未被任何提问记录或草稿引用的临时截图。',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['stats', 'prune'] },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleManagePastedCache,
  },
  {
    schema: {
      name: 'set_browser_target',
      title: '设定文件浏览器跳转目标',
      description: '供内嵌文件卡与提问卡设定文件浏览器跳转定位目标，打通三卡联动。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          mode: { type: 'string', enum: ['directory', 'artifacts'] },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleSetBrowserTarget,
  },
  {
    schema: {
      name: 'consume_browser_target',
      title: '读取文件浏览器待跳转目标',
      description: '供已打开的文件浏览器面板拉取并消费来自其他卡片的定位请求。',
      inputSchema: {
        type: 'object',
        properties: {
          afterSeq: { type: 'integer' },
          consume: { type: 'boolean' },
          waitMs: { type: 'integer' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleConsumeBrowserTarget,
  },
  {
    schema: {
      name: 'create_context_resource_links',
      title: '签发上下文资源链接',
      description: '为卡片引用或贴入的文件与 Git Diff 签发短期受保护的 win-explorer:// MCP resource_link。',
      inputSchema: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                kind: { type: 'string', enum: ['file', 'diff'] },
                path: { type: 'string' },
                location: { type: 'string' },
                name: { type: 'string' },
                oldPath: { type: 'string' },
                base: { type: 'string' },
              },
              required: ['path'],
            },
          },
        },
        required: ['items'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleCreateContextResourceLinks,
  },
  {
    schema: {
      name: 'ocr_image',
      title: '图片 OCR 文字识别',
      description: '调用 Windows 原生 WinRT OCR 引擎识别本地图片中的文字内容。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
        },
        required: ['path'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleOcrImage,
  },
];
