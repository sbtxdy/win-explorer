import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { TARGETS } from '../scripts/build-ui.mjs';
import {
  MAX_HTML_PREVIEW_BYTES,
  buildHtmlPreviewCsp,
  createMediaServer,
  getMediaKind,
  getMediaMimeType,
  injectHtmlThemeShim,
  isAllowedOrigin,
  isHtmlExt,
  isMediaExt,
  parseByteRange,
  resolveMediaResourceCsp,
} from '../server/media-server.mjs';
import {
  APP_URI,
  INLINE_URI,
  PLUGIN_ROOT,
  QUESTION_URI,
  TIMEOUT_SENTINEL,
  resetRemoteProbeState,
  runRemoteIo,
} from '../server/paths.mjs';
import { TOOLS } from '../server/tools/index.mjs';
import { createPageSandbox } from './helpers/dom-sandbox.mjs';
import { makeTempDir } from './helpers/fixtures.mjs';
import { SAMPLE_DRIVES, createToolHarness } from './helpers/tool-harness.mjs';
import { emitToolResult, flush, reply } from './helpers/ui-host.mjs';

function httpRequest(url, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function startMcpServer(dataDir) {
  const child = spawn(process.execPath, [path.join(PLUGIN_ROOT, 'server', 'index.mjs'), `--data_dir=${dataDir}`], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const waiters = new Map();
  let nextId = 1;

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    const waiter = waiters.get(msg.id);
    if (waiter) {
      waiters.delete(msg.id);
      waiter(msg);
    }
  });

  function request(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`Timeout waiting for ${method}`));
      }, 10000);
      waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  return { child, rl, request };
}

test('media extension whitelist, byte range parser, and origin policy enforce strict boundaries', () => {
  assert.equal(isMediaExt('.mp4'), true);
  assert.equal(isMediaExt('MP3'), true);
  assert.equal(isMediaExt('.webm'), true);
  assert.equal(isMediaExt('.flac'), true);
  assert.equal(isMediaExt('.png'), false);
  assert.equal(isMediaExt('.txt'), false);
  assert.equal(isMediaExt('.exe'), false);
  assert.equal(isMediaExt(''), false);

  assert.equal(getMediaKind('D:\\clips\\demo.mp4'), 'video');
  assert.equal(getMediaKind('D:\\music\\track.m4a'), 'audio');
  assert.equal(getMediaKind('D:\\docs\\secret.txt'), null);
  assert.equal(getMediaMimeType('D:\\docs\\secret.txt'), null);
  assert.equal(getMediaMimeType('D:\\img\\pic.png'), null);
  assert.equal(getMediaMimeType('D:\\clips\\demo.mp4'), 'video/mp4');
  assert.equal(getMediaMimeType('D:\\music\\track.mp3'), 'audio/mpeg');

  assert.deepEqual(parseByteRange('bytes=0-9', 100), { invalid: false, start: 0, end: 9 });
  assert.deepEqual(parseByteRange('bytes=90-', 100), { invalid: false, start: 90, end: 99 });
  assert.deepEqual(parseByteRange('bytes=-10', 100), { invalid: false, start: 90, end: 99 });
  assert.deepEqual(parseByteRange('bytes=0-999', 100), { invalid: false, start: 0, end: 99 });
  assert.equal(parseByteRange('bytes=100-110', 100).invalid, true);
  assert.equal(parseByteRange('bytes=20-10', 100).invalid, true);
  assert.equal(parseByteRange('items=0-5', 100).invalid, true);
  assert.equal(parseByteRange('', 100), null);

  assert.equal(isAllowedOrigin(undefined), true);
  assert.equal(isAllowedOrigin('null'), true);
  assert.equal(isAllowedOrigin('http://127.0.0.1:4321'), true);
  assert.equal(isAllowedOrigin('http://localhost:8080'), true);
  assert.equal(isAllowedOrigin('vscode-webview://abc123'), true);
  assert.equal(isAllowedOrigin('antigravity://app'), true);
  assert.equal(isAllowedOrigin('https://evil.example'), false);
  assert.equal(isAllowedOrigin('http://192.168.1.5:8080'), false);
});

test('media server starts lazily, enforces whitelist & origin headers, streams 206 ranges, and auto-closes when idle', async () => {
  const tmpDir = makeTempDir('win-explorer-media-srv-');
  const videoPath = path.join(tmpDir, 'sample.mp4');
  const textPath = path.join(tmpDir, 'notes.txt');
  const imgPath = path.join(tmpDir, 'photo.png');
  const payload = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz');
  fs.writeFileSync(videoPath, payload);
  fs.writeFileSync(textPath, 'secret');
  fs.writeFileSync(imgPath, 'png');

  const srv = createMediaServer({ idleTimeoutMs: 60 });
  try {
    // Must not listen at creation.
    assert.equal(srv.isListening(), false);
    assert.equal(srv.getOrigin(), null);

    // Rejecting non-media extensions must NOT start the HTTP listener.
    await assert.rejects(() => srv.registerFile(textPath), /不支持的音视频格式/);
    await assert.rejects(() => srv.registerFile(imgPath), /不支持的音视频格式/);
    assert.equal(srv.isListening(), false);
    assert.equal(srv.getOrigin(), null);

    // Registering a whitelisted media file lazily starts the loopback server.
    const reg = await srv.registerFile(videoPath);
    assert.equal(srv.isListening(), true);
    assert.match(reg.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(reg.kind, 'video');
    assert.equal(reg.mime, 'video/mp4');
    assert.ok(reg.url.startsWith(`${reg.origin}/media/${reg.token}/`));

    // Full GET with no wildcard CORS header.
    const full = await httpRequest(reg.url, { headers: { Origin: 'null' } });
    assert.equal(full.status, 200);
    assert.equal(full.headers['content-type'], 'video/mp4');
    assert.equal(full.headers['accept-ranges'], 'bytes');
    assert.equal(full.headers['cross-origin-resource-policy'], 'cross-origin');
    assert.equal(full.headers['x-content-type-options'], 'nosniff');
    assert.equal(full.headers['access-control-allow-origin'], undefined);
    assert.deepEqual(full.body, payload);

    // HEAD request.
    const head = await httpRequest(reg.url, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers['content-length'], String(payload.length));
    assert.equal(head.body.length, 0);

    // 206 Partial Content byte range.
    const partial = await httpRequest(reg.url, { headers: { Range: 'bytes=10-19' } });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers['content-range'], `bytes 10-19/${payload.length}`);
    assert.equal(partial.headers['content-length'], '10');
    assert.equal(partial.body.toString('ascii'), 'ABCDEFGHIJ');

    // Suffix byte range.
    const suffix = await httpRequest(reg.url, { headers: { Range: 'bytes=-6' } });
    assert.equal(suffix.status, 206);
    assert.equal(suffix.body.toString('ascii'), 'uvwxyz');

    // Invalid range -> 416.
    const badRange = await httpRequest(reg.url, { headers: { Range: 'bytes=999-1000' } });
    assert.equal(badRange.status, 416);
    assert.equal(badRange.headers['content-range'], `bytes */${payload.length}`);

    // External origin rejected with 403.
    const evilOrigin = await httpRequest(reg.url, { headers: { Origin: 'https://evil.example' } });
    assert.equal(evilOrigin.status, 403);
    assert.equal(evilOrigin.headers['access-control-allow-origin'], undefined);

    // DNS rebinding / mismatched Host header rejected with 403.
    const evilHost = await httpRequest(reg.url, { headers: { Host: 'evil.example:8080' } });
    assert.equal(evilHost.status, 403);
    const localhostHost = await httpRequest(reg.url, { headers: { Host: `localhost:${new URL(reg.origin).port}` } });
    assert.equal(localhostHost.status, 403);

    // Non-GET/HEAD -> 405.
    const postRes = await httpRequest(reg.url, { method: 'POST' });
    assert.equal(postRes.status, 405);

    // Unknown token -> 404.
    const unknown = await httpRequest(`${reg.origin}/media/${'f'.repeat(48)}/fake.mp4`);
    assert.equal(unknown.status, 404);

    // Revoking token triggers idle auto-close and releases port; next register restarts seamlessly.
    assert.equal(srv.revokeToken(reg.token), true);
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(srv.isListening(), false);
    assert.equal(srv.getOrigin(), null);

    const reg2 = await srv.registerFile(videoPath);
    assert.equal(srv.isListening(), true);
    const resumed = await httpRequest(reg2.url);
    assert.equal(resumed.status, 200);
    assert.deepEqual(resumed.body, payload);
  } finally {
    srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('media server auto-closes after token TTL expires without manual revoke and validates symlink targets', async () => {
  const tmpDir = makeTempDir('win-explorer-media-ttl-sym-');
  const videoPath = path.join(tmpDir, 'clip.mp4');
  const secretPath = path.join(tmpDir, 'notes.txt');
  fs.writeFileSync(videoPath, Buffer.from('0123456789abcdef'));
  fs.writeFileSync(secretPath, 'top secret');

  // 1. TTL expiry triggers automatic idle shutdown even if revokeToken() is never called.
  const ttlSrv = createMediaServer({ ttlMs: 50, idleTimeoutMs: 40 });
  try {
    const reg = await ttlSrv.registerFile(videoPath);
    assert.equal(ttlSrv.isListening(), true);
    assert.equal((await httpRequest(reg.url)).status, 200);
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(ttlSrv.isListening(), false, 'server must auto-close after token TTL + idle timeout');
  } finally {
    ttlSrv.close();
  }

  // 2. Symlink pointing to a non-media file (.txt) is rejected before starting server or serving.
  const nonMediaSymSrv = createMediaServer({
    realpath: async () => secretPath,
  });
  try {
    await assert.rejects(() => nonMediaSymSrv.registerFile(videoPath), /不支持的音视频格式/);
    assert.equal(nonMediaSymSrv.isListening(), false);
  } finally {
    nonMediaSymSrv.close();
  }

  // 3. Symlink retargeted after registration (TOCTOU) is rejected with 403 on HTTP request.
  let dynamicTarget = videoPath;
  const toctouSrv = createMediaServer({
    realpath: async () => dynamicTarget,
  });
  try {
    const reg = await toctouSrv.registerFile(videoPath);
    assert.equal((await httpRequest(reg.url)).status, 200);
    dynamicTarget = secretPath;
    assert.equal((await httpRequest(reg.url)).status, 403);
  } finally {
    toctouSrv.close();
  }

  // 4. Local symlink pointing to a remote mapped drive inherits remote timeout protection (504 on slow stat).
  const origStat = fs.promises.stat;
  const remoteSymSrv = createMediaServer({
    realpath: async () => 'Z:\\offline\\clip.mp4',
  });
  try {
    resetRemoteProbeState();
    const reg = await remoteSymSrv.registerFile(videoPath, {
      knownDrives: SAMPLE_DRIVES,
      isRemote: false,
      remoteTimeoutMs: 40,
    });
    fs.promises.stat = async (p, ...rest) => {
      if (String(p).startsWith('Z:\\')) {
        await new Promise((r) => setTimeout(r, 200));
      }
      return origStat.call(fs.promises, p, ...rest);
    };
    const res = await httpRequest(reg.url);
    assert.equal(res.status, 504);
  } finally {
    fs.promises.stat = origStat;
    resetRemoteProbeState();
    remoteSymSrv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('media server returns 504 on remote stat/open timeout via runRemoteIo', async () => {
  const tmpDir = makeTempDir('win-explorer-media-remote-');
  const audioPath = path.join(tmpDir, 'track.mp3');
  fs.writeFileSync(audioPath, Buffer.from('ID3-test-audio-bytes'));
  // Media server resolves realpath before stat/open on remote targets, expanding Windows 8.3 temp paths (e.g. RUNNER~1).
  const realAudioPath = fs.realpathSync.native(audioPath);
  const isTargetAudio = (p) => {
    if (typeof p !== 'string') return false;
    const lower = p.toLowerCase();
    return lower === audioPath.toLowerCase() || lower === realAudioPath.toLowerCase();
  };

  const origStat = fs.promises.stat;
  const origOpen = fs.promises.open;
  const srv = createMediaServer();
  try {
    resetRemoteProbeState();
    const reg = await srv.registerFile(audioPath, { isRemote: true, remoteTimeoutMs: 40 });

    // 1. Slow stat -> 504.
    fs.promises.stat = async (p, ...rest) => {
      if (isTargetAudio(p)) {
        await new Promise((r) => setTimeout(r, 200));
      }
      return origStat.call(fs.promises, p, ...rest);
    };
    const statTimeoutRes = await httpRequest(reg.url);
    assert.equal(statTimeoutRes.status, 504);

    // 2. Fast stat + slow open -> 504 and leaked handle closed cleanly.
    fs.promises.stat = origStat;
    resetRemoteProbeState();
    let closedLeaked = false;
    fs.promises.open = async (p, ...rest) => {
      if (isTargetAudio(p)) {
        await new Promise((r) => setTimeout(r, 120));
        return {
          close: async () => {
            closedLeaked = true;
          },
        };
      }
      return origOpen.call(fs.promises, p, ...rest);
    };
    const openTimeoutRes = await httpRequest(reg.url);
    assert.equal(openTimeoutRes.status, 504);
    await new Promise((r) => setTimeout(r, 160));
    assert.equal(closedLeaked, true);
  } finally {
    fs.promises.stat = origStat;
    fs.promises.open = origOpen;
    resetRemoteProbeState();
    srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('prepare_media_stream and revoke_media_stream tools are app-only and serve media via MCP with exact single-port CSP', async () => {
  for (const toolName of ['prepare_media_stream', 'revoke_media_stream']) {
    const toolDef = TOOLS.find((t) => t.name === toolName);
    assert.ok(toolDef, `${toolName} should be registered in TOOLS`);
    assert.deepEqual(toolDef._meta?.ui?.visibility, ['app']);
  }

  const tmpDir = makeTempDir('win-explorer-media-tool-');
  const audioFile = path.join(tmpDir, 'voice.mp3');
  const textFile = path.join(tmpDir, 'readme.txt');
  fs.writeFileSync(audioFile, Buffer.from('ID3-sample-mp3-payload'));
  fs.writeFileSync(textFile, 'plain text');

  const mediaServer = createMediaServer();
  const harness = createToolHarness(tmpDir, { mediaServer });
  try {
    // Non-media rejected without starting server.
    const badExt = await harness.handle('prepare_media_stream', { path: textFile });
    assert.equal(badExt.isError, true);
    assert.equal(mediaServer.isListening(), false);

    // Directory rejected.
    const badDir = await harness.handle('prepare_media_stream', { path: tmpDir });
    assert.equal(badDir.isError, true);
    assert.equal(mediaServer.isListening(), false);

    const wav = path.join(tmpDir, 'sample.wav');
    const pcm = Buffer.alloc(264644);
    pcm.write('RIFF', 0);
    pcm.writeUInt32LE(pcm.length - 8, 4);
    pcm.write('WAVEfmt ', 8);
    pcm.writeUInt32LE(16, 16);
    pcm.writeUInt16LE(1, 20);
    pcm.writeUInt16LE(1, 22);
    pcm.writeUInt32LE(44100, 24);
    pcm.writeUInt32LE(88200, 28);
    pcm.writeUInt16LE(2, 32);
    pcm.writeUInt16LE(16, 34);
    pcm.write('data', 36);
    pcm.writeUInt32LE(pcm.length - 44, 40);
    fs.writeFileSync(wav, pcm);
    const small = (await harness.handle('prepare_media_stream', { path: wav, preferInline: true })).structuredContent.media;
    assert.equal(small.mime, 'audio/wav');
    assert.equal(small.url, undefined);
    assert.deepEqual(Buffer.from(small.dataBase64, 'base64'), pcm);
    assert.equal(mediaServer.isListening(), false);

    const large = path.join(tmpDir, 'large.wav');
    fs.writeFileSync(large, Buffer.alloc(512 * 1024 + 1));
    const fallback = (await harness.handle('prepare_media_stream', { path: large, preferInline: true })).structuredContent.media;
    assert.equal(fallback.dataBase64, undefined);
    assert.equal((await httpRequest(fallback.url, { headers: { Range: 'bytes=0-43' } })).status, 206);

    // Legacy callers may still explicitly request a stream.
    const okRes = await harness.handle('prepare_media_stream', { path: audioFile });
    assert.equal(okRes.isError, undefined);
    assert.equal(okRes.structuredContent.ok, true);
    assert.equal(okRes.structuredContent.media.kind, 'audio');
    assert.equal(okRes.structuredContent.media.mime, 'audio/mpeg');
    assert.equal(mediaServer.isListening(), true);

    const fetched = await httpRequest(okRes.structuredContent.media.url);
    assert.equal(fetched.status, 200);
    assert.equal(fetched.body.toString('ascii'), 'ID3-sample-mp3-payload');

    // revoke_media_stream revokes active token so subsequent fetch returns 404.
    const revokedRes = await harness.handle('revoke_media_stream', { token: okRes.structuredContent.media.token });
    assert.equal(revokedRes.isError, undefined);
    assert.equal(revokedRes.structuredContent.revoked, true);
    assert.equal((await httpRequest(okRes.structuredContent.media.url)).status, 404);
  } finally {
    mediaServer.close();
  }

  // End-to-end stdio MCP server check: resources/list stays lazy with no wildcard port;
  // resources/read(APP_URI) binds an exact single-port loopback origin matching prepare_media_stream.
  const srv = startMcpServer(tmpDir);
  try {
    await srv.request('initialize', { protocolVersion: '2025-03-26' });

    const resList = await srv.request('resources/list');
    const appMeta = resList.result.resources.find((r) => r.uri === APP_URI)._meta.ui;
    const inlineMeta = resList.result.resources.find((r) => r.uri === INLINE_URI)._meta.ui;
    const questionMeta = resList.result.resources.find((r) => r.uri === QUESTION_URI)._meta.ui;
    assert.equal(appMeta.csp, undefined, 'resources/list must stay lazy without wildcard port CSP');
    assert.equal(inlineMeta.csp, undefined);
    assert.equal(questionMeta.csp, undefined);

    const appRead = await srv.request('resources/read', { uri: APP_URI });
    const appDomains = appRead.result.contents[0]._meta.ui.csp?.resourceDomains;
    const appFrames = appRead.result.contents[0]._meta.ui.csp?.frameDomains;
    assert.equal(Array.isArray(appDomains), true);
    assert.equal(appDomains.length, 1);
    assert.match(appDomains[0], /^http:\/\/127\.0\.0\.1:\d+$/, 'CSP must bind an exact single port, never wildcard :*');
    assert.doesNotThrow(() => new URL(appDomains[0]), 'CSP resourceDomain must be a valid URL');
    assert.deepEqual(appFrames, appDomains, 'CSP frameDomains must bind the same single-port origin for sandboxed HTML Quick Look');
    const inlineRead = await srv.request('resources/read', { uri: INLINE_URI });
    assert.equal(inlineRead.result.contents[0]._meta.ui.csp, undefined);

    const streamCall = await srv.request('tools/call', {
      name: 'prepare_media_stream',
      arguments: { path: audioFile },
    });
    assert.equal(streamCall.result.isError, undefined);
    const streamUrl = streamCall.result.structuredContent.media.url;
    assert.ok(streamUrl.startsWith(`${appDomains[0]}/media/`), 'stream URL must match exact CSP single-port origin');
    const streamFetch = await httpRequest(streamUrl);
    assert.equal(streamFetch.status, 200);
    assert.equal(streamFetch.body.toString('ascii'), 'ID3-sample-mp3-payload');

    srv.child.stdin.end();
    await new Promise((resolve) => srv.child.once('exit', resolve));
  } finally {
    srv.rl.close();
    if (!srv.child.killed) srv.child.kill();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('browser app.html Quick Look streams video/audio, toggles playback rate, and cleans up on close', async () => {
  const browserTarget = TARGETS.find((t) => t.name === 'browser');
  const env = createPageSandbox(browserTarget, { loadScripts: false, strictIds: true });
  const revoked = [];
  env.sandbox.atob = atob;
  env.sandbox.Blob = Blob;
  env.sandbox.URL = {
    createObjectURL(blob) {
      assert.equal(blob.type, 'audio/mpeg');
      assert.equal(blob.size, 3);
      return 'blob:unit-test';
    },
    revokeObjectURL: (url) => revoked.push(url),
  };
  env.loadBuiltHtml(browserTarget.outPath);

  const initMsg = env.posted.find((m) => m.method === 'ui/initialize');
  assert.ok(initMsg);
  reply(env, initMsg.id, { hostCapabilities: { updateModelContext: {} }, hostContext: { theme: 'dark' } });
  await flush();

  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\media',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'media', path: 'D:\\media' }],
      entries: [
        { name: 'demo.mp4', path: 'D:\\media\\demo.mp4', ext: '.mp4', size: 4096, mtimeMs: 1700000000000, isDirectory: false },
        { name: 'song.mp3', path: 'D:\\media\\song.mp3', ext: '.mp3', size: 2048, mtimeMs: 1700000000000, isDirectory: false },
      ],
      totalCount: 2,
      truncated: false,
    },
    roots: [{ label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘' }],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  await flush();

  const doc = env.sandbox.document;
  const listContainer = env.elements.get('list-container');
  const qlBody = env.elements.get('ql-body');
  const rows = listContainer.querySelectorAll('.file-row');
  assert.equal(rows.length, 2);

  // Select .mp4 and press Space to open Quick Look.
  rows[0].dispatchEvent({ type: 'click', shiftKey: false, ctrlKey: false, metaKey: false });
  env.emitWindowEvent('keydown', { key: ' ', target: doc.body });
  await flush();

  const videoReq = env.posted.find(
    (m) => m.method === 'tools/call' && m.params?.name === 'prepare_media_stream' && m.params?.arguments?.path === 'D:\\media\\demo.mp4'
  );
  assert.ok(videoReq, 'Opening Quick Look on .mp4 should call prepare_media_stream');
  reply(env, videoReq.id, {
    structuredContent: {
      ok: true,
      media: {
        kind: 'video',
        url: 'http://127.0.0.1:41234/media/bbb/demo.mp4',
        mime: 'video/mp4',
        token: 'bbb',
        meta: { name: 'demo.mp4', path: 'D:\\media\\demo.mp4', ext: '.mp4', size: 4096, mtimeMs: 1700000000000, isDirectory: false },
      },
    },
  });
  await flush();

  const videoEl = qlBody.querySelector('.ql-media-video');
  assert.ok(videoEl, 'Should render <video> for .mp4');
  assert.equal(videoEl.tagName, 'VIDEO');
  assert.equal(videoEl.getAttribute('src'), 'http://127.0.0.1:41234/media/bbb/demo.mp4');

  // Toggle 1.5x speed button.
  const rateBtns = qlBody.querySelectorAll('.ql-media-rate');
  const rate15 = rateBtns.find((b) => b.dataset.rate === '1.5');
  assert.ok(rate15);
  rate15.dispatchEvent({ type: 'click' });
  assert.equal(videoEl.playbackRate, 1.5);
  assert.equal(rate15.getAttribute('aria-pressed'), 'true');

  // Closing Quick Look pauses, clears src via removeAttribute (without writing src = ''), and revokes token.
  let paused = false;
  let loaded = false;
  let wroteEmptySrc = false;
  Object.defineProperty(videoEl, 'src', {
    configurable: true,
    set(val) {
      if (val === '') wroteEmptySrc = true;
    },
    get() {
      return videoEl.getAttribute('src') || '';
    },
  });
  videoEl.pause = () => { paused = true; };
  videoEl.load = () => { loaded = true; };
  env.elements.get('btn-ql-close').dispatchEvent({ type: 'click' });
  await flush();
  assert.equal(paused, true);
  assert.equal(loaded, true);
  assert.equal(wroteEmptySrc, false, 'cleanup must not assign node.src = "" which triggers empty-URL error in Chromium');
  assert.equal(videoEl.getAttribute('src'), null);
  const revokeCall = env.posted.find(
    (m) => m.method === 'tools/call' && m.params?.name === 'revoke_media_stream' && m.params?.arguments?.token === 'bbb'
  );
  assert.ok(revokeCall, 'Closing Quick Look must revoke active media stream token');

  // Open audio Quick Look (.mp3).
  rows[1].dispatchEvent({ type: 'click', shiftKey: false, ctrlKey: false, metaKey: false });
  env.emitWindowEvent('keydown', { key: ' ', target: doc.body });
  await flush();

  const audioReq = env.posted.find(
    (m) => m.method === 'tools/call' && m.params?.name === 'prepare_media_stream' && m.params?.arguments?.path === 'D:\\media\\song.mp3'
  );
  assert.ok(audioReq, 'Opening Quick Look on .mp3 should call prepare_media_stream');
  assert.equal(audioReq.params.arguments.preferInline, true);
  reply(env, audioReq.id, {
    structuredContent: {
      ok: true,
      media: {
        kind: 'audio',
        dataBase64: 'SUQz',
        mime: 'audio/mpeg',
        meta: { name: 'song.mp3', path: 'D:\\media\\song.mp3', ext: '.mp3', size: 2048, mtimeMs: 1700000000000, isDirectory: false },
      },
    },
  });
  await flush();

  const audioEl = qlBody.querySelector('.ql-media-audio');
  assert.ok(audioEl, 'Should render <audio> for .mp3');
  assert.equal(audioEl.tagName, 'AUDIO');
  assert.equal(audioEl.getAttribute('src'), 'blob:unit-test');
  audioEl.error = { code: 2 };
  audioEl.dispatchEvent({ type: 'error' });
  assert.match(qlBody.querySelector('.ql-media-error').textContent, /无法读取音视频数据/);
  audioEl.error = { code: 3 };
  audioEl.dispatchEvent({ type: 'error' });
  assert.match(qlBody.querySelector('.ql-media-error').textContent, /无法解码/);
  env.elements.get('btn-ql-close').dispatchEvent({ type: 'click' });
  await flush();
  assert.deepEqual(revoked, ['blob:unit-test']);
});

test('local symlink realpath timeout does not poison local drive negative cache and resolveMediaResourceCsp degrades cleanly on bind failure', async () => {
  const tmpDir = makeTempDir('win-explorer-media-nocache-');
  const slowVideo = path.join(tmpDir, 'link.mp4');
  const okVideo = path.join(tmpDir, 'healthy.mp4');
  fs.writeFileSync(slowVideo, Buffer.from('0123456789abcdef'));
  fs.writeFileSync(okVideo, Buffer.from('fedcba9876543210'));

  // 1. Bind failure must degrade to null CSP without throwing -32603.
  let loggedErr = null;
  const degradedCsp = await resolveMediaResourceCsp(
    {
      ensureStarted: async () => {
        throw new Error('EACCES: loopback bind denied');
      },
    },
    (err) => {
      loggedErr = err;
    }
  );
  assert.equal(degradedCsp, null);
  assert.ok(loggedErr instanceof Error);
  assert.match(loggedErr.message, /EACCES/);

  // 2. Local symlink timeout during realpath probe must NOT poison drive negative cache for sibling local files.
  const srv = createMediaServer({
    realpath: async (p) => {
      if (p === slowVideo) {
        await new Promise((r) => setTimeout(r, 1500));
        return '\\\\offline-server\\share\\link.mp4';
      }
      return p;
    },
  });
  try {
    resetRemoteProbeState();
    await assert.rejects(
      () => srv.registerFile(slowVideo, { knownDrives: SAMPLE_DRIVES, isRemote: false, remoteTimeoutMs: 40 }),
      /超时/
    );

    const driveCheck = await runRemoteIo(okVideo, 1000, async () => 'local-drive-healthy');
    assert.notEqual(driveCheck, TIMEOUT_SENTINEL, 'Local drive negative cache must not be poisoned');
    assert.equal(driveCheck, 'local-drive-healthy');

    const okReg = await srv.registerFile(okVideo, { knownDrives: SAMPLE_DRIVES, isRemote: false });
    const res = await httpRequest(okReg.url, { headers: { Range: 'bytes=0-3' } });
    assert.equal(res.status, 206);
    assert.equal(res.body.toString('ascii'), 'fedc');
  } finally {
    resetRemoteProbeState();
    srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('aborted HTTP stream request mid-open closes FileHandle immediately and avoids activeStreams leak', async (t) => {
  const tmpDir = makeTempDir('win-explorer-media-abort-');
  const abortedPath = path.join(tmpDir, 'aborted.mp4');
  const healthyPath = path.join(tmpDir, 'healthy.mp4');
  const payloadA = Buffer.from('ABORT-TEST-PAYLOAD-0123456789');
  const payloadB = Buffer.from('HEALTHY-STREAM-PAYLOAD-ABCDEF');
  fs.writeFileSync(abortedPath, payloadA);
  fs.writeFileSync(healthyPath, payloadB);

  const srv = createMediaServer({ idleTimeoutMs: 60 });
  const origOpen = fs.promises.open;
  let openStartedResolve;
  const openStarted = new Promise((resolve) => { openStartedResolve = resolve; });
  let releaseOpenResolve;
  const releaseOpen = new Promise((resolve) => { releaseOpenResolve = resolve; });
  let handleClosedResolve;
  const handleClosed = new Promise((resolve) => { handleClosedResolve = resolve; });
  let closeCalls = 0;

  t.mock.method(fs.promises, 'open', async (p, ...rest) => {
    if (p === abortedPath) {
      const realHandle = await origOpen.call(fs.promises, p, ...rest);
      const realClose = realHandle.close.bind(realHandle);
      realHandle.close = async () => {
        closeCalls += 1;
        const res = await realClose();
        handleClosedResolve();
        return res;
      };
      openStartedResolve();
      await releaseOpen;
      return realHandle;
    }
    return origOpen.call(fs.promises, p, ...rest);
  });

  try {
    const regA = await srv.registerFile(abortedPath);
    const regB = await srv.registerFile(healthyPath);

    // Start request, wait until server enters fs.promises.open, then abort client connection before open resolves.
    const req = http.request(regA.url, { method: 'GET' });
    req.on('error', () => {});
    req.end();

    await openStarted;
    req.destroy();
    await new Promise((r) => setTimeout(r, 40));

    // Allow open to resolve after client already disconnected.
    releaseOpenResolve();
    await Promise.race([
      handleClosed,
      new Promise((_, reject) => setTimeout(() => reject(new Error('FileHandle.close() was not called after abort')), 1500)),
    ]);
    assert.ok(closeCalls >= 1, 'FileHandle must be closed immediately when client aborts mid-open');

    // File must not remain locked on Windows after abort.
    assert.doesNotThrow(() => fs.unlinkSync(abortedPath));

    // Subsequent 200 and 206 streaming requests still succeed cleanly.
    const fullB = await httpRequest(regB.url);
    assert.equal(fullB.status, 200);
    assert.deepEqual(fullB.body, payloadB);

    const rangeB = await httpRequest(regB.url, { headers: { Range: 'bytes=0-6' } });
    assert.equal(rangeB.status, 206);
    assert.equal(rangeB.body.toString('ascii'), 'HEALTHY');

    // Revoking all tokens must trigger idle auto-close, proving activeStreams returned to 0.
    srv.revokeToken(regA.token);
    srv.revokeToken(regB.token);
    const deadline = Date.now() + 1000;
    while (srv.isListening() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(srv.isListening(), false, 'idle close must fire after revoke, confirming activeStreams === 0');
  } finally {
    srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('local directory junction resolving to remote UNC is treated as remote without poisoning local drive negative cache', async (t) => {
  const tmpDir = makeTempDir('win-explorer-media-junc-');
  const localClip = path.join(tmpDir, 'clip.mp4');
  const localSibling = path.join(tmpDir, 'sibling.mp4');
  fs.writeFileSync(localClip, Buffer.from('0123456789abcdef'));
  fs.writeFileSync(localSibling, Buffer.from('fedcba9876543210'));

  const remoteUncTarget = '\\\\offline-media-nas\\share\\clip.mp4';
  const origStat = fs.promises.stat;
  const origOpen = fs.promises.open;
  const srv = createMediaServer({
    realpath: async (p) => (p === localClip ? remoteUncTarget : p),
  });

  t.mock.method(fs.promises, 'stat', async (p, ...rest) => {
    if (p === remoteUncTarget) {
      await new Promise((r) => setTimeout(r, 200));
    }
    return origStat.call(fs.promises, p, ...rest);
  });
  t.mock.method(fs.promises, 'open', async (p, ...rest) => {
    if (p === remoteUncTarget) {
      await new Promise((r) => setTimeout(r, 200));
    }
    return origOpen.call(fs.promises, p, ...rest);
  });

  try {
    resetRemoteProbeState();

    // 1. Register local path whose resolved realpath is remote UNC: HTTP stream applies remote timeout (504).
    const reg = await srv.registerFile(localClip, {
      knownDrives: SAMPLE_DRIVES,
      isRemote: false,
      remoteTimeoutMs: 40,
    });
    const res = await httpRequest(reg.url);
    assert.equal(res.status, 504);

    // Negative cache is populated for the remote UNC share, NOT for the local drive.
    const uncBlocked = await runRemoteIo('\\\\offline-media-nas\\share\\other.mp4', 500, async () => 'should-not-run');
    assert.equal(uncBlocked, TIMEOUT_SENTINEL, 'remote UNC root should enter negative cache after timeout');

    const localHealthy = await runRemoteIo(localSibling, 500, async () => 'local-drive-ok');
    assert.notEqual(localHealthy, TIMEOUT_SENTINEL, 'local drive negative cache must remain unpolluted');
    assert.equal(localHealthy, 'local-drive-ok');

    // 2. preferInline also respects remote timeout on UNC target without polluting local drive negative cache.
    resetRemoteProbeState();
    await assert.rejects(
      () => srv.registerFile(localClip, {
        preferInline: true,
        knownDrives: SAMPLE_DRIVES,
        isRemote: false,
        remoteTimeoutMs: 40,
      }),
      /超时/
    );
    const localHealthyAfterInline = await runRemoteIo(localSibling, 500, async () => 'local-still-ok');
    assert.equal(localHealthyAfterInline, 'local-still-ok');
  } finally {
    resetRemoteProbeState();
    srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('idle restart enforces single-port CSP lock on registerFile and allows port rotation only on resolveMediaResourceCsp', async () => {
  const tmpDir = makeTempDir('win-explorer-media-csp-lock-');
  const videoPath = path.join(tmpDir, 'demo.mp4');
  const payload = Buffer.from('CSP-SINGLE-PORT-MEDIA-BYTES');
  fs.writeFileSync(videoPath, payload);

  const srv = createMediaServer({ idleTimeoutMs: 40 });
  let blocker = null;
  try {
    // 1. Lock initial port p1 via resolveMediaResourceCsp (panel open).
    const csp1 = await resolveMediaResourceCsp(srv);
    assert.ok(csp1 && Array.isArray(csp1.resourceDomains) && csp1.resourceDomains.length === 1);
    const p1 = Number(new URL(csp1.resourceDomains[0]).port);
    assert.ok(p1 > 0);
    assert.equal(srv.isListening(), true);

    // 2. Wait for idle auto-close to release p1.
    const closeDeadline = Date.now() + 1500;
    while (srv.isListening() && Date.now() < closeDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(srv.isListening(), false, 'server must close after idleTimeoutMs');

    // 3. Occupy p1 with a temporary TCP server.
    blocker = net.createServer();
    await new Promise((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(p1, '127.0.0.1', resolve);
    });

    // 4. Normal registerFile must fail with Chinese port-occupied error and NEVER silently change port.
    await assert.rejects(
      () => srv.registerFile(videoPath),
      /本地流媒体端口已被占用.*重新打开/
    );
    assert.equal(srv.isListening(), false, 'registerFile must not silently bind a different port when CSP port is occupied');

    // 5. Re-calling resolveMediaResourceCsp (reopening panel) allows rotating to a fresh port p2 !== p1.
    const csp2 = await resolveMediaResourceCsp(srv);
    assert.ok(csp2 && Array.isArray(csp2.resourceDomains) && csp2.resourceDomains.length === 1);
    const p2 = Number(new URL(csp2.resourceDomains[0]).port);
    assert.ok(p2 > 0);
    assert.notEqual(p2, p1, 'resolveMediaResourceCsp must allocate a new port when locked p1 is busy');
    assert.equal(srv.isListening(), true);

    // 6. Subsequent registerFile binds cleanly to p2 and serves the file.
    const reg = await srv.registerFile(videoPath);
    assert.equal(reg.origin, csp2.resourceDomains[0]);
    const res = await httpRequest(reg.url);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, payload);
  } finally {
    if (blocker) {
      await new Promise((resolve) => blocker.close(() => resolve()));
    }
    srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('HTML sandbox preview enforces extension whitelist, CSP headers, route isolation, theme shim, and MCP tool boundary', async () => {
  assert.equal(isHtmlExt('.html'), true);
  assert.equal(isHtmlExt('HTM'), true);
  assert.equal(isHtmlExt('.svg'), false);
  assert.equal(isHtmlExt('.txt'), false);
  assert.equal(isHtmlExt('.mp4'), false);

  const staticCsp = buildHtmlPreviewCsp({ allowScripts: false });
  assert.equal(staticCsp.includes('script-src'), false);
  assert.ok(staticCsp.includes("connect-src 'none'"));
  assert.ok(staticCsp.includes("frame-src 'none'"));
  assert.ok(staticCsp.includes("form-action 'none'"));

  const scriptCsp = buildHtmlPreviewCsp({ allowScripts: true });
  assert.ok(scriptCsp.includes('https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js'));
  assert.ok(scriptCsp.includes("connect-src 'none'"));
  assert.ok(scriptCsp.includes("object-src 'none'"));

  // Theme shim skips commented <html> tags, <script> string literals, and quoted '>' attributes safely.
  const shimmed = injectHtmlThemeShim('<!-- <html> -->\n<!DOCTYPE html><html data-expr="a>b"><head><title>x</title></head><body>$&</body></html>', 'dark');
  assert.ok(shimmed.includes('<html data-expr="a>b" class="dark">'));
  assert.ok(shimmed.includes('data-win-explorer-theme-shim="1"'));
  assert.ok(shimmed.includes('--card: #1c1c1e'));
  assert.ok(shimmed.includes('<body>$&</body>'));

  const fragment = '<script>const tpl = "<!DOCTYPE html><html><head></head></html>";</script><div>hi</div>';
  const shimmedFrag = injectHtmlThemeShim(fragment, 'light');
  assert.ok(shimmedFrag.startsWith('<style data-win-explorer-theme-shim="1">'));
  assert.ok(shimmedFrag.includes('const tpl = "<!DOCTYPE html><html><head></head></html>";'), 'must never rewrite HTML tags inside <script> literals');

  const tmpDir = makeTempDir('win-explorer-html-srv-');
  const htmlPath = path.join(tmpDir, 'widget.html');
  const mediaPath = path.join(tmpDir, 'clip.mp4');
  const txtPath = path.join(tmpDir, 'secret.txt');
  const oversizedPath = path.join(tmpDir, 'huge.html');
  fs.writeFileSync(htmlPath, '<!DOCTYPE html><html><head></head><body><h1>Hello</h1></body></html>', 'utf8');
  fs.writeFileSync(mediaPath, Buffer.from('mp4-bytes'));
  fs.writeFileSync(txtPath, 'top-secret', 'utf8');
  fs.writeFileSync(oversizedPath, Buffer.alloc(MAX_HTML_PREVIEW_BYTES + 16, 0x20));

  const srv = createMediaServer({ idleTimeoutMs: 60 });
  try {
    // Rejecting non-HTML or oversized HTML must not start listener.
    await assert.rejects(() => srv.registerHtmlFile(txtPath), /不支持的 HTML 预览格式/);
    await assert.rejects(() => srv.registerHtmlFile(oversizedPath), /超过 4 MB/);
    assert.equal(srv.isListening(), false);

    // Register static HTML preview and media preview to verify strict route isolation.
    const staticReg = await srv.registerHtmlFile(htmlPath, { allowScripts: false, theme: 'light' });
    const scriptReg = await srv.registerHtmlFile(htmlPath, { allowScripts: true, theme: 'dark' });
    const mediaReg = await srv.registerFile(mediaPath);

    const staticRes = await httpRequest(staticReg.url);
    assert.equal(staticRes.status, 200);
    assert.equal(staticRes.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(staticRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(staticRes.headers['content-security-policy'].includes('script-src'), false);
    assert.ok(staticRes.headers['permissions-policy'].includes('camera=()'));
    assert.ok(staticRes.body.toString('utf8').includes('<html class="light">'));

    const scriptRes = await httpRequest(scriptReg.url);
    assert.equal(scriptRes.status, 200);
    assert.ok(scriptRes.headers['content-security-policy'].includes('tailwindcss.min.js'));
    assert.ok(scriptRes.body.toString('utf8').includes('<html class="dark">'));

    // Cross-route token replay must return 404.
    const crossHtmlOnMedia = await httpRequest(`${staticReg.origin}/media/${staticReg.token}/widget.html`);
    const crossMediaOnHtml = await httpRequest(`${mediaReg.origin}/html/${mediaReg.token}/clip.mp4`);
    assert.equal(crossHtmlOnMedia.status, 404);
    assert.equal(crossMediaOnHtml.status, 404);

    // Tool harness check: prepare_html_preview is app-only and revoke_media_stream invalidates its token.
    const toolSchema = TOOLS.find((t) => t.name === 'prepare_html_preview');
    assert.deepEqual(toolSchema?._meta?.ui?.visibility, ['app']);
    const harness = createToolHarness(tmpDir, { mediaServer: srv, drives: SAMPLE_DRIVES });
    const prepRes = await harness.handle('prepare_html_preview', { path: htmlPath, allowScripts: true, theme: 'dark' });
    assert.equal(prepRes.isError, undefined);
    assert.equal(prepRes.structuredContent.html.allowScripts, true);
    assert.equal((await httpRequest(prepRes.structuredContent.html.url)).status, 200);

    const revRes = await harness.handle('revoke_media_stream', { token: prepRes.structuredContent.html.token });
    assert.equal(revRes.structuredContent.revoked, true);
    assert.equal((await httpRequest(prepRes.structuredContent.html.url)).status, 404);
  } finally {
    srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
