import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  getRemoteProbeTimeoutMs,
  resolveBaseDirAsync,
  resolvePathWithRemoteTimeout,
} from './fs-browse.mjs';
import { createJsonStore } from './json-store.mjs';
import {
  computeCommonDir,
  computeRelativePath,
  inspectFilePathAsync,
  isDirectoryPath,
  mapWithConcurrency,
  parsePathReferenceLexical,
  pathKey,
} from './paths.mjs';

const MAX_QUESTIONS = 5;
const MAX_OPTIONS = 8;
export const MAX_ANSWER_LEN = 12000;
const MAX_ATTACHMENTS_PER_Q = 10;
export const MAX_CARD_ATTACHMENTS = 15;
const MAX_REF_FILES = 20;
const MAX_STORED_CARDS = 200;
const MAX_PASTED_IMAGES = 50;
const MAX_PASTED_IMAGE_AGE_MS = 14 * 24 * 60 * 60 * 1000;

const QUESTION_TYPES = new Set(['single', 'multi', 'text']);
const SAFE_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,23}$/;

function clipText(val, maxLen) {
  if (typeof val === 'number' && Number.isFinite(val)) return String(val).slice(0, maxLen);
  if (typeof val !== 'string') return '';
  return val.trim().slice(0, maxLen);
}

function trimAnswerText(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  if (typeof val !== 'string') return '';
  return val.trim();
}

function nextUniqueKey(prefix, startIdx, usedSet) {
  let num = startIdx;
  while (usedSet.has(`${prefix}${num}`)) {
    num += 1;
  }
  return `${prefix}${num}`;
}

export async function resolveFileList(
  rawList,
  { baseDir = null, maxLen = MAX_REF_FILES, knownDrives = [], remoteTimeoutMs = 0, literalOnly = false } = {}
) {
  if (!Array.isArray(rawList) || rawList.length === 0 || maxLen <= 0) return [];
  const baseInfo = await resolveBaseDirAsync(baseDir, { knownDrives, remoteTimeoutMs });
  const explicitBase = baseInfo?.path || null;

  const candidates = [];
  for (const entry of rawList) {
    const rawPath = typeof entry === 'string' ? entry : entry && typeof entry === 'object' ? entry.path : '';
    const note = entry && typeof entry === 'object' ? entry.note : null;
    if (typeof rawPath !== 'string' || !rawPath.trim()) continue;
    candidates.push({ rawPath, note });
  }
  if (candidates.length === 0) return [];

  const resolvedEntries = [];
  const seen = new Set();
  const rawLimit = Math.min(candidates.length, Math.max(maxLen * 50, 2000));
  let cursor = 0;

  while (cursor < rawLimit && resolvedEntries.length < maxLen) {
    const remaining = maxLen - resolvedEntries.length;
    const batchCap = Math.min(16, remaining);
    const batch = [];
    const batchLexicalKeys = new Set();
    while (cursor < rawLimit && batch.length < batchCap) {
      const candidate = candidates[cursor++];
      const lexical = parsePathReferenceLexical(candidate.rawPath, explicitBase);
      if (!lexical.literal) continue;
      const needsProbe = !literalOnly && Boolean(lexical.stripped);
      if (!needsProbe) {
        const key = pathKey(lexical.literal);
        if (seen.has(key) || batchLexicalKeys.has(key)) continue;
        batchLexicalKeys.add(key);
        batch.push({ candidate, literal: lexical.literal, needsProbe: false });
      } else {
        batch.push({ candidate, literal: lexical.literal, needsProbe: true });
      }
    }
    if (batch.length === 0) break;

    const probed = await Promise.all(
      batch.map((item) => {
        if (!item.needsProbe) {
          return Promise.resolve({ path: item.literal, timedOut: false });
        }
        return resolvePathWithRemoteTimeout(item.candidate.rawPath, {
          baseDir: explicitBase,
          allowMissing: true,
          knownDrives,
          remoteTimeoutMs,
        });
      })
    );

    for (let i = 0; i < batch.length && resolvedEntries.length < maxLen; i += 1) {
      const info = probed[i];
      if (!info?.path) continue;
      const key = pathKey(info.path);
      if (seen.has(key)) continue;
      seen.add(key);
      resolvedEntries.push({
        resolved: info.path,
        note: batch[i].candidate.note,
        timedOut: Boolean(info.timedOut),
      });
    }
  }

  const out = await mapWithConcurrency(resolvedEntries, 16, async ({ resolved, note, timedOut }) => {
    const timeoutMs = getRemoteProbeTimeoutMs(resolved, knownDrives, remoteTimeoutMs);
    const meta = await inspectFilePathAsync(resolved, { timeoutMs, timedOut });
    return {
      ...meta,
      note: clipText(note, 120) || null,
    };
  });

  const refBase =
    explicitBase && baseInfo?.isDirectory
      ? explicitBase
      : computeCommonDir(out.filter((f) => f.exists).map((f) => (f.isDirectory ? f.path : f.parentDir)));

  if (refBase) {
    for (const item of out) {
      const rel = computeRelativePath(item.path, refBase);
      if (rel) item.relativePath = rel;
    }
  }
  return out;
}

function normalizeOptions(rawOptions, qPath, issues) {
  if (!Array.isArray(rawOptions) || rawOptions.length < 2 || rawOptions.length > MAX_OPTIONS) {
    issues.push(`${qPath}.options: 请提供 2-${MAX_OPTIONS} 个选项`);
    return [];
  }

  // Reserve explicit option values first so auto-generated o1..oN never collide with them.
  const explicitValues = new Set();
  for (const entry of rawOptions) {
    if (entry && typeof entry === 'object' && !Array.isArray(entry) && entry.value !== undefined) {
      const v = clipText(entry.value, 60);
      if (v) explicitValues.add(v);
    }
  }

  const options = [];
  const usedValues = new Set();
  const reservedForAuto = new Set(explicitValues);

  rawOptions.forEach((entry, idx) => {
    const isObj = entry && typeof entry === 'object' && !Array.isArray(entry);
    const label = clipText(isObj ? entry.label : entry, 100);
    if (!label) {
      issues.push(`${qPath}.options[${idx}]: 缺少选项文本 label`);
      return;
    }

    const explicitVal = isObj && entry.value !== undefined ? clipText(entry.value, 60) : '';
    const val = explicitVal || nextUniqueKey('o', idx + 1, reservedForAuto);
    if (usedValues.has(val)) {
      issues.push(`${qPath}.options[${idx}]: 选项值 "${val}" 重复`);
      return;
    }
    usedValues.add(val);
    reservedForAuto.add(val);
    const hint = clipText(isObj ? entry.hint : '', 160);
    options.push(hint ? { value: val, label, hint } : { value: val, label });
  });

  return options;
}

function matchRecommended(rawRec, options, type) {
  if (rawRec === undefined || rawRec === null || rawRec === '') return null;
  const list = Array.isArray(rawRec) ? rawRec : [rawRec];
  const matched = [];
  for (const item of list) {
    const needle = clipText(item, 100);
    if (!needle) continue;
    const hit = options.find((opt) => opt.value === needle || opt.label === needle);
    if (hit && !matched.includes(hit.value)) {
      matched.push(hit.value);
    }
  }
  if (matched.length === 0) return null;
  return type === 'multi' ? matched : matched[0];
}

export async function normalizeQuestionCardInput(args = {}, { knownDrives = [], remoteTimeoutMs = 0 } = {}) {
  if (!args || typeof args !== 'object') {
    return { ok: false, issues: ['参数必须是对象'] };
  }

  const issues = [];
  const title = clipText(args.title, 120) || '方案确认';
  const subtitle = clipText(args.subtitle, 240) || null;
  const rawCardId = clipText(args.cardId, 64);
  const cardId =
    rawCardId && /^[A-Za-z0-9_-]{4,64}$/.test(rawCardId)
      ? rawCardId
      : `qcard_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;

  if (!Array.isArray(args.questions) || args.questions.length < 1 || args.questions.length > MAX_QUESTIONS) {
    issues.push(`questions: 请提供 1-${MAX_QUESTIONS} 个问题`);
    return { ok: false, issues };
  }

  // Reserve valid explicit IDs first so fallback q1..qN never collides with an explicit q1 on another item.
  const explicitIds = new Set();
  for (const rawQ of args.questions) {
    if (rawQ && typeof rawQ === 'object') {
      const candidate = clipText(rawQ.id, 24);
      if (candidate && SAFE_ID_RE.test(candidate)) explicitIds.add(candidate);
    }
  }

  const questions = [];
  const usedIds = new Set();
  const reservedForAuto = new Set(explicitIds);

  args.questions.forEach((rawQ, idx) => {
    const qPath = `questions[${idx}]`;
    if (!rawQ || typeof rawQ !== 'object') {
      issues.push(`${qPath}: 问题条目必须是对象`);
      return;
    }

    const rawId = clipText(rawQ.id, 24);
    const id =
      rawId && SAFE_ID_RE.test(rawId)
        ? rawId
        : nextUniqueKey('q', idx + 1, reservedForAuto);
    if (usedIds.has(id)) {
      issues.push(`${qPath}.id: 问题 ID "${id}" 重复`);
      return;
    }
    usedIds.add(id);
    reservedForAuto.add(id);

    const prompt = clipText(rawQ.prompt || rawQ.question, 300);
    if (!prompt) {
      issues.push(`${qPath}.prompt: 缺少问题内容`);
      return;
    }

    const hasNonEmptyOptions = Array.isArray(rawQ.options) && rawQ.options.length > 0;
    const inferredType = hasNonEmptyOptions ? 'single' : 'text';
    const type = typeof rawQ.type === 'string' && rawQ.type.trim() ? rawQ.type.trim().toLowerCase() : inferredType;
    if (!QUESTION_TYPES.has(type)) {
      issues.push(`${qPath}.type: 仅支持 single / multi / text`);
      return;
    }

    const question = {
      id,
      prompt,
      type,
      optional: Boolean(rawQ.optional),
    };

    const placeholder = clipText(rawQ.placeholder, 100);
    if (placeholder) question.placeholder = placeholder;

    if (type === 'text') {
      const initialText = clipText(rawQ.recommended, MAX_ANSWER_LEN);
      if (initialText) question.recommended = initialText;
      // Tolerate empty options: [] that LLMs occasionally emit on optional array fields.
      if (rawQ.options !== undefined && rawQ.options !== null && (!Array.isArray(rawQ.options) || rawQ.options.length > 0)) {
        issues.push(`${qPath}.options: text 题型不需要 options`);
      }
    } else {
      const options = normalizeOptions(rawQ.options, qPath, issues);
      question.options = options;
      question.allowCustom = rawQ.allowCustom !== false;
      const rec = matchRecommended(rawQ.recommended, options, type);
      if (rec !== null) question.recommended = rec;
    }

    questions.push(question);
  });

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  const files = await resolveFileList(args.files, {
    baseDir: args.baseDir,
    maxLen: MAX_REF_FILES,
    knownDrives,
    remoteTimeoutMs,
  });

  return {
    ok: true,
    card: {
      cardId,
      title,
      subtitle,
      files,
      questions,
      limits: {
        maxAttachmentsPerQ: MAX_ATTACHMENTS_PER_Q,
        maxCardAttachments: MAX_CARD_ATTACHMENTS,
      },
      createdAt: Date.now(),
    },
  };
}

function extractRawSelected(raw, obj) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') return [raw];
  if (obj && Array.isArray(obj.selected)) return obj.selected;
  if (obj && typeof obj.selected === 'string') return [obj.selected];
  return [];
}

export async function validateAndNormalizeAnswers(
  card,
  rawAnswers = {},
  rawExtraFiles = [],
  { knownDrives = [], remoteTimeoutMs = 0 } = {}
) {
  if (!card || !Array.isArray(card.questions)) {
    return { ok: false, error: '无效的提问卡片定义' };
  }

  const inputMap = rawAnswers && typeof rawAnswers === 'object' ? rawAnswers : {};
  const normalized = {};

  for (const q of card.questions) {
    const raw = inputMap[q.id];
    const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
    const rawFiles = obj && Array.isArray(obj.files) ? obj.files : [];
    const files = await resolveFileList(rawFiles, {
      maxLen: MAX_ATTACHMENTS_PER_Q,
      knownDrives,
      remoteTimeoutMs,
    });

    if (q.type === 'text') {
      const textVal = trimAnswerText(typeof raw === 'string' ? raw : obj ? obj.text : '');
      if (textVal.length > MAX_ANSWER_LEN) {
        return {
          ok: false,
          error: `问题「${q.prompt}」回答过长（${textVal.length}/${MAX_ANSWER_LEN} 字），请精简或改为附带文件`,
        };
      }
      if (!textVal && files.length === 0) {
        if (!q.optional) {
          return { ok: false, error: `请先回答必填问题：${q.prompt}` };
        }
        continue;
      }
      normalized[q.id] = { text: textVal, files };
      continue;
    }

    const rawSelected = extractRawSelected(raw, obj);

    const validValues = new Set((q.options || []).map((o) => o.value));
    const selected = [];
    for (const v of rawSelected) {
      if (typeof v !== 'string' || !v.trim()) continue;
      if (!validValues.has(v)) {
        return { ok: false, error: `问题「${q.prompt}」包含无效选项：${v}` };
      }
      if (!selected.includes(v)) selected.push(v);
    }

    const custom = q.allowCustom !== false && obj ? trimAnswerText(obj.custom) : '';
    if (custom.length > MAX_ANSWER_LEN) {
      return {
        ok: false,
        error: `问题「${q.prompt}」自定义输入过长（${custom.length}/${MAX_ANSWER_LEN} 字），请精简或改为附带文件`,
      };
    }

    if (q.type === 'single' && selected.length > 1) {
      return { ok: false, error: `单选题「${q.prompt}」只能选择一项` };
    }
    if (q.type === 'single' && selected.length > 0 && custom) {
      selected.length = 0;
    }

    const hasAnswer = selected.length > 0 || Boolean(custom) || files.length > 0;
    if (!hasAnswer) {
      if (!q.optional) {
        return { ok: false, error: `请先回答必填问题：${q.prompt}` };
      }
      continue;
    }

    normalized[q.id] = {
      selected,
      custom,
      files,
    };
  }

  const extraFiles = await resolveFileList(rawExtraFiles, {
    maxLen: MAX_CARD_ATTACHMENTS,
    knownDrives,
    remoteTimeoutMs,
  });
  return { ok: true, answers: normalized, extraFiles };
}

export async function normalizeDraftInput(
  card,
  rawAnswers = {},
  rawExtraFiles = [],
  { knownDrives = [], remoteTimeoutMs = 0 } = {}
) {
  if (!card || !Array.isArray(card.questions)) {
    return { ok: false, error: '无效的提问卡片定义' };
  }
  const inputMap = rawAnswers && typeof rawAnswers === 'object' ? rawAnswers : {};
  const normalized = {};

  for (const q of card.questions) {
    const raw = inputMap[q.id];
    const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
    const rawFiles = obj && Array.isArray(obj.files) ? obj.files : [];
    const files = await resolveFileList(rawFiles, {
      maxLen: MAX_ATTACHMENTS_PER_Q,
      knownDrives,
      remoteTimeoutMs,
    });

    if (q.type === 'text') {
      const textVal = (typeof raw === 'string' ? raw : obj && typeof obj.text === 'string' ? obj.text : '').slice(0, MAX_ANSWER_LEN);
      normalized[q.id] = { text: textVal, files };
      continue;
    }

    const rawSelected = extractRawSelected(raw, obj);
    const validValues = new Set((q.options || []).map((o) => o.value));
    const selected = [];
    for (const v of rawSelected) {
      if (typeof v === 'string' && validValues.has(v) && !selected.includes(v)) {
        selected.push(v);
        if (q.type === 'single') break;
      }
    }
    const rawCustom = q.allowCustom !== false && obj && typeof obj.custom === 'string'
      ? obj.custom.slice(0, MAX_ANSWER_LEN)
      : '';
    const hasExplicitOpen = obj && typeof obj.customOpen === 'boolean';
    let customOpen = q.allowCustom !== false && (
      hasExplicitOpen ? obj.customOpen : Boolean(rawCustom || files.length > 0)
    );
    if (q.type === 'single' && selected.length > 0) {
      customOpen = false;
    }
    normalized[q.id] = {
      selected,
      customOpen,
      custom: customOpen ? rawCustom : '',
      files: customOpen ? files : [],
    };
  }

  const extraFiles = await resolveFileList(rawExtraFiles, {
    maxLen: MAX_CARD_ATTACHMENTS,
    knownDrives,
    remoteTimeoutMs,
  });

  return {
    ok: true,
    draft: {
      answers: normalized,
      extraFiles,
      updatedAt: Date.now(),
    },
  };
}

export function formatAnswerMessage(card, answers = {}, extraFiles = []) {
  const indent = (text) => text.replace(/\r\n?|\n/g, '\n     ');
  const lines = [`【回答 · ${card.title}】`];

  (card.questions || []).forEach((q, idx) => {
    const ans = answers[q.id];
    lines.push(`${idx + 1}. ${q.prompt}`);
    if (!ans) {
      lines.push('   → （跳过）');
      return;
    }

    if (q.type === 'text') {
      lines.push(ans.text ? `   → ${indent(ans.text)}` : '   → （仅附带文件）');
    } else {
      const parts = [];
      for (const val of ans.selected || []) {
        const opt = (q.options || []).find((o) => o.value === val);
        parts.push(opt ? opt.label : val);
      }
      if (ans.custom) {
        parts.push(`其他：${ans.custom}`);
      }
      lines.push(`   → ${parts.length > 0 ? indent(parts.join('、')) : '（仅附带文件）'}`);
    }

    if (Array.isArray(ans.files) && ans.files.length > 0) {
      lines.push('   📎 附带文件：');
      for (const f of ans.files) {
        lines.push(`   - ${f.path}`);
      }
    }
  });

  if (Array.isArray(extraFiles) && extraFiles.length > 0) {
    lines.push('');
    lines.push('📎 附带参考文件：');
    for (const f of extraFiles) {
      lines.push(`- ${f.path}`);
    }
  }

  return lines.join('\n');
}

export function inspectPastedImagesCache(imageDir, { keepPaths = [] } = {}) {
  if (!imageDir || !isDirectoryPath(imageDir)) {
    return { totalCount: 0, totalBytes: 0, unreferencedCount: 0, unreferencedBytes: 0 };
  }
  const keepKeys = new Set();
  for (const p of keepPaths || []) {
    if (typeof p === 'string' && p.trim()) keepKeys.add(pathKey(p));
  }
  let entries;
  try {
    entries = fs.readdirSync(imageDir, { withFileTypes: true });
  } catch {
    return { totalCount: 0, totalBytes: 0, unreferencedCount: 0, unreferencedBytes: 0 };
  }
  let totalCount = 0;
  let totalBytes = 0;
  let unreferencedCount = 0;
  let unreferencedBytes = 0;
  for (const ent of entries) {
    if (!ent.isFile() || !/^clipboard-.*\.png$/i.test(ent.name)) continue;
    const full = path.join(imageDir, ent.name);
    let size = 0;
    try {
      size = fs.statSync(full).size;
    } catch {
      continue;
    }
    totalCount += 1;
    totalBytes += size;
    if (!keepKeys.has(pathKey(full))) {
      unreferencedCount += 1;
      unreferencedBytes += size;
    }
  }
  return { totalCount, totalBytes, unreferencedCount, unreferencedBytes };
}

export function prunePastedImages(
  imageDir,
  {
    maxFiles = MAX_PASTED_IMAGES,
    maxAgeMs = MAX_PASTED_IMAGE_AGE_MS,
    keepPaths = [],
    nowMs = Date.now(),
  } = {}
) {
  if (!imageDir || !isDirectoryPath(imageDir)) return { removed: 0, kept: 0, freedBytes: 0 };
  const keepKeys = new Set();
  for (const p of keepPaths || []) {
    if (typeof p === 'string' && p.trim()) keepKeys.add(pathKey(p));
  }

  let entries;
  try {
    entries = fs.readdirSync(imageDir, { withFileTypes: true });
  } catch {
    return { removed: 0, kept: 0, freedBytes: 0 };
  }

  const files = [];
  for (const ent of entries) {
    if (!ent.isFile() || !/^clipboard-.*\.png$/i.test(ent.name)) continue;
    const full = path.join(imageDir, ent.name);
    try {
      const st = fs.statSync(full);
      files.push({ full, key: pathKey(full), mtimeMs: st.mtimeMs, size: st.size });
    } catch {
      // Ignore unreadable file.
    }
  }

  // Newest first.
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  let removed = 0;
  let kept = 0;
  let freedBytes = 0;
  for (const f of files) {
    const isProtected = keepKeys.has(f.key);
    const tooOld = maxAgeMs > 0 && nowMs - f.mtimeMs > maxAgeMs;
    const overCap = kept >= maxFiles;
    if (!isProtected && (tooOld || overCap)) {
      try {
        fs.unlinkSync(f.full);
        removed += 1;
        freedBytes += f.size;
      } catch {
        kept += 1;
      }
    } else {
      kept += 1;
    }
  }
  return { removed, kept, freedBytes };
}

function sanitizeQuestionStore(parsed) {
  if (!parsed || typeof parsed !== 'object') return { order: [], cards: {} };
  const cards = parsed.cards && typeof parsed.cards === 'object' ? { ...parsed.cards } : {};
  const order = Array.isArray(parsed.order)
    ? parsed.order.filter((id) => typeof id === 'string' && cards[id])
    : Object.keys(cards);
  const trimmedOrder = order.slice(-MAX_STORED_CARDS);
  const kept = {};
  for (const id of trimmedOrder) {
    kept[id] = cards[id];
  }
  return { order: trimmedOrder, cards: kept };
}

export function createQuestionStore(storeFile) {
  const store = createJsonStore({
    filePath: storeFile,
    logTag: 'questions',
    createDefault: () => ({ order: [], cards: {} }),
    sanitize: sanitizeQuestionStore,
  });

  function saveCard(card) {
    if (!card || !card.cardId) return;
    store.mutate((draft) => {
      const existing = draft.cards[card.cardId];
      draft.cards[card.cardId] = {
        card,
        submission: existing ? existing.submission : null,
        ...(existing && existing.draft ? { draft: existing.draft } : {}),
        updatedAt: Date.now(),
      };
      draft.order = draft.order.filter((id) => id !== card.cardId);
      draft.order.push(card.cardId);
      return true;
    });
  }

  function getRecord(cardId) {
    if (!cardId || typeof cardId !== 'string') return null;
    const data = store.getData();
    return data.cards[cardId] || null;
  }

  function findMatchingRecord(card) {
    // File metadata can change between the original request and reconnect.
    const definition = (c) => JSON.stringify([
      c.title, c.subtitle, c.questions, (c.files || []).map((f) => [pathKey(f.path), f.note]),
    ]);
    const key = definition(card);
    const matches = Object.values(store.getData().cards).filter((r) => r?.card && definition(r.card) === key);
    // Input alone identifies a question definition, never someone else's completed answer.
    return matches.length === 1 && !matches[0].submission ? matches[0] : null;
  }

  function saveSubmission(cardId, cardSnapshot, submission, accept = () => true) {
    if (!cardId || typeof cardId !== 'string') return null;
    let saved = null;
    store.mutate((draft) => {
      const existing = draft.cards[cardId];
      const card = (existing && existing.card) || cardSnapshot;
      if (!card || !accept(existing?.submission)) return false;
      draft.cards[cardId] = {
        card,
        submission,
        updatedAt: Date.now(),
      };
      draft.order = draft.order.filter((id) => id !== cardId);
      draft.order.push(cardId);
      saved = draft.cards[cardId];
      return true;
    });
    return saved;
  }

  function saveDraft(cardId, cardSnapshot, draftPayload) {
    if (!cardId || typeof cardId !== 'string') return null;
    let saved = null;
    store.mutate((storeDraft) => {
      const existing = storeDraft.cards[cardId];
      const card = (existing && existing.card) || cardSnapshot;
      if (!card || existing?.submission) return false;
      storeDraft.cards[cardId] = {
        card,
        submission: null,
        draft: draftPayload || null,
        updatedAt: Date.now(),
      };
      storeDraft.order = storeDraft.order.filter((id) => id !== cardId);
      storeDraft.order.push(cardId);
      saved = storeDraft.cards[cardId];
      return true;
    });
    return saved;
  }

  function getReferencedFilePaths() {
    const data = store.getData();
    const paths = [];
    const collectFromContainer = (container) => {
      if (!container) return;
      for (const ans of Object.values(container.answers || {})) {
        for (const f of ans?.files || []) {
          if (f?.path) paths.push(f.path);
        }
      }
      for (const f of container.extraFiles || []) {
        if (f?.path) paths.push(f.path);
      }
    };
    for (const rec of Object.values(data.cards || {})) {
      collectFromContainer(rec && rec.submission);
      collectFromContainer(rec && rec.draft);
    }
    return paths;
  }

  return {
    saveCard,
    getRecord,
    findMatchingRecord,
    saveSubmission,
    saveDraft,
    getReferencedFilePaths,
  };
}
