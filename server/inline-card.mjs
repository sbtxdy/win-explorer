import { win32 as path } from 'node:path';
import { collectRecentArtifacts } from './artifacts.mjs';
import {
  REMOTE_ACTION_TIMEOUT_MS,
  getRemoteProbeTimeoutMs,
  isRemoteOrNetworkPath,
  readDirectoryEntries,
  resolveBaseDirAsync,
  resolveExplicitPath,
  resolvePathWithRemoteTimeout,
} from './fs-browse.mjs';
import {
  computeCommonDir,
  computeRelativePath,
  inspectFilePathAsync,
  mapWithConcurrency,
  normalizePathValue,
  parsePathReferenceLexical,
  pathKey,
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
};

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

  if (richEntries.length > 0 || (hasExplicitList && !hasDirectory)) {
    const resolvedEntries = [];
    const seen = new Set();
    const rawLimit = Math.min(richEntries.length, 2000);
    let cursor = 0;

    while (cursor < rawLimit && resolvedEntries.length < 200) {
      const batch = [];
      const batchLexicalKeys = new Set();
      while (cursor < rawLimit && batch.length < 16) {
        const entry = richEntries[cursor++];
        const lexical = parsePathReferenceLexical(entry.path, explicitBaseDir);
        if (!lexical.literal) continue;
        if (!lexical.stripped) {
          const key = pathKey(lexical.literal);
          if (seen.has(key) || batchLexicalKeys.has(key)) continue;
          batchLexicalKeys.add(key);
          batch.push({ entry, literal: lexical.literal, needsProbe: false });
        } else {
          batch.push({ entry, literal: lexical.literal, needsProbe: true });
        }
      }
      if (batch.length === 0) break;
      const probed = await Promise.all(
        batch.map((item) => {
          if (!item.needsProbe) {
            return Promise.resolve({ path: item.literal, location: null, timedOut: false });
          }
          return resolvePathWithRemoteTimeout(item.entry.path, {
            baseDir: explicitBaseDir,
            allowMissing: true,
            knownDrives,
            remoteTimeoutMs,
          });
        })
      );
      for (let i = 0; i < batch.length && resolvedEntries.length < 200; i += 1) {
        const info = probed[i];
        if (!info.path) continue;
        const key = pathKey(info.path);
        if (seen.has(key)) continue;
        seen.add(key);
        resolvedEntries.push({
          entry: batch[i].entry,
          resolved: info.path,
          location: info.location,
          timedOut: Boolean(info.timedOut),
        });
      }
    }

    const items = await mapWithConcurrency(
      resolvedEntries,
      16,
      async ({ entry, resolved, location, timedOut }) => {
        const timeoutMs = getRemoteProbeTimeoutMs(resolved, knownDrives, remoteTimeoutMs);
        return {
          ...(await inspectFilePathAsync(resolved, { timeoutMs, timedOut })),
          location: location || (entry.line ? `L${entry.line}` : null),
          status: entry.status,
          note: entry.note,
        };
      }
    );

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
        await stateStore?.recordRecentDir(sourceDir);
      }
    }

    return {
      title: args.title || '改动与产出文件',
      sourceDir,
      sourceMode: 'list',
      maxVisible,
      items,
    };
  }

  if (hasDirectory) {
    const { dirPath: targetDir } = await resolveExplicitPath(args.directory, {
      knownDrives,
      remoteTimeoutMs: directoryTimeoutMs,
    });
    if (!isRemoteOrNetworkPath(targetDir, knownDrives)) {
      await stateStore?.recordRecentDir(targetDir, { verified: true });
    }
    const listing = await readDirectoryEntries(targetDir, {
      showHidden: Boolean(stateStore?.getState().showHidden),
      sortBy: 'mtime',
      sortDir: 'desc',
      limit: 80,
      knownDrives,
      remoteTimeoutMs: directoryTimeoutMs,
    });
    return {
      title: args.title || `目录：${path.basename(listing.currentPath) || listing.currentPath}`,
      sourceDir: listing.currentPath,
      sourceMode: 'directory',
      sourceDirectory: listing.currentPath,
      maxVisible,
      items: mapDirectoryEntriesToInlineItems(listing),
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
      subLabel: item.relativePath,
      status: null,
      note: null,
    })),
  };
}
