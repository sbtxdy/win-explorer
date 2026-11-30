import { win32 as path } from 'node:path';
import { collectRecentArtifacts } from './artifacts.mjs';
import {
  REMOTE_ACTION_TIMEOUT_MS,
  getRemoteProbeTimeoutMs,
  isRemoteOrNetworkPath,
  readDirectoryEntries,
  resolveBaseDirAsync,
  resolveExplicitPath,
  resolveUniquePathEntries,
} from './fs-browse.mjs';
import { annotateItemsWithGit, listGitChanges } from './git.mjs';
import {
  computeCommonDir,
  computeRelativePath,
  inspectFilePathAsync,
  mapWithConcurrency,
  normalizePathValue,
} from './paths.mjs';

const STATUS_BADGE_MAP = {
  added: { key: 'added', label: '新增' },
  new: { key: 'added', label: '新增' },
  created: { key: 'added', label: '新增' },
  modified: { key: 'modified', label: '修改' },
  updated: { key: 'modified', label: '修改' },
  edited: { key: 'modified', label: '修改' },
  deleted: { key: 'deleted', label: '删除' },
  removed: { key: 'deleted', label: '删除' },
  renamed: { key: 'renamed', label: '重命名' },
  moved: { key: 'renamed', label: '重命名' },
  generated: { key: 'generated', label: '产物' },
  artifact: { key: 'generated', label: '产物' },
  exported: { key: 'exported', label: '导出' },
  untracked: { key: 'untracked', label: '未跟踪' },
  conflict: { key: 'conflict', label: '冲突' },
};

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

async function buildGitInlineItems(args, explicitBaseDir, { knownDrives, directoryTimeoutMs, maxVisible }) {
  const rawTarget = args.git.trim();
  const target = explicitBaseDir && !path.isAbsolute(rawTarget) ? path.join(explicitBaseDir, rawTarget) : rawTarget;
  const { dirPath } = await resolveExplicitPath(target, { knownDrives, remoteTimeoutMs: directoryTimeoutMs });
  const base = typeof args.gitBase === 'string' ? args.gitBase.trim() : '';
  const result = await listGitChanges(dirPath, { base });
  const repoName = path.basename(result.root) || result.root;
  const label = `${repoName}${result.branch && result.branch !== '(detached)' ? `@${result.branch}` : ''}`;
  return {
    title: args.title || `Git 改动：${label}${base ? `（对比 ${base}）` : ''}`,
    sourceDir: result.root,
    sourceMode: 'git',
    maxVisible,
    items: result.items,
    git: { root: result.root, scope: result.scope, base: result.base, branch: result.branch },
    totalCount: result.totalCount,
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

export function mapDirectoryEntriesToInlineItems(listing) {
  return (listing?.entries || []).map((e) => ({
    ...e,
    parentDir: listing.currentPath,
    parentExists: true,
    relativePath: e.name,
    exists: true,
    status: null,
    note: null,
  }));
}

export async function buildInlineItems(
  args = {},
  stateStore = null,
  { knownDrives = [], remoteTimeoutMs = 0, directoryTimeoutMs = REMOTE_ACTION_TIMEOUT_MS } = {}
) {
  const hasExplicitList = Array.isArray(args.items) || Array.isArray(args.paths);
  const hasDirectory = typeof args.directory === 'string' && Boolean(args.directory.trim());
  const hasGit = typeof args.git === 'string' && Boolean(args.git.trim());
  const baseInfo = await resolveBaseDirAsync(args.baseDir, { knownDrives, remoteTimeoutMs });
  const explicitBaseDir = baseInfo?.path || null;

  const richEntries = [];
  if (Array.isArray(args.items)) {
    for (const entry of args.items) {
      if (typeof entry === 'string' && entry.trim()) {
        richEntries.push({ path: entry, status: null, note: null });
      } else if (entry && typeof entry === 'object' && typeof entry.path === 'string' && entry.path.trim()) {
        richEntries.push({
          path: entry.path,
          line: Number.isSafeInteger(entry.line) && entry.line > 0 ? entry.line : null,
          status: normalizeStatusBadge(entry.status || entry.badge),
          note: typeof entry.note === 'string' && entry.note.trim() ? entry.note.trim().slice(0, 120) : null,
        });
      }
    }
  }
  if (Array.isArray(args.paths)) {
    for (const p of args.paths) {
      if (typeof p === 'string' && p.trim()) {
        richEntries.push({ path: p, status: null, note: null });
      }
    }
  }

  const maxVisible = Number.isInteger(args.maxVisible) && args.maxVisible > 0
    ? Math.min(50, args.maxVisible)
    : 5;

  if (hasGit && richEntries.length === 0) {
    return buildGitInlineItems(args, explicitBaseDir, { knownDrives, directoryTimeoutMs, maxVisible });
  }

  if (richEntries.length > 0 || (hasExplicitList && !hasDirectory)) {
    const { entries: resolvedEntries, truncated, omittedCount } = await resolveUniquePathEntries(richEntries, {
      baseDir: explicitBaseDir,
      maxLen: 200,
      rawCap: 2000,
      knownDrives,
      remoteTimeoutMs,
      includeMeta: true,
    });

    const items = await mapWithConcurrency(
      resolvedEntries,
      16,
      async ({ entry, resolved, location, timedOut, meta }) => {
        const timeoutMs = getRemoteProbeTimeoutMs(resolved, knownDrives, remoteTimeoutMs);
        return {
          ...(meta || (await inspectFilePathAsync(resolved, { timeoutMs, timedOut }))),
          location: location || (entry.line ? `L${entry.line}` : null),
          status: entry.status,
          note: entry.note,
        };
      }
    );
    await annotateItemsWithGit(items, {
      base: typeof args.gitBase === 'string' ? args.gitBase.trim() : '',
      knownDrives,
    });
    applyGitDefaults(items);

    const existingDirs = items
      .filter((it) => it.exists)
      .map((it) => (it.isDirectory ? it.path : it.parentDir));
    const fallbackDirs = items
      .filter((it) => it.parentExists)
      .map((it) => it.parentDir);
    const sourceDir =
      explicitBaseDir && baseInfo?.isDirectory
        ? explicitBaseDir
        : computeCommonDir(existingDirs.length ? existingDirs : fallbackDirs);

    if (sourceDir) {
      for (const item of items) {
        const rel = computeRelativePath(item.path, sourceDir);
        if (rel) item.relativePath = rel;
      }
      if (!isRemoteOrNetworkPath(sourceDir, knownDrives)) {
        try {
          await stateStore?.recordRecentDir(sourceDir, { verified: true });
        } catch (err) {
          process.stderr.write(`[win-explorer:inline] Failed to record recent dir: ${err.message}\n`);
        }
      }
    }

    return {
      title: args.title || '改动与产出文件',
      sourceDir,
      sourceMode: 'list',
      maxVisible,
      items,
      ...(truncated ? { truncated: true } : {}),
      ...(omittedCount > 0 ? { omittedCount } : {}),
    };
  }

  if (hasDirectory) {
    const { dirPath: targetDir } = await resolveExplicitPath(args.directory, {
      knownDrives,
      remoteTimeoutMs: directoryTimeoutMs,
    });
    if (!isRemoteOrNetworkPath(targetDir, knownDrives)) {
      try {
        await stateStore?.recordRecentDir(targetDir, { verified: true });
      } catch (err) {
        process.stderr.write(`[win-explorer:inline] Failed to record recent dir: ${err.message}\n`);
      }
    }
    const listing = await readDirectoryEntries(targetDir, {
      showHidden: Boolean(stateStore?.getState().showHidden),
      sortBy: 'mtime',
      sortDir: 'desc',
      limit: 80,
      knownDrives,
      remoteTimeoutMs: directoryTimeoutMs,
    });
    const items = mapDirectoryEntriesToInlineItems(listing);
    const omittedCount = listing.truncated ? Math.max(0, listing.totalCount - items.length) : 0;
    return {
      title: args.title || `目录：${path.basename(listing.currentPath) || listing.currentPath}`,
      sourceDir: listing.currentPath,
      sourceMode: 'directory',
      sourceDirectory: listing.currentPath,
      maxVisible,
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
