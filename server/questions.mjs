import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveEntryListWithMeta } from './fs-browse.mjs';
import { createJsonStore } from './json-store.mjs';
import { pathKey } from './paths.mjs';

const MAX_QUESTIONS = 8;
const MAX_OPTIONS = 12;
export const MAX_ANSWER_LEN = 12000;
const MAX_ATTACHMENTS_PER_Q = 10;
export const MAX_CARD_ATTACHMENTS = 15;
const MAX_REF_FILES = 20;
const MAX_STORED_CARDS = 500;
const ORPHAN_UNANSWERED_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_PASTED_IMAGES = 50;
const MAX_PASTED_IMAGE_AGE_MS = 14 * 24 * 60 * 60 * 1000;
export const PASTED_IMAGE_RECENT_GRACE_MS = 10 * 60 * 1000;
export const MAX_SESSION_PASTED_IMAGES = 200;

export function createSessionPastedImagesTracker(maxEntries = MAX_SESSION_PASTED_IMAGES) {
  const cap = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : MAX_SESSION_PASTED_IMAGES;
  const entries = new Set();

  function track(filePath) {
    if (typeof filePath !== 'string' || !filePath.trim()) return false;
    const key = pathKey(filePath);
    if (!key) return false;
    if (entries.has(key)) return true;
    while (entries.size >= cap) {
      const oldest = entries.values().next().value;
      entries.delete(oldest);
    }
    entries.add(key);
    return true;
  }

  function has(filePath) {
    if (typeof filePath !== 'string' || !filePath.trim()) return false;
    const key = pathKey(filePath);
    return Boolean(key && entries.has(key));
  }

  function getAll() {
    return Array.from(entries);
  }

  function clear() {
    entries.clear();
  }

  return {
    track,
    has,
    getAll,
    clear,
    get size() {
      return entries.size;
    },
  };
}

const sessionPastedImages = createSessionPastedImagesTracker(MAX_SESSION_PASTED_IMAGES);

export function trackSessionPastedImage(filePath) {
  return sessionPastedImages.track(filePath);
}

export function getSessionPastedImages() {
  return sessionPastedImages.getAll();
}

export function clearSessionPastedImages() {
  sessionPastedImages.clear();
}

const QUESTION_TYPES = new Set(['single', 'multi', 'text']);
const QUESTION_TYPE_ALIASES = {
  radio: 'single',
  select: 'single',
  single_select: 'single',
  'single-select': 'single',
  choice: 'single',
  checkbox: 'multi',
  multiple: 'multi',
  multi_select: 'multi',
  'multi-select': 'multi',
  multiselect: 'multi',
  textarea: 'text',
  input: 'text',
  string: 'text',
  free_text: 'text',
  'free-text': 'text',
};
const SAFE_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,23}$/;

function clipText(val, maxLen) {
  if (typeof val === 'number' && Number.isFinite(val)) return String(val).slice(0, maxLen);
  if (typeof val !== 'string') return '';
  return val.trim().slice(0, maxLen);
}

function clipDisplayText(val, maxLen) {
  let str;
  if (typeof val === 'number' && Number.isFinite(val)) str = String(val);
  else if (typeof val === 'string') str = val.trim();
  else return '';
  if (str.length <= maxLen) return str;
  if (maxLen <= 1) return str.slice(0, Math.max(0, maxLen));
  return `${str.slice(0, maxLen - 1)}…`;
}

function pickClipDisplayText(maxLen, ...vals) {
  for (const val of vals) {
    const clipped = clipDisplayText(val, maxLen);
    if (clipped) return clipped;
  }
  return '';
}

function pickNonEmptyString(...vals) {
  for (const val of vals) {
    if (typeof val === 'string' && val.trim()) return val;
  }
  return '';
}

function trimAnswerText(val) {
  return clipText(val, Infinity);
}

function createUniqueKeyAllocator(items, prefix, extractExplicit) {
  // Reserve valid explicit keys first so auto-generated keys never collide with them.
  const reserved = new Set();
  for (const item of items) {
    const explicit = extractExplicit(item);
    if (explicit) reserved.add(explicit);
  }
  const used = new Set();

  return (item, idx) => {
    let key = extractExplicit(item);
    if (!key) {
      let num = idx + 1;
      while (reserved.has(`${prefix}${num}`)) num += 1;
      key = `${prefix}${num}`;
    }
    if (used.has(key)) return { key, duplicate: true };
    used.add(key);
    reserved.add(key);
    return { key, duplicate: false };
  };
}

export async function resolveFileListWithMeta(
  rawList,
  { baseDir = null, maxLen = MAX_REF_FILES, knownDrives = [], remoteTimeoutMs = 0, literalOnly = false } = {}
) {
  if (!Array.isArray(rawList) || rawList.length === 0 || maxLen <= 0) {
    return { items: [], truncated: false, omittedCount: 0 };
  }
  const candidates = [];
  for (const entry of rawList) {
    const isObj = Boolean(entry && typeof entry === 'object' && !Array.isArray(entry));
    const rawPath = typeof entry === 'string'
      ? entry
      : isObj
        ? pickNonEmptyString(entry.path, entry.file, entry.filePath)
        : '';
    const note = isObj ? entry.note : null;
    const line = !literalOnly && isObj && Number.isSafeInteger(entry.line) && entry.line > 0 ? entry.line : null;
    const gitBase = !literalOnly && isObj && typeof entry.gitBase === 'string' && entry.gitBase.trim()
      ? entry.gitBase.trim().slice(0, 120)
      : null;
    if (typeof rawPath !== 'string' || !rawPath.trim()) continue;
    candidates.push({ rawPath, note, line, gitBase });
  }
  if (candidates.length === 0) {
    return { items: [], truncated: false, omittedCount: 0 };
  }

  const { items, truncated, omittedCount } = await resolveEntryListWithMeta(candidates, {
    baseDir,
    maxLen,
    knownDrives,
    remoteTimeoutMs,
    literalOnly,
    getRawPath: (candidate) => candidate.rawPath,
    mapItem: (meta, resolvedEntry) => ({
      ...meta,
      location: resolvedEntry.location || (resolvedEntry.entry.line ? `L${resolvedEntry.entry.line}` : null),
      note: clipDisplayText(resolvedEntry.entry.note, 120) || null,
      ...(resolvedEntry.entry.gitBase ? { gitBase: resolvedEntry.entry.gitBase } : {}),
    }),
  });
  return { items, truncated, omittedCount };
}

export async function resolveFileList(rawList, options = {}) {
  const { items } = await resolveFileListWithMeta(rawList, options);
  return items;
}

function normalizeOptions(rawOptions, qPath, issues) {
  if (!Array.isArray(rawOptions) || rawOptions.length < 2 || rawOptions.length > MAX_OPTIONS) {
    issues.push(`${qPath}.options: 请提供 2-${MAX_OPTIONS} 个选项`);
    return { options: [], optionRecommended: [] };
  }

  const allocateValue = createUniqueKeyAllocator(rawOptions, 'o', (entry) =>
    entry && typeof entry === 'object' && !Array.isArray(entry) && entry.value !== undefined
      ? clipText(entry.value, 60)
      : ''
  );

  const options = [];
  const optionRecommended = [];
  rawOptions.forEach((entry, idx) => {
    const isObj = entry && typeof entry === 'object' && !Array.isArray(entry);
    const label = isObj ? pickClipDisplayText(100, entry.label, entry.text, entry.title, entry.name) : clipDisplayText(entry, 100);
    if (!label) {
      issues.push(`${qPath}.options[${idx}]: 缺少选项文本 label`);
      return;
    }

    const { key: val, duplicate } = allocateValue(entry, idx);
    if (duplicate) {
      issues.push(`${qPath}.options[${idx}]: 选项值 "${val}" 重复`);
      return;
    }
    const hint = isObj ? pickClipDisplayText(320, entry.hint, entry.description, entry.desc) : '';
    options.push(hint ? { value: val, label, hint } : { value: val, label });
    if (isObj && entry.recommended === true) {
      optionRecommended.push(val);
    }
  });

  return { options, optionRecommended };
}

function matchRecommended(rawRec, options, type, optionRecommended = []) {
  const matched = [];
  if (rawRec !== undefined && rawRec !== null && rawRec !== '') {
    const list = Array.isArray(rawRec) ? rawRec : [rawRec];
    for (const item of list) {
      const rawNeedle = clipText(item, 100);
      const displayNeedle = clipDisplayText(item, 100);
      if (!rawNeedle) continue;
      const hit = options.find((opt) => opt.value === rawNeedle || opt.label === rawNeedle || opt.label === displayNeedle);
      if (hit && !matched.includes(hit.value)) {
        matched.push(hit.value);
      }
    }
  }
  for (const val of optionRecommended || []) {
    if (val && !matched.includes(val)) {
      matched.push(val);
    }
  }
  if (matched.length === 0) return null;
  return type === 'multi' ? matched : matched[0];
}

export async function normalizeQuestionCardInput(args = {}, { knownDrives = [], remoteTimeoutMs = 0 } = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, issues: ['参数必须是对象'] };
  }

  const issues = [];
  const title = clipDisplayText(args.title, 120) || '方案确认';
  const subtitle = clipDisplayText(args.subtitle, 600) || null;
  const rawCardId = clipText(args.cardId, 64);
  const cardId =
    rawCardId && /^[A-Za-z0-9_-]{4,64}$/.test(rawCardId)
      ? rawCardId
      : `qcard_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;

  if (!Array.isArray(args.questions) || args.questions.length < 1 || args.questions.length > MAX_QUESTIONS) {
    issues.push(`questions: 请提供 1-${MAX_QUESTIONS} 个问题`);
    return { ok: false, issues };
  }

  const isSafeQuestionId = (id) =>
    Boolean(id && SAFE_ID_RE.test(id) && id !== '__proto__' && id !== 'prototype' && !(id in Object.prototype));

  const allocateId = createUniqueKeyAllocator(args.questions, 'q', (rawQ) => {
    if (!rawQ || typeof rawQ !== 'object' || Array.isArray(rawQ)) return '';
    const candidate = clipText(rawQ.id, 24);
    return isSafeQuestionId(candidate) ? candidate : '';
  });

  const questions = [];

  args.questions.forEach((rawQ, idx) => {
    const qPath = `questions[${idx}]`;
    if (!rawQ || typeof rawQ !== 'object' || Array.isArray(rawQ)) {
      issues.push(`${qPath}: 问题条目必须是对象`);
      return;
    }

    const { key: id, duplicate } = allocateId(rawQ, idx);
    if (duplicate) {
      issues.push(`${qPath}.id: 问题 ID "${id}" 重复`);
      return;
    }

    const prompt = pickClipDisplayText(300, rawQ.prompt, rawQ.question, rawQ.title, rawQ.text);
    if (!prompt) {
      issues.push(`${qPath}.prompt: 缺少问题内容`);
      return;
    }

    const hasNonEmptyOptions = Array.isArray(rawQ.options) && rawQ.options.length > 0;
    const inferredType = hasNonEmptyOptions ? 'single' : 'text';
    const rawType = typeof rawQ.type === 'string' && rawQ.type.trim() ? rawQ.type.trim().toLowerCase() : inferredType;
    const type = Object.hasOwn(QUESTION_TYPE_ALIASES, rawType) ? QUESTION_TYPE_ALIASES[rawType] : rawType;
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

    const placeholder = clipDisplayText(rawQ.placeholder, 100);
    if (placeholder) question.placeholder = placeholder;

    if (type === 'text') {
      const initialText = clipText(rawQ.recommended, MAX_ANSWER_LEN);
      if (initialText) question.recommended = initialText;
      // Tolerate empty options: [] that LLMs occasionally emit on optional array fields.
      if (rawQ.options !== undefined && rawQ.options !== null && (!Array.isArray(rawQ.options) || rawQ.options.length > 0)) {
        issues.push(`${qPath}.options: text 题型不需要 options`);
      }
    } else {
      const { options, optionRecommended } = normalizeOptions(rawQ.options, qPath, issues);
      question.options = options;
      question.allowCustom = rawQ.allowCustom !== false;
      const rec = matchRecommended(rawQ.recommended, options, type, optionRecommended);
      if (rec !== null) question.recommended = rec;
    }

    questions.push(question);
  });

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  const {
    items: files,
    truncated: filesTruncated,
    omittedCount: filesOmittedCount,
  } = await resolveFileListWithMeta(args.files, {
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
        maxAnswerLen: MAX_ANSWER_LEN,
        maxAttachmentsPerQ: MAX_ATTACHMENTS_PER_Q,
        maxCardAttachments: MAX_CARD_ATTACHMENTS,
      },
      createdAt: Date.now(),
    },
    ...(filesTruncated ? { filesTruncated: true } : {}),
    ...(filesOmittedCount > 0 ? { filesOmittedCount } : {}),
  };
}

function extractRawSelected(raw, obj) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') return [raw];
  if (obj && Array.isArray(obj.selected)) return obj.selected;
  if (obj && typeof obj.selected === 'string') return [obj.selected];
  return [];
}

async function normalizeAnswerSet(
  card,
  rawAnswers,
  rawExtraFiles,
  { knownDrives = [], remoteTimeoutMs = 0 },
  normalizeQuestion
) {
  if (!card || !Array.isArray(card.questions)) {
    return { ok: false, error: '无效的提问卡片定义' };
  }
  const resolveAttachments = (rawList, maxLen) => resolveFileList(rawList, {
    maxLen,
    knownDrives,
    remoteTimeoutMs,
    literalOnly: true,
  });

  const inputMap = rawAnswers && typeof rawAnswers === 'object' ? rawAnswers : {};
  const answers = {};

  for (const q of card.questions) {
    const qId = typeof q?.id === 'string' ? q.id : '';
    const raw = qId && Object.hasOwn(inputMap, qId) ? inputMap[qId] : undefined;
    const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
    const allowFiles = q.type === 'text' || q.allowCustom !== false;
    const files = allowFiles
      ? await resolveAttachments(obj && Array.isArray(obj.files) ? obj.files : [], MAX_ATTACHMENTS_PER_Q)
      : [];
    const result = normalizeQuestion(q, raw, obj, files);
    if (result.error) return { ok: false, error: result.error };
    if (result.answer && qId && qId !== '__proto__' && qId !== 'prototype' && !(qId in Object.prototype)) {
      answers[qId] = result.answer;
    }
  }

  const extraFiles = await resolveAttachments(rawExtraFiles, MAX_CARD_ATTACHMENTS);
  return { ok: true, answers, extraFiles };
}

function extractRawText(raw, obj) {
  return typeof raw === 'string' ? raw : obj ? obj.text : '';
}

function extractSelectedOptions(q, raw, obj, { strict }) {
  const rawSelected = extractRawSelected(raw, obj);
  const validValues = new Set((q.options || []).map((o) => o.value));
  const selected = [];
  for (const v of rawSelected) {
    if (typeof v !== 'string' || !v.trim()) continue;
    if (!validValues.has(v)) {
      if (strict) return { error: `问题「${q.prompt}」包含无效选项：${v}` };
      continue;
    }
    if (!selected.includes(v)) {
      selected.push(v);
      if (!strict && q.type === 'single') break;
    }
  }
  if (strict && q.type === 'single' && selected.length > 1) {
    return { error: `单选题「${q.prompt}」只能选择一项` };
  }
  return { selected };
}

function normalizeSubmittedAnswer(q, raw, obj, files) {
  const requiredError = () => (q.optional ? {} : { error: `请先回答必填问题：${q.prompt}` });

  if (q.type === 'text') {
    const textVal = trimAnswerText(extractRawText(raw, obj));
    if (textVal.length > MAX_ANSWER_LEN) {
      return {
        error: `问题「${q.prompt}」回答过长（${textVal.length}/${MAX_ANSWER_LEN} 字），请精简或改为附带文件`,
      };
    }
    if (!textVal && files.length === 0) return requiredError();
    return { answer: { text: textVal, files } };
  }

  const selRes = extractSelectedOptions(q, raw, obj, { strict: true });
  if (selRes.error) return { error: selRes.error };
  const { selected } = selRes;

  const allowCustom = q.allowCustom !== false;
  const custom = allowCustom && obj ? trimAnswerText(obj.custom) : '';
  const allowedFiles = allowCustom ? files : [];
  if (custom.length > MAX_ANSWER_LEN) {
    return {
      error: `问题「${q.prompt}」自定义输入过长（${custom.length}/${MAX_ANSWER_LEN} 字），请精简或改为附带文件`,
    };
  }

  if (q.type === 'single' && selected.length > 0 && custom) {
    selected.length = 0;
  }

  const hasAnswer = selected.length > 0 || Boolean(custom) || allowedFiles.length > 0;
  if (!hasAnswer) return requiredError();

  return {
    answer: {
      selected,
      custom,
      files: allowedFiles,
    },
  };
}

function normalizeDraftAnswer(q, raw, obj, files) {
  if (q.type === 'text') {
    const rawText = extractRawText(raw, obj);
    const textVal = typeof rawText === 'string' ? rawText.slice(0, MAX_ANSWER_LEN) : '';
    return { answer: { text: textVal, files } };
  }

  const { selected } = extractSelectedOptions(q, raw, obj, { strict: false });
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
  return {
    answer: {
      selected,
      customOpen,
      custom: customOpen ? rawCustom : '',
      files: customOpen ? files : [],
    },
  };
}

export async function validateAndNormalizeAnswers(card, rawAnswers = {}, rawExtraFiles = [], options = {}) {
  return normalizeAnswerSet(card, rawAnswers, rawExtraFiles, options, normalizeSubmittedAnswer);
}

export async function normalizeDraftInput(card, rawAnswers = {}, rawExtraFiles = [], options = {}) {
  const result = await normalizeAnswerSet(card, rawAnswers, rawExtraFiles, options, normalizeDraftAnswer);
  if (!result.ok) return result;
  return {
    ok: true,
    draft: {
      answers: result.answers,
      extraFiles: result.extraFiles,
      updatedAt: Date.now(),
    },
  };
}

const FENCED_CODE_LINE_RE = /(?:^|\r?\n)\s*(?:```|~~~)/;

function hasFencedCodeBlock(text) {
  return typeof text === 'string' && (text.includes('```') || FENCED_CODE_LINE_RE.test(text));
}

export function formatAnswerMessage(
  card,
  answers = {},
  extraFiles = [],
  { isResubmit = false, changedIds = null } = {}
) {
  const indent = (text) => text.replace(/\r\n?|\n/g, '\n     ');
  const formatAnswerText = (text) => {
    if (hasFencedCodeBlock(text)) {
      return `   →\n${text.replace(/\r\n?/g, '\n')}`;
    }
    return `   → ${indent(text)}`;
  };
  const header = isResubmit
    ? `【修改回答 · ${card.title}】（请以本次更新为准）`
    : `【回答 · ${card.title}】`;
  const lines = [header];

  (card.questions || []).forEach((q, idx) => {
    const ans = answers && Object.hasOwn(answers, q.id) ? answers[q.id] : undefined;
    const changed = Boolean(isResubmit && changedIds && typeof changedIds.has === 'function' && changedIds.has(q.id));
    lines.push(changed ? `${idx + 1}. ${q.prompt} (已修改)` : `${idx + 1}. ${q.prompt}`);
    if (!ans) {
      lines.push('   → （跳过）');
      return;
    }

    if (q.type === 'text') {
      lines.push(ans.text ? formatAnswerText(ans.text) : '   → （仅附带文件）');
    } else {
      const parts = [];
      for (const val of ans.selected || []) {
        const opt = (q.options || []).find((o) => o.value === val);
        parts.push(opt ? opt.label : val);
      }
      if (ans.custom) {
        parts.push(`其他：${ans.custom}`);
      }
      lines.push(parts.length > 0 ? formatAnswerText(parts.join('、')) : '   → （仅附带文件）');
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

const PASTED_IMAGE_FILENAME_RE = /^(?:clipboard|pasted)-.*\.png$/i;

function scanPastedImages(imageDir, keepPaths = [], { minAgeMs = 0, nowMs = Date.now() } = {}) {
  if (!imageDir) return [];
  const keepKeys = new Set();
  for (const p of keepPaths || []) {
    if (typeof p === 'string' && p.trim()) keepKeys.add(pathKey(p));
  }
  let entries;
  try {
    entries = fs.readdirSync(imageDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const ent of entries) {
    if (!ent.isFile() || !PASTED_IMAGE_FILENAME_RE.test(ent.name)) continue;
    const full = path.join(imageDir, ent.name);
    try {
      const st = fs.statSync(full);
      const key = pathKey(full);
      const isRecent = minAgeMs > 0 && nowMs - st.mtimeMs < minAgeMs;
      files.push({ full, key, isProtected: keepKeys.has(key) || isRecent, isRecent, mtimeMs: st.mtimeMs, size: st.size });
    } catch {
      // Ignore unreadable file.
    }
  }
  return files;
}

export function inspectPastedImagesCache(imageDir, { keepPaths = [], minAgeMs = 0, nowMs = Date.now() } = {}) {
  const files = scanPastedImages(imageDir, keepPaths, { minAgeMs, nowMs });
  let totalBytes = 0;
  let unreferencedCount = 0;
  let unreferencedBytes = 0;
  for (const f of files) {
    totalBytes += f.size;
    if (!f.isProtected) {
      unreferencedCount += 1;
      unreferencedBytes += f.size;
    }
  }
  return { totalCount: files.length, totalBytes, unreferencedCount, unreferencedBytes };
}

export function prunePastedImages(
  imageDir,
  {
    maxFiles = MAX_PASTED_IMAGES,
    maxAgeMs = MAX_PASTED_IMAGE_AGE_MS,
    minAgeMs = 0,
    keepPaths = [],
    nowMs = Date.now(),
  } = {}
) {
  const files = scanPastedImages(imageDir, keepPaths, { minAgeMs, nowMs });
  if (files.length === 0) return { removed: 0, kept: 0, freedBytes: 0 };

  // Newest first.
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  let removed = 0;
  let kept = 0;
  let freedBytes = 0;
  for (const f of files) {
    const tooOld = maxAgeMs > 0 && nowMs - f.mtimeMs > maxAgeMs;
    const overCap = kept >= maxFiles;
    if (!f.isProtected && (tooOld || overCap)) {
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
  const rawOrder = Array.isArray(parsed.order) ? parsed.order : Object.keys(cards);
  const seen = new Set();
  const dedupedOrder = [];
  for (let i = rawOrder.length - 1; i >= 0; i -= 1) {
    const id = rawOrder[i];
    if (typeof id !== 'string' || id === '__proto__' || !Object.hasOwn(cards, id) || !cards[id] || seen.has(id)) {
      continue;
    }
    seen.add(id);
    dedupedOrder.push(id);
  }
  dedupedOrder.reverse();
  let trimmedOrder = dedupedOrder;
  if (dedupedOrder.length > MAX_STORED_CARDS) {
    let toDrop = dedupedOrder.length - MAX_STORED_CARDS;
    const now = Date.now();
    const afterOrphanPrune = [];
    for (const id of dedupedOrder) {
      const rec = cards[id];
      const isOldOrphan =
        toDrop > 0 &&
        !rec.submission &&
        !rec.draft &&
        now - Number(rec.updatedAt || 0) > ORPHAN_UNANSWERED_AGE_MS;
      if (isOldOrphan) {
        toDrop -= 1;
        continue;
      }
      afterOrphanPrune.push(id);
    }
    trimmedOrder = afterOrphanPrune.slice(-MAX_STORED_CARDS);
  }
  const kept = {};
  for (const id of trimmedOrder) {
    const rec = cards[id];
    if (rec && typeof rec === 'object' && Object.hasOwn(rec, 'editReferencePaths')) {
      const { editReferencePaths: _legacyEditRefs, ...rest } = rec;
      kept[id] = rest;
    } else {
      kept[id] = rec;
    }
  }
  return { order: trimmedOrder, cards: kept };
}

function isStorableCardId(cardId) {
  return Boolean(cardId) && typeof cardId === 'string' && cardId !== '__proto__';
}

function carriedFileFlags(existing, overrides = null) {
  const truncated = Boolean(overrides?.filesTruncated || existing?.filesTruncated);
  const omitted = Number.isInteger(overrides?.filesOmittedCount) && overrides.filesOmittedCount > 0
    ? overrides.filesOmittedCount
    : (Number.isInteger(existing?.filesOmittedCount) && existing.filesOmittedCount > 0
        ? existing.filesOmittedCount
        : 0);
  return {
    ...(truncated ? { filesTruncated: true } : {}),
    ...(omitted > 0 ? { filesOmittedCount: omitted } : {}),
  };
}

export function createQuestionStore(storeFile) {
  const store = createJsonStore({
    filePath: storeFile,
    logTag: 'questions',
    createDefault: () => ({ order: [], cards: {} }),
    sanitize: sanitizeQuestionStore,
  });

  function upsertRecord(cardId, buildRecord) {
    let saved = null;
    store.mutate((draft) => {
      const existing = Object.hasOwn(draft.cards, cardId) ? draft.cards[cardId] : null;
      const record = buildRecord(existing);
      if (!record) return false;
      draft.cards[cardId] = record;
      draft.order = draft.order.filter((id) => id !== cardId);
      draft.order.push(cardId);
      saved = record;
      return true;
    });
    return saved;
  }

  function saveCard(card, { filesTruncated = false, filesOmittedCount = 0 } = {}) {
    if (!card || !isStorableCardId(card.cardId)) return;
    upsertRecord(card.cardId, (existing) => ({
      card,
      submission: existing ? existing.submission : null,
      ...(existing && existing.draft ? { draft: existing.draft } : {}),
      ...carriedFileFlags(existing, { filesTruncated, filesOmittedCount }),
      updatedAt: Date.now(),
    }));
  }

  function getRecord(cardId) {
    if (!isStorableCardId(cardId)) return null;
    const data = store.getData();
    return Object.hasOwn(data.cards, cardId) ? data.cards[cardId] : null;
  }

  function findMatchingRecord(card) {
    // File metadata can change between the original request and reconnect.
    const definition = (c) => JSON.stringify([
      c.title, c.subtitle, c.questions, (c.files || []).map((f) => [pathKey(f.path), f.note]),
    ]);
    const key = definition(card);
    const matches = Object.values(store.getData().cards).filter((r) => r?.card && definition(r.card) === key);
    const unanswered = matches.filter((r) => !r.submission);
    // Input alone identifies a question definition, never someone else's completed answer.
    return unanswered.length === 1 ? unanswered[0] : null;
  }

  function saveSubmission(cardId, cardSnapshot, submission, accept = () => true) {
    if (!isStorableCardId(cardId)) return null;
    return upsertRecord(cardId, (existing) => {
      const card = (existing && existing.card) || cardSnapshot;
      if (!card || !accept(existing?.submission)) return null;
      return {
        card,
        submission,
        ...carriedFileFlags(existing),
        updatedAt: Date.now(),
      };
    });
  }

  function saveDraft(cardId, cardSnapshot, draftPayload) {
    if (!isStorableCardId(cardId)) return null;
    return upsertRecord(cardId, (existing) => {
      const card = (existing && existing.card) || cardSnapshot;
      if (!card || existing?.submission) return null;
      return {
        card,
        submission: null,
        draft: draftPayload || null,
        ...carriedFileFlags(existing),
        updatedAt: Date.now(),
      };
    });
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
