#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import {
  APP_MIME_TYPE,
  APP_URI,
  CARD_URI,
  INLINE_URI,
  PLUGIN_ROOT,
  QUESTION_URI,
  parseArgs,
  readPluginVersion,
} from './paths.mjs';
import { createStateStore } from './state.mjs';
import { PASTED_IMAGE_RECENT_GRACE_MS, createQuestionStore, prunePastedImages } from './questions.mjs';
import {
  captureScreenClip,
  compareTwoFiles,
  copyFilesToSystemClipboard,
  copyImageToSystemClipboard,
  copyTextToSystemClipboard,
  createZipArchive,
  detectFastSearchTools,
  disposeActivePickers,
  findLockingProcesses,
  formatLockingProcessesHint,
  getCachedWindowsDrives,
  getClipboardHistory,
  getWindowsDrivesFast,
  isCloudPlaceholder,
  listDirectoryFast,
  makeImageThumb,
  makeShellThumb,
  moveToRecycleBin,
  ocrImageFile,
  openFolderInSystemExplorer,
  openInExternalEditor,
  openTerminalInDir,
  openWithDefaultApp,
  pickLocalFiles,
  readFilesFromSystemClipboard,
  resolveLnkTarget,
  revealInSystemExplorer,
  runFastFileSearch,
  showFileProperties,
  transferFiles,
  winShell,
  winThumbWorker,
} from './shell.mjs';
import { createBrowserService } from './fs-browse.mjs';
import { RESOURCE_TEMPLATES, createResourceLinkStore } from './resource-links.mjs';
import { TOOLS, createToolHandler } from './tools/index.mjs';
import { errorResult } from './tools/common.mjs';

if (process.platform !== 'win32') {
  process.stderr.write('[win-explorer] Windows (win32) only\n');
  process.exit(1);
}

const SERVER_INFO = {
  name: 'win-explorer',
  version: readPluginVersion(),
};

const { dataDir: DATA_DIR } = parseArgs(process.argv.slice(2));
const STATE_FILE = DATA_DIR ? path.join(DATA_DIR, 'state.json') : null;
const QUESTION_STORE_FILE = DATA_DIR ? path.join(DATA_DIR, 'question-answers.json') : null;
const PASTED_IMAGES_DIR = DATA_DIR
  ? path.join(DATA_DIR, 'pasted-images')
  : path.join(os.tmpdir(), 'win-explorer-pasted');

const nativeCacheDir = DATA_DIR ? path.join(DATA_DIR, 'cache') : null;
winShell.setCacheDir(nativeCacheDir);
winThumbWorker.setCacheDir(nativeCacheDir);

const stateStore = createStateStore(STATE_FILE);
const questionStore = createQuestionStore(QUESTION_STORE_FILE);

try {
  prunePastedImages(PASTED_IMAGES_DIR, {
    keepPaths: questionStore.getReferencedFilePaths(),
    minAgeMs: PASTED_IMAGE_RECENT_GRACE_MS,
  });
} catch {
  // Non-fatal startup hygiene.
}

const browserService = createBrowserService({
  stateStore,
  getDrives: getWindowsDrivesFast,
  getCachedDrives: getCachedWindowsDrives,
  listDirectoryFast,
  runFastFileSearch,
});

const resourceLinkStore = createResourceLinkStore();

const shellApi = {
  warmUp: () => winShell.warmUp(),
  revealInSystemExplorer,
  openFolderInSystemExplorer,
  openWithDefaultApp,
  openTerminalInDir,
  copyFilesToSystemClipboard,
  copyImageToSystemClipboard,
  copyTextToSystemClipboard,
  readFilesFromSystemClipboard,
  pickLocalFiles,
  makeImageThumb,
  makeShellThumb,
  listDirectoryFast,
  isCloudPlaceholder,
  moveToRecycleBin,
  transferFiles,
  showFileProperties,
  createZipArchive,
  findLockingProcesses,
  formatLockingProcessesHint,
  resolveLnkTarget,
  ocrImageFile,
  captureScreenClip,
  getClipboardHistory,
  detectFastSearchTools,
  runFastFileSearch,
  openInExternalEditor,
  compareTwoFiles,
  getDrives: getWindowsDrivesFast,
  getCachedDrives: getCachedWindowsDrives,
};

const handleToolCall = createToolHandler({
  stateStore,
  questionStore,
  pastedImagesDir: PASTED_IMAGES_DIR,
  shell: shellApi,
  browserService,
  resourceLinkStore,
});

const RESOURCE_CATALOG = [
  {
    uri: APP_URI,
    name: '文件浏览器界面',
    description: 'Antigravity 侧边栏/全局文件浏览器，支持盘符/WSL2 浏览、宽屏双栏预览、缩略图网格、Quick Look 与 IFileOperation 文件管理',
    mimeType: APP_MIME_TYPE,
    envVar: 'WIN_EXPLORER_APP_HTML',
    distFile: 'app.html',
    prefersBorder: false,
  },
  {
    uri: INLINE_URI,
    name: '消息内嵌文件卡片',
    description: '在对话消息流中直接展示文件与 Git 改动列表，支持行内 Diff/暂存、目录分组、双击定位、右键菜单与批量复制',
    mimeType: APP_MIME_TYPE,
    envVar: 'WIN_EXPLORER_INLINE_HTML',
    distFile: 'inline.html',
    prefersBorder: true,
  },
  {
    uri: QUESTION_URI,
    name: '消息内嵌提问卡片',
    description: '非阻塞交互式提问卡片，支持单/多选、文本输入、Ctrl+V 粘贴本地文件/截图、参考文件预览与原位已答回执',
    mimeType: APP_MIME_TYPE,
    envVar: 'WIN_EXPLORER_QUESTION_HTML',
    distFile: 'question.html',
    prefersBorder: true,
  },
  {
    uri: CARD_URI,
    name: '消息内嵌声明式卡片',
    description: '轻量声明式展示与微交互卡片，支持网格、标签页、指标卡、对比表、条形图、滑块/开关/分段/待办与安全公式联动',
    mimeType: APP_MIME_TYPE,
    envVar: 'WIN_EXPLORER_CARD_HTML',
    distFile: 'card.html',
    prefersBorder: true,
  },
];

const RESOURCE_MAP = new Map(RESOURCE_CATALOG.map((r) => [r.uri, r]));
const APP_RESOURCE_CSP = { resourceDomains: ['https://www.gstatic.com'] };

const resourceHtmlCache = new Map();

function buildResourceMeta(resource, csp = null) {
  return {
    ui: {
      prefersBorder: resource.prefersBorder,
      ...(csp ? { csp } : {}),
    },
  };
}

function readResourceHtml(resource) {
  const overridePath = process.env[resource.envVar];
  if (overridePath) {
    return fs.readFileSync(overridePath, 'utf8');
  }
  const htmlPath = path.join(PLUGIN_ROOT, 'dist', resource.distFile);
  const stat = fs.statSync(htmlPath);
  const cached = resourceHtmlCache.get(htmlPath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.text;
  }
  const text = fs.readFileSync(htmlPath, 'utf8');
  resourceHtmlCache.set(htmlPath, { mtimeMs: stat.mtimeMs, size: stat.size, text });
  return text;
}

let stdoutNeedsDrain = false;
process.stdout.on('drain', () => {
  stdoutNeedsDrain = false;
});

function writeJsonLine(obj) {
  if (process.stdout.destroyed || !process.stdout.writable) return;
  try {
    if (!process.stdout.write(`${JSON.stringify(obj)}\n`)) {
      stdoutNeedsDrain = true;
    }
  } catch {
    // Ignore write failure on closing pipe.
  }
}

const OUTBOUND_SOFT_LIMIT_BYTES = 850 * 1024;
const OUTBOUND_HARD_LIMIT_BYTES = 950 * 1024;
const MIN_TRIMMABLE_BYTES = 4096;
const PAYLOAD_TOO_LARGE_ERROR =
  '返回载荷超过 Antigravity 1 MiB 上限，请缩小范围或用默认程序查看';

function measureJsonRpcResponseBytes(id, result) {
  return Buffer.byteLength(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`, 'utf8');
}

function stripThumbDataUrls(node) {
  let stripped = false;
  if (Array.isArray(node)) {
    for (const item of node) {
      if (stripThumbDataUrls(item)) stripped = true;
    }
    return stripped;
  }
  if (!node || typeof node !== 'object') return false;
  if (Object.prototype.hasOwnProperty.call(node, 'thumbDataUrl')) {
    delete node.thumbDataUrl;
    stripped = true;
  }
  for (const val of Object.values(node)) {
    if (val && typeof val === 'object') {
      if (stripThumbDataUrls(val)) stripped = true;
    }
  }
  return stripped;
}

function computeBaseOmittedCount(owner, originalLen) {
  if (Number.isInteger(owner.omittedCount) && owner.omittedCount > 0) {
    return owner.omittedCount;
  }
  if (Number.isInteger(owner.totalCount) && owner.totalCount > originalLen) {
    return owner.totalCount - originalLen;
  }
  if (Number.isInteger(owner.totalEntries) && owner.totalEntries > originalLen) {
    return owner.totalEntries - originalLen;
  }
  return 0;
}

function applyArrayTrimMeta(owner, key, baseOmitted, removedCount, hasMoreProp) {
  owner.truncated = true;
  owner.omittedCount = baseOmitted + removedCount;
  if (key === 'rows' && hasMoreProp) {
    owner.hasMore = true;
  }
}

function trimArrayFieldToFit(id, cloned, owner, key, targetBytes) {
  if (!owner || typeof owner !== 'object' || !Array.isArray(owner[key]) || owner[key].length === 0) {
    return false;
  }
  const currentBytes = measureJsonRpcResponseBytes(id, cloned);
  if (currentBytes <= targetBytes) return true;

  const originalArr = owner[key];
  const hadTruncated = Object.prototype.hasOwnProperty.call(owner, 'truncated');
  const prevTruncated = owner.truncated;
  const hadOmitted = Object.prototype.hasOwnProperty.call(owner, 'omittedCount');
  const prevOmitted = owner.omittedCount;
  const hasMoreProp = Object.prototype.hasOwnProperty.call(owner, 'hasMore');
  const prevHasMore = owner.hasMore;
  const baseOmitted = computeBaseOmittedCount(owner, originalArr.length);

  const restore = () => {
    owner[key] = originalArr;
    if (hadTruncated) owner.truncated = prevTruncated;
    else delete owner.truncated;
    if (hadOmitted) owner.omittedCount = prevOmitted;
    else delete owner.omittedCount;
    if (hasMoreProp) owner.hasMore = prevHasMore;
  };

  owner[key] = [];
  applyArrayTrimMeta(owner, key, baseOmitted, originalArr.length, hasMoreProp);
  const bytesAtZero = measureJsonRpcResponseBytes(id, cloned);
  if (bytesAtZero > targetBytes) {
    if (currentBytes - bytesAtZero < MIN_TRIMMABLE_BYTES) restore();
    return false;
  }

  let lo = 0;
  let hi = originalArr.length - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    owner[key] = originalArr.slice(0, mid);
    applyArrayTrimMeta(owner, key, baseOmitted, originalArr.length - mid, hasMoreProp);
    if (measureJsonRpcResponseBytes(id, cloned) <= targetBytes) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  owner[key] = originalArr.slice(0, best);
  applyArrayTrimMeta(owner, key, baseOmitted, originalArr.length - best, hasMoreProp);
  return true;
}

function countSectionLines(section) {
  if (!section || !Array.isArray(section.hunks)) return 0;
  let total = 0;
  for (const hunk of section.hunks) {
    if (hunk && Array.isArray(hunk.lines)) total += hunk.lines.length;
  }
  return total;
}

function sliceDiffSections(originalSections, keepLines) {
  let remaining = keepLines;
  let totalDropped = 0;
  const nextSections = originalSections.map((section) => {
    if (!section || typeof section !== 'object' || !Array.isArray(section.hunks)) {
      return section;
    }
    const sectionTotal = countSectionLines(section);
    if (sectionTotal === 0) return { ...section };
    const nextHunks = [];
    let keptInSection = 0;
    for (const hunk of section.hunks) {
      if (!hunk || !Array.isArray(hunk.lines)) continue;
      if (remaining <= 0) break;
      if (hunk.lines.length <= remaining) {
        nextHunks.push(hunk);
        keptInSection += hunk.lines.length;
        remaining -= hunk.lines.length;
      } else {
        nextHunks.push({ ...hunk, lines: hunk.lines.slice(0, remaining) });
        keptInSection += remaining;
        remaining = 0;
        break;
      }
    }
    const droppedInSection = sectionTotal - keptInSection;
    totalDropped += droppedInSection;
    if (droppedInSection <= 0) {
      return { ...section, hunks: nextHunks };
    }
    const prevOmitted =
      Number.isInteger(section.omittedCount) && section.omittedCount > 0 ? section.omittedCount : 0;
    return {
      ...section,
      hunks: nextHunks,
      lineCount: keptInSection,
      truncated: true,
      omittedCount: prevOmitted + droppedInSection,
    };
  });
  return { nextSections, totalDropped };
}

function trimDiffSectionsToFit(id, cloned, owner, targetBytes) {
  if (!owner || typeof owner !== 'object' || !Array.isArray(owner.sections) || owner.sections.length === 0) {
    return false;
  }
  const currentBytes = measureJsonRpcResponseBytes(id, cloned);
  if (currentBytes <= targetBytes) return true;

  const originalSections = owner.sections;
  const totalLines = originalSections.reduce((sum, s) => sum + countSectionLines(s), 0);
  if (totalLines === 0) return false;

  const hadTruncated = Object.prototype.hasOwnProperty.call(owner, 'truncated');
  const prevTruncated = owner.truncated;
  const hadOmitted = Object.prototype.hasOwnProperty.call(owner, 'omittedCount');
  const prevOmitted = owner.omittedCount;
  const baseOmitted = Number.isInteger(prevOmitted) && prevOmitted > 0 ? prevOmitted : 0;

  const restore = () => {
    owner.sections = originalSections;
    if (hadTruncated) owner.truncated = prevTruncated;
    else delete owner.truncated;
    if (hadOmitted) owner.omittedCount = prevOmitted;
    else delete owner.omittedCount;
  };

  const applyKeep = (keep) => {
    const { nextSections, totalDropped } = sliceDiffSections(originalSections, keep);
    owner.sections = nextSections;
    owner.truncated = true;
    owner.omittedCount = baseOmitted + totalDropped;
  };

  applyKeep(0);
  const bytesAtZero = measureJsonRpcResponseBytes(id, cloned);
  if (bytesAtZero > targetBytes) {
    if (currentBytes - bytesAtZero < MIN_TRIMMABLE_BYTES) restore();
    return false;
  }

  let lo = 0;
  let hi = totalLines - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    applyKeep(mid);
    if (measureJsonRpcResponseBytes(id, cloned) <= targetBytes) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  applyKeep(best);
  return true;
}

function safeSliceString(str, maxChars) {
  if (maxChars <= 0) return '';
  if (maxChars >= str.length) return str;
  let cut = maxChars;
  const code = str.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    cut -= 1;
  }
  return str.slice(0, cut);
}

function trimStringFieldToFit(id, cloned, owner, key, targetBytes, { markMetaOn = owner, suffix = '' } = {}) {
  if (!owner || typeof owner !== 'object' || typeof owner[key] !== 'string') return false;
  const originalStr = owner[key];
  if (Buffer.byteLength(originalStr, 'utf8') < MIN_TRIMMABLE_BYTES) return false;
  const currentBytes = measureJsonRpcResponseBytes(id, cloned);
  if (currentBytes <= targetBytes) return true;

  const metaTarget = markMetaOn && typeof markMetaOn === 'object' ? markMetaOn : null;
  const hadTruncated = metaTarget ? Object.prototype.hasOwnProperty.call(metaTarget, 'truncated') : false;
  const prevTruncated = metaTarget ? metaTarget.truncated : undefined;
  const hasTextTruncated = metaTarget ? Object.prototype.hasOwnProperty.call(metaTarget, 'textTruncated') : false;
  const prevTextTruncated = metaTarget ? metaTarget.textTruncated : undefined;
  const hasNextCursor = Object.prototype.hasOwnProperty.call(owner, 'nextCursor');
  const prevNextCursor = owner.nextCursor;
  const hasLineCount = Object.prototype.hasOwnProperty.call(owner, 'lineCount');
  const prevLineCount = owner.lineCount;

  const restore = () => {
    owner[key] = originalStr;
    if (metaTarget) {
      if (hadTruncated) metaTarget.truncated = prevTruncated;
      else delete metaTarget.truncated;
      if (hasTextTruncated) metaTarget.textTruncated = prevTextTruncated;
    }
    if (hasNextCursor) owner.nextCursor = prevNextCursor;
    if (hasLineCount) owner.lineCount = prevLineCount;
  };

  const applyLen = (len) => {
    const sliced = safeSliceString(originalStr, len);
    owner[key] = suffix && len > 0 ? `${sliced}${suffix}` : sliced;
    if (metaTarget) {
      metaTarget.truncated = true;
      if (hasTextTruncated) metaTarget.textTruncated = true;
    }
    if (hasNextCursor) owner.nextCursor = null;
    if (hasLineCount) owner.lineCount = owner[key] ? owner[key].split(/\r?\n/).length : 0;
  };

  applyLen(0);
  const bytesAtZero = measureJsonRpcResponseBytes(id, cloned);
  if (bytesAtZero > targetBytes) {
    if (currentBytes - bytesAtZero < MIN_TRIMMABLE_BYTES) restore();
    return false;
  }

  let lo = 0;
  let hi = originalStr.length - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    applyLen(mid);
    if (measureJsonRpcResponseBytes(id, cloned) <= targetBytes) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  applyLen(best);
  return true;
}

function guardOutboundToolResult(id, result) {
  let rawLine;
  try {
    rawLine = `${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`;
  } catch {
    return errorResult(PAYLOAD_TOO_LARGE_ERROR);
  }
  const initialBytes = Buffer.byteLength(rawLine, 'utf8');
  if (initialBytes <= OUTBOUND_SOFT_LIMIT_BYTES) {
    return result;
  }

  const cloned = JSON.parse(rawLine).result;
  if (!cloned || typeof cloned !== 'object') {
    return initialBytes <= OUTBOUND_HARD_LIMIT_BYTES ? result : errorResult(PAYLOAD_TOO_LARGE_ERROR);
  }

  const sc = cloned.structuredContent && typeof cloned.structuredContent === 'object'
    ? cloned.structuredContent
    : null;

  // Stage 1: Strip secondary thumbDataUrl thumbnails while preserving primary dataUrl/dataBase64.
  if (sc) {
    stripThumbDataUrls(sc);
    if (measureJsonRpcResponseBytes(id, cloned) <= OUTBOUND_SOFT_LIMIT_BYTES) {
      return cloned;
    }

    // Stage 2: Trim pageable lists and long text/diff fields deterministically.
    const arrayTargets = [
      [sc.listing, 'entries'],
      [sc.artifacts, 'items'],
      [sc, 'items'],
      [sc, 'entries'],
      [sc, 'rows'],
    ];
    for (const [owner, key] of arrayTargets) {
      if (trimArrayFieldToFit(id, cloned, owner, key, OUTBOUND_SOFT_LIMIT_BYTES)) {
        return cloned;
      }
    }

    if (trimDiffSectionsToFit(id, cloned, sc, OUTBOUND_SOFT_LIMIT_BYTES)) {
      return cloned;
    }
    if (sc.diff && typeof sc.diff === 'object' && trimDiffSectionsToFit(id, cloned, sc.diff, OUTBOUND_SOFT_LIMIT_BYTES)) {
      return cloned;
    }

    const stringTargets = [
      [sc.preview, 'text'],
      [sc.diff && typeof sc.diff === 'object' ? sc.diff : null, 'text'],
      [sc, 'diff'],
      [sc, 'text'],
      [sc, 'formattedText'],
      [sc.submission, 'formattedText'],
    ];
    for (const [owner, key] of stringTargets) {
      if (trimStringFieldToFit(id, cloned, owner, key, OUTBOUND_SOFT_LIMIT_BYTES)) {
        return cloned;
      }
    }
  }

  if (Array.isArray(cloned.content)) {
    for (const block of cloned.content) {
      if (block && block.type === 'text' && typeof block.text === 'string') {
        if (
          trimStringFieldToFit(id, cloned, block, 'text', OUTBOUND_SOFT_LIMIT_BYTES, {
            markMetaOn: sc,
            suffix: '\n…（内容已截断）',
          })
        ) {
          return cloned;
        }
      }
    }
  }

  // Stage 3: Never slice indivisible binary/Base64 fields (dataUrl/dataBase64); fail clearly above 950 KiB.
  if (measureJsonRpcResponseBytes(id, cloned) > OUTBOUND_HARD_LIMIT_BYTES) {
    return errorResult(PAYLOAD_TOO_LARGE_ERROR);
  }
  return cloned;
}

function sendResponse(id, result) {
  writeJsonLine({ jsonrpc: '2.0', id, result });
}

function sendToolCallResponse(id, result) {
  sendResponse(id, guardOutboundToolResult(id, result));
}

function sendError(id, code, message) {
  writeJsonLine({ jsonrpc: '2.0', id, error: { code, message } });
}

const inFlightRequests = new Map();

function abortAllInFlightRequests(reason) {
  for (const controller of inFlightRequests.values()) {
    try {
      if (!controller.signal.aborted) {
        controller.abort(reason);
      }
    } catch {
      // Ignore abort listener failures during shutdown.
    }
  }
  inFlightRequests.clear();
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  // Notifications have no id and expect no response.
  if (id === undefined || id === null) {
    if (method === 'notifications/cancelled') {
      const requestId = params?.requestId;
      if (requestId !== undefined && requestId !== null) {
        const controller = inFlightRequests.get(String(requestId));
        if (controller && !controller.signal.aborted) {
          controller.abort(params?.reason ? new Error(String(params.reason)) : undefined);
        }
      }
    }
    return;
  }

  try {
    if (method === 'initialize') {
      const protocolVersion = params?.protocolVersion || '2025-03-26';
      sendResponse(id, {
        protocolVersion,
        capabilities: {
          tools: {},
          resources: {},
        },
        serverInfo: SERVER_INFO,
      });
      return;
    }

    if (method === 'ping') {
      sendResponse(id, {});
      return;
    }

    if (method === 'tools/list') {
      sendResponse(id, { tools: TOOLS });
      return;
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      const reqKey = String(id);
      const controller = new AbortController();
      inFlightRequests.set(reqKey, controller);
      try {
        const result = await handleToolCall(toolName, toolArgs, { signal: controller.signal });
        if (controller.signal.aborted) return;
        sendToolCallResponse(id, result);
      } catch (err) {
        if (controller.signal.aborted) return;
        sendToolCallResponse(id, errorResult(err instanceof Error ? err.message : String(err)));
      } finally {
        if (inFlightRequests.get(reqKey) === controller) {
          inFlightRequests.delete(reqKey);
        }
      }
      return;
    }

    if (method === 'resources/list') {
      sendResponse(id, {
        resources: RESOURCE_CATALOG.map((r) => ({
          uri: r.uri,
          name: r.name,
          description: r.description,
          mimeType: r.mimeType,
          _meta: buildResourceMeta(r, r.uri === APP_URI ? APP_RESOURCE_CSP : null),
        })),
      });
      return;
    }

    if (method === 'resources/templates/list') {
      sendResponse(id, {
        resourceTemplates: RESOURCE_TEMPLATES,
      });
      return;
    }

    if (method === 'resources/read') {
      const uri = params?.uri;
      const resource = RESOURCE_MAP.get(uri);
      if (!resource) {
        if (resourceLinkStore.isDynamicUri(uri)) {
          const dynamicRes = await resourceLinkStore.readDynamicResource(uri, { shell: shellApi });
          if (!dynamicRes.ok) {
            sendError(id, dynamicRes.code || -32602, dynamicRes.error || `Resource not found: ${uri}`);
            return;
          }
          sendResponse(id, { contents: dynamicRes.contents });
          return;
        }
        sendError(id, -32602, `Resource not found: ${uri}`);
        return;
      }
      sendResponse(id, {
        contents: [
          {
            uri,
            mimeType: APP_MIME_TYPE,
            text: readResourceHtml(resource),
            _meta: buildResourceMeta(resource, resource.uri === APP_URI ? APP_RESOURCE_CSP : null),
          },
        ],
      });
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    if (method === 'tools/call') {
      sendResponse(id, errorResult(err instanceof Error ? err.message : String(err)));
      return;
    }
    sendError(id, -32603, err instanceof Error ? err.message : String(err));
  }
}

let shuttingDown = false;
let flushScheduled = false;
let eofReceived = false;
let inFlightCount = 0;

function cleanup() {
  abortAllInFlightRequests(new Error('MCP server shutting down'));
  disposeActivePickers();
  winThumbWorker.dispose();
  winShell.dispose();
}

function exitCleanly(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  cleanup();
  process.exit(code);
}

function maybeExitAfterDrain() {
  if (!eofReceived || inFlightCount > 0 || shuttingDown) return;
  const needsFlush = !process.stdout.destroyed && process.stdout.writable && (
    stdoutNeedsDrain || process.stdout.writableLength > 0
  );
  if (!needsFlush) {
    exitCleanly(0);
    return;
  }
  if (flushScheduled) return;
  flushScheduled = true;
  const done = () => {
    clearTimeout(flushTimer);
    exitCleanly(0);
  };
  const flushTimer = setTimeout(done, 1500);
  flushTimer.unref?.();
  process.stdout.once('drain', done);
  process.stdout.once('close', done);
  process.stdout.once('error', done);
}

process.on('exit', cleanup);
process.on('SIGINT', () => exitCleanly(0));
process.on('SIGTERM', () => exitCleanly(0));
process.stdout.on('error', (err) => {
  if (err && err.code === 'EPIPE') {
    exitCleanly(0);
  }
});

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on('close', () => {
  eofReceived = true;
  if (inFlightCount === 0) {
    maybeExitAfterDrain();
    return;
  }
  const drainTimer = setTimeout(() => exitCleanly(0), 5000);
  drainTimer.unref?.();
});

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    process.stderr.write(`Invalid JSON-RPC input: ${err}\n`);
    return;
  }
  inFlightCount += 1;
  handleMessage(parsed)
    .catch((err) => {
      process.stderr.write(`Unhandled MCP message error: ${err instanceof Error ? err.stack : String(err)}\n`);
    })
    .finally(() => {
      inFlightCount -= 1;
      maybeExitAfterDrain();
    });
});
