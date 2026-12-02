#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import {
  APP_MIME_TYPE,
  APP_URI,
  INLINE_URI,
  PLUGIN_ROOT,
  QUESTION_URI,
  parseArgs,
  readPluginVersion,
} from './paths.mjs';
import { createStateStore } from './state.mjs';
import { createQuestionStore, prunePastedImages } from './questions.mjs';
import {
  copyFilesToSystemClipboard,
  copyTextToSystemClipboard,
  disposeActivePickers,
  getCachedWindowsDrives,
  getWindowsDrivesFast,
  makeImageThumb,
  moveToRecycleBin,
  openFolderInSystemExplorer,
  openTerminalInDir,
  openWithDefaultApp,
  pickLocalFiles,
  readFilesFromSystemClipboard,
  renderPdfPage,
  revealInSystemExplorer,
  winShell,
} from './shell.mjs';
import { createBrowserService } from './fs-browse.mjs';
import { createMediaServer, resolveMediaResourceCsp } from './media-server.mjs';
import { TOOLS, createToolHandler } from './tools/index.mjs';
import { errorResult } from './tools/common.mjs';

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

const stateStore = createStateStore(STATE_FILE);
const questionStore = createQuestionStore(QUESTION_STORE_FILE);

try {
  prunePastedImages(PASTED_IMAGES_DIR, { keepPaths: questionStore.getReferencedFilePaths() });
} catch {
  // Non-fatal startup hygiene.
}

const browserService = createBrowserService({
  stateStore,
  getDrives: getWindowsDrivesFast,
  getCachedDrives: getCachedWindowsDrives,
});

// Lazy-started on first audio/video Quick Look preview; binds no port at startup.
const mediaServer = createMediaServer();

const handleToolCall = createToolHandler({
  stateStore,
  questionStore,
  pastedImagesDir: PASTED_IMAGES_DIR,
  mediaServer,
  shell: {
    warmUp: () => winShell.warmUp(),
    revealInSystemExplorer,
    openFolderInSystemExplorer,
    openWithDefaultApp,
    openTerminalInDir,
    copyFilesToSystemClipboard,
    copyTextToSystemClipboard,
    readFilesFromSystemClipboard,
    pickLocalFiles,
    makeImageThumb,
    renderPdfPage,
    moveToRecycleBin,
    getDrives: getWindowsDrivesFast,
    getCachedDrives: getCachedWindowsDrives,
  },
  browserService,
});

const RESOURCE_CATALOG = [
  {
    uri: APP_URI,
    name: '文件浏览器界面',
    description: 'Antigravity 侧边栏文件浏览器，双击文件定位显示、右键菜单快捷操作与侧栏预览',
    mimeType: APP_MIME_TYPE,
    envVar: 'WIN_EXPLORER_APP_HTML',
    distFile: 'app.html',
    prefersBorder: false,
  },
  {
    uri: INLINE_URI,
    name: '消息内嵌文件卡片',
    description: '在对话消息流中直接展示文件列表，双击定位、右键菜单操作与侧栏预览',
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
];

const RESOURCE_MAP = new Map(RESOURCE_CATALOG.map((r) => [r.uri, r]));

const resourceHtmlCache = new Map();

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

function sendResponse(id, result) {
  writeJsonLine({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  writeJsonLine({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  // Notifications have no id and expect no response.
  if (id === undefined || id === null) {
    if (method === 'notifications/initialized') {
      winShell.warmUp();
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
      winShell.warmUp();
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
      const result = await handleToolCall(toolName, toolArgs);
      sendResponse(id, result);
      return;
    }

    if (method === 'resources/list') {
      const currentOrigin = mediaServer.getOrigin();
      sendResponse(id, {
        resources: RESOURCE_CATALOG.map((r) => ({
          uri: r.uri,
          name: r.name,
          description: r.description,
          mimeType: r.mimeType,
          _meta: {
            ui: {
              prefersBorder: r.prefersBorder,
              ...(r.uri === APP_URI && currentOrigin ? { csp: { resourceDomains: [currentOrigin] } } : {}),
            },
          },
        })),
      });
      return;
    }

    if (method === 'resources/read') {
      const uri = params?.uri;
      const resource = RESOURCE_MAP.get(uri);
      if (!resource) {
        sendError(id, -32602, `Resource not found: ${uri}`);
        return;
      }
      let appCsp = null;
      if (resource.uri === APP_URI) {
        appCsp = await resolveMediaResourceCsp(mediaServer, (err) => {
          process.stderr.write(
            `[win-explorer] media server failed to start; falling back without stream CSP: ${
              err instanceof Error ? err.message : String(err)
            }\n`
          );
        });
      }
      sendResponse(id, {
        contents: [
          {
            uri,
            mimeType: APP_MIME_TYPE,
            text: readResourceHtml(resource),
            _meta: {
              ui: {
                prefersBorder: resource.prefersBorder,
                ...(appCsp ? { csp: appCsp } : {}),
              },
            },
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
  disposeActivePickers();
  mediaServer.close();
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
