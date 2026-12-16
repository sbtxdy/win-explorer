import { randomUUID } from 'node:crypto';
import { isImageExt, readImagePreviewDataUrl } from '../file-preview.mjs';
import { isRemoteOrNetworkPath } from '../fs-browse.mjs';
import { QUESTION_URI, parsePathReferenceLexical, pathExistsAsync, pathKey } from '../paths.mjs';
import {
  MAX_CARD_ATTACHMENTS,
  PASTED_IMAGE_RECENT_GRACE_MS,
  formatAnswerMessage,
  getSessionPastedImages,
  normalizeDraftInput,
  normalizeQuestionCardInput,
  prunePastedImages,
  resolveFileListWithMeta,
  trackSessionPastedImage,
  validateAndNormalizeAnswers,
} from '../questions.mjs';
import {
  REMOTE_PROBE_TIMEOUT_MS,
  errorResult,
  formatMissingNotice,
  requireExistingFile,
  resolveDrivesForPaths,
  resolveKnownDrives,
} from './common.mjs';

const EXPLICIT_LOCAL_PATH_RE = /^(?:["']?)(?:[a-zA-Z]:[\\/]|file:\/\/|\/[a-zA-Z](?:\/|$)|\/mnt\/[a-zA-Z](?:\/|$)|~[\\/]|\\\\wsl(?:\.localhost|\$)[\\/]|\/\/wsl(?:\.localhost|\$)[\\/])/i;

function isParsedPathRemote(parsed, knownDrives) {
  return (
    isRemoteOrNetworkPath(parsed.literal, knownDrives, { allowWsl: true }) ||
    Boolean(parsed.stripped && isRemoteOrNetworkPath(parsed.stripped, knownDrives, { allowWsl: true }))
  );
}

function parseExplicitTextPaths(rawText, maxLen = MAX_CARD_ATTACHMENTS) {
  if (typeof rawText !== 'string' || !rawText.trim()) return [];
  const lines = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0 || lines.length > maxLen) return [];
  const candidates = [];
  for (const line of lines) {
    if (!EXPLICIT_LOCAL_PATH_RE.test(line)) return [];
    const parsed = parsePathReferenceLexical(line);
    if (!parsed.literal || isParsedPathRemote(parsed)) return [];
    candidates.push(parsed);
  }
  return candidates;
}

async function extractExistingTextPaths(candidates, knownDrives = []) {
  if (!candidates.length) return [];
  const targets = [];
  for (const parsed of candidates) {
    if (isParsedPathRemote(parsed, knownDrives)) return [];
    if (!parsed.stripped) {
      if (!(await pathExistsAsync(parsed.literal))) return [];
      targets.push(parsed.literal);
    } else if (!parsed.uriFragment && (await pathExistsAsync(parsed.literal))) {
      targets.push(parsed.literal);
    } else if (await pathExistsAsync(parsed.stripped)) {
      targets.push(parsed.stripped);
    } else {
      return [];
    }
  }
  return targets;
}

async function normalizeCardWithDrives(cardArgs, shell) {
  const refCandidates = [cardArgs.baseDir, ...(Array.isArray(cardArgs.files) ? cardArgs.files : [])];
  const knownDrives = await resolveDrivesForPaths(refCandidates, shell);
  return normalizeQuestionCardInput(cardArgs, {
    knownDrives,
    remoteTimeoutMs: REMOTE_PROBE_TIMEOUT_MS,
  });
}

async function handleAskCard(args, { shell, questionStore }) {
  const parsed = await normalizeCardWithDrives(args, shell);
  if (!parsed.ok) {
    return errorResult(`提问卡片参数校验失败：\n- ${parsed.issues.join('\n- ')}`);
  }
  try {
    questionStore?.saveCard(parsed.card, {
      filesTruncated: parsed.filesTruncated,
      filesOmittedCount: parsed.filesOmittedCount,
    });
  } catch (err) {
    process.stderr.write(`[win-explorer:question] Failed to persist card: ${err.message}\n`);
  }
  const missingFiles = parsed.card.files.filter((f) => !f.exists);
  const filesTruncatedNotice = parsed.filesOmittedCount > 0
    ? `（参考文件已达 20 项上限，另省略 ${parsed.filesOmittedCount} 项）`
    : parsed.filesTruncated
      ? '（参考文件过多已截断，仅保留前 20 项去重结果）'
      : '';
  const missingNotice = formatMissingNotice(missingFiles, '参考路径');
  const refHint = parsed.card.files.length > 0 ? `，附 ${parsed.card.files.length} 个参考文件` : '';
  return {
    content: [
      {
        type: 'text',
        text: `已在消息中展示提问卡片（${parsed.card.title}，共 ${parsed.card.questions.length} 题${refHint}）。${filesTruncatedNotice}${missingNotice}请仅回复极短一句收口如“请在上方卡片作答。”，勿留空触发宿主报错，亦勿复述选项；若触发 enter_plan_mode 切回计划模式直接收口，末尾按原参数补调一次。`,
      },
    ],
    structuredContent: {
      card: parsed.card,
      submission: null,
      ...(parsed.filesTruncated ? { filesTruncated: true } : {}),
      ...(parsed.filesOmittedCount > 0 ? { filesOmittedCount: parsed.filesOmittedCount } : {}),
    },
  };
}

export async function handleGetQuestionState(args, { questionStore, shell } = {}) {
  let record = questionStore?.getRecord(args.cardId) || null;
  let parsed = null;
  if (args.cardInput && !args.cardId) {
    parsed = await normalizeCardWithDrives(args.cardInput, shell);
    if (!parsed.ok) return errorResult(parsed.issues.join('\n'));
    record = questionStore?.findMatchingRecord(parsed.card);
  }
  if (args.cardInput && !record) return errorResult('未能确定对应的提问卡片，正在等待原始回执');
  const filesTruncated = Boolean(record?.filesTruncated || parsed?.filesTruncated);
  const filesOmittedCount = Number.isInteger(record?.filesOmittedCount) && record.filesOmittedCount > 0
    ? record.filesOmittedCount
    : (Number.isInteger(parsed?.filesOmittedCount) && parsed.filesOmittedCount > 0 ? parsed.filesOmittedCount : 0);
  return {
    content: [{ type: 'text', text: record?.submission ? '已有作答记录' : '待作答' }],
    structuredContent: {
      ...(args.cardInput && record ? { card: record.card } : {}),
      ...(args.cardInput && record && filesTruncated ? { filesTruncated: true } : {}),
      ...(args.cardInput && record && filesOmittedCount > 0 ? { filesOmittedCount } : {}),
      submission: record?.submission || null,
      draft: record?.submission ? null : (record?.draft || null),
    },
  };
}

const DELIVERY_CHANNELS = new Set(['message', 'context', 'clipboard', 'failed']);
const DELIVERY_LEASE_MS = 90_000;

function resolveAttachmentDrives(answers, extraFiles, shell) {
  const paths = [];
  if (answers && typeof answers === 'object') {
    for (const val of Object.values(answers)) {
      if (val && typeof val === 'object' && Array.isArray(val.files)) {
        paths.push(...val.files);
      }
    }
  }
  if (Array.isArray(extraFiles)) paths.push(...extraFiles);
  return resolveDrivesForPaths(paths, shell);
}

function normalizeAnswerForDiff(ans) {
  if (!ans || typeof ans !== 'object') return null;
  const selected = Array.isArray(ans.selected) ? ans.selected.map((v) => String(v)) : [];
  const custom = typeof ans.custom === 'string' ? ans.custom : '';
  const text = typeof ans.text === 'string' ? ans.text : '';
  const files = Array.isArray(ans.files)
    ? ans.files.map((f) => pathKey(typeof f === 'string' ? f : (f?.path || ''))).filter(Boolean)
    : [];
  return { selected, custom, text, files };
}

function sameStringSet(a, b) {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size !== setB.size) return false;
  for (const v of setA) {
    if (!setB.has(v)) return false;
  }
  return true;
}

function computeChangedQuestionIds(card, prevAnswers, nextAnswers) {
  const changedIds = new Set();
  const prevMap = prevAnswers && typeof prevAnswers === 'object' ? prevAnswers : {};
  const nextMap = nextAnswers && typeof nextAnswers === 'object' ? nextAnswers : {};
  for (const q of card?.questions || []) {
    const qId = typeof q?.id === 'string' ? q.id : '';
    if (!qId) continue;
    const prevNorm = normalizeAnswerForDiff(Object.hasOwn(prevMap, qId) ? prevMap[qId] : null);
    const nextNorm = normalizeAnswerForDiff(Object.hasOwn(nextMap, qId) ? nextMap[qId] : null);
    if (!prevNorm && !nextNorm) continue;
    if (
      !prevNorm ||
      !nextNorm ||
      prevNorm.custom !== nextNorm.custom ||
      prevNorm.text !== nextNorm.text ||
      !sameStringSet(prevNorm.selected, nextNorm.selected) ||
      !sameStringSet(prevNorm.files, nextNorm.files)
    ) {
      changedIds.add(qId);
    }
  }
  return changedIds;
}

function collectSubmissionResourceLinks(resourceLinkStore, submission) {
  if (!resourceLinkStore || !submission) return [];
  const links = [];
  const seen = new Set();
  const addList = (files) => {
    for (const f of files || []) {
      if (links.length >= 15) return;
      if (!f || typeof f !== 'object' || !f.path || f.isDirectory || f.exists === false || f.isBrokenLink) continue;
      const key = pathKey(f.path);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const link = resourceLinkStore.registerFile({ path: f.path, name: f.name || '', location: f.location || null });
      if (link) links.push(link);
    }
  };
  if (submission.answers && typeof submission.answers === 'object') {
    for (const ans of Object.values(submission.answers)) {
      if (ans && Array.isArray(ans.files)) addList(ans.files);
    }
  }
  addList(submission.extraFiles);
  return links;
}

function submissionResult(submission, alreadySubmitted = false, resourceLinks = []) {
  return {
    content: [{ type: 'text', text: alreadySubmitted ? '该卡片已有回答记录' : '回答已处理' }],
    structuredContent: {
      ok: true,
      alreadySubmitted,
      submission,
      formattedText: submission.formattedText,
      ...(resourceLinks.length > 0 ? { resourceLinks } : {}),
    },
  };
}

export async function handleSubmitQuestionAnswer(args, { questionStore, shell, resourceLinkStore } = {}) {
  const record = questionStore?.getRecord(args.cardId);
  const card = record?.card || args.cardSnapshot;
  if (!card || card.cardId !== args.cardId) {
    return errorResult('未找到对应的提问卡片定义，请重试或直接回复');
  }

  const previous = record?.submission;
  if (args.phase === 'commit') {
    if (!previous?.deliveryId || previous.deliveryId !== args.deliveryId) {
      return errorResult('这次投递已被更新，请重新读取卡片');
    }
    if (!DELIVERY_CHANNELS.has(args.deliveredVia)) return errorResult('无效的投递渠道');
    if (previous.deliveredVia !== 'pending') {
      return previous.deliveredVia === args.deliveredVia
        ? submissionResult(previous) : errorResult('这次投递已有其他渠道的回执');
    }
    const resolvedIntent =
      args.deliveryIntent === 'attach' || args.deliveryIntent === 'send'
        ? args.deliveryIntent
        : (previous.deliveryIntent === 'attach' || previous.deliveryIntent === 'send'
            ? previous.deliveryIntent
            : undefined);
    const submission = {
      ...previous,
      deliveredVia: args.deliveredVia,
      messageUnconfirmed: Boolean(args.messageUnconfirmed),
      ...(resolvedIntent ? { deliveryIntent: resolvedIntent } : {}),
      submittedAt: Date.now(),
    };
    const saved = questionStore.saveSubmission(args.cardId, card, submission,
      (current) => current?.deliveryId === previous.deliveryId && current.deliveredVia === 'pending');
    return saved ? submissionResult(submission) : errorResult('卡片回执已更新，请重新读取');
  }

  if (args.phase !== 'prepare') {
    return errorResult('无效的提交阶段，仅支持 prepare 或 commit');
  }
  if (previous) {
    const busy = previous.deliveredVia === 'pending' && Date.now() - previous.submittedAt < DELIVERY_LEASE_MS;
    const staleEdit = args.previousDeliveryId !== previous.deliveryId;
    if (!args.allowOverwrite || busy || staleEdit) return submissionResult(previous, true);
  }
  const knownDrives = await resolveAttachmentDrives(args.answers, args.extraFiles, shell);
  const validated = await validateAndNormalizeAnswers(card, args.answers, args.extraFiles, {
    knownDrives,
    remoteTimeoutMs: REMOTE_PROBE_TIMEOUT_MS,
  });
  if (!validated.ok) return errorResult(validated.error);

  const hadPriorDelivery = Boolean(
    previous && (previous.deliveredVia !== 'failed' || previous.hadPriorDelivery === true || previous.isResubmit === true)
  );
  const retryingResubmit = Boolean(
    previous && !args.isResubmit && previous.deliveredVia !== 'message' && previous.isResubmit === true
  );
  const isResubmit = Boolean((args.isResubmit && hadPriorDelivery) || retryingResubmit);
  const baselineAnswers = isResubmit
    ? ((retryingResubmit || previous.deliveredVia === 'failed') && previous.baselineAnswers
        ? previous.baselineAnswers
        : previous.answers)
    : null;
  const changedIds = retryingResubmit
    ? new Set(Array.isArray(previous.changedIds) ? previous.changedIds : [])
    : (isResubmit ? computeChangedQuestionIds(card, baselineAnswers, validated.answers) : null);
  const formattedText = isResubmit
    ? formatAnswerMessage(card, validated.answers, validated.extraFiles, { isResubmit: true, changedIds })
    : formatAnswerMessage(card, validated.answers, validated.extraFiles);

  const prepareIntent =
    args.deliveryIntent === 'attach' || args.deliveryIntent === 'send'
      ? args.deliveryIntent
      : undefined;
  const submission = {
    answers: validated.answers,
    extraFiles: validated.extraFiles,
    formattedText,
    deliveryId: randomUUID(),
    deliveredVia: 'pending',
    ...(prepareIntent ? { deliveryIntent: prepareIntent } : {}),
    submittedAt: Date.now(),
    ...(hadPriorDelivery ? { hadPriorDelivery: true } : {}),
    ...(isResubmit ? { isResubmit: true, changedIds: [...changedIds], baselineAnswers } : {}),
  };
  const saved = questionStore?.saveSubmission(args.cardId, card, submission, (current) =>
    current?.deliveryId === previous?.deliveryId && current?.submittedAt === previous?.submittedAt);
  if (!saved) return errorResult('回答记录已更新或存储不可用，请重新读取卡片');
  const resourceLinks = collectSubmissionResourceLinks(resourceLinkStore, submission);
  return submissionResult(submission, false, resourceLinks);
}

async function attachImageThumb(item, options) {
  try {
    const thumb = await readImagePreviewDataUrl(item.path, { maxDim: 160, prefetchedMeta: item, ...options });
    if (thumb.ok && thumb.dataUrl) item.thumbDataUrl = thumb.dataUrl;
  } catch {
    // Non-fatal thumbnail generation error.
  }
}

async function handleReadClipboardFiles(args, { shell, questionStore, pastedImagesDir }) {
  const preferText = Boolean(args && args.preferText);
  const raw = typeof shell.readFilesFromSystemClipboard === 'function'
    ? await shell.readFilesFromSystemClipboard(pastedImagesDir || '', ...(preferText ? [{ preferText: true }] : []))
    : { kind: 'empty', paths: [], text: '', truncated: false };
  let kind = raw.kind || 'empty';
  let resolved = { items: [], truncated: false, omittedCount: 0 };
  const rawPaths = Array.isArray(raw.paths) ? raw.paths : [];
  if (rawPaths.length > 0) {
    const knownDrives = kind !== 'image' ? await resolveDrivesForPaths(rawPaths, shell) : [];
    resolved = await resolveFileListWithMeta(rawPaths, {
      maxLen: MAX_CARD_ATTACHMENTS,
      knownDrives,
      remoteTimeoutMs: kind === 'image' ? 0 : REMOTE_PROBE_TIMEOUT_MS,
      literalOnly: true,
    });
  } else if (args && args.parseTextPaths && kind === 'text' && raw.text) {
    const candidateTargets = parseExplicitTextPaths(raw.text, MAX_CARD_ATTACHMENTS);
    if (candidateTargets.length > 0) {
      const textPaths = await extractExistingTextPaths(candidateTargets, await resolveKnownDrives(shell));
      if (textPaths.length > 0) {
        resolved = await resolveFileListWithMeta(textPaths, {
          maxLen: MAX_CARD_ATTACHMENTS,
          literalOnly: true,
        });
        if (resolved.items.length > 0) kind = 'text_paths';
      }
    }
  }
  const { items, truncated: listTruncated, omittedCount } = resolved;

  if (kind === 'image' && items.length > 0 && items[0].exists) {
    await attachImageThumb(items[0], { shell });
  }

  if (kind === 'image' && pastedImagesDir) {
    for (const it of items) {
      if (it?.path) trackSessionPastedImage(it.path);
    }
    const keepPaths = [
      ...(questionStore?.getReferencedFilePaths?.() || []),
      ...getSessionPastedImages(),
      ...items.map((it) => it.path),
    ];
    prunePastedImages(pastedImagesDir, { keepPaths, minAgeMs: PASTED_IMAGE_RECENT_GRACE_MS });
  }

  const sourceTruncated = Boolean(raw.truncated);
  const truncated = sourceTruncated || listTruncated;

  return {
    content: [{ type: 'text', text: items.length > 0 ? `读取到 ${items.length} 个剪贴板文件` : '剪贴板中无文件' }],
    structuredContent: {
      kind,
      items,
      text: raw.text || '',
      truncated,
      ...(omittedCount > 0 ? { omittedCount } : {}),
      ...(sourceTruncated && items.length > 0 ? { truncatedBySource: true } : {}),
    },
  };
}

async function handleSaveQuestionDraft(args, { questionStore, shell } = {}) {
  const cardId = typeof args.cardId === 'string' ? args.cardId.trim() : '';
  if (!cardId) return errorResult('缺少提问卡片 ID');
  const record = questionStore?.getRecord?.(cardId);
  if (record?.submission) {
    return {
      content: [{ type: 'text', text: '卡片已提交，跳过草稿保存' }],
      structuredContent: { ok: true, skipped: true },
    };
  }
  if (!record?.card && !args.cardSnapshot) {
    return {
      content: [{ type: 'text', text: '未找到对应的提问卡片定义' }],
      structuredContent: { ok: false, saved: false, cardMissing: true },
    };
  }
  const card = record?.card || args.cardSnapshot;
  if (!card || card.cardId !== cardId) {
    return errorResult('未找到对应的提问卡片定义');
  }
  const knownDrives = await resolveAttachmentDrives(args.answers, args.extraFiles, shell);
  const normalized = await normalizeDraftInput(card, args.answers, args.extraFiles, {
    knownDrives,
    remoteTimeoutMs: REMOTE_PROBE_TIMEOUT_MS,
  });
  if (!normalized.ok) return errorResult(normalized.error);
  const saved = questionStore?.saveDraft?.(cardId, card, normalized.draft);
  return {
    content: [{ type: 'text', text: saved ? '草稿已暂存' : '跳过草稿暂存' }],
    structuredContent: {
      ok: true,
      saved: Boolean(saved),
      updatedAt: normalized.draft.updatedAt,
    },
  };
}

async function handleGetImagePreview(args, { shell } = {}) {
  const check = await requireExistingFile(args.path, {
    shell,
    notFoundPrefix: '图片文件不存在',
    remoteTimeoutMs: REMOTE_PROBE_TIMEOUT_MS,
    allowDirectory: true,
  });
  if (!check.ok) return check.error;
  const maxDim = Number.isFinite(args.maxDim) ? args.maxDim : 160;
  const preview = await readImagePreviewDataUrl(check.targetPath, {
    maxDim,
    shell,
    knownDrives: check.knownDrives,
    remoteTimeoutMs: REMOTE_PROBE_TIMEOUT_MS,
    prefetchedMeta: check.meta,
  });
  if (!preview.ok) {
    return errorResult(preview.error || '无法生成图片预览');
  }
  return {
    content: [{ type: 'text', text: '已生成图片预览' }],
    structuredContent: {
      ok: true,
      path: check.targetPath,
      ...preview,
    },
  };
}

async function handlePickLocalFiles(args, { shell, signal } = {}) {
  if (!shell || typeof shell.pickLocalFiles !== 'function') {
    return errorResult('当前环境不支持原生文件选择弹窗');
  }
  const res = await shell.pickLocalFiles({
    multiple: args.multiple !== false,
    ...(signal ? { signal } : {}),
  });
  if (signal?.aborted) {
    return {
      content: [{ type: 'text', text: '已取消文件选择' }],
      structuredContent: { cancelled: true, items: [] },
    };
  }
  const rawPaths = !res?.cancelled && Array.isArray(res?.paths) ? res.paths : [];
  if (res?.cancelled || rawPaths.length === 0) {
    return {
      content: [{ type: 'text', text: '已取消文件选择' }],
      structuredContent: { cancelled: true, items: [] },
    };
  }
  const knownDrives = await resolveDrivesForPaths(rawPaths, shell);
  const { items, truncated, omittedCount } = await resolveFileListWithMeta(rawPaths, {
    maxLen: MAX_CARD_ATTACHMENTS,
    knownDrives,
    remoteTimeoutMs: REMOTE_PROBE_TIMEOUT_MS,
    literalOnly: true,
  });
  let thumbCount = 0;
  for (const item of items) {
    if (thumbCount >= 6) break;
    if (item.exists && !item.isDirectory && isImageExt(item.ext)) {
      if (isRemoteOrNetworkPath(item.path, knownDrives, { allowWsl: true })) continue;
      thumbCount += 1;
      await attachImageThumb(item, { shell, knownDrives, isRemote: false });
    }
  }
  return {
    content: [{ type: 'text', text: `已选择 ${items.length} 个本地文件` }],
    structuredContent: {
      cancelled: false,
      items,
      truncated,
      ...(omittedCount > 0 ? { omittedCount } : {}),
    },
  };
}

async function handleCaptureScreenClip(args, { shell, questionStore, pastedImagesDir, signal } = {}) {
  if (!shell || typeof shell.captureScreenClip !== 'function') {
    return errorResult('当前环境不支持系统截图捕获');
  }
  const rawTimeout = Number(args?.timeoutMs);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
    ? Math.max(100, Math.min(180000, Math.trunc(rawTimeout)))
    : 45000;
  let res;
  try {
    res = await shell.captureScreenClip(pastedImagesDir || '', {
      timeoutMs,
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    return errorResult(err instanceof Error ? err.message : String(err || '截图捕获失败'));
  }
  if (signal?.aborted || !res || !res.ok || res.cancelled || res.timedOut || !res.path) {
    const timedOut = !signal?.aborted && Boolean(res?.timedOut);
    return {
      content: [{ type: 'text', text: timedOut ? '等待截图超时，未捕获到新截图' : '已取消或超时未捕获截图' }],
      structuredContent: {
        ok: false,
        cancelled: true,
        ...(timedOut ? { timedOut: true } : {}),
        items: [],
      },
    };
  }
  const resolved = await resolveFileListWithMeta([res.path], {
    maxLen: 1,
    literalOnly: true,
  });
  const items = resolved.items;
  const savedPath = items[0]?.path || res.path;
  if (items.length > 0 && items[0].exists) {
    await attachImageThumb(items[0], { shell });
  }
  trackSessionPastedImage(savedPath);
  if (pastedImagesDir) {
    const keepPaths = [
      ...(questionStore?.getReferencedFilePaths?.() || []),
      ...getSessionPastedImages(),
      savedPath,
    ];
    prunePastedImages(pastedImagesDir, { keepPaths, minAgeMs: PASTED_IMAGE_RECENT_GRACE_MS });
  }
  return {
    content: [{ type: 'text', text: '已捕获屏幕截图' }],
    structuredContent: {
      ok: true,
      kind: 'image',
      path: savedPath,
      paths: [savedPath],
      items,
      ...(items[0]?.thumbDataUrl ? { thumbDataUrl: items[0].thumbDataUrl } : {}),
      ...(Number.isFinite(res.width) ? { width: res.width } : {}),
      ...(Number.isFinite(res.height) ? { height: res.height } : {}),
    },
  };
}

async function handleGetClipboardHistory(args, { shell, questionStore, pastedImagesDir } = {}) {
  if (!shell || typeof shell.getClipboardHistory !== 'function') {
    return errorResult('当前环境不支持读取 Windows 剪贴板历史');
  }
  const rawLimit = Number(args?.limit);
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(25, Math.trunc(rawLimit)))
    : 12;
  const materializeId = typeof args?.materializeId === 'string' && args.materializeId.trim()
    ? args.materializeId.trim()
    : undefined;
  let res;
  try {
    res = await shell.getClipboardHistory({
      limit,
      saveDir: pastedImagesDir || '',
      ...(materializeId !== undefined ? { materializeId } : {}),
    });
  } catch (err) {
    return errorResult(err instanceof Error ? err.message : String(err || '读取剪贴板历史失败'));
  }
  const enabled = Boolean(res?.enabled);
  const items = Array.isArray(res?.items) ? res.items : [];
  let materialized = res?.materialized && typeof res.materialized === 'object'
    ? { ...res.materialized }
    : null;
  if (materialized?.kind === 'image' && typeof materialized.path === 'string' && materialized.path.trim()) {
    const resolved = await resolveFileListWithMeta([materialized.path], {
      maxLen: 1,
      literalOnly: true,
    });
    const item = resolved.items[0] || null;
    const savedPath = item?.path || materialized.path;
    trackSessionPastedImage(savedPath);
    if (item && item.exists) {
      await attachImageThumb(item, { shell });
      materialized.path = savedPath;
      if (item.thumbDataUrl) materialized.thumbDataUrl = item.thumbDataUrl;
      materialized.item = item;
    } else {
      const thumbTarget = { path: savedPath };
      await attachImageThumb(thumbTarget, { shell });
      if (thumbTarget.thumbDataUrl) materialized.thumbDataUrl = thumbTarget.thumbDataUrl;
    }
    if (pastedImagesDir) {
      const keepPaths = [
        ...(questionStore?.getReferencedFilePaths?.() || []),
        ...getSessionPastedImages(),
        savedPath,
      ];
      prunePastedImages(pastedImagesDir, { keepPaths, minAgeMs: PASTED_IMAGE_RECENT_GRACE_MS });
    }
  }
  return {
    content: [
      {
        type: 'text',
        text: materialized
          ? '已读取剪贴板历史条目'
          : enabled
            ? `已读取 ${items.length} 条剪贴板历史`
            : 'Windows 剪贴板历史未开启',
      },
    ],
    structuredContent: {
      ok: true,
      enabled,
      items,
      materialized,
    },
  };
}

export const QUESTION_TOOLS = [
  {
    schema: {
      name: 'ask_card',
      title: '消息内嵌提问卡片',
      description: '在当前调用位置渲染非阻塞交互提问卡片（1-8 题单/多选/文本、推荐项、参考文件预览、Ctrl+V 粘贴）。须在同一条回复先简述背景再调用，禁止空正文提前调用。',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '卡片标题' },
          subtitle: { type: 'string', description: '可选背景说明' },
          questions: {
            type: 'array',
            description: '1-8 个问题（single/multi/text）',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: '可选题号 ID（默认 q1..q8）' },
                prompt: { type: 'string', description: '问题内容' },
                type: { type: 'string', enum: ['single', 'multi', 'text'], description: '默认：有 options 为 single，否则 text' },
                options: {
                  type: 'array',
                  description: '2-12 个选项',
                  items: {
                    type: 'object',
                    properties: {
                      value: { type: 'string' },
                      label: { type: 'string' },
                      hint: { type: 'string' },
                      recommended: { type: 'boolean', description: '设为推荐项' },
                    },
                    required: ['label'],
                  },
                },
                recommended: {
                  type: 'string',
                  description: '推荐选项值/文案，或 text 的预填文本',
                },
                optional: { type: 'boolean', description: '是否选填' },
                allowCustom: { type: 'boolean', description: '选择题是否含「其他」输入（默认 true）' },
                placeholder: { type: 'string', description: '输入框占位文案' },
              },
              required: ['prompt'],
            },
          },
          files: {
            type: 'array',
            description: '可选顶部参考文件',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string' },
                line: { type: 'integer', description: '起始行号' },
                note: { type: 'string' },
                gitBase: { type: 'string', description: '可选 git 比较基准，点击参考文件可查看差异' },
              },
              required: ['path'],
            },
          },
          baseDir: { type: 'string', description: '解析 files 相对路径的基准目录' },
        },
        required: ['questions'],
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: QUESTION_URI } },
    },
    handler: handleAskCard,
  },
  {
    schema: {
      name: 'get_question_state',
      title: '读取提问卡片作答状态',
      description: '供提问卡片前端查询已提交回执与未提交草稿状态。',
      inputSchema: {
        type: 'object',
        properties: { cardId: { type: 'string' }, cardInput: { type: 'object' } },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleGetQuestionState,
  },
  {
    schema: {
      name: 'submit_question_answer',
      title: '校验并保存提问卡片回答',
      description: '供提问卡片前端校验回答、格式化回执文本并持久化已答状态。',
      inputSchema: {
        type: 'object',
        properties: {
          cardId: { type: 'string' },
          answers: { type: 'object' },
          extraFiles: { type: 'array', items: { type: 'string' } },
          phase: { type: 'string', enum: ['prepare', 'commit'] },
          deliveryId: { type: 'string' },
          previousDeliveryId: { type: 'string' },
          deliveredVia: { type: 'string', enum: ['message', 'context', 'clipboard', 'failed'] },
          deliveryIntent: { type: 'string', enum: ['send', 'attach'] },
          messageUnconfirmed: { type: 'boolean' },
          allowOverwrite: { type: 'boolean' },
          isResubmit: { type: 'boolean', description: '是否为修改重填提交' },
          cardSnapshot: { type: 'object' },
        },
        required: ['cardId', 'phase'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleSubmitQuestionAnswer,
  },
  {
    schema: {
      name: 'read_clipboard_files',
      title: '读取系统剪贴板文件或截图',
      description: '供提问卡片前端在用户 Ctrl+V 时读取 Windows 剪贴板文件路径（CF_HDROP）或保存截图。',
      inputSchema: {
        type: 'object',
        properties: {
          parseTextPaths: {
            type: 'boolean',
            description: '可选：剪贴板为纯文本时尝试解析现存本地文件路径',
          },
          preferText: {
            type: 'boolean',
            description: '可选：同时包含文本与预览图时优先返回纯文本（用于文本框粘贴）',
          },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleReadClipboardFiles,
  },
  {
    schema: {
      name: 'save_question_draft',
      title: '暂存提问卡片未提交草稿',
      description: '供提问卡片前端防抖自动保存未提交的作答草稿与附件列表。',
      inputSchema: {
        type: 'object',
        properties: {
          cardId: { type: 'string' },
          answers: { type: 'object' },
          extraFiles: { type: 'array', items: { type: 'string' } },
          cardSnapshot: { type: 'object' },
        },
        required: ['cardId'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleSaveQuestionDraft,
  },
  {
    schema: {
      name: 'get_image_preview',
      title: '获取图片缩略图或放大预览',
      description: '供前端按需读取本地图片或截图的 data URL 缩略图与放大图。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          maxDim: { type: 'integer' },
        },
        required: ['path'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleGetImagePreview,
  },
  {
    schema: {
      name: 'pick_local_files',
      title: '原生弹窗选择本地文件',
      description: '启动独立 STA 进程打开 Windows OpenFileDialog 供用户多选本地文件。',
      inputSchema: {
        type: 'object',
        properties: {
          multiple: { type: 'boolean' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handlePickLocalFiles,
  },
  {
    schema: {
      name: 'capture_screen_clip',
      title: '捕获屏幕截图',
      description: '唤起 Windows 屏幕截图工具并等待新截图落盘后返回图片附件信息。',
      inputSchema: {
        type: 'object',
        properties: {
          timeoutMs: { type: 'integer', description: '可选：等待截图超时毫秒数' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleCaptureScreenClip,
  },
  {
    schema: {
      name: 'get_clipboard_history',
      title: '读取 Windows 剪贴板历史',
      description: '读取 Windows 系统剪贴板历史列表，或按 ID 将历史图片条目落盘为本地文件。',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer', description: '可选：最多返回条数（1-25，默认 12）' },
          materializeId: { type: 'string', description: '可选：指定要落盘提取的历史条目 ID' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    handler: handleGetClipboardHistory,
  },
];
