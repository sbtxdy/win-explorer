import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { PLUGIN_ROOT } from '../server/paths.mjs';
import {
  WIN_SHELL_IDLE_TIMEOUT_MS,
  WIN_THUMB_IDLE_TIMEOUT_MS,
  WinShellWorker,
  appendFriendlyWin32Hint,
  captureScreenClip,
  collectFallbackDriveLetters,
  copyFilesToSystemClipboard,
  copyImageToSystemClipboard,
  copyTextToSystemClipboard,
  detectFastSearchTools,
  disposeActivePickers,
  encodeAsciiJsonLine,
  findLockingProcesses,
  formatLockingProcessesHint,
  getCachedWindowsDrives,
  getClipboardHistory,
  getWindowsDrivesFast,
  isCloudPlaceholder,
  listDirectoryFast,
  makeImageThumb,
  makeShellThumb,
  ocrImageFile,
  openFolderInSystemExplorer,
  openTerminalInDir,
  openWithDefaultApp,
  pickLocalFiles,
  probeDriveAsync,
  readFilesFromSystemClipboard,
  resetDriveCache,
  resetFastSearchToolsCache,
  resolveLnkTarget,
  revealInSystemExplorer,
  runFastFileSearch,
  winShell,
  winThumbWorker,
} from '../server/shell.mjs';
import { makeTempDir } from './helpers/fixtures.mjs';

function encodeMsg(obj) {
  return `${encodeAsciiJsonLine(obj)}\n`;
}

function decodeReqLine(line) {
  const trimmed = line.trim();
  return trimmed.startsWith('{')
    ? JSON.parse(trimmed)
    : JSON.parse(Buffer.from(trimmed, 'base64').toString('utf8'));
}

function createFakeChild({ autoRespond = true, delayByAction = null } = {}) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
  };

  if (autoRespond) {
    let buf = '';
    child.stdin.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const req = decodeReqLine(line);
        const delayMs = delayByAction ? (delayByAction[req.action] || 0) : 0;
        const reply = () => {
          if (!child.killed) {
            child.stdout.write(encodeMsg({ id: req.id, ok: true, action: req.action, echoed: true }));
          }
        };
        if (delayMs > 0) setTimeout(reply, delayMs);
        else reply();
      }
    });
  }

  return child;
}

test('WinShellWorker stale disposed child exit does not reject replacement worker pending requests', async () => {
  const children = [];
  let readyCount = 0;

  const worker = new WinShellWorker('mock.ps1', {
    onReady: () => {
      readyCount += 1;
    },
    spawnImpl: () => {
      const idx = children.length;
      const child = createFakeChild({ autoRespond: idx > 0 });
      children.push(child);
      queueMicrotask(() => {
        child.stdout.write(encodeMsg({ ready: true, pid: 1000 + idx }));
      });
      return child;
    },
  });

  try {
    await assert.rejects(() => worker.send('ping', {}, 40), /timed out/);
    assert.equal(children.length, 1);

    await worker.ensureStarted();
    assert.equal(children.length, 2);
    assert.equal(readyCount, 2);

    const child1 = children[1];
    child1.stdin.removeAllListeners('data');
    const reqReceived = new Promise((resolve) => {
      child1.stdin.once('data', (chunk) => {
        const req = decodeReqLine(chunk.toString('utf8'));
        resolve(req);
      });
    });
    const req2Promise = worker.send('ping', {}, 2000);
    const req2 = await reqReceived;

    children[0].emit('exit', 1, null);

    child1.stdout.write(encodeMsg({ id: req2.id, ok: true, action: 'ping', survived: true }));
    const res2 = await req2Promise;
    assert.equal(res2.ok, true);
    assert.equal(res2.survived, true);
  } finally {
    worker.dispose();
  }
});

test('WinShellWorker serializes concurrent sends so a short-timeout queued call does not kill a slow in-flight call', async () => {
  let spawnCount = 0;
  const worker = new WinShellWorker('mock.ps1', {
    spawnImpl: () => {
      spawnCount += 1;
      const child = createFakeChild({
        autoRespond: true,
        delayByAction: { slow_op: 110, fast_op: 15 },
      });
      queueMicrotask(() => {
        child.stdout.write(encodeMsg({ ready: true, pid: 2000 + spawnCount }));
      });
      return child;
    },
  });

  try {
    // Queue fast_op (timeout 70ms) right behind slow_op (takes 110ms).
    // Without JS-side serialization, fast_op would time out at 70ms and kill slow_op!
    const pSlow = worker.send('slow_op', {}, 400);
    const pFast = worker.send('fast_op', {}, 70);
    const [rSlow, rFast] = await Promise.all([pSlow, pFast]);

    assert.equal(rSlow.action, 'slow_op');
    assert.equal(rFast.action, 'fast_op');
    assert.equal(spawnCount, 1, 'Worker must not be unnecessarily recycled');
  } finally {
    worker.dispose();
  }
});

test('WinShellWorker dispose rejects queued sends without spawning a replacement child', async () => {
  let spawnCount = 0;
  const worker = new WinShellWorker('mock.ps1', {
    spawnImpl: () => {
      spawnCount += 1;
      const child = createFakeChild({ autoRespond: false });
      queueMicrotask(() => {
        child.stdout.write(encodeMsg({ ready: true, pid: 3000 + spawnCount }));
      });
      return child;
    },
  });

  const p1 = worker.send('slow_op', {}, 2000);
  const p2 = worker.send('queued_op', {}, 2000);
  await new Promise((resolve) => setTimeout(resolve, 20));
  worker.dispose();

  await assert.rejects(p1, /disposed/);
  await assert.rejects(p2, /disposed/);
  await assert.rejects(() => worker.send('after_dispose'), /disposed/);
  assert.equal(spawnCount, 1, 'dispose() must not allow queued sends to respawn PowerShell');
});

test('concurrent drive requests share one helper call, including forced refresh', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows drives');
  resetDriveCache();
  winShell.isReady = true;
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const send = t.mock.method(winShell, 'send', () => pending);
  try {
    const first = getWindowsDrivesFast();
    const second = getWindowsDrivesFast(true);
    assert.equal(send.mock.callCount(), 1);
    const drives = [{ letter: 'C', path: 'C:\\', driveType: 'fixed' }];
    release({ drives });
    assert.strictEqual(await first, await second);
    assert.strictEqual(await getWindowsDrivesFast(), drives);
  } finally {
    resetDriveCache();
    winShell.isReady = false;
  }
});

test('probeDriveAsync marks timed-out drives as network while ignoring non-existent ENOENT drives', async () => {
  const fixed = await probeDriveAsync('C', 50, async () => ({ isDirectory: () => true }));
  assert.deepEqual(fixed, { letter: 'C', path: 'C:\\', driveType: 'fixed' });

  const missing = await probeDriveAsync('E', 50, async () => {
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  });
  assert.equal(missing, null);

  let rejectHung;
  const hungPromise = new Promise((_, reject) => { rejectHung = reject; });
  const timedOut = await probeDriveAsync('Z', 25, () => hungPromise);
  assert.deepEqual(timedOut, { letter: 'Z', path: 'Z:\\', driveType: 'network' });
  rejectHung(new Error('late SMB failure'));
  await new Promise((resolve) => setImmediate(resolve));
});

test('collectFallbackDriveLetters narrows fallback to known local drives and skips UNC paths', () => {
  assert.deepEqual(
    collectFallbackDriveLetters(['c:', 'D:\\repo', 'd:\\other', '\\\\server\\share', '', null]),
    ['C', 'D']
  );
  assert.deepEqual(collectFallbackDriveLetters(['\\\\server\\share']), ['C']);
});

test('getWindowsDrivesFast waits for warming winShell instead of prematurely falling back', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows drives');
  resetDriveCache();
  const prevReady = winShell.isReady;
  const prevPromise = winShell.readyPromise;
  const drives = [
    { letter: 'C', path: 'C:\\', driveType: 'fixed' },
    { letter: 'Z', path: 'Z:\\', driveType: 'network' },
  ];
  winShell.isReady = false;
  winShell.readyPromise = new Promise((resolve) => {
    setTimeout(() => {
      winShell.isReady = true;
      resolve();
    }, 50);
  });
  const send = t.mock.method(winShell, 'send', async () => ({ drives }));
  try {
    const result = await getWindowsDrivesFast(true);
    assert.equal(send.mock.callCount(), 1);
    assert.deepEqual(result, drives);
  } finally {
    resetDriveCache();
    winShell.isReady = prevReady;
    winShell.readyPromise = prevPromise;
  }
});

test('fallback drive probe marks list partial and onReady expires TTL without wiping cachedDrives', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows drives');
  resetDriveCache();
  const prevReady = winShell.isReady;
  const prevPromise = winShell.readyPromise;
  winShell.isReady = true;
  winShell.readyPromise = null;

  let callCount = 0;
  const fullDrives = [
    { letter: 'C', path: 'C:\\', driveType: 'fixed' },
    { letter: 'Z', path: 'Z:\\', driveType: 'network' },
  ];
  t.mock.method(winShell, 'send', async () => {
    callCount += 1;
    if (callCount === 1) throw new Error('helper busy');
    return { drives: fullDrives };
  });

  try {
    const fallback = await getWindowsDrivesFast(true);
    assert.equal(fallback.partial, true);
    assert.strictEqual(getCachedWindowsDrives(), fallback);

    // Firing onReady must keep cached fallback intact while immediately expiring the fallback TTL.
    winShell.onReady();
    assert.strictEqual(getCachedWindowsDrives(), fallback);
    assert.equal(getCachedWindowsDrives().partial, true);

    const recovered = await getWindowsDrivesFast(false);
    assert.equal(callCount, 2);
    assert.equal(recovered.partial, undefined);
    assert.deepEqual(recovered, fullDrives);
  } finally {
    resetDriveCache();
    winShell.isReady = prevReady;
    winShell.readyPromise = prevPromise;
  }
});

test('openFolderInSystemExplorer and openTerminalInDir reuse caller isDirectory without extra fs probes', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows shell actions');
  const sent = [];
  let probeHits = 0;
  t.mock.method(winShell, 'send', async (action, payload) => {
    sent.push([action, payload]);
    return { ok: true, engine: 'wt' };
  });
  t.mock.method(fs.promises, 'stat', async () => {
    probeHits += 1;
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  });
  t.mock.method(fs.promises, 'lstat', async () => {
    probeHits += 1;
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  });

  await openFolderInSystemExplorer('\\\\nas\\share\\docs\\report.pdf', { isDirectory: false });
  await openFolderInSystemExplorer('\\\\nas\\share\\docs', { isDirectory: true });
  const termFile = await openTerminalInDir('\\\\nas\\share\\docs\\report.pdf', { isDirectory: false });
  const termDir = await openTerminalInDir('\\\\nas\\share\\docs', { isDirectory: true });

  assert.equal(probeHits, 0);
  assert.equal(termFile.dir, '\\\\nas\\share\\docs');
  assert.equal(termDir.dir, '\\\\nas\\share\\docs');
  assert.deepEqual(sent, [
    ['open_folder', { path: '\\\\nas\\share\\docs' }],
    ['open_folder', { path: '\\\\nas\\share\\docs' }],
    ['open_terminal', { path: '\\\\nas\\share\\docs' }],
    ['open_terminal', { path: '\\\\nas\\share\\docs' }],
  ]);

  // Omitting isDirectory preserves backward-compatible fs probe fallback.
  await assert.rejects(() => openTerminalInDir('\\\\nas\\share\\docs\\missing.txt'), /目录不存在/);
  assert.ok(probeHits >= 2);
});

test('pickLocalFiles passes localized Chinese default dialog title via environment variable', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows file picker');
  let capturedEnv = null;
  let capturedArgs = null;
  const fakeSpawn = (_cmd, args, opts) => {
    capturedArgs = args;
    capturedEnv = opts.env;
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
    };
    setImmediate(() => {
      const payload = Buffer.from(JSON.stringify({ cancelled: true, paths: [] }), 'utf8').toString('base64');
      child.stdout.end(`${payload}\n`);
      child.emit('close', 0);
    });
    return child;
  };
  const res = await pickLocalFiles({ spawnImpl: fakeSpawn });
  assert.equal(res.cancelled, true);
  assert.equal(capturedEnv.WIN_EXPLORER_PICKER_TITLE, '选择本地文件');
  assert.equal(capturedEnv.WIN_EXPLORER_PARENT_PID, String(process.pid));
  assert.equal(capturedEnv.WIN_EXPLORER_PICKER_DIR, undefined);
  const encIdx = capturedArgs.indexOf('-EncodedCommand');
  assert.ok(encIdx >= 0);
  const decodedScript = Buffer.from(capturedArgs[encIdx + 1], 'base64').toString('utf16le');
  assert.equal(decodedScript.includes('Directory]::Exists'), false);
  assert.equal(decodedScript.includes('WinExplorerPickerWatchdog'), true);
  assert.equal(decodedScript.includes('OpenProcess(0x00100000'), true);
  assert.equal(decodedScript.includes('WaitForSingleObject'), true);
  assert.equal(decodedScript.includes('IsBackground = true'), true);
  assert.equal(decodedScript.includes('Process.GetProcessById'), true);
});

test('WinShellWorker injects WIN_EXPLORER_PARENT_PID and pickLocalFiles supports AbortSignal cancellation and listener cleanup', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows shell actions');

  // 1) WinShellWorker.ensureStarted injects parent PID via env.
  let workerEnv = null;
  const worker = new WinShellWorker('mock.ps1', {
    spawnImpl: (_cmd, _args, opts) => {
      workerEnv = opts?.env || null;
      const child = createFakeChild({ autoRespond: true });
      queueMicrotask(() => {
        child.stdout.write(encodeMsg({ ready: true, pid: 5001 }));
      });
      return child;
    },
  });
  try {
    await worker.ensureStarted();
    assert.equal(workerEnv?.WIN_EXPLORER_PARENT_PID, String(process.pid));
  } finally {
    worker.dispose();
  }

  // 2) Pre-aborted signal returns cancelled immediately without spawning PowerShell.
  const preAborted = new AbortController();
  preAborted.abort();
  let spawnCalls = 0;
  const preRes = await pickLocalFiles({
    signal: preAborted.signal,
    spawnImpl: () => {
      spawnCalls += 1;
      return createFakeChild({ autoRespond: false });
    },
  });
  assert.deepEqual(preRes, { cancelled: true, paths: [] });
  assert.equal(spawnCalls, 0);

  // 3) In-flight abort immediately kills child, cleans up activePickerProcesses and removes abort listener.
  let killCount = 0;
  let spawnedChild = null;
  const abortController = new AbortController();
  let addedAbortListeners = 0;
  let removedAbortListeners = 0;
  const trackedSignal = {
    get aborted() {
      return abortController.signal.aborted;
    },
    addEventListener(type, fn, opts) {
      if (type === 'abort') addedAbortListeners += 1;
      abortController.signal.addEventListener(type, fn, opts);
    },
    removeEventListener(type, fn) {
      if (type === 'abort') removedAbortListeners += 1;
      abortController.signal.removeEventListener(type, fn);
    },
  };
  const pendingPick = pickLocalFiles({
    signal: trackedSignal,
    timeoutMs: 10000,
    spawnImpl: () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.killed = false;
      child.kill = () => {
        killCount += 1;
        child.killed = true;
      };
      spawnedChild = child;
      return child;
    },
  });
  assert.ok(spawnedChild);
  assert.equal(addedAbortListeners, 1);
  abortController.abort();
  const abortedRes = await pendingPick;
  assert.deepEqual(abortedRes, { cancelled: true, paths: [] });
  assert.equal(killCount, 1);
  assert.equal(removedAbortListeners, 1);
  // disposeActivePickers should have nothing left to kill.
  disposeActivePickers();
  assert.equal(killCount, 1);
  // Late close event after abort settlement must be ignored cleanly.
  spawnedChild.emit('close', 1);

  // 4) Normal completion removes abort listener cleanly (zero leak on reused signal).
  const okController = new AbortController();
  let okRemoved = 0;
  const okSignal = {
    get aborted() {
      return okController.signal.aborted;
    },
    addEventListener(type, fn, opts) {
      okController.signal.addEventListener(type, fn, opts);
    },
    removeEventListener(type, fn) {
      if (type === 'abort') okRemoved += 1;
      okController.signal.removeEventListener(type, fn);
    },
  };
  const okRes = await pickLocalFiles({
    signal: okSignal,
    spawnImpl: () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.killed = false;
      child.kill = () => {
        child.killed = true;
      };
      setImmediate(() => {
        const payload = Buffer.from(JSON.stringify({ cancelled: false, paths: ['C:\\demo.txt'] }), 'utf8').toString('base64');
        child.stdout.end(`${payload}\n`);
        child.emit('close', 0);
      });
      return child;
    },
  });
  assert.deepEqual(okRes, { cancelled: false, paths: ['C:\\demo.txt'] });
  assert.equal(okRemoved, 1);
});

test('WinShellWorker tags helper business errors with fromHelper and actions rethrow them without secondary fallback', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows shell actions');
  const worker = new WinShellWorker('mock.ps1', {
    spawnImpl: () => {
      const child = createFakeChild({ autoRespond: false });
      queueMicrotask(() => {
        child.stdout.write(encodeMsg({ ready: true, pid: 4001 }));
      });
      let buf = '';
      child.stdin.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const req = decodeReqLine(line);
          child.stdout.write(encodeMsg({ id: req.id, ok: false, error: 'ShellExecuteW failed with code 1223' }));
        }
      });
      return child;
    },
  });
  try {
    let caught = null;
    try {
      await worker.send('open', { path: 'C:\\setup.exe' });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof Error);
    assert.equal(caught.fromHelper, true);
    assert.match(caught.message, /1223/);
  } finally {
    worker.dispose();
  }

  const helperErr = Object.assign(new Error('ShellExecuteW failed with code 1223'), { fromHelper: true });
  t.mock.method(winShell, 'send', async () => {
    throw helperErr;
  });

  await assert.rejects(() => revealInSystemExplorer('C:\\missing.txt'), /1223/);
  await assert.rejects(() => openFolderInSystemExplorer('C:\\missing', { isDirectory: true }), /1223/);
  await assert.rejects(() => openWithDefaultApp('C:\\setup.exe'), /1223/);
  await assert.rejects(() => openTerminalInDir('C:\\missing', { isDirectory: true }), /1223/);

  // Transport/startup errors must also propagate directly without spawning secondary fallback processes.
  t.mock.method(winShell, 'send', async () => {
    throw new Error('Win32 Shell helper startup timed out');
  });
  await assert.rejects(() => revealInSystemExplorer('C:\\missing.txt'), /startup timed out/);
  await assert.rejects(() => openFolderInSystemExplorer('C:\\missing', { isDirectory: true }), /startup timed out/);
  await assert.rejects(() => openWithDefaultApp('C:\\setup.exe'), /startup timed out/);
  await assert.rejects(() => openTerminalInDir('C:\\missing', { isDirectory: true }), /startup timed out/);
});

test('WinShellWorker tags dispatched request timeouts with timedOut and skips duplicate fallback launches', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows shell actions');
  const worker = new WinShellWorker('mock.ps1', {
    spawnImpl: () => {
      const child = createFakeChild({ autoRespond: false });
      queueMicrotask(() => {
        child.stdout.write(encodeMsg({ ready: true, pid: 4002 }));
      });
      return child;
    },
  });
  try {
    let caught = null;
    try {
      await worker.send('open', { path: 'C:\\installer.exe' }, 40);
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof Error);
    assert.equal(caught.timedOut, true);
    assert.match(caught.message, /timed out/);
  } finally {
    worker.dispose();
  }

  // Startup timeout before request dispatch must NOT be tagged as timedOut so fallback remains available.
  const hungBootWorker = new WinShellWorker('mock.ps1', {
    readyTimeoutMs: 35,
    spawnImpl: () => createFakeChild({ autoRespond: false }),
  });
  try {
    let bootErr = null;
    try {
      await hungBootWorker.send('open', { path: 'C:\\demo.txt' }, 200);
    } catch (err) {
      bootErr = err;
    }
    assert.ok(bootErr instanceof Error);
    assert.equal(bootErr.timedOut, undefined);
  } finally {
    hungBootWorker.dispose();
  }

  const timeoutErr = Object.assign(new Error('Win32 Shell helper request timed out (open)'), { timedOut: true });
  t.mock.method(winShell, 'send', async () => {
    throw timeoutErr;
  });

  await assert.rejects(() => revealInSystemExplorer('C:\\slow.txt'), /timed out/);
  await assert.rejects(() => openFolderInSystemExplorer('C:\\slow', { isDirectory: true }), /timed out/);
  await assert.rejects(() => openWithDefaultApp('C:\\installer.exe'), /timed out/);
  await assert.rejects(() => openTerminalInDir('C:\\slow', { isDirectory: true }), /timed out/);

  // readFilesFromSystemClipboard forwards preferText only when enabled.
  const sentPayloads = [];
  t.mock.method(winShell, 'send', async (action, payload) => {
    sentPayloads.push([action, payload]);
    return { kind: 'text', paths: [], text: 'ok', truncated: false };
  });
  await readFilesFromSystemClipboard('C:\\tmp');
  await readFilesFromSystemClipboard('C:\\tmp', { preferText: true });
  assert.deepEqual(sentPayloads, [
    ['get_clipboard_files', { imageDir: 'C:\\tmp' }],
    ['get_clipboard_files', { imageDir: 'C:\\tmp', preferText: true }],
  ]);
});

test('getWindowsDrivesFast skips busy winShell sendQueue and clipboard actions localize helper errors', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows shell actions');
  resetDriveCache();
  const prevReady = winShell.isReady;
  const prevQueue = winShell.sendQueue;
  const prevActiveCount = winShell.activeSendCount;

  let releaseBusy;
  const busyPromise = new Promise((resolve) => { releaseBusy = resolve; });
  winShell.isReady = true;

  try {
    // 1) Seed warm win_shell cache first while worker is idle.
    const warmDrives = [
      { letter: 'C', path: 'C:\\', driveType: 'fixed' },
      { letter: 'Z', path: 'Z:\\', driveType: 'network' },
    ];
    let sendCalls = 0;
    const sendMock = t.mock.method(winShell, 'send', async (action) => {
      sendCalls += 1;
      if (action === 'get_drives') return { drives: warmDrives };
      throw new Error('unexpected');
    });
    assert.deepEqual(await getWindowsDrivesFast(true), warmDrives);
    assert.equal(sendCalls, 1);

    // 2) Simulate a long in-flight winShell operation (e.g. 20s recycle) -> forceRefresh must NOT enqueue get_drives.
    winShell.activeSendCount = 1;
    winShell.sendQueue = busyPromise;
    const t0 = Date.now();
    const reused = await getWindowsDrivesFast(true);
    const elapsedWarm = Date.now() - t0;
    assert.strictEqual(reused, warmDrives, 'busy worker should reuse existing complete drive list instead of blocking');
    assert.equal(sendCalls, 1, 'must not enqueue get_drives while winShell is busy');
    assert.ok(elapsedWarm < 1000, `busy warm reuse must return promptly, took ${elapsedWarm}ms`);

    // 3) On cold cache while winShell is busy, fall back promptly without enqueuing get_drives.
    resetDriveCache();
    const t1 = Date.now();
    const fallback = await getWindowsDrivesFast(true);
    const elapsedCold = Date.now() - t1;
    assert.equal(fallback.partial, true);
    assert.equal(sendCalls, 1, 'must not enqueue get_drives on busy cold probe');
    assert.ok(elapsedCold < 1200, `busy cold fallback must return promptly, took ${elapsedCold}ms`);

    // 4) Clipboard helpers translate busy and image-limit errors into friendly Chinese hints.
    sendMock.mock.mockImplementation(async () => {
      throw new Error('Clipboard is busy (locked by another application): Access is denied');
    });
    await assert.rejects(() => copyFilesToSystemClipboard(['C:\\demo.txt']), /剪贴板正被其他程序占用/);
    await assert.rejects(() => copyTextToSystemClipboard('hi'), /剪贴板正被其他程序占用/);
    await assert.rejects(() => readFilesFromSystemClipboard(''), /剪贴板正被其他程序占用/);

    sendMock.mock.mockImplementation(async () => {
      throw new Error('Clipboard image exceeds 32 MB limit');
    });
    await assert.rejects(() => readFilesFromSystemClipboard('C:\\tmp'), /32 MB 上限/);

    sendMock.mock.mockImplementation(async () => {
      throw new Error('Clipboard image dimensions exceed safety limit: 16000x16000');
    });
    await assert.rejects(() => readFilesFromSystemClipboard('C:\\tmp'), /6400 万像素上限/);
  } finally {
    releaseBusy();
    resetDriveCache();
    winShell.isReady = prevReady;
    winShell.sendQueue = prevQueue;
    winShell.activeSendCount = prevActiveCount;
  }
});

test('server/shell.mjs depends directly on win-shell-helper.ps1 (-STA) with lazy start and idle recycle', async () => {
  const defaultWorker = new WinShellWorker();
  assert.equal(defaultWorker.command, 'powershell.exe');
  assert.ok(defaultWorker.args.includes('-STA'), 'WinShellWorker must launch Windows PowerShell in -STA mode');
  assert.equal(path.basename(defaultWorker.scriptPath), 'win-shell-helper.ps1');

  // Shared winShell singleton configures 180s idle recycle (+5s PS safety net) and stays cold at import.
  assert.equal(winShell.apartment, 'STA');
  assert.ok(winShell.args.includes('-STA'));
  assert.equal(winShell.idleTimeoutMs, WIN_SHELL_IDLE_TIMEOUT_MS);
  assert.equal(WIN_SHELL_IDLE_TIMEOUT_MS, 180000);
  const shellIdleIdx = winShell.args.indexOf('-IdleTimeoutMs');
  assert.ok(shellIdleIdx >= 0 && winShell.args[shellIdleIdx + 1] === String(WIN_SHELL_IDLE_TIMEOUT_MS + 5000));
  assert.equal(winThumbWorker.idleTimeoutMs, WIN_THUMB_IDLE_TIMEOUT_MS);

  // Idle recycle waits until in-flight sends complete, gracefully closes stdin, and respawns on demand.
  const children = [];
  const worker = new WinShellWorker('mock.ps1', {
    idleTimeoutMs: 60,
    spawnImpl: () => {
      const idx = children.length;
      const child = createFakeChild({
        autoRespond: true,
        delayByAction: { slow_op: 110 },
      });
      child.stdinEnded = false;
      const origEnd = child.stdin.end.bind(child.stdin);
      child.stdin.end = (...args) => {
        child.stdinEnded = true;
        const ret = origEnd(...args);
        queueMicrotask(() => child.emit('exit', 0, null));
        return ret;
      };
      children.push(child);
      queueMicrotask(() => {
        child.stdout.write(encodeMsg({ ready: true, pid: 4000 + idx }));
      });
      return child;
    },
  });

  try {
    // 1) In-flight send exceeding idleTimeoutMs must NOT be recycled mid-request.
    const slowRes = await worker.send('slow_op', {}, 1000);
    assert.equal(slowRes.ok, true);
    assert.equal(children.length, 1);
    assert.equal(children[0].stdinEnded, false);

    // 2) Once idle for > idleTimeoutMs, worker gracefully closes stdin and clears proc/isReady.
    await new Promise((resolve) => setTimeout(resolve, 110));
    assert.equal(children[0].stdinEnded, true, 'idle recycle must gracefully close child stdin');
    assert.equal(worker.proc, null);
    assert.equal(worker.isReady, false);

    // 3) Next send transparently respawns a fresh worker.
    const respawnRes = await worker.send('ping', {}, 1000);
    assert.equal(respawnRes.ok, true);
    assert.equal(children.length, 2, 'send after idle recycle must spawn a fresh child');
  } finally {
    worker.dispose();
  }

  const shellSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'server', 'shell.mjs'), 'utf8');
  assert.equal(
    /\b(?:explorer|cmd|rundll32|clip|wscript|cscript)\.exe\b/i.test(shellSrc),
    false,
    'server/shell.mjs depends directly on server/win-shell-helper.ps1 (-STA); do not restore non-PS fallback chains'
  );
});

test('isCloudPlaceholder delegates to winShell is_cloud_placeholder with 5000ms timeout and boolean coercion', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows shell actions');
  const calls = [];
  const responses = [
    { ok: true, action: 'is_cloud_placeholder', isCloudPlaceholder: true },
    { ok: true, action: 'is_cloud_placeholder', isCloudPlaceholder: false },
    { ok: true, action: 'is_cloud_placeholder' },
  ];
  t.mock.method(winShell, 'send', async (action, payload, timeoutMs) => {
    calls.push([action, payload, timeoutMs]);
    return responses.shift();
  });

  assert.equal(await isCloudPlaceholder('C:\\OneDrive\\cloud-only.png'), true);
  assert.equal(await isCloudPlaceholder('C:\\local\\normal.txt'), false);
  assert.equal(await isCloudPlaceholder('C:\\local\\missing.txt'), false);
  assert.deepEqual(calls, [
    ['is_cloud_placeholder', { path: 'C:\\OneDrive\\cloud-only.png' }, 5000],
    ['is_cloud_placeholder', { path: 'C:\\local\\normal.txt' }, 5000],
    ['is_cloud_placeholder', { path: 'C:\\local\\missing.txt' }, 5000],
  ]);

  t.mock.method(winShell, 'send', async () => {
    throw new Error('Win32 Shell helper request timed out (is_cloud_placeholder)');
  });
  await assert.rejects(() => isCloudPlaceholder('C:\\OneDrive\\hung.txt'), /timed out/);
});

test('WinShellWorker injects WIN_EXPLORER_CACHE_DIR when cacheDir is configured and omits it when null', async () => {
  const prevCacheEnv = process.env.WIN_EXPLORER_CACHE_DIR;
  process.env.WIN_EXPLORER_CACHE_DIR = 'C:\\ambient-cache-should-not-leak';

  const capturedEnvs = [];
  const makeSpawn = () => (_cmd, _args, opts) => {
    capturedEnvs.push(opts?.env || {});
    const child = createFakeChild({ autoRespond: true });
    queueMicrotask(() => {
      child.stdout.write(encodeMsg({ ready: true, pid: 6000 + capturedEnvs.length }));
    });
    return child;
  };

  const worker = new WinShellWorker('mock.ps1', {
    cacheDir: '  C:\\win-explorer\\cache  ',
    spawnImpl: makeSpawn(),
  });
  const defaultWorker = new WinShellWorker('mock.ps1', {
    spawnImpl: makeSpawn(),
  });
  const nullWorker = new WinShellWorker('mock.ps1', {
    cacheDir: null,
    spawnImpl: makeSpawn(),
  });

  try {
    assert.equal(worker.cacheDir, 'C:\\win-explorer\\cache');
    await worker.ensureStarted();
    assert.equal(capturedEnvs[0].WIN_EXPLORER_CACHE_DIR, 'C:\\win-explorer\\cache');

    worker.setCacheDir('  D:\\next-cache\\dir  ');
    assert.equal(worker.cacheDir, 'D:\\next-cache\\dir');
    worker.recycle();
    await worker.ensureStarted();
    assert.equal(capturedEnvs[1].WIN_EXPLORER_CACHE_DIR, 'D:\\next-cache\\dir');

    worker.setCacheDir('   ');
    assert.equal(worker.cacheDir, null);
    worker.recycle();
    await worker.ensureStarted();
    assert.equal(Object.hasOwn(capturedEnvs[2], 'WIN_EXPLORER_CACHE_DIR'), false);
    assert.equal(capturedEnvs[2].WIN_EXPLORER_CACHE_DIR, undefined);

    worker.setCacheDir('D:\\again');
    worker.setCacheDir(null);
    assert.equal(worker.cacheDir, null);
    worker.recycle();
    await worker.ensureStarted();
    assert.equal(Object.hasOwn(capturedEnvs[3], 'WIN_EXPLORER_CACHE_DIR'), false);

    assert.equal(defaultWorker.cacheDir, null);
    await defaultWorker.ensureStarted();
    assert.equal(Object.hasOwn(capturedEnvs[4], 'WIN_EXPLORER_CACHE_DIR'), false);

    assert.equal(nullWorker.cacheDir, null);
    await nullWorker.ensureStarted();
    assert.equal(Object.hasOwn(capturedEnvs[5], 'WIN_EXPLORER_CACHE_DIR'), false);
  } finally {
    worker.dispose();
    defaultWorker.dispose();
    nullWorker.dispose();
    if (prevCacheEnv === undefined) delete process.env.WIN_EXPLORER_CACHE_DIR;
    else process.env.WIN_EXPLORER_CACHE_DIR = prevCacheEnv;
  }
});

test('appendFriendlyWin32Hint maps common Win32/HRESULT codes while preserving original error text', async () => {
  assert.equal(
    appendFriendlyWin32Hint('Failed to move to Recycle Bin (HRESULT 0x80070020, aborted=False): C:\\locked.txt'),
    'Failed to move to Recycle Bin (HRESULT 0x80070020, aborted=False): C:\\locked.txt（文件正被其他程序占用）'
  );
  for (const hr of ['0x80070021', '0x80270025', '0x80270026', '0x80270027', '0x80270028']) {
    assert.equal(
      appendFriendlyWin32Hint(`IFileOperation failed (HRESULT ${hr}): C:\\locked.txt`),
      `IFileOperation failed (HRESULT ${hr}): C:\\locked.txt（文件正被其他程序占用）`
    );
  }
  assert.equal(
    appendFriendlyWin32Hint('ShellExecuteExW failed with code 33'),
    'ShellExecuteExW failed with code 33（文件正被其他程序占用）'
  );
  assert.equal(
    appendFriendlyWin32Hint('ShellExecuteExW failed with code 32'),
    'ShellExecuteExW failed with code 32（文件正被其他程序占用）'
  );
  assert.equal(
    appendFriendlyWin32Hint('SHOpenFolderAndSelectItems failed with HRESULT 0x80070005'),
    'SHOpenFolderAndSelectItems failed with HRESULT 0x80070005（权限不足或拒绝访问）'
  );
  for (const hr of ['0x80270021', '0x80270022', '0x80270002']) {
    assert.equal(
      appendFriendlyWin32Hint(`IFileOperation failed (HRESULT ${hr})`),
      `IFileOperation failed (HRESULT ${hr})（权限不足或拒绝访问）`
    );
  }
  assert.equal(
    appendFriendlyWin32Hint('ShellExecuteExW failed with code 5'),
    'ShellExecuteExW failed with code 5（权限不足或拒绝访问）'
  );
  assert.equal(
    appendFriendlyWin32Hint('SHOpenFolderAndSelectItems failed with HRESULT 0x80070002'),
    'SHOpenFolderAndSelectItems failed with HRESULT 0x80070002（文件或路径不存在）'
  );
  for (const hr of ['0x80270023', '0x80270024']) {
    assert.equal(
      appendFriendlyWin32Hint(`IFileOperation failed (HRESULT ${hr})`),
      `IFileOperation failed (HRESULT ${hr})（文件或路径不存在）`
    );
  }
  assert.equal(
    appendFriendlyWin32Hint('ShellExecuteExW failed with code 2'),
    'ShellExecuteExW failed with code 2（文件或路径不存在）'
  );
  assert.equal(
    appendFriendlyWin32Hint('ShellExecuteExW failed with code 3'),
    'ShellExecuteExW failed with code 3（文件或路径不存在）'
  );
  assert.equal(
    appendFriendlyWin32Hint('ShellExecuteExW failed with HRESULT 0x800704C7'),
    'ShellExecuteExW failed with HRESULT 0x800704C7（操作已由用户取消）'
  );
  assert.equal(
    appendFriendlyWin32Hint('IFileOperation aborted (HRESULT 0x80270000)'),
    'IFileOperation aborted (HRESULT 0x80270000)（操作已由用户取消）'
  );
  assert.equal(
    appendFriendlyWin32Hint('ShellExecuteExW failed with code 1223'),
    'ShellExecuteExW failed with code 1223（操作已由用户取消）'
  );
  assert.equal(
    appendFriendlyWin32Hint('ShellExecuteExW failed with code 1155'),
    'ShellExecuteExW failed with code 1155（未找到关联的默认打开程序）'
  );
  assert.equal(
    appendFriendlyWin32Hint('ShellExecuteExW failed with code 31'),
    'ShellExecuteExW failed with code 31（未找到关联的默认打开程序）'
  );

  // Word boundaries prevent false positives on codes like 320, 50, or 27, and repeated calls stay idempotent.
  assert.equal(appendFriendlyWin32Hint('ShellExecuteExW failed with code 320'), 'ShellExecuteExW failed with code 320');
  assert.equal(appendFriendlyWin32Hint('ShellExecuteExW failed with code 50'), 'ShellExecuteExW failed with code 50');
  assert.equal(appendFriendlyWin32Hint('ShellExecuteExW failed with code 27'), 'ShellExecuteExW failed with code 27');
  const once = appendFriendlyWin32Hint('ShellExecuteExW failed with code 5');
  assert.equal(appendFriendlyWin32Hint(once), once);
  assert.equal(appendFriendlyWin32Hint(''), '');

  // WinShellWorker attaches the friendly hint to helper errors while keeping fromHelper=true and original prefix.
  const worker = new WinShellWorker('mock.ps1', {
    spawnImpl: () => {
      const child = createFakeChild({ autoRespond: false });
      queueMicrotask(() => {
        child.stdout.write(encodeMsg({ ready: true, pid: 7001 }));
      });
      let buf = '';
      child.stdin.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const req = decodeReqLine(line);
          child.stdout.write(
            encodeMsg({
              id: req.id,
              ok: false,
              error: 'Failed to move to Recycle Bin (HRESULT 0x80070020, aborted=False): C:\\locked.txt',
            })
          );
        }
      });
      return child;
    },
  });
  try {
    let caught = null;
    try {
      await worker.send('recycle_items', { paths: ['C:\\locked.txt'] });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof Error);
    assert.equal(caught.fromHelper, true);
    assert.ok(caught.message.startsWith('Failed to move to Recycle Bin (HRESULT 0x80070020'));
    assert.match(caught.message, /文件正被其他程序占用/);
  } finally {
    worker.dispose();
  }
});

test('getWindowsDrivesFast attaches knownFolders as a non-enumerable property without altering array serialization', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows drives');
  resetDriveCache();
  const prevReady = winShell.isReady;
  const prevPromise = winShell.readyPromise;
  winShell.isReady = true;
  winShell.readyPromise = null;

  const drives = [{ letter: 'C', path: 'C:\\', driveType: 'fixed', label: 'OS' }];
  const knownFolders = {
    desktop: 'D:\\Users\\demo\\Desktop',
    downloads: 'D:\\Users\\demo\\Downloads',
    documents: 'D:\\Users\\demo\\Documents',
  };
  t.mock.method(winShell, 'send', async (action) => {
    assert.equal(action, 'get_drives');
    return { drives, knownFolders };
  });

  try {
    const result = await getWindowsDrivesFast(true);
    assert.equal(Array.isArray(result), true);
    assert.deepEqual(result.knownFolders, knownFolders);
    assert.equal(Object.prototype.propertyIsEnumerable.call(result, 'knownFolders'), false);
    assert.equal(Object.keys(result).includes('knownFolders'), false);
    assert.equal(JSON.stringify(result), JSON.stringify(drives));
    assert.deepEqual(getCachedWindowsDrives().knownFolders, knownFolders);
  } finally {
    resetDriveCache();
    winShell.isReady = prevReady;
    winShell.readyPromise = prevPromise;
  }
});

test('pickLocalFiles passes initialDir, enables DPI awareness + cursor screen positioning, and deduplicates concurrent picker launches', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows file picker');

  // 1) initialDir env injection + script assertions (Test-Path Container, no Directory]::Exists, DPI, cursor screen).
  const captured = [];
  const makeDeferredChild = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
    };
    return child;
  };

  let spawnCount = 0;
  let activeChild = null;
  const deferredSpawn = (_cmd, args, opts) => {
    spawnCount += 1;
    captured.push({ args, env: opts.env });
    activeChild = makeDeferredChild();
    return activeChild;
  };

  try {
    // Launch two concurrent calls -> single-flight must reuse exact same Promise and spawn only once.
    const p1 = pickLocalFiles({
      title: '选择附件',
      initialDir: '  D:\\Projects\\Demo  ',
      spawnImpl: deferredSpawn,
    });
    const p2 = pickLocalFiles({
      title: '重复点击',
      initialDir: 'C:\\Ignored',
      spawnImpl: deferredSpawn,
    });
    assert.strictEqual(p1, p2, 'concurrent pickLocalFiles calls must share a single in-flight Promise');
    assert.equal(spawnCount, 1, 'concurrent pickLocalFiles calls must spawn PowerShell only once');

    // A pre-aborted concurrent caller returns cancelled immediately without disturbing the active picker.
    const preAborted = new AbortController();
    preAborted.abort();
    const abortedWhileActive = await pickLocalFiles({
      signal: preAborted.signal,
      spawnImpl: deferredSpawn,
    });
    assert.deepEqual(abortedWhileActive, { cancelled: true, paths: [] });
    assert.equal(spawnCount, 1);

    // Resolve the active picker and verify both callers receive the same selected paths.
    const payload1 = Buffer.from(JSON.stringify({ cancelled: false, paths: ['D:\\Projects\\Demo\\a.txt'] }), 'utf8').toString('base64');
    activeChild.stdout.end(`${payload1}\n`);
    activeChild.emit('close', 0);

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.deepEqual(r1, { cancelled: false, paths: ['D:\\Projects\\Demo\\a.txt'] });
    assert.deepEqual(r2, r1);

    assert.equal(captured[0].env.WIN_EXPLORER_PICKER_TITLE, '选择附件');
    assert.equal(captured[0].env.WIN_EXPLORER_PICKER_INITIAL_DIR, 'D:\\Projects\\Demo');
    const encIdx = captured[0].args.indexOf('-EncodedCommand');
    assert.ok(encIdx >= 0);
    const decodedScript = Buffer.from(captured[0].args[encIdx + 1], 'base64').toString('utf16le');
    assert.equal(decodedScript.includes('Directory]::Exists'), false);
    assert.equal(
      decodedScript.includes('Test-Path -LiteralPath $env:WIN_EXPLORER_PICKER_INITIAL_DIR -PathType Container'),
      true
    );
    assert.equal(decodedScript.includes('$dlg.InitialDirectory = $env:WIN_EXPLORER_PICKER_INITIAL_DIR'), true);
    assert.equal(decodedScript.includes('SetProcessDpiAwarenessContext'), true);
    assert.equal(decodedScript.includes('SetProcessDPIAware'), true);
    assert.equal(decodedScript.includes('[WinExplorerPickerWatchdog]::EnableDpiAwareness()'), true);
    assert.equal(decodedScript.includes('[System.Windows.Forms.FormStartPosition]::Manual'), true);
    assert.equal(decodedScript.includes('[System.Windows.Forms.Screen]::FromPoint([System.Windows.Forms.Cursor]::Position).WorkingArea'), true);

    // 2) After settlement, subsequent call spawns fresh picker and omits WIN_EXPLORER_PICKER_INITIAL_DIR when blank.
    const p3 = pickLocalFiles({ initialDir: '   ', spawnImpl: deferredSpawn });
    assert.notStrictEqual(p3, p1);
    assert.equal(spawnCount, 2);
    assert.equal(Object.hasOwn(captured[1].env, 'WIN_EXPLORER_PICKER_INITIAL_DIR'), false);
    const payload2 = Buffer.from(JSON.stringify({ cancelled: true, paths: [] }), 'utf8').toString('base64');
    activeChild.stdout.end(`${payload2}\n`);
    activeChild.emit('close', 0);
    assert.deepEqual(await p3, { cancelled: true, paths: [] });

    // 3) Concurrent callers with independent AbortSignals: aborting one unblocks only that caller
    // without killing the shared dialog while another subscriber is active; killing occurs only when all abort.
    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    const sA = pickLocalFiles({ signal: ctrlA.signal, spawnImpl: deferredSpawn });
    const sB = pickLocalFiles({ signal: ctrlB.signal, spawnImpl: deferredSpawn });
    assert.equal(spawnCount, 3);
    const childShared = activeChild;

    ctrlA.abort();
    assert.deepEqual(await sA, { cancelled: true, paths: [] });
    assert.equal(childShared.killed, false, 'aborting caller A must not kill shared dialog while caller B waits');

    ctrlB.abort();
    assert.deepEqual(await sB, { cancelled: true, paths: [] });
    assert.equal(childShared.killed, true, 'aborting the last active subscriber must kill the shared picker process');

    // 4) Aborting a signal-bearing caller while a non-signal caller waits leaves the dialog alive for the non-signal caller.
    const ctrlC = new AbortController();
    const sC = pickLocalFiles({ signal: ctrlC.signal, spawnImpl: deferredSpawn });
    const sNoSig = pickLocalFiles({ spawnImpl: deferredSpawn });
    assert.equal(spawnCount, 4);
    const childKeep = activeChild;

    ctrlC.abort();
    assert.deepEqual(await sC, { cancelled: true, paths: [] });
    assert.equal(childKeep.killed, false, 'non-signal subscriber must keep shared dialog alive');
    const payload3 = Buffer.from(JSON.stringify({ cancelled: false, paths: ['D:\\keep.txt'] }), 'utf8').toString('base64');
    childKeep.stdout.end(`${payload3}\n`);
    childKeep.emit('close', 0);
    assert.deepEqual(await sNoSig, { cancelled: false, paths: ['D:\\keep.txt'] });
  } finally {
    disposeActivePickers();
  }
});

test('Batch 3 UX tail shell wrappers: multi-path revealInSystemExplorer, copyImageToSystemClipboard, and imageNameStyle forwarding', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows shell actions');
  const sent = [];
  t.mock.method(winShell, 'send', async (action, payload) => {
    sent.push([action, payload]);
    if (action === 'reveal') {
      return payload.paths
        ? { ok: true, mode: 'shell_multi', count: payload.paths.length, paths: payload.paths }
        : { ok: true, mode: 'sh_select', count: 1, paths: [payload.path] };
    }
    if (action === 'copy_image') {
      return { ok: true, path: payload.path, width: 320, height: 180, bytes: 4096, formats: ['PNG', 'DIB'] };
    }
    if (action === 'get_clipboard_files') {
      return { ok: true, kind: 'image', paths: ['C:\\dir\\pasted-20261215-120000.png'], text: '', truncated: false };
    }
    return { ok: true };
  });

  // 1) revealInSystemExplorer accepts string (backwards compat) and string[] (multi-path)
  const singleReveal = await revealInSystemExplorer('C:\\dir\\a.txt');
  assert.deepEqual(singleReveal, { engine: 'sh_select' });

  const multiReveal = await revealInSystemExplorer(['C:\\dir\\a.txt', 'C:\\dir\\b.txt']);
  assert.deepEqual(multiReveal, {
    engine: 'shell_multi',
    count: 2,
    paths: ['C:\\dir\\a.txt', 'C:\\dir\\b.txt'],
  });

  const singleArrReveal = await revealInSystemExplorer(['C:\\dir\\only.txt']);
  assert.equal(singleArrReveal.engine, 'sh_select');
  assert.equal(singleArrReveal.count, 1);

  await assert.rejects(() => revealInSystemExplorer([]), /缺少要定位的文件路径/);

  // 2) copyImageToSystemClipboard sends copy_image and validates empty path
  const imgMeta = await copyImageToSystemClipboard('C:\\dir\\shot.png');
  assert.deepEqual(imgMeta, {
    engine: 'win_clipboard_image',
    path: 'C:\\dir\\shot.png',
    width: 320,
    height: 180,
    bytes: 4096,
    formats: ['PNG', 'DIB'],
  });
  await assert.rejects(() => copyImageToSystemClipboard('   '), /缺少图片文件路径/);

  // 3) readFilesFromSystemClipboard forwards imageNameStyle='timestamp' and exposes path for kind='image'
  const clipImg = await readFilesFromSystemClipboard('C:\\dir', { preferText: false, imageNameStyle: 'timestamp' });
  assert.equal(clipImg.kind, 'image');
  assert.equal(clipImg.path, 'C:\\dir\\pasted-20261215-120000.png');
  assert.deepEqual(clipImg.paths, ['C:\\dir\\pasted-20261215-120000.png']);

  assert.deepEqual(sent, [
    ['reveal', { path: 'C:\\dir\\a.txt' }],
    ['reveal', { path: 'C:\\dir\\a.txt', paths: ['C:\\dir\\a.txt', 'C:\\dir\\b.txt'] }],
    ['reveal', { path: 'C:\\dir\\only.txt' }],
    ['copy_image', { path: 'C:\\dir\\shot.png' }],
    ['get_clipboard_files', { imageDir: 'C:\\dir', imageNameStyle: 'timestamp' }],
  ]);

  // 4) copyImageToSystemClipboard translates helper error messages into friendly Chinese errors
  t.mock.method(winShell, 'send', async () => {
    throw new Error('Image file exceeds 25 MB limit');
  });
  await assert.rejects(() => copyImageToSystemClipboard('C:\\dir\\huge.png'), /25 MB 上限/);

  t.mock.method(winShell, 'send', async () => {
    throw new Error('Unsupported or invalid image file');
  });
  await assert.rejects(() => copyImageToSystemClipboard('C:\\dir\\bad.txt'), /不支持或已损坏的图片格式/);
});

test('Batch 4B: encodeAsciiJsonLine, MTA winThumbWorker routing for makeImageThumb & listDirectoryFast, and Windows-only cleanup', async (t) => {
  // 1) encodeAsciiJsonLine escapes all non-ASCII (CJK, emoji, U+2028/U+2029) with zero Base64 inflation.
  const sample = {
    id: 42,
    action: 'make_image_thumb',
    path: 'D:\\测试目录\\图片_🚀.png',
    note: 'line1\u2028line2\u2029\x7f',
    dataUrl: `data:image/png;base64,${'A'.repeat(1000)}`,
  };
  const encoded = encodeAsciiJsonLine(sample);
  assert.equal(encoded.startsWith('{'), true);
  assert.equal(encoded.includes('\n') || encoded.includes('\r'), false);
  assert.equal(/^[\x20-\x7e]+$/.test(encoded), true, 'encoded line must be 100% pure printable ASCII');
  assert.equal(encoded.includes(`"dataUrl":"data:image/png;base64,${'A'.repeat(1000)}"`), true, 'ASCII dataUrl must have zero Base64 re-encoding bloat');
  assert.deepEqual(JSON.parse(encoded), sample);

  // 2) winThumbWorker uses -MTA, -ThumbWorker, Node idleTimeoutMs 60000, PS -IdleTimeoutMs 65000 (+5s safety net) and is NOT warmed up at import.
  assert.equal(winThumbWorker.apartment, 'MTA');
  assert.ok(winThumbWorker.args.includes('-MTA'));
  assert.equal(winThumbWorker.args.includes('-STA'), false);
  assert.ok(winThumbWorker.args.includes('-ThumbWorker'));
  assert.equal(winThumbWorker.idleTimeoutMs, 60000);
  const idleFlagIdx = winThumbWorker.args.indexOf('-IdleTimeoutMs');
  assert.ok(idleFlagIdx >= 0 && winThumbWorker.args[idleFlagIdx + 1] === '65000');

  // 3) makeImageThumb and listDirectoryFast route to winThumbWorker without blocking on main STA winShell;
  //    listDirectoryFast prewarms asynchronously and returns null when winThumbWorker is cold, busy, or disposed.
  const prevThumbReady = winThumbWorker.isReady;
  const prevThumbActive = winThumbWorker.activeSendCount;
  const prevThumbDisposed = winThumbWorker.disposed;
  let staCalls = 0;
  t.mock.method(winShell, 'send', async () => {
    staCalls += 1;
    return new Promise(() => {});
  });
  let thumbWarmUps = 0;
  t.mock.method(winThumbWorker, 'warmUp', () => {
    thumbWarmUps += 1;
  });
  const thumbCalls = [];
  t.mock.method(winThumbWorker, 'send', async (action, payload, timeoutMs) => {
    thumbCalls.push([action, payload, timeoutMs]);
    if (action === 'make_image_thumb') {
      return { ok: true, dataUrl: 'data:image/png;base64,AAAA', width: 64, height: 32, origWidth: 128, origHeight: 64 };
    }
    if (action === 'list_dir_fast') {
      return {
        ok: true,
        entries: [{ name: 'a.txt', isDirectory: false, isHidden: false, isSystem: false, size: 12, mtimeMs: 1700000000000, isSymlink: false, reparseTag: 0, isCloudPlaceholder: false }],
      };
    }
    return { ok: true };
  });

  try {
    const thumb = await makeImageThumb('D:\\测试\\a.png', { maxDim: 128 });
    assert.deepEqual(thumb, {
      dataUrl: 'data:image/png;base64,AAAA',
      width: 64,
      height: 32,
      origWidth: 128,
      origHeight: 64,
    });

    // Cold worker: listDirectoryFast must NOT block on cold-start; triggers async warmUp and returns null immediately.
    winThumbWorker.isReady = false;
    winThumbWorker.activeSendCount = 0;
    winThumbWorker.disposed = false;
    const coldList = await listDirectoryFast('D:\\测试', { includeHidden: false });
    assert.equal(coldList, null, 'cold winThumbWorker must return null so fs-browse falls back to Node readdir');
    assert.equal(thumbWarmUps, 1, 'cold listDirectoryFast must trigger async winThumbWorker.warmUp()');
    assert.equal(thumbCalls.length, 1, 'cold listDirectoryFast must not call winThumbWorker.send()');

    // Warm & idle worker: routes list_dir_fast to winThumbWorker.
    winThumbWorker.isReady = true;
    const fastList = await listDirectoryFast('D:\\测试', { includeHidden: true, maxEntries: 500, timeoutMs: 2500 });
    assert.equal(fastList.length, 1);
    assert.equal(fastList[0].name, 'a.txt');
    assert.equal(staCalls, 0, 'makeImageThumb and listDirectoryFast must NOT touch main STA winShell');
    assert.deepEqual(thumbCalls, [
      ['make_image_thumb', { path: 'D:\\测试\\a.png', maxDim: 128 }, 10000],
      ['list_dir_fast', { path: 'D:\\测试', includeHidden: true, maxEntries: 500 }, 2500],
    ]);

    // Warm but busy worker (e.g. OCR/thumbnail in flight): falls back immediately without queuing or re-warming.
    winThumbWorker.activeSendCount = 1;
    const busyList = await listDirectoryFast('D:\\测试', { includeHidden: false });
    assert.equal(busyList, null, 'busy winThumbWorker must return null to avoid head-of-line blocking');
    assert.equal(thumbWarmUps, 1);
    assert.equal(thumbCalls.length, 2);

    // Idle recycle drops isReady back to false -> next call again triggers async warmUp + immediate null fallback.
    winThumbWorker.activeSendCount = 0;
    winThumbWorker.isReady = false;
    const postIdleList = await listDirectoryFast('D:\\测试', { includeHidden: false });
    assert.equal(postIdleList, null);
    assert.equal(thumbWarmUps, 2);
    assert.equal(thumbCalls.length, 2);

    // Disposed worker returns null without warming up or sending.
    winThumbWorker.disposed = true;
    const disposedList = await listDirectoryFast('D:\\测试', { includeHidden: false });
    assert.equal(disposedList, null);
    assert.equal(thumbWarmUps, 2);
    assert.equal(thumbCalls.length, 2);
  } finally {
    winThumbWorker.isReady = prevThumbReady;
    winThumbWorker.activeSendCount = prevThumbActive;
    winThumbWorker.disposed = prevThumbDisposed;
  }

  // 4) Windows-only cleanup verified in server/shell.mjs and server/git.mjs.
  const shellSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'server', 'shell.mjs'), 'utf8');
  const gitSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'server', 'git.mjs'), 'utf8');
  assert.equal(shellSrc.includes('assertWindows'), false, 'redundant assertWindows() must be removed from server/shell.mjs');
  assert.equal(shellSrc.includes('IS_WIN'), false, 'unused IS_WIN must be removed from server/shell.mjs');
  assert.equal(gitSrc.includes('IS_WIN'), false, 'redundant IS_WIN must be removed from server/git.mjs');
});

test('Batch 4C: formatLockingProcessesHint, findLockingProcesses, resolveLnkTarget, makeShellThumb, ocrImageFile & getClipboardHistory', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows shell actions');

  // 1) formatLockingProcessesHint formatting and dedup
  assert.equal(formatLockingProcessesHint([]), '');
  assert.equal(formatLockingProcessesHint(null), '');
  assert.equal(
    formatLockingProcessesHint([
      { pid: 1234, name: 'notepad.exe' },
      { pid: 5678, name: 'code.exe' },
      { pid: 1234, name: 'notepad.exe' },
    ]),
    '占用进程：notepad.exe (PID 1234)、code.exe (PID 5678)'
  );

  // 2) findLockingProcesses routes via MTA winThumbWorker (not shared STA winShell), normalizes, dedups, and degrades to []
  const staSent = [];
  t.mock.method(winShell, 'send', async (action, payload, timeoutMs) => {
    staSent.push([action, payload, timeoutMs]);
    if (action === 'resolve_lnk') {
      return {
        ok: true,
        targetPath: 'C:\\Windows\\notepad.exe',
        arguments: 'demo.txt',
        workingDirectory: 'C:\\Work',
        description: 'Editor',
        iconLocation: 'C:\\Windows\\notepad.exe,0',
      };
    }
    if (action === 'make_shell_thumb') {
      return { ok: true, dataUrl: 'data:image/png;base64,AAAA', width: 128, height: 96 };
    }
    if (action === 'get_clipboard_history') {
      return {
        ok: true,
        enabled: true,
        items: [{ id: 'h1', timestampMs: 1700000000000, kind: 'text', preview: 'hello' }],
        materialized: { id: 'h1', kind: 'text', text: 'hello' },
      };
    }
    return { ok: true };
  });

  const mtaSent = [];
  t.mock.method(winThumbWorker, 'send', async (action, payload, timeoutMs) => {
    mtaSent.push([action, payload, timeoutMs]);
    if (action === 'find_locking_processes') {
      return {
        ok: true,
        processes: [
          { pid: 1234, name: 'notepad.exe', appType: 'main_window' },
          { pid: 1234, name: 'notepad.exe', appType: 'main_window' },
          { pid: 0, name: 'invalid' },
        ],
      };
    }
    if (action === 'ocr_image') {
      return { ok: true, text: 'line1\nline2', language: 'en-US', lineCount: 2 };
    }
    return { ok: true };
  });

  assert.deepEqual(await findLockingProcesses([]), []);
  assert.equal(staSent.length, 0);
  assert.equal(mtaSent.length, 0);

  const procs = await findLockingProcesses(['C:\\locked.txt'], { timeoutMs: 1500 });
  assert.deepEqual(procs, [{ pid: 1234, name: 'notepad.exe', appType: 'main_window' }]);

  const lnk = await resolveLnkTarget('C:\\demo.lnk', { timeoutMs: 2500 });
  assert.deepEqual(lnk, {
    targetPath: 'C:\\Windows\\notepad.exe',
    arguments: 'demo.txt',
    workingDirectory: 'C:\\Work',
    description: 'Editor',
    iconLocation: 'C:\\Windows\\notepad.exe,0',
  });
  await assert.rejects(() => resolveLnkTarget('  '), /缺少快捷方式路径/);

  const shThumb = await makeShellThumb('C:\\video.mp4', { maxEdge: 192, timeoutMs: 3500 });
  assert.deepEqual(shThumb, { dataUrl: 'data:image/png;base64,AAAA', width: 128, height: 96 });
  await assert.rejects(() => makeShellThumb(''), /缺少文件路径/);

  const ocr = await ocrImageFile('C:\\shot.png', { timeoutMs: 9000 });
  assert.deepEqual(ocr, { text: 'line1\nline2', language: 'en-US', lineCount: 2 });
  await assert.rejects(() => ocrImageFile(''), /缺少图片文件路径/);

  const hist = await getClipboardHistory({ limit: 8, saveDir: 'C:\\tmp', materializeId: 'h1', timeoutMs: 3200 });
  assert.deepEqual(hist, {
    enabled: true,
    items: [{ id: 'h1', timestampMs: 1700000000000, kind: 'text', preview: 'hello' }],
    materialized: { id: 'h1', kind: 'text', text: 'hello' },
  });

  assert.deepEqual(staSent, [
    ['resolve_lnk', { path: 'C:\\demo.lnk' }, 2500],
    ['make_shell_thumb', { path: 'C:\\video.mp4', maxEdge: 192 }, 3500],
    ['get_clipboard_history', { limit: 8, saveDir: 'C:\\tmp', materializeId: 'h1' }, 3200],
  ]);
  assert.deepEqual(mtaSent, [
    ['find_locking_processes', { paths: ['C:\\locked.txt'] }, 1500],
    ['ocr_image', { path: 'C:\\shot.png' }, 9000],
  ]);

  // Error/timeout path for findLockingProcesses must degrade cleanly to [] without touching or recycling STA winShell.
  let staTouchedOnLockTimeout = 0;
  t.mock.method(winShell, 'send', async () => {
    staTouchedOnLockTimeout += 1;
    throw new Error('STA winShell must not be touched by findLockingProcesses');
  });
  let staRecycled = 0;
  t.mock.method(winShell, 'recycle', () => {
    staRecycled += 1;
  });
  t.mock.method(winThumbWorker, 'send', async () => {
    const err = new Error('Win32 Shell helper request timed out (find_locking_processes)');
    err.timedOut = true;
    throw err;
  });
  assert.deepEqual(await findLockingProcesses(['C:\\locked.txt'], { timeoutMs: 1500 }), []);
  assert.equal(staTouchedOnLockTimeout, 0, 'findLockingProcesses must never touch STA winShell');
  assert.equal(staRecycled, 0, 'findLockingProcesses timeout must never recycle STA winShell');
});

test('Batch 4C: captureScreenClip polls clipboard sequence number, handles cancellation and timeout', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows shell actions');

  // 1) Happy path: seq changes on 2nd poll -> reads image with timestamp naming
  let seqReads = 0;
  const actions = [];
  t.mock.method(winShell, 'send', async (action, payload) => {
    actions.push([action, payload]);
    if (action === 'get_clipboard_seq') {
      seqReads += 1;
      return { ok: true, seq: seqReads >= 3 ? 42 : 41 };
    }
    if (action === 'launch_uri') {
      return { ok: true, uri: payload.uri };
    }
    if (action === 'get_clipboard_files') {
      return {
        ok: true,
        kind: 'image',
        paths: ['C:\\snips\\pasted-20261215-160000.png'],
        text: '',
        truncated: false,
      };
    }
    return { ok: true };
  });

  const captured = await captureScreenClip('C:\\snips', { timeoutMs: 2000, pollMs: 15 });
  assert.equal(captured.ok, true);
  assert.equal(captured.kind, 'image');
  assert.equal(captured.path, 'C:\\snips\\pasted-20261215-160000.png');
  assert.deepEqual(actions[0], ['get_clipboard_seq', {}]);
  assert.deepEqual(actions[1], ['launch_uri', { uri: 'ms-screenclip:' }]);
  assert.deepEqual(actions[actions.length - 1], [
    'get_clipboard_files',
    { imageDir: 'C:\\snips', imageNameStyle: 'timestamp' },
  ]);

  // 2) Timeout when clipboard sequence never changes returns timedOut: true
  t.mock.method(winShell, 'send', async (action) => {
    if (action === 'get_clipboard_seq') return { ok: true, seq: 100 };
    return { ok: true };
  });
  const timedOut = await captureScreenClip('C:\\snips', { timeoutMs: 60, pollMs: 15 });
  assert.deepEqual(timedOut, { ok: false, cancelled: true, timedOut: true });

  // 3) AbortSignal cancels mid-poll cleanly without timedOut
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 25);
  const aborted = await captureScreenClip('C:\\snips', { timeoutMs: 5000, pollMs: 200, signal: ac.signal });
  assert.deepEqual(aborted, { ok: false, cancelled: true });

  // 4) Transient non-image clipboard updates advance lastSeq (no redundant reads) and keep polling until image arrives
  const seqSteps = [200, 201, 201, 202, 203];
  let seqIdx = 0;
  let clipReadCalls = 0;
  t.mock.method(winShell, 'send', async (action) => {
    if (action === 'get_clipboard_seq') {
      const seq = seqSteps[Math.min(seqIdx, seqSteps.length - 1)];
      seqIdx += 1;
      return { ok: true, seq };
    }
    if (action === 'get_clipboard_files') {
      clipReadCalls += 1;
      if (clipReadCalls === 1) return { ok: true, kind: 'empty', paths: [], text: '', truncated: false };
      if (clipReadCalls === 2) return { ok: true, kind: 'text', paths: [], text: 'copied text', truncated: false };
      return {
        ok: true,
        kind: 'image',
        paths: ['C:\\snips\\pasted-after-text.png'],
        text: '',
        truncated: false,
      };
    }
    return { ok: true };
  });
  const afterNonImg = await captureScreenClip('C:\\snips', { timeoutMs: 1000, pollMs: 10 });
  assert.equal(afterNonImg.ok, true);
  assert.equal(afterNonImg.kind, 'image');
  assert.equal(afterNonImg.path, 'C:\\snips\\pasted-after-text.png');
  assert.equal(clipReadCalls, 3, 'duplicate seq 201 must not trigger redundant clipboard read');

  // 5) Non-image clipboard change with no subsequent image reads clipboard once and times out with timedOut: true
  let nonImgSeqReads = 0;
  let nonImgClipReads = 0;
  t.mock.method(winShell, 'send', async (action) => {
    if (action === 'get_clipboard_seq') {
      nonImgSeqReads += 1;
      return { ok: true, seq: nonImgSeqReads >= 2 ? 251 : 250 };
    }
    if (action === 'get_clipboard_files') {
      nonImgClipReads += 1;
      return { ok: true, kind: 'text', paths: [], text: 'only text', truncated: false };
    }
    return { ok: true };
  });
  const nonImgTimedOut = await captureScreenClip('C:\\snips', { timeoutMs: 70, pollMs: 10 });
  assert.deepEqual(nonImgTimedOut, { ok: false, cancelled: true, timedOut: true });
  assert.equal(nonImgClipReads, 1, 'same non-image seq must only be inspected once');

  // 6) Transient Clipboard is busy does NOT cancel and does NOT advance lastSeq, retrying the same seq until unlocked
  let busySeqCalls = 0;
  let busyClipCalls = 0;
  t.mock.method(winShell, 'send', async (action) => {
    if (action === 'get_clipboard_seq') {
      busySeqCalls += 1;
      return { ok: true, seq: busySeqCalls >= 2 ? 301 : 300 };
    }
    if (action === 'get_clipboard_files') {
      busyClipCalls += 1;
      if (busyClipCalls === 1) {
        throw new Error('Clipboard is busy (locked by another application): Access is denied');
      }
      if (busyClipCalls === 2) {
        throw new Error('Requested Clipboard operation did not succeed.');
      }
      return {
        ok: true,
        kind: 'image',
        paths: ['C:\\snips\\pasted-after-busy.png'],
        text: '',
        truncated: false,
      };
    }
    return { ok: true };
  });
  const afterBusy = await captureScreenClip('C:\\snips', { timeoutMs: 1000, pollMs: 10 });
  assert.equal(afterBusy.ok, true);
  assert.equal(afterBusy.kind, 'image');
  assert.equal(afterBusy.path, 'C:\\snips\\pasted-after-busy.png');
  assert.equal(busyClipCalls, 3, 'must retry reading same seq after transient Clipboard is busy errors');

  // 7) Non-busy fatal clipboard errors (e.g. >32 MB image) still propagate immediately
  let fatalSeqCalls = 0;
  t.mock.method(winShell, 'send', async (action) => {
    if (action === 'get_clipboard_seq') {
      fatalSeqCalls += 1;
      return { ok: true, seq: fatalSeqCalls >= 2 ? 401 : 400 };
    }
    if (action === 'get_clipboard_files') {
      throw new Error('Clipboard image exceeds 32 MB limit');
    }
    return { ok: true };
  });
  await assert.rejects(
    () => captureScreenClip('C:\\snips', { timeoutMs: 2000, pollMs: 10 }),
    /32 MB 上限/
  );
});

test('Batch 4C: detectFastSearchTools and runFastFileSearch (es->rg fallback, glob escaping, and real rg.exe)', async () => {
  resetFastSearchToolsCache();
  const detected = detectFastSearchTools({ forceRefresh: true });
  assert.equal(detected.es === null || typeof detected.es === 'string', true);
  assert.equal(detected.rg === null || typeof detected.rg === 'string', true);

  const tmpDir = fs.realpathSync.native(makeTempDir('win-explorer-fast-search-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'nested', 'alpha [1].txt'), 'ok', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'nested', 'important!note.txt'), 'ok', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'beta.md'), 'ok', 'utf8');
    const tmpHasDotAncestor = /(?:^|[\\/])\./.test(tmpDir.replace(/[\\/]+$/, ''));
    const safeTmpBase = tmpDir.replace(/[\\/]+$/, '').replace(/\s+/g, '?');
    const expectedHiddenExcludes = tmpHasDotAncestor
      ? [`!${safeTmpBase}\\.*`, `!${safeTmpBase}\\*\\.*`]
      : ['!\\.'];

    // Dot-prefixed rootDir must use root-scoped exclusions instead of '!\\.' so files inside rootDir stay visible
    const dotRootDir = path.join(tmpDir, '.dot-workspace');
    fs.mkdirSync(dotRootDir, { recursive: true });
    const safeDotBase = dotRootDir.replace(/[\\/]+$/, '').replace(/\s+/g, '?');
    const dotRootCalls = [];
    await runFastFileSearch(dotRootDir, 'beta', {
      includeHidden: false,
      detected: { es: 'C:\\Tools\\es.exe', rg: null },
      maxMatches: 10,
      execFileImpl: (exe, args, _opts, cb) => {
        dotRootCalls.push({ exe, args });
        cb(null, `${path.join(dotRootDir, 'beta.md')}\r\n`, '');
      },
    });
    assert.deepEqual(dotRootCalls[0].args, [
      '-path',
      dotRootDir,
      '-n',
      '11',
      `!${safeDotBase}\\.*`,
      `!${safeDotBase}\\*\\.*`,
      '--',
      'beta',
    ]);

    // Empty query or missing dir returns ok: false
    assert.deepEqual(await runFastFileSearch(tmpDir, '   '), { ok: false, engine: null, paths: [] });
    assert.deepEqual(await runFastFileSearch(path.join(tmpDir, 'missing'), 'alpha'), {
      ok: false,
      engine: null,
      paths: [],
    });

    // Mocked es.exe success (includeHidden: false adds root-scoped hidden exclusions; '/' normalized to '\')
    const execCalls = [];
    const mockEsOk = (exe, args, opts, cb) => {
      execCalls.push({ exe, args, opts });
      cb(null, `${path.join(tmpDir, 'beta.md')}\r\n`, '');
    };
    const esHit = await runFastFileSearch(tmpDir, 'nested/beta', {
      detected: { es: 'C:\\Tools\\es.exe', rg: 'C:\\Tools\\rg.exe' },
      maxMatches: 50,
      execFileImpl: mockEsOk,
    });
    assert.deepEqual(esHit, {
      ok: true,
      engine: 'es',
      paths: [path.join(tmpDir, 'beta.md')],
      truncated: false,
    });
    assert.deepEqual(execCalls[0].args, ['-path', tmpDir, '-n', '51', ...expectedHiddenExcludes, '--', 'nested\\beta']);

    // includeHidden: true omits hidden exclusion terms from es.exe args
    const esHiddenCalls = [];
    await runFastFileSearch(tmpDir, 'beta', {
      includeHidden: true,
      detected: { es: 'C:\\Tools\\es.exe', rg: null },
      maxMatches: 50,
      execFileImpl: (exe, args, _opts, cb) => {
        esHiddenCalls.push({ exe, args });
        cb(null, `${path.join(tmpDir, 'beta.md')}\r\n`, '');
      },
    });
    assert.deepEqual(esHiddenCalls[0].args, ['-path', tmpDir, '-n', '51', '--', 'beta']);

    // Drive-root es.exe search with includeHidden: false also excludes $RECYCLE.BIN & System Volume Information
    const driveRoot = path.parse(tmpDir).root;
    const driveBase = driveRoot.replace(/[\\/]+$/, '');
    const driveEsCalls = [];
    await runFastFileSearch(driveRoot, 'beta', {
      includeHidden: false,
      detected: { es: 'C:\\Tools\\es.exe', rg: null },
      maxMatches: 10,
      execFileImpl: (exe, args, _opts, cb) => {
        driveEsCalls.push({ exe, args });
        cb(null, `${path.join(tmpDir, 'beta.md')}\r\n`, '');
      },
    });
    assert.ok(driveEsCalls[0].args.includes('!\\.'));
    assert.ok(driveEsCalls[0].args.includes(`!${driveBase}\\$RECYCLE.BIN\\`));
    assert.ok(driveEsCalls[0].args.includes(`!${driveBase}\\System?Volume?Information\\`));

    // Everything operator queries bypass es.exe and fall through to rg.exe (or ok:false when rg is absent)
    for (const opQuery of ['!shell', 'a|b', 'ext:mjs', '*.txt', 'a?b', '<group>', '"quoted"']) {
      const opCalls = [];
      const opRes = await runFastFileSearch(tmpDir, opQuery, {
        detected: { es: 'C:\\Tools\\es.exe', rg: 'C:\\Tools\\rg.exe' },
        execFileImpl: (exe, args, _opts, cb) => {
          opCalls.push({ exe, args });
          cb(null, 'beta.md\n', '');
        },
      });
      assert.equal(opRes.ok, true, `operator query ${opQuery} should fall through to rg`);
      assert.equal(opRes.engine, 'rg', `operator query ${opQuery} must bypass es`);
      assert.equal(opCalls.length, 1);
      assert.equal(opCalls[0].exe, 'C:\\Tools\\rg.exe');

      const opNoRg = await runFastFileSearch(tmpDir, opQuery, {
        detected: { es: 'C:\\Tools\\es.exe', rg: null },
        execFileImpl: () => {
          assert.fail(`es.exe must not be invoked for operator query: ${opQuery}`);
        },
      });
      assert.deepEqual(opNoRg, { ok: false, engine: null, paths: [] });
    }

    // Mocked es.exe truncation detection: limit + 1 lines -> truncated: true & sliced to limit
    const esTruncated = await runFastFileSearch(tmpDir, 'beta', {
      detected: { es: 'C:\\Tools\\es.exe', rg: null },
      maxMatches: 2,
      execFileImpl: (_exe, args, _opts, cb) => {
        assert.deepEqual(args, ['-path', tmpDir, '-n', '3', ...expectedHiddenExcludes, '--', 'beta']);
        cb(null, `${path.join(tmpDir, 'a.md')}\r\n${path.join(tmpDir, 'b.md')}\r\n${path.join(tmpDir, 'c.md')}\r\n`, '');
      },
    });
    assert.deepEqual(esTruncated, {
      ok: true,
      engine: 'es',
      paths: [path.join(tmpDir, 'a.md'), path.join(tmpDir, 'b.md')],
      truncated: true,
    });

    // Leading-dash query still uses es.exe (protected by '--') when rg.exe is unavailable
    const dashEsCalls = [];
    const esDash = await runFastFileSearch(tmpDir, '-draft', {
      detected: { es: 'C:\\Tools\\es.exe', rg: null },
      maxMatches: 10,
      execFileImpl: (exe, args, _opts, cb) => {
        dashEsCalls.push({ exe, args });
        cb(null, `${path.join(tmpDir, '-draft.md')}\r\n`, '');
      },
    });
    assert.equal(esDash.ok, true);
    assert.equal(esDash.engine, 'es');
    assert.equal(esDash.truncated, false);
    assert.equal(dashEsCalls.length, 1);
    assert.deepEqual(dashEsCalls[0].args, ['-path', tmpDir, '-n', '11', ...expectedHiddenExcludes, '--', '-draft']);

    // Mocked es.exe IPC failure -> automatic fallback to rg.exe with --no-ignore & glob metachar escaping
    const fallbackCalls = [];
    const mockEsFailRgOk = (exe, args, opts, cb) => {
      fallbackCalls.push({ exe, args, opts });
      if (exe.endsWith('es.exe')) {
        const err = new Error('Everything IPC window not found');
        err.code = 8;
        cb(err, '', '');
        return;
      }
      cb(null, 'nested\\alpha [1].txt\n', '');
    };
    const rgFallback = await runFastFileSearch(tmpDir, 'alpha [1]', {
      includeHidden: true,
      detected: { es: 'C:\\Tools\\es.exe', rg: 'C:\\Tools\\rg.exe' },
      execFileImpl: mockEsFailRgOk,
    });
    assert.equal(rgFallback.ok, true);
    assert.equal(rgFallback.engine, 'rg');
    assert.equal(rgFallback.truncated, false);
    assert.deepEqual(rgFallback.paths, [path.join(tmpDir, 'nested', 'alpha [1].txt')]);
    assert.equal(fallbackCalls.length, 2);
    assert.ok(fallbackCalls[1].args.includes('--no-ignore'));
    assert.ok(fallbackCalls[1].args.includes('--hidden'));
    assert.ok(fallbackCalls[1].args.includes('**/*alpha [[]1[]]*'));

    // Mocked rg.exe truncation detection
    const rgTruncated = await runFastFileSearch(tmpDir, 'item', {
      tool: 'rg',
      maxMatches: 2,
      detected: { es: null, rg: 'C:\\Tools\\rg.exe' },
      execFileImpl: (_exe, args, _opts, cb) => {
        assert.ok(args.includes('--no-ignore'));
        cb(null, 'item1.txt\nitem2.txt\nitem3.txt\n', '');
      },
    });
    assert.deepEqual(rgTruncated, {
      ok: true,
      engine: 'rg',
      paths: [path.join(tmpDir, 'item1.txt'), path.join(tmpDir, 'item2.txt')],
      truncated: true,
    });

    // Mocked rg.exe zero matches (exit code 1 with empty stderr) returns ok: true, paths: [], truncated: false
    const mockRgZero = (_exe, _args, _opts, cb) => {
      const err = new Error('exit 1');
      err.code = 1;
      cb(err, '', '');
    };
    const rgEmpty = await runFastFileSearch(tmpDir, 'nothing', {
      tool: 'rg',
      detected: { es: null, rg: 'C:\\Tools\\rg.exe' },
      execFileImpl: mockRgZero,
    });
    assert.deepEqual(rgEmpty, { ok: true, engine: 'rg', paths: [], truncated: false });

    // Real rg.exe smoke test when installed on the host (including .gitignore'd files via --no-ignore)
    if (detected.rg) {
      fs.writeFileSync(path.join(tmpDir, '.gitignore'), 'ignored-alpha.txt\n', 'utf8');
      fs.writeFileSync(path.join(tmpDir, 'ignored-alpha.txt'), 'ignored', 'utf8');
      const realRg = await runFastFileSearch(tmpDir, 'alpha [1]', {
        tool: 'rg',
        detected,
      });
      assert.equal(realRg.ok, true);
      assert.equal(realRg.engine, 'rg');
      assert.equal(realRg.truncated, false);
      assert.deepEqual(
        realRg.paths.map((p) => p.toLowerCase()),
        [path.join(tmpDir, 'nested', 'alpha [1].txt').toLowerCase()]
      );
      const realRgIgnored = await runFastFileSearch(tmpDir, 'ignored-alpha', {
        tool: 'rg',
        detected,
      });
      assert.equal(realRgIgnored.ok, true);
      assert.equal(realRgIgnored.engine, 'rg');
      assert.deepEqual(
        realRgIgnored.paths.map((p) => p.toLowerCase()),
        [path.join(tmpDir, 'ignored-alpha.txt').toLowerCase()]
      );

      // Regression: '!' must not crash rg globset with '[!]', and nested subpath queries with '/' or '\' must match.
      const realRgBang = await runFastFileSearch(tmpDir, 'important!', {
        tool: 'rg',
        detected,
      });
      assert.equal(realRgBang.ok, true);
      assert.equal(realRgBang.engine, 'rg');
      assert.deepEqual(
        realRgBang.paths.map((p) => p.toLowerCase()),
        [path.join(tmpDir, 'nested', 'important!note.txt').toLowerCase()]
      );

      for (const subQuery of ['nested/alpha', 'nested\\alpha']) {
        const realRgSub = await runFastFileSearch(tmpDir, subQuery, {
          tool: 'rg',
          detected,
        });
        assert.equal(realRgSub.ok, true, `rg subpath query ${subQuery} must succeed`);
        assert.equal(realRgSub.engine, 'rg');
        assert.deepEqual(
          realRgSub.paths.map((p) => p.toLowerCase()),
          [path.join(tmpDir, 'nested', 'alpha [1].txt').toLowerCase()]
        );
      }
    }
  } finally {
    resetFastSearchToolsCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
