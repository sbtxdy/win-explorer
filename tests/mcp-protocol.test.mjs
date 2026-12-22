import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { PLUGIN_ROOT, readPluginVersion } from '../server/paths.mjs';
import { makeTempDir } from './helpers/fixtures.mjs';

function startServer(dataDir) {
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

  function notify(method, params = {}) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  return { child, rl, request, notify, waiters };
}

test('MCP stdio server handles handshake, tools, resources, validation, and drains in-flight work on EOF', async () => {
  const tmpDir = makeTempDir('win-explorer-mcp-');
  const sampleFile = path.join(tmpDir, 'sample.md');
  fs.writeFileSync(sampleFile, '# hello', 'utf8');

  const srv = startServer(tmpDir);
  try {
    const init = await srv.request('initialize', { protocolVersion: '2025-03-26' });
    assert.equal(init.result.serverInfo.name, 'win-explorer');
    assert.equal(init.result.serverInfo.version, readPluginVersion());

    const pong = await srv.request('ping');
    assert.deepEqual(pong.result, {});

    const toolsRes = await srv.request('tools/list');
    const toolNames = toolsRes.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes('show_files_inline'));
    const askCard = toolsRes.result.tools.find((tool) => tool.name === 'ask_card');
    assert.ok(askCard);
    const askCardFields = askCard.inputSchema.properties;
    assert.deepEqual(askCardFields.questions.items.properties.options.items, {
      type: 'object',
      properties: {
        value: { type: 'string' },
        label: { type: 'string' },
        hint: { type: 'string' },
        recommended: { type: 'boolean', description: '设为推荐项' },
      },
      required: ['label'],
    });
    assert.equal(askCardFields.questions.items.properties.recommended.type, 'string');
    assert.deepEqual(askCardFields.files.items, {
      type: 'object',
      properties: {
        path: { type: 'string' },
        note: { type: 'string' },
        line: { type: 'integer', description: '起始行号' },
        gitBase: { type: 'string', description: '可选 git 比较基准，点击参考文件可查看差异' },
      },
      required: ['path'],
    });
    const openBrowser = toolsRes.result.tools.find((tool) => tool.name === 'open_explorer_browser');
    assert.ok(openBrowser);
    assert.equal(openBrowser.annotations?.readOnlyHint, true);
    assert.deepEqual(openBrowser._meta['com.google.antigravity/ui'].entrypoints, [
      { type: 'aux_pane', title: '文件浏览器', hideFloatingComposer: true },
      { type: 'global', title: '文件浏览器' },
    ]);
    const revealTool = toolsRes.result.tools.find((tool) => tool.name === 'reveal_in_explorer');
    assert.equal(revealTool?.annotations?.readOnlyHint, true);
    assert.ok(toolNames.includes('open_terminal'));
    for (const removedTool of [
      'inspect_pdf_file',
      'render_pdf_page',
      'inspect_sqlite_file',
      'list_archive_entries',
      'read_archive_entry',
      'prepare_media_stream',
      'revoke_media_stream',
      'set_browser_target',
      'consume_browser_target',
    ]) {
      assert.equal(
        toolNames.includes(removedTool),
        false,
        `removed tool "${removedTool}" must not be exposed in tools/list`
      );
    }

    const resList = await srv.request('resources/list');
    assert.equal(resList.result.resources.length, 4);
    const appResource = resList.result.resources.find((r) => r.uri === 'ui://win-explorer/app.html');
    assert.ok(appResource);
    assert.equal(appResource._meta.ui.prefersBorder, false);
    assert.deepEqual(appResource._meta.ui.csp, { resourceDomains: ['https://www.gstatic.com'] });
    assert.equal(appResource._meta.ui.csp.frameDomains, undefined);
    assert.equal(JSON.stringify(appResource._meta.ui.csp).includes('127.0.0.1'), false);
    for (const otherUri of [
      'ui://win-explorer/inline.html',
      'ui://win-explorer/question.html',
      'ui://win-explorer/card.html',
    ]) {
      const otherRes = resList.result.resources.find((r) => r.uri === otherUri);
      assert.ok(otherRes);
      assert.equal(otherRes._meta.ui.csp, undefined);
    }

    const appHtml = await srv.request('resources/read', { uri: 'ui://win-explorer/app.html' });
    assert.equal(appHtml.result.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.equal(appHtml.result.contents[0]._meta.ui.prefersBorder, false);
    assert.deepEqual(appHtml.result.contents[0]._meta.ui.csp, { resourceDomains: ['https://www.gstatic.com'] });
    assert.equal(appHtml.result.contents[0]._meta.ui.csp.frameDomains, undefined);
    assert.equal(JSON.stringify(appHtml.result.contents[0]._meta.ui.csp).includes('127.0.0.1'), false);
    assert.ok(appHtml.result.contents[0].text.includes('WinExplorerRpc'));

    const inlineHtml = await srv.request('resources/read', { uri: 'ui://win-explorer/inline.html' });
    assert.equal(inlineHtml.result.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.equal(inlineHtml.result.contents[0]._meta.ui.prefersBorder, true);
    assert.equal(inlineHtml.result.contents[0]._meta.ui.csp, undefined);
    assert.ok(inlineHtml.result.contents[0].text.includes('WinExplorerRpc'));

    const questionHtml = await srv.request('resources/read', { uri: 'ui://win-explorer/question.html' });
    assert.equal(questionHtml.result.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.equal(questionHtml.result.contents[0]._meta.ui.prefersBorder, true);

    const cardHtml = await srv.request('resources/read', { uri: 'ui://win-explorer/card.html' });
    assert.equal(cardHtml.result.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.equal(cardHtml.result.contents[0]._meta.ui.prefersBorder, true);
    assert.equal(cardHtml.result.contents[0]._meta.ui.csp, undefined);
    assert.ok(cardHtml.result.contents[0].text.includes('WinExplorerRpc'));
    assert.equal(questionHtml.result.contents[0]._meta.ui.csp, undefined);
    assert.ok(questionHtml.result.contents[0].text.includes('Win Explorer Question Card'));

    const missingRes = await srv.request('resources/read', { uri: 'ui://win-explorer/missing.html' });
    assert.equal(missingRes.error.code, -32602);

    const badList = await srv.request('tools/call', {
      name: 'list_directory',
      arguments: { path: path.join(tmpDir, 'does-not-exist-xyz') },
    });
    assert.equal(badList.result.isError, true);

    const fileList = await srv.request('tools/call', {
      name: 'list_directory',
      arguments: { path: sampleFile },
    });
    assert.equal(fileList.result.isError, undefined);
    assert.equal(fileList.result.structuredContent.highlightPath.toLowerCase(), sampleFile.toLowerCase());

    const openRes = await srv.request('tools/call', {
      name: 'open_explorer_browser',
      arguments: { path: path.join(tmpDir, 'nope.md') },
    });
    assert.equal(openRes.result.structuredContent.highlightPath, null);

    // Pipelined EOF drain: send a tool call and close stdin immediately; response must arrive before exit(0).
    const exitPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Server did not exit after stdin EOF')), 4000);
      srv.child.once('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    const finalCallPromise = srv.request('tools/call', {
      name: 'show_files_inline',
      arguments: {
        title: 'EOF 排空测试',
        items: [{ path: sampleFile, status: 'added', note: '测试备注' }],
      },
    });
    srv.child.stdin.end();

    const inlineRes = await finalCallPromise;
    assert.equal(inlineRes.result.structuredContent.items[0].status.label, '新增');
    assert.equal(inlineRes.result.structuredContent.items[0].note, '测试备注');

    const exitCode = await exitPromise;
    assert.equal(exitCode, 0);
  } finally {
    srv.rl.close();
    if (!srv.child.killed) srv.child.kill();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('MCP stdio server guards outbound payloads under 1 MiB and honors notifications/cancelled', async () => {
  const tmpDir = makeTempDir('win-explorer-mcp-guard-');
  const dataDir = path.join(tmpDir, 'data');
  const bigDir = path.join(tmpDir, 'd_' + '目'.repeat(40));
  fs.mkdirSync(bigDir, { recursive: true });
  // 1000 entries with UTF-8 CJK names (~1.1 MiB raw JSON within list_directory's default limit) -> triggers 850 KiB guard.
  const pad = '测'.repeat(120);
  for (let i = 0; i < 1000; i += 1) {
    fs.writeFileSync(path.join(bigDir, `f_${String(i).padStart(4, '0')}_${pad}.txt`), '');
  }

  const srv = startServer(dataDir);
  try {
    await srv.request('initialize', { protocolVersion: '2025-03-26' });

    // 1) Oversized list_directory response (> 1 MiB raw) must be trimmed under 950 KiB with truncation metadata.
    const bigRes = await srv.request('tools/call', {
      name: 'list_directory',
      arguments: { path: bigDir },
    });
    assert.equal(bigRes.result.isError, undefined);
    const wireBytes = Buffer.byteLength(JSON.stringify(bigRes), 'utf8');
    assert.ok(wireBytes <= 950 * 1024, `guarded response must fit under 950 KiB (got ${wireBytes})`);
    const listing = bigRes.result.structuredContent?.listing;
    assert.ok(listing, 'listing must remain intact after outbound trim');
    assert.equal(listing.truncated, true);
    assert.ok(listing.omittedCount > 0 && listing.entries.length < 1000);

    // 2) notifications/cancelled aborts an in-flight request without emitting a response, while later requests succeed.
    const cancelId = 9001;
    let cancelledResponse = null;
    srv.waiters.set(cancelId, (msg) => {
      cancelledResponse = msg;
    });
    srv.child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: cancelId,
        method: 'tools/call',
        params: {
          name: 'show_files_inline',
          arguments: { paths: ['\\\\192.0.2.1\\offline-cancel-probe\\sample.txt'] },
        },
      })}\n`
    );
    srv.notify('notifications/cancelled', { requestId: cancelId, reason: 'user-cancelled' });

    const pong = await srv.request('ping');
    assert.deepEqual(pong.result, {});
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(cancelledResponse, null, 'cancelled in-flight tools/call must not emit a JSON-RPC response');

    // 3) resources/templates/list advertises dynamic win-explorer://file/{token} and diff/{token} templates,
    //    and create_context_resource_links + resources/read completes the dynamic MCP resource_link round-trip.
    const tplRes = await srv.request('resources/templates/list', {});
    const uris = (tplRes.result?.resourceTemplates || []).map((t) => t.uriTemplate);
    assert.ok(uris.includes('win-explorer://file/{token}'));
    assert.ok(uris.includes('win-explorer://diff/{token}'));

    const demoFile = path.join(tmpDir, 'demo-rl.txt');
    fs.writeFileSync(demoFile, 'alpha\nbeta\ngamma\n', 'utf8');
    const rlCall = await srv.request('tools/call', {
      name: 'create_context_resource_links',
      arguments: {
        items: [
          { kind: 'file', path: demoFile, location: 'L2' },
          { kind: 'file', path: demoFile, location: 'L2:3' },
        ],
      },
    });
    const issuedLink = rlCall.result?.structuredContent?.links?.[0];
    const issuedColLink = rlCall.result?.structuredContent?.links?.[1];
    assert.ok(issuedLink && issuedLink.type === 'resource_link');
    assert.ok(issuedColLink && issuedColLink.type === 'resource_link');
    const dynRead = await srv.request('resources/read', { uri: issuedLink.uri });
    assert.equal(dynRead.error, undefined);
    assert.match(dynRead.result?.contents?.[0]?.text || '', /> 2: beta/);
    const dynColRead = await srv.request('resources/read', { uri: issuedColLink.uri });
    assert.equal(dynColRead.error, undefined);
    assert.match(dynColRead.result?.contents?.[0]?.text || '', /--- 定位片段 L2:3 /);
    assert.match(dynColRead.result?.contents?.[0]?.text || '', /> 2: beta/);
    const missingDyn = await srv.request('resources/read', { uri: 'win-explorer://file/nonexistent-token-xyz' });
    assert.ok(missingDyn.error && missingDyn.error.code === -32602);
  } finally {
    srv.rl.close();
    if (!srv.child.killed) srv.child.kill();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test(
  'MCP stdio server stays lazy without spawning PowerShell during handshake or plain ask_card',
  { skip: process.platform !== 'win32' || process.env.WIN_EXPLORER_FAST === '1' },
  async () => {
    const tmpDir = makeTempDir('win-explorer-mcp-lazy-');
    const srv = startServer(tmpDir);
    try {
      const init = await srv.request('initialize', { protocolVersion: '2025-03-26' });
      assert.equal(init.result.serverInfo.name, 'win-explorer');
      srv.notify('notifications/initialized', {});
      const pong = await srv.request('ping');
      assert.deepEqual(pong.result, {});
      await srv.request('tools/list');
      await srv.request('resources/list');
      const ask = await srv.request('tools/call', {
        name: 'ask_card',
        arguments: {
          title: '懒启动验证',
          questions: [{ prompt: '选择一项', options: [{ label: 'A' }, { label: 'B' }] }],
        },
      });
      assert.equal(ask.result.isError, undefined);

      // Give any accidental eager spawn time to appear in the process table.
      await new Promise((r) => setTimeout(r, 250));
      const check = spawnSync(
        'powershell.exe',
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$kids = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = ${srv.child.pid}" | Select-Object -ExpandProperty Name); if ($kids.Count -gt 0) { $kids -join ',' }`,
        ],
        { encoding: 'utf8', timeout: 10000 }
      );
      assert.equal(check.status, 0, check.stderr || 'child process query failed');
      assert.equal(
        String(check.stdout || '').trim(),
        '',
        `expected zero child processes during idle handshake/plain ask_card, found: ${String(check.stdout || '').trim()}`
      );
    } finally {
      srv.rl.close();
      if (!srv.child.killed) srv.child.kill();
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }
);
