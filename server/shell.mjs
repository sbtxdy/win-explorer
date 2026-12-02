import fs from 'node:fs';
import os from 'node:os';
import { win32 as path } from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { IS_WIN, SERVER_DIR, isDirectoryPathAsync } from './paths.mjs';

const WIN_HELPER_SCRIPT = path.join(SERVER_DIR, 'win-shell-helper.ps1');

function logShellWarn(msg) {
  process.stderr.write(`[win-explorer:shell] ${msg}\n`);
}

function assertWindows() {
  if (!IS_WIN) {
    throw new Error(`win-explorer 仅支持 Windows 平台（当前：${process.platform}）`);
  }
}

export class WinShellWorker {
  constructor(scriptPath = WIN_HELPER_SCRIPT, options = {}) {
    this.scriptPath = scriptPath;
    this.spawnImpl = options.spawnImpl || spawn;
    this.command = options.command || 'powershell.exe';
    this.args = options.args || [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-STA',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      this.scriptPath,
    ];
    this.readyTimeoutMs = options.readyTimeoutMs || 15000;
    this.onReady = typeof options.onReady === 'function' ? options.onReady : null;
    this.proc = null;
    this.rlOut = null;
    this.readyTimer = null;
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

  get isBusy() {
    return this.activeSendCount > 0 || this.pending.size > 0;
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
      const child = this.spawnImpl(
        this.command,
        this.args,
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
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
          msg = JSON.parse(Buffer.from(trimmed, 'base64').toString('utf8'));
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
              const helperErr = new Error(msg.error || 'Win32 Shell helper error');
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
    const encoded = Buffer.from(JSON.stringify(body), 'utf8').toString('base64');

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
    this.activeSendCount += 1;
    const run = () => this.dispatchOne(action, payloadObj, timeoutMs);
    const resultPromise = this.sendQueue.then(run, run);
    const release = () => {
      this.activeSendCount = Math.max(0, this.activeSendCount - 1);
    };
    this.sendQueue = resultPromise.then(release, release);
    return resultPromise;
  }

  warmUp() {
    if (this.disposed) return;
    assertWindows();
    this.ensureStarted().catch(() => {
      // Non-fatal: real calls will retry or fall back gracefully.
    });
  }

  recycle(reason = 'Win32 Shell helper recycled') {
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
    if (this.proc && !this.proc.killed) {
      try {
        this.proc.stdin.end();
      } catch {
        // Ignore stdin end errors.
      }
      try {
        this.proc.kill();
      } catch {
        // Ignore kill errors.
      }
    }
    this.rejectAllPending(reason);
    this.proc = null;
    this.readyPromise = null;
    this.isReady = false;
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

export function spawnDetachedSafe(command, argsList, options = {}) {
  const child = spawn(command, argsList, {
    detached: true,
    stdio: 'ignore',
    ...options,
  });
  child.on('error', (err) => {
    logShellWarn(`Detached spawn failed (${command}): ${err.message}`);
  });
  child.unref();
  return child;
}

function spawnExplorerFallback(argsList) {
  spawnDetachedSafe('explorer.exe', argsList, {
    windowsVerbatimArguments: true,
  });
}

function spawnStartProcessFallback(targetPath) {
  spawnDetachedSafe(
    'powershell.exe',
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '$psi = New-Object System.Diagnostics.ProcessStartInfo; $psi.FileName = $env:WIN_EXPLORER_TARGET; $psi.UseShellExecute = $true; [void][System.Diagnostics.Process]::Start($psi)',
    ],
    {
      env: { ...process.env, WIN_EXPLORER_TARGET: targetPath },
      windowsHide: true,
    }
  );
}

async function spawnTerminalFallbackWindows(dir, { terminalApp = 'auto', wtMode = 'new_tab' } = {}) {
  const wtDir = dir.replace(/;/g, '\\;');
  const wtArgs = wtMode === 'new_window' ? ['-d', wtDir] : ['-w', '0', 'nt', '-d', wtDir];
  const all = {
    wt: ['wt.exe', wtArgs, 'wt_fallback'],
    pwsh: ['pwsh.exe', ['-NoLogo'], 'pwsh_fallback'],
    powershell: ['powershell.exe', ['-NoLogo'], 'powershell_fallback'],
  };
  const order =
    terminalApp === 'powershell'
      ? [all.powershell]
      : terminalApp === 'pwsh'
        ? [all.pwsh, all.powershell]
        : [all.wt, all.pwsh, all.powershell];
  let lastError;
  for (const [command, args, engine] of order) {
    try {
      await new Promise((resolve, reject) => {
        const child = spawn(command, args, { cwd: dir, detached: true, stdio: 'ignore' });
        child.once('error', reject);
        child.once('spawn', () => { child.unref(); resolve(); });
      });
      return engine;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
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

export const winShell = new WinShellWorker(WIN_HELPER_SCRIPT, {
  onReady: () => {
    if (cachedDrivesSource === 'fallback') {
      // Expire the fallback TTL without erasing cachedDrives so synchronous lookups never drop to [].
      cachedDrivesAt = 0;
    }
  },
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
  assertWindows();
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
        cachedDrives = res.drives;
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

async function sendWithSpawnFallback(action, payload, fallbackLabel, onSuccess, onFallback) {
  try {
    return onSuccess(await winShell.send(action, payload));
  } catch (err) {
    if (err?.fromHelper || err?.timedOut) throw err;
    logShellWarn(`${action} via winShell failed, ${fallbackLabel}: ${err.message}`);
    return onFallback();
  }
}

export async function revealInSystemExplorer(targetPath) {
  assertWindows();
  return sendWithSpawnFallback(
    'reveal',
    { path: targetPath },
    'using explorer.exe fallback',
    (res) => ({ engine: res.mode || 'sh_select' }),
    () => {
      const safe = targetPath.replace(/"/g, '');
      spawnExplorerFallback([`/select,"${safe}"`]);
      return { engine: 'explorer_fallback' };
    }
  );
}

export async function openFolderInSystemExplorer(targetPath, { isDirectory } = {}) {
  assertWindows();
  const isTargetDir = typeof isDirectory === 'boolean'
    ? isDirectory
    : await isDirectoryPathAsync(targetPath);
  const folder = isTargetDir ? targetPath : path.dirname(targetPath);
  return sendWithSpawnFallback(
    'open_folder',
    { path: folder },
    'using explorer.exe fallback',
    () => ({ engine: 'win_shell' }),
    () => {
      const safe = folder.replace(/"/g, '');
      spawnExplorerFallback([`"${safe}"`]);
      return { engine: 'explorer_fallback' };
    }
  );
}

export async function openWithDefaultApp(targetPath) {
  assertWindows();
  return sendWithSpawnFallback(
    'open',
    { path: targetPath },
    'using ShellExecute fallback',
    (res) => ({ engine: 'win_shell', mode: res.mode || 'shell_open' }),
    () => {
      spawnStartProcessFallback(targetPath);
      return { engine: 'start_process_fallback', mode: 'shell_open' };
    }
  );
}

export async function openTerminalInDir(
  targetPath,
  { isDirectory, terminalApp, wtMode } = {}
) {
  assertWindows();
  const isTargetDir = typeof isDirectory === 'boolean'
    ? isDirectory
    : await isDirectoryPathAsync(targetPath);
  const dir = isTargetDir ? targetPath : path.dirname(targetPath);
  if (typeof isDirectory !== 'boolean' && !isTargetDir && !(await isDirectoryPathAsync(dir))) {
    throw new Error(`目录不存在：${dir}`);
  }
  const payload = { path: dir };
  if (terminalApp) payload.terminalApp = terminalApp;
  if (wtMode) payload.wtMode = wtMode;
  return sendWithSpawnFallback(
    'open_terminal',
    payload,
    'starting terminal directly',
    (res) => ({ engine: res.engine || 'wt', dir }),
    async () => ({ engine: await spawnTerminalFallbackWindows(dir, { terminalApp, wtMode }), dir })
  );
}

function formatClipboardHelperError(err) {
  const msg = err?.message || '';
  if (/Clipboard is busy|Requested Clipboard operation did not succeed/i.test(msg)) {
    return new Error('剪贴板正被其他程序占用，请稍后重试');
  }
  if (/Clipboard image exceeds 32 MB limit/i.test(msg)) {
    return new Error('剪贴板图片体积超过 32 MB 上限');
  }
  if (/Clipboard image dimensions exceed safety limit/i.test(msg)) {
    return new Error('剪贴板图片分辨率超过 6400 万像素上限');
  }
  return err;
}

async function sendClipboardAction(action, payload) {
  try {
    return await winShell.send(action, payload);
  } catch (err) {
    throw formatClipboardHelperError(err);
  }
}

export async function copyFilesToSystemClipboard(paths) {
  assertWindows();
  const list = Array.isArray(paths) ? paths.filter((p) => typeof p === 'string' && p.trim()) : [];
  if (list.length === 0) {
    throw new Error('缺少可复制的文件路径');
  }
  const res = await sendClipboardAction('copy_file', { paths: list });
  return {
    engine: 'win_cf_hdrop',
    count: res.count || list.length,
    paths: Array.isArray(res.paths) ? res.paths : list,
    skipped: res.skipped || 0,
  };
}

export async function copyTextToSystemClipboard(text) {
  assertWindows();
  await sendClipboardAction('copy_text', { text });
  return { engine: 'win_clipboard' };
}

export async function readFilesFromSystemClipboard(imageDir = '', { preferText = false } = {}) {
  assertWindows();
  const payload = { imageDir: imageDir || '' };
  if (preferText) payload.preferText = true;
  const res = await sendClipboardAction('get_clipboard_files', payload);
  return {
    engine: 'win_clipboard',
    kind: res.kind || 'empty',
    paths: Array.isArray(res.paths) ? res.paths.filter((p) => typeof p === 'string' && p.trim()) : [],
    text: typeof res.text === 'string' ? res.text : '',
    truncated: Boolean(res.truncated),
  };
}

export async function makeImageThumb(targetPath, { maxDim = 256 } = {}) {
  assertWindows();
  const res = await winShell.send('make_image_thumb', { path: targetPath, maxDim }, 10000);
  return {
    dataUrl: typeof res.dataUrl === 'string' ? res.dataUrl : null,
    width: res.width || null,
    height: res.height || null,
    origWidth: res.origWidth || null,
    origHeight: res.origHeight || null,
  };
}

export async function renderPdfPage(targetPath, { pageIndex = 0, maxDim = 1400 } = {}) {
  assertWindows();
  const res = await winShell.send('render_pdf_page', { path: targetPath, pageIndex, maxDim }, 25000);
  return {
    pageCount: Number.isFinite(Number(res.pageCount)) ? Number(res.pageCount) : 1,
    pageIndex: Number.isFinite(Number(res.pageIndex)) ? Number(res.pageIndex) : 0,
    isPasswordProtected: Boolean(res.isPasswordProtected),
    width: res.width || null,
    height: res.height || null,
    dataUrl: typeof res.dataUrl === 'string' ? res.dataUrl : null,
  };
}

export async function moveToRecycleBin(paths) {
  assertWindows();
  const list = Array.isArray(paths) ? paths.filter((p) => typeof p === 'string' && p.trim()) : [];
  if (list.length === 0) {
    throw new Error('缺少要移入回收站的路径');
  }
  const res = await winShell.send('recycle_items', { paths: list }, 20000);
  return {
    engine: 'win_recycle_bin',
    count: res.count || 0,
    paths: Array.isArray(res.paths) ? res.paths : [],
    skipped: res.skipped || 0,
  };
}

const activePickerProcesses = new Set();

export function disposeActivePickers() {
  for (const child of activePickerProcesses) {
    try {
      if (!child.killed) child.kill();
    } catch {
      // Ignore cleanup errors.
    }
  }
  activePickerProcesses.clear();
}

export function pickLocalFiles({
  multiple = true,
  title = '选择本地文件',
  timeoutMs = 175000,
  spawnImpl = spawn,
} = {}) {
  assertWindows();
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Windows.Forms',
    '[System.Windows.Forms.Application]::EnableVisualStyles()',
    '$dlg = New-Object System.Windows.Forms.OpenFileDialog',
    `$dlg.Multiselect = $${multiple ? 'true' : 'false'}`,
    '$dlg.CheckFileExists = $true',
    '$dlg.DereferenceLinks = $true',
    'if ($env:WIN_EXPLORER_PICKER_TITLE) { $dlg.Title = $env:WIN_EXPLORER_PICKER_TITLE }',
    '$owner = New-Object System.Windows.Forms.Form',
    '$owner.TopMost = $true',
    '$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen',
    '$owner.ShowInTaskbar = $false',
    '$owner.Opacity = 0',
    '$owner.Width = 1',
    '$owner.Height = 1',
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

  return new Promise((resolve, reject) => {
    const child = spawnImpl(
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
        env: {
          ...process.env,
          WIN_EXPLORER_PICKER_TITLE: title || '选择本地文件',
        },
      }
    );
    activePickerProcesses.add(child);
    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activePickerProcesses.delete(child);
      if (err) reject(err);
      else resolve(value);
    };

    const timer = setTimeout(() => {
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
          const paths = Array.isArray(parsed.paths)
            ? parsed.paths.filter((p) => typeof p === 'string' && p.trim())
            : [];
          finish(null, { cancelled: Boolean(parsed.cancelled), paths });
          return;
        } catch {
          // Fall through to error handling.
        }
      }
      finish(new Error(stderr.trim() || `文件选择进程异常退出 (${code})`));
    });
  });
}
