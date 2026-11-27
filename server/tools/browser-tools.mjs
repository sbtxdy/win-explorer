import fs from 'node:fs';
import { win32 as path } from 'node:path';
import { readQuickLookPreview, validateWindowsEntryName } from '../file-preview.mjs';
import { getRemoteProbeTimeoutMs, isRemoteOrNetworkPath, resolvePathWithRemoteTimeout } from '../fs-browse.mjs';
import {
  APP_URI,
  TIMEOUT_SENTINEL,
  isFsRoot,
  normalizePathValue,
  parsePathReferenceLexical,
  pathExistsAsync,
  samePath,
  withTimeout,
} from '../paths.mjs';
import { inspectPastedImagesCache, prunePastedImages } from '../questions.mjs';
import { VALID_SORT_BY, VALID_TERMINAL_APPS } from '../state.mjs';
import {
  REMOTE_ACTION_TIMEOUT_MS,
  REMOTE_FALLBACK_TIMEOUT_MS,
  errorResult,
  requireExistingPath,
  resolveBatchExistingPaths,
  resolveDrivesForPaths,
  serializePrefs,
} from './common.mjs';

async function handleOpenExplorerBrowser(args, { stateStore, shell, browserService }) {
  shell.warmUp();
  const appState = stateStore.getState();
  const mode = args.mode === 'artifacts' ? 'artifacts' : 'directory';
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
        artifacts,
        roots,
        prefs: serializePrefs(stateStore.getState()),
        highlightPath: null,
      },
    };
  }

  const hasRequestedPath = typeof args.path === 'string' && Boolean(args.path.trim());
  const requestedInfo = hasRequestedPath
    ? await resolvePathWithRemoteTimeout(args.path, {
        knownDrives: await resolveDrivesForPaths([args.path], shell),
        remoteTimeoutMs: REMOTE_FALLBACK_TIMEOUT_MS,
      })
    : null;
  const requestedExists = requestedInfo ? requestedInfo.exists : true;
  const missingRequestedPath = requestedInfo && requestedInfo.path && !requestedInfo.exists ? args.path : null;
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

  if (args.path && requestedExists && listing.currentPath) {
    try {
      stateStore.setLastPath(listing.currentPath);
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

  return {
    content: [
      {
        type: 'text',
        text: `已打开文件浏览器，当前目录：${listing.currentPath}（共 ${listing.totalCount} 项）。${missingNotice}`,
      },
    ],
    structuredContent: {
      mode,
      listing,
      artifacts: null,
      roots,
      prefs: serializePrefs(stateStore.getState()),
      highlightPath,
      missingRequestedPath,
    },
  };
}

async function handleListDirectory(args, { stateStore, shell, browserService }) {
  const appState = stateStore.getState();
  const showHidden = typeof args.showHidden === 'boolean' ? args.showHidden : appState.showHidden;
  const nextSortBy = VALID_SORT_BY.has(args.sortBy) ? args.sortBy : (appState.sortBy || 'name');
  const nextSortDir = args.sortDir === 'desc' ? 'desc' : args.sortDir === 'asc' ? 'asc' : (appState.sortDir || 'asc');
  const listOpts = {
    showHidden,
    sortBy: nextSortBy,
    sortDir: nextSortDir,
    query: args.query || '',
    recursive: Boolean(args.recursive),
    limit: 800,
  };

  let listing;
  let highlightPath = null;
  if (typeof args.path === 'string' && args.path.trim()) {
    const knownDrives = await resolveDrivesForPaths([args.path], shell);
    const resolved = await browserService.resolveExplicitPath(args.path, {
      knownDrives,
      remoteTimeoutMs: REMOTE_ACTION_TIMEOUT_MS,
    });
    highlightPath = resolved.highlightPath;
    listing = await browserService.readDirectoryEntries(resolved.dirPath, { ...listOpts, knownDrives });
  } else {
    listing = await browserService.readDefaultDirectory(null, listOpts);
  }

  try {
    if (args.saveSort) {
      const resolvedPath = listing.currentPath ? normalizePathValue(listing.currentPath) : null;
      stateStore.mutate((draft) => {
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
      stateStore.setLastPath(listing.currentPath);
    }
  } catch (err) {
    process.stderr.write(
      `[win-explorer:browser] Failed to persist ${args.saveSort ? 'lastPath/sort' : 'lastPath'}: ${err.message}\n`
    );
  }
  const roots = await browserService.getQuickRoots(Boolean(args.forceRefresh));

  return {
    content: [{ type: 'text', text: `${listing.currentPath} (${listing.totalCount})` }],
    structuredContent: {
      mode: 'directory',
      listing,
      roots,
      prefs: serializePrefs(stateStore.getState()),
      highlightPath,
    },
  };
}

async function handleGetRecentArtifacts(args, { browserService }) {
  const artifacts = await browserService.collectRecentArtifacts({
    includeInternal: Boolean(args.includeInternal),
    forceRefresh: Boolean(args.forceRefresh),
    query: args.query || '',
  });
  return {
    content: [{ type: 'text', text: `共找到 ${artifacts.items.length} 个最近产出文件。` }],
    structuredContent: {
      mode: 'artifacts',
      artifacts,
      roots: await browserService.getQuickRoots(Boolean(args.forceRefresh)),
    },
  };
}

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
  stateStore.mutate((draft) => {
    let changed = false;
    if (typeof args.showHidden === 'boolean' && draft.showHidden !== args.showHidden) {
      draft.showHidden = args.showHidden;
      changed = true;
    }
    if (
      (args.folderDoubleClick === 'enter' || args.folderDoubleClick === 'reveal') &&
      draft.folderDoubleClick !== args.folderDoubleClick
    ) {
      draft.folderDoubleClick = args.folderDoubleClick;
      changed = true;
    }
    if (VALID_SORT_BY.has(args.sortBy) && draft.sortBy !== args.sortBy) {
      draft.sortBy = args.sortBy;
      changed = true;
    }
    if ((args.sortDir === 'asc' || args.sortDir === 'desc') && draft.sortDir !== args.sortDir) {
      draft.sortDir = args.sortDir;
      changed = true;
    }
    if (VALID_TERMINAL_APPS.has(args.terminalApp) && draft.terminalApp !== args.terminalApp) {
      draft.terminalApp = args.terminalApp;
      changed = true;
    }
    if ((args.wtMode === 'new_tab' || args.wtMode === 'new_window') && draft.wtMode !== args.wtMode) {
      draft.wtMode = args.wtMode;
      changed = true;
    }
    if (pinInfo && pinInfo.isDirectory && !draft.pinnedPaths.some((p) => samePath(p, pinInfo.path))) {
      draft.pinnedPaths = [...draft.pinnedPaths, pinInfo.path];
      changed = true;
    }
    if (unpinTarget) {
      const nextPinned = draft.pinnedPaths.filter((p) => !samePath(p, unpinTarget));
      if (nextPinned.length !== draft.pinnedPaths.length) {
        draft.pinnedPaths = nextPinned;
        changed = true;
      }
    }
    return changed;
  });
  const removedPins = args.clearInvalidPins ? await browserService.clearInvalidPins() : 0;
  // stateStore version bump automatically invalidates quick roots without re-probing Windows drives.
  return {
    content: [{ type: 'text', text: '偏好已保存' }],
    structuredContent: {
      removedPins,
      prefs: serializePrefs(stateStore.getState()),
      roots: await browserService.getQuickRoots(false),
    },
  };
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
  const knownDrives = initialDrives.length || isRemoteOrNetworkPath(targetPath, initialDrives)
    ? initialDrives
    : await resolveDrivesForPaths([targetPath], shell);
  const ioTimeoutMs = getRemoteProbeTimeoutMs(targetPath, knownDrives, remoteTimeoutMs);
  const existsRes = ioTimeoutMs > 0
    ? await withTimeout(pathExistsAsync(targetPath), ioTimeoutMs, TIMEOUT_SENTINEL)
    : await pathExistsAsync(targetPath);
  if (existsRes === TIMEOUT_SENTINEL) {
    return errorResult(`新建文件夹超时（网络路径暂不可达）：${nameCheck.name}`);
  }
  if (existsRes) {
    return errorResult(`同名文件或文件夹已存在：${nameCheck.name}`);
  }
  try {
    const mkdirRes = ioTimeoutMs > 0
      ? await withTimeout(fs.promises.mkdir(targetPath), ioTimeoutMs, TIMEOUT_SENTINEL)
      : await fs.promises.mkdir(targetPath);
    if (mkdirRes === TIMEOUT_SENTINEL) {
      return errorResult(`新建文件夹超时（网络路径暂不可达）：${nameCheck.name}`);
    }
  } catch (err) {
    return errorResult(`新建文件夹失败：${err.code || err.message}`);
  }
  return {
    content: [{ type: 'text', text: `已新建文件夹：${nameCheck.name}` }],
    structuredContent: { ok: true, path: targetPath, name: nameCheck.name },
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
  const knownDrives = initialDrives.length || isRemoteOrNetworkPath(check.targetPath, initialDrives)
    ? initialDrives
    : await resolveDrivesForPaths([check.targetPath], shell);
  const ioTimeoutMs = getRemoteProbeTimeoutMs(check.targetPath, knownDrives, remoteTimeoutMs);
  const caseOnlyChange = samePath(check.targetPath, nextPath);
  if (!caseOnlyChange) {
    const existsRes = ioTimeoutMs > 0
      ? await withTimeout(pathExistsAsync(nextPath), ioTimeoutMs, TIMEOUT_SENTINEL)
      : await pathExistsAsync(nextPath);
    if (existsRes === TIMEOUT_SENTINEL) {
      return errorResult(`重命名超时（网络路径暂不可达）：${nameCheck.name}`);
    }
    if (existsRes) {
      return errorResult(`目标名称已存在：${nameCheck.name}`);
    }
  }
  try {
    const renameRes = ioTimeoutMs > 0
      ? await withTimeout(fs.promises.rename(check.targetPath, nextPath), ioTimeoutMs, TIMEOUT_SENTINEL)
      : await fs.promises.rename(check.targetPath, nextPath);
    if (renameRes === TIMEOUT_SENTINEL) {
      return errorResult(`重命名超时（网络路径暂不可达）：${nameCheck.name}`);
    }
  } catch (err) {
    return errorResult(`重命名失败：${err.code || err.message}`);
  }
  return {
    content: [{ type: 'text', text: `已重命名为：${nameCheck.name}` }],
    structuredContent: { ok: true, oldPath: check.targetPath, newPath: nextPath, name: nameCheck.name },
  };
}

function getUnsupportedRecycleReason(targetPath, knownDrives = []) {
  if (isRemoteOrNetworkPath(targetPath, knownDrives)) {
    return `网络路径不支持安全移入回收站（为防止永久删除已拦截）：${targetPath}`;
  }
  const match = typeof targetPath === 'string' ? targetPath.trim().match(/^([a-zA-Z]):/) : null;
  if (!match || !Array.isArray(knownDrives) || knownDrives.length === 0) return null;
  const letter = match[1].toUpperCase();
  const matched = knownDrives.find(
    (drv) => drv && String(drv.letter || '').toUpperCase() === letter
  );
  if (matched && matched.driveType && matched.driveType !== 'fixed') {
    return `非本地固定磁盘不支持安全移入回收站（为防止永久删除已拦截）：${targetPath}`;
  }
  return null;
}

async function handleTrashEntries(args, { shell }) {
  const rawCandidates = [
    ...(Array.isArray(args.paths) ? args.paths : []),
    ...(typeof args.path === 'string' && args.path.trim() ? [args.path] : []),
  ].filter((p) => typeof p === 'string' && p.trim());
  const knownDrives = await resolveDrivesForPaths(rawCandidates, shell);
  for (const raw of rawCandidates) {
    const parsed = parsePathReferenceLexical(raw).literal || raw;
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
    const blocked = getUnsupportedRecycleReason(p, knownDrives);
    if (blocked) {
      return errorResult(blocked);
    }
  }
  if (!shell || typeof shell.moveToRecycleBin !== 'function') {
    return errorResult('当前环境不支持安全移入回收站');
  }
  const meta = await shell.moveToRecycleBin(check.paths);
  const count = meta.count || 0;
  const skipped = check.skipped + (meta.skipped || 0);
  const msg = count > 1
    ? `已将 ${count} 项移入回收站`
    : count === 1
      ? `已移入回收站：${path.basename(meta.paths[0] || check.paths[0])}`
      : '没有项目被移入回收站';
  return {
    content: [{ type: 'text', text: skipped ? `${msg}（跳过 ${skipped} 个失效路径）` : msg }],
    structuredContent: { ok: true, ...meta, skipped },
  };
}

async function handlePreviewFileContent(args, { shell }) {
  const knownDrives = await resolveDrivesForPaths([args.path], shell);
  const check = await requireExistingPath(args.path, '文件或目录不存在', {
    shell,
    knownDrives,
    remoteTimeoutMs: REMOTE_ACTION_TIMEOUT_MS,
    includeMeta: true,
    literalOnly: true,
  });
  if (!check.ok) return check.error;
  const res = await readQuickLookPreview(check.targetPath, {
    shell,
    knownDrives,
    remoteTimeoutMs: REMOTE_ACTION_TIMEOUT_MS,
    prefetchedMeta: check.meta,
  });
  if (!res.ok) return errorResult(res.error);
  return {
    content: [{ type: 'text', text: `已读取文件预览：${res.preview.meta.name}` }],
    structuredContent: { ok: true, preview: res.preview },
  };
}

async function handleManagePastedCache(args, { questionStore, pastedImagesDir }) {
  const action = args.action === 'prune' ? 'prune' : 'stats';
  const keepPaths = questionStore?.getReferencedFilePaths?.() || [];
  let removed = 0;
  let freedBytes = 0;
  if (action === 'prune' && pastedImagesDir) {
    const pruned = prunePastedImages(pastedImagesDir, {
      maxFiles: 0,
      maxAgeMs: 0,
      keepPaths,
    });
    removed = pruned.removed;
    freedBytes = pruned.freedBytes || 0;
  }
  const stats = inspectPastedImagesCache(pastedImagesDir, { keepPaths });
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
      _meta: {
        ui: { resourceUri: APP_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: '文件浏览器' },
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
      description: '保存收藏路径、隐藏文件显示开关、排序方式、终端引擎与双击文件夹行为。',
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
      description: '读取图片缩略图、中小型文本内容或文件属性，供全局视图 Quick Look 预览使用。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
        },
        required: ['path'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handlePreviewFileContent,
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
];
