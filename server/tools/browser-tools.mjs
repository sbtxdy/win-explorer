import { win32 as path } from 'node:path';
import { resolvePathWithRemoteTimeout } from '../fs-browse.mjs';
import {
  APP_URI,
  normalizePathValue,
  parsePathReferenceLexical,
  samePath,
} from '../paths.mjs';
import {
  REMOTE_ACTION_TIMEOUT_MS,
  REMOTE_FALLBACK_TIMEOUT_MS,
  errorResult,
  resolveDrivesForPaths,
  serializePrefs,
} from './common.mjs';

async function handleOpenExplorerBrowser(args, { stateStore, shell, browserService }) {
  shell.warmUp();
  const appState = stateStore.getState();
  const mode = args.mode === 'artifacts' ? 'artifacts' : 'directory';
  const roots = await browserService.getQuickRoots();

  if (mode === 'artifacts') {
    const artifacts = browserService.collectRecentArtifacts();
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
    limit: 800,
  });

  if (args.path && requestedExists && listing.currentPath) {
    stateStore.setLastPath(listing.currentPath);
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
  const listOpts = {
    showHidden,
    sortBy: args.sortBy || 'name',
    sortDir: args.sortDir || 'asc',
    query: args.query || '',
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
    listing = await browserService.readDirectoryEntries(resolved.dirPath, listOpts);
  } else {
    listing = await browserService.readDefaultDirectory(null, listOpts);
  }

  stateStore.setLastPath(listing.currentPath);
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
  const artifacts = browserService.collectRecentArtifacts({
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
          query: { type: 'string' },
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
      description: '保存收藏路径、隐藏文件显示开关与双击文件夹行为。',
      inputSchema: {
        type: 'object',
        properties: {
          pinPath: { type: 'string' },
          unpinPath: { type: 'string' },
          clearInvalidPins: { type: 'boolean', description: '清理确认已失效的本地目录收藏' },
          showHidden: { type: 'boolean' },
          folderDoubleClick: { type: 'string', enum: ['enter', 'reveal'] },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleUpdateBrowserPrefs,
  },
];
