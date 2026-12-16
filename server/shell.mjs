import fs from 'node:fs';
import os from 'node:os';
import { win32 as path } from 'node:path';
import readline from 'node:readline';
import { execFile, spawn } from 'node:child_process';
import { SERVER_DIR, isDirectoryPathAsync } from './paths.mjs';

const WIN_HELPER_SCRIPT = path.join(SERVER_DIR, 'win-shell-helper.ps1');

const FRIENDLY_WIN32_HINTS = [
  { pattern: /(?:0x80070020|0x80070021|0x80270025|0x80270026|0x80270027|0x80270028|\bcode\s+(?:32|33))\b/i, hint: '（文件正被其他程序占用）' },
  { pattern: /(?:0x80070005|0x80270021|0x80270022|0x80270002|\bcode\s+5)\b/i, hint: '（权限不足或拒绝访问）' },
  { pattern: /(?:0x80070002|0x80070003|0x80270023|0x80270024|\bcode\s+[23])\b/i, hint: '（文件或路径不存在）' },
  { pattern: /(?:0x800704c7|0x80270000|\bcode\s+1223)\b/i, hint: '（操作已由用户取消）' },
  { pattern: /(?:\bcode\s+(?:1155|31)|0x80070483)\b/i, hint: '（未找到关联的默认打开程序）' },
];

export function appendFriendlyWin32Hint(message) {
  if (typeof message !== 'string' || !message) return message;
  for (const { pattern, hint } of FRIENDLY_WIN32_HINTS) {
    if (pattern.test(message)) {
      return message.includes(hint) ? message : `${message}${hint}`;
    }
  }
  return message;
}

function logShellWarn(msg) {
  process.stderr.write(`[win-explorer:shell] ${msg}\n`);
}

export function encodeAsciiJsonLine(obj) {
  return JSON.stringify(obj).replace(/[\u007f-\uffff]/g, (ch) =>
    `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
}

function parseHelperJsonLine(trimmed) {
  if (trimmed.startsWith('{')) {
    return JSON.parse(trimmed);
  }
  return JSON.parse(Buffer.from(trimmed, 'base64').toString('utf8'));
}

function normalizeCacheDir(dir) {
  if (typeof dir !== 'string') return null;
  const trimmed = dir.trim();
  return trimmed ? trimmed : null;
}

export class WinShellWorker {
  constructor(scriptPath = WIN_HELPER_SCRIPT, options = {}) {
    if (scriptPath && typeof scriptPath === 'object') {
      options = scriptPath;
      scriptPath = WIN_HELPER_SCRIPT;
    }
    this.scriptPath = scriptPath || WIN_HELPER_SCRIPT;
    this.spawnImpl = options.spawnImpl || spawn;
    this.command = options.command || 'powershell.exe';
    this.apartment = options.apartment === 'MTA' ? 'MTA' : 'STA';
    this.extraArgs = Array.isArray(options.extraArgs) ? [...options.extraArgs] : [];
    this.idleTimeoutMs = Number.isFinite(Number(options.idleTimeoutMs)) && Number(options.idleTimeoutMs) > 0
      ? Math.trunc(Number(options.idleTimeoutMs))
      : 0;
    if (options.args) {
      this.args = options.args;
    } else {
      const psArgs = [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        this.apartment === 'MTA' ? '-MTA' : '-STA',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        this.scriptPath,
        ...this.extraArgs,
      ];
      if (this.idleTimeoutMs > 0 && !psArgs.some((arg) => String(arg).toLowerCase() === '-idletimeoutms')) {
        // Give the PowerShell self-exit a 5s safety margin so Node's idle recycle
        // cleanly retires idle workers before PS can exit out from under a new send().
        psArgs.push('-IdleTimeoutMs', String(this.idleTimeoutMs + 5000));
      }
      this.args = psArgs;
    }
    this.readyTimeoutMs = options.readyTimeoutMs || 15000;
    this.onReady = typeof options.onReady === 'function' ? options.onReady : null;
    this.cacheDir = normalizeCacheDir(options.cacheDir);
    this.proc = null;
    this.rlOut = null;
    this.readyTimer = null;
    this.idleTimer = null;
    this.readyPromise = null;
    this.isReady = false;
    this.disposed = false;
    this.nextId = 1;
    this.pending = new Map();
    // Serialize sends on the JS side so a short-timeout request queued behind
    // a slower STA operation does not prematurely time out and recycle the worker.
    this.sendQueue = Promise.resolve();
    this.activeSendCount = 0;
  }

  clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  scheduleIdleTimer() {
    this.clearIdleTimer();
    if (this.idleTimeoutMs <= 0 || this.disposed || this.isBusy || !this.proc || this.proc.killed) {
      return;
    }
    const timer = setTimeout(() => {
      if (this.idleTimer === timer) this.idleTimer = null;
      if (this.disposed || this.isBusy || !this.proc || this.proc.killed) return;
      this.recycle('Win32 Shell helper idle timeout', { graceful: true });
    }, this.idleTimeoutMs);
    timer.unref?.();
    this.idleTimer = timer;
  }

  get isBusy() {
    return this.activeSendCount > 0 || this.pending.size > 0;
  }

  setCacheDir(dir) {
    this.cacheDir = normalizeCacheDir(dir);
  }

  ensureStarted() {
    if (this.disposed) {
      return Promise.reject(new Error('Win32 Shell helper disposed'));
    }
    if (this.proc && !this.proc.killed && this.readyPromise) {
      return this.readyPromise;
    }

    this.isReady = false;
    this.readyPromise = new Promise((resolve, reject) => {
      const env = {
        ...process.env,
        WIN_EXPLORER_PARENT_PID: String(process.pid),
      };
      if (this.cacheDir) {
        env.WIN_EXPLORER_CACHE_DIR = this.cacheDir;
      } else {
        delete env.WIN_EXPLORER_CACHE_DIR;
      }
      const child = this.spawnImpl(
        this.command,
        this.args,
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          env,
        }
      );

      this.proc = child;
      let readyResolved = false;
      let stderrBuf = '';

      const readyTimer = setTimeout(() => {
        if (this.readyTimer === readyTimer) this.readyTimer = null;
        if (!readyResolved) {
          readyResolved = true;
          if (this.proc === child) {
            this.recycle('Win32 Shell helper startup timed out');
          }
          reject(new Error('Win32 Shell helper startup timed out'));
        }
      }, this.readyTimeoutMs);
      this.readyTimer = readyTimer;

      // Prevent unhandled EPIPE errors on stdin from crashing the MCP server.
      child.stdin.on('error', () => {
        // Exit handler rejects pending requests cleanly.
      });

      child.stderr.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf8');
        if (stderrBuf.length > 2000) stderrBuf = stderrBuf.slice(-2000);
      });

      const rlOut = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      this.rlOut = rlOut;

      rlOut.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg;
        try {
          msg = parseHelperJsonLine(trimmed);
        } catch {
          return;
        }

        if (msg.ready && !readyResolved) {
          readyResolved = true;
          clearTimeout(readyTimer);
          if (this.readyTimer === readyTimer) this.readyTimer = null;
          if (this.proc === child) {
            this.isReady = true;
            if (this.onReady) this.onReady();
            this.scheduleIdleTimer();
          }
          resolve();
          return;
        }

        if (this.proc !== child) return;

        if (msg.id !== undefined && msg.id !== null) {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            clearTimeout(entry.timer);
            if (msg.ok) entry.resolve(msg);
            else {
              const helperErr = new Error(appendFriendlyWin32Hint(msg.error || 'Win32 Shell helper error'));
              helperErr.fromHelper = true;
              entry.reject(helperErr);
            }
          }
        }
      });

      const handleExit = (errOrCode) => {
        clearTimeout(readyTimer);
        if (this.readyTimer === readyTimer) this.readyTimer = null;
        try {
          rlOut.close();
        } catch {
          // Ignore close errors.
        }
        const detail = stderrBuf.trim()
          ? `Win32 Shell helper exited (${errOrCode}): ${stderrBuf.trim()}`
          : `Win32 Shell helper exited (${errOrCode})`;
        if (!readyResolved) {
          readyResolved = true;
          reject(new Error(detail));
        }
        // Only clear pending requests if this child is still the active worker;
        // a stale disposed child exiting late must never clobber a replacement worker.
        if (this.proc === child) {
          this.clearIdleTimer();
          this.rejectAllPending(detail);
          this.proc = null;
          this.rlOut = null;
          this.readyPromise = null;
          this.isReady = false;
        }
      };

      child.on('error', (err) => handleExit(err.message));
      child.on('exit', (code, signal) => handleExit(signal || code));
    });

    return this.readyPromise;
  }

  async dispatchOne(action, payloadObj, timeoutMs) {
    if (this.disposed) {
      throw new Error('Win32 Shell helper disposed');
    }
    this.clearIdleTimer();
    await this.ensureStarted();
    const proc = this.proc;
    if (this.disposed || !proc || proc.killed || !proc.stdin || proc.stdin.destroyed) {
      if (!this.disposed) this.recycle(`Win32 Shell helper is not writable (${action})`);
      throw new Error(
        this.disposed ? 'Win32 Shell helper disposed' : `Win32 Shell helper is not writable (${action})`
      );
    }

    const id = this.nextId++;
    const body = typeof payloadObj === 'string'
      ? { id, action, path: payloadObj }
      : { id, action, ...payloadObj };
    const encoded = encodeAsciiJsonLine(body);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // Recycle wedged STA PowerShell worker so subsequent requests recover cleanly.
        this.recycle(`Win32 Shell helper request timed out (${action})`);
        const timeoutErr = new Error(`Win32 Shell helper request timed out (${action})`);
        timeoutErr.timedOut = true;
        reject(timeoutErr);
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      try {
        proc.stdin.write(`${encoded}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        this.recycle(`Win32 Shell helper stdin write failed (${action})`);
        reject(err);
      }
    });
  }

  send(action, payloadObj = {}, timeoutMs = 10000) {
    if (this.disposed) {
      return Promise.reject(new Error('Win32 Shell helper disposed'));
    }
    this.clearIdleTimer();
    this.activeSendCount += 1;
    const run = () => this.dispatchOne(action, payloadObj, timeoutMs);
    const resultPromise = this.sendQueue.then(run, run);
    const release = () => {
      this.activeSendCount = Math.max(0, this.activeSendCount - 1);
      if (!this.isBusy) this.scheduleIdleTimer();
    };
    this.sendQueue = resultPromise.then(release, release);
    return resultPromise;
  }

  warmUp() {
    if (this.disposed) return;
    this.ensureStarted().catch(() => {
      // Non-fatal: real calls will retry when invoked.
    });
  }

  recycle(reason = 'Win32 Shell helper recycled', { graceful = false } = {}) {
    this.clearIdleTimer();
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
    if (this.rlOut) {
      try {
        this.rlOut.close();
      } catch {
        // Ignore close errors.
      }
      this.rlOut = null;
    }
    const child = this.proc;
    this.rejectAllPending(reason);
    this.proc = null;
    this.readyPromise = null;
    this.isReady = false;
    if (child && !child.killed) {
      try {
        child.stdin.end();
      } catch {
        // Ignore stdin end errors.
      }
      if (graceful) {
        const killFallback = setTimeout(() => {
          if (child.exitCode === null && !child.killed) {
            try {
              child.kill();
            } catch {
              // Ignore kill errors.
            }
          }
        }, 2000);
        killFallback.unref?.();
        child.once('exit', () => clearTimeout(killFallback));
      } else {
        try {
          child.kill();
        } catch {
          // Ignore kill errors.
        }
      }
    }
  }

  rejectAllPending(message) {
    for (const [, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(message));
    }
    this.pending.clear();
  }

  dispose() {
    this.disposed = true;
    this.recycle('Win32 Shell helper disposed');
  }
}

let cachedDrives = null;
let cachedDrivesAt = 0;
let cachedDrivesSource = null;
let driveProbe = null;

export function resetDriveCache() {
  cachedDrives = null;
  cachedDrivesAt = 0;
  cachedDrivesSource = null;
}

export function getCachedWindowsDrives() {
  return Array.isArray(cachedDrives) ? cachedDrives : [];
}

export const WIN_SHELL_IDLE_TIMEOUT_MS = 180000;
export const WIN_THUMB_IDLE_TIMEOUT_MS = 60000;

export const winShell = new WinShellWorker(WIN_HELPER_SCRIPT, {
  idleTimeoutMs: WIN_SHELL_IDLE_TIMEOUT_MS,
  onReady: () => {
    if (cachedDrivesSource === 'fallback') {
      // Expire the fallback TTL without erasing cachedDrives so synchronous lookups never drop to [].
      cachedDrivesAt = 0;
    }
  },
});

export const winThumbWorker = new WinShellWorker(WIN_HELPER_SCRIPT, {
  apartment: 'MTA',
  extraArgs: ['-ThumbWorker'],
  idleTimeoutMs: WIN_THUMB_IDLE_TIMEOUT_MS,
});

export async function probeDriveAsync(letter, timeoutMs = 250, statImpl = fs.promises.stat) {
  const root = `${letter}:\\`;
  let timer = null;
  try {
    const statPromise = Promise.resolve()
      .then(() => statImpl(root))
      .then((st) => (st.isDirectory() ? { letter, path: root, driveType: 'fixed' } : null))
      .catch(() => null);
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ letter, path: root, driveType: 'network' }), timeoutMs);
    });
    return await Promise.race([statPromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function getWindowsDrivesFast(forceRefresh = false) {
  if (driveProbe) return driveProbe;
  const now = Date.now();
  const ttlMs = cachedDrivesSource === 'fallback' ? 3000 : 30000;
  if (!forceRefresh && cachedDrives && cachedDrivesAt > 0 && now - cachedDrivesAt < ttlMs) {
    return cachedDrives;
  }

  driveProbe = probeWindowsDrives().finally(() => { driveProbe = null; });
  return driveProbe;
}

const WIN_SHELL_DRIVE_WAIT_MS = 3500;
const WIN_SHELL_DRIVE_BUSY_WAIT_MS = 150;

export function collectFallbackDriveLetters(hints = [
  process.env.SystemDrive,
  os.homedir(),
  process.cwd(),
  SERVER_DIR,
]) {
  const letters = new Set();
  for (const hint of hints) {
    if (typeof hint !== 'string') continue;
    const match = hint.trim().match(/^([a-zA-Z]):/);
    if (match) letters.add(match[1].toUpperCase());
  }
  if (letters.size === 0) letters.add('C');
  return [...letters].sort();
}

async function probeWindowsDrives() {
  if (!winShell.isReady && !winShell.readyPromise && !winShell.disposed) {
    winShell.warmUp();
  }

  if (!winShell.isReady && winShell.readyPromise) {
    let waitTimer = null;
    try {
      await Promise.race([
        winShell.readyPromise.catch(() => {}),
        new Promise((resolve) => {
          waitTimer = setTimeout(resolve, WIN_SHELL_DRIVE_WAIT_MS);
        }),
      ]);
    } finally {
      if (waitTimer) clearTimeout(waitTimer);
    }
  }

  if (winShell.isReady && winShell.isBusy) {
    let busyTimer = null;
    try {
      await Promise.race([
        winShell.sendQueue.catch(() => {}),
        new Promise((resolve) => {
          busyTimer = setTimeout(resolve, WIN_SHELL_DRIVE_BUSY_WAIT_MS);
        }),
      ]);
    } finally {
      if (busyTimer) clearTimeout(busyTimer);
    }
    if (winShell.isBusy) {
      if (cachedDrivesSource === 'win_shell' && Array.isArray(cachedDrives) && cachedDrives.length > 0) {
        logShellWarn('winShell busy during drive refresh, reusing cached drive list');
        cachedDrivesAt = 0;
        return cachedDrives;
      }
      logShellWarn('winShell busy during drive probe, skipping queue and using fallback probe');
    }
  }

  if (winShell.isReady && !winShell.isBusy) {
    try {
      const res = await winShell.send('get_drives', {}, 3000);
      if (Array.isArray(res.drives)) {
        const drives = res.drives;
        if (res.knownFolders && typeof res.knownFolders === 'object' && !Array.isArray(res.knownFolders)) {
          Object.defineProperty(drives, 'knownFolders', {
            value: res.knownFolders,
            enumerable: false,
            configurable: true,
          });
        }
        cachedDrives = drives;
        cachedDrivesAt = Date.now();
        cachedDrivesSource = 'win_shell';
        return cachedDrives;
      }
    } catch (err) {
      logShellWarn(`get_drives via winShell failed, using fallback probe: ${err.message}`);
    }
  }

  const readyBeforeFallback = winShell.isReady;
  const letters = collectFallbackDriveLetters();
  const results = await Promise.all(letters.map((l) => probeDriveAsync(l, 250)));
  const drives = results.filter(Boolean);
  Object.defineProperty(drives, 'partial', { value: true });
  cachedDrives = drives;
  cachedDrivesAt = !readyBeforeFallback && winShell.isReady ? 0 : Date.now();
  cachedDrivesSource = 'fallback';
  return drives;
}

async function resolveTargetDirectory(targetPath, { isDirectory, requireExists = false } = {}) {
  const hasExplicitType = typeof isDirectory === 'boolean';
  const isTargetDir = hasExplicitType ? isDirectory : await isDirectoryPathAsync(targetPath);
  const dir = isTargetDir ? targetPath : path.dirname(targetPath);
  if (requireExists && !hasExplicitType && !isTargetDir && !(await isDirectoryPathAsync(dir))) {
    throw new Error(`目录不存在：${dir}`);
  }
  return dir;
}

function filterNonEmptyStrings(list) {
  return Array.isArray(list) ? list.filter((p) => typeof p === 'string' && p.trim()) : [];
}

function requirePathList(paths, emptyMessage) {
  const list = filterNonEmptyStrings(paths);
  if (list.length === 0) throw new Error(emptyMessage);
  return list;
}

function formatBatchPathResult(engine, res, { fallbackPaths = [], fallbackCount = 0 } = {}) {
  return {
    engine,
    count: res.count || fallbackCount,
    paths: Array.isArray(res.paths) ? res.paths : fallbackPaths,
    skipped: res.skipped || 0,
  };
}

export async function revealInSystemExplorer(targetPathOrPaths) {
  if (Array.isArray(targetPathOrPaths)) {
    const list = requirePathList(targetPathOrPaths, '缺少要定位的文件路径');
    const payload = list.length > 1 ? { path: list[0], paths: list } : { path: list[0] };
    const res = await winShell.send('reveal', payload);
    return {
      engine: res.mode || (list.length > 1 ? 'shell_multi' : 'sh_select'),
      count: res.count || list.length,
      paths: Array.isArray(res.paths) ? res.paths : list,
    };
  }
  const res = await winShell.send('reveal', { path: targetPathOrPaths });
  return { engine: res.mode || 'sh_select' };
}

export async function openFolderInSystemExplorer(targetPath, { isDirectory } = {}) {
  const folder = await resolveTargetDirectory(targetPath, { isDirectory });
  await winShell.send('open_folder', { path: folder });
  return { engine: 'win_shell' };
}

export async function openWithDefaultApp(targetPath) {
  const res = await winShell.send('open', { path: targetPath });
  return { engine: 'win_shell', mode: res.mode || 'shell_open' };
}

export async function openTerminalInDir(
  targetPath,
  { isDirectory, terminalApp, wtMode } = {}
) {
  const dir = await resolveTargetDirectory(targetPath, { isDirectory, requireExists: true });
  const payload = { path: dir };
  if (terminalApp) payload.terminalApp = terminalApp;
  if (wtMode) payload.wtMode = wtMode;
  const res = await winShell.send('open_terminal', payload);
  return { engine: res.engine || 'wt', dir };
}

function formatClipboardHelperError(err) {
  const msg = err?.message || '';
  if (/Clipboard is busy|Requested Clipboard operation did not succeed/i.test(msg)) {
    const busyErr = new Error('剪贴板正被其他程序占用，请稍后重试');
    busyErr.code = 'CLIPBOARD_BUSY';
    return busyErr;
  }
  if (/Clipboard image exceeds 32 MB limit/i.test(msg)) {
    return new Error('剪贴板图片体积超过 32 MB 上限');
  }
  if (/Image file exceeds 25 MB limit/i.test(msg)) {
    return new Error('图片文件体积超过 25 MB 上限');
  }
  if (/Clipboard image dimensions exceed safety limit/i.test(msg)) {
    return new Error('剪贴板图片分辨率超过 6400 万像素上限');
  }
  if (/Unsupported or invalid image file/i.test(msg)) {
    return new Error('不支持或已损坏的图片格式');
  }
  if (/^CLOUD_PLACEHOLDER:\s*/i.test(msg)) {
    return new Error(msg.replace(/^CLOUD_PLACEHOLDER:\s*/i, '').trim() || '该文件为 OneDrive 仅联机占位文件，未下载到本地');
  }
  return err;
}

function isTransientClipboardBusyError(err) {
  if (!err) return false;
  if (err.code === 'CLIPBOARD_BUSY') return true;
  const msg = err.message || '';
  return /Clipboard is busy|Requested Clipboard operation did not succeed|剪贴板正被其他程序占用/i.test(msg);
}

async function sendClipboardAction(action, payload) {
  try {
    return await winShell.send(action, payload);
  } catch (err) {
    throw formatClipboardHelperError(err);
  }
}

export async function copyFilesToSystemClipboard(paths, { cut = false } = {}) {
  const list = requirePathList(paths, '缺少可复制的文件路径');
  const res = await sendClipboardAction('copy_file', { paths: list, ...(cut ? { cut: true } : {}) });
  return {
    ...formatBatchPathResult('win_cf_hdrop', res, {
      fallbackPaths: list,
      fallbackCount: list.length,
    }),
    effect: res.effect === 'move' || cut ? 'move' : 'copy',
  };
}

export async function copyTextToSystemClipboard(text) {
  await sendClipboardAction('copy_text', { text });
  return { engine: 'win_clipboard' };
}

export async function copyImageToSystemClipboard(imagePath) {
  if (typeof imagePath !== 'string' || !imagePath.trim()) {
    throw new Error('缺少图片文件路径');
  }
  const res = await sendClipboardAction('copy_image', { path: imagePath });
  return {
    engine: 'win_clipboard_image',
    path: res.path || imagePath,
    width: Number(res.width) || 0,
    height: Number(res.height) || 0,
    bytes: Number(res.bytes) || 0,
    formats: Array.isArray(res.formats) ? res.formats : ['PNG', 'DIB'],
  };
}

export async function readFilesFromSystemClipboard(
  imageDir = '',
  { preferText = false, imageNameStyle = '' } = {}
) {
  const payload = { imageDir: imageDir || '' };
  if (preferText) payload.preferText = true;
  if (imageNameStyle === 'timestamp') payload.imageNameStyle = 'timestamp';
  const res = await sendClipboardAction('get_clipboard_files', payload);
  const paths = filterNonEmptyStrings(res.paths);
  return {
    engine: 'win_clipboard',
    kind: res.kind || 'empty',
    paths,
    ...(res.kind === 'image' && paths[0] ? { path: paths[0] } : {}),
    text: typeof res.text === 'string' ? res.text : '',
    truncated: Boolean(res.truncated),
    dropEffect: res.dropEffect === 'move' ? 'move' : 'copy',
  };
}

export async function makeImageThumb(targetPath, { maxDim = 256 } = {}) {
  const res = await winThumbWorker.send('make_image_thumb', { path: targetPath, maxDim }, 10000);
  return {
    dataUrl: typeof res.dataUrl === 'string' ? res.dataUrl : null,
    width: res.width || null,
    height: res.height || null,
    origWidth: res.origWidth || null,
    origHeight: res.origHeight || null,
  };
}

export async function listDirectoryFast(dirPath, { includeHidden = false, maxEntries = 0, timeoutMs = 4000 } = {}) {
  if (winThumbWorker.disposed) return null;
  // Avoid blocking directory browsing on ~1.2s PowerShell cold-start or a busy MTA worker;
  // prewarm asynchronously and let callers fall back immediately to Node fs.promises.readdir.
  if (!winThumbWorker.isReady) {
    winThumbWorker.warmUp();
    return null;
  }
  if (winThumbWorker.isBusy) {
    return null;
  }
  const payload = { path: dirPath, includeHidden: Boolean(includeHidden) };
  if (Number.isInteger(maxEntries) && maxEntries > 0) {
    payload.maxEntries = maxEntries;
  }
  const res = await winThumbWorker.send('list_dir_fast', payload, timeoutMs);
  return Array.isArray(res.entries) ? res.entries : [];
}

export async function isCloudPlaceholder(targetPath) {
  const res = await winShell.send('is_cloud_placeholder', { path: targetPath }, 5000);
  return Boolean(res?.isCloudPlaceholder);
}

export async function moveToRecycleBin(paths) {
  const list = requirePathList(paths, '缺少要移入回收站的路径');
  const res = await winShell.send('recycle_items', { paths: list }, 20000);
  return formatBatchPathResult('win_recycle_bin', res);
}

export async function transferFiles(
  paths,
  destDir,
  { mode = 'copy', renameOnCollision = true, timeoutMs = 45000 } = {}
) {
  const list = requirePathList(paths, '缺少要复制或移动的路径');
  if (typeof destDir !== 'string' || !destDir.trim()) {
    throw new Error('缺少目标目录路径');
  }
  const normalizedMode = mode === 'move' ? 'move' : 'copy';
  const res = await winShell.send(
    'transfer_items',
    {
      paths: list,
      destDir,
      mode: normalizedMode,
      renameOnCollision: renameOnCollision !== false,
    },
    timeoutMs
  );
  return {
    engine: 'win_file_op',
    mode: res.mode === 'move' ? 'move' : normalizedMode,
    count: typeof res.count === 'number' ? res.count : list.length,
    createdPaths: filterNonEmptyStrings(res.createdPaths),
    skipped: res.skipped || 0,
  };
}

export async function showFileProperties(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw new Error('缺少目标路径');
  }
  const res = await winShell.send('show_properties', { path: targetPath }, 10000);
  return { engine: 'win_shell_properties', path: res.path || targetPath };
}

export async function createZipArchive(paths, destZip, { timeoutMs = 60000 } = {}) {
  const list = requirePathList(paths, '缺少要打包的文件路径');
  if (typeof destZip !== 'string' || !destZip.trim()) {
    throw new Error('缺少目标 ZIP 路径');
  }
  const res = await winShell.send('create_zip', { paths: list, destZip }, timeoutMs);
  return {
    engine: 'dotnet_zip',
    path: res.path || destZip,
    entryCount: Number(res.entryCount) || 0,
    bytes: Number(res.bytes) || 0,
  };
}

export async function findLockingProcesses(paths, { timeoutMs = 2000 } = {}) {
  const list = Array.isArray(paths)
    ? filterNonEmptyStrings(paths)
    : typeof paths === 'string' && paths.trim()
      ? [paths.trim()]
      : [];
  if (list.length === 0) return [];
  try {
    const res = await winThumbWorker.send('find_locking_processes', { paths: list }, timeoutMs);
    if (!Array.isArray(res?.processes)) return [];
    const seen = new Set();
    const out = [];
    for (const item of res.processes) {
      const pid = Number(item?.pid);
      if (!Number.isInteger(pid) || pid <= 0 || seen.has(pid)) continue;
      seen.add(pid);
      const name = typeof item?.name === 'string' && item.name.trim() ? item.name.trim() : `PID ${pid}`;
      const appType = typeof item?.appType === 'string' && item.appType.trim() ? item.appType.trim() : undefined;
      out.push(appType ? { pid, name, appType } : { pid, name });
      if (out.length >= 10) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function formatLockingProcessesHint(procs) {
  if (!Array.isArray(procs) || procs.length === 0) return '';
  const seen = new Set();
  const parts = [];
  for (const item of procs) {
    if (!item || typeof item !== 'object') continue;
    const pid = Number(item.pid);
    const hasPid = Number.isInteger(pid) && pid > 0;
    if (hasPid && seen.has(pid)) continue;
    if (hasPid) seen.add(pid);
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (name && hasPid) {
      parts.push(`${name} (PID ${pid})`);
    } else if (name) {
      parts.push(name);
    } else if (hasPid) {
      parts.push(`PID ${pid}`);
    }
  }
  return parts.length > 0 ? `占用进程：${parts.join('、')}` : '';
}

export async function resolveLnkTarget(lnkPath, { timeoutMs = 3000 } = {}) {
  if (typeof lnkPath !== 'string' || !lnkPath.trim()) {
    throw new Error('缺少快捷方式路径');
  }
  const res = await winShell.send('resolve_lnk', { path: lnkPath }, timeoutMs);
  return {
    targetPath: typeof res.targetPath === 'string' ? res.targetPath : '',
    arguments: typeof res.arguments === 'string' ? res.arguments : '',
    workingDirectory: typeof res.workingDirectory === 'string' ? res.workingDirectory : '',
    description: typeof res.description === 'string' ? res.description : '',
    iconLocation: typeof res.iconLocation === 'string' ? res.iconLocation : '',
  };
}

export async function makeShellThumb(filePath, { maxEdge = 256, timeoutMs = 4000 } = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Error('缺少文件路径');
  }
  const res = await winShell.send('make_shell_thumb', { path: filePath, maxEdge }, timeoutMs);
  return {
    dataUrl: typeof res.dataUrl === 'string' ? res.dataUrl : null,
    width: Number(res.width) || 0,
    height: Number(res.height) || 0,
  };
}

export async function ocrImageFile(imagePath, { timeoutMs = 12000 } = {}) {
  if (typeof imagePath !== 'string' || !imagePath.trim()) {
    throw new Error('缺少图片文件路径');
  }
  const res = await winThumbWorker.send('ocr_image', { path: imagePath }, timeoutMs);
  return {
    text: typeof res.text === 'string' ? res.text : '',
    language: typeof res.language === 'string' ? res.language : '',
    lineCount: Number(res.lineCount) || 0,
  };
}

function sleepAbortable(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    };
    const onAbort = () => finish();
    const timer = setTimeout(finish, ms);
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

export async function captureScreenClip(
  imageDir,
  { timeoutMs = 45000, pollMs = 250, signal = null } = {}
) {
  if (signal?.aborted) {
    return { ok: false, cancelled: true };
  }
  const initRes = await winShell.send('get_clipboard_seq', {}, 3000);
  let lastSeq = Number(initRes?.seq) || 0;
  if (signal?.aborted) {
    return { ok: false, cancelled: true };
  }
  await winShell.send('launch_uri', { uri: 'ms-screenclip:' }, 5000);

  const stepMs = Math.max(10, Math.min(2000, Number(pollMs) || 250));
  const budgetMs = Math.max(50, Number(timeoutMs) || 45000);
  const deadline = Date.now() + budgetMs;

  while (!signal?.aborted) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { ok: false, cancelled: true, timedOut: true };
    }
    await sleepAbortable(Math.min(stepMs, remaining), signal);
    if (signal?.aborted) {
      return { ok: false, cancelled: true };
    }
    let seqRes;
    try {
      seqRes = await winShell.send('get_clipboard_seq', {}, 3000);
    } catch {
      if (winShell.disposed) {
        return { ok: false, cancelled: true };
      }
      continue;
    }
    if (signal?.aborted) {
      return { ok: false, cancelled: true };
    }
    const nextSeq = Number(seqRes?.seq) || 0;
    if (nextSeq !== lastSeq) {
      let clip;
      try {
        clip = await readFilesFromSystemClipboard(imageDir, {
          preferText: false,
          imageNameStyle: 'timestamp',
        });
      } catch (err) {
        if (signal?.aborted) {
          return { ok: false, cancelled: true };
        }
        // Keep lastSeq unchanged on transient busy locks so the next poll retries this seq once unlocked.
        if (isTransientClipboardBusyError(err)) {
          continue;
        }
        throw err;
      }
      if (signal?.aborted) {
        return { ok: false, cancelled: true };
      }
      if (clip.kind === 'image' && clip.path) {
        return { ok: true, ...clip };
      }
      lastSeq = nextSeq;
    }
  }
  return { ok: false, cancelled: true };
}

export async function getClipboardHistory({
  limit = 12,
  saveDir = '',
  materializeId = '',
  timeoutMs = 4000,
} = {}) {
  const safeLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 50) : 12;
  const res = await winShell.send(
    'get_clipboard_history',
    {
      limit: safeLimit,
      saveDir: typeof saveDir === 'string' ? saveDir : '',
      materializeId: typeof materializeId === 'string' ? materializeId : '',
    },
    timeoutMs
  );
  return {
    enabled: Boolean(res?.enabled),
    items: Array.isArray(res?.items) ? res.items : [],
    materialized: res?.materialized || null,
  };
}

function firstExistingExecutable(candidates) {
  for (const cand of candidates) {
    if (!cand) continue;
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        return cand;
      }
    } catch {
      // Ignore unreadable candidate paths.
    }
  }
  return null;
}

function findInPathSync(exeNames) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = pathEnv.split(';').map((d) => d.trim().replace(/^"|"$/g, '')).filter(Boolean);
  for (const name of exeNames) {
    for (const dir of dirs) {
      const full = path.join(dir, name);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
      } catch {
        // Ignore unreadable PATH directory.
      }
    }
  }
  return null;
}

let cachedExternalTools = null;
let cachedExternalToolsAt = 0;

export function detectExternalTools({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && cachedExternalTools && now - cachedExternalToolsAt < 60_000) {
    return cachedExternalTools;
  }
  const localApp = process.env.LOCALAPPDATA || '';
  const progFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const progFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

  const vscode =
    firstExistingExecutable([
      localApp && path.join(localApp, 'Programs', 'Microsoft VS Code', 'Code.exe'),
      path.join(progFiles, 'Microsoft VS Code', 'Code.exe'),
      path.join(progFilesX86, 'Microsoft VS Code', 'Code.exe'),
    ]) || findInPathSync(['Code.exe']);

  const cursor =
    firstExistingExecutable([
      localApp && path.join(localApp, 'Programs', 'cursor', 'Cursor.exe'),
      path.join(progFiles, 'cursor', 'Cursor.exe'),
    ]) || findInPathSync(['Cursor.exe']);

  const notepadpp =
    firstExistingExecutable([
      path.join(progFiles, 'Notepad++', 'notepad++.exe'),
      path.join(progFilesX86, 'Notepad++', 'notepad++.exe'),
    ]) || findInPathSync(['notepad++.exe']);

  const winmerge =
    firstExistingExecutable([
      path.join(progFiles, 'WinMerge', 'WinMergeU.exe'),
      path.join(progFilesX86, 'WinMerge', 'WinMergeU.exe'),
      localApp && path.join(localApp, 'Programs', 'WinMerge', 'WinMergeU.exe'),
    ]) || findInPathSync(['WinMergeU.exe']);

  const bcompare =
    firstExistingExecutable([
      path.join(progFiles, 'Beyond Compare 5', 'BCompare.exe'),
      path.join(progFiles, 'Beyond Compare 4', 'BCompare.exe'),
      path.join(progFilesX86, 'Beyond Compare 4', 'BCompare.exe'),
    ]) || findInPathSync(['BCompare.exe']);

  cachedExternalTools = { vscode, cursor, notepadpp, winmerge, bcompare };
  cachedExternalToolsAt = now;
  return cachedExternalTools;
}

let cachedFastSearchTools = null;
let cachedFastSearchToolsAt = 0;

export function resetFastSearchToolsCache() {
  cachedFastSearchTools = null;
  cachedFastSearchToolsAt = 0;
}

export function detectFastSearchTools({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && cachedFastSearchTools && now - cachedFastSearchToolsAt < 60_000) {
    return cachedFastSearchTools;
  }
  const localApp = process.env.LOCALAPPDATA || '';
  const progFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const progFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

  const es =
    findInPathSync(['es.exe']) ||
    firstExistingExecutable([
      path.join(progFiles, 'Everything', 'es.exe'),
      path.join(progFilesX86, 'Everything', 'es.exe'),
      localApp && path.join(localApp, 'Everything', 'es.exe'),
    ]);

  const rg = findInPathSync(['rg.exe']);

  cachedFastSearchTools = { es, rg };
  cachedFastSearchToolsAt = now;
  return cachedFastSearchTools;
}

function execFileAsync(execFileImpl, exePath, args, options) {
  return new Promise((resolve, reject) => {
    try {
      execFileImpl(exePath, args, options, (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          reject(err);
          return;
        }
        resolve({ stdout: typeof stdout === 'string' ? stdout : String(stdout || ''), stderr: typeof stderr === 'string' ? stderr : String(stderr || '') });
      });
    } catch (err) {
      reject(err);
    }
  });
}

const ES_OPERATOR_RE = /[!|:<>*"?]/;

function buildEsHiddenExcludeArgs(rootDir) {
  const base = rootDir.replace(/[\\/]+$/, '');
  if (!base) return [];
  const hasDotAncestor = /(?:^|[\\/])\./.test(base);
  const args = [];
  if (!hasDotAncestor) {
    // Lightweight '!\\.' avoids slow full-path wildcard scans on large drive roots like C:\.
    args.push('!\\.');
  } else if (!/[!|<>*"?]/.test(base)) {
    // Root sits inside a dot-prefixed folder (e.g. ~/.gemini/...), so scope exclusions under rootDir.
    const safeBase = base.replace(/\s+/g, '?');
    args.push(`!${safeBase}\\.*`, `!${safeBase}\\*\\.*`);
  }
  if (/^[a-zA-Z]:$/.test(base)) {
    args.push(
      `!${base}\\$RECYCLE.BIN\\`,
      `!${base}\\System?Volume?Information\\`,
      `!${base}\\Recovery\\`,
      `!${base}\\Config.Msi\\`
    );
  }
  return args;
}

function escapeRgGlobLiteral(query) {
  // Do NOT escape '!' as '[!]': globset treats '[!]' as an unclosed negated char class,
  // and because the outer pattern starts with '**/*', '!' is never at index 0.
  return query.replace(/\\/g, '/').replace(/[*?[\]{}]/g, '[$&]');
}

export async function runFastFileSearch(
  rootDir,
  query,
  {
    tool = 'auto',
    includeHidden = false,
    maxMatches = 800,
    timeoutMs = 2000,
    detected = null,
    execFileImpl = execFile,
  } = {}
) {
  const trimmedQuery = typeof query === 'string' ? query.trim() : '';
  const trimmedRoot = typeof rootDir === 'string' ? rootDir.trim() : '';
  if (!trimmedQuery || !trimmedRoot) {
    return { ok: false, engine: null, paths: [] };
  }
  if (!(await isDirectoryPathAsync(trimmedRoot))) {
    return { ok: false, engine: null, paths: [] };
  }

  const limit = Number.isInteger(maxMatches) && maxMatches > 0 ? maxMatches : 800;
  const timeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Math.trunc(Number(timeoutMs)) : 2000;
  const tools = detected && typeof detected === 'object' ? detected : detectFastSearchTools();
  const order = tool === 'es' ? ['es'] : tool === 'rg' ? ['rg'] : ['es', 'rg'];
  const maxBuffer = 4 * 1024 * 1024;

  for (const engine of order) {
    if (engine === 'es') {
      const esPath = tools.es;
      if (!esPath) continue;
      if (trimmedRoot.startsWith('-')) continue;
      const esQuery = trimmedQuery.replace(/\//g, '\\');
      // Everything evaluates operators (!, |, :, <, >, *, ?, ") in search terms even after '--'.
      // Bypass es.exe so literal substring queries fall through to rg.exe / BFS.
      if (ES_OPERATOR_RE.test(esQuery)) continue;
      const hasLeadingDashToken = esQuery.split(/\s+/).some((tok) => tok.startsWith('-'));
      if (hasLeadingDashToken && order.includes('rg') && Boolean(tools.rg)) continue;
      const esArgs = [
        '-path',
        trimmedRoot,
        '-n',
        String(limit + 1),
        ...(!includeHidden ? buildEsHiddenExcludeArgs(trimmedRoot) : []),
        '--',
        esQuery,
      ];
      try {
        const { stdout } = await execFileAsync(
          execFileImpl,
          esPath,
          esArgs,
          { windowsHide: true, timeout, maxBuffer }
        );
        const rawLines = stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        const truncated = rawLines.length > limit;
        const paths = rawLines.slice(0, limit);
        return { ok: true, engine: 'es', paths, truncated };
      } catch {
        // Everything IPC service may be stopped or unavailable; fall through to rg.exe.
      }
      continue;
    }

    if (engine === 'rg') {
      const rgPath = tools.rg;
      if (!rgPath) continue;
      const safeGlob = escapeRgGlobLiteral(trimmedQuery);
      const rgArgs = [
        '--files',
        '--color',
        'never',
        '--no-messages',
        '--no-ignore',
        ...(includeHidden ? ['--hidden'] : []),
        '--iglob',
        `**/*${safeGlob}*`,
      ];
      try {
        const { stdout } = await execFileAsync(execFileImpl, rgPath, rgArgs, {
          cwd: trimmedRoot,
          windowsHide: true,
          timeout,
          maxBuffer,
        });
        const rawLines = stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        const truncated = rawLines.length > limit;
        const paths = rawLines
          .slice(0, limit)
          .map((line) => (path.isAbsolute(line) ? line : path.resolve(trimmedRoot, line)));
        return { ok: true, engine: 'rg', paths, truncated };
      } catch (err) {
        // ripgrep exits with code 1 when zero files match and stderr is empty.
        const stderrText = typeof err?.stderr === 'string' ? err.stderr.trim() : '';
        if (err?.code === 1 && !stderrText) {
          return { ok: true, engine: 'rg', paths: [], truncated: false };
        }
      }
    }
  }

  return { ok: false, engine: null, paths: [] };
}

function spawnDetachedExe(exePath, args, spawnImpl = spawn) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let child;
    try {
      child = spawnImpl(exePath, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
    } catch (err) {
      reject(err);
      return;
    }
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    child.once('spawn', () => {
      if (settled) return;
      settled = true;
      try {
        child.unref();
      } catch {
        // Ignore unref failures on mocked child processes.
      }
      resolve();
    });
  });
}

export async function openInExternalEditor(
  targetPath,
  { editorApp = 'auto', line = null, isDirectory = false, spawnImpl = spawn } = {}
) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw new Error('缺少目标路径');
  }
  const pref = typeof editorApp === 'string' ? editorApp : 'auto';
  if (pref === 'default') {
    const res = await openWithDefaultApp(targetPath);
    return { engine: res.engine || 'win_shell', editor: 'default', label: '系统默认程序' };
  }
  const tools = detectExternalTools();
  const order = pref === 'vscode'
    ? ['vscode', 'cursor', 'notepadpp']
    : pref === 'cursor'
      ? ['cursor', 'vscode', 'notepadpp']
      : pref === 'notepadpp'
        ? ['notepadpp', 'vscode', 'cursor']
        : ['vscode', 'cursor', 'notepadpp'];
  const labels = { vscode: 'VS Code', cursor: 'Cursor', notepadpp: 'Notepad++' };
  for (const key of order) {
    const exe = tools[key];
    if (!exe) continue;
    if (key === 'notepadpp' && isDirectory) continue;
    let args;
    if (key === 'vscode' || key === 'cursor') {
      if (!isDirectory && Number.isInteger(line) && line > 0) {
        args = ['-g', `${targetPath}:${line}`];
      } else {
        args = [targetPath];
      }
    } else {
      args = Number.isInteger(line) && line > 0 ? [`-n${line}`, targetPath] : [targetPath];
    }
    try {
      await spawnDetachedExe(exe, args, spawnImpl);
      return { engine: 'external_editor', editor: key, label: labels[key] || key };
    } catch {
      cachedExternalTools = null;
      cachedExternalToolsAt = 0;
    }
  }
  const fallback = await openWithDefaultApp(targetPath);
  return { engine: fallback.engine || 'win_shell', editor: 'default', label: '系统默认程序' };
}

export async function compareTwoFiles(
  leftPath,
  rightPath,
  { editorApp = 'auto', spawnImpl = spawn } = {}
) {
  if (typeof leftPath !== 'string' || !leftPath.trim() || typeof rightPath !== 'string' || !rightPath.trim()) {
    throw new Error('需要提供两个有效的文件路径进行对比');
  }
  const tools = detectExternalTools();
  const order = editorApp === 'cursor'
    ? ['cursor', 'vscode', 'winmerge', 'bcompare']
    : ['vscode', 'cursor', 'winmerge', 'bcompare'];
  const labels = {
    vscode: 'VS Code',
    cursor: 'Cursor',
    winmerge: 'WinMerge',
    bcompare: 'Beyond Compare',
  };
  let lastErr = null;
  for (const key of order) {
    const exe = tools[key];
    if (!exe) continue;
    const args = key === 'vscode' || key === 'cursor'
      ? ['--diff', leftPath, rightPath]
      : [leftPath, rightPath];
    try {
      await spawnDetachedExe(exe, args, spawnImpl);
      return { engine: 'external_diff', tool: key, label: labels[key] || key };
    } catch (err) {
      lastErr = err;
      cachedExternalTools = null;
      cachedExternalToolsAt = 0;
    }
  }
  throw lastErr || new Error('未检测到可用的外部对比工具（支持 VS Code / Cursor / WinMerge / Beyond Compare）');
}

const activePickerProcesses = new Set();
let activePickerSession = null;

function attachPickerSubscriber(session, signal) {
  const token = Symbol('picker-subscriber');
  session.subscribers.add(token);

  if (!signal || typeof signal.addEventListener !== 'function') {
    const cleanup = () => {
      session.subscribers.delete(token);
    };
    session.promise.then(cleanup, cleanup);
    return session.promise;
  }

  return new Promise((resolve, reject) => {
    let done = false;
    const onAbort = () => {
      if (done) return;
      done = true;
      if (typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      session.subscribers.delete(token);
      if (session.subscribers.size === 0) {
        session.abortIfEmpty();
      }
      resolve({ cancelled: true, paths: [] });
    };

    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) {
      signal.removeEventListener('abort', onAbort);
      onAbort();
      return;
    }

    session.promise.then(
      (value) => {
        if (done) return;
        done = true;
        signal.removeEventListener('abort', onAbort);
        session.subscribers.delete(token);
        resolve(value);
      },
      (err) => {
        if (done) return;
        done = true;
        signal.removeEventListener('abort', onAbort);
        session.subscribers.delete(token);
        reject(err);
      }
    );
  });
}

export function disposeActivePickers() {
  for (const child of activePickerProcesses) {
    try {
      if (!child.killed) child.kill();
    } catch {
      // Ignore cleanup errors.
    }
  }
  activePickerProcesses.clear();
  activePickerSession = null;
}

export function pickLocalFiles({
  multiple = true,
  title = '选择本地文件',
  initialDir = '',
  timeoutMs = 175000,
  spawnImpl = spawn,
  signal = null,
} = {}) {
  if (signal?.aborted) {
    return Promise.resolve({ cancelled: true, paths: [] });
  }
  if (activePickerSession) {
    return attachPickerSubscriber(activePickerSession, signal);
  }
  const normalizedInitialDir = typeof initialDir === 'string' ? initialDir.trim() : '';
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -Language CSharp -TypeDefinition @'",
    'using System;',
    'using System.Diagnostics;',
    'using System.Runtime.InteropServices;',
    'using System.Threading;',
    'public static class WinExplorerPickerWatchdog {',
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    '  private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);',
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    '  private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);',
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    '  private static extern bool CloseHandle(IntPtr hObject);',
    '  [DllImport("user32.dll")]',
    '  private static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);',
    '  [DllImport("user32.dll")]',
    '  private static extern bool SetProcessDPIAware();',
    '  public static void EnableDpiAwareness() {',
    '    try {',
    '      if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return;',
    '    } catch {}',
    '    try {',
    '      SetProcessDPIAware();',
    '    } catch {}',
    '  }',
    '  public static void Start(int parentPid) {',
    '    if (parentPid <= 0 || parentPid == Process.GetCurrentProcess().Id) return;',
    '    Thread t = new Thread(() => {',
    '      IntPtr h = OpenProcess(0x00100000, false, parentPid);',
    '      if (h != IntPtr.Zero) {',
    '        try {',
    '          if (WaitForSingleObject(h, 0xFFFFFFFF) == 0) Environment.Exit(0);',
    '        } finally { CloseHandle(h); }',
    '        return;',
    '      }',
    '      if (Marshal.GetLastWin32Error() == 5) return;',
    '      try {',
    '        using (Process p = Process.GetProcessById(parentPid)) {',
    '          if (p.HasExited) Environment.Exit(0);',
    '        }',
    '      } catch (ArgumentException) {',
    '        Environment.Exit(0);',
    '      } catch {}',
    '    });',
    '    t.IsBackground = true;',
    '    t.Start();',
    '  }',
    '}',
    "'@",
    '[WinExplorerPickerWatchdog]::EnableDpiAwareness()',
    '$parentWatchPid = 0',
    'if ($env:WIN_EXPLORER_PARENT_PID -and [int]::TryParse($env:WIN_EXPLORER_PARENT_PID, [ref]$parentWatchPid) -and $parentWatchPid -gt 0 -and $parentWatchPid -ne $PID) {',
    '  [WinExplorerPickerWatchdog]::Start($parentWatchPid)',
    '}',
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    '[System.Windows.Forms.Application]::EnableVisualStyles()',
    '$dlg = New-Object System.Windows.Forms.OpenFileDialog',
    `$dlg.Multiselect = $${multiple ? 'true' : 'false'}`,
    '$dlg.CheckFileExists = $true',
    '$dlg.DereferenceLinks = $true',
    'if ($env:WIN_EXPLORER_PICKER_TITLE) { $dlg.Title = $env:WIN_EXPLORER_PICKER_TITLE }',
    'if ($env:WIN_EXPLORER_PICKER_INITIAL_DIR -and (Test-Path -LiteralPath $env:WIN_EXPLORER_PICKER_INITIAL_DIR -PathType Container)) { $dlg.InitialDirectory = $env:WIN_EXPLORER_PICKER_INITIAL_DIR }',
    '$owner = New-Object System.Windows.Forms.Form',
    '$owner.TopMost = $true',
    '$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual',
    '$owner.ShowInTaskbar = $false',
    '$owner.Opacity = 0',
    '$owner.Width = 1',
    '$owner.Height = 1',
    '$wa = [System.Windows.Forms.Screen]::FromPoint([System.Windows.Forms.Cursor]::Position).WorkingArea',
    '$cx = $wa.Left + [int]($wa.Width / 2)',
    '$cy = $wa.Top + [int]($wa.Height / 2)',
    '$owner.Location = New-Object System.Drawing.Point($cx, $cy)',
    'try {',
    '  $owner.Show()',
    '  $owner.Activate()',
    '  $dr = $dlg.ShowDialog($owner)',
    '  if ($dr -eq [System.Windows.Forms.DialogResult]::OK) {',
    '    $out = @{ cancelled = $false; paths = @($dlg.FileNames) }',
    '  } else {',
    '    $out = @{ cancelled = $true; paths = @() }',
    '  }',
    '  $json = $out | ConvertTo-Json -Compress -Depth 4',
    '  [Console]::Out.WriteLine([System.Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($json)))',
    '} finally {',
    '  $dlg.Dispose()',
    '  $owner.Close()',
    '  $owner.Dispose()',
    '}',
  ].join('\n');
  const encodedCommand = Buffer.from(script, 'utf16le').toString('base64');
  const env = {
    ...process.env,
    WIN_EXPLORER_PICKER_TITLE: title || '选择本地文件',
    WIN_EXPLORER_PARENT_PID: String(process.pid),
  };
  if (normalizedInitialDir) {
    env.WIN_EXPLORER_PICKER_INITIAL_DIR = normalizedInitialDir;
  } else {
    delete env.WIN_EXPLORER_PICKER_INITIAL_DIR;
  }

  let settled = false;
  let session = null;
  let cancelChild = () => {};
  const clearActivePicker = () => {
    if (activePickerSession === session) {
      activePickerSession = null;
    }
  };

  const pickerPromise = new Promise((resolve, reject) => {
    let child = null;
    let stdout = '';
    let stderr = '';
    let timer = null;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child) activePickerProcesses.delete(child);
      clearActivePicker();
      if (err) reject(err);
      else resolve(value);
    };

    cancelChild = () => {
      try {
        if (child && !child.killed) child.kill();
      } catch {
        // Ignore kill error.
      }
      finish(null, { cancelled: true, paths: [] });
    };

    try {
      child = spawnImpl(
        'powershell.exe',
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-STA',
          '-ExecutionPolicy',
          'Bypass',
          '-EncodedCommand',
          encodedCommand,
        ],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          env,
        }
      );
    } catch (err) {
      finish(err);
      return;
    }

    activePickerProcesses.add(child);

    timer = setTimeout(() => {
      try {
        if (!child.killed) child.kill();
      } catch {
        // Ignore kill error.
      }
      finish(new Error('文件选择弹窗已超时'));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 2000) stderr = stderr.slice(-2000);
    });
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (settled) return;
      const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const lastLine = lines[lines.length - 1] || '';
      if (lastLine) {
        try {
          const parsed = JSON.parse(Buffer.from(lastLine, 'base64').toString('utf8'));
          const paths = filterNonEmptyStrings(parsed.paths);
          finish(null, { cancelled: Boolean(parsed.cancelled), paths });
          return;
        } catch {
          // Fall through to error handling.
        }
      }
      finish(new Error(stderr.trim() || `文件选择进程异常退出 (${code})`));
    });
  });

  session = {
    promise: pickerPromise,
    subscribers: new Set(),
    abortIfEmpty: () => cancelChild(),
  };

  if (!settled) {
    activePickerSession = session;
  }
  return attachPickerSubscriber(session, signal);
}
