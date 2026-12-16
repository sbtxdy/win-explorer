import test from 'node:test';
import assert from 'node:assert/strict';
import { answerInitialize, createPageSandbox, emitHostContext, emitToolResult, flush, getTarget, installManualTimers, installResizeObserver, reply } from './helpers/ui-browser-harness.mjs';

test('browser Quick Look continues large TXT in place: forwards path+cursor, dedupes clicks, recovers from errors, stops at EOF', async () => {
  const env = createPageSandbox(getTarget('browser'));
  answerInitialize(env, {});
  await flush();

  const item = {
    name: 'huge.log',
    path: 'D:\\repo\\huge.log',
    fileUri: 'file:///D:/repo/huge.log',
    ext: '.log',
    size: 262144,
    exists: true,
    isDirectory: false,
  };
  emitToolResult(env, {
    mode: 'directory',
    listing: { currentPath: 'D:\\repo', breadcrumbs: [], entries: [item], totalCount: 1 },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });

  const get = (id) => env.elements.get(id);
  const previewCalls = () => env.posted.filter((m) => m.method === 'tools/call' && m.params?.name === 'preview_file_content');

  const list = get('list-container');
  list.querySelectorAll('.file-row')[0].querySelector('.mini-btn.preview').click();
  await flush();
  assert.equal(get('quick-look-dialog').open, true);
  const firstCall = previewCalls()[0];
  assert.ok(firstCall, 'opening Quick Look issues exactly one preview RPC');
  assert.equal(firstCall.params.arguments.path, item.path);

  const firstText = 'line-one\n';
  reply(env, firstCall.id, {
    structuredContent: {
      preview: {
        kind: 'text',
        truncated: true,
        nextCursor: 'page-2',
        bytesRead: 131072,
        meta: { name: item.name, path: item.path, ext: item.ext, size: item.size },
        text: firstText,
      },
    },
  });
  await flush();

  const qlBody = get('ql-body');
  const code = qlBody.querySelector('code');
  assert.equal(code.textContent, firstText);
  const nextBtn = qlBody.querySelector('.ql-text-next');
  const status = qlBody.querySelector('.ql-text-status');
  assert.ok(nextBtn, 'truncated preview with a cursor shows the continuation button');
  assert.ok(status);
  assert.equal(status.getAttribute('role'), 'status');
  assert.match(status.textContent, /已读取/);
  assert.equal(previewCalls().length, 1, 'rendering the toolbar must not prefetch the next page');

  // Repeated clicks while a page is in flight must dedupe to a single RPC.
  nextBtn.click();
  nextBtn.click();
  await flush();
  assert.equal(previewCalls().length, 2, 'repeated clicks issue a single continuation RPC');
  const page2Call = previewCalls()[1];
  assert.equal(page2Call.params.arguments.path, item.path, 'continuation forwards the open item path');
  assert.equal(page2Call.params.arguments.cursor, 'page-2', 'continuation forwards the cursor');

  // Failure keeps the already-rendered text and lets the same button retry.
  reply(env, page2Call.id, { isError: true, content: [{ type: 'text', text: '读取失败，磁盘忙' }] });
  await flush();
  assert.equal(code.textContent, firstText, 'error must not drop the text already shown');
  assert.match(status.textContent, /读取失败/);
  assert.equal(nextBtn.getAttribute('aria-disabled'), null, 'retry stays available after an error');

  nextBtn.click();
  await flush();
  assert.equal(previewCalls().length, 3, 'retry after an error issues a fresh continuation RPC');
  const retryCall = previewCalls()[2];
  assert.equal(retryCall.params.arguments.cursor, 'page-2');

  // Success appends the payload verbatim as TEXT, never parsed as markup.
  const literalMarkup = '<b>not-bold</b> & <script>x</script>';
  reply(env, retryCall.id, {
    structuredContent: {
      preview: { kind: 'text', text: literalMarkup, nextCursor: null, bytesRead: item.size, meta: { name: item.name, size: item.size } },
    },
  });
  await flush();
  assert.equal(code.textContent, firstText + literalMarkup);
  assert.equal(code.querySelector('b'), null, 'pasted markup stays text, no element is created');
  assert.equal(code.querySelector('script'), null);
  assert.equal(status.textContent, '已读到文件末尾');

  // At EOF further clicks must not issue any more RPCs.
  nextBtn.click();
  nextBtn.click();
  await flush();
  assert.equal(previewCalls().length, 3, 'no further RPC after reaching end of file');

  get('btn-ql-close').click();
  assert.equal(get('quick-look-dialog').open, false);
});

test('browser UX upgrades: text Quick Look copy button and empty-result Escape search clear', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} });
  await flush();

  const listing = {
    currentPath: 'D:\\repo',
    parentPath: 'D:\\',
    breadcrumbs: [{ name: 'D:', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
    entries: [
      { name: 'readme.md', path: 'D:\\repo\\readme.md', exists: true, isDirectory: false, size: 12, ext: '.md', mtimeMs: 100 },
    ],
    totalCount: 1,
    truncated: false,
  };
  emitToolResult(env, { mode: 'directory', listing, roots: [], prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] } });
  await flush();

  // 1) Text Quick Look renders a copy-content button with copy icon and copies loaded text.
  const rows = el('list-container').querySelectorAll('.file-row');
  rows[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ' });
  const prevReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  reply(env, prevReq.id, {
    structuredContent: {
      preview: {
        kind: 'text',
        text: 'hello world\nline 2',
        lineCount: 2,
        truncated: false,
        meta: { name: 'readme.md', path: 'D:\\repo\\readme.md', ext: '.md', size: 18 },
      },
    },
  });
  await flush();
  const copyBtn = el('ql-body').querySelector('.ql-text-copy');
  assert.ok(copyBtn, 'text Quick Look must expose copy-content button');
  assert.equal(copyBtn.dataset.iconStart, 'copy');
  copyBtn.click();
  const copyReq = env.posted.filter((m) => m.params?.name === 'copy_text_to_clipboard').at(-1);
  assert.equal(copyReq.params.arguments.text, 'hello world\nline 2');
  reply(env, copyReq.id, { structuredContent: { ok: true } });
  await flush();
  el('btn-ql-close').click();

  // 2) Global Escape clears an active search query even when search yielded 0 items.
  el('search-input').value = 'no-match-xyz';
  el('search-input').dispatch('input');
  // Simulate empty search result loaded
  emitToolResult(env, {
    mode: 'directory',
    listing: { ...listing, entries: [], totalCount: 0 },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  el('search-input').value = 'no-match-xyz';
  el('search-input').dispatch('input');
  const listCallsBeforeEsc = env.posted.filter((m) => m.params?.name === 'list_directory').length;
  env.emitWindowEvent('keydown', { key: 'Escape', target: el('list-container'), preventDefault() {} });
  assert.equal(el('search-input').value, '');
  const listCallsAfterEsc = env.posted.filter((m) => m.params?.name === 'list_directory');
  assert.equal(listCallsAfterEsc.length, listCallsBeforeEsc + 1);
  assert.equal(listCallsAfterEsc.at(-1).params.arguments.query, '');
});

test('browser Quick Look guards races across preview_file_content and prepare_html_preview', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} }, { theme: 'light' });
  await flush();

  const txtA = { name: 'a.txt', path: 'D:\\repo\\a.txt', exists: true, isDirectory: false, size: 16, ext: '.txt', mtimeMs: 100 };
  const txtB = { name: 'b.txt', path: 'D:\\repo\\b.txt', exists: true, isDirectory: false, size: 24, ext: '.txt', mtimeMs: 200 };
  const htmlA = { name: 'a.html', path: 'D:\\repo\\a.html', exists: true, isDirectory: false, size: 128, ext: '.html', mtimeMs: 300 };
  const htmlB = { name: 'b.html', path: 'D:\\repo\\b.html', exists: true, isDirectory: false, size: 256, ext: '.html', mtimeMs: 400 };

  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries: [txtA, txtB, htmlA, htmlB],
      totalCount: 4,
      truncated: false,
    },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });

  const openRowQuickLook = (index) => {
    const rows = el('list-container').querySelectorAll('.file-row');
    rows[index].dispatch('click');
    env.emitWindowEvent('keydown', { key: ' ', target: el('list-container'), preventDefault() {} });
  };

  // --- 1. preview_file_content: switching items drops stale response from previous item ---
  openRowQuickLook(0); // a.txt
  const reqTxtA = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  assert.equal(reqTxtA.params.arguments.path, txtA.path);

  // Advance to b.txt while a.txt is still in flight.
  el('btn-ql-next').click();
  const reqTxtB = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  assert.equal(reqTxtB.params.arguments.path, txtB.path);

  reply(env, reqTxtB.id, {
    structuredContent: {
      preview: { kind: 'text', text: 'live-b-content', lineCount: 1, truncated: false, meta: txtB },
    },
  });
  await flush();
  assert.ok(el('ql-body').textContent.includes('live-b-content'));
  const metaForB = el('ql-meta').textContent;
  assert.match(metaForB, /b\.txt/);

  // Late response for a.txt arrives -> must be silently discarded.
  reply(env, reqTxtA.id, {
    structuredContent: {
      preview: { kind: 'text', text: 'STALE_A_HIJACK', lineCount: 1, truncated: false, meta: txtA },
    },
  });
  await flush();
  assert.ok(el('ql-body').textContent.includes('live-b-content'));
  assert.equal(el('ql-body').textContent.includes('STALE_A_HIJACK'), false);
  assert.equal(el('ql-meta').textContent, metaForB);
  el('btn-ql-close').click();

  // --- 2. prepare_html_preview: switching items and toggling scripts drops stale srcdoc responses ---
  openRowQuickLook(2); // a.html
  const reqHtmlA = env.posted.filter((m) => m.params?.name === 'prepare_html_preview').at(-1);
  assert.equal(reqHtmlA.params.arguments.path, htmlA.path);

  // Immediately switch to b.html while a.html is still in flight.
  el('btn-ql-next').click();
  const reqHtmlB = env.posted.filter((m) => m.params?.name === 'prepare_html_preview').at(-1);
  assert.equal(reqHtmlB.params.arguments.path, htmlB.path);

  reply(env, reqHtmlB.id, {
    structuredContent: {
      ok: true,
      html: {
        srcdoc: '<!doctype html><p>live-html-b</p>',
        allowScripts: false,
        theme: 'light',
        meta: htmlB,
      },
    },
  });
  await flush();
  const frameB = el('ql-body').querySelector('iframe.ql-html-frame');
  assert.ok(frameB);
  assert.equal(frameB.getAttribute('srcdoc'), '<!doctype html><p>live-html-b</p>');

  // Late prepare_html_preview for a.html arrives -> must NOT overwrite b.html iframe.
  reply(env, reqHtmlA.id, {
    structuredContent: {
      ok: true,
      html: {
        srcdoc: '<!doctype html><p>STALE_HTML_A</p>',
        allowScripts: false,
        theme: 'light',
        meta: htmlA,
      },
    },
  });
  await flush();
  assert.equal(el('ql-body').querySelector('iframe.ql-html-frame')?.getAttribute('srcdoc'), '<!doctype html><p>live-html-b</p>');

  // Rapid script toggles on b.html: earlier allowScripts=true arrives after later allowScripts=false -> must drop stale.
  const scriptBtn = el('ql-body').querySelector('.ql-html-script-toggle');
  scriptBtn.click(); // false -> true
  const reqScriptOn = env.posted.filter((m) => m.params?.name === 'prepare_html_preview').at(-1);
  assert.equal(reqScriptOn.params.arguments.allowScripts, true);

  scriptBtn.click(); // true -> false
  const reqScriptOff = env.posted.filter((m) => m.params?.name === 'prepare_html_preview').at(-1);
  assert.equal(reqScriptOff.params.arguments.allowScripts, false);

  reply(env, reqScriptOff.id, {
    structuredContent: {
      ok: true,
      html: {
        srcdoc: '<!doctype html><p>final-static-b</p>',
        allowScripts: false,
        theme: 'light',
        meta: htmlB,
      },
    },
  });
  await flush();
  assert.equal(el('ql-body').querySelector('iframe.ql-html-frame')?.getAttribute('sandbox'), '');
  assert.equal(el('ql-body').querySelector('iframe.ql-html-frame')?.getAttribute('srcdoc'), '<!doctype html><p>final-static-b</p>');

  reply(env, reqScriptOn.id, {
    structuredContent: {
      ok: true,
      html: {
        srcdoc: '<!doctype html><p>STALE_SCRIPT_ON</p>',
        allowScripts: true,
        theme: 'light',
        meta: htmlB,
      },
    },
  });
  await flush();
  assert.equal(el('ql-body').querySelector('iframe.ql-html-frame')?.getAttribute('sandbox'), '');
  assert.equal(el('ql-body').querySelector('iframe.ql-html-frame')?.getAttribute('srcdoc'), '<!doctype html><p>final-static-b</p>');

  el('btn-ql-close').click();
  assert.equal(
    env.posted.filter((m) => m.params?.name === 'revoke_media_stream').length,
    0,
    'zero-port srcdoc Quick Look must never invoke revoke_media_stream'
  );
});

test('browser Quick Look renders Markdown safely with source toggle & continuation, and previews HTML in isolated sandbox', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {}, openLinks: {} }, { theme: 'light' });
  await flush();

  const mdItem = { name: 'guide.md', path: 'D:\\docs\\guide.md', isDirectory: false, size: 420, mtimeMs: 1000, ext: '.md' };
  const htmlItem = { name: 'widget.html', path: 'D:\\docs\\widget.html', isDirectory: false, size: 1024, mtimeMs: 1001, ext: '.html' };
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\docs',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'docs', path: 'D:\\docs' }],
      entries: [mdItem, htmlItem],
      totalCount: 2,
      truncated: false,
    },
    roots: [{ label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘' }],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });

  // 1) Open Markdown Quick Look -> defaults to pure-DOM rendered view with safe links and continuation sync.
  const rows = el('list-container').querySelectorAll('.file-row');
  rows[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container'), preventDefault() {} });
  const mdReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  assert.equal(mdReq.params.arguments.path, mdItem.path);
  reply(env, mdReq.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        meta: mdItem,
        text: [
          '---',
          'name: demo',
          '---',
          '# 标题一',
          '',
          '> [!TIP] 提示文本',
          '',
          '- [x] 完成任务',
          '  1. 混合有序子项',
          '- [安全链接](https://example.com) 与 [恶意链接](javascript:alert(1))',
          '',
          `${'['.repeat(6000)}${'*'.repeat(6000)}`,
          '',
          '| 列A | 列B |',
          '| --- | ---: |',
          '| 值1 | `code` |',
          '',
          '```js',
          'const x = 1;',
          '```',
        ].join('\n'),
        truncated: true,
        lineCount: 16,
        bytesRead: 200,
        nextCursor: '200:utf-8:sig',
      },
    },
  });
  await flush();

  const mdView = el('ql-body').querySelector('.ql-md-view');
  const mdCode = el('ql-body').querySelector('.ql-code');
  assert.ok(mdView, 'Markdown Quick Look should render .ql-md-view by default');
  assert.equal(mdCode.style.display, 'none', 'Source view should start hidden');
  assert.equal(mdView.querySelector('h1')?.textContent, '标题一');
  assert.ok(mdView.querySelector('.ql-md-frontmatter'), 'YAML frontmatter should collapse into details');
  assert.ok(mdView.querySelector('.ql-md-alert.is-tip'), 'GitHub alert blockquote should be styled');
  assert.ok(mdView.querySelector('.ql-md-task-box.is-checked'), 'Task checkbox item should render');
  assert.equal(mdView.querySelector('.ql-md-task ol li')?.textContent, '混合有序子项', 'Mixed nested ordered sub-list inside task item should render');
  assert.ok(mdView.querySelector('.ql-md-table'), 'GFM table should render');
  assert.equal(mdView.querySelector('.ql-md-code-lang')?.textContent, 'js');

  const links = mdView.querySelectorAll('a.ql-md-link');
  assert.equal(links.length, 1, 'javascript: links must NOT render as clickable <a> anchors');
  assert.equal(links[0].getAttribute('href'), 'https://example.com/');
  assert.equal(mdView.querySelector('.ql-md-link-plain')?.textContent, '恶意链接');

  // Clicking a safe https link invokes host ui/open-link.
  links[0].click();
  const openLinkReq = env.posted.find((m) => m.method === 'ui/open-link');
  assert.equal(openLinkReq?.params?.url, 'https://example.com/');

  // Continuation button appends to both rendered Markdown and source views.
  const nextBtn = el('ql-body').querySelector('.ql-text-next');
  nextBtn.click();
  const contReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  assert.equal(contReq.params.arguments.cursor, '200:utf-8:sig');
  reply(env, contReq.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        meta: mdItem,
        text: '\n\n## 续读章节',
        truncated: false,
        lineCount: 2,
        bytesRead: 420,
        nextCursor: null,
      },
    },
  });
  await flush();
  assert.equal(mdView.querySelector('h2')?.textContent, '续读章节');

  // Toggle to Source tab.
  const mdTabs = el('ql-body').querySelectorAll('.ql-doc-tab');
  mdTabs.find((b) => b.dataset.docMode === 'source').click();
  assert.equal(mdView.style.display, 'none');
  assert.equal(mdCode.style.display, 'block');
  assert.ok(mdCode.textContent.includes('## 续读章节'));
  el('btn-ql-close').click();

  // 2) Open HTML Quick Look in directory mode -> defaults to zero-port static srcdoc sandbox (allowScripts: false).
  rows[1].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container'), preventDefault() {} });
  const htmlReq1 = env.posted.filter((m) => m.params?.name === 'prepare_html_preview').at(-1);
  assert.equal(htmlReq1.params.arguments.path, htmlItem.path);
  assert.equal(htmlReq1.params.arguments.allowScripts, false);
  assert.equal(htmlReq1.params.arguments.theme, 'light');
  reply(env, htmlReq1.id, {
    structuredContent: {
      ok: true,
      html: {
        srcdoc: '<!doctype html><html data-theme="light"><body><h1>Static</h1></body></html>',
        allowScripts: false,
        theme: 'light',
        meta: htmlItem,
      },
    },
  });
  await flush();

  const frame1 = el('ql-body').querySelector('iframe.ql-html-frame');
  assert.ok(frame1);
  assert.equal(frame1.getAttribute('sandbox'), '');
  assert.equal(frame1.getAttribute('referrerpolicy'), 'no-referrer');
  assert.equal(frame1.getAttribute('src'), null);
  assert.equal(
    frame1.getAttribute('srcdoc'),
    '<!doctype html><html data-theme="light"><body><h1>Static</h1></body></html>'
  );

  // Toggle interactive scripts -> requests allowScripts: true with sandbox="allow-scripts" (never allow-same-origin) and updates srcdoc.
  const scriptBtn = el('ql-body').querySelector('.ql-html-script-toggle');
  scriptBtn.click();
  const htmlReq2 = env.posted.filter((m) => m.params?.name === 'prepare_html_preview').at(-1);
  assert.equal(htmlReq2.params.arguments.allowScripts, true);
  reply(env, htmlReq2.id, {
    structuredContent: {
      ok: true,
      html: {
        srcdoc: '<!doctype html><html data-theme="light"><body><h1>Interactive</h1></body></html>',
        allowScripts: true,
        theme: 'light',
        meta: htmlItem,
      },
    },
  });
  await flush();
  const frame2 = el('ql-body').querySelector('iframe.ql-html-frame');
  assert.equal(frame2.getAttribute('sandbox'), 'allow-scripts');
  assert.equal(
    frame2.getAttribute('srcdoc'),
    '<!doctype html><html data-theme="light"><body><h1>Interactive</h1></body></html>'
  );

  // Host theme change syncs HTML preview to dark theme automatically via updated srcdoc.
  emitHostContext(env, { theme: 'dark' });
  const htmlReqDark = env.posted.filter((m) => m.params?.name === 'prepare_html_preview').at(-1);
  assert.equal(htmlReqDark.params.arguments.theme, 'dark');
  reply(env, htmlReqDark.id, {
    structuredContent: {
      ok: true,
      html: {
        srcdoc: '<!doctype html><html data-theme="dark"><body><h1>Interactive Dark</h1></body></html>',
        allowScripts: true,
        theme: 'dark',
        meta: htmlItem,
      },
    },
  });
  await flush();
  const frameDark = el('ql-body').querySelector('iframe.ql-html-frame');
  assert.equal(
    frameDark.getAttribute('srcdoc'),
    '<!doctype html><html data-theme="dark"><body><h1>Interactive Dark</h1></body></html>'
  );

  // Switch to Source tab -> lazy-fetches preview_file_content.
  const htmlTabs = el('ql-body').querySelectorAll('.ql-doc-tab');
  htmlTabs.find((b) => b.dataset.docMode === 'source').click();
  const htmlSrcReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  assert.equal(htmlSrcReq.params.arguments.path, htmlItem.path);
  reply(env, htmlSrcReq.id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'text', meta: htmlItem, text: '<h1>Hi</h1>', truncated: false, lineCount: 1, bytesRead: 11, nextCursor: null },
    },
  });
  await flush();
  assert.ok(el('ql-body').querySelector('.ql-html-source .ql-code')?.textContent.includes('<h1>Hi</h1>'));

  // Closing Quick Look clears iframe srcdoc without invoking revoke_media_stream.
  const frame3 = el('ql-body').querySelector('iframe.ql-html-frame');
  el('btn-ql-close').click();
  await flush();
  assert.equal(frame3.getAttribute('srcdoc'), null);

  // 3) In artifacts mode (Generative UI outputs), HTML Quick Look defaults to allowScripts: true.
  emitToolResult(env, {
    mode: 'artifacts',
    artifacts: {
      items: [{ name: 'gen-ui.html', path: 'C:\\brain\\conv1\\gen-ui.html', relativePath: 'gen-ui.html', conversationId: 'conv1', isDirectory: false, size: 900, mtimeMs: 2000, ext: '.html' }],
    },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  const artRow = el('list-container').querySelector('.file-row');
  artRow.dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container'), preventDefault() {} });
  const artHtmlReq = env.posted.filter((m) => m.params?.name === 'prepare_html_preview').at(-1);
  assert.equal(artHtmlReq.params.arguments.allowScripts, true, 'artifacts mode should enable sandboxed scripts by default');
  assert.equal(
    env.posted.filter((m) => m.params?.name === 'revoke_media_stream').length,
    0,
    'HTML Quick Look must never invoke revoke_media_stream'
  );
});

test('browser Quick Look clears qlBody/qlMeta after close animations, wires context menu onTeardown, fixes toast WAAPI translate, and backfills image natural dimensions', async () => {
  const target = getTarget('browser');
  const env = createPageSandbox(target, { loadScripts: false });
  for (const rel of target.sharedScripts) env.loadScript(rel);
  let capturedMenuOpts = null;
  const origCreateMenu = env.sandbox.window.WinExplorerMenu.createContextMenu;
  env.sandbox.window.WinExplorerMenu.createContextMenu = (opts) => {
    capturedMenuOpts = opts;
    return origCreateMenu(opts);
  };
  env.loadScriptsTogether(target.pageScripts);

  assert.equal(typeof capturedMenuOpts?.onTeardown, 'function', 'browser createContextMenu must wire rpc.onTeardown');

  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} }, { theme: 'light' });
  await flush();

  // 1) Toast micro-pulse WAAPI frames must scale in place without duplicating translate3d(-50%).
  const toastEl = el('toast');
  let popoverOpen = false;
  const toastAnimations = [];
  toastEl.matches = (sel) => sel === ':popover-open' && popoverOpen;
  toastEl.showPopover = () => { popoverOpen = true; };
  toastEl.hidePopover = () => { popoverOpen = false; };
  toastEl.animate = (frames, opts) => {
    toastAnimations.push({ frames, opts });
    return { finished: Promise.resolve(), cancel() {} };
  };

  const imgItem = { name: 'small.png', path: 'D:\\pics\\small.png', isDirectory: false, size: 84200, mtimeMs: 1000, ext: '.png' };
  const txtItem = { name: 'note.txt', path: 'D:\\pics\\note.txt', isDirectory: false, size: 32, mtimeMs: 1001, ext: '.txt' };
  const baseListing = {
    currentPath: 'D:\\pics',
    parentPath: 'D:\\',
    breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'pics', path: 'D:\\pics' }],
    entries: [imgItem, txtItem],
    totalCount: 2,
    truncated: false,
  };
  emitToolResult(env, {
    mode: 'directory',
    listing: baseListing,
    missingRequestedPath: 'D:\\missing-1',
    roots: [{ label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘' }],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  emitToolResult(env, {
    mode: 'directory',
    listing: baseListing,
    missingRequestedPath: 'D:\\missing-2',
    roots: [{ label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘' }],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  assert.equal(toastAnimations.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(toastAnimations[0].frames)), [
    { transform: 'scale(0.98)' },
    { transform: 'scale(1)' },
  ]);

  // 2) <2 MB image preview without server width/height backfills naturalWidth x naturalHeight on load.
  const rows = el('list-container').querySelectorAll('.file-row');
  rows[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container'), preventDefault() {} });
  const imgReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  reply(env, imgReq.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'image',
        meta: imgItem,
        dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      },
    },
  });
  await flush();

  const imgEl = el('ql-body').querySelector('img.ql-img');
  assert.ok(imgEl);
  assert.equal(el('ql-meta').textContent.includes('×'), false, 'meta initially omits dimensions when server omits them');
  imgEl.naturalWidth = 1280;
  imgEl.naturalHeight = 720;
  imgEl.dispatch('load');
  assert.ok(el('ql-meta').textContent.includes('1280×720'), 'image load should backfill natural dimensions into ql-meta');

  // 3) Quick Look close waits for active close animations, then clears qlBody and qlMeta.
  const qlDialog = el('quick-look-dialog');
  let resolveCloseAnim;
  const closeAnim = {
    playState: 'running',
    finished: new Promise((resolve) => { resolveCloseAnim = resolve; }),
  };
  qlDialog.getAnimations = () => [closeAnim];
  el('btn-ql-close').click();
  assert.equal(qlDialog.open, false);
  assert.ok(el('ql-body').children.length > 0, 'ql-body stays visible while close animation runs');
  closeAnim.playState = 'finished';
  resolveCloseAnim();
  await flush();
  assert.equal(el('ql-body').children.length, 0, 'ql-body must clear after close animation settles');
  assert.equal(el('ql-meta').children.length, 0, 'ql-meta must clear after close animation settles');

  // Stale image load after close must not repopulate ql-meta.
  imgEl.dispatch('load');
  assert.equal(el('ql-meta').children.length, 0);

  // 4) Re-opening Quick Look before an old close animation settles must NOT clear the newly opened preview.
  rows[1].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container'), preventDefault() {} });
  const txtReq1 = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  reply(env, txtReq1.id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'text', meta: txtItem, text: 'first open', truncated: false, lineCount: 1 },
    },
  });
  await flush();
  let resolveStaleClose;
  qlDialog.getAnimations = () => [{
    playState: 'running',
    finished: new Promise((resolve) => { resolveStaleClose = resolve; }),
  }];
  el('btn-ql-close').click();
  // Immediately re-open before stale close animation finishes.
  qlDialog.getAnimations = () => [];
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container'), preventDefault() {} });
  const txtReq2 = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  reply(env, txtReq2.id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'text', meta: txtItem, text: 'second open', truncated: false, lineCount: 1 },
    },
  });
  await flush();
  resolveStaleClose();
  await flush();
  assert.equal(qlDialog.open, true);
  assert.ok(el('ql-body').textContent.includes('second open'), 'stale close animation must not wipe re-opened Quick Look');
  assert.ok(el('ql-meta').children.length > 0);

  // Closing with no active animations clears immediately.
  el('btn-ql-close').click();
  assert.equal(el('ql-body').children.length, 0);
  assert.equal(el('ql-meta').children.length, 0);
});

test('browser Markdown Quick Look parses 4-space nested lists, blocks nested <a> double-trigger, and keeps pipes inside table inline code', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {}, openLinks: {} }, { theme: 'light' });
  await flush();

  const mdItem = { name: 'nested.md', path: 'D:\\docs\\nested.md', isDirectory: false, size: 512, mtimeMs: 2000, ext: '.md' };
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\docs',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'docs', path: 'D:\\docs' }],
      entries: [mdItem],
      totalCount: 1,
      truncated: false,
    },
    roots: [{ label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘' }],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });

  el('list-container').querySelector('.file-row').dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container'), preventDefault() {} });
  const mdReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  reply(env, mdReq.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        meta: mdItem,
        text: [
          '- 一级项',
          '    - 四空格子项一',
          '        1. 八空格有序孙项',
          '    - 四空格子项二',
          '- [x] 二空格任务项',
          '  1. 二空格有序子项',
          '',
          '[外层链接 [内层链接](https://inner.example)](https://outer.example)',
          '[粗体外层 **[粗体内层](https://inner2.example)**](https://outer2.example)',
          '',
          '| 语法 | 说明 | 边界 |',
          '| --- | --- | --- |',
          '| `a | b` | ``c `|` d`` | `\\` |',
          '| lone`tick | a \\| b | plain |',
        ].join('\n'),
        truncated: false,
        lineCount: 14,
        bytesRead: 512,
        nextCursor: null,
      },
    },
  });
  await flush();

  const mdView = el('ql-body').querySelector('.ql-md-view');
  assert.ok(mdView);

  // 1) Both 4-space (and 8-space) nested lists and 2-space nested task sub-lists render properly.
  const nestedUlItems = mdView.querySelectorAll('ul > li > ul > li');
  assert.equal(nestedUlItems.length, 2, '4-space nested list items should render inside child <ul>');
  assert.ok(nestedUlItems[0].textContent.includes('四空格子项一'));
  assert.equal(nestedUlItems[0].querySelector('ol > li')?.textContent, '八空格有序孙项');
  assert.equal(nestedUlItems[1].textContent, '四空格子项二');
  assert.equal(mdView.querySelector('.ql-md-task ol li')?.textContent, '二空格有序子项');

  // 2) Nested links never emit nested <a> elements and stopPropagation prevents bubbling double-trigger.
  const anchors = mdView.querySelectorAll('a.ql-md-link');
  assert.equal(anchors.length, 2, 'nested links must only emit outer <a> anchors');
  for (const a of anchors) {
    assert.equal(a.querySelector('a'), null, 'must never nest <a> inside <a>');
  }
  assert.equal(anchors[0].getAttribute('href'), 'https://outer.example/');
  assert.equal(anchors[0].querySelector('.ql-md-link-plain')?.textContent, '内层链接');
  assert.equal(anchors[1].getAttribute('href'), 'https://outer2.example/');
  assert.equal(anchors[1].querySelector('strong .ql-md-link-plain')?.textContent, '粗体内层');

  let stopped = false;
  let prevented = false;
  anchors[0].dispatch('click', {
    preventDefault() { prevented = true; },
    stopPropagation() { stopped = true; },
  });
  assert.equal(prevented, true);
  assert.equal(stopped, true);
  const openLinks = env.posted.filter((m) => m.method === 'ui/open-link');
  assert.equal(openLinks.length, 1);
  assert.equal(openLinks[0].params.url, 'https://outer.example/');

  // 3) GFM table preserves pipes inside inline code spans without splitting cells.
  const bodyRows = mdView.querySelectorAll('tbody tr');
  assert.equal(bodyRows.length, 2);
  const row1Cells = bodyRows[0].querySelectorAll('td');
  assert.equal(row1Cells.length, 3);
  assert.equal(row1Cells[0].querySelector('code')?.textContent, 'a | b');
  assert.equal(row1Cells[1].querySelector('code')?.textContent, 'c `|` d');
  assert.equal(row1Cells[2].querySelector('code')?.textContent, '\\');

  const row2Cells = bodyRows[1].querySelectorAll('td');
  assert.equal(row2Cells.length, 3);
  assert.equal(row2Cells[0].textContent, 'lone`tick');
  assert.equal(row2Cells[1].textContent, 'a | b');
  assert.equal(row2Cells[2].textContent, 'plain');
});

test('browser Quick Look supports wrap toggle, capped 1000-mark text find, image 1:1 setMaxScale, and batch #btn-batch-chat', async () => {
  const target = getTarget('browser');
  const env = createPageSandbox(target, { loadScripts: false });
  for (const rel of target.sharedScripts) env.loadScript(rel);

  const maxScaleCalls = [];
  const origAttachZoom = env.sandbox.window.WinExplorerZoomPan.attachZoomPanSurface;
  env.sandbox.window.WinExplorerZoomPan.attachZoomPanSurface = (vp, content, opts) => {
    const ctrl = origAttachZoom(vp, content, opts);
    const origSetMaxScale = ctrl.setMaxScale;
    ctrl.setMaxScale = (nextMax) => {
      maxScaleCalls.push(nextMax);
      if (typeof origSetMaxScale === 'function') return origSetMaxScale(nextMax);
    };
    return ctrl;
  };

  const batchChatCalls = [];
  const origCreateActions = env.sandbox.window.WinExplorerActions.createActions;
  env.sandbox.window.WinExplorerActions.createActions = (opts) => {
    const api = origCreateActions(opts);
    const origMany = api.startNewConversationMany;
    api.startNewConversationMany = (items, triggerEl, sourceLabel) => {
      batchChatCalls.push({ count: items.length, paths: items.map((it) => it.path), triggerId: triggerEl?.id, sourceLabel });
      if (typeof origMany === 'function') return origMany(items, triggerEl, sourceLabel);
    };
    return api;
  };

  env.loadScriptsTogether(target.pageScripts);

  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {}, message: {} }, { theme: 'light' });
  await flush();

  const txtItem = { name: 'many.txt', path: 'D:\\repo\\many.txt', isDirectory: false, size: 5000, mtimeMs: 1000, ext: '.txt' };
  const imgItem = { name: 'hi-res.png', path: 'D:\\repo\\hi-res.png', isDirectory: false, size: 900000, mtimeMs: 2000, ext: '.png' };
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries: [txtItem, imgItem],
      totalCount: 2,
      truncated: false,
    },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  await flush();

  const rows = el('list-container').querySelectorAll('.file-row');

  // 1) Quick Look text wrap toggle + in-page find with 1000 <mark> cap & intact copy of original text.
  const hugeText = Array.from({ length: 1200 }, (_, i) => `ab-${i}`).join(' ');
  rows[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container') });
  const txtReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  reply(env, txtReq.id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'text', meta: txtItem, text: hugeText, truncated: false, lineCount: 1 },
    },
  });
  await flush();

  const wrapBtn = el('ql-body').querySelector('.ql-wrap-btn');
  const codePre = el('ql-body').querySelector('.ql-code');
  assert.ok(wrapBtn && codePre);
  assert.equal(wrapBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(codePre.classList.contains('is-nowrap'), false);
  wrapBtn.click();
  assert.equal(wrapBtn.getAttribute('aria-pressed'), 'false');
  assert.equal(codePre.classList.contains('is-nowrap'), true);

  const findInput = el('ql-body').querySelector('.ql-find-input');
  const findCount = el('ql-body').querySelector('.ql-find-count');
  const findNext = el('ql-body').querySelector('.ql-find-next');
  findInput.value = 'ab';
  findInput.dispatch('input');
  const marks = el('ql-body').querySelectorAll('mark.ql-find-hit');
  assert.equal(marks.length, 1000, 'in-page find must hard-cap rendered <mark> elements at 1000');
  assert.equal(marks[0].classList.contains('is-current'), true);
  assert.equal(findCount.textContent, '1/1000+');

  findNext.click();
  assert.equal(marks[0].classList.contains('is-current'), false);
  assert.equal(marks[1].classList.contains('is-current'), true);
  assert.equal(findCount.textContent, '2/1000+');

  // Copy button must copy verbatim full raw text (all 1200 items, zero corruption from <mark> nodes).
  let copiedText = '';
  env.sandbox.navigator.clipboard = {
    writeText: async (text) => { copiedText = text; },
  };
  el('ql-body').querySelector('.ql-text-copy').click();
  await flush();
  assert.equal(copiedText, hugeText);

  // Clearing find query restores plain text node with zero <mark> nodes.
  findInput.value = '';
  findInput.dispatch('input');
  assert.equal(el('ql-body').querySelectorAll('mark.ql-find-hit').length, 0);
  assert.equal(codePre.textContent, hugeText);
  el('btn-ql-close').click();

  // 2) Image preview load computes natScale and unlocks 1:1 maxScale via setMaxScale(clamped 4..12).
  rows[1].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container') });
  const imgReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  reply(env, imgReq.id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'image', meta: imgItem, dataUrl: 'data:image/png;base64,BBB=', width: 3200, height: 1800 },
    },
  });
  await flush();
  const qlImg = el('ql-body').querySelector('img.ql-img');
  qlImg.clientWidth = 400;
  qlImg.clientHeight = 300;
  qlImg.naturalWidth = 3200;
  qlImg.naturalHeight = 1800;
  qlImg.dispatch('load');
  assert.equal(maxScaleCalls.at(-1), 8, '3200x1800 image in 400x300 box should call setMaxScale(8)');
  el('btn-ql-close').click();

  // 3) Batch bar #btn-batch-chat displays when >=2 items selected & host supports message, invoking startNewConversationMany.
  rows[0].dispatch('click');
  rows[1].dispatch('click', { ctrlKey: true });
  const btnBatchChat = el('btn-batch-chat');
  assert.equal(btnBatchChat.style.display, 'inline-flex');
  btnBatchChat.click();
  assert.equal(batchChatCalls.length, 1);
  assert.deepEqual(batchChatCalls[0], {
    count: 2,
    paths: [txtItem.path, imgItem.path],
    triggerId: 'btn-batch-chat',
    sourceLabel: '文件浏览器',
  });
});

test('browser Batch 3A: Quick Look tail/encoding/line-numbers, Markdown anchor & local images, and semantic artifacts grouping', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {}, message: {} }, { theme: 'dark' });
  await flush();

  const logItem = { name: 'server.log', path: 'D:\\repo\\server.log', isDirectory: false, size: 409600, mtimeMs: 3000, ext: '.log' };
  const mdItem = { name: 'README.md', path: 'D:\\repo\\docs\\README.md', isDirectory: false, size: 1200, mtimeMs: 2000, ext: '.md' };
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries: [logItem, mdItem],
      totalCount: 2,
      truncated: false,
    },
    roots: [{ label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘' }],
  });
  await flush();

  // 1) Quick Look text: tail button, encoding selector, line numbers + find + verbatim copy.
  const rows = el('list-container').querySelectorAll('.file-row');
  rows[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container') });
  const initPreviewReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  reply(env, initPreviewReq.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        meta: logItem,
        text: 'alpha line\nbeta target\ngamma line',
        mode: 'head',
        encoding: 'utf-8',
        truncated: true,
        lineCount: 3,
        bytesRead: 131072,
        nextCursor: '131072:utf-8:tok1',
      },
    },
  });
  await flush();

  // Line numbers toggle renders .ql-code-line[data-ln] and coexists with find <mark> & verbatim copy.
  const lineBtn = el('ql-body').querySelector('.ql-linenum-btn');
  lineBtn.click();
  assert.equal(lineBtn.getAttribute('aria-pressed'), 'true');
  const codeLines = el('ql-body').querySelectorAll('.ql-code-line');
  assert.equal(codeLines.length, 3);
  assert.deepEqual(codeLines.map((n) => n.dataset.ln), ['1', '2', '3']);

  const findInput = el('ql-body').querySelector('.ql-find-input');
  findInput.value = 'target';
  findInput.dispatch('input');
  assert.equal(el('ql-body').querySelectorAll('mark.ql-find-hit').length, 1);

  let copied = '';
  env.sandbox.navigator.clipboard = { writeText: async (text) => { copied = text; } };
  el('ql-body').querySelector('.ql-text-copy').click();
  await flush();
  assert.equal(copied, 'alpha line\nbeta target\ngamma line');

  // Clicking "跳至末尾" sends mode: 'tail' and switches toolbar to "从头查看" with ~ relative line numbers.
  el('ql-body').querySelector('.ql-text-tail').click();
  const tailReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  assert.equal(tailReq.params.arguments.mode, 'tail');
  reply(env, tailReq.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        meta: logItem,
        text: 'tail line 1\ntail line 2',
        mode: 'tail',
        encoding: 'utf-8',
        truncated: false,
        truncatedStart: true,
        startByte: 278528,
        lineCount: 2,
        bytesRead: 131072,
        nextCursor: null,
      },
    },
  });
  await flush();
  assert.ok(el('ql-body').querySelector('.ql-text-head'), 'tail view must render 从头查看 button');
  assert.deepEqual(
    el('ql-body').querySelectorAll('.ql-code-line').map((n) => n.dataset.ln),
    ['~1', '~2']
  );

  // Switching encoding selector sends explicit encoding while staying in tail mode, and rolls back on failure.
  const encSel = el('ql-body').querySelector('.ql-encoding-select');
  encSel.value = 'gb18030';
  encSel.dispatch('change');
  const encReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  assert.equal(encReq.params.arguments.mode, 'tail');
  assert.equal(encReq.params.arguments.encoding, 'gb18030');
  reply(env, encReq.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        meta: logItem,
        text: 'GBK 末尾日志',
        mode: 'tail',
        encoding: 'gb18030',
        truncated: false,
        truncatedStart: true,
        startByte: 278528,
        lineCount: 1,
        bytesRead: 16,
        nextCursor: null,
      },
    },
  });
  await flush();
  const encSelAfter = el('ql-body').querySelector('.ql-encoding-select');
  assert.equal(encSelAfter.value, 'gb18030');
  encSelAfter.value = 'utf-16le';
  encSelAfter.dispatch('change');
  const failEncReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  reply(env, failEncReq.id, { isError: true, content: [{ type: 'text', text: '读取失败' }] });
  await flush();
  assert.equal(encSelAfter.value, 'gb18030', 'failed encoding reload must roll select back to previous value');
  el('btn-ql-close').click();

  // 2) Markdown Quick Look: #heading anchor jump + local relative image lazy load (blocking absolute paths).
  rows[1].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container') });
  const mdReq = env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  const mdBody = [
    '[跳到架构](#架构设计)',
    '',
    '![本地图](../assets/hero.png)',
    '![禁止绝对](C:/Windows/secret.png)',
    '',
    '## 架构设计',
    '内容段',
  ].join('\n');
  reply(env, mdReq.id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'text', meta: mdItem, text: mdBody, mode: 'head', encoding: 'utf-8', truncated: false, lineCount: 7 },
    },
  });
  await flush();

  // Anchor link scrolls matching heading and toggles .is-anchor-target.
  const heading = el('ql-body').querySelector('h2');
  assert.equal(heading.dataset.mdAnchor, '架构设计');
  let scrolled = false;
  heading.scrollIntoView = () => { scrolled = true; };
  el('ql-body').querySelector('a.ql-md-anchor-link').click();
  assert.equal(scrolled, true);
  assert.equal(heading.classList.contains('is-anchor-target'), true);

  // Relative image triggers preview_file_content for resolved D:\repo\assets\hero.png, absolute path does NOT.
  const imgReqs = env.posted.filter((m) => m.params?.name === 'preview_file_content' && m.params?.arguments?.path !== mdItem.path && m.params?.arguments?.path !== logItem.path);
  assert.equal(imgReqs.length, 1);
  assert.equal(imgReqs[0].params.arguments.path, 'D:\\repo\\assets\\hero.png');
  reply(env, imgReqs[0].id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'image', meta: { name: 'hero.png', path: 'D:\\repo\\assets\\hero.png' }, dataUrl: 'data:image/png;base64,AAA=' },
    },
  });
  await flush();
  const loadedMdImg = el('ql-body').querySelector('img.ql-md-img');
  assert.ok(loadedMdImg && loadedMdImg.getAttribute('src') === 'data:image/png;base64,AAA=');
  el('btn-ql-close').click();

  // 3) Artifacts mode: semantic titles, category filter pills, and conversation collapsible groups.
  emitToolResult(env, {
    mode: 'artifacts',
    artifacts: {
      brainDir: 'C:\\brain',
      totalConversations: 2,
      conversations: [
        { id: 'conv-alpha-1111', title: 'Batch 3A 方案', count: 2, latestMtimeMs: 5000 },
        { id: 'conv-beta-2222', title: '截图对比', count: 1, latestMtimeMs: 4000 },
      ],
      items: [
        {
          name: 'plan.md',
          title: 'Batch 3A 方案',
          summary: '大日志 Tail 与语义产出',
          path: 'C:\\brain\\conv-alpha-1111\\plan.md',
          relativePath: 'plan.md',
          conversationId: 'conv-alpha-1111',
          conversationTitle: 'Batch 3A 方案',
          artifactCategory: 'doc',
          ext: '.md',
          size: 512,
          mtimeMs: 5000,
        },
        {
          name: 'notes.md',
          path: 'C:\\brain\\conv-alpha-1111\\scratch\\notes.md',
          relativePath: 'scratch\\notes.md',
          conversationId: 'conv-alpha-1111',
          conversationTitle: 'Batch 3A 方案',
          artifactCategory: 'scratch',
          ext: '.md',
          size: 120,
          mtimeMs: 4500,
        },
        {
          name: 'shot.png',
          path: 'C:\\brain\\conv-beta-2222\\shot.png',
          relativePath: 'shot.png',
          conversationId: 'conv-beta-2222',
          conversationTitle: '截图对比',
          artifactCategory: 'image',
          ext: '.png',
          size: 2048,
          mtimeMs: 4000,
        },
      ],
    },
    roots: [],
  });
  await flush();

  assert.equal(el('artifacts-bar').style.display, 'flex');
  const groupHeaders = el('list-container').querySelectorAll('.artifact-group-header');
  assert.equal(groupHeaders.length, 2);
  assert.equal(groupHeaders[0].querySelector('.artifact-group-title').textContent, 'Batch 3A 方案');
  assert.equal(el('list-container').querySelectorAll('.file-row').length, 3);
  assert.equal(el('list-container').querySelector('.file-row .file-name').textContent, 'Batch 3A 方案');

  // Collapse first conversation group while focused -> hides its 2 rows and preserves focus on the group header.
  groupHeaders[0].focus();
  groupHeaders[0].click();
  assert.equal(el('list-container').querySelectorAll('.file-row').length, 1);
  assert.equal(
    env.sandbox.document.activeElement?.dataset?.convId,
    'conv-alpha-1111',
    'collapsing focused artifact group header must keep focus on the re-rendered header'
  );

  // Filter by 'image' category -> shows only shot.png and updates count badge.
  const imgCatBtn = el('artifacts-cats').querySelector('[data-artifact-cat="image"]');
  imgCatBtn.click();
  assert.equal(el('list-container').querySelectorAll('.file-row').length, 1);
  assert.equal(el('count-text').textContent, '1 / 3 个最近产出');

  // Reset to 'all' and turn off grouping -> flat list restores all 3 rows regardless of collapsed group state.
  el('artifacts-cats').querySelector('[data-artifact-cat="all"]').click();
  el('btn-artifacts-group').click();
  assert.equal(el('list-container').querySelectorAll('.artifact-group-header').length, 0);
  assert.equal(el('list-container').querySelectorAll('.file-row').length, 3);
});

test('Batch 3 UX tail: copy image pixels from image row context menu, Quick Look modal header, and split preview pane', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} }, { theme: 'light' });
  await flush();

  const imgItem = { name: 'hero.png', path: 'D:\\pics\\hero.png', isDirectory: false, exists: true, size: 12000, mtimeMs: 1000, ext: '.png' };
  const txtItem = { name: 'notes.txt', path: 'D:\\pics\\notes.txt', isDirectory: false, exists: true, size: 128, mtimeMs: 1001, ext: '.txt' };
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\pics',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'pics', path: 'D:\\pics' }],
      entries: [imgItem, txtItem],
      totalCount: 2,
      truncated: false,
    },
    roots: [{ label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘' }],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  await flush();

  const rows = el('list-container').querySelectorAll('.file-row');

  // 1) Non-image file context menu must NOT show "复制图片".
  rows[1].dispatch('contextmenu', { clientX: 20, clientY: 20, preventDefault() {}, stopPropagation() {} });
  assert.equal(
    Array.from(el('ctx-menu').querySelectorAll('.ctx-menuitem')).some((b) => b.textContent.includes('复制图片')),
    false,
    'non-image row context menu must not show copy image'
  );
  env.emitWindowEvent('keydown', { key: 'Escape', preventDefault() {} });

  // 2) Image file context menu shows "复制图片" and calls copy_image_to_clipboard.
  rows[0].dispatch('contextmenu', { clientX: 20, clientY: 20, preventDefault() {}, stopPropagation() {} });
  const copyImgMenuItem = Array.from(el('ctx-menu').querySelectorAll('.ctx-menuitem')).find((b) =>
    b.textContent.includes('复制图片')
  );
  assert.ok(copyImgMenuItem, 'image row context menu must expose 复制图片');
  copyImgMenuItem.click();
  const copyImgReq1 = env.posted.findLast((m) => m.params?.name === 'copy_image_to_clipboard');
  assert.equal(copyImgReq1?.params?.arguments?.path, imgItem.path);
  reply(env, copyImgReq1.id, { structuredContent: { ok: true, width: 1920, height: 1080 } });
  await flush();
  assert.match(el('toast').textContent, /已复制图片到剪贴板（1920×1080）/);

  // 3) Quick Look modal header shows #btn-ql-copy-image for images and hides it for text files.
  rows[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container'), preventDefault() {} });
  const prevImgReq = env.posted.findLast((m) => m.params?.name === 'preview_file_content');
  reply(env, prevImgReq.id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'image', meta: imgItem, dataUrl: 'data:image/png;base64,AAA=', width: 800, height: 600 },
    },
  });
  await flush();

  const btnQlCopyImg = el('btn-ql-copy-image');
  assert.equal(btnQlCopyImg.style.display, 'inline-flex');
  assert.equal(btnQlCopyImg.getAttribute('title'), '复制图片到剪贴板');
  btnQlCopyImg.click();
  const copyImgReq2 = env.posted.findLast((m) => m.params?.name === 'copy_image_to_clipboard');
  assert.equal(copyImgReq2?.params?.arguments?.path, imgItem.path);
  reply(env, copyImgReq2.id, { structuredContent: { ok: true, width: 800, height: 600 } });
  await flush();
  assert.equal(btnQlCopyImg.classList.contains('is-copied'), true);
  assert.match(el('toast').textContent, /已复制图片到剪贴板（800×600）/);

  // Stepping to text file hides #btn-ql-copy-image.
  el('btn-ql-next').click();
  const prevTxtReq = env.posted.findLast((m) => m.params?.name === 'preview_file_content');
  reply(env, prevTxtReq.id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'text', meta: txtItem, text: 'hello', lineCount: 1, truncated: false },
    },
  });
  await flush();
  assert.equal(btnQlCopyImg.style.display, 'none');
  el('btn-ql-close').click();
});

test('Batch 4C browser previewers: CSV/TSV table, JSON/JSONL tree + invalid fallback, and safe SVG preview with mode toggles', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} }, { theme: 'light' });
  await flush();

  const csvItem = { name: 'report.csv', path: 'D:\\data\\report.csv', exists: true, isDirectory: false, size: 120, ext: '.csv', mtimeMs: 100 };
  const tsvItem = { name: 'wide.tsv', path: 'D:\\data\\wide.tsv', exists: true, isDirectory: false, size: 5000, ext: '.tsv', mtimeMs: 101 };
  const jsonItem = { name: 'pkg.json', path: 'D:\\data\\pkg.json', exists: true, isDirectory: false, size: 220, ext: '.json', mtimeMs: 102 };
  const jsonlItem = { name: 'events.jsonl', path: 'D:\\data\\events.jsonl', exists: true, isDirectory: false, size: 180, ext: '.jsonl', mtimeMs: 103 };
  const badJsonItem = { name: 'broken.json', path: 'D:\\data\\broken.json', exists: true, isDirectory: false, size: 64, ext: '.json', mtimeMs: 104 };
  const svgItem = { name: 'logo.svg', path: 'D:\\data\\logo.svg', exists: true, isDirectory: false, size: 300, ext: '.svg', mtimeMs: 105 };

  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\data',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'data', path: 'D:\\data' }],
      entries: [csvItem, tsvItem, jsonItem, jsonlItem, badJsonItem, svgItem],
      totalCount: 6,
      truncated: false,
    },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  await flush();

  const openIdx = (idx) => {
    const rows = el('list-container').querySelectorAll('.file-row');
    rows[idx].dispatch('click');
    env.emitWindowEvent('keydown', { key: ' ', target: el('list-container'), preventDefault() {} });
    return env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  };

  // 1) CSV RFC 4180 quote-aware table + 表格/源码 toggle.
  const csvReq = openIdx(0);
  reply(env, csvReq.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        structuredFormat: 'csv',
        meta: csvItem,
        text: 'Name,Note,Count\r\n"Alice, A","Says ""hi""\nline2",42\r\nBob,Plain,7\r\n',
        truncated: false,
        lineCount: 4,
      },
    },
  });
  await flush();

  const csvTable = el('ql-body').querySelector('table.ql-csv-table');
  assert.ok(csvTable, 'CSV preview must render .ql-csv-table');
  const thTexts = Array.from(csvTable.querySelectorAll('thead th')).map((th) => th.textContent);
  assert.deepEqual(thTexts, ['Name', 'Note', 'Count']);
  const trs = csvTable.querySelectorAll('tbody tr');
  assert.equal(trs.length, 2);
  const row0Cells = Array.from(trs[0].querySelectorAll('td')).map((td) => td.textContent);
  assert.deepEqual(row0Cells, ['Alice, A', 'Says "hi"\nline2', '42']);

  const csvTabs = el('ql-body').querySelectorAll('.ql-doc-tab');
  assert.equal(csvTabs[0].textContent, '表格');
  assert.equal(csvTabs[1].textContent, '源码');
  const csvStage = el('ql-body').querySelector('.ql-table-view');
  const csvCode = el('ql-body').querySelector('.ql-code');
  assert.equal(csvCode.style.display, 'none');
  csvTabs[1].click();
  assert.equal(csvStage.style.display, 'none');
  assert.equal(csvCode.style.display, 'block');
  assert.ok(csvCode.textContent.includes('"Alice, A"'));
  el('btn-ql-close').click();

  // 2) TSV with >200 rows & >50 cols shows truncation notice.
  const tsvReq = openIdx(1);
  const bigHeader = Array.from({ length: 55 }, (_, c) => `C${c + 1}`).join('\t');
  const bigRows = Array.from({ length: 205 }, (_, r) => `R${r + 1}\tval`).join('\n');
  reply(env, tsvReq.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        structuredFormat: 'tsv',
        meta: tsvItem,
        text: `${bigHeader}\n${bigRows}`,
        truncated: false,
        lineCount: 206,
      },
    },
  });
  await flush();
  assert.equal(el('ql-body').querySelectorAll('table.ql-csv-table thead th').length, 50);
  assert.equal(el('ql-body').querySelectorAll('table.ql-csv-table tbody tr').length, 200);
  assert.match(el('ql-body').querySelector('.ql-struct-notice')?.textContent || '', /前 200 行.*前 50 列/);
  el('btn-ql-close').click();

  // 3) Valid JSON renders interactive <details open> collapsible tree + 树状/源码 toggle.
  const jsonReq = openIdx(2);
  reply(env, jsonReq.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        structuredFormat: 'json',
        meta: jsonItem,
        text: JSON.stringify({ name: 'win-explorer', count: 3, ok: true, empty: null, tags: ['a', 'b'] }),
        truncated: false,
        lineCount: 1,
      },
    },
  });
  await flush();
  const jsonTree = el('ql-body').querySelector('.ql-json-tree');
  assert.ok(jsonTree, 'JSON preview must render .ql-json-tree');
  const openDetails = jsonTree.querySelectorAll('details[open]');
  assert.ok(openDetails.length >= 2, 'JSON root and nested array should render as <details open>');
  assert.ok(jsonTree.textContent.includes('{5}'));
  assert.ok(jsonTree.textContent.includes('[2]'));
  assert.equal(jsonTree.querySelector('.ql-json-val.is-string')?.textContent, '"win-explorer"');
  assert.equal(jsonTree.querySelector('.ql-json-val.is-number')?.textContent, '3');
  assert.equal(jsonTree.querySelector('.ql-json-val.is-boolean')?.textContent, 'true');
  assert.equal(jsonTree.querySelector('.ql-json-val.is-null')?.textContent, 'null');
  const jsonTabs = el('ql-body').querySelectorAll('.ql-doc-tab');
  assert.equal(jsonTabs[0].textContent, '树状');
  assert.equal(jsonTabs[1].textContent, '源码');
  jsonTabs[1].click();
  assert.equal(el('ql-body').querySelector('.ql-json-stage').style.display, 'none');
  assert.equal(el('ql-body').querySelector('.ql-code').style.display, 'block');
  el('btn-ql-close').click();

  // 4) Valid JSONL renders per-line <details> entries.
  const jsonlReq = openIdx(3);
  reply(env, jsonlReq.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        structuredFormat: 'jsonl',
        meta: jsonlItem,
        text: '{"id":1,"msg":"first"}\n{"id":2,"msg":"second"}\n',
        truncated: false,
        lineCount: 2,
      },
    },
  });
  await flush();
  const jsonlDetails = el('ql-body').querySelectorAll('.ql-json-tree details.ql-json-node');
  assert.equal(jsonlDetails.length, 2);
  assert.ok(jsonlDetails[0].textContent.includes('#1'));
  assert.ok(jsonlDetails[1].textContent.includes('#2'));
  el('btn-ql-close').click();

  // 5) Invalid JSON falls back cleanly to source view with notice.
  const badJsonReq = openIdx(4);
  reply(env, badJsonReq.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        structuredFormat: 'json',
        meta: badJsonItem,
        text: '{"truncated": [1, 2,',
        truncated: true,
        lineCount: 1,
      },
    },
  });
  await flush();
  assert.equal(el('ql-body').querySelector('.ql-json-tree'), null, 'invalid JSON must not render broken tree');
  assert.ok(el('ql-body').querySelector('.ql-struct-notice'), 'invalid JSON must show fallback notice');
  assert.ok(el('ql-body').querySelector('.ql-code')?.textContent.includes('{"truncated": [1, 2,'));
  el('btn-ql-close').click();

  // 6) Safe SVG preview renders <img class="ql-svg-img"> with data URL and 渲染/源码 toggle.
  const svgReq = openIdx(5);
  const svgUrl = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciPjwvc3ZnPg==';
  reply(env, svgReq.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        structuredFormat: 'svg',
        svgDataUrl: svgUrl,
        meta: svgItem,
        text: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
        truncated: false,
        lineCount: 1,
      },
    },
  });
  await flush();
  const svgImg = el('ql-body').querySelector('img.ql-svg-img');
  assert.ok(svgImg, 'SVG preview must render safe <img> element');
  assert.equal(svgImg.getAttribute('src'), svgUrl);
  assert.equal(el('ql-body').querySelector('svg'), null, 'SVG preview must never inject raw <svg> DOM');
  const svgTabs = el('ql-body').querySelectorAll('.ql-doc-tab');
  assert.equal(svgTabs[0].textContent, '渲染');
  assert.equal(svgTabs[1].textContent, '源码');
  svgTabs[1].click();
  assert.equal(el('ql-body').querySelector('.ql-svg-stage').style.display, 'none');
  assert.equal(el('ql-body').querySelector('.ql-code').style.display, 'block');
  el('btn-ql-close').click();
});

test('Batch 4C browser previewers: .lnk shortcut card, directory Top-8 bar list, Quick Look OCR, and searchEngine badge', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} }, { theme: 'light' });
  await flush();

  const lnkItem = { name: 'App.lnk', path: 'D:\\work\\App.lnk', exists: true, isDirectory: false, size: 1024, ext: '.lnk', mtimeMs: 100 };
  const dirItem = { name: 'assets', path: 'D:\\work\\assets', exists: true, isDirectory: true, ext: '', mtimeMs: 101 };
  const imgItem = { name: 'scan.png', path: 'D:\\work\\scan.png', exists: true, isDirectory: false, size: 4096, ext: '.png', mtimeMs: 102 };

  // 1) searchEngine: 'rg' displays Ripgrep badge; 'es' displays Everything badge.
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\work',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'work', path: 'D:\\work' }],
      entries: [lnkItem, dirItem, imgItem],
      totalCount: 3,
      truncated: false,
      recursive: true,
      searchEngine: 'rg',
    },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  await flush();
  assert.equal(el('count-text').querySelector('.search-engine-badge')?.textContent, 'Ripgrep');

  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\work',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'work', path: 'D:\\work' }],
      entries: [lnkItem, dirItem, imgItem],
      totalCount: 3,
      truncated: false,
      recursive: true,
      searchEngine: 'es',
    },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  await flush();
  assert.equal(el('count-text').querySelector('.search-engine-badge')?.textContent, 'Everything');

  const openIdx = (idx) => {
    const rows = el('list-container').querySelectorAll('.file-row');
    rows[idx].dispatch('click');
    env.emitWindowEvent('keydown', { key: ' ', target: el('list-container'), preventDefault() {} });
    return env.posted.filter((m) => m.params?.name === 'preview_file_content').at(-1);
  };

  // 2) .lnk shortcut metadata card + navigate-to-target button.
  const lnkReq = openIdx(0);
  reply(env, lnkReq.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'shortcut',
        path: lnkItem.path,
        name: lnkItem.name,
        size: lnkItem.size,
        mtimeMs: lnkItem.mtimeMs,
        targetPath: 'D:\\tools\\runner.exe',
        targetExists: true,
        targetIsDirectory: false,
        arguments: '--verbose',
        workingDirectory: 'D:\\tools',
        description: 'CLI Runner',
      },
    },
  });
  await flush();
  const shortcutCard = el('ql-body').querySelector('.ql-shortcut-card');
  assert.ok(shortcutCard, '.lnk preview must render .ql-shortcut-card');
  assert.ok(shortcutCard.textContent.includes('D:\\tools\\runner.exe'));
  assert.ok(shortcutCard.textContent.includes('--verbose'));
  assert.ok(shortcutCard.textContent.includes('CLI Runner'));

  const copyTargetBtn = shortcutCard.querySelector('.ql-shortcut-copy');
  copyTargetBtn.click();
  const copyTargetReq = env.posted.findLast((m) => m.params?.name === 'copy_text_to_clipboard');
  assert.equal(copyTargetReq?.params?.arguments?.text, 'D:\\tools\\runner.exe');
  reply(env, copyTargetReq.id, { structuredContent: { ok: true } });
  await flush();

  const gotoBtn = shortcutCard.querySelector('.ql-shortcut-goto');
  gotoBtn.click();
  assert.equal(el('quick-look-dialog').open, false, 'clicking 跳转至目标 closes Quick Look modal');
  const listReqAfterGoto = env.posted.findLast((m) => m.params?.name === 'list_directory');
  assert.equal(listReqAfterGoto?.params?.arguments?.path, 'D:\\tools');

  // 3) Directory Top-8 direct children by size bar list + click navigation.
  const dirReq = openIdx(1);
  reply(env, dirReq.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'directory',
        meta: dirItem,
        childCount: 12,
        topChildren: [
          { name: 'video.mp4', path: 'D:\\work\\assets\\video.mp4', isDirectory: false, size: 10485760, ext: '.mp4', partial: false },
          { name: 'models', path: 'D:\\work\\assets\\models', isDirectory: true, size: 5242880, ext: '', partial: true },
        ],
      },
    },
  });
  await flush();
  const topRows = el('ql-body').querySelectorAll('.ql-dir-top-row');
  assert.equal(topRows.length, 2, 'directory Top-8 list should render all provided children');
  assert.ok(el('ql-body').querySelector('.ql-dir-top-head')?.textContent.includes('Top-8'));
  assert.equal(topRows[0].querySelector('.ql-dir-top-bar-fill')?.style?.width, '100%');
  assert.equal(topRows[1].querySelector('.ql-dir-top-bar-fill')?.style?.width, '50%');
  assert.ok(topRows[1].querySelector('.ql-dir-top-size')?.textContent.endsWith('+'), 'partial dir size shows + suffix');

  topRows[1].click();
  assert.equal(el('quick-look-dialog').open, false);
  const navDirReq = env.posted.findLast((m) => m.params?.name === 'list_directory');
  assert.equal(navDirReq?.params?.arguments?.path, 'D:\\work\\assets\\models');

  // 4) Quick Look OCR button calls ocr_image and renders .ql-ocr-panel with copy button.
  const imgReq = openIdx(2);
  reply(env, imgReq.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'image',
        meta: imgItem,
        dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
        width: 640,
        height: 480,
      },
    },
  });
  await flush();

  const btnOcr = el('btn-ql-ocr');
  assert.equal(btnOcr.style.display, 'inline-flex', 'image Quick Look must show #btn-ql-ocr');
  btnOcr.click();
  btnOcr.click(); // duplicate click while in flight must be ignored
  const ocrCalls = env.posted.filter((m) => m.params?.name === 'ocr_image');
  assert.equal(ocrCalls.length, 1);
  assert.equal(ocrCalls[0].params.arguments.path, imgItem.path);
  assert.equal(btnOcr.getAttribute('aria-disabled'), 'true');
  assert.equal(btnOcr.disabled, false);

  reply(env, ocrCalls[0].id, {
    structuredContent: {
      ok: true,
      path: imgItem.path,
      text: 'Hello OCR\n第二行文字',
      language: 'zh-Hans-CN',
      lineCount: 2,
    },
  });
  await flush();

  assert.equal(btnOcr.getAttribute('aria-disabled'), null);
  const ocrPanel = el('ql-body').querySelector('.ql-ocr-panel');
  assert.ok(ocrPanel, 'OCR response must render .ql-ocr-panel');
  assert.equal(ocrPanel.querySelector('.ql-ocr-text')?.textContent, 'Hello OCR\n第二行文字');
  assert.match(ocrPanel.querySelector('.ql-ocr-meta')?.textContent || '', /zh-Hans-CN.*2 行/);

  ocrPanel.querySelector('.ql-ocr-copy').click();
  const ocrCopyReq = env.posted.findLast((m) => m.params?.name === 'copy_text_to_clipboard');
  assert.equal(ocrCopyReq?.params?.arguments?.text, 'Hello OCR\n第二行文字');
  reply(env, ocrCopyReq.id, { structuredContent: { ok: true } });
  await flush();

  el('btn-ql-close').click();
  assert.equal(btnOcr.style.display, 'none');
});

test('browser hides copy-image-pixels on .svg and .webp and avoids loading flash on .svg Quick Look (#10-3)', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} }, { theme: 'light' });
  await flush();

  const svgItem = { name: 'logo.svg', path: 'D:\\img\\logo.svg', exists: true, isDirectory: false, size: 512, ext: '.svg', mtimeMs: 100 };
  const webpItem = { name: 'banner.webp', path: 'D:\\img\\banner.webp', exists: true, isDirectory: false, size: 2048, ext: '.webp', mtimeMs: 101 };
  const pngItem = { name: 'shot.png', path: 'D:\\img\\shot.png', exists: true, isDirectory: false, size: 4096, ext: '.png', mtimeMs: 102 };

  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\img',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'img', path: 'D:\\img' }],
      entries: [svgItem, webpItem, pngItem],
      totalCount: 3,
      truncated: false,
    },
    roots: [{ label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘' }],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  await flush();

  const rows = el('list-container').querySelectorAll('.file-row');
  const hasCopyPixelsMenuItem = () =>
    Array.from(el('ctx-menu').querySelectorAll('.ctx-menuitem')).some((b) => b.textContent.includes('复制图片'));

  // Context menu must omit 复制图片 for .svg and .webp, while exposing it for .png.
  rows[0].dispatch('contextmenu', { clientX: 20, clientY: 20, preventDefault() {}, stopPropagation() {} });
  assert.equal(hasCopyPixelsMenuItem(), false, '.svg context menu must not expose 复制图片');
  env.emitWindowEvent('keydown', { key: 'Escape', preventDefault() {} });

  rows[1].dispatch('contextmenu', { clientX: 20, clientY: 20, preventDefault() {}, stopPropagation() {} });
  assert.equal(hasCopyPixelsMenuItem(), false, '.webp context menu must not expose 复制图片');
  env.emitWindowEvent('keydown', { key: 'Escape', preventDefault() {} });

  rows[2].dispatch('contextmenu', { clientX: 20, clientY: 20, preventDefault() {}, stopPropagation() {} });
  assert.equal(hasCopyPixelsMenuItem(), true, '.png context menu must expose 复制图片');
  env.emitWindowEvent('keydown', { key: 'Escape', preventDefault() {} });

  // Quick Look on .svg must NOT flash #btn-ql-copy-image or #btn-ql-ocr while loading OR after render.
  rows[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container'), preventDefault() {} });
  assert.equal(el('btn-ql-copy-image').style.display, 'none', '.svg must not flash #btn-ql-copy-image while loading');
  assert.equal(el('btn-ql-ocr').style.display, 'none', '.svg must not flash #btn-ql-ocr while loading');
  const svgReq = env.posted.findLast((m) => m.params?.name === 'preview_file_content');
  reply(env, svgReq.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        meta: svgItem,
        text: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
        structuredFormat: 'svg',
        svgDataUrl: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciPjwvc3ZnPg==',
        lineCount: 1,
        truncated: false,
      },
    },
  });
  await flush();
  assert.equal(el('btn-ql-copy-image').style.display, 'none');
  assert.equal(el('btn-ql-ocr').style.display, 'none');

  // Step to .webp: #btn-ql-copy-image stays hidden both while loading and after render; #btn-ql-ocr remains available.
  el('btn-ql-next').click();
  assert.equal(el('btn-ql-copy-image').style.display, 'none', '.webp must not expose #btn-ql-copy-image while loading');
  assert.equal(el('btn-ql-ocr').style.display, 'inline-flex');
  const webpReq = env.posted.findLast((m) => m.params?.name === 'preview_file_content');
  reply(env, webpReq.id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'image', meta: webpItem, dataUrl: 'data:image/webp;base64,AAAA', width: 320, height: 240 },
    },
  });
  await flush();
  assert.equal(el('btn-ql-copy-image').style.display, 'none', '.webp must keep #btn-ql-copy-image hidden after render');
  assert.equal(el('btn-ql-ocr').style.display, 'inline-flex');

  // Step to .png: both #btn-ql-copy-image and #btn-ql-ocr are visible.
  el('btn-ql-next').click();
  assert.equal(el('btn-ql-copy-image').style.display, 'inline-flex');
  assert.equal(el('btn-ql-ocr').style.display, 'inline-flex');
  const pngReq = env.posted.findLast((m) => m.params?.name === 'preview_file_content');
  reply(env, pngReq.id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'image', meta: pngItem, dataUrl: 'data:image/png;base64,AAAA', width: 640, height: 480 },
    },
  });
  await flush();
  assert.equal(el('btn-ql-copy-image').style.display, 'inline-flex');
  assert.equal(el('btn-ql-ocr').style.display, 'inline-flex');
  el('btn-ql-close').click();
});

test('attachZoomPanSurface prevents 3 competing zooms on double-click with allowClickToggle: true (P2-10)', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} }, { theme: 'dark' });
  await flush();

  // 1) Direct WinExplorerZoomPan unit verification: real browser double-click fires click(1) -> click(2) -> dblclick(2).
  const doc = env.sandbox.document;
  const vp = doc.createElement('div');
  vp.clientWidth = 400;
  vp.clientHeight = 300;
  vp.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 300 });
  const img = doc.createElement('img');
  img.offsetWidth = 300;
  img.offsetHeight = 200;
  vp.appendChild(img);

  const changes = [];
  const ctrl = env.sandbox.window.WinExplorerZoomPan.attachZoomPanSurface(vp, img, {
    minScale: 1,
    maxScale: 4,
    toggleScale: 2.2,
    allowClickToggle: true,
    showHud: true,
    onChange: (s) => changes.push(s.scale),
  });

  // Double-click sequence on contentEl (img.dispatch bubbles dblclick to viewportEl automatically).
  img.dispatch('click', { clientX: 200, clientY: 150, detail: 1 });
  img.dispatch('click', { clientX: 200, clientY: 150, detail: 2 });
  img.dispatch('dblclick', { clientX: 200, clientY: 150, detail: 2 });
  assert.deepEqual(changes, [2.2], 'double-click on contentEl must trigger exactly 1 zoom transition');
  assert.equal(ctrl.getState().scale, 2.2);
  assert.equal(ctrl.getState().zoomed, true);

  // Triple-click trailing click(detail: 3) must also be ignored.
  img.dispatch('click', { clientX: 200, clientY: 150, detail: 3 });
  assert.deepEqual(changes, [2.2], 'triple-click trailing click(detail: 3) must not toggle zoom');

  // Shrink-from-edge double-click: click(1) on img zooms back to 1x, and subsequent dblclick(2) landing on vp at same spot must NOT bounce back to 2.2x.
  img.dispatch('click', { clientX: 350, clientY: 150, detail: 1 });
  vp.dispatch('dblclick', { clientX: 352, clientY: 151, detail: 2, target: vp });
  assert.deepEqual(changes, [2.2, 1], 'shrink-from-edge double-click landing on viewport must not bounce back');
  assert.equal(ctrl.getState().scale, 1);

  // Backdrop double-click far from previous content click still toggles zoom cleanly.
  vp.dispatch('dblclick', { clientX: 20, clientY: 20, detail: 2, target: vp });
  assert.deepEqual(changes, [2.2, 1, 2.2], 'explicit viewport backdrop dblclick must still toggle zoom');
  ctrl.destroy();

  // 2) allowClickToggle: false continues to ignore clicks and zoom once on dblclick.
  const changesNoClick = [];
  const ctrlNoClick = env.sandbox.window.WinExplorerZoomPan.attachZoomPanSurface(vp, img, {
    minScale: 1,
    maxScale: 4,
    toggleScale: 2,
    allowClickToggle: false,
    onChange: (s) => changesNoClick.push(s.scale),
  });
  img.dispatch('click', { clientX: 200, clientY: 150, detail: 1 });
  img.dispatch('click', { clientX: 200, clientY: 150, detail: 2 });
  assert.deepEqual(changesNoClick, []);
  img.dispatch('dblclick', { clientX: 200, clientY: 150, detail: 2 });
  assert.deepEqual(changesNoClick, [2]);
  ctrlNoClick.destroy();

  // 3) Integration in Browser Quick Look image preview (mountZoomableImage).
  const imgItem = { name: 'hero.png', path: 'D:\\repo\\hero.png', isDirectory: false, ext: '.png', size: 1200, exists: true };
  emitToolResult(env, {
    mode: 'directory',
    listing: { currentPath: 'D:\\repo', breadcrumbs: [], entries: [imgItem], totalCount: 1 },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  await flush();
  el('list-container').querySelectorAll('.file-row')[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container'), preventDefault() {} });
  const imgReq = env.posted.findLast((m) => m.params?.name === 'preview_file_content');
  reply(env, imgReq.id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'image', meta: imgItem, dataUrl: 'data:image/png;base64,AAAA', width: 800, height: 600 },
    },
  });
  await flush();
  const qlWrap = el('ql-body').querySelector('.ql-img-wrap');
  const qlImg = el('ql-body').querySelector('.ql-img');
  assert.ok(qlWrap && qlImg);
  qlImg.dispatch('click', { clientX: 150, clientY: 120, detail: 1 });
  qlImg.dispatch('click', { clientX: 150, clientY: 120, detail: 2 });
  qlImg.dispatch('dblclick', { clientX: 150, clientY: 120, detail: 2 });
  assert.equal(qlWrap.classList.contains('is-zoomed'), true, 'Quick Look image double-click must settle zoomed once');
  el('btn-ql-close').click();
});

test('browser Top-8 directory child click avoids ghost selection across Artifacts mode, filtered search, and >800 pagination (P2-11)', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const { timers } = installManualTimers(env);
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} }, { theme: 'light' });
  await flush();

  const visibleFile = { name: 'visible.txt', path: 'D:\\big\\visible.txt', isDirectory: false, ext: '.txt', size: 100, mtimeMs: 1000 };
  const dirEntry = { name: 'self-dir', path: 'D:\\big\\self-dir', isDirectory: true, ext: '', size: 0, mtimeMs: 1000 };
  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\big',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'big', path: 'D:\\big' }],
      entries: [dirEntry, visibleFile],
      totalCount: 950,
      truncated: true,
      hasMore: true,
    },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  await flush();

  const openDirTopChildren = (topChildren) => {
    const rows = el('list-container').querySelectorAll('.file-row');
    rows[0].dispatch('click');
    env.emitWindowEvent('keydown', { key: ' ', target: el('list-container'), preventDefault() {} });
    const req = env.posted.findLast((m) => m.params?.name === 'preview_file_content');
    reply(env, req.id, {
      structuredContent: {
        ok: true,
        preview: { kind: 'directory', meta: { name: 'big', path: 'D:\\big', isDirectory: true }, childCount: 950, topChildren },
      },
    });
  };

  // 1) Row exists in current directory -> closes modal and selects the real row.
  openDirTopChildren([
    { name: 'visible.txt', path: 'D:\\big\\visible.txt', isDirectory: false, size: 100, ext: '.txt', partial: false },
  ]);
  await flush();
  el('ql-body').querySelector('.ql-dir-top-row').click();
  assert.equal(el('quick-look-dialog').open, false);
  assert.equal(el('list-container').querySelector('.file-row.selected')?.dataset.path, 'D:\\big\\visible.txt');

  // 2) Row NOT in rendered page (e.g. beyond 800-item pagination, no search query):
  //    must NOT create a ghost selection — opens Quick Look directly for that child file.
  openDirTopChildren([
    { name: 'item-850.log', path: 'D:\\big\\item-850.log', isDirectory: false, size: 999999, ext: '.log', partial: false },
  ]);
  await flush();
  const listCallsBefore = env.posted.filter((m) => m.params?.name === 'list_directory').length;
  el('ql-body').querySelector('.ql-dir-top-row').click();
  assert.equal(
    el('list-container').querySelector('.file-row.selected')?.dataset.path,
    'D:\\big\\self-dir',
    'unrendered paginated child must not create a ghost selection'
  );
  assert.equal(env.posted.filter((m) => m.params?.name === 'list_directory').length, listCallsBefore);
  const directPreviewReq = env.posted.findLast((m) => m.params?.name === 'preview_file_content');
  assert.equal(directPreviewReq?.params?.arguments?.path, 'D:\\big\\item-850.log');
  assert.equal(el('quick-look-dialog').open, true, 'paginated child opens directly in Quick Look');
  el('btn-ql-close').click();

  // 3) Active search filter hides the Top-8 child -> clears filter and reloads directory with highlightPath.
  const searchInput = el('search-input');
  searchInput.value = 'self';
  searchInput.dispatch('input');
  const searchTimer = timers.findLast((t) => t.ms === 160 && !t.cleared);
  assert.ok(searchTimer, 'search input must schedule 160ms debounce timer');
  searchTimer.fn();
  const filterReq = env.posted.findLast((m) => m.params?.name === 'list_directory');
  reply(env, filterReq.id, {
    structuredContent: {
      mode: 'directory',
      listing: {
        currentPath: 'D:\\big',
        parentPath: 'D:\\',
        breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'big', path: 'D:\\big' }],
        entries: [dirEntry],
        totalCount: 1,
        truncated: false,
      },
    },
  });
  await flush();

  openDirTopChildren([
    { name: 'visible.txt', path: 'D:\\big\\visible.txt', isDirectory: false, size: 100, ext: '.txt', partial: false },
  ]);
  await flush();
  el('ql-body').querySelector('.ql-dir-top-row').click();
  const clearReloadReq = env.posted.findLast((m) => m.params?.name === 'list_directory');
  assert.equal(clearReloadReq?.params?.arguments?.path, 'D:\\big');
  assert.equal(clearReloadReq?.params?.arguments?.query, '', 'clicking hidden filtered child must clear query on reload');
  reply(env, clearReloadReq.id, {
    structuredContent: {
      mode: 'directory',
      listing: {
        currentPath: 'D:\\big',
        parentPath: 'D:\\',
        breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'big', path: 'D:\\big' }],
        entries: [dirEntry, visibleFile],
        totalCount: 2,
        truncated: false,
      },
    },
  });
  await flush();
  assert.equal(searchInput.value, '', 'search input must be cleared after unfiltered reload');
  assert.equal(el('list-container').querySelector('.file-row.selected')?.dataset.path, 'D:\\big\\visible.txt');

  // 4) Artifacts mode where state.currentPath still happens to equal D:\big:
  //    clicking Top-8 child must switch to directory mode via list_directory instead of ghost-selecting in Artifacts mode.
  emitToolResult(env, {
    mode: 'artifacts',
    artifacts: {
      brainDir: 'C:\\brain',
      conversations: [{ id: 'c1', title: 'S1', latestMtimeMs: 1000 }],
      items: [{ name: 'folder-art', path: 'D:\\big', isDirectory: true, conversationId: 'c1', ext: '', size: 0, mtimeMs: 1000 }],
    },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  await flush();

  openDirTopChildren([
    { name: 'visible.txt', path: 'D:\\big\\visible.txt', isDirectory: false, size: 100, ext: '.txt', partial: false },
  ]);
  await flush();
  const listBeforeArt = env.posted.filter((m) => m.params?.name === 'list_directory').length;
  el('ql-body').querySelector('.ql-dir-top-row').click();
  assert.equal(el('quick-look-dialog').open, false);
  const artNavReq = env.posted.findLast((m) => m.params?.name === 'list_directory');
  assert.equal(env.posted.filter((m) => m.params?.name === 'list_directory').length, listBeforeArt + 1);
  assert.equal(artNavReq?.params?.arguments?.path, 'D:\\big');
  assert.equal(
    el('list-container').querySelector('.file-row.selected')?.dataset.path,
    'D:\\big',
    'Artifacts mode must not ghost-select a directory child before list_directory switches mode'
  );
});

test('browser Markdown links honor singular caps.openLink and fall back to copy on { isError: true } resolve (P2-12)', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const el = (id) => env.elements.get(id);
  // Advertise ONLY singular caps.openLink (not openLinks).
  answerInitialize(env, { updateModelContext: {}, openLink: {} }, { theme: 'light' });
  await flush();

  const copiedTexts = [];
  env.sandbox.navigator.clipboard = {
    writeText: async (text) => {
      copiedTexts.push(text);
    },
  };

  const mdItem = { name: 'links.md', path: 'D:\\repo\\links.md', isDirectory: false, ext: '.md', size: 120, exists: true };
  emitToolResult(env, {
    mode: 'directory',
    listing: { currentPath: 'D:\\repo', breadcrumbs: [], entries: [mdItem], totalCount: 1 },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  await flush();

  el('list-container').querySelectorAll('.file-row')[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container'), preventDefault() {} });
  const mdReq = env.posted.findLast((m) => m.params?.name === 'preview_file_content');
  reply(env, mdReq.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        meta: mdItem,
        text: '[Good](https://ok.example/path) and [Denied](https://denied.example/path)',
        lineCount: 1,
        truncated: false,
      },
    },
  });
  await flush();

  const links = el('ql-body').querySelectorAll('a.ql-md-link');
  assert.equal(links.length, 2);

  // 1) Singular caps.openLink invokes ui/open-link; clean resolve does NOT copy fallback.
  links[0].dispatch('click', { preventDefault() {}, stopPropagation() {} });
  const openReq1 = env.posted.findLast((m) => m.method === 'ui/open-link');
  assert.equal(openReq1?.params?.url, 'https://ok.example/path');
  reply(env, openReq1.id, {});
  await flush();
  assert.deepEqual(copiedTexts, [], 'successful ui/open-link must not trigger fallback clipboard copy');

  // 2) Normal resolve with { isError: true } falls back to copying link address.
  links[1].dispatch('click', { preventDefault() {}, stopPropagation() {} });
  const openReq2 = env.posted.findLast((m) => m.method === 'ui/open-link');
  assert.equal(openReq2?.params?.url, 'https://denied.example/path');
  reply(env, openReq2.id, { isError: true });
  await flush();
  assert.deepEqual(copiedTexts, ['https://denied.example/path'], '{ isError: true } resolve must fall back to copyText');
  assert.match(el('toast').textContent, /已复制链接地址/);
  el('btn-ql-close').click();
});

test('browser JSON and JSONL trees exceeding 1,500 nodes render .ql-json-limit exactly once (P2-13)', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} }, { theme: 'dark' });
  await flush();

  const jsonItem = { name: 'deep.json', path: 'D:\\repo\\deep.json', isDirectory: false, ext: '.json', size: 32000, exists: true };
  const jsonlItem = { name: 'many.jsonl', path: 'D:\\repo\\many.jsonl', isDirectory: false, ext: '.jsonl', size: 64000, exists: true };
  emitToolResult(env, {
    mode: 'directory',
    listing: { currentPath: 'D:\\repo', breadcrumbs: [], entries: [jsonItem, jsonlItem], totalCount: 2 },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  await flush();

  // 1) 4-level nested JSON exceeding 1,500 nodes -> previously rendered 5 duplicate .ql-json-limit elements.
  const deepPayload = {
    level1: {
      level2: {
        level3: {
          items: Array.from({ length: 1600 }, (_, i) => i),
        },
      },
    },
  };
  el('list-container').querySelectorAll('.file-row')[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container'), preventDefault() {} });
  const jsonReq = env.posted.findLast((m) => m.params?.name === 'preview_file_content');
  reply(env, jsonReq.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        meta: jsonItem,
        text: JSON.stringify(deepPayload),
        structuredFormat: 'json',
        lineCount: 1,
        truncated: false,
      },
    },
  });
  await flush();

  const jsonLimits = el('ql-body').querySelectorAll('.ql-json-limit');
  assert.equal(jsonLimits.length, 1, 'deeply nested JSON exceeding 1,500 nodes must render .ql-json-limit only once');
  assert.match(jsonLimits[0].textContent, /1,500/);
  assert.equal(el('ql-body').querySelectorAll('.ql-struct-notice').length, 1);
  assert.match(el('ql-body').querySelector('.ql-text-status')?.textContent || '', /1500\+/);

  // 2) JSONL exceeding 1,500 nodes across records (within 100-line sample) also renders .ql-json-limit exactly once.
  const jsonlText = Array.from({ length: 100 }, (_, i) =>
    JSON.stringify({ id: i, nested: { values: Array.from({ length: 20 }, (__, j) => j) } })
  ).join('\n');
  el('btn-ql-next').click();
  const jsonlReq = env.posted.findLast((m) => m.params?.name === 'preview_file_content');
  reply(env, jsonlReq.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        meta: jsonlItem,
        text: jsonlText,
        structuredFormat: 'jsonl',
        lineCount: 200,
        truncated: false,
      },
    },
  });
  await flush();

  const jsonlLimits = el('ql-body').querySelectorAll('.ql-json-limit');
  assert.equal(jsonlLimits.length, 1, 'JSONL exceeding 1,500 nodes must render .ql-json-limit only once');
  el('btn-ql-close').click();
});

test('browser Quick Look line-number mode splits CRLF and bare CR cleanly, preserves split-chunk CRLF continuity and verbatim copy (P2-16)', async () => {
  const env = createPageSandbox(getTarget('browser'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { updateModelContext: {} }, { theme: 'light' });
  await flush();

  const crlfItem = { name: 'win.log', path: 'D:\\repo\\win.log', isDirectory: false, ext: '.log', size: 2048, exists: true };
  const crItem = { name: 'mac.txt', path: 'D:\\repo\\mac.txt', isDirectory: false, ext: '.txt', size: 64, exists: true };
  const hugeCrItem = { name: 'huge-cr.txt', path: 'D:\\repo\\huge-cr.txt', isDirectory: false, ext: '.txt', size: 12000, exists: true };
  emitToolResult(env, {
    mode: 'directory',
    listing: { currentPath: 'D:\\repo', breadcrumbs: [], entries: [crlfItem, crItem, hugeCrItem], totalCount: 3 },
    roots: [],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  await flush();

  // 1) Windows CRLF file with trailing split \r at chunk boundary.
  el('list-container').querySelectorAll('.file-row')[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: el('list-container'), preventDefault() {} });
  const req1 = env.posted.findLast((m) => m.params?.name === 'preview_file_content');
  reply(env, req1.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        meta: crlfItem,
        text: 'alpha\r\nbeta target\r',
        encoding: 'utf-8',
        truncated: true,
        lineCount: 2,
        bytesRead: 19,
        nextCursor: '19:utf-8:tok1',
      },
    },
  });
  await flush();

  const lineBtn = el('ql-body').querySelector('.ql-linenum-btn');
  lineBtn.click();
  let codeLines = el('ql-body').querySelectorAll('.ql-code-line');
  assert.deepEqual(codeLines.map((n) => n.textContent), ['alpha', 'beta target', '']);
  assert.equal(codeLines.some((n) => n.textContent.includes('\r')), false, 'CRLF lines must not retain trailing \\r');

  // Append next chunk starting with \n (completing \r\n across chunk boundary) -> continuous 3 lines, no blank line.
  el('ql-body').querySelector('.ql-text-next').click();
  const nextReq = env.posted.findLast((m) => m.params?.name === 'preview_file_content');
  reply(env, nextReq.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        meta: crlfItem,
        text: '\ngamma',
        encoding: 'utf-8',
        truncated: false,
        bytesRead: 25,
        nextCursor: null,
      },
    },
  });
  await flush();

  codeLines = el('ql-body').querySelectorAll('.ql-code-line');
  assert.deepEqual(codeLines.map((n) => n.dataset.ln), ['1', '2', '3']);
  assert.deepEqual(codeLines.map((n) => n.textContent), ['alpha', 'beta target', 'gamma']);
  assert.equal(codeLines.some((n) => n.textContent.includes('\r')), false);

  // Copy button still copies verbatim raw CRLF text.
  let copied = '';
  env.sandbox.navigator.clipboard = { writeText: async (text) => { copied = text; } };
  el('ql-body').querySelector('.ql-text-copy').click();
  await flush();
  assert.equal(copied, 'alpha\r\nbeta target\r\ngamma', 'copy button must preserve verbatim raw CRLF text');

  // 2) Bare \r file splits cleanly into separate numbered lines.
  el('btn-ql-next').click();
  const req2 = env.posted.findLast((m) => m.params?.name === 'preview_file_content');
  reply(env, req2.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        meta: crItem,
        text: 'one\rtwo\rthree',
        encoding: 'utf-8',
        truncated: false,
        lineCount: 3,
      },
    },
  });
  await flush();

  const crLines = el('ql-body').querySelectorAll('.ql-code-line');
  assert.deepEqual(crLines.map((n) => n.dataset.ln), ['1', '2', '3']);
  assert.deepEqual(crLines.map((n) => n.textContent), ['one', 'two', 'three']);

  // 3) >5,000 bare-\r lines auto-disable line numbers AND show limit toast when toggling on.
  el('btn-ql-next').click();
  const req3 = env.posted.findLast((m) => m.params?.name === 'preview_file_content');
  reply(env, req3.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        meta: hugeCrItem,
        text: Array(5005).fill('x').join('\r'),
        encoding: 'utf-8',
        truncated: false,
        lineCount: 5005,
      },
    },
  });
  await flush();

  assert.equal(el('ql-body').querySelector('pre.ql-code').classList.contains('has-line-numbers'), false);
  const hugeLineBtn = el('ql-body').querySelector('.ql-linenum-btn');
  assert.equal(hugeLineBtn.getAttribute('aria-pressed'), 'false', '>5000 lines auto-disable must reset aria-pressed to false');
  hugeLineBtn.click(); // immediately attempts on -> triggers >5000 toast and stays false
  assert.match(el('toast').textContent, /超过 5000 行/);
  assert.equal(hugeLineBtn.getAttribute('aria-pressed'), 'false');
  assert.equal(el('ql-body').querySelector('pre.ql-code').classList.contains('has-line-numbers'), false);
  el('btn-ql-close').click();
});

test('browser UX Step 1 preview (M4): doc encoding & plain source find, split Ctrl+F stay, F5 retry after error, deferred md image retry, and directory/missing footer actions', async () => {
  const target = getTarget('browser');
  const env = createPageSandbox(target, { loadScripts: false });
  const ro = installResizeObserver(env);
  const clock = installManualTimers(env);
  for (const rel of target.sharedScripts) env.loadScript(rel);
  env.loadScriptsTogether(target.pageScripts);

  const el = (id) => env.elements.get(id);
  const appEl = el('app');
  appEl.clientWidth = 1040;
  answerInitialize(env, { updateModelContext: {}, message: {} });
  await flush();

  const mdItem = { name: 'guide.md', path: 'D:\\repo\\guide.md', isDirectory: false, exists: true, size: 500, mtimeMs: 100, ext: '.md' };
  const imgItem = { name: 'pic.png', path: 'D:\\repo\\pic.png', isDirectory: false, exists: true, size: 1200, mtimeMs: 200, ext: '.png' };
  const dirItem = { name: 'sub', path: 'D:\\repo\\sub', isDirectory: true, exists: true, mtimeMs: 300 };
  const brokenItem = { name: 'broken.txt', path: 'D:\\repo\\broken.txt', isDirectory: false, exists: false, isBrokenLink: true, mtimeMs: 400, ext: '.txt' };

  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\repo',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
      entries: [mdItem, imgItem, dirItem, brokenItem],
      totalCount: 4,
      truncated: false,
    },
    roots: [{ label: 'D:', path: 'D:\\', category: 'drive' }],
    prefs: { previewPaneOpen: true, previewPaneWidth: 380 },
  });
  ro.trigger(appEl);
  await flush();

  // 1) Markdown preview has encoding selector + full plain-text source stage with find & encoding reload re-entrancy guard.
  const rows = el('list-container').querySelectorAll('.file-row');
  rows[0].dispatch('click');
  clock.runNext((t) => t.ms === 120);
  const mdReq1 = env.posted.findLast((m) => m.params?.name === 'preview_file_content');
  const mdImgs = Array.from({ length: 13 }, (_, idx) => `![img${idx + 1}](./i${idx + 1}.png)`).join('\n');
  reply(env, mdReq1.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'text',
        meta: mdItem,
        text: `# Guide\n\nneedle_line\n${mdImgs}`,
        encoding: 'utf-8',
        truncated: false,
        lineCount: 16,
      },
    },
  });
  await flush();

  // Answer first 12 auto-loaded images cleanly, then test 13th deferred image failure + click retry.
  const imgReqs = env.posted.filter((m) => m.params?.name === 'preview_file_content' && m.params.arguments.path.endsWith('.png'));
  for (const r of imgReqs) {
    reply(env, r.id, { structuredContent: { preview: { kind: 'image', dataUrl: 'data:image/png;base64,AA==' } } });
  }
  await flush();

  const deferredBtn = el('ql-body').querySelector('.ql-md-img-load-btn');
  assert.ok(deferredBtn, '13th local image must render deferred load button');
  deferredBtn.click();
  const img13Req1 = env.posted.findLast((m) => m.params?.name === 'preview_file_content');
  assert.match(img13Req1.params.arguments.path, /i13\.png$/);
  reply(env, img13Req1.id, { isError: true, content: [{ type: 'text', text: 'ENOENT: no such file' }] });
  await flush();
  const retryChip = el('ql-body').querySelector('.ql-md-img-load-btn.is-error');
  assert.ok(retryChip, 'failed local markdown image must render retry chip');
  assert.match(retryChip.textContent, /图片加载失败.*点击重试/);
  retryChip.click();
  const img13Req2 = env.posted.findLast((m) => m.params?.name === 'preview_file_content');
  assert.notEqual(img13Req2.id, img13Req1.id);
  reply(env, img13Req2.id, { structuredContent: { preview: { kind: 'image', dataUrl: 'data:image/png;base64,BB==' } } });
  await flush();
  assert.equal(el('ql-body').querySelector('.ql-md-img-load-btn.is-error'), null, 'successful retry replaces error chip with img');

  // Markdown toolbar includes encoding selector and switching to 源码 exposes full .ql-find-input.
  const docEncSelect = el('ql-body').querySelector('.ql-doc-toolbar .ql-encoding-select');
  assert.ok(docEncSelect, 'Markdown toolbar must include encoding selector');
  const sourceBtn = el('ql-body').querySelectorAll('.ql-doc-tab').find((b) => b.dataset.docMode === 'source');
  assert.ok(sourceBtn, 'Markdown toolbar must include source tab button');
  sourceBtn.click();
  const sourceFindInput = el('ql-body').querySelector('.ql-doc-source .ql-find-input');
  assert.ok(sourceFindInput, 'Markdown source view must expose full plain-text find input');
  sourceFindInput.value = 'needle_line';
  sourceFindInput.dispatch('input');
  assert.equal(el('ql-body').querySelectorAll('.ql-doc-source mark.ql-find-hit').length, 1);

  // Encoding reload sets 正在加载… status and guards against concurrent duplicate reload.
  const srcEncSelect = el('ql-body').querySelector('.ql-doc-source .ql-encoding-select');
  const previewCallsBeforeEnc = env.posted.filter((m) => m.params?.name === 'preview_file_content').length;
  srcEncSelect.value = 'gb18030';
  srcEncSelect.dispatch('change');
  srcEncSelect.value = 'utf-8';
  srcEncSelect.dispatch('change'); // re-entrant change ignored while loading
  const encReqs = env.posted.filter((m) => m.params?.name === 'preview_file_content').slice(previewCallsBeforeEnc);
  assert.equal(encReqs.length, 1, 'reloadQuickLookText must prevent concurrent duplicate reloads');
  assert.equal(el('ql-body').querySelector('.ql-doc-source .ql-text-status').textContent, '正在加载…');
  reply(env, encReqs[0].id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'text', meta: mdItem, text: '# Guide GB', encoding: 'gb18030', truncated: false, lineCount: 1 },
    },
  });
  await flush();

  // 2) Ctrl+F inside split #preview-pane on image (no find box) must NOT jump to left #search-input; error + F5 retries preview.
  rows[1].dispatch('click');
  clock.runNext((t) => t.ms === 120);
  const imgPreviewReq1 = env.posted.findLast((m) => m.params?.name === 'preview_file_content');
  reply(env, imgPreviewReq1.id, { isError: true, content: [{ type: 'text', text: 'EACCES: denied' }] });
  await flush();
  assert.match(el('ql-body').textContent, /权限不足/);

  // F5 refreshes directory and automatically retries failed split preview for the selected item.
  el('preview-pane').focus();
  env.emitWindowEvent('keydown', { key: 'F5', target: el('preview-pane') });
  const refreshDirReq = env.posted.findLast((m) => m.params?.name === 'list_directory');
  reply(env, refreshDirReq.id, {
    structuredContent: {
      mode: 'directory',
      listing: {
        currentPath: 'D:\\repo',
        parentPath: 'D:\\',
        breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
        entries: [mdItem, imgItem, dirItem, brokenItem],
        totalCount: 4,
        truncated: false,
      },
    },
  });
  await flush();
  const imgPreviewRetry = env.posted.findLast((m) => m.params?.name === 'preview_file_content');
  assert.equal(imgPreviewRetry.params.arguments.path, imgItem.path, 'F5 must re-fetch split preview after error');
  assert.notEqual(imgPreviewRetry.id, imgPreviewReq1.id);
  reply(env, imgPreviewRetry.id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'image', meta: imgItem, dataUrl: 'data:image/png;base64,CC==', width: 100, height: 100 },
    },
  });
  await flush();

  el('preview-pane').focus();
  env.emitWindowEvent('keydown', { key: 'f', ctrlKey: true, target: el('preview-pane') });
  assert.notStrictEqual(
    env.sandbox.document.activeElement,
    el('search-input'),
    'Ctrl+F inside split preview pane without find box must not jump back to left search input'
  );

  // 3) Directory preview updates #btn-ql-open to 打开文件夹 and calls open_in_explorer; broken/missing hides reveal/open.
  const liveRows = el('list-container').querySelectorAll('.file-row');
  liveRows[2].dispatch('click');
  clock.runNext((t) => t.ms === 120);
  const dirPrevReq = env.posted.findLast((m) => m.params?.name === 'preview_file_content');
  assert.equal(dirPrevReq.params.arguments.path, dirItem.path);
  reply(env, dirPrevReq.id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'directory', meta: dirItem, totalCount: 0, fileCount: 0, dirCount: 0, topEntries: [] },
    },
  });
  await flush();
  assert.equal(el('btn-ql-open').textContent, '打开文件夹');
  el('btn-ql-open').click();
  const openDirReq = env.posted.findLast((m) => m.params?.name === 'open_folder_in_explorer');
  assert.equal(openDirReq.params.arguments.path, dirItem.path);
  reply(env, openDirReq.id, { structuredContent: { ok: true } });
  await flush();

  liveRows[3].dispatch('click');
  clock.runNext((t) => t.ms === 120);
  const brokenPrevReq = env.posted.findLast((m) => m.params?.name === 'preview_file_content');
  assert.equal(brokenPrevReq.params.arguments.path, brokenItem.path);
  reply(env, brokenPrevReq.id, {
    structuredContent: {
      ok: true,
      preview: { kind: 'binary', reason: '目标文件不存在或符号链接已失效', meta: brokenItem },
    },
  });
  await flush();
  assert.equal(el('btn-ql-reveal').style.display, 'none', 'broken/missing item must hide #btn-ql-reveal');
  assert.equal(el('btn-ql-open').style.display, 'none', 'broken/missing item must hide #btn-ql-open');
});
