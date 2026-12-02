import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { TARGETS, buildAll } from '../scripts/build-ui.mjs';
import { createBrowserService } from '../server/fs-browse.mjs';
import { PLUGIN_ROOT } from '../server/paths.mjs';
import {
  ADDON_INJECTION_MARKER,
  PREVIEW_ADDON_CATALOG,
  injectEnabledAddonsIntoAppHtml,
  matchPreviewAddonByExt,
  readAddonPreviewPayload,
  sanitizePreviewAddons,
} from '../server/preview-addons.mjs';
import { createStateStore } from '../server/state.mjs';
import { createToolHandler } from '../server/tools/index.mjs';
import { createPageSandbox } from './helpers/dom-sandbox.mjs';

const flush = () => new Promise((resolve) => setImmediate(resolve));
const getTarget = (name) => TARGETS.find((t) => t.name === name);

function makeBinaryStl(triCount = 1) {
  const buf = Buffer.alloc(84 + triCount * 50);
  buf.write('win-explorer binary stl test', 0, 'ascii');
  buf.writeUInt32LE(triCount, 80);
  // 1st triangle vertices: (0,0,0), (1,0,0), (0,1,0)
  let off = 84 + 12;
  buf.writeFloatLE(0, off); buf.writeFloatLE(0, off + 4); buf.writeFloatLE(0, off + 8);
  off += 12;
  buf.writeFloatLE(1, off); buf.writeFloatLE(0, off + 4); buf.writeFloatLE(0, off + 8);
  off += 12;
  buf.writeFloatLE(0, off); buf.writeFloatLE(1, off + 4); buf.writeFloatLE(0, off + 8);
  return buf;
}

test('optional addons stay out of default dist/*.html and inject cleanly into app.html only when enabled', () => {
  buildAll({ checkOnly: false });
  const inlineHtml = fs.readFileSync(path.join(PLUGIN_ROOT, 'dist/inline.html'), 'utf8');
  const questionHtml = fs.readFileSync(path.join(PLUGIN_ROOT, 'dist/question.html'), 'utf8');
  const appHtml = fs.readFileSync(path.join(PLUGIN_ROOT, 'dist/app.html'), 'utf8');

  assert.equal(inlineHtml.includes(ADDON_INJECTION_MARKER), false, 'inline.html must not contain addon marker');
  assert.equal(questionHtml.includes(ADDON_INJECTION_MARKER), false, 'question.html must not contain addon marker');
  assert.equal(appHtml.includes(ADDON_INJECTION_MARKER), true, 'app.html must expose optional addon injection marker');

  // Default disabled: strict identity (+0 bytes)
  assert.equal(injectEnabledAddonsIntoAppHtml(appHtml, []), appHtml);
  assert.equal(injectEnabledAddonsIntoAppHtml(appHtml, ['unknown_addon']), appHtml);

  // Single addon enabled: only model3d injected
  const only3d = injectEnabledAddonsIntoAppHtml(appHtml, ['model3d']);
  assert.ok(only3d.length > appHtml.length + 10000);
  assert.equal(only3d.includes('data-win-explorer-addon="model3d"'), true);
  assert.equal(only3d.includes('data-win-explorer-addon="hardware"'), false);

  // Both enabled: every injected <script> parses cleanly in vm.Script and stays free of unsafe DOM/eval APIs
  const both = injectEnabledAddonsIntoAppHtml(appHtml, ['model3d', 'hardware']);
  assert.equal(both.includes('data-win-explorer-addon="model3d"'), true);
  assert.equal(both.includes('data-win-explorer-addon="hardware"'), true);

  const scriptBlocks = [...both.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.equal(scriptBlocks.length, 3, 'app.html + 2 enabled addon <script> blocks');
  for (let i = 1; i < scriptBlocks.length; i += 1) {
    const code = scriptBlocks[i][1];
    new vm.Script(code, { filename: `injected-addon-${i}.js` });
    const stripped = code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(stripped, /\b(innerHTML|outerHTML|insertAdjacentHTML|eval)\b|\bnew\s+Function\b/);
  }
});

test('stateStore and browser tools enforce opt-in whitelist for previewAddons and read_preview_addon_file', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'win-explorer-addons-'));
  try {
    const stateFile = path.join(tmpDir, 'state.json');
    const stateStore = createStateStore(stateFile);
    assert.deepEqual(stateStore.getState().previewAddons, []);

    assert.deepEqual(sanitizePreviewAddons(['model3d', 'bad', 'model3d', 'hardware']), ['model3d', 'hardware']);
    assert.equal(matchPreviewAddonByExt('.glb')?.id, 'model3d');
    assert.equal(matchPreviewAddonByExt('.kicad_pcb')?.id, 'hardware');
    assert.equal(matchPreviewAddonByExt('.txt'), null);

    const stlPath = path.join(tmpDir, 'cube.stl');
    fs.writeFileSync(stlPath, makeBinaryStl(2));
    const hexPath = path.join(tmpDir, 'fw.hex');
    fs.writeFileSync(hexPath, ':020000040800F2\n:0400000001020304F2\n:00000001FF\n', 'utf8');
    const txtPath = path.join(tmpDir, 'notes.txt');
    fs.writeFileSync(txtPath, 'hello', 'utf8');

    const browserService = createBrowserService({
      stateStore,
      getDrives: async () => [],
      getCachedDrives: () => [],
    });
    const callTool = createToolHandler({
      stateStore,
      questionStore: { getReferencedFilePaths: () => [] },
      pastedImagesDir: path.join(tmpDir, 'pasted'),
      shell: {
        warmUp: () => {},
        getDrives: async () => [],
        getCachedDrives: () => [],
      },
      browserService,
    });

    // Disabled by default -> read_preview_addon_file refuses cleanly
    const denied = await callTool('read_preview_addon_file', { path: stlPath, addonId: 'model3d' });
    assert.equal(denied.isError, true);
    assert.match(denied.content[0].text, /尚未启用/);

    // Enable both addons via update_browser_prefs
    const updated = await callTool('update_browser_prefs', {
      previewAddons: ['model3d', 'invalid', 'hardware'],
    });
    assert.equal(updated.isError, undefined);
    assert.deepEqual(updated.structuredContent.prefs.previewAddons, ['model3d', 'hardware']);
    assert.deepEqual(stateStore.getState().previewAddons, ['model3d', 'hardware']);

    // Read STL payload (base64)
    const stlRes = await callTool('read_preview_addon_file', { path: stlPath, addonId: 'model3d' });
    assert.equal(stlRes.isError, undefined);
    assert.equal(stlRes.structuredContent.payload.ok, true);
    assert.equal(stlRes.structuredContent.payload.encoding, 'base64');
    assert.equal(stlRes.structuredContent.payload.addonId, 'model3d');

    // Read Intel HEX payload (utf8)
    const hexRes = await callTool('read_preview_addon_file', { path: hexPath, addonId: 'hardware' });
    assert.equal(hexRes.isError, undefined);
    assert.equal(hexRes.structuredContent.payload.ok, true);
    assert.equal(hexRes.structuredContent.payload.encoding, 'utf8');
    assert.ok(hexRes.structuredContent.payload.data.includes(':00000001FF'));

    // Reject non-addon extension
    const rejected = await callTool('read_preview_addon_file', { path: txtPath });
    assert.equal(rejected.isError, true);

    // Direct helper rejects mismatched addonId
    const mismatch = await readAddonPreviewPayload(stlPath, { addonId: 'hardware' });
    assert.equal(mismatch.ok, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('browser UI shows opt-in prompt when addon disabled and invokes addon renderer when injected', async () => {
  // 1. Default app.html (no addons injected): opening .stl Quick Look renders opt-in prompt and can enable addon
  const env = createPageSandbox(getTarget('browser'));
  const initId = env.posted[0].id;
  env.emitWindowMessage({
    jsonrpc: '2.0',
    id: initId,
    result: {
      hostCapabilities: { message: {}, updateModelContext: {} },
      hostContext: { theme: 'dark', containerDimensions: { maxHeight: 720 } },
    },
  });
  await flush();

  const stlItem = {
    name: 'part.stl',
    path: 'D:\\models\\part.stl',
    ext: '.stl',
    size: 184,
    mtimeMs: Date.now(),
    isDirectory: false,
    exists: true,
    fileUri: 'file:///D:/models/part.stl',
  };

  env.emitWindowMessage({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-result',
    params: {
      structuredContent: {
        mode: 'directory',
        listing: {
          currentPath: 'D:\\models',
          parentPath: 'D:\\',
          breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'models', path: 'D:\\models' }],
          entries: [stlItem],
          totalCount: 1,
          truncated: false,
        },
        roots: [{ label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘' }],
        prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [], previewAddons: [] },
      },
    },
  });
  await flush();

  assert.equal(env.elements.get('chk-addon-model3d').checked, false);
  assert.equal(env.elements.get('chk-addon-hardware').checked, false);

  // Select row and press Space to trigger Quick Look
  const listEl = env.elements.get('list-container');
  listEl.focus();
  env.emitWindowEvent('keydown', { key: 'ArrowDown', target: listEl });
  env.emitWindowEvent('keydown', { key: ' ', target: listEl });
  await flush();

  assert.equal(env.elements.get('quick-look-dialog').open, true);
  const qlBody = env.elements.get('ql-body');
  assert.match(qlBody.querySelector('.ql-addon-prompt-title')?.textContent || '', /此格式需要可选模块：3D 模型预览/);

  // Toggle preference checkbox -> emits update_browser_prefs with previewAddons: ['model3d']
  const chk3d = env.elements.get('chk-addon-model3d');
  chk3d.checked = true;
  chk3d.dispatch('change');
  await flush();

  const prefCalls = env.posted.filter(
    (m) => m.method === 'tools/call' && m.params?.name === 'update_browser_prefs'
  );
  assert.equal(prefCalls.length, 1);
  assert.deepEqual(Array.from(prefCalls[0].params.arguments.previewAddons), ['model3d']);

  // 2. Inject addon-3d.js directly into a fresh sandbox's window.WinExplorerPreviewAddons and verify registration
  assert.equal(PREVIEW_ADDON_CATALOG.length, 2);
  const envInjected = createPageSandbox(getTarget('browser'));
  const addon3dCode = fs.readFileSync(path.join(PLUGIN_ROOT, 'ui/browser/addons/addon-3d.js'), 'utf8');
  vm.runInContext(`(function () {\n${addon3dCode}\n})();`, envInjected.sandbox, { filename: 'addon-3d.js' });
  assert.equal(envInjected.sandbox.window.WinExplorerPreviewAddons.has('model3d'), true);

  const addonHwCode = fs.readFileSync(path.join(PLUGIN_ROOT, 'ui/browser/addons/addon-hardware.js'), 'utf8');
  vm.runInContext(`(function () {\n${addonHwCode}\n})();`, envInjected.sandbox, { filename: 'addon-hardware.js' });
  assert.equal(envInjected.sandbox.window.WinExplorerPreviewAddons.has('hardware'), true);
});
