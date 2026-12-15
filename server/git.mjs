import childProcess from 'node:child_process';
import fs from 'node:fs/promises';
import { win32 as path } from 'node:path';
import { REMOTE_ACTION_TIMEOUT_MS, isRemoteOrNetworkPath } from './fs-browse.mjs';
import {
  IS_WIN,
  TIMEOUT_SENTINEL,
  computeRelativePath,
  inspectFilePathAsync,
  mapWithConcurrency,
  normalizePathValue,
  pathKey,
  runRemoteIo,
} from './paths.mjs';
import {
  closeHandle,
  decodeTextChunk,
  detectUtf16Bom,
  openReadHandle,
  readHandleAt,
  trimIncompleteTrailingUtf8,
} from './preview-common.mjs';

const GIT_TIMEOUT_MS = 12000;
const GIT_LIST_LIMIT = 200;
const DIFF_MAX_BYTES = 2 * 1024 * 1024;
const DIFF_MAX_LINES = 2000;
const DIFF_MAX_LINE_CHARS = 2000;
const UNTRACKED_COUNT_MAX_BYTES = 512 * 1024;
const UNTRACKED_DIFF_MAX_BYTES = 1024 * 1024;
const PATHSPEC_MAX_COUNT = 40;
const PATHSPEC_MAX_CHARS = 6000;
const REPO_CACHE_TTL_MS = 15000;
const REF_PATTERN = /^(?!-)[^\s\x00-\x1f\x7f?*\[\\]{1,200}$/;
const REF_FORBIDDEN_SEGMENT = /\/\/|\.lock(?:\/|$)/;

export const STATUS_BADGES = {
  added: { key: 'added', label: '新增' },
  modified: { key: 'modified', label: '修改' },
  deleted: { key: 'deleted', label: '删除' },
  renamed: { key: 'renamed', label: '重命名' },
  untracked: { key: 'untracked', label: '未跟踪' },
  conflict: { key: 'conflict', label: '冲突' },
};
const BADGES = {
  ...STATUS_BADGES,
  copied: { key: 'renamed', label: '复制' },
};
const STAGE_LABELS = { staged: '已暂存', unstaged: '未暂存', partial: '部分暂存' };

export class GitError extends Error {
  constructor(message, code = 'EGIT') {
    super(message);
    this.code = code;
  }
}

function firstLine(text) {
  return String(text || '').split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
}

function runGit(args, { cwd, timeoutMs = GIT_TIMEOUT_MS, maxBytes = 8 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    let child;
    try {
      child = childProcess.spawn('git', ['-c', 'core.quotepath=false', '-c', 'color.ui=false', ...args], {
        cwd,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        // Pathspecs use explicit magic prefixes (:(icase,literal) on Windows, :(literal) elsewhere)
        // so filenames with * ? [ stay literal while remaining case-insensitive on Windows;
        // optional locks off so status never rewrites the index behind the user's back;
        // force English diagnostic messages without touching LC_CTYPE (do not set LC_ALL).
        env: {
          ...process.env,
          GIT_OPTIONAL_LOCKS: '0',
          GIT_TERMINAL_PROMPT: '0',
          LC_MESSAGES: 'C',
          LANGUAGE: 'C',
        },
      });
    } catch (err) {
      finish(reject, toGitError(err));
      return;
    }
    const chunks = [];
    let size = 0;
    let truncated = false;
    let timedOut = false;
    let stderr = '';
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      if (truncated) return;
      if (size + chunk.length > maxBytes) {
        chunks.push(chunk.subarray(0, maxBytes - size));
        size = maxBytes;
        truncated = true;
        child.kill();
        return;
      }
      chunks.push(chunk);
      size += chunk.length;
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4000) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      finish(reject, toGitError(err));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        finish(reject, new GitError('git 命令超时', 'ETIMEDOUT'));
        return;
      }
      if (!truncated && code !== 0) {
        finish(reject, new GitError(firstLine(stderr) || `git 退出码 ${code}`, 'EGIT'));
        return;
      }
      finish(resolve, { stdout: Buffer.concat(chunks), truncated });
    });
  });
}

function toGitError(err) {
  if (err?.code === 'ENOENT') return new GitError('未找到 git 命令，请确认已安装 Git 并加入 PATH', 'ENOGIT');
  return new GitError(err?.message || String(err), 'EGIT');
}

const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });

function decodeGitText(buf, { truncated = false, allowUtf16 = false } = {}) {
  if (!buf || buf.length === 0) return { text: '', binary: false };
  const utf16 = allowUtf16 ? detectUtf16Bom(buf) : null;
  if (utf16) {
    const decoded = decodeTextChunk(buf, utf16, 0, truncated);
    if (!decoded) return { text: '', binary: true };
    return { text: decoded.text, binary: false };
  }
  if (truncated) {
    const utf8Slice = trimIncompleteTrailingUtf8(buf);
    try {
      return { text: UTF8_FATAL_DECODER.decode(utf8Slice), binary: false };
    } catch {
      // Fall through with the untrimmed buffer so GB18030 boundary trimming sees the original tail.
    }
  }
  const decoded = decodeTextChunk(buf, null, 0, truncated, {
    trimCr: false,
    maxBinaryCheckBytes: 0,
  });
  if (decoded) return { text: decoded.text, binary: false };
  const fallbackSlice = truncated ? trimIncompleteTrailingUtf8(buf) : buf;
  return { text: fallbackSlice.toString('utf8'), binary: false };
}

function trimTruncatedZOutput(buf, truncated) {
  if (!buf || buf.length === 0) return '';
  if (!truncated) return buf.toString('utf8');
  const lastNul = buf.lastIndexOf(0);
  if (lastNul < 0) return '';
  return buf.subarray(0, lastNul + 1).toString('utf8');
}

function countTextLines(text) {
  if (!text) return 0;
  let lines = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lines += 1;
  }
  if (text.charCodeAt(text.length - 1) !== 10) lines += 1;
  return lines;
}

const repoCache = new Map();

async function findRepoRoot(
  startPath,
  { knownDrives = [], remoteTimeoutMs = 0, negativeCache = null, startIsDir = false } = {}
) {
  let dir = normalizePathValue(startPath);
  if (!dir) return null;
  const runBoundedFs = async (target, fn) => {
    if (remoteTimeoutMs > 0 && isRemoteOrNetworkPath(target, knownDrives)) {
      const res = await runRemoteIo(target, remoteTimeoutMs, fn);
      if (res === TIMEOUT_SENTINEL) {
        throw new GitError('网络路径访问超时，无法读取 git 状态', 'ETIMEDOUT');
      }
      return res;
    }
    return fn();
  };
  if (!startIsDir) {
    try {
      const st = await runBoundedFs(dir, () => fs.stat(dir));
      if (!st.isDirectory()) dir = path.dirname(dir);
    } catch (err) {
      if (err instanceof GitError) throw err;
      dir = path.dirname(dir);
    }
  }
  const now = Date.now();
  const visited = [];
  let root = null;
  for (let depth = 0; depth < 64; depth += 1) {
    const key = pathKey(dir);
    if (negativeCache?.has(key)) {
      root = null;
      break;
    }
    const cached = repoCache.get(key);
    if (cached && now - cached.at < REPO_CACHE_TTL_MS) {
      root = cached.root;
      break;
    }
    visited.push(key);
    const gitPath = path.join(dir, '.git');
    try {
      await runBoundedFs(gitPath, () => fs.lstat(gitPath));
      root = dir;
      break;
    } catch (err) {
      if (err instanceof GitError) throw err;
      // keep walking up
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (root) {
    for (const key of visited) repoCache.set(key, { root, at: now });
  } else if (negativeCache) {
    for (const key of visited) negativeCache.add(key);
  }
  return root;
}

function toAbs(root, rel) {
  return normalizePathValue(path.join(root, rel.replace(/\//g, '\\')));
}

function toRel(root, absPath) {
  const rel = path.relative(root, normalizePathValue(absPath));
  if (!rel || rel === '..' || rel.startsWith('..\\') || rel.startsWith('../') || path.isAbsolute(rel)) return '';
  return rel.replace(/\\/g, '/');
}

export function assertGitRef(base) {
  if (typeof base !== 'string' || !REF_PATTERN.test(base) || REF_FORBIDDEN_SEGMENT.test(base)) {
    throw new GitError(`比较基准格式无效：${String(base).slice(0, 60)}`, 'EREF');
  }
}

function afterFields(record, count) {
  let idx = -1;
  for (let k = 0; k < count; k += 1) {
    idx = record.indexOf(' ', idx + 1);
    if (idx < 0) return '';
  }
  return record.slice(idx + 1);
}

export function parsePorcelainV2(text, { truncated = false } = {}) {
  const raw = String(text || '');
  const records = raw.split('\0');
  if (truncated && !raw.endsWith('\0')) records.pop();
  const entries = [];
  let branch = null;
  let oid = null;
  let ahead = null;
  let behind = null;
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    if (!record) continue;
    const kind = record[0];
    if (kind === '#') {
      const headMatch = /^# branch\.head (.+)$/.exec(record);
      if (headMatch) {
        branch = headMatch[1];
        continue;
      }
      const oidMatch = /^# branch\.oid ([0-9a-f]{7,64})$/i.exec(record);
      if (oidMatch) {
        oid = oidMatch[1].slice(0, 7);
        continue;
      }
      const abMatch = /^# branch\.ab \+(\d+) -(\d+)$/.exec(record);
      if (abMatch) {
        ahead = Number(abMatch[1]);
        behind = Number(abMatch[2]);
      }
    } else if (kind === '?') {
      const rel = record.slice(2);
      if (rel) entries.push({ type: 'untracked', xy: '??', rel });
    } else if (kind === '1') {
      const rel = afterFields(record, 8);
      if (rel) entries.push({ type: 'changed', xy: record.slice(2, 4), rel });
    } else if (kind === '2') {
      const score = record.split(' ')[8] || '';
      const rel = afterFields(record, 9);
      const oldRel = records[i + 1] || '';
      i += 1;
      if (rel && oldRel) {
        entries.push({
          type: 'renamed',
          xy: record.slice(2, 4),
          rel,
          oldRel,
          copy: score.startsWith('C'),
        });
      }
    } else if (kind === 'u') {
      const rel = afterFields(record, 10);
      if (rel) entries.push({ type: 'conflict', xy: record.slice(2, 4), rel });
    }
  }
  return { branch, oid, ahead, behind, entries };
}

export function parseNumstat(text, { truncated = false } = {}) {
  const stats = new Map();
  const raw = String(text || '');
  const records = raw.split('\0');
  if (truncated && !raw.endsWith('\0')) records.pop();
  for (let i = 0; i < records.length; i += 1) {
    const match = /^(-|\d+)\t(-|\d+)\t([\s\S]*)$/.exec(records[i]);
    if (!match) continue;
    let rel = match[3];
    if (rel === '') {
      rel = records[i + 2] || '';
      i += 2;
    }
    if (!rel) continue;
    const binary = match[1] === '-';
    stats.set(rel.toLowerCase(), {
      added: binary ? 0 : Number(match[1]),
      deleted: binary ? 0 : Number(match[2]),
      binary,
    });
  }
  return stats;
}

export function parseRawAndNumstat(raw, { truncated = false } = {}) {
  const text = String(raw || '');
  const records = text.split('\0');
  if (truncated && !text.endsWith('\0')) records.pop();
  const entries = [];
  const stats = new Map();

  let i = 0;
  // Section 1: --raw -z
  while (i < records.length) {
    const rec = records[i];
    if (!rec) {
      i += 1;
      continue;
    }
    if (!rec.startsWith(':')) break;
    const fields = rec.slice(1).split(' ');
    const statusField = fields[4] || '';
    const letter = statusField[0] || '';
    if (!letter) return { entries, stats };
    if (letter === 'R' || letter === 'C') {
      if (i + 2 >= records.length) return { entries, stats };
      const oldRel = records[i + 1];
      const newRel = records[i + 2];
      if (!oldRel || !newRel) return { entries, stats };
      entries.push({ letter, oldRel, rel: newRel });
      i += 3;
    } else {
      if (i + 1 >= records.length) return { entries, stats };
      const rel = records[i + 1];
      if (!rel) return { entries, stats };
      entries.push({ letter, oldRel: null, rel });
      i += 2;
    }
  }

  // Section 2: --numstat -z
  while (i < records.length) {
    const rec = records[i];
    if (!rec) {
      i += 1;
      continue;
    }
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(rec);
    if (!match) {
      i += 1;
      continue;
    }
    let rel = match[3];
    if (rel === '') {
      if (i + 2 >= records.length) break;
      const oldRel = records[i + 1];
      const newRel = records[i + 2];
      if (!oldRel || !newRel) break;
      rel = newRel;
      i += 3;
    } else {
      i += 1;
    }
    const binary = match[1] === '-';
    stats.set(rel.toLowerCase(), {
      added: binary ? 0 : Number(match[1]),
      deleted: binary ? 0 : Number(match[2]),
      binary,
    });
  }

  return { entries, stats };
}

function describeWorkingEntry(entry) {
  if (entry.type === 'untracked') {
    return { badge: BADGES.untracked, stage: 'untracked', index: '?', worktree: '?' };
  }
  const [x, y] = entry.xy;
  if (entry.type === 'conflict') return { badge: BADGES.conflict, stage: 'conflict', index: x, worktree: y };
  let badge = BADGES.modified;
  if (entry.type === 'renamed') badge = entry.copy ? BADGES.copied : BADGES.renamed;
  else if (x === 'D' || y === 'D') badge = BADGES.deleted;
  else if (x === 'A') badge = BADGES.added;
  const stage = x !== '.' && y !== '.' ? 'partial' : x !== '.' ? 'staged' : 'unstaged';
  return { badge, stage, index: x, worktree: y };
}

function badgeForLetter(letter) {
  switch (letter) {
    case 'A': return BADGES.added;
    case 'D': return BADGES.deleted;
    case 'R': return BADGES.renamed;
    case 'C': return BADGES.copied;
    case 'U': return BADGES.conflict;
    default: return BADGES.modified;
  }
}

function buildNote(stage, oldRel, badge) {
  const parts = [];
  if (STAGE_LABELS[stage]) parts.push(STAGE_LABELS[stage]);
  if (oldRel) parts.push(`由 ${oldRel} ${badge === BADGES.copied ? '复制' : '重命名'}`);
  return parts.length ? parts.join(' · ') : null;
}

async function countFileLines(absPath, timeoutMs = 0) {
  try {
    const stat = timeoutMs > 0
      ? await runRemoteIo(absPath, timeoutMs, () => fs.stat(absPath))
      : await fs.stat(absPath);
    if (stat === TIMEOUT_SENTINEL || !stat.isFile() || stat.size > UNTRACKED_COUNT_MAX_BYTES) return null;
    const buf = timeoutMs > 0
      ? await runRemoteIo(absPath, timeoutMs, () => fs.readFile(absPath))
      : await fs.readFile(absPath);
    if (buf === TIMEOUT_SENTINEL) return null;
    const utf16 = detectUtf16Bom(buf);
    if (utf16) {
      const decoded = decodeTextChunk(buf, utf16, 0, false);
      if (!decoded) return { added: 0, deleted: 0, binary: true };
      return { added: countTextLines(decoded.text), deleted: 0, binary: false };
    }
    if (buf.subarray(0, 8000).includes(0)) return { added: 0, deleted: 0, binary: true };
    let lines = 0;
    for (const byte of buf) if (byte === 10) lines += 1;
    if (buf.length > 0 && buf[buf.length - 1] !== 10) lines += 1;
    return { added: lines, deleted: 0, binary: false };
  } catch {
    return null;
  }
}

async function populateUntrackedLineCounts(root, changes, ioTimeoutMs = 0) {
  const untracked = changes.filter((change) => change.stage === 'untracked');
  if (!untracked.length) return;
  await mapWithConcurrency(untracked, 8, async (change) => {
    const stat = await countFileLines(toAbs(root, change.rel), ioTimeoutMs);
    if (stat) Object.assign(change, stat);
  });
}

function prioritizeConflicts(changes) {
  const conflicts = [];
  const others = [];
  for (const change of changes) {
    if (change.stage === 'conflict' || change.badge?.key === 'conflict') conflicts.push(change);
    else others.push(change);
  }
  return conflicts.length ? [...conflicts, ...others] : changes;
}

function formatPathspec(spec) {
  return `${IS_WIN ? ':(icase,literal)' : ':(literal)'}${spec}`;
}

function pathspecArgs(pathspecs) {
  return Array.isArray(pathspecs) && pathspecs.length ? ['--', ...pathspecs.map(formatPathspec)] : [];
}

const inflightGitQueries = new Map();

function buildInflightGitKey({
  mode,
  root,
  base = '',
  branch = false,
  countUntracked = false,
  timeoutMs = GIT_TIMEOUT_MS,
  ioTimeoutMs = 0,
  pathspecs = null,
}) {
  const specKey = Array.isArray(pathspecs) && pathspecs.length
    ? pathspecs
        .map((spec) => {
          const formatted = formatPathspec(spec);
          return IS_WIN ? formatted.toLowerCase() : formatted;
        })
        .sort()
        .join('\0')
    : '';
  return `${mode}|${root.toLowerCase()}|${base || ''}|${branch ? 1 : 0}|${countUntracked ? 1 : 0}|${timeoutMs}|${ioTimeoutMs}|${specKey}`;
}

function cloneGitQueryResult(result) {
  return {
    ...result,
    changes: result.changes.map((change) => ({ ...change })),
  };
}

function runInflightGitQuery(key, fn) {
  let promise = inflightGitQueries.get(key);
  if (!promise) {
    promise = Promise.resolve()
      .then(fn)
      .finally(() => {
        if (inflightGitQueries.get(key) === promise) {
          inflightGitQueries.delete(key);
        }
      });
    inflightGitQueries.set(key, promise);
  }
  return promise.then(cloneGitQueryResult);
}

export async function collectWorkingChanges(
  root,
  { pathspecs = null, branch = false, countUntracked = true, timeoutMs = GIT_TIMEOUT_MS, ioTimeoutMs = 0 } = {}
) {
  const key = buildInflightGitKey({
    mode: 'working',
    root,
    branch,
    countUntracked,
    timeoutMs,
    ioTimeoutMs,
    pathspecs,
  });
  return runInflightGitQuery(key, async () => {
    const spec = pathspecArgs(pathspecs);
    const runStatus = (untrackedMode) =>
      runGit(
        ['status', '--porcelain=v2', '-z', `--untracked-files=${untrackedMode}`, ...(branch ? ['--branch'] : []), ...spec],
        { cwd: root, timeoutMs }
      );
    const statusPromise = runStatus('all').catch((err) => {
      if (err?.code === 'ETIMEDOUT') {
        return runStatus('normal');
      }
      throw err;
    });
    const [statusRes, unstagedRes, stagedRes] = await Promise.all([
      statusPromise,
      runGit(['diff', '--numstat', '-z', ...spec], { cwd: root, timeoutMs }).catch(() => null),
      runGit(['diff', '--cached', '--numstat', '-z', '-M', ...spec], { cwd: root, timeoutMs }).catch(() => null),
    ]);
    const parsed = parsePorcelainV2(trimTruncatedZOutput(statusRes.stdout, statusRes.truncated), {
      truncated: statusRes.truncated,
    });
    const unstaged = parseNumstat(
      unstagedRes ? trimTruncatedZOutput(unstagedRes.stdout, unstagedRes.truncated) : '',
      { truncated: Boolean(unstagedRes?.truncated) }
    );
    const staged = parseNumstat(
      stagedRes ? trimTruncatedZOutput(stagedRes.stdout, stagedRes.truncated) : '',
      { truncated: Boolean(stagedRes?.truncated) }
    );
    const changes = parsed.entries.map((entry) => {
      const info = describeWorkingEntry(entry);
      let stat = null;
      if (entry.type !== 'untracked') {
        const relKey = entry.rel.toLowerCase();
        const parts = [staged.get(relKey), unstaged.get(relKey)].filter(Boolean);
        if (parts.length) {
          stat = parts.reduce(
            (acc, part) => ({
              added: acc.added + part.added,
              deleted: acc.deleted + part.deleted,
              binary: acc.binary || part.binary,
            }),
            { added: 0, deleted: 0, binary: false }
          );
        }
      }
      return {
        rel: entry.rel,
        oldRel: entry.oldRel || null,
        ...info,
        note: buildNote(info.stage, entry.oldRel, info.badge),
        ...(stat || {}),
      };
    });
    if (countUntracked) {
      await populateUntrackedLineCounts(root, changes, ioTimeoutMs);
    }
    return {
      branch: parsed.branch,
      oid: parsed.oid,
      ahead: parsed.ahead,
      behind: parsed.behind,
      changes,
      truncated: Boolean(statusRes.truncated),
    };
  });
}

async function collectRangeChanges(root, base, { pathspecs = null, timeoutMs = GIT_TIMEOUT_MS } = {}) {
  assertGitRef(base);
  const key = buildInflightGitKey({
    mode: 'range',
    root,
    base,
    branch: false,
    countUntracked: false,
    timeoutMs,
    ioTimeoutMs: 0,
    pathspecs,
  });
  return runInflightGitQuery(key, async () => {
    const spec = Array.isArray(pathspecs) && pathspecs.length ? pathspecs.map(formatPathspec) : [];
    const res = await runGit(['diff', '--raw', '--numstat', '-z', '-M', base, '--', ...spec], {
      cwd: root,
      timeoutMs,
    });
    const { entries, stats } = parseRawAndNumstat(trimTruncatedZOutput(res.stdout, res.truncated), {
      truncated: res.truncated,
    });
    const changes = entries.map((entry) => {
      const badge = badgeForLetter(entry.letter);
      return {
        rel: entry.rel,
        oldRel: entry.oldRel || null,
        badge,
        stage: 'range',
        index: entry.letter,
        worktree: null,
        note: buildNote('range', entry.oldRel, badge),
        ...(stats.get(entry.rel.toLowerCase()) || {}),
      };
    });
    return { branch: null, oid: null, ahead: null, behind: null, changes, truncated: Boolean(res.truncated) };
  });
}

function toGitInfo(root, change, base, repoMeta = null) {
  return {
    root,
    rel: change.rel,
    ...(change.oldRel ? { oldRel: change.oldRel, oldPath: toAbs(root, change.oldRel) } : {}),
    ...(base ? { base } : {}),
    stage: change.stage,
    index: change.index,
    worktree: change.worktree,
    badge: change.badge,
    note: change.note,
    ...(Number.isFinite(change.added) ? { added: change.added, deleted: change.deleted } : {}),
    ...(change.binary ? { binary: true } : {}),
    ...(repoMeta?.oid != null ? { oid: repoMeta.oid } : {}),
    ...(repoMeta?.ahead != null ? { ahead: repoMeta.ahead } : {}),
    ...(repoMeta?.behind != null ? { behind: repoMeta.behind } : {}),
  };
}

export async function listGitChanges(
  targetPath,
  { base = '', knownDrives = [], remoteTimeoutMs = 0, limit = GIT_LIST_LIMIT } = {}
) {
  const target = normalizePathValue(targetPath);
  const isRemote = isRemoteOrNetworkPath(target, knownDrives, { allowWsl: true });
  const effectiveRemoteTimeoutMs = isRemote
    ? (remoteTimeoutMs > 0 ? remoteTimeoutMs : REMOTE_ACTION_TIMEOUT_MS)
    : remoteTimeoutMs;
  const root = await findRepoRoot(target, { knownDrives, remoteTimeoutMs: effectiveRemoteTimeoutMs });
  if (!root) throw new GitError(`不是 git 仓库：${targetPath}`, 'ENOREPO');
  const scope = toRel(root, target);
  const pathspecs = scope ? [scope] : null;
  const gitTimeoutMs = isRemote ? Math.min(GIT_TIMEOUT_MS, effectiveRemoteTimeoutMs) : GIT_TIMEOUT_MS;
  const ioTimeoutMs = isRemote ? effectiveRemoteTimeoutMs : 0;
  const effectiveLimit = Number.isInteger(limit) && limit > 0 ? limit : GIT_LIST_LIMIT;
  const result = base
    ? await collectRangeChanges(root, base, { pathspecs, timeoutMs: gitTimeoutMs })
    : await collectWorkingChanges(root, {
        pathspecs,
        branch: true,
        countUntracked: false,
        timeoutMs: gitTimeoutMs,
        ioTimeoutMs,
      });
  const totalCount = result.changes.length;
  const ordered = prioritizeConflicts(result.changes);
  const selected = ordered.slice(0, effectiveLimit);
  if (!base) {
    await populateUntrackedLineCounts(root, selected, ioTimeoutMs);
  }
  const items = await mapWithConcurrency(selected, 16, async (change) => {
    const absPath = toAbs(root, change.rel);
    const meta = await inspectFilePathAsync(absPath, { timeoutMs: ioTimeoutMs });
    return {
      ...meta,
      relativePath: computeRelativePath(absPath, root) || change.rel,
      location: null,
      status: change.badge,
      note: change.note,
      statusFromGit: true,
      noteFromGit: true,
      git: toGitInfo(root, change, base, result),
    };
  });
  return {
    root,
    scope: scope ? target : root,
    branch: result.branch,
    oid: result.oid ?? null,
    ahead: result.ahead ?? null,
    behind: result.behind ?? null,
    base: base || null,
    items,
    totalCount,
    omittedCount: Math.max(0, totalCount - items.length),
    ...(result.truncated ? { truncated: true } : {}),
  };
}

export async function annotateItemsWithGit(items, { base = '', knownDrives = [], remoteTimeoutMs = 0 } = {}) {
  if (!Array.isArray(items) || items.length === 0) return items;
  if (base) {
    try {
      assertGitRef(base);
    } catch {
      return items;
    }
  }
  const groups = new Map();
  const negativeCache = new Set();
  const dirRootPromises = new Map();
  const findRootForItem = (item) => {
    const norm = normalizePathValue(item.path);
    if (!norm) return Promise.resolve(null);
    const startIsDir = item.isDirectory === false;
    const lookupPath = startIsDir ? path.dirname(norm) : norm;
    const cacheKey = `${startIsDir ? 'd' : 'p'}:${pathKey(lookupPath)}`;
    let promise = dirRootPromises.get(cacheKey);
    if (!promise) {
      promise = findRepoRoot(lookupPath, { knownDrives, remoteTimeoutMs, negativeCache, startIsDir }).catch(() => null);
      dirRootPromises.set(cacheKey, promise);
    }
    return promise;
  };
  await mapWithConcurrency(items, 16, async (item) => {
    if (!item?.path || item.isDirectory || isRemoteOrNetworkPath(item.path, knownDrives, { allowWsl: true })) return;
    const root = await findRootForItem(item);
    if (!root) return;
    const rel = toRel(root, item.path);
    if (!rel) return;
    const key = pathKey(root);
    if (!groups.has(key)) groups.set(key, { root, members: [] });
    groups.get(key).members.push({ item, rel });
  });
  await Promise.all(
    [...groups.values()].map(async ({ root, members }) => {
      const rels = [...new Set(members.map((m) => m.rel))];
      const pathspecs =
        rels.length <= PATHSPEC_MAX_COUNT && rels.join(' ').length <= PATHSPEC_MAX_CHARS ? rels : null;
      let result;
      try {
        result = base
          ? await collectRangeChanges(root, base, { pathspecs })
          : await collectWorkingChanges(root, { pathspecs, countUntracked: false });
      } catch {
        return;
      }
      const byRel = new Map(result.changes.map((change) => [change.rel.toLowerCase(), change]));
      if (!base) {
        const matchedUntracked = [];
        const seenUntracked = new Set();
        for (const { rel } of members) {
          const key = rel.toLowerCase();
          const change = byRel.get(key);
          if (change?.stage === 'untracked' && !seenUntracked.has(key)) {
            seenUntracked.add(key);
            matchedUntracked.push(change);
          }
        }
        await populateUntrackedLineCounts(root, matchedUntracked);
      }
      for (const { item, rel } of members) {
        const change = byRel.get(rel.toLowerCase());
        item.git = change ? toGitInfo(root, change, base, result) : null;
      }
    })
  );
  return items;
}

export function parseUnifiedDiff(text, { maxLines = DIFF_MAX_LINES } = {}) {
  const hunks = [];
  let current = null;
  let binary = false;
  let truncated = false;
  let count = 0;
  let width = 1;
  let oldNo = 0;
  let newNo = 0;
  const lines = String(text || '').split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const rawLine of lines) {
    const raw = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (raw.startsWith('@@')) {
      const match = /^(@@+) -(\d+)(?:,\d+)? .*?\+(\d+)(?:,\d+)? @@+/.exec(raw);
      if (match) {
        if (count >= maxLines) {
          truncated = true;
          break;
        }
        current = { header: raw.slice(0, DIFF_MAX_LINE_CHARS), lines: [] };
        hunks.push(current);
        width = match[1].length - 1;
        oldNo = Number(match[2]);
        newNo = Number(match[3]);
        count += 1;
        continue;
      }
    }
    if (!current) {
      if (/^Binary files .* differ$/.test(raw) || raw === 'GIT binary patch') binary = true;
      continue;
    }
    if (raw.startsWith('\\')) {
      current.lines.push({ t: '\\', s: raw.slice(2) });
      continue;
    }
    let prefix;
    let body;
    let type = null;
    if (raw === '' || (width > 1 && /^ +$/.test(raw) && raw.length < width)) {
      prefix = ' '.repeat(width);
      body = '';
      type = ' ';
    } else {
      prefix = raw.slice(0, width);
      body = raw.slice(width);
      if (width === 1) {
        type = prefix === '+' ? '+' : prefix === '-' ? '-' : prefix === ' ' ? ' ' : null;
      } else if (prefix.length === width && /^[ +-]+$/.test(prefix)) {
        type = prefix.includes('+') ? '+' : prefix.includes('-') ? '-' : ' ';
      }
    }
    if (!type) {
      current = null;
      if (/^Binary files .* differ$/.test(raw) || raw === 'GIT binary patch') binary = true;
      continue;
    }
    if (count >= maxLines) {
      truncated = true;
      break;
    }
    const s = body.length > DIFF_MAX_LINE_CHARS ? `${body.slice(0, DIFF_MAX_LINE_CHARS)}…` : body;
    const inResult = type !== '-';
    const inParent1 = inResult ? prefix[0] === ' ' : prefix[0] === '-';
    const line = { t: type };
    if (width > 1) line.p = prefix;
    if (inParent1) line.o = oldNo++;
    if (inResult) line.n = newNo++;
    line.s = s;
    current.lines.push(line);
    count += 1;
  }
  return { hunks, binary, truncated, lineCount: count };
}

function summarizeSection(label, parsed, extraTruncated = false) {
  let added = 0;
  let deleted = 0;
  for (const hunk of parsed.hunks) {
    for (const line of hunk.lines) {
      if (line.t === '+') added += 1;
      else if (line.t === '-') deleted += 1;
    }
  }
  return {
    label,
    hunks: parsed.hunks,
    binary: parsed.binary,
    truncated: parsed.truncated || extraTruncated,
    added,
    deleted,
    lineCount: parsed.lineCount,
  };
}

async function readUntrackedSection(absPath, maxLines, timeoutMs = 0) {
  let buf;
  let truncated = false;
  let handle = null;
  let timedOut = false;
  try {
    const opened = await openReadHandle(absPath, timeoutMs);
    if (opened === TIMEOUT_SENTINEL) {
      timedOut = true;
      throw new GitError('网络路径访问超时，无法读取 git 差异', 'ETIMEDOUT');
    }
    handle = opened;
    const statRes = timeoutMs > 0
      ? await runRemoteIo(absPath, timeoutMs, () => handle.stat())
      : await handle.stat();
    if (statRes === TIMEOUT_SENTINEL) {
      timedOut = true;
      throw new GitError('网络路径访问超时，无法读取 git 差异', 'ETIMEDOUT');
    }
    const { size } = statRes;
    const length = Math.min(size, UNTRACKED_DIFF_MAX_BYTES);
    buf = Buffer.alloc(length);
    if (length > 0) {
      const readRes = await readHandleAt(handle, absPath, timeoutMs, buf, 0, length, 0);
      if (readRes === TIMEOUT_SENTINEL) {
        timedOut = true;
        throw new GitError('网络路径访问超时，无法读取 git 差异', 'ETIMEDOUT');
      }
      buf = buf.subarray(0, readRes.bytesRead);
    }
    truncated = size > length;
  } finally {
    await closeHandle(handle, timedOut);
  }
  const utf16 = detectUtf16Bom(buf);
  if (!utf16 && buf.subarray(0, 8000).includes(0)) {
    return summarizeSection('未跟踪的新文件', { hunks: [], binary: true, truncated: false, lineCount: 0 });
  }
  const decoded = decodeGitText(buf, { truncated, allowUtf16: Boolean(utf16) });
  if (decoded.binary) {
    return summarizeSection('未跟踪的新文件', { hunks: [], binary: true, truncated: false, lineCount: 0 });
  }
  const lines = decoded.text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const shown = lines.slice(0, maxLines);
  const hunk = {
    header: `@@ -0,0 +1,${lines.length} @@`,
    lines: shown.map((line, index) => {
      const s = line.endsWith('\r') ? line.slice(0, -1) : line;
      return { t: '+', n: index + 1, s: s.length > DIFF_MAX_LINE_CHARS ? `${s.slice(0, DIFF_MAX_LINE_CHARS)}…` : s };
    }),
  };
  return summarizeSection('未跟踪的新文件', {
    hunks: shown.length ? [hunk] : [],
    binary: false,
    truncated: truncated || shown.length < lines.length,
    lineCount: shown.length,
  });
}

export async function readGitDiff({
  path: targetPath,
  oldPath = '',
  base = '',
  knownDrives = [],
  remoteTimeoutMs = 0,
} = {}) {
  const absPath = normalizePathValue(targetPath);
  if (!absPath) throw new GitError('路径不能为空', 'EARG');
  const isRemote = isRemoteOrNetworkPath(absPath, knownDrives, { allowWsl: true });
  const effectiveRemoteTimeoutMs = isRemote
    ? (remoteTimeoutMs > 0 ? remoteTimeoutMs : REMOTE_ACTION_TIMEOUT_MS)
    : remoteTimeoutMs;
  const root = await findRepoRoot(absPath, { knownDrives, remoteTimeoutMs: effectiveRemoteTimeoutMs });
  if (!root) throw new GitError(`不在 git 仓库内：${targetPath}`, 'ENOREPO');
  const rel = toRel(root, absPath);
  if (!rel) throw new GitError('路径不在仓库内', 'EARG');
  const oldRel = oldPath ? toRel(root, oldPath) : '';
  const specs = oldRel && oldRel !== rel ? [rel, oldRel] : [rel];
  const formattedSpecs = specs.map(formatPathspec);
  const formattedRel = formatPathspec(rel);
  const gitTimeoutMs = isRemote ? Math.min(GIT_TIMEOUT_MS, effectiveRemoteTimeoutMs) : GIT_TIMEOUT_MS;
  const ioTimeoutMs = isRemote ? effectiveRemoteTimeoutMs : 0;
  const diffArgs = ['diff', '--no-color', '--no-ext-diff', '-M', '-U3'];
  let remaining = DIFF_MAX_LINES;
  const sections = [];
  const pushGitSection = async (label, args, { skipIfEmpty = false, maxLines = remaining } = {}) => {
    const budget = Math.min(remaining, maxLines);
    if (budget <= 0) {
      sections.push(summarizeSection(label, { hunks: [], binary: false, truncated: true, lineCount: 0 }));
      return;
    }
    const res = await runGit(args, { cwd: root, timeoutMs: gitTimeoutMs, maxBytes: DIFF_MAX_BYTES });
    if (skipIfEmpty && res.stdout.length === 0) return;
    const decoded = decodeGitText(res.stdout, { truncated: res.truncated });
    const section = summarizeSection(label, parseUnifiedDiff(decoded.text, { maxLines: budget }), res.truncated);
    remaining -= section.lineCount;
    sections.push(section);
  };

  if (base) {
    assertGitRef(base);
    await pushGitSection(`对比 ${base}`, [...diffArgs, base, '--', ...formattedSpecs], { skipIfEmpty: true });
  } else {
    const statusRes = await runGit(
      ['status', '--porcelain=v2', '-z', '--untracked-files=all', ...pathspecArgs(specs)],
      { cwd: root, timeoutMs: gitTimeoutMs }
    );
    const parsed = parsePorcelainV2(trimTruncatedZOutput(statusRes.stdout, statusRes.truncated), {
      truncated: statusRes.truncated,
    });
    const relLower = rel.toLowerCase();
    const entry = parsed.entries.find(
      (c) => c.rel.toLowerCase() === relLower || (c.oldRel && c.oldRel.toLowerCase() === relLower)
    );
    const change = entry
      ? { rel: entry.rel, oldRel: entry.oldRel || null, ...describeWorkingEntry(entry) }
      : null;
    if (change?.oldRel && !oldRel) {
      for (const candidate of [change.rel, change.oldRel]) {
        const formatted = candidate ? formatPathspec(candidate) : '';
        if (formatted && !formattedSpecs.includes(formatted)) {
          formattedSpecs.push(formatted);
        }
      }
    }
    if (change?.stage === 'untracked') {
      sections.push(await readUntrackedSection(absPath, remaining, ioTimeoutMs));
    } else if (change?.stage === 'conflict') {
      await pushGitSection('冲突', [...diffArgs, '--', formattedRel]);
    } else if (change) {
      const hasStaged = Boolean(change.index && change.index !== '.');
      const hasUnstaged = Boolean(change.worktree && change.worktree !== '.');
      if (hasStaged) {
        const stagedMaxLines = hasUnstaged ? Math.min(remaining, Math.floor(DIFF_MAX_LINES / 2)) : remaining;
        await pushGitSection('已暂存', [...diffArgs, '--cached', '--', ...formattedSpecs], { maxLines: stagedMaxLines });
      }
      if (hasUnstaged) {
        await pushGitSection('未暂存', [...diffArgs, '--', formattedRel]);
      }
    }
  }
  return {
    root,
    rel,
    path: absPath,
    base: base || null,
    clean: sections.length === 0,
    sections: sections.map(({ lineCount, ...section }) => section),
  };
}

export async function stageGitFiles({
  paths,
  action = 'stage',
  knownDrives = [],
  remoteTimeoutMs = 0,
} = {}) {
  const mode = action === 'unstage' ? 'unstage' : action === 'stage' ? 'stage' : '';
  if (!mode) throw new GitError(`不支持的 git 暂存操作：${String(action)}`, 'EARG');
  const rawList = Array.isArray(paths) ? paths : (typeof paths === 'string' ? [paths] : []);
  const normalized = [];
  const seen = new Set();
  for (const raw of rawList) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const abs = normalizePathValue(raw);
    if (!abs) continue;
    const key = pathKey(abs);
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(abs);
  }
  if (normalized.length === 0) {
    throw new GitError('缺少要操作的文件路径', 'EARG');
  }

  const groups = new Map();
  for (const absPath of normalized) {
    const isRemote = isRemoteOrNetworkPath(absPath, knownDrives, { allowWsl: true });
    const effectiveRemoteTimeoutMs = isRemote
      ? (remoteTimeoutMs > 0 ? remoteTimeoutMs : REMOTE_ACTION_TIMEOUT_MS)
      : remoteTimeoutMs;
    const root = await findRepoRoot(absPath, { knownDrives, remoteTimeoutMs: effectiveRemoteTimeoutMs });
    if (!root) throw new GitError(`不在 git 仓库内：${absPath}`, 'ENOREPO');
    const rel = toRel(root, absPath);
    if (!rel) throw new GitError(`路径不在仓库内：${absPath}`, 'EARG');
    const rootKey = pathKey(root);
    if (!groups.has(rootKey)) {
      groups.set(rootKey, {
        root,
        rels: [],
        paths: [],
        timeoutMs: isRemote ? Math.min(GIT_TIMEOUT_MS, effectiveRemoteTimeoutMs) : GIT_TIMEOUT_MS,
      });
    }
    const group = groups.get(rootKey);
    group.rels.push(rel);
    group.paths.push(absPath);
  }

  const affectedPaths = [];
  let firstRoot = null;
  const MAX_ARG_CHARS = 20_000;
  for (const group of groups.values()) {
    if (!firstRoot) firstRoot = group.root;
    const allSpecs = group.rels.map(formatPathspec);
    const batches = [];
    let cur = [];
    let curLen = 0;
    for (const sp of allSpecs) {
      if (cur.length > 0 && curLen + sp.length + 4 > MAX_ARG_CHARS) {
        batches.push(cur);
        cur = [];
        curLen = 0;
      }
      cur.push(sp);
      curLen += sp.length + 4;
    }
    if (cur.length > 0) batches.push(cur);
    for (const specs of batches) {
      if (mode === 'stage') {
        await runGit(['add', '-A', '--', ...specs], { cwd: group.root, timeoutMs: group.timeoutMs });
      } else {
        try {
          await runGit(['restore', '--staged', '--', ...specs], { cwd: group.root, timeoutMs: group.timeoutMs });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/unborn|could not resolve HEAD|ambiguous argument 'HEAD'|bad revision 'HEAD'|not a valid object name HEAD/i.test(msg)) {
            await runGit(['rm', '--cached', '-r', '--ignore-unmatch', '--', ...specs], {
              cwd: group.root,
              timeoutMs: group.timeoutMs,
            });
          } else {
            throw err;
          }
        }
      }
    }
    affectedPaths.push(...group.paths);
  }

  return {
    ok: true,
    action: mode,
    root: firstRoot,
    count: affectedPaths.length,
    paths: affectedPaths,
  };
}

export async function listRecentCommits(
  targetPath,
  { limit = 10, knownDrives = [], remoteTimeoutMs = 0 } = {}
) {
  const target = normalizePathValue(targetPath);
  if (!target) throw new GitError('仓库路径不能为空', 'EARG');
  const isRemote = isRemoteOrNetworkPath(target, knownDrives, { allowWsl: true });
  const effectiveRemoteTimeoutMs = isRemote
    ? (remoteTimeoutMs > 0 ? remoteTimeoutMs : REMOTE_ACTION_TIMEOUT_MS)
    : remoteTimeoutMs;
  const root = await findRepoRoot(target, { knownDrives, remoteTimeoutMs: effectiveRemoteTimeoutMs });
  if (!root) throw new GitError(`不是 git 仓库：${targetPath}`, 'ENOREPO');
  const safeLimit = Number.isInteger(limit) && limit > 0 ? Math.min(30, limit) : 10;
  const gitTimeoutMs = isRemote ? Math.min(GIT_TIMEOUT_MS, effectiveRemoteTimeoutMs) : GIT_TIMEOUT_MS;
  try {
    const res = await runGit(
      ['log', `-n`, String(safeLimit), '--format=%H%x1f%h%x1f%s%x1f%an%x1f%ct%x1e'],
      { cwd: root, timeoutMs: gitTimeoutMs, maxBytes: 256 * 1024 }
    );
    const raw = res.stdout.toString('utf8');
    const commits = [];
    for (const rec of raw.split('\x1e')) {
      const cleaned = rec.replace(/^[\r\n]+|[\r\n]+$/g, '');
      if (!cleaned) continue;
      const parts = cleaned.split('\x1f');
      if (parts.length < 5) continue;
      const [hash, shortHash, subject, author, ctStr] = parts;
      const ct = Number(ctStr);
      commits.push({
        hash,
        shortHash: shortHash || hash.slice(0, 7),
        subject: subject || '(无提交说明)',
        author: author || '',
        timestampMs: Number.isFinite(ct) && ct > 0 ? ct * 1000 : null,
      });
    }
    return { root, commits };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/does not have any commits yet|your current branch .* does not have any commits/i.test(msg)) {
      return { root, commits: [] };
    }
    throw err;
  }
}
