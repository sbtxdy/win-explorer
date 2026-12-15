import fs from 'node:fs';
import { win32 as path } from 'node:path';
import {
  getBrainDir,
  isDirectoryPathAsync,
  isHiddenName,
  isInternalArtifactFile,
  mapWithConcurrency,
  normalizePathValue,
  toSafeFileUri,
} from './paths.mjs';

const ignoredDirectories = new Set(['node_modules', '__pycache__', '.git', '.system_generated']);
const ARTIFACT_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.ico', '.avif']);
const ARTIFACT_HTML_EXTS = new Set(['.html', '.htm']);
const ARTIFACT_MD_EXTS = new Set(['.md', '.markdown']);
const ARTIFACT_DOC_EXTS = new Set(['.md', '.markdown', '.txt', '.log', '.json', '.jsonl', '.csv', '.tsv', '.yaml', '.yml']);
const MAX_METADATA_JSON_BYTES = 16 * 1024;
const MAX_MD_HEAD_BYTES = 2048;
const MAX_HTML_HEAD_BYTES = 4096;
let conversationCache = null;

function compactSingleLine(raw, maxLen) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…` : cleaned;
}

function stripMarkdownHeadingDecor(raw) {
  return String(raw || '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[`*_~]/g, '')
    .trim();
}

function decodeBasicHtmlEntities(raw) {
  return String(raw || '')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ');
}

export function classifyArtifactCategory(ext, relativePath = '') {
  const relNorm = String(relativePath || '').replace(/\//g, '\\').toLowerCase();
  if (relNorm.startsWith('scratch\\')) return 'scratch';
  const extLow = String(ext || '').toLowerCase();
  if (ARTIFACT_HTML_EXTS.has(extLow)) return 'html';
  if (ARTIFACT_IMAGE_EXTS.has(extLow)) return 'image';
  if (ARTIFACT_DOC_EXTS.has(extLow)) return 'doc';
  return 'other';
}

async function readFileHeadUtf8(filePath, maxBytes) {
  let fh = null;
  try {
    fh = await fs.promises.open(filePath, 'r');
    const buf = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fh) {
      await fh.close().catch(() => {});
    }
  }
}

function extractMarkdownH1(headText) {
  if (!headText) return '';
  const lines = headText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  let i = 0;
  if (lines[0]?.trim() === '---') {
    for (let j = 1; j < Math.min(lines.length, 40); j += 1) {
      if (lines[j].trim() === '---' || lines[j].trim() === '...') {
        i = j + 1;
        break;
      }
    }
  }
  for (; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const m = /^#\s+(.+?)\s*#*\s*$/.exec(trimmed);
    if (m) return compactSingleLine(stripMarkdownHeadingDecor(m[1]), 80);
  }
  return '';
}

function extractHtmlTitle(headText) {
  if (!headText) return '';
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(headText);
  if (!m) return '';
  return compactSingleLine(decodeBasicHtmlEntities(m[1]), 80);
}

async function readArtifactSemantics(item) {
  const category = classifyArtifactCategory(item.ext, item.relativePath);
  let summary = '';
  let artifactType = '';
  let title = '';

  const metaPath = `${item.path}.metadata.json`;
  const [metaText, docTitle] = await Promise.all([
    readFileHeadUtf8(metaPath, MAX_METADATA_JSON_BYTES),
    ARTIFACT_MD_EXTS.has(item.ext)
      ? readFileHeadUtf8(item.path, MAX_MD_HEAD_BYTES).then(extractMarkdownH1)
      : ARTIFACT_HTML_EXTS.has(item.ext)
        ? readFileHeadUtf8(item.path, MAX_HTML_HEAD_BYTES).then(extractHtmlTitle)
        : Promise.resolve(''),
  ]);

  if (docTitle) {
    title = docTitle;
  }
  if (metaText) {
    try {
      const parsed = JSON.parse(metaText);
      const rawSummary = parsed?.Summary ?? parsed?.summary ?? '';
      const rawType = parsed?.ArtifactType ?? parsed?.artifactType ?? '';
      if (typeof rawSummary === 'string') {
        summary = compactSingleLine(rawSummary, 140);
      }
      if (typeof rawType === 'string') {
        artifactType = rawType.trim().slice(0, 64);
      }
    } catch {
      // Ignore truncated or malformed sidecar metadata files.
    }
  }

  return {
    ...item,
    artifactCategory: category,
    ...(title ? { title } : {}),
    ...(summary ? { summary } : {}),
    ...(artifactType ? { artifactType } : {}),
  };
}

async function latestTopLevelChange(dir) {
  let latest = 0;
  try {
    const dirStat = await fs.promises.stat(dir);
    latest = dirStat.mtimeMs;
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    const filePaths = entries
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(dir, entry.name));
    await mapWithConcurrency(filePaths, 16, async (full) => {
      try {
        const st = await fs.promises.stat(full);
        if (st.mtimeMs > latest) latest = st.mtimeMs;
      } catch {
        // A file may have disappeared during the scan.
      }
    });
  } catch {
    // An optional scratch directory can be absent or unreadable.
  }
  return latest;
}

async function statMtime(target) {
  try {
    return (await fs.promises.stat(target)).mtimeMs;
  } catch {
    return 0;
  }
}

async function refineConversations(entries) {
  await mapWithConcurrency(entries, 8, async (entry) => {
    const [topMtime, scratchMtime] = await Promise.all([
      latestTopLevelChange(entry.full),
      latestTopLevelChange(path.join(entry.full, 'scratch')),
    ]);
    entry.mtimeMs = Math.max(topMtime, scratchMtime);
    entry.refined = true;
  });
}

async function listConversations(brainDir, forceRefresh, refineCap = 40) {
  const now = Date.now();
  const rootMtime = (await fs.promises.stat(brainDir)).mtimeMs;
  if (
    !forceRefresh &&
    conversationCache?.brainDir === brainDir &&
    conversationCache.rootMtime === rootMtime &&
    now - conversationCache.at < 5000
  ) {
    const dirs = conversationCache.dirs;
    const targetRefineCap = Math.min(dirs.length, Math.max(0, refineCap));
    const toRefine = dirs.slice(0, targetRefineCap).filter((entry) => !entry.refined);
    if (toRefine.length === 0) {
      return dirs;
    }
    await refineConversations(toRefine);
    dirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (conversationCache?.dirs === dirs) {
      conversationCache.refinedCount = Math.max(conversationCache.refinedCount, targetRefineCap);
    }
    return dirs;
  }
  const dirents = await fs.promises.readdir(brainDir, { withFileTypes: true });
  const convDirents = dirents.filter(
    (d) => d.isDirectory() && !isHiddenName(d.name) && !ignoredDirectories.has(d.name.toLowerCase())
  );
  const dirs = await mapWithConcurrency(convDirents, 16, async (d) => {
    const full = normalizePathValue(path.join(brainDir, d.name));
    const [dirMtime, scratchMtime] = await Promise.all([
      statMtime(full),
      statMtime(path.join(full, 'scratch')),
    ]);
    return { id: d.name, full, mtimeMs: Math.max(dirMtime, scratchMtime), refined: false };
  });
  dirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const targetRefineCap = Math.min(dirs.length, Math.max(0, refineCap));
  if (targetRefineCap > 0) {
    await refineConversations(dirs.slice(0, targetRefineCap));
    dirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }
  conversationCache = { brainDir, rootMtime, at: Date.now(), dirs, refinedCount: targetRefineCap };
  return dirs;
}

export async function collectRecentArtifacts({
  brainDirOverride = null,
  forceRefresh = false,
  includeInternal = false,
  query = '',
  limit = 150,
  maxConversations = null,
  maxEntriesVisited = null,
} = {}) {
  const brainDir = normalizePathValue(brainDirOverride || getBrainDir());
  if (!(await isDirectoryPathAsync(brainDir))) {
    return { brainDir, items: [], conversations: [], totalConversations: 0 };
  }

  const normalizedQuery = query.trim().toLowerCase();
  const convCap =
    Number.isInteger(maxConversations) && maxConversations > 0
      ? maxConversations
      : normalizedQuery
        ? 80
        : 20;
  const entryCap =
    Number.isInteger(maxEntriesVisited) && maxEntriesVisited > 0
      ? maxEntriesVisited
      : normalizedQuery
        ? 6000
        : 3000;

  const refineCap = Math.max(convCap * 2, 40);
  let allConvDirs = [];
  try {
    allConvDirs = await listConversations(brainDir, forceRefresh, refineCap);
  } catch {
    return { brainDir, items: [], conversations: [], totalConversations: 0 };
  }

  const totalConversations = allConvDirs.length;
  const convDirs = allConvDirs.slice(0, convCap);
  const candidates = [];
  let visited = 0;

  const walk = async (dir, convId, convRoot, depth) => {
    if (depth > 3 || visited >= entryCap) return;
    let children;
    try {
      children = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const subdirs = [];
    for (const entry of children) {
      if (entry.isDirectory() && ignoredDirectories.has(entry.name.toLowerCase())) continue;
      if (visited >= entryCap) break;
      visited += 1;

      if (!includeInternal && isInternalArtifactFile(entry.name)) {
        continue;
      }

      const fullPath = normalizePathValue(path.join(dir, entry.name));
      if (entry.isDirectory()) {
        subdirs.push(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;

      const rel = path.relative(convRoot, fullPath);
      if (normalizedQuery) {
        const hay = `${entry.name} ${rel} ${convId}`.toLowerCase();
        if (!hay.includes(normalizedQuery)) continue;
      }

      candidates.push({
        name: entry.name,
        path: fullPath,
        relativePath: rel,
        conversationId: convId,
        ext: path.extname(entry.name).toLowerCase(),
      });
    }
    for (const subdir of subdirs) {
      if (visited >= entryCap) break;
      await walk(subdir, convId, convRoot, depth + 1);
    }
  };

  for (const conv of convDirs) {
    if (visited >= entryCap) break;
    await walk(conv.full, conv.id, conv.full, 0);
  }

  const statted = await mapWithConcurrency(candidates, 16, async (entry) => {
    try {
      const stat = await fs.promises.stat(entry.path);
      return {
        ...entry,
        fileUri: toSafeFileUri(entry.path),
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      };
    } catch {
      return null;
    }
  });

  const items = statted.filter(Boolean);
  items.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const topItems = items.slice(0, limit);
  const enriched = await mapWithConcurrency(topItems, 12, readArtifactSemantics);

  // Aggregate per-conversation semantic titles (doc > non-scratch other > scratch > short ID).
  const convMap = new Map();
  for (const item of enriched) {
    const cid = item.conversationId || '';
    if (!cid) continue;
    let group = convMap.get(cid);
    if (!group) {
      group = {
        id: cid,
        docTitle: '',
        otherTitle: '',
        scratchTitle: '',
        count: 0,
        latestMtimeMs: item.mtimeMs || 0,
      };
      convMap.set(cid, group);
    }
    group.count += 1;
    if ((item.mtimeMs || 0) > group.latestMtimeMs) {
      group.latestMtimeMs = item.mtimeMs || 0;
    }
    if (item.title) {
      if (item.artifactCategory === 'doc' && !group.docTitle) {
        group.docTitle = item.title;
      } else if (item.artifactCategory !== 'scratch' && !group.otherTitle) {
        group.otherTitle = item.title;
      } else if (!group.scratchTitle) {
        group.scratchTitle = item.title;
      }
    }
  }
  const conversations = Array.from(convMap.values())
    .map((group) => ({
      id: group.id,
      title: group.docTitle || group.otherTitle || group.scratchTitle || group.id.slice(0, 8),
      count: group.count,
      latestMtimeMs: group.latestMtimeMs,
    }))
    .sort((a, b) => b.latestMtimeMs - a.latestMtimeMs);
  const convTitleById = new Map(conversations.map((c) => [c.id, c.title]));
  for (const item of enriched) {
    const convTitle = convTitleById.get(item.conversationId);
    if (convTitle) item.conversationTitle = convTitle;
  }

  return {
    brainDir,
    totalConversations,
    activeConversationId: conversations[0]?.id || null,
    conversations,
    items: enriched,
  };
}
