import { win32 as path } from 'node:path';
import { collectRecentArtifacts } from './artifacts.mjs';
import {
  REMOTE_ACTION_TIMEOUT_MS,
  isRemoteOrNetworkPath,
  readDirectoryEntries,
  resolveBaseDirAsync,
  resolveEntryListWithMeta,
  resolveExplicitPath,
} from './fs-browse.mjs';
import { STATUS_BADGES, annotateItemsWithGit, listGitChanges } from './git.mjs';
import { normalizePathValue } from './paths.mjs';

const GENERATED_BADGE = { key: 'generated', label: '产物' };
const STATUS_BADGE_MAP = {
  ...STATUS_BADGES,
  new: STATUS_BADGES.added,
  created: STATUS_BADGES.added,
  updated: STATUS_BADGES.modified,
  edited: STATUS_BADGES.modified,
  removed: STATUS_BADGES.deleted,
  moved: STATUS_BADGES.renamed,
  generated: GENERATED_BADGE,
  artifact: GENERATED_BADGE,
  exported: { key: 'exported', label: '导出' },
};

async function recordInlineRecentDir(stateStore, dirPath, knownDrives) {
  if (isRemoteOrNetworkPath(dirPath, knownDrives, { allowWsl: true })) return;
  try {
    await stateStore?.recordRecentDir(dirPath, { verified: true });
  } catch (err) {
    process.stderr.write(`[win-explorer:inline] Failed to record recent dir: ${err.message}\n`);
  }
}

function applyGitDefaults(items) {
  for (const item of items) {
    if (!item.git) continue;
    if (!item.status && item.git.badge) {
      item.status = item.git.badge;
      item.statusFromGit = true;
    }
    if (!item.note && item.git.note) {
      item.note = item.git.note;
      item.noteFromGit = true;
    }
  }
  return items;
}

async function buildGitInlineItems(
  args,
  explicitBaseDir,
  stateStore,
  { knownDrives, directoryTimeoutMs, maxVisible, diffWrap, groupByDir }
) {
  const rawTarget = args.git.trim();
  const { dirPath, highlightPath } = await resolveExplicitPath(rawTarget, {
    baseDir: explicitBaseDir,
    knownDrives,
    remoteTimeoutMs: directoryTimeoutMs,
  });
  const target = highlightPath || dirPath;
  const base = typeof args.gitBase === 'string' ? args.gitBase.trim() : '';
  const result = await listGitChanges(target, {
    base,
    knownDrives,
    remoteTimeoutMs: directoryTimeoutMs,
  });
  if (result.root) {
    await recordInlineRecentDir(stateStore, result.root, knownDrives);
  }
  const repoName = path.basename(result.root) || result.root;
  const label = `${repoName}${result.branch && result.branch !== '(detached)' ? `@${result.branch}` : ''}`;
  return {
    title: args.title || `Git 改动：${label}${base ? `（对比 ${base}）` : ''}`,
    sourceDir: result.root,
    sourceMode: 'git',
    maxVisible,
    diffWrap,
    groupByDir,
    items: result.items,
    git: {
      root: result.root,
      scope: result.scope,
      base: result.base,
      branch: result.branch,
      ...(result.oid != null ? { oid: result.oid } : {}),
      ...(result.ahead != null ? { ahead: result.ahead } : {}),
      ...(result.behind != null ? { behind: result.behind } : {}),
    },
    totalCount: result.totalCount,
    ...(result.truncated ? { truncated: true } : {}),
    ...(result.omittedCount > 0 ? { omittedCount: result.omittedCount } : {}),
  };
}

export function normalizeStatusBadge(rawStatus) {
  if (typeof rawStatus !== 'string') return null;
  const trimmed = rawStatus.trim();
  if (!trimmed) return null;
  const mapped = STATUS_BADGE_MAP[trimmed.toLowerCase()];
  if (mapped) return mapped;
  return { key: 'custom', label: trimmed.slice(0, 16) };
}

export async function readInlineDirectory(dirPath, stateStore, { knownDrives, remoteTimeoutMs, bypassRemoteCache = false }) {
  const listing = await readDirectoryEntries(dirPath, {
    showHidden: Boolean(stateStore?.getState?.().showHidden),
    sortBy: 'mtime',
    sortDir: 'desc',
    limit: 200,
    knownDrives,
    remoteTimeoutMs,
    bypassRemoteCache,
  });
  const items = (listing?.entries || []).map((e) => ({
    ...e,
    parentDir: listing.currentPath,
    parentExists: true,
    relativePath: e.name,
    exists: true,
    status: null,
    note: null,
  }));
  if (items.some((item) => !item.isDirectory)) {
    try {
      await annotateItemsWithGit(items, { knownDrives, remoteTimeoutMs });
      applyGitDefaults(items);
    } catch {
      // Non-git directory or git errors must not prevent listing directory contents.
    }
  }
  const omittedCount = listing.truncated ? Math.max(0, listing.totalCount - items.length) : 0;
  return { listing, items, omittedCount };
}

export async function buildInlineItems(
  args = {},
  stateStore = null,
  { knownDrives = [], remoteTimeoutMs = 0, directoryTimeoutMs = REMOTE_ACTION_TIMEOUT_MS } = {}
) {
  const pickNonEmpty = (v) => (typeof v === 'string' && v.trim() ? v : '');
  const hasExplicitList = Array.isArray(args.items) || Array.isArray(args.paths);
  const hasDirectory = typeof args.directory === 'string' && Boolean(args.directory.trim());
  const hasGit = typeof args.git === 'string' && Boolean(args.git.trim());
  const rawItems = Array.isArray(args.items) ? args.items : [];
  const rawPaths = Array.isArray(args.paths) ? args.paths : [];
  const rawExplicitCount = rawItems.length + rawPaths.length;
  const rawEntries = [...rawItems, ...rawPaths];
  const richEntries = [];
  for (const entry of rawEntries) {
    if (typeof entry === 'string') {
      if (entry.trim()) richEntries.push({ path: entry, status: null, note: null });
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const entryPath = pickNonEmpty(entry.path) || pickNonEmpty(entry.file) || pickNonEmpty(entry.filePath);
      if (entryPath) {
        richEntries.push({
          path: entryPath,
          line: Number.isSafeInteger(entry.line) && entry.line > 0 ? entry.line : null,
          status: normalizeStatusBadge(pickNonEmpty(entry.status) || pickNonEmpty(entry.badge)),
          note: typeof entry.note === 'string' && entry.note.trim() ? entry.note.trim().slice(0, 120) : null,
        });
      }
    }
  }

  if (rawExplicitCount > 0 && richEntries.length === 0 && !hasDirectory && !hasGit) {
    return {
      error: 'paths/items 中未包含有效文件路径（请传入非空路径字符串或含 path/file/filePath 字段的对象）',
    };
  }

  const baseInfo = await resolveBaseDirAsync(args.baseDir, { knownDrives, remoteTimeoutMs });
  const explicitBaseDir = baseInfo?.path || null;

  const maxVisible = Number.isInteger(args.maxVisible) && args.maxVisible > 0
    ? Math.min(50, args.maxVisible)
    : 5;
  const diffWrap = stateStore?.getState?.()?.diffWrap !== false;
  const groupByDir = Boolean(stateStore?.getState?.()?.groupByDir);

  if (hasGit && richEntries.length === 0) {
    return buildGitInlineItems(args, explicitBaseDir, stateStore, {
      knownDrives,
      directoryTimeoutMs,
      maxVisible,
      diffWrap,
      groupByDir,
    });
  }

  if (richEntries.length > 0 || (hasExplicitList && !hasDirectory)) {
    const {
      items,
      commonDir: sourceDir,
      truncated,
      omittedCount,
    } = await resolveEntryListWithMeta(richEntries, {
      baseInfo,
      maxLen: 200,
      rawCap: 2000,
      knownDrives,
      remoteTimeoutMs,
      fallbackToParentDir: true,
      dedupeWithLocation: true,
      getLocation: (entry) => (entry?.line ? `L${entry.line}` : ''),
      mapItem: (meta, resolvedEntry) => ({
        ...meta,
        location: resolvedEntry.location || (resolvedEntry.entry.line ? `L${resolvedEntry.entry.line}` : null),
        status: resolvedEntry.entry.status,
        note: resolvedEntry.entry.note,
      }),
    });
    const gitBase = typeof args.gitBase === 'string' ? args.gitBase.trim() : '';
    await annotateItemsWithGit(items, {
      base: gitBase,
      knownDrives,
      remoteTimeoutMs,
    });
    applyGitDefaults(items);

    if (sourceDir) {
      await recordInlineRecentDir(stateStore, sourceDir, knownDrives);
    }

    return {
      title: args.title || '改动与产出文件',
      sourceDir,
      sourceMode: 'list',
      maxVisible,
      diffWrap,
      groupByDir,
      items,
      ...(gitBase ? { gitBase } : {}),
      ...(truncated ? { truncated: true } : {}),
      ...(omittedCount > 0 ? { omittedCount } : {}),
    };
  }

  if (hasDirectory) {
    const { dirPath: targetDir } = await resolveExplicitPath(args.directory, {
      baseDir: explicitBaseDir,
      knownDrives,
      remoteTimeoutMs: directoryTimeoutMs,
    });
    await recordInlineRecentDir(stateStore, targetDir, knownDrives);
    const { listing, items, omittedCount } = await readInlineDirectory(targetDir, stateStore, {
      knownDrives,
      remoteTimeoutMs: directoryTimeoutMs,
    });
    return {
      title: args.title || `目录：${path.basename(listing.currentPath) || listing.currentPath}`,
      sourceDir: listing.currentPath,
      sourceMode: 'directory',
      sourceDirectory: listing.currentPath,
      maxVisible,
      diffWrap,
      groupByDir,
      items,
      ...(listing.truncated ? { truncated: true, totalCount: listing.totalCount } : {}),
      ...(omittedCount > 0 ? { omittedCount } : {}),
    };
  }

  const recent = await collectInlineArtifactItems({ limit: 30 });
  return {
    title: args.title || '最近 Antigravity 产出文件',
    sourceDir: recent.brainDir,
    sourceMode: 'artifacts',
    maxVisible,
    diffWrap,
    groupByDir,
    items: recent.items,
  };
}

export async function collectInlineArtifactItems({ forceRefresh = false, limit = 30, brainDirOverride = null } = {}) {
  const recent = await collectRecentArtifacts({ brainDirOverride, forceRefresh, limit });
  return {
    brainDir: recent.brainDir,
    items: recent.items.map((item) => ({
      name: item.name,
      path: item.path,
      fileUri: item.fileUri,
      parentDir: normalizePathValue(path.dirname(item.path)),
      parentExists: true,
      relativePath: item.relativePath,
      exists: true,
      isDirectory: false,
      isSymlink: false,
      size: item.size,
      mtimeMs: item.mtimeMs,
      ext: item.ext,
      status: null,
      note: null,
    })),
  };
}
