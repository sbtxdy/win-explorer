import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createStateStore } from '../server/state.mjs';
import { handleUpdateBrowserPrefs } from '../server/tools/browser-tools.mjs';
import { createBrowserSandbox, createPageSandbox, validateToolCallAgainstSchema } from './helpers/dom-sandbox.mjs';
import { useTempDir } from './helpers/fixtures.mjs';
import {
  answerInitialize,
  emitHostContext,
  emitToolResult,
  flush,
  getTarget,
  installManualRaf,
  installManualTimers,
  reply,
  replyError,
} from './helpers/ui-host.mjs';

test('shared UI utilities, stateless context attach, and item-ui menu guards work cleanly', async () => {
  const env = createBrowserSandbox();
  env.loadScript('ui/shared/rpc.js');
  env.loadScript('ui/shared/actions.js');
  env.loadScript('ui/shared/item-ui.js');

  const { samePath, getBaseName, flashRow } = env.sandbox.window.WinExplorerUtils;
  assert.equal(getBaseName, undefined);
  assert.equal(flashRow, undefined);
  assert.equal(samePath('D:/Repo/Foo/', 'd:\\repo\\foo'), true);
  assert.equal(samePath('D:\\', 'd:/'), true);
  assert.equal(samePath('D:\\Repo\\A', 'D:\\Repo\\B'), false);

  const { getToolResultError } = env.sandbox.window.WinExplorerRpc;
  assert.equal(getToolResultError({ structuredContent: {} }), null);
  assert.equal(getToolResultError({ isError: true, content: [{ type: 'text', text: '路径不存在' }] }), '路径不存在');
  assert.equal(getToolResultError({ isError: true, content: [] }), '工具调用失败');

  const { buildItemContextMenu, compactMenuSeparators } = env.sandbox.window.WinExplorerItemUi;
  const compacted = JSON.parse(
    JSON.stringify(
      compactMenuSeparators([
        { type: 'sep' },
        { label: 'A' },
        { type: 'sep' },
        { type: 'sep' },
        { label: 'B' },
        { type: 'sep' },
      ])
    )
  );
  assert.deepEqual(compacted, [{ label: 'A' }, { type: 'sep' }, { label: 'B' }]);

  const notices = [];
  const bridge = env.sandbox.window.WinExplorerRpc.createBridge();
  const actions = env.sandbox.window.WinExplorerActions.createActions({
    rpc: bridge,
    notify: (msg, isError = false) => notices.push({ msg, isError }),
  });

  const collectMenuLabels = (entries) =>
    entries
      .flatMap((entry) => (entry.type === 'bar' && Array.isArray(entry.items) ? entry.items : [entry]))
      .filter((entry) => entry && entry.label)
      .map((entry) => entry.label);

  // Positive baseline: healthy file exposes preview (or aux-pane fallback) & open labels so the broken-link guard below cannot go stale.
  const healthyMenu = buildItemContextMenu({
    item: { name: 'ok.txt', path: 'C:\\Users\\me\\ok.txt', exists: true, isDirectory: false, fileUri: 'file:///C:/Users/me/ok.txt' },
    mode: 'browser',
    canPreview: true,
    canAttach: false,
    onQuickLook: () => {},
    actions,
  });
  const healthyLabels = collectMenuLabels(healthyMenu);
  assert.equal(healthyLabels.includes('预览'), true);
  assert.equal(healthyLabels.includes('侧栏打开'), true);
  assert.equal(healthyLabels.includes('打开'), true);
  assert.equal(healthyLabels.includes('复制文件'), true);

  // Broken symlink must not expose preview, openDefault, or copyFile (in either quick bar or list items).
  const brokenMenu = buildItemContextMenu({
    item: { name: 'Application Data', path: 'C:\\Users\\me\\Application Data', isDirectory: false, isBrokenLink: true, fileUri: null },
    mode: 'browser',
    canPreview: true,
    canAttach: false,
    onQuickLook: () => {},
    actions,
  });
  const brokenLabels = collectMenuLabels(brokenMenu);
  assert.equal(brokenLabels.includes('预览'), false);
  assert.equal(brokenLabels.includes('侧栏打开'), false);
  assert.equal(brokenLabels.includes('打开'), false);
  assert.equal(brokenLabels.includes('复制文件'), false);

  // Deleted file with existing parent must offer parent folder and never have dangling separators.
  const deletedMenu = buildItemContextMenu({
    item: {
      name: 'old.mjs',
      path: 'D:\\repo\\old.mjs',
      parentDir: 'D:\\repo',
      parentExists: true,
      exists: false,
      isDirectory: false,
    },
    mode: 'inline',
    canPreview: true,
    canAttach: true,
    actions,
  });
  assert.ok(deletedMenu.some((e) => e.label === '打开上级目录'));
  assert.notEqual(deletedMenu[0].type, 'sep');
  assert.notEqual(deletedMenu[deletedMenu.length - 1].type, 'sep');

  // Stateless attachToContext pushes only the clicked item (never resurrecting prior items) and attachManyToContext dedupes.
  assert.equal(actions.getAttachedCount, undefined);
  assert.equal(actions.isAttached, undefined);
  assert.equal(actions.clearAttachedContext, undefined);
  assert.equal(actions.resetAttachedLocal, undefined);

  const itemA = { name: 'a.mjs', path: 'D:\\repo\\a.mjs', exists: true, isDirectory: false };
  const itemB = { name: 'b.mjs', path: 'D:\\repo\\b.mjs', exists: true, isDirectory: false };

  const p1 = actions.attachToContext(itemA, null, '文件卡片');
  const req1 = env.posted.find((m) => m.method === 'ui/update-model-context');
  assert.ok(req1.params.content[0].text.includes('D:\\repo\\a.mjs'));
  assert.equal(req1.params.content[0]._meta['com.google.antigravity/ui'].label, 'a.mjs');
  reply(env, req1.id, {});
  await p1;

  const itemBWithLoc = { ...itemB, location: 'L10-L20' };
  const p2 = actions.attachToContext(itemBWithLoc, null, '文件卡片');
  const req2 = env.posted.filter((m) => m.method === 'ui/update-model-context')[1];
  assert.equal(req2.params.content[0].text.includes('D:\\repo\\a.mjs'), false);
  assert.ok(req2.params.content[0].text.includes('D:\\repo\\b.mjs#L10-L20'));
  assert.equal(req2.params.content[0]._meta['com.google.antigravity/ui'].label, 'b.mjs#L10-L20');
  reply(env, req2.id, {});
  await p2;

  // Menu always shows single-click "引用到对话" (no stale toggle or clear-all entry).
  const menuForA = buildItemContextMenu({ item: itemA, mode: 'inline', canAttach: true, actions });
  assert.ok(menuForA.some((e) => e.label === '引用到对话'));
  assert.equal(menuForA.some((e) => e.label === '取消引用此条目'), false);
  assert.equal(menuForA.some((e) => e.label && e.label.startsWith('清空已引用')), false);

  const p3 = actions.attachManyToContext([itemA, itemB, itemA], '文件卡片');
  const req3 = env.posted.filter((m) => m.method === 'ui/update-model-context')[2];
  assert.ok(req3.params.content[0].text.includes('2 个路径'));
  assert.ok(req3.params.content[0].text.includes('D:\\repo\\a.mjs'));
  assert.ok(req3.params.content[0].text.includes('D:\\repo\\b.mjs'));
  assert.equal(req3.params.content[0]._meta['com.google.antigravity/ui'].label, 'a.mjs 等 2 项');
  reply(env, req3.id, {});
  await p3;

  const longName = `${'x'.repeat(50)}.ts`;
  const p4 = actions.attachToContext({ name: longName, path: `D:\\repo\\${longName}`, exists: true, isDirectory: false }, null, '文件卡片');
  const req4 = env.posted.filter((m) => m.method === 'ui/update-model-context')[3];
  const clippedLabel = req4.params.content[0]._meta['com.google.antigravity/ui'].label;
  assert.ok(clippedLabel.length <= 44 && clippedLabel.endsWith('…'));
  reply(env, req4.id, {});
  await p4;
});

test('rpc bridge verifies event.source, tracks hostContext maxHeight, and accurately computes canPreview', async () => {
  const env = createBrowserSandbox();
  env.loadScript('ui/shared/rpc.js');

  let receivedResult = null;
  const bridge = env.sandbox.window.WinExplorerRpc.createBridge({
    onToolResult: (p) => {
      receivedResult = p;
    },
  });

  // Before connect, optimistic canPreview() is true.
  assert.equal(bridge.canPreview(), true);

  const connectPromise = bridge.connect();
  assert.equal(env.posted[0].method, 'ui/initialize');
  const initId = env.posted[0].id;

  // Forged message from another source must be ignored.
  env.emitWindowMessage({ jsonrpc: '2.0', id: initId, result: { hostCapabilities: {} } }, {});
  assert.equal(bridge.isConnected(), false);

  // Connect as global view (empty hostCapabilities) -> canPreview() MUST become false!
  reply(env, initId, {
    hostCapabilities: {},
    hostContext: { theme: 'dark', containerDimensions: { maxHeight: 540 } },
  });
  await connectPromise;

  assert.equal(bridge.isConnected(), true);
  assert.equal(bridge.hasConversationSurface(), false);
  assert.equal(bridge.canPreview(), false);
  assert.equal(bridge.getMaxInlineHeight(800), 540);

  // Hosts lifting the 800px inline clamp (Antigravity v2.41+) should be honored up to a safe ceiling,
  // while invalid/too-small host values fall back to the default.
  env.emitWindowMessage({
    jsonrpc: '2.0',
    method: 'ui/notifications/host-context-changed',
    params: { containerDimensions: { maxHeight: 1280.9 } },
  });
  assert.equal(bridge.getMaxInlineHeight(800), 1280);

  env.emitWindowMessage({
    jsonrpc: '2.0',
    method: 'ui/notifications/host-context-changed',
    params: { containerDimensions: { maxHeight: 999999 } },
  });
  assert.equal(bridge.getMaxInlineHeight(800), 4096);

  env.emitWindowMessage({
    jsonrpc: '2.0',
    method: 'ui/notifications/host-context-changed',
    params: { containerDimensions: { maxHeight: 80 } },
  });
  assert.equal(bridge.getMaxInlineHeight(800), 800);

  emitToolResult(env, { items: [] });
  assert.deepEqual(JSON.parse(JSON.stringify(receivedResult)), { structuredContent: { items: [] } });
});

test('rpc bridge defaults to 8 in-flight (4 low-priority) without blocking host UI requests and honors custom maxConcurrentToolCalls', async () => {
  const env = createBrowserSandbox();
  env.loadScript('ui/shared/rpc.js');

  // 1) Default concurrency cap is 8 in-flight tool calls.
  const bridge = env.sandbox.window.WinExplorerRpc.createBridge();
  const calls = Array.from({ length: 10 }, (_, i) => bridge.callServerTool(`tool_${i}`, { idx: i }));

  const toolPosts = () => env.posted.filter((m) => m.method === 'tools/call');
  assert.equal(toolPosts().length, 8);
  assert.deepEqual(
    toolPosts().map((m) => m.params.name),
    ['tool_0', 'tool_1', 'tool_2', 'tool_3', 'tool_4', 'tool_5', 'tool_6', 'tool_7']
  );

  const msgPromise = bridge.sendRequest('ui/message', { role: 'user', content: [{ type: 'text', text: 'hi' }] });
  const uiMsg = env.posted.find((m) => m.method === 'ui/message');
  assert.ok(uiMsg);
  reply(env, uiMsg.id, {});
  await msgPromise;

  reply(env, toolPosts()[0].id, { structuredContent: { ok: 0 } });
  await flush();
  assert.equal(toolPosts().length, 9);
  assert.equal(toolPosts()[8].params.name, 'tool_8');

  reply(env, toolPosts()[1].id, { isError: true, content: [{ type: 'text', text: 'boom' }] });
  await assert.rejects(calls[1], /boom/);
  await flush();
  assert.equal(toolPosts().length, 10);
  assert.equal(toolPosts()[9].params.name, 'tool_9');

  for (const idx of [2, 3, 4, 5, 6, 7, 8, 9]) {
    reply(env, toolPosts()[idx].id, { structuredContent: { ok: idx } });
  }
  const results = await Promise.all([
    calls[0],
    calls[2],
    calls[3],
    calls[4],
    calls[5],
    calls[6],
    calls[7],
    calls[8],
    calls[9],
  ]);
  assert.deepEqual(
    results.map((r) => r.structuredContent.ok),
    [0, 2, 3, 4, 5, 6, 7, 8, 9]
  );

  // 2) Default low-priority concurrency cap is 4, reserving 4 slots for normal/high calls.
  const lowEnv = createBrowserSandbox();
  lowEnv.loadScript('ui/shared/rpc.js');
  const lowBridge = lowEnv.sandbox.window.WinExplorerRpc.createBridge();
  const lowPosts = () => lowEnv.posted.filter((m) => m.method === 'tools/call');
  const lowCalls = Array.from({ length: 6 }, (_, i) =>
    lowBridge.callServerTool(`low_${i}`, { idx: i }, { priority: 'low' })
  );
  assert.equal(lowPosts().length, 4);
  assert.deepEqual(
    lowPosts().map((m) => m.params.name),
    ['low_0', 'low_1', 'low_2', 'low_3']
  );

  const normalCall = lowBridge.callServerTool('normal_0', {});
  const highCall = lowBridge.callServerTool('high_0', {}, { priority: 'high' });
  assert.equal(lowPosts().length, 6);
  assert.deepEqual(
    lowPosts().slice(4).map((m) => m.params.name),
    ['normal_0', 'high_0']
  );

  reply(lowEnv, lowPosts()[0].id, { structuredContent: { ok: 'low_0' } });
  await flush();
  assert.equal(lowPosts().length, 7);
  assert.equal(lowPosts()[6].params.name, 'low_4');

  reply(lowEnv, lowPosts()[1].id, { structuredContent: { ok: 'low_1' } });
  await flush();
  assert.equal(lowPosts().length, 8);
  assert.equal(lowPosts()[7].params.name, 'low_5');

  for (const post of lowPosts().slice(2)) {
    reply(lowEnv, post.id, { structuredContent: { ok: post.params.name } });
  }
  await Promise.all([...lowCalls, normalCall, highCall]);

  // 3) Explicit { maxConcurrentToolCalls: 4 } still enforces the custom cap.
  const customEnv = createBrowserSandbox();
  customEnv.loadScript('ui/shared/rpc.js');
  const customBridge = customEnv.sandbox.window.WinExplorerRpc.createBridge({ maxConcurrentToolCalls: 4 });
  const customPosts = () => customEnv.posted.filter((m) => m.method === 'tools/call');
  const customCalls = Array.from({ length: 6 }, (_, i) => customBridge.callServerTool(`c_${i}`, { idx: i }));
  assert.equal(customPosts().length, 4);
  assert.deepEqual(
    customPosts().map((m) => m.params.name),
    ['c_0', 'c_1', 'c_2', 'c_3']
  );
  reply(customEnv, customPosts()[0].id, { structuredContent: { ok: 0 } });
  await flush();
  assert.equal(customPosts().length, 5);
  assert.equal(customPosts()[4].params.name, 'c_4');
  reply(customEnv, customPosts()[1].id, { structuredContent: { ok: 1 } });
  await flush();
  assert.equal(customPosts().length, 6);
  assert.equal(customPosts()[5].params.name, 'c_5');
  for (const post of customPosts().slice(2)) {
    reply(customEnv, post.id, { structuredContent: { ok: post.params.name } });
  }
  await Promise.all(customCalls);
});

test('startNewConversation uses Antigravity target=new meta and context menu gates on message capability', async () => {
  const env = createBrowserSandbox();
  env.loadScript('ui/shared/rpc.js');
  env.loadScript('ui/shared/actions.js');
  env.loadScript('ui/shared/item-ui.js');

  const notices = [];
  const bridge = env.sandbox.window.WinExplorerRpc.createBridge();
  const actions = env.sandbox.window.WinExplorerActions.createActions({
    rpc: bridge,
    notify: (msg, isError = false) => notices.push({ msg, isError }),
  });

  const { buildItemContextMenu } = env.sandbox.window.WinExplorerItemUi;
  const fileItem = { name: 'index.mjs', path: 'D:\\repo\\server\\index.mjs', exists: true, isDirectory: false };
  const dirItem = { name: 'server', path: 'D:\\repo\\server', exists: true, isDirectory: true };
  const missingItem = { name: 'gone.mjs', path: 'D:\\repo\\gone.mjs', exists: false, isDirectory: false };

  const withoutCap = buildItemContextMenu({ item: fileItem, canStartNewChat: false, actions });
  assert.equal(withoutCap.some((e) => e.label === '新开对话分析此文件'), false);
  const forMissing = buildItemContextMenu({ item: missingItem, canStartNewChat: true, actions });
  assert.equal(forMissing.some((e) => e.label === '新开对话分析此文件'), false);

  const dirMenu = buildItemContextMenu({ item: dirItem, mode: 'browser', canStartNewChat: true, actions });
  assert.ok(dirMenu.some((e) => e.label === '新开对话分析此目录' && e.hint === '后台会话'));
  assert.equal(dirMenu.some((e) => e.label === '复制目录名'), false);

  const fileMenu = buildItemContextMenu({ item: fileItem, mode: 'inline', canStartNewChat: true, actions });
  assert.equal(fileMenu[0].type, 'bar');
  assert.deepEqual(Array.from(fileMenu[0].items, (a) => a.label), ['定位', '打开', '终端']);
  assert.equal(fileMenu.some((e) => e.label === '复制文件名'), false);
  const newChatEntry = fileMenu.find((e) => e.label === '新开对话分析此文件');
  assert.ok(newChatEntry);

  const runPromise = newChatEntry.action();
  const msgReq = env.posted.find((m) => m.method === 'ui/message');
  assert.ok(msgReq);
  assert.equal(msgReq.params.role, 'user');
  assert.ok(msgReq.params.content[0].text.includes('D:\\repo\\server\\index.mjs'));
  assert.deepEqual(
    JSON.parse(JSON.stringify(msgReq.params._meta)),
    { 'com.google.antigravity/message': { target: 'new' } }
  );

  reply(env, msgReq.id, { _meta: { 'com.google.antigravity/message': { conversationId: 'conv1234-5678' } } });
  await runPromise;
  assert.equal(notices[0].isError, false);
  assert.ok(notices[0].msg.includes('conv1234'));

  const failPromise = actions.startNewConversation(dirItem, null, '文件浏览器');
  const msgReq2 = env.posted.filter((m) => m.method === 'ui/message')[1];
  reply(env, msgReq2.id, { isError: true });
  await failPromise;
  assert.equal(notices[1].isError, true);
});

test('context-menu quick-action bar, on-demand short-card expansion, focus scroll, and serialized concurrent attachToContext work cleanly', async () => {
  const env = createBrowserSandbox(['menu', 'list']);
  env.loadScript('ui/shared/rpc.js');
  env.loadScript('ui/shared/actions.js');
  env.loadScript('ui/shared/context-menu.js');

  let expandedTo = 0;
  let expandCalls = 0;
  let closedCount = 0;
  let clickedLabel = '';
  const menu = env.sandbox.window.WinExplorerMenu.createContextMenu({
    menuEl: env.elements.get('menu'),
    scrollContainer: env.elements.get('list'),
    rowSelector: '.row',
    getMaxHeight: () => 500,
    onExpandHeight: (h) => {
      expandCalls += 1;
      expandedTo = h;
      return h;
    },
    onClose: () => {
      closedCount += 1;
    },
  });
  const sampleEntries = [
    {
      type: 'bar',
      items: [
        { label: '定位', tone: 'explorer', action: () => { clickedLabel = '定位'; } },
        { label: '终端', action: () => { clickedLabel = '终端'; } },
      ],
    },
    { type: 'sep' },
    { label: '第一项', action: () => { clickedLabel = '第一项'; } },
    { label: '第二项', action: () => { clickedLabel = '第二项'; } },
  ];

  // Tall viewport (>= naturalH + 12) opens without expanding iframe height.
  env.sandbox.window.innerHeight = 240;
  menu.open(10, 10, sampleEntries);
  assert.equal(expandCalls, 0);
  assert.match(env.elements.get('menu').style.maxHeight, /^calc\(100vh - \d+px\)$/);
  menu.close();

  // Short viewport (< naturalH + 12) expands iframe height on demand so items are not clipped.
  env.sandbox.window.innerHeight = 120;
  menu.open(10, 10, sampleEntries);
  assert.equal(menu.isOpen(), true);
  assert.equal(expandCalls, 1);
  assert.ok(expandedTo >= 196);
  assert.equal(env.elements.get('menu').querySelectorAll('.ctx-bar-btn').length, 2);
  assert.match(env.elements.get('menu').style.maxHeight, /^\d+px$/);

  // Reopening while already expanded must NOT invoke onClose/resetMenuHeight before the new menu settles.
  env.sandbox.window.innerHeight = expandedTo;
  const closedBeforeReopen = closedCount;
  menu.open(16, 16, sampleEntries);
  assert.equal(menu.isOpen(), true);
  assert.equal(closedCount, closedBeforeReopen);

  let scrolledBlocks = [];
  for (const btn of env.elements.get('menu').querySelectorAll('.ctx-menuitem')) {
    btn.scrollIntoView = (opts) => scrolledBlocks.push(opts && opts.block);
  }

  menu.handleKeydown({ key: 'ArrowRight', preventDefault() {} });
  menu.handleKeydown({ key: 'ArrowRight', preventDefault() {} });
  menu.handleKeydown({ key: 'ArrowDown', preventDefault() {} });
  menu.handleKeydown({ key: 'ArrowDown', preventDefault() {} });
  assert.equal(scrolledBlocks.length, 4);
  assert.equal(scrolledBlocks.every((b) => b === 'nearest'), true);
  menu.handleKeydown({ key: 'Enter', preventDefault() {} });
  assert.equal(clickedLabel, '第二项');
  assert.equal(menu.isOpen(), false);
  assert.equal(env.elements.get('menu').style.maxHeight, '');
  assert.ok(closedCount >= 2);

  // Space activates focused item, Home/End update aria-activedescendant, and Escape restores focus to trigger element.
  const triggerEl = env.elements.get('list');
  triggerEl.focus();
  assert.strictEqual(env.sandbox.document.activeElement, triggerEl);
  menu.open(10, 10, sampleEntries);
  const menuContainer = env.elements.get('menu');
  const menuItems = menuContainer.querySelectorAll('.ctx-menuitem');
  assert.strictEqual(env.sandbox.document.activeElement, menuContainer);
  assert.equal(menuContainer.getAttribute('aria-activedescendant'), null);
  assert.equal(menuItems.every((b) => Boolean(b.id) && b.getAttribute('tabindex') === '-1'), true);

  menu.handleKeydown({ key: 'End', preventDefault() {} });
  assert.equal(menuContainer.getAttribute('aria-activedescendant'), menuItems.at(-1).id);
  assert.equal(menuItems.at(-1).classList.contains('active'), true);

  menu.handleKeydown({ key: 'Home', preventDefault() {} });
  assert.equal(menuContainer.getAttribute('aria-activedescendant'), menuItems[0].id);
  assert.equal(menuItems[0].classList.contains('active'), true);

  clickedLabel = '';
  menu.handleKeydown({ key: ' ', preventDefault() {} });
  assert.equal(clickedLabel, '定位');
  assert.equal(menu.isOpen(), false);
  assert.equal(menuContainer.getAttribute('aria-activedescendant'), null);
  assert.strictEqual(env.sandbox.document.activeElement, triggerEl);

  menu.open(10, 10, sampleEntries, { focusFirst: true });
  const kbFirstItem = menuContainer.querySelectorAll('.ctx-menuitem')[0];
  assert.equal(kbFirstItem.classList.contains('active'), true);
  assert.equal(menuContainer.getAttribute('aria-activedescendant'), kbFirstItem.id);
  menu.handleKeydown({ key: 'Escape', preventDefault() {} });
  assert.equal(menu.isOpen(), false);
  assert.equal(menuContainer.getAttribute('aria-activedescendant'), null);
  assert.strictEqual(env.sandbox.document.activeElement, triggerEl);

  // Tab and Shift+Tab close the menu, restore focus to triggerEl, and allow native Tab traversal without preventDefault.
  for (const shiftKey of [false, true]) {
    triggerEl.focus();
    menu.open(10, 10, sampleEntries, { focusFirst: true });
    assert.strictEqual(env.sandbox.document.activeElement, menuContainer);
    let tabPrevented = false;
    const handled = menu.handleKeydown({
      key: 'Tab',
      shiftKey,
      preventDefault() {
        tabPrevented = true;
      },
    });
    assert.equal(handled, true);
    assert.equal(tabPrevented, false, 'Tab must not call preventDefault so browser moves focus natively from triggerEl');
    assert.equal(menu.isOpen(), false);
    assert.equal(menuContainer.getAttribute('aria-activedescendant'), null);
    assert.strictEqual(env.sandbox.document.activeElement, triggerEl);
  }

  // Calling open() with empty entries while open still closes cleanly and fires onClose.
  env.sandbox.window.innerHeight = 120;
  menu.open(10, 10, sampleEntries);
  const closedBeforeEmpty = closedCount;
  menu.open(10, 10, []);
  assert.equal(menu.isOpen(), false);
  assert.equal(closedCount, closedBeforeEmpty + 1);
  assert.equal(env.elements.get('menu').style.left, '');
  assert.equal(env.elements.get('menu').style.top, '');

  // Measuring a reopened menu resets left/top to 0px before getBoundingClientRect so right-edge coordinates never cause shrink-to-fit wrap.
  const menuEl = env.elements.get('menu');
  const measuredCoords = [];
  menuEl.getBoundingClientRect = () => {
    measuredCoords.push({ left: menuEl.style.left, top: menuEl.style.top });
    const squeezed = menuEl.style.left && menuEl.style.left !== '0px';
    return { width: squeezed ? 120 : 240, height: squeezed ? 260 : 180, left: 0, top: 0, bottom: 180 };
  };
  env.sandbox.window.innerWidth = 420;
  env.sandbox.window.innerHeight = 300;
  menu.open(380, 40, sampleEntries);
  menu.open(380, 40, sampleEntries);
  assert.deepEqual(measuredCoords, [
    { left: '0px', top: '0px' },
    { left: '0px', top: '0px' },
  ]);
  assert.equal(menuEl.style.left, '152px');
  menu.close();
  assert.equal(menuEl.style.left, '');
  assert.equal(menuEl.style.top, '');

  // Outside click and contextmenu listeners must register in the capture phase so stopPropagation() buttons still dismiss the menu.
  const clickListeners = env.getDocumentListeners('click');
  const ctxListeners = env.getDocumentListeners('contextmenu');
  assert.ok(clickListeners.length > 0 && clickListeners.every((l) => l.capture === true));
  assert.ok(ctxListeners.length > 0 && ctxListeners.every((l) => l.capture === true));
  menu.open(20, 20, sampleEntries);
  assert.equal(menu.isOpen(), true);
  env.emitDocumentEvent('click', { target: env.elements.get('list') });
  assert.equal(menu.isOpen(), false);

  // Concurrent attachToContext serialization: if first RPC rejects, second still applies cleanly.
  const bridge = env.sandbox.window.WinExplorerRpc.createBridge();
  const notices = [];
  const actions = env.sandbox.window.WinExplorerActions.createActions({
    rpc: bridge,
    notify: (msg, isError = false) => notices.push({ msg, isError }),
  });
  const p1 = actions.attachToContext({ name: 'a.mjs', path: 'D:\\repo\\a.mjs' });
  const p2 = actions.attachToContext({ name: 'b.mjs', path: 'D:\\repo\\b.mjs' });
  const firstReq = env.posted.filter((m) => m.method === 'ui/update-model-context');
  assert.equal(firstReq.length, 1, 'Second attach must queue until first completes');

  replyError(env, firstReq[0].id, { message: 'boom' });
  await p1;
  await flush();
  const secondReqs = env.posted.filter((m) => m.method === 'ui/update-model-context');
  assert.equal(secondReqs.length, 2);
  assert.ok(secondReqs[1].params.content[0].text.includes('b.mjs'));
  assert.equal(secondReqs[1].params.content[0].text.includes('a.mjs'), false);
  reply(env, secondReqs[1].id, {});
  await p2;
  assert.equal(notices.length, 2);
  assert.equal(notices[0].isError, true);
  assert.equal(notices[1].isError, false);
  assert.ok(notices[1].msg.includes('b.mjs'));
});

test('teardown disconnects the observer and settles active and queued requests', async () => {
  const env = createBrowserSandbox();
  let disconnects = 0;
  env.sandbox.ResizeObserver = class {
    observe() {}
    disconnect() { disconnects += 1; }
  };
  env.loadScript('ui/shared/rpc.js');
  const rpc = env.sandbox.window.WinExplorerRpc.createBridge({ maxConcurrentToolCalls: 1 });
  const connected = rpc.connect();
  env.emitWindowMessage({ id: env.posted[0].id, result: {} });
  await connected;
  const reporter = rpc.createSizeReporter({ observeEl: env.sandbox.document.body });
  const pending = Promise.allSettled([rpc.callServerTool('first'), rpc.callServerTool('queued')]);
  env.emitWindowMessage({ id: 101, method: 'ui/resource-teardown' });
  assert.equal(rpc.isConnected(), false);
  assert.equal(disconnects, 1);
  assert.equal((await pending).every((result) => result.status === 'rejected'), true);
  await assert.rejects(rpc.callServerTool('late'), /卸载/);
  reporter.report();
  assert.equal(env.posted.filter((m) => m.method === 'tools/call').length, 1);
  assert.equal(env.posted.some((m) => m.method === 'ui/notifications/size-changed'), false);
});

test('measureFlexCardHeight rounds subpixel card rect height up to prevent 1px resize oscillation', async () => {
  const env = createBrowserSandbox();
  let observerCb = null;
  env.sandbox.ResizeObserver = class {
    constructor(cb) {
      observerCb = cb;
    }
    observe() {}
    disconnect() {}
  };
  env.loadScript('ui/shared/rpc.js');
  const rpc = env.sandbox.window.WinExplorerRpc.createBridge();
  const connected = rpc.connect();
  env.emitWindowMessage({ id: env.posted[0].id, result: {} });
  await connected;

  const cardEl = env.sandbox.document.createElement('div');
  const scrollEl = env.sandbox.document.createElement('div');
  // Simulate Chromium subpixel layout: card rect is 746.42px (scrollHeight rounds to 746),
  // while host resized to 747px so scrollEl no longer overflows (clientHeight === scrollHeight === 519).
  cardEl.scrollHeight = 746;
  cardEl.getBoundingClientRect = () => ({ width: 380, height: 746.4167, left: 0, top: 0, bottom: 746.4167 });
  scrollEl.clientHeight = 519;
  scrollEl.scrollHeight = 519;

  const reporter = rpc.createSizeReporter({ observeEl: cardEl, scrollEl, fallbackMaxHeight: 800 });
  reporter.report();
  observerCb?.();
  const sizeMsgs = env.posted.filter((m) => m.method === 'ui/notifications/size-changed');
  assert.equal(sizeMsgs.length, 1, 'subpixel height should settle in one report without 746/747 oscillation');
  assert.equal(sizeMsgs[0].params.height, 747);

  // Differences >= 1px (e.g. non-subpixel mock rects) must not inflate baseH.
  cardEl.scrollHeight = 200;
  cardEl.getBoundingClientRect = () => ({ width: 380, height: 220, left: 0, top: 0, bottom: 220 });
  scrollEl.clientHeight = 120;
  scrollEl.scrollHeight = 120;
  reporter.report();
  const latest = env.posted.filter((m) => m.method === 'ui/notifications/size-changed').at(-1);
  assert.equal(latest.params.height, 200);
});

test('measureFlexCardHeight includes vertical borders so border-top receipt cards do not under-report height', async () => {
  const env = createBrowserSandbox();
  env.loadScript('ui/shared/rpc.js');
  const rpc = env.sandbox.window.WinExplorerRpc.createBridge();
  const connected = rpc.connect();
  env.emitWindowMessage({ id: env.posted[0].id, result: {} });
  await connected;

  const cardEl = env.sandbox.document.createElement('div');
  const scrollEl = env.sandbox.document.createElement('div');
  // Settled receipt card has border-top: 2px => offsetHeight - clientHeight = 2.
  cardEl.scrollHeight = 180;
  cardEl.clientHeight = 180;
  cardEl.offsetHeight = 182;
  cardEl.getBoundingClientRect = () => ({ width: 340, height: 182.3, left: 0, top: 0, bottom: 182.3 });
  scrollEl.clientHeight = 90;
  scrollEl.scrollHeight = 90;

  const reporter = rpc.createSizeReporter({ observeEl: cardEl, scrollEl, fallbackMaxHeight: 800 });
  reporter.report();
  assert.equal(env.posted.filter((m) => m.method === 'ui/notifications/size-changed').at(-1).params.height, 183);

  // When scrollEl overflows while card is clamped to viewport height, include both overflow and border.
  cardEl.scrollHeight = 148;
  cardEl.clientHeight = 148;
  cardEl.offsetHeight = 150;
  cardEl.getBoundingClientRect = () => ({ width: 340, height: 150, left: 0, top: 0, bottom: 150 });
  scrollEl.clientHeight = 80;
  scrollEl.scrollHeight = 110;
  reporter.report();
  assert.equal(env.posted.filter((m) => m.method === 'ui/notifications/size-changed').at(-1).params.height, 180);
});

test('rpc bridge prevents dark-host white flash with data-host-ready and infers data-theme from host background variables', async () => {
  // 1) Dark host sending only --color-background-primary without hostContext.theme infers dark & marks ready.
  const envDark = createBrowserSandbox();
  const timers = [];
  envDark.sandbox.setTimeout = (fn, ms) => {
    const entry = { fn, ms, cleared: false };
    timers.push(entry);
    return timers.length;
  };
  envDark.sandbox.clearTimeout = (id) => {
    if (timers[id - 1]) timers[id - 1].cleared = true;
  };
  envDark.loadScript('ui/shared/rpc.js');
  let sawEarlyToolInput = false;
  let sawEarlyToolResult = false;
  let sawEarlyToolCancelled = false;
  const rpcDark = envDark.sandbox.window.WinExplorerRpc.createBridge({
    onToolInput: () => {
      sawEarlyToolInput = true;
    },
    onToolResult: () => {
      sawEarlyToolResult = true;
    },
    onToolCancelled: () => {
      sawEarlyToolCancelled = true;
    },
  });
  const rootDark = envDark.sandbox.document.documentElement;
  assert.equal(rootDark.getAttribute('data-host-ready'), null);
  assert.ok(timers.some((t) => t.ms === 180 && !t.cleared), 'should schedule 180ms FOUC fallback timer');

  // Early tool-input, tool-result, and tool-cancelled arriving before ui/initialize must not prematurely reveal unthemed content.
  envDark.emitWindowMessage({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-input',
    params: { arguments: { title: 'Early' } },
  });
  emitToolResult(envDark, { title: 'Early' });
  envDark.emitWindowMessage({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-cancelled',
    params: {},
  });
  assert.equal(sawEarlyToolInput, true);
  assert.equal(sawEarlyToolResult, true);
  assert.equal(sawEarlyToolCancelled, true);
  assert.equal(rootDark.getAttribute('data-host-ready'), null, 'tool notifications must not reveal before hostContext arrives');

  const connDark = rpcDark.connect();
  answerInitialize(envDark, {}, {
    styles: { variables: { '--color-background-primary': '#1e1f22' } },
  });
  await connDark;
  assert.equal(rootDark.getAttribute('data-host-ready'), '');
  assert.equal(rootDark.getAttribute('data-theme'), 'dark');
  assert.equal(timers[0].cleared, true);

  // Subsequent host-context-changed with light RGB background updates inferred data-theme when theme is still implicit.
  emitHostContext(envDark, { styles: { variables: { '--color-background-primary': 'rgb(252, 252, 253)' } } });
  assert.equal(rootDark.getAttribute('data-theme'), 'light');

  // Explicit hostContext.theme takes precedence and is not overwritten by later variables-only updates.
  emitHostContext(envDark, { theme: 'dark', styles: { variables: { '--color-background-primary': '#fcfcfd' } } });
  assert.equal(rootDark.getAttribute('data-theme'), 'dark');
  emitHostContext(envDark, { styles: { variables: { '--color-background-primary': '#ffffff' } } });
  assert.equal(rootDark.getAttribute('data-theme'), 'dark');

  // 2) Fallback timer reveals standalone preview after 180ms even when no host responds.
  const envFallback = createBrowserSandbox();
  const fbTimers = [];
  envFallback.sandbox.setTimeout = (fn, ms) => {
    fbTimers.push({ fn, ms });
    return fbTimers.length;
  };
  envFallback.loadScript('ui/shared/rpc.js');
  envFallback.sandbox.window.WinExplorerRpc.createBridge();
  const rootFb = envFallback.sandbox.document.documentElement;
  assert.equal(rootFb.getAttribute('data-host-ready'), null);
  const readyTimer = fbTimers.find((t) => t.ms === 180);
  assert.ok(readyTimer);
  readyTimer.fn();
  assert.equal(rootFb.getAttribute('data-host-ready'), '');
});

test('context menu measures untransformed offset size, sets upward placement before .open, and createAsyncQueue serializes work', async () => {
  const env = createBrowserSandbox(['menu']);
  env.loadScript('ui/shared/actions.js');
  env.loadScript('ui/shared/context-menu.js');

  const menuEl = env.elements.get('menu');
  const openEvents = [];
  const origAdd = menuEl.classList.add.bind(menuEl.classList);
  menuEl.classList.add = (...tokens) => {
    if (tokens.includes('open')) {
      openEvents.push({
        placement: menuEl.getAttribute('data-placement'),
        display: menuEl.style.display,
        transform: menuEl.style.transform,
        transition: menuEl.style.transition,
      });
    }
    return origAdd(...tokens);
  };
  menuEl.offsetWidth = 224;
  menuEl.offsetHeight = 237;
  // Simulate a transformed 0.96x bounding rect; open() must honor untransformed offset dimensions.
  menuEl.getBoundingClientRect = () => ({ width: 215.04, height: 227.37, left: 0, top: 0, bottom: 227.37 });

  env.sandbox.window.innerWidth = 340;
  env.sandbox.document.documentElement.clientWidth = 340;
  env.sandbox.window.innerHeight = 320;
  env.sandbox.document.documentElement.clientHeight = 320;

  let expandedNeeded = null;
  const menu = env.sandbox.window.WinExplorerMenu.createContextMenu({
    menuEl,
    rowSelector: '.row',
    onExpandHeight: (h) => {
      expandedNeeded = h;
      return h;
    },
  });

  // Near bottom-right corner: flips upward, uses true width 224 (340 - 224 - 8 = 108px, no 1px right overflow),
  // and applies data-placement="top" before adding .open so @starting-style enters from bottom->top.
  menu.open(330, 300, [{ label: '定位', action() {} }]);
  assert.equal(menuEl.style.left, '108px');
  assert.equal(menuEl.getAttribute('data-placement'), 'top');
  assert.deepEqual(openEvents, [
    { placement: 'top', display: '', transform: '', transition: '' },
  ]);

  // Short viewport triggers onExpandHeight using true height 237 (+16 = 253), not shrunk 227.37 (+16 = 244).
  env.sandbox.window.innerHeight = 160;
  env.sandbox.document.documentElement.clientHeight = 160;
  menu.open(40, 40, [{ label: '定位', action() {} }]);
  assert.equal(expandedNeeded, 253);

  // Shared createAsyncQueue runs tasks strictly sequentially, exposes isBusy(), and recovers after rejection.
  const queue = env.sandbox.window.WinExplorerUtils.createAsyncQueue();
  assert.equal(queue.isBusy(), false);
  const order = [];
  let releaseFirst;
  const first = queue(() => new Promise((_, reject) => {
    order.push('start-1');
    releaseFirst = () => reject(new Error('fail-1'));
  }));
  const second = queue(() => {
    order.push('start-2');
    return 'ok-2';
  });
  assert.equal(queue.isBusy(), true);
  assert.deepEqual(order, ['start-1']);
  releaseFirst();
  await assert.rejects(first, /fail-1/);
  assert.equal(await second, 'ok-2');
  assert.equal(queue.isBusy(), false);
  assert.deepEqual(order, ['start-1', 'start-2']);
});

test('createSizeReporter coalesces same-frame ResizeObserver bursts, latches A->B->A oscillation, and clears hold on explicit report or teardown', async () => {
  const env = createBrowserSandbox();
  let now = 1000;
  env.sandbox.Date = class extends Date {
    static now() {
      return now;
    }
  };
  const rafQueue = new Map();
  let nextRafId = 1;
  let cancelledRafIds = [];
  env.sandbox.requestAnimationFrame = (cb) => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  };
  env.sandbox.cancelAnimationFrame = (id) => {
    cancelledRafIds.push(id);
    rafQueue.delete(id);
  };
  const runNextFrame = () => {
    const entries = Array.from(rafQueue.entries());
    rafQueue.clear();
    for (const [, cb] of entries) cb();
  };

  let observerCb = null;
  env.sandbox.ResizeObserver = class {
    constructor(cb) {
      observerCb = cb;
    }
    observe() {}
    disconnect() {}
  };

  env.loadScript('ui/shared/rpc.js');
  const rpc = env.sandbox.window.WinExplorerRpc.createBridge();
  const connected = rpc.connect();
  env.emitWindowMessage({ id: env.posted[0].id, result: {} });
  await connected;

  const cardEl = env.sandbox.document.createElement('div');
  const scrollEl = env.sandbox.document.createElement('div');
  const setHeight = (h) => {
    cardEl.scrollHeight = h;
    scrollEl.clientHeight = Math.max(0, h - 100);
    scrollEl.scrollHeight = Math.max(0, h - 100);
  };
  const sizeHeights = () =>
    env.posted.filter((m) => m.method === 'ui/notifications/size-changed').map((m) => m.params.height);

  const reporter = rpc.createSizeReporter({ observeEl: cardEl, scrollEl, fallbackMaxHeight: 800 });

  // 1) Explicit initial report -> leading ResizeObserver fires synchronously -> same-frame bursts coalesce into rAF.
  setHeight(520);
  reporter.report();
  assert.deepEqual(sizeHeights(), [520]);

  now += 16;
  setHeight(542);
  observerCb();
  assert.deepEqual(sizeHeights(), [520, 542], 'leading observed change must report synchronously');

  // Same-frame burst changes are coalesced until rAF runs.
  setHeight(560);
  observerCb();
  setHeight(550);
  observerCb();
  assert.deepEqual(sizeHeights(), [520, 542], 'same-frame bursts must not emit synchronously');
  now += 16;
  runNextFrame();
  assert.deepEqual(sizeHeights(), [520, 542, 550], 'coalesced rAF flushes latest observed height once');

  // 2) Short-window direction reversal (542 -> 550 -> 520) latches at taller bound (550) and stops bouncing.
  now += 16;
  setHeight(520);
  observerCb();
  runNextFrame();
  assert.deepEqual(sizeHeights(), [520, 542, 550], 'reversing within 600ms must latch at taller bound 550');

  for (let i = 0; i < 4; i += 1) {
    now += 16;
    setHeight(520);
    observerCb();
    runNextFrame();
  }
  assert.deepEqual(sizeHeights(), [520, 542, 550], 'repeated shrinking ticks during hold must emit zero oscillation');

  // 3) Genuine growth past hold height still expands smoothly, while shrinking stays latched.
  now += 50;
  setHeight(590);
  observerCb();
  runNextFrame();
  assert.deepEqual(sizeHeights(), [520, 542, 550, 590]);

  now += 50;
  setHeight(520);
  observerCb();
  runNextFrame();
  assert.deepEqual(sizeHeights(), [520, 542, 550, 590]);

  // 4) Explicit report() clears hold immediately and allows shrinking (e.g. receipt view / collapsed custom input).
  now += 50;
  setHeight(400);
  reporter.report();
  assert.deepEqual(sizeHeights(), [520, 542, 550, 590, 400]);

  // 5) Reverse direction oscillation (shrink then grow: 400 -> 380 -> 405 -> 380) also latches at taller bound 405.
  now += 16;
  setHeight(380);
  observerCb();
  runNextFrame();
  assert.equal(sizeHeights().at(-1), 380);

  now += 16;
  setHeight(405);
  observerCb();
  runNextFrame();
  assert.equal(sizeHeights().at(-1), 405);

  const countAtLatch = sizeHeights().length;
  now += 16;
  setHeight(380);
  observerCb();
  runNextFrame();
  assert.equal(sizeHeights().length, countAtLatch, 'shrink after shrink->grow reversal must stay latched at 405');

  // 6) After hold expires (> 1500ms), observed shrinking works again.
  now += 1600;
  setHeight(360);
  observerCb();
  runNextFrame();
  assert.equal(sizeHeights().at(-1), 360);

  // 7) Teardown cancels any pending rAF cleanly.
  now += 16;
  setHeight(370);
  observerCb();
  setHeight(375);
  observerCb();
  assert.equal(rafQueue.size, 1);
  const countBeforeTeardown = sizeHeights().length;
  env.emitWindowMessage({ id: 901, method: 'ui/resource-teardown' });
  assert.ok(cancelledRafIds.length > 0, 'teardown must cancel pending observed rAF');
  runNextFrame();
  assert.equal(sizeHeights().length, countBeforeTeardown);
});

test('createSizeReporter ignores downward FLIP scrollHeight inflation and re-syncs cleanly when FLIP settles', async () => {
  const env = createBrowserSandbox();
  let observerCb = null;
  env.sandbox.ResizeObserver = class {
    constructor(cb) {
      observerCb = cb;
    }
    observe() {}
    disconnect() {}
  };
  env.sandbox.window.matchMedia = () => ({ matches: false });
  env.sandbox.performance = { now: () => Date.now() };
  env.sandbox.WeakMap = WeakMap;
  env.sandbox.WeakSet = WeakSet;
  env.sandbox.window.getComputedStyle = (node) => ({
    display: node.style?.display || 'block',
    position: node.style?.position || 'static',
    paddingBottom: node.dataset?.padBottom || '0px',
    marginBottom: node.dataset?.marginBottom || '0px',
  });

  env.loadScript('ui/shared/motion.js');
  env.loadScript('ui/shared/rpc.js');

  const rpc = env.sandbox.window.WinExplorerRpc.createBridge();
  const connected = rpc.connect();
  env.emitWindowMessage({ id: env.posted[0].id, result: {} });
  await connected;

  const cardEl = env.sandbox.document.createElement('div');
  const headerEl = env.sandbox.document.createElement('div');
  const scrollEl = env.sandbox.document.createElement('div');
  const rowEl = env.sandbox.document.createElement('div');
  const footerEl = env.sandbox.document.createElement('div');
  const ghostLayer = env.sandbox.document.createElement('div');
  ghostLayer.style.position = 'absolute';
  ghostLayer.offsetTop = 0;
  ghostLayer.offsetHeight = 470;

  cardEl.appendChild(headerEl);
  cardEl.appendChild(scrollEl);
  cardEl.appendChild(footerEl);
  cardEl.appendChild(ghostLayer);
  scrollEl.appendChild(rowEl);
  scrollEl.dataset.padBottom = '6px';

  // Untransformed layout geometry after collapsing a diff panel: header(74) + list(290) + footer(36) = 400.
  cardEl.offsetTop = 0;
  cardEl.clientTop = 0;
  cardEl.clientHeight = 400;
  cardEl.offsetHeight = 400;
  headerEl.offsetParent = cardEl;
  headerEl.offsetTop = 0;
  headerEl.offsetHeight = 74;
  scrollEl.offsetParent = cardEl;
  scrollEl.offsetTop = 74;
  scrollEl.clientTop = 0;
  scrollEl.clientHeight = 290;
  scrollEl.offsetHeight = 290;
  rowEl.offsetParent = cardEl;
  rowEl.offsetTop = 80;
  rowEl.offsetHeight = 278; // 80 - 74 + 278 + padBottom(6) = 290
  footerEl.offsetParent = cardEl;
  footerEl.offsetTop = 364;
  footerEl.offsetHeight = 36;
  ghostLayer.offsetParent = cardEl;

  let resolveFlip;
  const flipAnim = {
    playState: 'running',
    effect: { getComputedTiming: () => ({ progress: 0.1 }) },
    finished: new Promise((resolve) => {
      resolveFlip = resolve;
    }),
    cancel() {
      flipAnim.playState = 'idle';
      resolveFlip();
    },
  };
  rowEl.animate = () => flipAnim;
  let rowTop = 380;
  rowEl.getBoundingClientRect = () => ({ left: 0, top: rowTop, width: 600, height: 278 });

  const reporter = rpc.createSizeReporter({
    observeEl: cardEl,
    scrollEl,
    maxScrollHeight: 360,
    fallbackMaxHeight: 800,
  });
  const sizeHeights = () =>
    env.posted.filter((m) => m.method === 'ui/notifications/size-changed').map((m) => m.params.height);

  // Initial diff-open state at 470px.
  cardEl.scrollHeight = 470;
  scrollEl.scrollHeight = 599;
  scrollEl.clientHeight = 360;
  reporter.report();
  assert.deepEqual(sizeHeights(), [470]);

  // Collapse diff: start downward FLIP on rowEl while Chromium reports transform-inflated scrollHeight (593).
  const prevRects = env.sandbox.window.WinExplorerMotion.captureRects([rowEl]);
  rowTop = 80;
  env.sandbox.window.WinExplorerMotion.playFlip(prevRects, [rowEl]);
  cardEl.scrollHeight = 400;
  scrollEl.clientHeight = 290;
  scrollEl.scrollHeight = 593;

  // Both explicit report() and ResizeObserver must compute true untransformed height 400 (never 470 or 540).
  reporter.report();
  observerCb?.();
  assert.deepEqual(sizeHeights(), [470, 400]);

  // When FLIP settles and Chromium's real scrollHeight adjusts (e.g. 398), settle callback syncs automatically.
  cardEl.scrollHeight = 398;
  cardEl.clientHeight = 398;
  cardEl.offsetHeight = 398;
  scrollEl.scrollHeight = 288;
  scrollEl.clientHeight = 288;
  flipAnim.playState = 'finished';
  resolveFlip();
  await flush();
  assert.deepEqual(sizeHeights(), [470, 400, 398]);
});

test('isInteractiveControlTarget covers full tag, descendant, and option matrix', () => {
  const env = createBrowserSandbox();
  env.loadScript('ui/shared/actions.js');
  const { isInteractiveControlTarget } = env.sandbox.window.WinExplorerUtils;
  const doc = env.sandbox.document;

  const btn = doc.createElement('button');
  const btnChild = doc.createElement('span');
  btn.appendChild(btnChild);

  const link = doc.createElement('a');
  const linkChild = doc.createElement('span');
  link.appendChild(linkChild);

  const input = doc.createElement('input');
  const textarea = doc.createElement('textarea');
  const select = doc.createElement('select');
  const editable = doc.createElement('div');
  editable.setAttribute('contenteditable', 'true');
  const roleBtn = doc.createElement('div');
  roleBtn.setAttribute('role', 'button');
  const plainDiv = doc.createElement('div');

  assert.equal(isInteractiveControlTarget(null), false);
  assert.equal(isInteractiveControlTarget(undefined), false);

  // BUTTON and descendants inside BUTTON are always interactive regardless of options.
  assert.equal(isInteractiveControlTarget(btn), true);
  assert.equal(isInteractiveControlTarget(btn, { includeAnchors: false, includeInput: false }), true);
  assert.equal(isInteractiveControlTarget(btnChild), true);
  assert.equal(isInteractiveControlTarget(btnChild, { includeAnchors: false }), true);

  // A and descendants inside A depend strictly on includeAnchors (default true).
  assert.equal(isInteractiveControlTarget(link), true);
  assert.equal(isInteractiveControlTarget(link, { includeAnchors: true }), true);
  assert.equal(isInteractiveControlTarget(link, { includeAnchors: false }), false);
  assert.equal(isInteractiveControlTarget(linkChild, { includeAnchors: true }), true);
  assert.equal(isInteractiveControlTarget(linkChild, { includeAnchors: false }), false);

  // INPUT depends strictly on includeInput (default false).
  assert.equal(isInteractiveControlTarget(input), false);
  assert.equal(isInteractiveControlTarget(input, { includeInput: false }), false);
  assert.equal(isInteractiveControlTarget(input, { includeInput: true }), true);

  // Non-button/anchor/input controls (handled separately by upstream isTextInput/isInput guards) return false.
  assert.equal(isInteractiveControlTarget(textarea, { includeInput: true, includeAnchors: true }), false);
  assert.equal(isInteractiveControlTarget(select, { includeInput: true, includeAnchors: true }), false);
  assert.equal(isInteractiveControlTarget(editable, { includeInput: true, includeAnchors: true }), false);
  assert.equal(isInteractiveControlTarget(roleBtn, { includeInput: true, includeAnchors: true }), false);
  assert.equal(isInteractiveControlTarget(plainDiv, { includeInput: true, includeAnchors: true }), false);

  // Detached target object without .closest() falls back cleanly without throwing.
  assert.equal(isInteractiveControlTarget({ tagName: 'SPAN' }), false);
  assert.equal(isInteractiveControlTarget({ tagName: 'A' }, { includeAnchors: true }), true);
  assert.equal(isInteractiveControlTarget({ tagName: 'A' }, { includeAnchors: false }), false);
});

test('createDelayedSpinner handles cancel-before-delay, delayed activation, shouldActivate gating, and idempotent stop', () => {
  const env = createBrowserSandbox();
  const clock = installManualTimers(env);
  env.loadScript('ui/shared/actions.js');
  const { createDelayedSpinner } = env.sandbox.window.WinExplorerUtils;

  const btn = env.sandbox.document.createElement('button');
  let delayedStarts = 0;
  let ends = 0;
  const spinner = createDelayedSpinner(btn, {
    delayMs: 160,
    onDelayedStart: () => { delayedStarts += 1; },
    onEnd: () => { ends += 1; },
  });

  // 1) Cancel before delayMs: never shows .is-spinning or invokes onDelayedStart; keeps is-spin-once unless clearOnce.
  spinner.start();
  assert.equal(btn.classList.contains('is-spin-once'), true);
  assert.equal(btn.classList.contains('is-spinning'), false);
  assert.equal(clock.active().length, 1);
  assert.equal(clock.active()[0].ms, 160);
  spinner.stop();
  assert.equal(clock.active().length, 0);
  assert.equal(delayedStarts, 0);
  assert.equal(ends, 1);
  assert.equal(btn.classList.contains('is-spinning'), false);
  assert.equal(btn.classList.contains('is-spin-once'), true, 'fast finish preserves single-turn spin animation');

  spinner.stop({ clearOnce: true });
  assert.equal(btn.classList.contains('is-spin-once'), false);
  assert.equal(ends, 2);

  // 2) Delay elapses: switches from is-spin-once to is-spinning and fires onDelayedStart, then stop cleans up.
  spinner.start();
  clock.flushAll();
  assert.equal(delayedStarts, 1);
  assert.equal(btn.classList.contains('is-spin-once'), false);
  assert.equal(btn.classList.contains('is-spinning'), true);
  spinner.stop();
  assert.equal(btn.classList.contains('is-spinning'), false);
  assert.equal(ends, 3);

  // 3) shouldActivate returning false suppresses delayed spinner; spinOnce: false skips single-turn class.
  spinner.start({ spinOnce: false, shouldActivate: () => false });
  assert.equal(btn.classList.contains('is-spin-once'), false);
  clock.flushAll();
  assert.equal(delayedStarts, 1);
  assert.equal(btn.classList.contains('is-spinning'), false);

  // 4) Back-to-back start() cancels prior timer (no double activation), and repeated stop() is safe.
  spinner.start();
  spinner.start();
  assert.equal(clock.active().length, 1);
  clock.flushAll();
  assert.equal(delayedStarts, 2);
  spinner.stop();
  spinner.stop();
  assert.equal(btn.classList.contains('is-spinning'), false);
  assert.equal(clock.active().length, 0);
});

test('all three cards enforce ui/resource-teardown invariant: every ResizeObserver disconnected and timers/rAF cleared', async () => {
  for (const cardName of ['inline', 'question', 'browser']) {
    const target = getTarget(cardName);
    const env = createPageSandbox(target, { loadScripts: false });
    const clock = installManualTimers(env);
    const raf = installManualRaf(env);

    const observers = [];
    env.sandbox.ResizeObserver = class {
      constructor(cb) {
        this.cb = cb;
        this.observing = false;
        this.everDisconnected = false;
        observers.push(this);
      }
      observe() {
        this.observing = true;
      }
      disconnect() {
        this.observing = false;
        this.everDisconnected = true;
      }
    };

    for (const relPath of target.sharedScripts) env.loadScript(relPath);
    env.loadScriptsTogether(target.pageScripts);
    answerInitialize(env, { message: {}, updateModelContext: {} });
    await flush();

    if (cardName === 'inline') {
      emitToolResult(env, {
        title: '卸载巡检',
        sourceMode: 'git',
        git: { root: 'D:\\repo', scope: 'D:\\repo' },
        maxVisible: 10,
        items: [
          { name: 'a.js', path: 'D:\\repo\\a.js', exists: true, size: 50, ext: '.js', status: { key: 'modified', label: '修改' }, git: { added: 1, deleted: 0 } },
          { name: 'b.js', path: 'D:\\repo\\b.js', exists: true, size: 60, ext: '.js', status: { key: 'added', label: '新增' }, git: { added: 2, deleted: 0 } },
        ],
      });
      // Open a diff (arms 15000ms RPC timer) without replying so teardown must cancel it.
      env.elements.get('list').querySelector('.mini-btn.diff').click();
    } else if (cardName === 'question') {
      emitToolResult(env, {
        card: {
          cardId: 'qcard_teardown_inv',
          title: '卸载巡检',
          questions: [{ id: 'q1', prompt: '说明', type: 'text' }],
        },
        submission: null,
      });
      // Type in textarea (arms 500ms draftSaveTimer) and dispatch Ctrl+V (arms 35ms paste fallback timer).
      const ta = env.elements.get('q-body').querySelector('.q-textarea');
      ta.value = 'draft';
      ta.dispatch('input');
      ta.dispatch('keydown', { key: 'v', ctrlKey: true });
    } else if (cardName === 'browser') {
      emitToolResult(env, {
        mode: 'directory',
        listing: {
          currentPath: 'D:\\repo',
          parentPath: 'D:\\',
          breadcrumbs: [{ name: 'D:', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
          entries: [
            { name: 'a.txt', path: 'D:\\repo\\a.txt', exists: true, isDirectory: false, size: 10, ext: '.txt', mtimeMs: 100 },
            { name: 'b.txt', path: 'D:\\repo\\b.txt', exists: true, isDirectory: false, size: 20, ext: '.txt', mtimeMs: 200 },
          ],
          totalCount: 2,
          truncated: false,
        },
        roots: [{ label: 'repo', path: 'D:\\repo', category: 'pinned' }],
        prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: ['D:\\repo'] },
      });
      // Arm search debounce timer, undo toast timer, and Quick Look RPC timer.
      env.elements.get('search-input').value = 'a';
      env.elements.get('search-input').dispatch('input');
      const rows = env.elements.get('list-container').querySelectorAll('.file-row');
      rows[0].dispatch('click');
      rows[1].dispatch('click', { ctrlKey: true });
      env.elements.get('btn-batch-clear').click();
      rows[0].dispatch('click');
      env.emitWindowEvent('keydown', { key: ' ', target: env.elements.get('list-container'), preventDefault() {} });
    }

    // Trigger sizeReporter ResizeObserver callback to arm a pending coalescing rAF as well.
    observers[0].cb();
    assert.ok(observers.length >= 2, `${cardName}: expected >= 2 ResizeObservers, got ${observers.length}`);
    assert.equal(observers.every((o) => o.observing), true, `${cardName}: all observers should be active before teardown`);
    assert.ok(clock.active().length > 0, `${cardName}: expected active timers before teardown`);
    assert.ok(raf.active().length > 0, `${cardName}: expected active rAF before teardown`);

    env.emitWindowMessage({ jsonrpc: '2.0', id: 909, method: 'ui/resource-teardown', params: {} });
    await flush();

    const ack = env.posted.find((m) => m.id === 909 && m.result);
    assert.ok(ack, `${cardName}: must acknowledge ui/resource-teardown`);
    const disconnectedCount = observers.filter((o) => !o.observing && o.everDisconnected).length;
    assert.equal(
      disconnectedCount,
      observers.length,
      `${cardName}: every ResizeObserver (${observers.length}) must disconnect on teardown`
    );
    assert.equal(clock.active().length, 0, `${cardName}: all timers must be cleared on teardown`);
    assert.equal(raf.active().length, 0, `${cardName}: all rAF handles must be cancelled on teardown`);
  }
});

test('validateToolCallAgainstSchema accepts valid MCP calls and blocks unknown tools, missing required, bad types, bad enums, and extra fields', async () => {
  // Valid calls pass cleanly.
  assert.deepEqual(validateToolCallAgainstSchema('open_in_system', { path: 'D:\\repo\\a.txt' }), { ok: true, errors: [] });
  assert.deepEqual(
    validateToolCallAgainstSchema('update_browser_prefs', { sortBy: 'mtime', sortDir: 'desc', diffWrap: false }),
    { ok: true, errors: [] }
  );
  assert.deepEqual(
    validateToolCallAgainstSchema('get_image_preview', { path: 'D:\\repo\\shot.png', maxDim: 160 }),
    { ok: true, errors: [] }
  );

  // (a) Unknown tool name (e.g. historic wrong name open_with_default_app).
  const unknownTool = validateToolCallAgainstSchema('open_with_default_app', { path: 'D:\\repo\\a.txt' });
  assert.equal(unknownTool.ok, false);
  assert.match(unknownTool.errors.join('; '), /Unknown MCP tool/);

  // (b) Missing required property.
  const missingReq = validateToolCallAgainstSchema('open_in_system', {});
  assert.equal(missingReq.ok, false);
  assert.match(missingReq.errors.join('; '), /required property missing/);

  // (c) Wrong field type (string vs number, integer vs float).
  const wrongStr = validateToolCallAgainstSchema('open_in_system', { path: 123 });
  assert.equal(wrongStr.ok, false);
  assert.match(wrongStr.errors.join('; '), /expected string/);

  const wrongInt = validateToolCallAgainstSchema('get_image_preview', { path: 'D:\\repo\\shot.png', maxDim: 1.5 });
  assert.equal(wrongInt.ok, false);
  assert.match(wrongInt.errors.join('; '), /expected integer/);

  // (d) Invalid enum value.
  const badEnum = validateToolCallAgainstSchema('update_browser_prefs', { sortBy: 'nonexistent' });
  assert.equal(badEnum.ok, false);
  assert.match(badEnum.errors.join('; '), /not in enum/);

  const badCacheEnum = validateToolCallAgainstSchema('manage_pasted_cache', { action: 'wipe_all' });
  assert.equal(badCacheEnum.ok, false);
  assert.match(badCacheEnum.errors.join('; '), /not in enum/);

  // (e) Unknown extra property not declared in schema.
  const extraProp = validateToolCallAgainstSchema('open_in_system', { path: 'D:\\repo\\a.txt', unexpectedFlag: true });
  assert.equal(extraProp.ok, false);
  assert.match(extraProp.errors.join('; '), /unexpected property/);

  // End-to-end sandbox guard rejects invalid outbound tools/call and records schema errors.
  const env = createBrowserSandbox([], { validateToolCalls: true });
  env.loadScript('ui/shared/rpc.js');
  const bridge = env.sandbox.window.WinExplorerRpc.createBridge();
  await assert.rejects(
    bridge.callServerTool('open_with_default_app', { path: 'D:\\repo\\a.txt' }),
    /Invalid outbound MCP tools\/call/
  );
  assert.equal(env.toolCallSchemaErrors.length, 1);
  assert.equal(env.posted.some((m) => m.params?.name === 'open_with_default_app'), false);
});

test('motion helpers track concurrent downward FLIPs, redirect directional enter, and clean styles on mid-flight cancel', async () => {
  const env = createBrowserSandbox();
  const raf = installManualRaf(env);
  env.sandbox.window.matchMedia = () => ({ matches: false });
  env.sandbox.performance = { now: () => 1000 };
  env.sandbox.WeakMap = WeakMap;
  env.sandbox.WeakSet = WeakSet;
  env.loadScript('ui/shared/motion.js');

  const motion = env.sandbox.window.WinExplorerMotion;
  const doc = env.sandbox.document;

  const makeMockAnim = () => {
    let resolveFn;
    const anim = {
      playState: 'running',
      cancelled: false,
      progress: 0.4,
      effect: { getComputedTiming: () => ({ progress: anim.progress }) },
      finished: new Promise((resolve) => { resolveFn = resolve; }),
      finish() {
        anim.playState = 'finished';
        resolveFn();
      },
      cancel() {
        anim.cancelled = true;
        anim.playState = 'idle';
        resolveFn();
      },
    };
    return anim;
  };

  // 1) Multiple concurrent downward FLIPs wait until ALL settle before notifying onDownwardMotionSettled.
  const container = doc.createElement('div');
  const rowA = doc.createElement('div');
  const rowB = doc.createElement('div');
  container.appendChild(rowA);
  container.appendChild(rowB);
  doc.body.appendChild(container);

  let topA = 200;
  let topB = 260;
  rowA.getBoundingClientRect = () => ({ left: 0, top: topA, width: 300, height: 30 });
  rowB.getBoundingClientRect = () => ({ left: 0, top: topB, width: 300, height: 30 });
  const flipAnimsA = [];
  const flipAnimsB = [];
  rowA.animate = () => { const a = makeMockAnim(); flipAnimsA.push(a); return a; };
  rowB.animate = () => { const a = makeMockAnim(); flipAnimsB.push(a); return a; };

  let settledCount = 0;
  const offSettled = motion.onDownwardMotionSettled(() => { settledCount += 1; });

  const prevRects = motion.captureRects([rowA, rowB]);
  topA = 80;
  topB = 140;
  motion.playFlip(prevRects, [rowA, rowB]);
  assert.equal(flipAnimsA.length, 1);
  assert.equal(flipAnimsB.length, 1);
  assert.equal(motion.hasActiveDownwardMotion(container), true);

  flipAnimsA[0].finish();
  await flush();
  assert.equal(motion.hasActiveDownwardMotion(container), true, 'second downward FLIP is still running');
  assert.equal(settledCount, 0, 'settled callback must not fire while another downward FLIP is still active');

  flipAnimsB[0].finish();
  await flush();
  assert.equal(motion.hasActiveDownwardMotion(container), false);
  assert.equal(settledCount, 1);
  offSettled();

  // Interrupting an active FLIP via captureRects cancels the in-flight animation cleanly.
  topA = 200;
  const prev2 = motion.captureRects([rowA]);
  topA = 100;
  motion.playFlip(prev2, [rowA]);
  assert.equal(flipAnimsA[1].cancelled, false);
  motion.captureRects([rowA]);
  assert.equal(flipAnimsA[1].cancelled, true);
  assert.equal(motion.hasActiveDownwardMotion(container), false);

  // 2) animateDirectionalEnter tracks downward 'up' motion and redirects smoothly on mid-flight interruption.
  const panel = doc.createElement('div');
  doc.body.appendChild(panel);
  const dirCalls = [];
  panel.animate = (frames, opts) => {
    const a = makeMockAnim();
    dirCalls.push({ frames, opts, anim: a });
    return a;
  };
  env.sandbox.window.getComputedStyle = () => ({
    opacity: '0.8',
    transform: 'matrix(1, 0, 0, 1, 4, 0)',
  });

  assert.equal(motion.animateDirectionalEnter(panel, 'none'), null);
  motion.animateDirectionalEnter(panel, 'forward', { distance: 10 });
  assert.equal(dirCalls[0].frames[0].transform, 'translate3d(10.00px, 0.00px, 0)');

  // Mid-flight redirect to 'back' cancels previous anim and nudges from live matrix offset (4 - 5 = -1).
  motion.animateDirectionalEnter(panel, 'back', { distance: 10 });
  assert.equal(dirCalls[0].anim.cancelled, true);
  assert.equal(dirCalls[1].frames[0].opacity, 0.8);
  assert.equal(dirCalls[1].frames[0].transform, 'translate3d(-1.00px, 0.00px, 0)');
  dirCalls[1].anim.finish();
  await flush();

  // Direction 'up' moves from positive Y to 0 -> tracked as downward motion until finished.
  motion.animateDirectionalEnter(panel, 'up', { distance: 6 });
  assert.equal(motion.hasActiveDownwardMotion(panel), true);
  dirCalls[2].anim.finish();
  await flush();
  assert.equal(motion.hasActiveDownwardMotion(panel), false);

  // 3) Zoom-pan updates synchronously without a persistent rAF loop and cleans HUD/classes/styles on destroy.
  env.loadScript('ui/shared/zoom-pan.js');
  const zoomPan = env.sandbox.window.WinExplorerZoomPan;
  assert.equal(typeof zoomPan?.attachZoomPanSurface, 'function');
  const vp = doc.createElement('div');
  vp.clientWidth = 400;
  vp.clientHeight = 300;
  vp.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 300 });
  const img = doc.createElement('img');
  img.offsetWidth = 300;
  img.offsetHeight = 200;
  vp.appendChild(img);
  const zoomCtrl = zoomPan.attachZoomPanSurface(vp, img, { showHud: true });
  zoomCtrl.setZoom(2);
  assert.equal(raf.active().length, 0, 'zoom-pan must update synchronously without a persistent rAF loop');
  assert.equal(zoomCtrl.getState().scale, 2);
  assert.equal(zoomCtrl.getState().zoomed, true);
  assert.ok(img.style.transform.includes('scale('));
  assert.equal(vp.classList.contains('is-zoomed'), true);
  assert.equal(img.classList.contains('is-zoomed'), true);
  assert.ok(vp.querySelector('.zoom-hud'));
  zoomCtrl.destroy();
  assert.equal(raf.active().length, 0);
  assert.equal(img.style.transform, '', 'zoom-pan destroy must clear inline transform');
  assert.equal(vp.querySelector('.zoom-hud'), null);
  assert.equal(vp.classList.contains('is-zoomed'), false);
  assert.equal(img.classList.contains('is-zoomed'), false);
  assert.equal(vp.classList.contains('zoom-pan-viewport'), false);
  assert.equal(img.classList.contains('zoom-pan-content'), false);
});

test('shared actions dedupe in-flight spawns, show delayed pending status, unify copy & status durations, and humanize RPC timeouts', async () => {
  const env = createBrowserSandbox();
  const timers = [];
  env.sandbox.setTimeout = (fn, ms) => {
    const entry = { fn, ms, cleared: false };
    timers.push(entry);
    return timers.length;
  };
  env.sandbox.clearTimeout = (id) => {
    if (timers[id - 1]) timers[id - 1].cleared = true;
  };
  env.loadScript('ui/shared/rpc.js');
  env.loadScript('ui/shared/actions.js');
  env.loadScript('ui/shared/item-ui.js');

  const rpc = env.sandbox.window.WinExplorerRpc.createBridge();
  const connectP = rpc.connect();
  reply(env, env.posted[0].id, { hostCapabilities: { updateModelContext: {}, openFile: {}, message: {} } });
  await connectP;

  // 1) RPC timeout error hides raw JSON-RPC method names like "tools/call".
  const slowCall = rpc.callServerTool('list_directory', { path: 'D:\\slow' }, { timeoutMs: 3000 });
  const rpcTimer = timers.findLast((t) => t.ms === 3000 && !t.cleared);
  assert.ok(rpcTimer);
  rpcTimer.fn();
  await assert.rejects(slowCall, /操作响应超时，请稍后重试/);

  // 2) createActions dedupes concurrent openTerminal & startNewConversation and shows delayed pending status (>220ms).
  const notices = [];
  const actions = env.sandbox.window.WinExplorerActions.createActions({
    rpc,
    notify: (msg, isError = false, opts = null) => notices.push({ msg, isError, opts }),
  });

  const term1 = actions.openTerminal('D:\\repo');
  const term2 = actions.openTerminal('D:\\repo');
  const termReqs = env.posted.filter((m) => m.params?.name === 'open_terminal');
  assert.equal(termReqs.length, 1, 'duplicate click during in-flight openTerminal must not spawn a second terminal');
  assert.match(notices.at(-1).msg, /正在打开终端/);

  const pendingTimer = timers.findLast((t) => t.ms === 220 && !t.cleared);
  assert.ok(pendingTimer);
  pendingTimer.fn();
  assert.match(notices.at(-1).msg, /正在打开终端…/);

  reply(env, termReqs[0].id, { structuredContent: { ok: true, path: 'D:\\repo' } });
  await Promise.all([term1, term2]);
  assert.match(notices.at(-1).msg, /已在终端打开：repo/);

  const conv1 = actions.startNewConversation({ name: 'plan.md', path: 'D:\\repo\\plan.md' });
  const conv2 = actions.startNewConversation({ name: 'plan.md', path: 'D:\\repo\\plan.md' });
  const convReqs = env.posted.filter((m) => m.method === 'ui/message');
  assert.equal(convReqs.length, 1, 'duplicate click during startNewConversation must not spawn duplicate sessions');
  reply(env, convReqs[0].id, {});
  await Promise.all([conv1, conv2]);

  // 3) Unified copy: attachToContext uses "已引用到下一条消息" (no "挂载"), preview error avoids "URI".
  const attachP = actions.attachToContext({ name: 'a.js', path: 'D:\\repo\\a.js' });
  const attachReq = env.posted.filter((m) => m.method === 'ui/update-model-context').at(-1);
  reply(env, attachReq.id, {});
  await attachP;
  assert.match(notices.at(-1).msg, /已引用到下一条消息：a\.js/);
  assert.equal(notices.at(-1).msg.includes('挂载'), false);

  await actions.previewInAuxPane({ name: 'no-uri.bin', path: 'D:\\repo\\no-uri.bin' });
  assert.equal(notices.at(-1).isError, true);
  assert.equal(notices.at(-1).msg.includes('URI'), false);

  // 4) createStatusNotifier applies differentiated default durations: 2800ms normal, 4500ms error, 5000ms action.
  const statusEl = env.sandbox.document.createElement('div');
  env.sandbox.document.body.appendChild(statusEl);
  const notifier = env.sandbox.window.WinExplorerUtils.createStatusNotifier(statusEl);
  notifier('已完成');
  assert.equal(timers.at(-1).ms, 2800);
  notifier('操作失败', true);
  assert.equal(timers.at(-1).ms, 4500);
  notifier('已移除', false, { actionLabel: '撤销', onAction() {} });
  assert.equal(timers.at(-1).ms, 5000);
  // Replacing a focused action button must recompute focusedInside so the next plain message still schedules auto-dismiss.
  const actionBtn = statusEl.querySelector('.status-bar-action');
  actionBtn.focus();
  statusEl.dispatch('focusin');
  const timerCountBeforeOverwrite = timers.length;
  notifier('普通完成');
  assert.equal(timers.length, timerCountBeforeOverwrite + 1);
  assert.equal(timers.at(-1).ms, 2800);

  // 5) Directory context-menu quick actions distinguish "进入" (folder) vs "打开" (external).
  const dirMenu = env.sandbox.window.WinExplorerItemUi.buildItemContextMenu({
    item: { name: 'src', path: 'D:\\repo\\src', isDirectory: true, exists: true },
    actions,
    onEnterDir: () => {},
  });
  const bar = dirMenu.find((e) => e.type === 'bar');
  assert.ok(bar);
  const enterBtn = bar.items.find((it) => it.label === '进入');
  const openBtn = bar.items.find((it) => it.label === '打开');
  assert.equal(enterBtn?.icon, 'folder');
  assert.equal(openBtn?.icon, 'external');
});

test('ui-host reply() rejects extra error argument to prevent silent misuse instead of replyError()', () => {
  assert.throws(
    () => reply({ emitWindowMessage() {} }, 1, null, { message: 'boom' }),
    /replyError/
  );
});

test('rpc bridge disposes idempotently on pagehide, cleans listeners, and tags TIMEOUT/DISPOSED error codes', async () => {
  const env = createBrowserSandbox();
  const clock = installManualTimers(env);
  let disconnects = 0;
  env.sandbox.ResizeObserver = class {
    observe() {}
    disconnect() { disconnects += 1; }
  };
  env.loadScript('ui/shared/rpc.js');

  const rpc = env.sandbox.window.WinExplorerRpc.createBridge({ maxConcurrentToolCalls: 1 });
  let teardownCount = 0;
  rpc.onTeardown(() => {
    teardownCount += 1;
  });

  const conn = rpc.connect();
  reply(env, env.posted[0].id, { hostCapabilities: { message: {} } });
  await conn;

  // 1) Timeout errors expose err.code === 'TIMEOUT' while preserving the Chinese user-facing message.
  const msgTimeoutP = rpc.sendRequest('ui/message', { role: 'user', content: [] }, { timeoutMs: 2500 });
  const msgTimer = clock.active().find((t) => t.ms === 2500);
  assert.ok(msgTimer);
  clock.runNext((t) => t === msgTimer);
  await assert.rejects(msgTimeoutP, (err) => {
    assert.equal(err.code, 'TIMEOUT');
    assert.equal(err.message, '发送消息响应超时，请稍后重试');
    return true;
  });

  const toolTimeoutP = rpc.callServerTool('list_directory', {}, { timeoutMs: 3000 });
  const toolTimer = clock.active().find((t) => t.ms === 3000);
  assert.ok(toolTimer);
  clock.runNext((t) => t === toolTimer);
  await assert.rejects(toolTimeoutP, (err) => {
    assert.equal(err.code, 'TIMEOUT');
    assert.equal(err.message, '操作响应超时，请稍后重试');
    return true;
  });

  // 2) pagehide invokes idempotent dispose(), disconnects observers, removes message/pagehide listeners,
  // and rejects in-flight + queued + late requests with err.code === 'DISPOSED'.
  rpc.createSizeReporter({ observeEl: env.sandbox.document.body });
  const activeCall = rpc.callServerTool('first');
  const queuedCall = rpc.callServerTool('queued');

  const postedBeforeHide = env.posted.length;
  env.emitWindowEvent('pagehide');
  assert.equal(rpc.isConnected(), false);
  assert.equal(teardownCount, 1);
  assert.equal(disconnects, 1);
  assert.equal(clock.active().length, 0);

  for (const p of [activeCall, queuedCall]) {
    await assert.rejects(p, (err) => {
      assert.equal(err.code, 'DISPOSED');
      assert.equal(err.message, '界面资源已卸载');
      return true;
    });
  }
  await assert.rejects(rpc.callServerTool('late'), (err) => {
    assert.equal(err.code, 'DISPOSED');
    assert.equal(err.message, '界面资源已卸载');
    return true;
  });

  // Repeated pagehide and subsequent message-driven teardown must be complete no-ops (listeners removed).
  env.emitWindowEvent('pagehide');
  env.emitWindowMessage({ jsonrpc: '2.0', id: 777, method: 'ui/resource-teardown', params: {} });
  assert.equal(teardownCount, 1);
  assert.equal(disconnects, 1);
  assert.equal(env.posted.length, postedBeforeHide);

  // 3) Notification-style ui/resource-teardown (without id) also runs dispose() cleanly without posting a reply.
  const envNotif = createBrowserSandbox();
  envNotif.loadScript('ui/shared/rpc.js');
  const rpcNotif = envNotif.sandbox.window.WinExplorerRpc.createBridge();
  let notifTeardowns = 0;
  rpcNotif.onTeardown(() => {
    notifTeardowns += 1;
  });
  const connNotif = rpcNotif.connect();
  reply(envNotif, envNotif.posted[0].id, {});
  await connNotif;
  const postedBeforeNotif = envNotif.posted.length;
  envNotif.emitWindowMessage({ jsonrpc: '2.0', method: 'ui/resource-teardown', params: {} });
  envNotif.emitWindowEvent('pagehide');
  assert.equal(rpcNotif.isConnected(), false);
  assert.equal(notifTeardowns, 1);
  assert.equal(envNotif.posted.length, postedBeforeNotif);
});

test('rpc bridge latches targetOrigin from first valid ui/initialize response and falls back to "*" for opaque null origin', async () => {
  const createOriginEnv = () => {
    const env = createBrowserSandbox();
    const postCalls = [];
    const origPost = env.parentWin.postMessage.bind(env.parentWin);
    env.parentWin.postMessage = (payload, targetOrigin) => {
      postCalls.push({ payload, targetOrigin });
      return origPost(payload, targetOrigin);
    };
    env.loadScript('ui/shared/rpc.js');
    return { env, postCalls };
  };

  // 1) Concrete origin is latched on first valid ui/initialize response; forged sources cannot latch it.
  const { env: envHost, postCalls: hostPosts } = createOriginEnv();
  const rpcHost = envHost.sandbox.window.WinExplorerRpc.createBridge();
  const connHost = rpcHost.connect();
  assert.equal(hostPosts[0].payload.method, 'ui/initialize');
  assert.equal(hostPosts[0].targetOrigin, '*');

  const initId = hostPosts[0].payload.id;
  envHost.emitWindowEvent('message', {
    data: { jsonrpc: '2.0', id: initId, result: {} },
    source: {},
    origin: 'https://evil.invalid',
  });
  assert.equal(rpcHost.isConnected(), false);

  envHost.emitWindowEvent('message', {
    data: { jsonrpc: '2.0', id: initId, result: { hostCapabilities: { message: {} } } },
    source: envHost.parentWin,
    origin: 'https://antigravity.local',
  });
  await connHost;

  const initNotif = hostPosts.find((c) => c.payload.method === 'ui/notifications/initialized');
  assert.ok(initNotif);
  assert.equal(initNotif.targetOrigin, 'https://antigravity.local');

  const toolP = rpcHost.callServerTool('list_directory', { path: 'D:\\repo' });
  const toolPost = hostPosts.find((c) => c.payload.method === 'tools/call');
  assert.equal(toolPost.targetOrigin, 'https://antigravity.local');

  // Messages from a mismatched origin are ignored after targetOrigin is latched.
  envHost.emitWindowEvent('message', {
    data: { jsonrpc: '2.0', id: toolPost.payload.id, result: { structuredContent: { spoofed: true } } },
    source: envHost.parentWin,
    origin: 'https://other.invalid',
  });
  envHost.emitWindowEvent('message', {
    data: { jsonrpc: '2.0', id: toolPost.payload.id, result: { structuredContent: { ok: true } } },
    source: envHost.parentWin,
    origin: 'https://antigravity.local',
  });
  assert.equal((await toolP).structuredContent.ok, true);

  // Teardown ack also targets the latched origin.
  envHost.emitWindowEvent('message', {
    data: { jsonrpc: '2.0', id: 501, method: 'ui/resource-teardown', params: {} },
    source: envHost.parentWin,
    origin: 'https://antigravity.local',
  });
  const teardownAck = hostPosts.find((c) => c.payload.id === 501 && c.payload.result);
  assert.ok(teardownAck);
  assert.equal(teardownAck.targetOrigin, 'https://antigravity.local');

  // 2) Sandboxed opaque origin ("null") continues falling back to "*".
  const { env: envOpaque, postCalls: opaquePosts } = createOriginEnv();
  const rpcOpaque = envOpaque.sandbox.window.WinExplorerRpc.createBridge();
  const connOpaque = rpcOpaque.connect();
  envOpaque.emitWindowEvent('message', {
    data: { jsonrpc: '2.0', id: opaquePosts[0].payload.id, result: {} },
    source: envOpaque.parentWin,
    origin: 'null',
  });
  await connOpaque;
  const opaqueNotif = opaquePosts.find((c) => c.payload.method === 'ui/notifications/initialized');
  assert.equal(opaqueNotif.targetOrigin, '*');
  const opaqueTool = rpcOpaque.callServerTool('list_directory', {});
  const opaqueCallPost = opaquePosts.find((c) => c.payload.method === 'tools/call');
  assert.equal(opaqueCallPost.targetOrigin, '*');
  envOpaque.emitWindowEvent('message', {
    data: { jsonrpc: '2.0', id: opaqueCallPost.payload.id, result: { structuredContent: {} } },
    source: envOpaque.parentWin,
    origin: 'null',
  });
  await opaqueTool;
});

test('createSizeReporter.expandForMenu overwrites menuMinHeight so switching from tall to short menu does not stay monotonically locked', async () => {
  const env = createBrowserSandbox();
  env.loadScript('ui/shared/rpc.js');

  const rpc = env.sandbox.window.WinExplorerRpc.createBridge();
  const conn = rpc.connect();
  reply(env, env.posted[0].id, {
    hostContext: { containerDimensions: { maxHeight: 600 } },
  });
  await conn;

  const cardEl = env.sandbox.document.createElement('div');
  cardEl.scrollHeight = 140;
  cardEl.getBoundingClientRect = () => ({ width: 360, height: 140, left: 0, top: 0, bottom: 140 });

  const reporter = rpc.createSizeReporter({
    observeEl: cardEl,
    minHeight: 96,
    fallbackMaxHeight: 800,
  });
  const heights = () =>
    env.posted.filter((m) => m.method === 'ui/notifications/size-changed').map((m) => m.params.height);

  reporter.report();
  assert.deepEqual(heights(), [140]);

  // Expand for a tall menu/lightbox first.
  assert.equal(reporter.expandForMenu(460), 460);
  assert.deepEqual(heights(), [140, 460]);

  // Directly switch to a shorter menu without resetMenuHeight(): must shrink cleanly instead of locking at 460.
  assert.equal(reporter.expandForMenu(220.4), 221);
  assert.deepEqual(heights(), [140, 460, 221]);

  // Values above maxHeight clamp to maxH; negative/zero values clamp to 0 and restore natural card height.
  assert.equal(reporter.expandForMenu(950), 600);
  assert.deepEqual(heights(), [140, 460, 221, 600]);

  assert.equal(reporter.expandForMenu(-20), 0);
  assert.deepEqual(heights(), [140, 460, 221, 600, 140]);
});

test('rpc bridge exposes cloned getHostContext(), passes it to onHostContext, and supports functional maxScrollHeight in both reporter branches', async () => {
  const env = createBrowserSandbox();
  env.loadScript('ui/shared/rpc.js');

  const hostContexts = [];
  const rpc = env.sandbox.window.WinExplorerRpc.createBridge({
    onHostContext: (ctx) => {
      hostContexts.push(ctx);
    },
  });

  const conn = rpc.connect();
  reply(env, env.posted[0].id, {
    hostContext: { theme: 'dark', containerDimensions: { maxHeight: 500 } },
  });
  await conn;

  assert.equal(hostContexts.length, 1);
  assert.equal(hostContexts[0].theme, 'dark');
  assert.equal(hostContexts[0].containerDimensions.maxHeight, 500);

  // getHostContext() returns a shallow copy so top-level mutation does not pollute bridge state.
  const snap = rpc.getHostContext();
  assert.equal(snap.theme, 'dark');
  snap.theme = 'light';
  assert.equal(rpc.getHostContext().theme, 'dark');

  // host-context-changed invokes onHostContext with merged context.
  emitHostContext(env, { containerDimensions: { maxHeight: 700 } });
  assert.equal(hostContexts.length, 2);
  assert.equal(hostContexts[1].theme, 'dark');
  assert.equal(hostContexts[1].containerDimensions.maxHeight, 700);
  assert.equal(rpc.getHostContext().containerDimensions.maxHeight, 700);

  // Functional maxScrollHeight(maxH) works in both default branch and custom measureHeight branch.
  const cardEl = env.sandbox.document.createElement('div');
  const scrollEl = env.sandbox.document.createElement('div');
  cardEl.scrollHeight = 200;
  cardEl.clientHeight = 200;
  cardEl.offsetHeight = 200;
  scrollEl.clientHeight = 100;
  scrollEl.scrollHeight = 900;

  const seenMaxHDefault = [];
  const defaultReporter = rpc.createSizeReporter({
    observeEl: cardEl,
    scrollEl,
    maxScrollHeight: (maxH) => {
      seenMaxHDefault.push(maxH);
      return maxH - 300;
    },
    fallbackMaxHeight: 800,
  });
  const heights = () =>
    env.posted.filter((m) => m.method === 'ui/notifications/size-changed').map((m) => m.params.height);

  // maxH=700 => maxScroll=400 => overflow=300 => total=500.
  defaultReporter.report();
  assert.deepEqual(seenMaxHDefault, [700]);
  assert.equal(heights().at(-1), 500);

  // Lift maxH to 900 => maxScroll=600 => overflow=500 => total=700.
  emitHostContext(env, { containerDimensions: { maxHeight: 900 } });
  defaultReporter.report();
  assert.deepEqual(seenMaxHDefault, [700, 900]);
  assert.equal(heights().at(-1), 700);

  // Custom measureHeight branch also receives resolved dynamic maxScrollHeight.
  const seenMaxHCustom = [];
  const customReporter = rpc.createSizeReporter({
    observeEl: cardEl,
    scrollEl,
    maxScrollHeight: (maxH) => {
      seenMaxHCustom.push(maxH);
      return maxH - 450;
    },
    measureHeight: ({ measureFlexCardHeight }) => measureFlexCardHeight() + 20,
    fallbackMaxHeight: 800,
  });
  // maxH=900 => maxScroll=450 => overflow=350 => flex=550 => +20 = 570.
  customReporter.report();
  assert.deepEqual(seenMaxHCustom, [900]);
  assert.equal(heights().at(-1), 570);
});

test('copyFiles dedupes paths in order, startNewConversationMany gates/dedupes/caps/locks, and itemKeyFor/findRowByKey isolate literal #L9', async () => {
  const env = createBrowserSandbox();
  env.loadScript('ui/shared/rpc.js');
  env.loadScript('ui/shared/actions.js');
  env.loadScript('ui/shared/item-ui.js');

  const { captureListFocus, restoreListFocus } = env.sandbox.window.WinExplorerUtils;
  const { itemKeyFor, findRowByKey, getRowActionFocusCandidates } = env.sandbox.window.WinExplorerItemUi;

  // 1) itemKeyFor & findRowByKey isolate literal "a.js#L9" from ({ path: "a.js", location: "L9" }).
  const litKey = itemKeyFor({ path: 'D:\\repo\\a.js#L9' });
  const locKey = itemKeyFor({ path: 'D:/repo/a.js', location: ' #l9 ' });
  const locKey2 = itemKeyFor({ path: 'D:\\repo\\a.js', location: 'L85' });
  assert.equal(itemKeyFor(null), '');
  assert.notEqual(litKey, locKey);
  assert.equal(locKey, 'd:\\repo\\a.js\0L9');
  assert.equal(litKey, 'd:\\repo\\a.js#l9');

  const list = env.sandbox.document.createElement('div');
  env.sandbox.document.body.appendChild(list);
  const makeRow = (filePath, key, withBtn = true) => {
    const row = env.sandbox.document.createElement('div');
    row.className = 'row';
    row.dataset.path = filePath;
    if (key !== undefined) row.dataset.itemKey = key;
    if (withBtn) {
      const btn = env.sandbox.document.createElement('button');
      btn.className = 'mini-btn';
      btn.dataset.rowAction = 'reveal';
      row.appendChild(btn);
    }
    list.appendChild(row);
    return row;
  };
  const rowLit = makeRow('D:\\repo\\a.js#L9', litKey);
  const rowLoc9 = makeRow('D:\\repo\\a.js', locKey);
  const rowLoc85 = makeRow('D:\\repo\\a.js', locKey2);
  const rowLegacy = makeRow('D:\\repo\\legacy.js', undefined);

  assert.strictEqual(findRowByKey(list, litKey), rowLit);
  assert.strictEqual(findRowByKey(list, locKey), rowLoc9);
  assert.strictEqual(findRowByKey(list, locKey2), rowLoc85);
  assert.equal(findRowByKey(list, 'd:\\repo\\a.js'), null, 'must not fall back onto rows that have dataset.itemKey');
  assert.strictEqual(findRowByKey(list, 'D:/repo/legacy.js'), rowLegacy, 'legacy rows without itemKey fall back to samePath');
  assert.equal(findRowByKey(null, litKey), null);

  // captureListFocus + restoreListFocus distinguishes multi-line rows on the same file.
  const btn85 = rowLoc85.querySelector('button');
  btn85.focus();
  const focusSnap = captureListFocus(list, '.row');
  assert.equal(focusSnap.kind, 'row');
  assert.equal(focusSnap.itemKey, locKey2);
  assert.equal(focusSnap.action, 'reveal');
  env.sandbox.document.body.focus();
  restoreListFocus(list, focusSnap, {
    rowSelector: '.row',
    actionSelector: 'button',
    getActionCandidates: getRowActionFocusCandidates,
  });
  assert.strictEqual(env.sandbox.document.activeElement, btn85);

  // 2) copyFiles deduplicates paths by normalizeUiPath while preserving order.
  const notices = [];
  const rpc = env.sandbox.window.WinExplorerRpc.createBridge();
  const actions = env.sandbox.window.WinExplorerActions.createActions({
    rpc,
    notify: (msg, isError = false) => notices.push({ msg, isError }),
  });

  // Before connect (no message capability), startNewConversationMany rejects cleanly.
  assert.equal(await actions.startNewConversationMany([{ path: 'D:\\repo\\a.js', exists: true }]), false);
  assert.equal(notices.at(-1).isError, true);
  assert.equal(env.posted.some((m) => m.method === 'ui/message'), false);

  const conn = rpc.connect();
  reply(env, env.posted[0].id, { hostCapabilities: { message: {}, updateModelContext: {} } });
  await conn;

  const copyP = actions.copyFiles(['D:\\repo\\a.js', 'd:/repo/a.js', 'D:\\repo\\b.js', 'D:\\REPO\\A.JS\\']);
  const copyReq = env.posted.findLast((m) => m.params?.name === 'copy_file_to_clipboard');
  assert.deepEqual(Array.from(copyReq.params.arguments.paths), ['D:\\repo\\a.js', 'D:\\repo\\b.js']);
  reply(env, copyReq.id, { structuredContent: { count: 2 } });
  assert.equal(await copyP, true);

  // 3) startNewConversationMany filters missing/broken, dedupes path+location, single-flights, and flashes button.
  assert.equal(
    await actions.startNewConversationMany([
      { path: 'D:\\repo\\gone.js', exists: false },
      { path: 'D:\\repo\\broken.lnk', exists: true, isBrokenLink: true },
    ]),
    false
  );
  assert.equal(notices.at(-1).isError, true);

  const triggerBtn = env.sandbox.document.createElement('button');
  const batchItems = [
    { name: 'a.js', path: 'D:\\repo\\a.js', location: 'L10', exists: true },
    { name: 'a.js', path: 'd:/repo/a.js', location: '#l10', exists: true },
    { name: 'a.js', path: 'D:\\repo\\a.js', location: 'L85', exists: true },
    { name: 'gone.js', path: 'D:\\repo\\gone.js', exists: false },
  ];
  const conv1 = actions.startNewConversationMany(batchItems, triggerBtn, '文件卡片');
  const conv2 = actions.startNewConversationMany(batchItems, triggerBtn, '文件卡片');
  const msgReqs = env.posted.filter((m) => m.method === 'ui/message');
  assert.equal(msgReqs.length, 1, 'newConv:batch lock must block concurrent duplicate clicks');
  assert.equal(msgReqs[0].params.role, 'user');
  assert.deepEqual(
    JSON.parse(JSON.stringify(msgReqs[0].params._meta)),
    { 'com.google.antigravity/message': { target: 'new' } }
  );
  const promptText = msgReqs[0].params.content[0].text;
  assert.ok(promptText.includes('D:\\repo\\a.js#L10'));
  assert.ok(promptText.includes('D:\\repo\\a.js#L85'));
  assert.equal(promptText.includes('gone.js'), false);

  reply(env, msgReqs[0].id, { _meta: { 'com.google.antigravity/message': { conversationId: 'batch9876-5432' } } });
  assert.equal(await conv1, true);
  assert.equal(await conv2, false);
  assert.match(notices.at(-1).msg, /已针对这 2 项新开后台对话/);
  assert.equal(triggerBtn.classList.contains('is-copied'), true);

  // Over 30 items caps at 30 and includes omission hint.
  const manyItems = Array.from({ length: 34 }, (_, i) => ({
    name: `f${i}.js`,
    path: `D:\\repo\\f${i}.js`,
    exists: true,
  }));
  const capP = actions.startNewConversationMany(manyItems, null, '文件浏览器');
  const capReq = env.posted.filter((m) => m.method === 'ui/message').at(-1);
  assert.ok(capReq.params.content[0].text.includes('30 项'));
  assert.ok(capReq.params.content[0].text.includes('另有 4 项'));
  assert.equal(capReq.params.content[0].text.includes('f30.js'), false);
  reply(env, capReq.id, {});
  assert.equal(await capP, true);
});

test('update_browser_prefs schema and handler validate and clamp v4 preferences without redundant disk writes', async (t) => {
  // Schema validation: valid values accepted; invalid types/enums rejected.
  assert.deepEqual(
    validateToolCallAgainstSchema('update_browser_prefs', {
      groupByDir: true,
      browserViewMode: 'grid',
      previewPaneOpen: false,
      previewPaneWidth: 420,
    }),
    { ok: true, errors: [] }
  );
  assert.equal(validateToolCallAgainstSchema('update_browser_prefs', { groupByDir: 'true' }).ok, false);
  assert.equal(validateToolCallAgainstSchema('update_browser_prefs', { browserViewMode: 'columns' }).ok, false);
  assert.equal(validateToolCallAgainstSchema('update_browser_prefs', { previewPaneOpen: 1 }).ok, false);
  assert.equal(validateToolCallAgainstSchema('update_browser_prefs', { previewPaneWidth: 380.5 }).ok, false);

  // Runtime handler clamps previewPaneWidth, ignores invalid values, skips roots, and avoids redundant writes.
  const dir = useTempDir(t);
  const stateStore = createStateStore(path.join(dir, 'state.json'));
  let rootsCalls = 0;
  const browserService = {
    getQuickRoots: async () => {
      rootsCalls += 1;
      return [];
    },
  };
  const shell = { getDrives: async () => [], getCachedDrives: () => [] };

  const resLow = await handleUpdateBrowserPrefs(
    {
      groupByDir: true,
      browserViewMode: 'grid',
      previewPaneOpen: false,
      previewPaneWidth: 100,
    },
    { stateStore, shell, browserService }
  );
  assert.equal(resLow.isError, undefined);
  assert.equal(rootsCalls, 0);
  assert.equal('roots' in resLow.structuredContent, false);
  assert.equal(resLow.structuredContent.prefs.groupByDir, true);
  assert.equal(resLow.structuredContent.prefs.browserViewMode, 'grid');
  assert.equal(resLow.structuredContent.prefs.previewPaneOpen, false);
  assert.equal(resLow.structuredContent.prefs.previewPaneWidth, 260);

  // Repeating previewPaneWidth=100 when already clamped at 260 must be a no-op (no version bump).
  const versionAt260 = stateStore.getVersion();
  const resRepeat = await handleUpdateBrowserPrefs({ previewPaneWidth: 100 }, { stateStore, shell, browserService });
  assert.equal(resRepeat.structuredContent.prefs.previewPaneWidth, 260);
  assert.equal(stateStore.getVersion(), versionAt260);

  // High value clamps to 720; invalid runtime values are ignored without mutating persisted state.
  const resHigh = await handleUpdateBrowserPrefs(
    {
      previewPaneWidth: 999,
      browserViewMode: 'invalid-mode',
      groupByDir: 'nope',
      previewPaneOpen: null,
    },
    { stateStore, shell, browserService }
  );
  assert.equal(resHigh.structuredContent.prefs.previewPaneWidth, 720);
  assert.equal(resHigh.structuredContent.prefs.browserViewMode, 'grid');
  assert.equal(resHigh.structuredContent.prefs.groupByDir, true);
  assert.equal(resHigh.structuredContent.prefs.previewPaneOpen, false);

  const versionAt720 = stateStore.getVersion();
  await handleUpdateBrowserPrefs({ previewPaneWidth: NaN }, { stateStore, shell, browserService });
  assert.equal(stateStore.getVersion(), versionAt720);
});

test('context-menu uses native popover="auto" Top Layer lifecycle, toggle light-dismiss cleanup, and non-popover fallback', () => {
  const env = createBrowserSandbox(['menu', 'trigger', 'outside']);
  env.loadScript('ui/shared/context-menu.js');

  const menuEl = env.elements.get('menu');
  const triggerEl = env.elements.get('trigger');
  const outsideEl = env.elements.get('outside');
  let closeCalls = 0;

  const menu = env.sandbox.window.WinExplorerMenu.createContextMenu({
    menuEl,
    rowSelector: '.row',
    onClose: () => {
      closeCalls += 1;
    },
  });

  // 1) Init sets popover="auto", aria-hidden="true", and inert=true.
  assert.equal(menuEl.getAttribute('popover'), 'auto');
  assert.equal(menuEl.getAttribute('aria-hidden'), 'true');
  assert.equal(menuEl.inert, true);
  assert.equal(menuEl.matches(':popover-open'), false);

  const entries = [{ label: '复制路径', action() {} }];

  // 2) open() promotes popover to :popover-open and syncs .open + aria-hidden="false".
  triggerEl.focus();
  menu.open(24, 32, entries);
  assert.equal(menu.isOpen(), true);
  assert.equal(menuEl.matches(':popover-open'), true);
  assert.equal(menuEl.classList.contains('open'), true);
  assert.equal(menuEl.getAttribute('aria-hidden'), 'false');
  assert.equal(menuEl.inert, false);
  assert.strictEqual(env.sandbox.document.activeElement, menuEl);

  // 3) Reopening while already open keeps :popover-open true and does not fire spurious onClose.
  menu.open(36, 48, entries);
  assert.equal(closeCalls, 0);
  assert.equal(menu.isOpen(), true);
  assert.equal(menuEl.matches(':popover-open'), true);

  // 4) Native popover dismissal (e.g. Escape while focus is inside menu) fires toggle -> cleans up once & restores focus.
  menuEl.hidePopover();
  assert.equal(menu.isOpen(), false);
  assert.equal(menuEl.matches(':popover-open'), false);
  assert.equal(menuEl.classList.contains('open'), false);
  assert.equal(menuEl.getAttribute('aria-hidden'), 'true');
  assert.equal(menuEl.inert, true);
  assert.equal(menuEl.style.left, '');
  assert.equal(menuEl.children.length, 0);
  assert.equal(closeCalls, 1);
  assert.strictEqual(env.sandbox.document.activeElement, triggerEl);

  // 5) Native light-dismiss after focus moved to an outside control must NOT steal focus back to triggerEl.
  triggerEl.focus();
  menu.open(24, 32, entries);
  outsideEl.focus();
  menuEl.hidePopover();
  assert.equal(menu.isOpen(), false);
  assert.equal(closeCalls, 2);
  assert.strictEqual(env.sandbox.document.activeElement, outsideEl);

  // 6) Programmatic close() hides popover and calls onClose exactly once (no double close from toggle).
  menu.open(24, 32, entries);
  assert.equal(menuEl.matches(':popover-open'), true);
  menu.close();
  assert.equal(menu.isOpen(), false);
  assert.equal(menuEl.matches(':popover-open'), false);
  assert.equal(menuEl.getAttribute('aria-hidden'), 'true');
  assert.equal(closeCalls, 3);

  menu.destroy();

  // 7) Fallback when showPopover/hidePopover are unavailable still opens, dismisses, and closes cleanly.
  const fbEnv = createBrowserSandbox(['menu', 'list']);
  fbEnv.loadScript('ui/shared/context-menu.js');
  const fbMenuEl = fbEnv.elements.get('menu');
  fbMenuEl.showPopover = undefined;
  fbMenuEl.hidePopover = undefined;
  let fbCloseCalls = 0;
  const fbMenu = fbEnv.sandbox.window.WinExplorerMenu.createContextMenu({
    menuEl: fbMenuEl,
    rowSelector: '.row',
    onClose: () => {
      fbCloseCalls += 1;
    },
  });
  fbMenu.open(12, 16, entries);
  assert.equal(fbMenu.isOpen(), true);
  assert.equal(fbMenuEl.classList.contains('open'), true);
  assert.equal(fbMenuEl.getAttribute('aria-hidden'), 'false');
  fbEnv.emitDocumentEvent('click', { target: fbEnv.elements.get('list') });
  assert.equal(fbMenu.isOpen(), false);
  assert.equal(fbMenuEl.classList.contains('open'), false);
  assert.equal(fbMenuEl.getAttribute('aria-hidden'), 'true');
  assert.equal(fbCloseCalls, 1);
  fbMenu.destroy();
});

test('openAnchoredMenu suppresses the async scroll event from scrollIntoView while still closing on subsequent user scrolls', async () => {
  const env = createBrowserSandbox(['menu', 'list']);
  const raf = installManualRaf(env);
  env.loadScript('ui/shared/context-menu.js');

  const menuEl = env.elements.get('menu');
  const listEl = env.elements.get('list');
  const anchorEl = env.sandbox.document.createElement('div');
  anchorEl.className = 'row';
  anchorEl.getBoundingClientRect = () => ({ left: 20, top: 40, right: 200, bottom: 68, width: 180, height: 28 });
  listEl.appendChild(anchorEl);

  let closeCalls = 0;
  const menu = env.sandbox.window.WinExplorerMenu.createContextMenu({
    menuEl,
    scrollContainer: listEl,
    rowSelector: '.row',
    onClose: () => {
      closeCalls += 1;
    },
  });
  const entries = [{ label: '复制路径', action() {} }];

  // 1) Programmatic scrollIntoView scrolls listEl and queues an async scroll event right after openAnchoredMenu.
  let pendingAsyncScroll = null;
  anchorEl.scrollIntoView = () => {
    listEl.scrollTop = 120;
    pendingAsyncScroll = Promise.resolve().then(() => {
      listEl.dispatchEvent({ type: 'scroll' });
    });
  };
  const opened1 = env.sandbox.window.WinExplorerMenu.openAnchoredMenu(
    anchorEl,
    (x, y, options) => menu.open(x, y, entries, options)
  );
  assert.equal(opened1, true);
  assert.equal(menu.isOpen(), true);

  // Async scroll event triggered by scrollIntoView must NOT close the newly opened menu.
  await pendingAsyncScroll;
  assert.equal(menu.isOpen(), true);
  assert.equal(closeCalls, 0);

  // Subsequent user scroll must close the menu normally.
  listEl.scrollTop = 164;
  listEl.dispatchEvent({ type: 'scroll' });
  assert.equal(menu.isOpen(), false);
  assert.equal(closeCalls, 1);

  // 2) If scrollIntoView scrolled but no scroll event arrived before the next animation frame, suppression expires on rAF.
  anchorEl.scrollIntoView = () => {
    listEl.scrollTop = 240;
  };
  env.sandbox.window.WinExplorerMenu.openAnchoredMenu(
    anchorEl,
    (x, y, options) => menu.open(x, y, entries, options)
  );
  assert.equal(menu.isOpen(), true);
  raf.flush();
  listEl.scrollTop = 240;
  listEl.dispatchEvent({ type: 'scroll' });
  assert.equal(menu.isOpen(), false);
  assert.equal(closeCalls, 2);

  // 3) When scrollIntoView does NOT change scroll position, menu opens synchronously and any immediate scroll closes it.
  anchorEl.scrollIntoView = () => {};
  env.sandbox.window.WinExplorerMenu.openAnchoredMenu(
    anchorEl,
    (x, y, options) => menu.open(x, y, entries, options)
  );
  assert.equal(menu.isOpen(), true);
  listEl.dispatchEvent({ type: 'scroll' });
  assert.equal(menu.isOpen(), false);
  assert.equal(closeCalls, 3);

  menu.destroy();
  raf.restore();
});

test('humanizeErrorMessage, announceAria live-region fallback, and preferQuickLook row actions work cleanly', () => {
  const env = createBrowserSandbox();
  env.loadScript('ui/shared/rpc.js');
  env.loadScript('ui/shared/actions.js');
  env.loadScript('ui/shared/item-ui.js');
  const { humanizeErrorMessage, announceAria } = env.sandbox.window.WinExplorerUtils;
  const { createItemRowActions } = env.sandbox.window.WinExplorerItemUi;

  assert.equal(humanizeErrorMessage(new Error('EACCES: permission denied, scandir C:\\secret')), '权限不足，无法访问该路径');
  assert.equal(humanizeErrorMessage('ENOENT: no such file or directory, open foo.txt'), '文件或目录不存在（可能已被移动或删除）');
  assert.equal(humanizeErrorMessage('git diff exited with code 128'), '无法读取 Git 差异，请确认当前目录位于有效仓库中');
  assert.equal(humanizeErrorMessage('文件正被 Word.exe 占用'), '文件正被 Word.exe 占用');

  // Fallback live region when document.ariaNotify is unavailable.
  env.sandbox.document.ariaNotify = undefined;
  announceAria('已选中 3 项', false);
  const polite = env.sandbox.document.body.children.find((n) => n.dataset?.ariaLiveFallback === 'polite');
  assert.ok(polite, 'announceAria must create polite sr-only fallback when ariaNotify is absent');
  assert.equal(polite.textContent, '已选中 3 项');

  // preferQuickLook routes browser row "预览" directly to onQuickLook instead of previewInAuxPane.
  let qlCalls = 0;
  let auxCalls = 0;
  const actions = {
    reveal: () => {},
    openDefault: () => {},
    openFolder: () => {},
    copyText: async () => true,
    previewInAuxPane: () => { auxCalls += 1; },
  };
  const wrap = createItemRowActions({
    item: { name: 'a.md', path: 'D:\\a.md', exists: true, isDirectory: false, fileUri: 'file:///D:/a.md' },
    rowEl: null,
    canPreview: true,
    preferQuickLook: true,
    actions,
    onQuickLook: () => { qlCalls += 1; },
  });
  const previewBtn = wrap.children.find((b) => b.dataset?.rowAction === 'preview');
  assert.equal(previewBtn?.textContent, '预览');
  previewBtn.click();
  assert.equal(qlCalls, 1);
  assert.equal(auxCalls, 0);
});
