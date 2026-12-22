import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import {
  CARD_DIST_FILES,
  REPO_ROOT,
  VALID_CARDS,
  VALID_THEMES,
  buildChromiumLaunchArgs,
  buildHarnessHtml,
  buildMockPayloads,
  createCdpClient,
  createSamplePngBuffer,
  createSamplePngDataUrl,
  getBrowserCandidates,
  getThemeVariables,
  isValidPngBuffer,
  parseCliArgs,
  readPngDimensions,
  resolveBrowserPath,
  runSmokeSuite,
  terminateProcessTree,
  waitForDevToolsUrl,
} from '../scripts/browser-smoke.mjs';
import { checkZeroExternalDependencies } from '../scripts/doctor.mjs';

test('parseCliArgs handles defaults, filters, repeatable/comma values, and errors', () => {
  const defaults = parseCliArgs([], { rootDir: REPO_ROOT });
  assert.deepEqual(defaults.cards, VALID_CARDS);
  assert.deepEqual(defaults.themes, VALID_THEMES);
  assert.equal(defaults.screenshots, false);
  assert.equal(defaults.build, false);
  assert.equal(defaults.json, false);
  assert.equal(defaults.help, false);
  assert.equal(defaults.outDir, path.join(REPO_ROOT, 'docs'));

  const custom = parseCliArgs(
    [
      '--screenshots',
      '--build',
      '--json',
      '--card',
      'inline,question',
      '--card=inline',
      '--theme',
      'dark',
      '--out-dir',
      './tmp-shots',
      '--browser=C:\\custom\\msedge.exe',
    ],
    { rootDir: REPO_ROOT }
  );
  assert.deepEqual(custom.cards, ['inline', 'question']);
  assert.deepEqual(custom.themes, ['dark']);
  assert.equal(custom.screenshots, true);
  assert.equal(custom.build, true);
  assert.equal(custom.json, true);
  assert.equal(custom.outDir, path.resolve('./tmp-shots'));
  assert.equal(custom.browserPath, 'C:\\custom\\msedge.exe');

  assert.equal(parseCliArgs(['--help']).help, true);
  assert.equal(parseCliArgs(['-h']).help, true);

  assert.throws(() => parseCliArgs(['--card', 'unknown']), /Invalid card/);
  assert.throws(() => parseCliArgs(['--theme=sepia']), /Invalid theme/);
  assert.throws(() => parseCliArgs(['--card']), /Missing value for --card/);
  assert.throws(() => parseCliArgs(['--out-dir']), /Missing value for --out-dir/);
  assert.throws(() => parseCliArgs(['--bogus']), /Unknown argument/);
});

test('resolveBrowserPath honors explicit/env overrides and Windows Edge -> Chrome fallback order', () => {
  const fakeEnv = {
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    ProgramFiles: 'C:\\Program Files',
    LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local',
  };

  const candidates = getBrowserCandidates({ env: fakeEnv, platform: 'win32' });
  assert.equal(
    candidates[0],
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  );
  assert.ok(
    candidates.indexOf('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe') <
      candidates.indexOf('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  );

  // Fallback to Chrome when Edge is absent
  const chromeOnly = resolveBrowserPath({
    env: fakeEnv,
    platform: 'win32',
    existsSync: (p) => p === 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  });
  assert.equal(chromeOnly, 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');

  // Env override takes precedence over auto-detection
  const envPicked = resolveBrowserPath({
    env: { ...fakeEnv, WIN_EXPLORER_BROWSER: 'D:\\Portable\\chrome.exe' },
    platform: 'win32',
    existsSync: (p) => p === 'D:\\Portable\\chrome.exe',
  });
  assert.equal(envPicked, 'D:\\Portable\\chrome.exe');

  // Missing env override throws clearly
  assert.throws(
    () =>
      resolveBrowserPath({
        env: { ...fakeEnv, WIN_EXPLORER_BROWSER: 'D:\\Missing\\msedge.exe' },
        platform: 'win32',
        existsSync: () => false,
      }),
    /not found/
  );

  // Explicit path wins over env override
  const explicit = resolveBrowserPath({
    env: { ...fakeEnv, WIN_EXPLORER_BROWSER: 'D:\\Portable\\chrome.exe' },
    explicitPath: 'E:\\Edge\\msedge.exe',
    platform: 'win32',
    existsSync: (p) => p === 'E:\\Edge\\msedge.exe',
  });
  assert.equal(explicit, 'E:\\Edge\\msedge.exe');

  // Returns null if nothing found
  const none = resolveBrowserPath({
    env: fakeEnv,
    platform: 'win32',
    existsSync: () => false,
  });
  assert.equal(none, null);
});

test('pure-Node PNG generator emits valid PNG buffers with exact IHDR dimensions', () => {
  const darkBuf = createSamplePngBuffer({ width: 96, height: 64, theme: 'dark' });
  assert.equal(isValidPngBuffer(darkBuf), true);
  assert.deepEqual(readPngDimensions(darkBuf), { width: 96, height: 64 });

  const dataUrl = createSamplePngDataUrl({ width: 48, height: 32, theme: 'light' });
  assert.ok(dataUrl.startsWith('data:image/png;base64,'));
  const decoded = Buffer.from(dataUrl.slice('data:image/png;base64,'.length), 'base64');
  assert.equal(isValidPngBuffer(decoded), true);
  assert.deepEqual(readPngDimensions(decoded), { width: 48, height: 32 });

  assert.equal(isValidPngBuffer(Buffer.from('not-a-png')), false);
  assert.equal(readPngDimensions(Buffer.from('not-a-png')), null);
});

test('mock host payloads, theme tokens, and harness HTML match MCP App contracts', () => {
  const darkVars = getThemeVariables('dark');
  const lightVars = getThemeVariables('light');
  assert.notEqual(darkVars['--color-background-primary'], lightVars['--color-background-primary']);
  assert.equal(darkVars['--color-background-primary'], '#141416');
  assert.equal(lightVars['--color-background-primary'], '#ffffff');

  const payloads = buildMockPayloads({ theme: 'dark', nowMs: 1_700_000_000_000 });

  // Inline card checks
  const inlineSc = payloads.inline.toolResult.structuredContent;
  assert.equal(inlineSc.sourceMode, 'git');
  assert.equal(inlineSc.git.branch, 'main');
  assert.ok(inlineSc.git.ahead > 0 && inlineSc.git.behind > 0);
  const statusKeys = new Set(inlineSc.items.map((it) => it.status?.key));
  for (const expected of ['added', 'modified', 'deleted', 'renamed']) {
    assert.ok(statusKeys.has(expected), `inline items missing status "${expected}"`);
  }
  assert.ok(inlineSc.items.some((it) => it.location && it.location.includes('L')));
  assert.ok(inlineSc.items.some((it) => it.ext === '.png'));

  // Browser card checks
  const browserSc = payloads.browser.toolResult.structuredContent;
  assert.equal(browserSc.mode, 'directory');
  assert.equal(browserSc.listing.currentPath, 'D:\\workspace\\win-explorer');
  assert.ok(browserSc.listing.breadcrumbs.every((c) => typeof c.name === 'string' && c.name.length > 0));
  const exts = new Set(browserSc.listing.entries.map((e) => e.ext));
  for (const ext of ['.mjs', '.md', '.css', '.png']) {
    assert.ok(exts.has(ext), `browser entries missing extension "${ext}"`);
  }
  assert.equal(browserSc.prefs.previewPaneOpen, true);

  // Question card checks
  const qSc = payloads.question.toolResult.structuredContent;
  assert.equal(qSc.card.questions.length, 3);
  assert.deepEqual(
    qSc.card.questions.map((q) => q.type),
    ['single', 'multi', 'text']
  );
  assert.ok(qSc.card.files.some((f) => f.ext === '.png' && f.thumbDataUrl?.startsWith('data:image/png;base64,')));

  // Harness HTML checks
  for (const card of VALID_CARDS) {
    const html = buildHarnessHtml({ card, theme: 'dark', payloads });
    assert.ok(html.includes(`src="/card/${card}"`));
    assert.ok(html.includes('ui/initialize'));
    assert.ok(html.includes('ui/notifications/initialized'));
    assert.ok(html.includes('ui/notifications/tool-input'));
    assert.ok(html.includes('ui/notifications/tool-result'));
    assert.ok(html.includes('ui/notifications/size-changed'));
    assert.ok(html.includes('tools/call'));
  }
});

test('browser-smoke script and test comply with zero external dependency policy', () => {
  const { issues } = checkZeroExternalDependencies({ rootDir: REPO_ROOT });
  const relevant = issues.filter((msg) => msg.includes('browser-smoke'));
  assert.deepEqual(relevant, []);
});

test('createCdpClient fast-fails pending requests on WebSocket close/error/send-throw and unbinds listeners on dispose', async () => {
  const createFakeSocket = () => {
    const target = new EventTarget();
    const sent = [];
    const counts = { message: 0, close: 0, error: 0 };
    let throwOnSend = null;
    const origAdd = target.addEventListener.bind(target);
    const origRemove = target.removeEventListener.bind(target);
    const sock = {
      OPEN: 1,
      CLOSED: 3,
      readyState: 1,
      sent,
      counts,
      setThrowOnSend(err) {
        throwOnSend = err;
      },
      addEventListener(type, fn, opts) {
        if (Object.hasOwn(counts, type)) counts[type] += 1;
        origAdd(type, fn, opts);
      },
      removeEventListener(type, fn, opts) {
        if (Object.hasOwn(counts, type)) counts[type] -= 1;
        origRemove(type, fn, opts);
      },
      dispatch(type, detail = {}) {
        const ev = Object.assign(new Event(type), detail);
        target.dispatchEvent(ev);
      },
      send(data) {
        if (throwOnSend) throw throwOnSend;
        sent.push(JSON.parse(data));
      },
    };
    return sock;
  };

  // 1) Normal RPC resolution, event dispatch, and fast-fail on WebSocket close.
  const wsClose = createFakeSocket();
  const cdpClose = createCdpClient(wsClose);
  const events = [];
  const off = cdpClose.on('Runtime.consoleAPICalled', (params, sid) => events.push({ params, sid }));

  const okPromise = cdpClose.send('Page.enable', {}, 'sid-1', 15000);
  assert.equal(wsClose.sent.length, 1);
  wsClose.dispatch('message', { data: JSON.stringify({ id: wsClose.sent[0].id, result: { ok: true } }) });
  assert.deepEqual(await okPromise, { ok: true });

  wsClose.dispatch('message', {
    data: JSON.stringify({ method: 'Runtime.consoleAPICalled', params: { type: 'log' }, sessionId: 'sid-1' }),
  });
  assert.deepEqual(events, [{ params: { type: 'log' }, sid: 'sid-1' }]);
  off();

  const startedAt = Date.now();
  const inflightA = cdpClose.send('Runtime.evaluate', { expression: '1' }, 'sid-1', 15000);
  const inflightB = cdpClose.send('Page.captureScreenshot', {}, 'sid-1', 15000);
  wsClose.readyState = wsClose.CLOSED;
  wsClose.dispatch('close', { code: 1006, reason: 'browser crashed' });

  await assert.rejects(inflightA, /Runtime\.evaluate.*closed \(code=1006, reason=browser crashed\)/);
  await assert.rejects(inflightB, /Page\.captureScreenshot.*closed \(code=1006, reason=browser crashed\)/);
  assert.ok(Date.now() - startedAt < 2000, 'WS close must fast-fail pending calls without waiting for timeout');
  await assert.rejects(cdpClose.send('Browser.close'), /not open.*code=1006/);

  cdpClose.dispose();
  assert.deepEqual(wsClose.counts, { message: 0, close: 0, error: 0 });

  // 2) Fast-fail on WebSocket error and synchronous ws.send throw.
  const wsErr = createFakeSocket();
  const cdpErr = createCdpClient(wsErr);
  wsErr.setThrowOnSend(new Error('broken pipe'));
  await assert.rejects(cdpErr.send('Target.createTarget', {}), /send failed: broken pipe/);
  wsErr.setThrowOnSend(null);

  const pendingOnErr = cdpErr.send('Log.enable', {}, undefined, 15000);
  wsErr.dispatch('error', { message: 'ECONNRESET' });
  await assert.rejects(pendingOnErr, /Log\.enable.*WebSocket error: ECONNRESET/);
  cdpErr.dispose();
  assert.deepEqual(wsErr.counts, { message: 0, close: 0, error: 0 });
});

test('waitForDevToolsUrl detaches listeners and drains stderr, and terminateProcessTree kills process tree on Windows', async () => {
  // 1) waitForDevToolsUrl unbinds stderr data & child listeners and keeps stderr flowing (draining).
  const fakeChild = new EventEmitter();
  fakeChild.stderr = new PassThrough();
  const urlPromise = waitForDevToolsUrl(fakeChild, { launchTimeoutMs: 5000 });
  fakeChild.stderr.write('noise line\nDevTools listening on ws://127.0.0.1:43210/devtools/browser/test-id\n');
  const wsUrl = await urlPromise;
  assert.equal(wsUrl, 'ws://127.0.0.1:43210/devtools/browser/test-id');
  assert.equal(fakeChild.stderr.listenerCount('data'), 0, 'stderr data listener must be removed after DevTools URL is found');
  assert.equal(fakeChild.listenerCount('error'), 0);
  assert.equal(fakeChild.listenerCount('exit'), 0);
  assert.equal(fakeChild.stderr.readableFlowing, true, 'stderr must remain flowing/draining to prevent pipe buffer deadlock');
  // Writing > highWaterMark subsequent stderr output must drain promptly rather than stalling.
  const wroteWithoutBackpressure = fakeChild.stderr.write(Buffer.alloc(128 * 1024, 0x61));
  if (!wroteWithoutBackpressure) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('stderr pipe failed to drain after waitForDevToolsUrl')), 1000);
      fakeChild.stderr.once('drain', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  assert.equal(fakeChild.stderr.readableLength, 0, 'drained stderr buffer must be empty');
  fakeChild.stderr.end();

  // Early exit cleans up stderr listener as well.
  const dyingChild = new EventEmitter();
  dyingChild.stderr = new PassThrough();
  const diePromise = waitForDevToolsUrl(dyingChild, { launchTimeoutMs: 5000 });
  dyingChild.stderr.write('fatal init error\n');
  dyingChild.emit('exit', 1, null);
  await assert.rejects(diePromise, /Browser exited before DevTools ready \(code=1/);
  assert.equal(dyingChild.stderr.listenerCount('data'), 0);
  assert.equal(dyingChild.listenerCount('error'), 0);
  assert.equal(dyingChild.listenerCount('exit'), 0);
  dyingChild.stderr.end();

  // 2) terminateProcessTree uses taskkill on Windows, falls back to child.kill on failure, and uses SIGKILL on non-Windows.
  const winChild = new EventEmitter();
  winChild.pid = 42424;
  winChild.exitCode = null;
  winChild.signalCode = null;
  const winKills = [];
  winChild.kill = (sig) => {
    winKills.push(sig);
    return true;
  };
  const taskkillPids = [];
  const winDone = await terminateProcessTree(winChild, {
    platform: 'win32',
    waitExitMs: 500,
    runTaskkill: async (pid) => {
      taskkillPids.push(pid);
      setImmediate(() => {
        winChild.exitCode = 1;
        winChild.emit('exit', 1, null);
      });
      return true;
    },
  });
  assert.equal(winDone, true);
  assert.deepEqual(taskkillPids, [42424]);
  assert.deepEqual(winKills, [], 'should not invoke fallback kill when taskkill exits the child');

  // Windows fallback when taskkill fails.
  const fallbackChild = new EventEmitter();
  fallbackChild.pid = 51515;
  fallbackChild.exitCode = null;
  fallbackChild.signalCode = null;
  const fallbackSignals = [];
  fallbackChild.kill = (sig) => {
    fallbackSignals.push(sig);
    setImmediate(() => {
      fallbackChild.signalCode = sig || 'SIGTERM';
      fallbackChild.emit('exit', null, fallbackChild.signalCode);
    });
    return true;
  };
  const fbDone = await terminateProcessTree(fallbackChild, {
    platform: 'win32',
    waitExitMs: 500,
    runTaskkill: async () => false,
  });
  assert.equal(fbDone, true);
  assert.deepEqual(fallbackSignals, ['SIGKILL']);

  // Non-Windows skips taskkill and sends SIGKILL directly.
  const unixChild = new EventEmitter();
  unixChild.pid = 61616;
  unixChild.exitCode = null;
  unixChild.signalCode = null;
  const unixSignals = [];
  let unixTaskkillCalled = false;
  unixChild.kill = (sig) => {
    unixSignals.push(sig);
    setImmediate(() => {
      unixChild.signalCode = sig;
      unixChild.emit('exit', null, sig);
    });
    return true;
  };
  const unixDone = await terminateProcessTree(unixChild, {
    platform: 'linux',
    waitExitMs: 500,
    runTaskkill: async () => {
      unixTaskkillCalled = true;
      return true;
    },
  });
  assert.equal(unixDone, true);
  assert.equal(unixTaskkillCalled, false);
  assert.deepEqual(unixSignals, ['SIGKILL']);

  // Verify launchChromiumCdp ignores stdout so an unconsumed stdout pipe can never deadlock Edge on Windows.
  const smokeSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'browser-smoke.mjs'), 'utf8');
  assert.match(smokeSrc, /stdio:\s*\[\s*'ignore'\s*,\s*'ignore'\s*,\s*'pipe'\s*\]/);
});

test('buildChromiumLaunchArgs disables Edge WindowTabManager on Windows to prevent Task View ghost tabs', () => {
  const winArgs = buildChromiumLaunchArgs({ userDataDir: 'C:\\tmp\\smoke-win', platform: 'win32' });
  assert.ok(winArgs.includes('--headless=new'));
  assert.ok(winArgs.includes('--user-data-dir=C:\\tmp\\smoke-win'));
  assert.ok(winArgs.includes('--disable-extensions'));
  assert.ok(winArgs.includes('--disable-background-mode'));
  assert.ok(winArgs.includes('--disable-features=msWindowTabManagerPublic'));
  assert.equal(winArgs.at(-1), 'about:blank');

  const linuxArgs = buildChromiumLaunchArgs({ userDataDir: '/tmp/smoke-linux', platform: 'linux' });
  assert.ok(linuxArgs.includes('--headless=new'));
  assert.ok(linuxArgs.includes('--disable-extensions'));
  assert.ok(linuxArgs.includes('--disable-background-mode'));
  assert.ok(!linuxArgs.some((arg) => arg.includes('msWindowTabManagerPublic')));
  assert.equal(linuxArgs.at(-1), 'about:blank');
});

test('real Chromium smoke test runs all 4 cards across dark and light themes cleanly when browser is available', async (t) => {
  if (process.env.WIN_EXPLORER_FAST === '1') {
    t.skip('Skipped under WIN_EXPLORER_FAST=1');
    return;
  }
  if (typeof globalThis.WebSocket !== 'function') {
    t.skip('Node native WebSocket requires Node >= 22');
    return;
  }
  const browserBinary = resolveBrowserPath();
  if (!browserBinary) {
    t.skip('No local Chromium/Edge executable detected');
    return;
  }
  const missingDist = VALID_CARDS.filter((card) => !fs.existsSync(path.join(REPO_ROOT, CARD_DIST_FILES[card])));
  if (missingDist.length > 0) {
    t.skip(`Missing built dist artifacts: ${missingDist.join(', ')}`);
    return;
  }

  const summary = await runSmokeSuite({
    cards: VALID_CARDS,
    themes: VALID_THEMES,
    screenshots: false,
    browserPath: browserBinary,
    rootDir: REPO_ROOT,
  });

  assert.equal(summary.ok, true, JSON.stringify(summary.results, null, 2));
  assert.equal(summary.results.length, VALID_CARDS.length * VALID_THEMES.length);

  const byKey = new Map(summary.results.map((r) => [`${r.card}/${r.theme}`, r]));
  for (const card of VALID_CARDS) {
    for (const theme of VALID_THEMES) {
      const res = byKey.get(`${card}/${theme}`);
      assert.ok(res, `Missing smoke result for ${card}/${theme}`);
      assert.equal(res.ok, true, `${card}/${theme} failed: ${JSON.stringify(res.errors)}`);
      assert.deepEqual(res.errors, []);
      assert.ok(res.checks.includes('handshake+theme'), `${card}/${theme} missing handshake+theme`);
      if (card === 'inline') {
        assert.ok(res.checks.includes('rows(6)+gitMeta+thumb'), `${card}/${theme} missing initial inline checks`);
        assert.ok(res.checks.includes('statusFilter(3->6)'), `${card}/${theme} missing inline filter checks`);
        assert.ok(res.checks.some((c) => c.startsWith('diffPanel(')), `${card}/${theme} missing inline diff checks`);
      } else if (card === 'browser') {
        assert.ok(res.checks.includes('listing+splitPane+markdown'), `${card}/${theme} missing browser listing checks`);
        assert.ok(res.checks.includes('selectCode->previewUpdate'), `${card}/${theme} missing browser preview update checks`);
        assert.ok(res.checks.includes('grid<->list'), `${card}/${theme} missing browser grid toggle checks`);
      } else if (card === 'question') {
        assert.ok(res.checks.includes('questions(3)+refFiles(2)+thumb'), `${card}/${theme} missing question render checks`);
        assert.ok(res.checks.includes('clickOption(1->2->3/3)'), `${card}/${theme} missing question option checks`);
      } else if (card === 'card') {
        assert.ok(res.checks.includes('initialMetrics(1,280)+whenHidden'), `${card}/${theme} missing card initial checks`);
        assert.ok(res.checks.includes('slider+toggle+when+tabs+checklist+reset'), `${card}/${theme} missing card reactive checks`);
        assert.ok(res.checks.includes('ring+timeline+sort+inlineEdit+resetDot'), `${card}/${theme} missing card upgraded micro-interaction checks`);
      }
    }
  }
});
