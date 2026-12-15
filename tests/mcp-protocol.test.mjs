import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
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

  return { child, rl, request };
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
      properties: { value: { type: 'string' }, label: { type: 'string' }, hint: { type: 'string' } },
      required: ['label'],
    });
    assert.equal(askCardFields.questions.items.properties.recommended.type, 'string');
    assert.deepEqual(askCardFields.files.items, {
      type: 'object',
      properties: { path: { type: 'string' }, note: { type: 'string' } },
      required: ['path'],
    });
    const openBrowser = toolsRes.result.tools.find((tool) => tool.name === 'open_explorer_browser');
    assert.ok(openBrowser);
    assert.deepEqual(openBrowser._meta['com.google.antigravity/ui'].entrypoints, [
      { type: 'aux_pane', title: '文件浏览器', hideFloatingComposer: true },
      { type: 'global', title: '文件浏览器' },
    ]);
    assert.ok(toolNames.includes('open_terminal'));

    const resList = await srv.request('resources/list');
    assert.equal(resList.result.resources.length, 3);

    const inlineHtml = await srv.request('resources/read', { uri: 'ui://win-explorer/inline.html' });
    assert.equal(inlineHtml.result.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.equal(inlineHtml.result.contents[0]._meta.ui.prefersBorder, true);
    assert.ok(inlineHtml.result.contents[0].text.includes('WinExplorerRpc'));

    const questionHtml = await srv.request('resources/read', { uri: 'ui://win-explorer/question.html' });
    assert.equal(questionHtml.result.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.equal(questionHtml.result.contents[0]._meta.ui.prefersBorder, true);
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
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
