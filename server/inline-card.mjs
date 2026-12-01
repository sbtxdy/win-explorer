import { win32 as path } from 'node:path';
import { collectRecentArtifacts } from './artifacts.mjs';
import {
  REMOTE_ACTION_TIMEOUT_MS,
  inspectResolvedEntryMeta,
  isRemoteOrNetworkPath,
  readDirectoryEntries,
  resolveBaseDirAsync,
  resolveExplicitPath,
  resolveUniquePathEntries,
} from './fs-browse.mjs';
import { STATUS_BADGES, annotateItemsWithGit, listGitChanges } from './git.mjs';
import {
  assignRelativePaths,
  computeCommonDir,
  mapWithConcurrency,
  normalizePathValue,
} from './paths.mjs';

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
  if (isRemoteOrNetworkPath(dirPath, knownDrives)) return;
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

export async function readInlineDirectory(dirPath, stateStore, { knownDrives, remoteTimeoutMs, bypassRemoteCache = false }) {
  const listing = await readDirectoryEntries(dirPath, {
    showHidden: Boolean(stateStore?.getState?.().showHidden),
    sortBy: 'mtime',
    sortDir: 'desc',
    limit: 80,
    knownDrives,
    remoteTimeoutMs,
    bypassRemoteCache,
  });
  const items = mapDirectoryEntriesToInlineItems(listing);
  const omittedCount = listing.truncated ? Math.max(0, listing.totalCount - items.length) : 0;
  return { listing, items, omittedCount };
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
      async (resolvedEntry) => ({
        ...(await inspectResolvedEntryMeta(resolvedEntry, { knownDrives, remoteTimeoutMs })),
        location: resolvedEntry.location || (resolvedEntry.entry.line ? `L${resolvedEntry.entry.line}` : null),
        status: resolvedEntry.entry.status,
        note: resolvedEntry.entry.note,
      })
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
      assignRelativePaths(items, sourceDir);
      await recordInlineRecentDir(stateStore, sourceDir, knownDrives);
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
