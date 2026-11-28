import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { TARGETS, buildAll, getSyncedVersion } from '../scripts/build-ui.mjs';
import { checkConfigAndRulesConsistency } from '../scripts/doctor.mjs';
import { PLUGIN_ROOT, readPluginVersion } from '../server/paths.mjs';
import { createPageSandbox } from './helpers/dom-sandbox.mjs';

function walkJsFiles(dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkJsFiles(full));
    else if (ent.isFile() && ent.name.endsWith('.js')) out.push(full);
  }
  return out;
}

test('dist HTML artifacts match ui/ sources, carry generated banner and synced version', () => {
  const results = buildAll({ checkOnly: true });
  assert.equal(results.length, 3);

  const version = getSyncedVersion();
  assert.equal(version, readPluginVersion());

  const inlineHtml = fs.readFileSync(path.join(PLUGIN_ROOT, 'dist', 'inline.html'), 'utf8');
  const appHtml = fs.readFileSync(path.join(PLUGIN_ROOT, 'dist', 'app.html'), 'utf8');
  const questionHtml = fs.readFileSync(path.join(PLUGIN_ROOT, 'dist', 'question.html'), 'utf8');

  assert.ok(inlineHtml.includes('GENERATED FILE: DO NOT EDIT'));
  assert.ok(appHtml.includes('GENERATED FILE: DO NOT EDIT'));
  assert.ok(questionHtml.includes('GENERATED FILE: DO NOT EDIT'));
  assert.ok(inlineHtml.includes(`appVersion: '${version}'`));
  assert.ok(appHtml.includes(`appVersion: '${version}'`));
  assert.ok(questionHtml.includes(`appVersion: '${version}'`));

  assert.equal(inlineHtml.includes('.mini-btn.more'), false);
  assert.equal(appHtml.includes('.mini-btn.more'), false);
  assert.equal(appHtml.includes('.tag-pill.current-conv'), false);
  assert.equal(inlineHtml.includes('attached-tag'), false);
  assert.equal(appHtml.includes('attached-tag'), false);
  assert.equal(inlineHtml.includes('btn-clear-attached'), false);
  assert.equal(appHtml.includes('btn-clear-attached'), false);
  assert.equal(inlineHtml.includes('加载失败：${err.message}</div>'), false);
  assert.equal(inlineHtml.includes('hint-badge'), false);
  assert.equal(appHtml.includes('min-height: 460px;'), false);
  assert.ok(appHtml.includes('id="list-container" role="tabpanel" aria-labelledby="tab-dir"'));
  assert.equal(appHtml.includes('aria-label="文件列表"'), false);
  assert.equal(inlineHtml.includes('sub-note'), false);
  assert.equal(inlineHtml.includes('sub-sep'), false);
  assert.equal(questionHtml.includes('has-thumb'), false);
  assert.ok(questionHtml.includes('id="img-lightbox-status"'));
  assert.ok(questionHtml.includes('id="q-header-actions" style="display:none;"'));
  assert.equal(appHtml.includes('bindLightDismissDialog'), false);
  assert.equal(questionHtml.includes('bindLightDismissDialog'), false);
  for (const html of [inlineHtml, appHtml, questionHtml]) {
    assert.ok(html.includes('<meta name="color-scheme" content="light dark"'));
    assert.ok(html.includes('color-scheme: light dark;'));
    assert.ok(html.includes('light-dark('));
    assert.ok(html.includes(':focus-visible'));
    assert.ok(html.includes('@media (prefers-reduced-motion: reduce)'));
    assert.ok(html.includes('@media (forced-colors: active)'));
    assert.ok(html.includes('role="status" aria-live="polite"'));
    assert.ok(html.includes('@property --icon-start'));
    assert.equal(html.includes('@property --icon-end'), false);
    assert.equal(html.includes('--bg-accent'), false);
    assert.equal(html.includes('--text-accent'), false);
    assert.equal(html.includes('function getIcon('), false);
    assert.ok(html.includes('@container style(--icon-start)'));
    assert.ok(html.includes('forced-color-adjust: none;'));
    assert.equal(html.includes('::-webkit-scrollbar'), false);
    assert.equal(html.includes('--scrollbar-thumb-hover'), false);
  }
  assert.ok(inlineHtml.includes('.status-dot'));
  assert.equal(appHtml.includes('.status-dot'), false);
  assert.equal(questionHtml.includes('.status-dot'), false);

  const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
  for (const rel of [
    'ui/inline/template.html',
    'ui/inline/render.js',
    'ui/question/template.html',
    'ui/question/render.js',
    'ui/browser/template.html',
    'ui/browser/render.js',
    'ui/shared/context-menu.js',
    'ui/shared/item-ui.js',
  ]) {
    const src = fs.readFileSync(path.join(PLUGIN_ROOT, rel), 'utf8');
    assert.equal(emojiRe.test(src), false, `${rel} should use monochrome CSS SVG icons instead of emojis`);
  }
});

test('all UI JS source files dynamically discovered under ui/ use top-level functions (no manual outer IIFE)', () => {
  const uiScripts = walkJsFiles(path.join(PLUGIN_ROOT, 'ui'));
  assert.ok(uiScripts.length >= 11, `Expected >= 11 UI scripts, found ${uiScripts.length}`);

  for (const absPath of uiScripts) {
    const rel = path.relative(PLUGIN_ROOT, absPath);
    const content = fs.readFileSync(absPath, 'utf8').trimStart();
    assert.equal(
      content.startsWith('(function'),
      false,
      `${rel} should not wrap itself in an outer IIFE (build-ui.mjs wraps it automatically)`
    );
  }
});

test('mcp_config.json eager tools and rules/AGENTS.md tool references stay aligned with server TOOLS', () => {
  const res = checkConfigAndRulesConsistency();
  assert.deepEqual(res.issues, []);
  assert.ok(res.eagerCount >= 2);
  assert.ok(res.modelVisibleCount >= 4);
});

test('all 3 built dist/*.html artifacts smoke-boot and handle tool-result cleanly in strict DOM sandbox', async () => {
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const payloads = {
    inline: {
      title: '冒烟测试',
      sourceDir: 'D:\\repo',
      maxVisible: 5,
      items: [{ name: 'a.mjs', path: 'D:\\repo\\a.mjs', exists: true, isDirectory: false, size: 12, ext: '.mjs', fileUri: 'file:///D:/repo/a.mjs' }],
    },
    browser: {
      mode: 'directory',
      listing: { currentPath: 'D:\\repo', parentPath: 'D:\\', breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }], entries: [], totalCount: 0, truncated: false },
      roots: [{ label: 'C:', path: 'C:\\', category: 'drive', badge: '磁盘' }],
      prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
    },
    question: {
      card: {
        cardId: 'qcard_smoke_1',
        title: '冒烟提问',
        files: [],
        questions: [{ id: 'q1', prompt: '选择？', type: 'single', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] }],
      },
      submission: null,
    },
  };

  for (const target of TARGETS) {
    const env = createPageSandbox(target, { loadScripts: false, strictIds: true });
    env.loadBuiltHtml(target.outPath);
    const initMsg = env.posted.find((m) => m.method === 'ui/initialize');
    assert.ok(initMsg, `${target.outPath} should send ui/initialize on boot`);
    env.emitWindowMessage({
      jsonrpc: '2.0',
      id: initMsg.id,
      result: { hostCapabilities: { message: {}, updateModelContext: {} }, hostContext: { theme: 'light' } },
    });
    await flush();
    env.emitWindowMessage({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { structuredContent: payloads[target.name] },
    });
    await flush();
    assert.ok(
      env.posted.some((m) => m.method === 'ui/notifications/size-changed'),
      `${target.outPath} should report size after init/tool-result`
    );
  }
});

test('light and dark primary/danger buttons and scrollbar thumbs meet WCAG contrast and modern CSS contracts', () => {
  const themeCss = fs.readFileSync(path.join(PLUGIN_ROOT, 'ui', 'shared', 'theme.css'), 'utf8');
  const questionCss = fs.readFileSync(path.join(PLUGIN_ROOT, 'ui', 'question', 'question.css'), 'utf8');
  const browserCss = fs.readFileSync(path.join(PLUGIN_ROOT, 'ui', 'browser', 'browser.css'), 'utf8');
  const inlineCss = fs.readFileSync(path.join(PLUGIN_ROOT, 'ui', 'inline', 'inline.css'), 'utf8');

  const rootBlock = themeCss.match(/:root\s*\{([\s\S]*?)\}/)?.[1] || '';
  assert.ok(rootBlock);
  assert.match(themeCss, /html\[data-theme="light"\]\s*\{[^}]*color-scheme:\s*light/);
  assert.match(themeCss, /html\[data-theme="dark"\]\s*\{[^}]*color-scheme:\s*dark/);

  const luminance = (hex) => {
    const [r, g, b] = [0, 2, 4].map((i) => {
      const c = parseInt(hex.slice(1 + i, 3 + i), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrastRatio = (hexA, hexB) => {
    const l1 = luminance(hexA);
    const l2 = luminance(hexB);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  const parseColorToken = (name) => {
    const line = rootBlock.match(new RegExp(`${name}:\\s*([^;]+);`))?.[1] || '';
    const pair = line.match(/light-dark\(\s*(#[0-9a-fA-F]{6})\s*,\s*(#[0-9a-fA-F]{6})\s*\)/);
    if (pair) return { light: pair[1], dark: pair[2] };
    const single = line.match(/(#[0-9a-fA-F]{6})\b/);
    return single ? { light: single[1], dark: single[1] } : null;
  };

  const primarySolid = parseColorToken('--bg-primary-solid');
  const dangerSolid = parseColorToken('--bg-danger-solid');
  const thumb = parseColorToken('--scrollbar-thumb');
  const textSecondary = parseColorToken('--text-secondary');
  const textTertiary = parseColorToken('--text-tertiary');
  const textInfo = parseColorToken('--text-info');
  const bgPrimary = parseColorToken('--bg-primary');
  const bgSecondary = parseColorToken('--bg-secondary');
  const bgInfo = parseColorToken('--bg-info');
  const bgMenu = parseColorToken('--bg-menu');
  const bgMenuHover = parseColorToken('--bg-menu-hover');

  assert.ok(
    primarySolid &&
      dangerSolid &&
      thumb &&
      textSecondary &&
      textTertiary &&
      textInfo &&
      bgPrimary &&
      bgSecondary &&
      bgInfo &&
      bgMenu &&
      bgMenuHover
  );
  for (const mode of ['light', 'dark']) {
    assert.ok(
      contrastRatio(primarySolid[mode], '#ffffff') >= 4.5,
      `${mode} --bg-primary-solid (${primarySolid[mode]}) contrast < 4.5:1`
    );
    assert.ok(
      contrastRatio(dangerSolid[mode], '#ffffff') >= 4.5,
      `${mode} --bg-danger-solid (${dangerSolid[mode]}) contrast < 4.5:1`
    );
    assert.ok(
      contrastRatio(thumb[mode], bgPrimary[mode]) >= 3.0,
      `${mode} --scrollbar-thumb (${thumb[mode]}) vs --bg-primary (${bgPrimary[mode]}) contrast < 3:1`
    );
    assert.ok(
      contrastRatio(thumb[mode], bgSecondary[mode]) >= 3.0,
      `${mode} --scrollbar-thumb (${thumb[mode]}) vs --bg-secondary (${bgSecondary[mode]}) contrast < 3:1`
    );
    for (const [surfaceName, surface] of [
      ['--bg-primary', bgPrimary],
      ['--bg-secondary', bgSecondary],
      ['--bg-menu', bgMenu],
    ]) {
      assert.ok(
        contrastRatio(textTertiary[mode], surface[mode]) >= 4.5,
        `${mode} --text-tertiary (${textTertiary[mode]}) vs ${surfaceName} (${surface[mode]}) contrast < 4.5:1`
      );
    }
    assert.ok(
      contrastRatio(textInfo[mode], bgInfo[mode]) >= 4.5,
      `${mode} --text-info (${textInfo[mode]}) vs --bg-info (${bgInfo[mode]}) contrast < 4.5:1`
    );
    assert.ok(
      contrastRatio(textSecondary[mode], bgMenuHover[mode]) >= 4.5,
      `${mode} --text-secondary (${textSecondary[mode]}) vs --bg-menu-hover (${bgMenuHover[mode]}) contrast < 4.5:1`
    );
  }

  assert.match(themeCss, /html,\s*body\s*\{[^}]*line-height:\s*1\.45/);
  assert.match(themeCss, /\.hdr-btn\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(themeCss, /\.hdr-btn:hover:not\(:disabled\)\s*\{/);
  assert.match(themeCss, /\.hdr-btn:disabled\s*\{[^}]*cursor:\s*not-allowed/);
  assert.match(themeCss, /\.missing-tag\s*\{/);
  assert.equal(themeCss.includes('.q-hdr-btn'), false);
  assert.equal(themeCss.includes('.file-chip-missing'), false);
  assert.equal(themeCss.includes('dialog.win-modal.open'), false);
  assert.match(themeCss, /\.ctx-item-hint\s*\{[^}]*color:\s*var\(--text-secondary\)/);
  assert.match(
    themeCss,
    /\.ctx-item:hover\s+\.ctx-item-hint,\s*\.ctx-item\.active\s+\.ctx-item-hint\s*\{[^}]*color:\s*var\(--text-primary\)/
  );
  assert.equal(/html,\s*body\s*\{/.test(inlineCss), false);
  assert.equal(/\.hdr-btn\s*\{/.test(inlineCss), false);
  assert.equal(/\.missing-tag\s*\{/.test(inlineCss), false);
  assert.equal(/html,\s*body\s*\{/.test(questionCss), false);
  assert.equal(/\.q-hdr-btn\s*\{/.test(questionCss), false);
  assert.equal(/\.file-chip-missing\s*\{/.test(questionCss), false);
  assert.match(questionCss, /container-type:\s*inline-size/);
  assert.match(questionCss, /@container\s+question-card\s*\(max-width:\s*460px\)/);
  assert.match(questionCss, /\.q-empty\.q-notice\s*\{/);
  assert.match(questionCss, /\.q-footer-hint\s*\{[^}]*min-width:\s*0/);
  assert.match(questionCss, /\.q-btn\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(questionCss, /\.q-btn\s*\{[^}]*flex-shrink:\s*0/);
  assert.equal(/\.q-paste-btn\s*\{/.test(questionCss), false);
  assert.match(themeCss, /\.win-modal-foot\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(themeCss, /\.win-modal-head\s*\{[^}]*background:\s*var\(--bg-secondary\)/);
  assert.match(themeCss, /\.win-modal-body\s*\{[^}]*min-height:\s*0/);
  assert.match(themeCss, /\.search-field\s*\{/);
  assert.match(themeCss, /\.ctx-menu:focus,\s*\.ctx-menu:focus-visible\s*\{[^}]*outline:\s*none/);
  assert.match(themeCss, /\.ctx-menu\.kb-focus\s+\.ctx-item\.active,[\s\S]*outline:\s*2px\s+solid\s+var\(--ring-primary\)/);
  assert.match(themeCss, /@media\s*\(prefers-contrast:\s*more\)/);
  assert.equal(/\.status-bar\s*\{[^}]*display:\s*none/.test(themeCss), false);
  assert.match(questionCss, /\.img-lightbox-status\s*\{/);
  assert.match(questionCss, /\.img-lightbox-status:empty\s*\{[^}]*height:\s*0/);
  assert.equal(/\.img-lightbox-status:empty\s*\{[^}]*display:\s*none/.test(questionCss), false);
  assert.equal(/\.img-lightbox-status\s*\{[^}]*white-space:\s*nowrap/.test(questionCss), false);
  assert.match(questionCss, /\.img-lightbox-status\.error\s*\{/);
  assert.equal(questionCss.includes('style*="display:none"'), false);
  assert.match(questionCss, /\.q-header:has\(\+\s*\.q-subtitle:not\(\.is-hidden\)\)/);
  assert.match(questionCss, /\.q-header:has\(\.q-header-actions\.is-hidden\)\s+\.q-count/);
  assert.match(questionCss, /\.q-btn\.primary\s*\{[^}]*background:\s*var\(--bg-primary-solid\)/);
  assert.match(questionCss, /\.q-opt\.selected\s+\.q-opt-indicator\s*\{[^}]*background:\s*var\(--bg-primary-solid\)/);
  assert.match(questionCss, /\.file-chip-btn\s*\{[^}]*flex-shrink:\s*0/);
  assert.match(questionCss, /\.file-chip-btn\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(questionCss, /\.q-textarea\s*\{[^}]*field-sizing:\s*content/);
  assert.equal(questionCss.includes('min-height: 54px;'), false);
  assert.equal(/\.q-textarea\s*\{[^}]*max-height:\s*180px/.test(questionCss), false);
  assert.match(questionCss, /\.qcard\[data-height-constrained\]\s+\.ref-files-bar/);
  assert.match(questionCss, /@media\s*\(forced-colors:\s*active\)[\s\S]*\.q-input-box:has\(\.q-textarea:focus-visible\)\s*\{[^}]*outline-color:\s*Highlight/);
  assert.match(themeCss, /@media\s*\(forced-colors:\s*active\)[\s\S]*@container\s*\(min-width:\s*660px\)[\s\S]*\.actions,\s*\.row-actions\s*\{[^}]*background:\s*transparent/);
  assert.equal(/\.search-field-input:focus-visible\s*\{[^}]*outline:\s*2px/.test(themeCss), false);
  assert.equal(/\.filter-chip:focus-visible\s*\{[^}]*outline:\s*2px/.test(inlineCss), false);
  assert.equal(/\.list:focus-visible\s*\{[^}]*outline:\s*2px/.test(inlineCss), false);
  assert.equal(/\.path-input:focus-visible\s*\{[^}]*outline:\s*2px/.test(browserCss), false);
  assert.equal(/\.list-container:focus-visible\s*\{[^}]*outline:\s*2px/.test(browserCss), false);
  assert.match(questionCss, /\.q-input-box:focus-within/);
  assert.equal(questionCss.includes('.q-input-box.focused'), false);
  assert.match(browserCss, /\.icon-btn:hover:not\(:disabled\),\s*\.pill-btn:hover:not\(:disabled\)/);
  assert.match(browserCss, /\.icon-btn:disabled,\s*\.pill-btn:disabled\s*\{[^}]*cursor:\s*not-allowed/);
  assert.match(browserCss, /\.root-badge\s*\{[^}]*color:\s*var\(--text-tertiary\)/);
  assert.equal(/\.root-badge\s*\{[^}]*opacity:/.test(browserCss), false);
  assert.equal(/\.root-chip\.invalid\s*\{[^}]*opacity:\s*0\.6/.test(browserCss), false);
  assert.match(browserCss, /\.root-chip\.active\s+\.root-badge\s*\{[^}]*color:\s*inherit/);
  assert.match(browserCss, /\.prefs-bar\.open\s*\{[^}]*max-height:[^}]*overflow-y:\s*auto/);
  assert.match(browserCss, /\.path-input\s*\{[^}]*min-width:\s*0/);
  assert.match(browserCss, /\.search-wrap\s*\{[^}]*min-width:\s*0/);
  assert.match(themeCss, /dialog\.win-modal:modal\s*\{[^}]*overscroll-behavior:\s*contain/);
  assert.equal(themeCss.includes('backdrop-filter:'), false);
  assert.match(questionCss, /\.q-opt-indicator\s*\{[^}]*border:\s*1\.5px\s+solid\s+var\(--text-tertiary\)/);
  assert.equal(questionCss.includes('min-height: 180px;'), false);
  assert.equal(browserCss.includes('min-height: 140px;'), false);
  assert.match(inlineCss, /@container\s+inline-card\s*\(max-width:\s*420px\)/);
  assert.match(inlineCss, /\.hdr-btn-scope\s*\{[^}]*clip-path:\s*inset\(50%\)/);
  assert.equal(/\.hdr-btn-scope\s*\{[^}]*display:\s*none/.test(inlineCss), false);
  assert.match(themeCss, /\.actions,\s*\.row-actions\s*\{[^}]*visibility:\s*hidden/);
  assert.match(browserCss, /\.toast\.error\s*\{[^}]*background:\s*var\(--bg-danger-solid\)/);
  assert.match(browserCss, /container-type:\s*inline-size/);
  assert.match(themeCss, /:is\(\.actions,\s*\.row-actions\)\s+\.secondary-action/);
  assert.match(browserCss, /\.file-row:focus-within\s+\.row-actions/);
  assert.match(browserCss, /pointer-events:\s*none/);
  assert.equal(browserCss.includes('transition: all'), false);
  assert.equal(browserCss.includes('.list-container:focus:not(:focus-visible)'), false);
  assert.equal(browserCss.includes('border: 1px solid transparent;'), false);
  assert.match(inlineCss, /container-type:\s*inline-size/);
  assert.match(themeCss, /dialog\.win-modal\[open\]\s*\{[^}]*display:\s*flex/);
  assert.match(browserCss, /\.action-dialog-error\s*\{/);
  assert.match(browserCss, /\.toast:is\(:popover-open,\s*\.show\)\s*\{/);
  assert.match(browserCss, /transition-behavior:\s*allow-discrete/);
  assert.match(questionCss, /\.q-item\.invalid\s*\{/);
  assert.match(questionCss, /\.img-lightbox-loading\.error\s*\{/);
  assert.equal(questionCss.includes('.img-lightbox[open]'), false);
  assert.equal(browserCss.includes('.quick-look-dialog[open]'), false);
  assert.equal(browserCss.includes('.action-dialog[open]'), false);
  assert.equal(/\.qcard\s*\{[^}]*border-left:\s*3px/.test(questionCss), false);
  assert.match(questionCss, /\.qcard\.settled\s*\{[^}]*border-top-color:\s*var\(--text-success\)/);
  assert.match(questionCss, /\.qcard\.receipt-warning\s*\{[^}]*border-top-color:\s*var\(--text-warning\)/);
  assert.match(questionCss, /\.qcard\.receipt-failed\s*\{[^}]*border-top-color:\s*var\(--text-danger\)/);
  assert.match(questionCss, /\.q-empty\.q-notice\.danger\s*\{[^}]*background:\s*var\(--bg-danger\)/);
  assert.match(browserCss, /@container\s+browser-app\s*\(max-width:\s*540px\)[\s\S]*\.batch-sep\s*\{[^}]*opacity:\s*0/);
  assert.match(themeCss, /@media\s*\(forced-colors:\s*active\)[\s\S]*outline-color:\s*Highlight/);
  assert.match(themeCss, /@media\s*\(forced-colors:\s*active\)[\s\S]*border-color:\s*ButtonBorder/);
  assert.match(themeCss, /@media\s*\(forced-colors:\s*active\)[\s\S]*\.actions,\s*\.row-actions\s*\{[^}]*background:\s*Canvas/);
  assert.match(browserCss, /\.inline-rename-input:disabled\s*\{[^}]*opacity:/);
  assert.match(browserCss, /@media\s*\(prefers-reduced-motion:\s*no-preference\)/);
  assert.match(
    themeCss,
    /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\*,\s*\*::before,\s*\*::after\s*\{[^}]*animation:\s*none\s*!important;[^}]*transition:\s*none\s*!important;/
  );
  assert.equal(browserCss.includes('prefers-reduced-motion: reduce'), false);
  assert.equal(inlineCss.includes('prefers-reduced-motion: reduce'), false);
  assert.equal(questionCss.includes('prefers-reduced-motion: reduce'), false);
  assert.match(inlineCss, /@media\s*\(forced-colors:\s*active\)[\s\S]*\.row\.selected,\s*\.row\.checked\s*\{[^}]*outline:\s*2px\s+solid\s+Highlight/);
  assert.match(questionCss, /@media\s*\(forced-colors:\s*active\)[\s\S]*\.q-opt\.selected\s*\{[^}]*outline:\s*2px\s+solid\s+Highlight/);
  assert.match(
    browserCss,
    /@container\s+browser-app\s*\(max-width:\s*380px\)[\s\S]*\.filter-row\s+\.select-sort\s*\{[^}]*max-width:\s*90px/
  );
  assert.equal(
    /@container\s+browser-app\s*\(max-width:\s*380px\)[\s\S]*^\s*\.select-sort\s*\{/m.test(browserCss),
    false
  );
  assert.match(browserCss, /\.prefs-bar\s+\.select-sort\s*\{[^}]*max-width:\s*100%/);
  assert.match(browserCss, /\.toast\s*\{[^}]*width:\s*max-content/);
  assert.match(browserCss, /\.toast\s*\{[^}]*max-width:\s*calc\(100vw - 24px\)/);
  assert.match(browserCss, /\.toast\s*\{[^}]*white-space:\s*normal/);
  assert.match(browserCss, /\.toast\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.equal(/\.toast\s*\{[^}]*white-space:\s*nowrap/.test(browserCss), false);
  assert.equal(browserCss.includes('.root-chip:disabled'), false);
  assert.equal(browserCss.includes(':not(:disabled):not(.invalid)'), false);
  assert.equal(/\.quick-look-dialog\s*\{[^}]*max-height:/.test(browserCss), false);
  assert.match(questionCss, /\.q-item\.invalid\s+\.q-input-box\s*\{[^}]*border-color:\s*var\(--text-danger\)/);
  assert.equal(questionCss.includes('.q-item.invalid .q-textarea'), false);

  // Guard against IACVT light-dark() shadow/length tokens across all UI stylesheets.
  for (const [name, css] of [
    ['theme.css', themeCss],
    ['inline.css', inlineCss],
    ['browser.css', browserCss],
    ['question.css', questionCss],
  ]) {
    for (const match of css.matchAll(/light-dark\(([^;{}]+)\)/g)) {
      const expr = match[1];
      assert.equal(/\binset\b|\b\d+px\b/i.test(expr), false, `${name} must not pass shadow/length into light-dark(): ${match[0]}`);
    }
  }
  assert.match(themeCss, /--surface-highlight-color:\s*light-dark\(/);
  assert.match(themeCss, /--surface-highlight:\s*inset 0 1px 0 var\(--surface-highlight-color\)/);
  assert.match(themeCss, /--bg-menu:\s*var\(--color-background-secondary,\s*light-dark\(/);
  assert.match(themeCss, /--input-bg:\s*var\(--color-background-primary,\s*light-dark\(/);
  assert.match(themeCss, /--surface-selected:\s*color-mix\(in oklab,\s*var\(--ring-primary\)/);
  assert.match(inlineCss, /\.status-filters\s*\{[^}]*max-width:\s*100%/);
  assert.equal(/\.status-filters\s*\{[^}]*flex-shrink:\s*0/.test(inlineCss), false);
  assert.equal(/\.row-check\s*\{[^}]*opacity:\s*0\.3\b/.test(inlineCss), false);
  assert.match(themeCss, /--row-bg-hover:\s*color-mix\(in oklab,/);
  assert.match(themeCss, /--row-bg-selected:\s*color-mix\(in oklab,/);
  assert.match(inlineCss, /\.row:hover\s*\{[^}]*var\(--row-bg-hover\)/);
  assert.equal(inlineCss.includes('.row.checked .actions'), false);
  assert.match(browserCss, /\.file-row:hover\s*\{[^}]*var\(--row-bg-hover\)/);
  assert.match(browserCss, /\.file-row\.selected\s*\{[^}]*var\(--row-bg-selected\)/);
  assert.match(browserCss, /\.list-container:not\(:has\(\.file-row\.selected\s*~\s*\.file-row\.selected\)\)\s+\.file-row\.selected\s+\.row-actions/);
  assert.match(
    browserCss,
    /@container\s+browser-app\s*\(width\s*<\s*660px\)[\s\S]*:where\(\.list-container:not\(:has\(\.file-row\.selected\s*~\s*\.file-row\.selected\)\)\)\s+\.file-row\.selected\s+\.file-meta/
  );
  assert.equal(browserCss.includes('.pill-btn:not(.primary):not(.danger-btn)'), false);
  assert.match(browserCss, /\.roots-bar\s*\{[^}]*scrollbar-width:\s*thin/);
  assert.match(browserCss, /\.breadcrumbs\s*\{[^}]*scrollbar-width:\s*thin/);
  assert.match(
    browserCss,
    /@media\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{\s*\.roots-bar\s*\{[^}]*scrollbar-width:\s*none[^}]*animation-timeline:\s*scroll\(self inline\)/
  );
  assert.match(
    browserCss,
    /@media\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{\s*\.breadcrumbs\s*\{[^}]*scrollbar-width:\s*none[^}]*animation-timeline:\s*scroll\(self inline\)/
  );
  assert.match(browserCss, /@container\s+browser-app\s*\(max-width:\s*420px\)[\s\S]*\.batch-bar\s+\.pill-btn\s*\{[^}]*min-block-size:\s*24px[^}]*--icon-start:\s*initial/);
  assert.match(themeCss, /\.ctx-menu\s*\{[^}]*max-width:\s*min\(276px,\s*calc\(100vw - 12px\)\)/);
  assert.match(themeCss, /\.ctx-item-main\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(questionCss, /\.q-prompt-row\s*\{[^}]*flex-wrap:\s*nowrap/);
  assert.match(questionCss, /\.q-opt-top\s*\{[^}]*flex-wrap:\s*nowrap/);
  assert.match(questionCss, /@container\s+question-card\s*\(max-width:\s*420px\)[\s\S]*\.ref-files-bar[\s\S]*flex-direction:\s*column;\s*flex-wrap:\s*nowrap/);
  assert.match(browserCss, /\.crumb-btn:focus-visible\s*\{[^}]*outline-offset:\s*-2px/);
  assert.match(browserCss, /\.select-sort\s*\{[^}]*transition:[\s\S]*?color\s+var\(--dur-fast\)\s+var\(--ease-out\)/);
  // Unified motion system tokens and top-layer/discrete transitions.
  assert.match(themeCss, /interpolate-size:\s*allow-keywords/);
  assert.match(themeCss, /--ease-out:\s*cubic-bezier\(/);
  assert.match(themeCss, /--ease-in-out:\s*cubic-bezier\(/);
  assert.match(themeCss, /--ease-spring:\s*linear\(/);
  assert.match(themeCss, /dialog\.win-modal\s*\{[^}]*transition-property:\s*opacity,\s*transform,\s*display,\s*overlay[^}]*transition-behavior:\s*allow-discrete/);
  assert.match(themeCss, /\.ctx-menu\s*\{[^}]*pointer-events:\s*none[^}]*transition-behavior:\s*allow-discrete/);
  assert.match(themeCss, /\.ctx-menu\.open\s*\{[^}]*pointer-events:\s*auto/);
  assert.match(themeCss, /(?:^|\n)\.is-copied\s*\{[^}]*--icon:\s*var\(--icon-check\)/);
  assert.match(browserCss, /\.loading-bar::after\s*\{[^}]*width:\s*100%[^}]*transform:\s*none/);
  assert.match(inlineCss, /\.filter-indicator\s*\{[^}]*top:\s*0;[^}]*left:\s*0;/);
  assert.match(inlineCss, /@media\s*\(forced-colors:\s*active\)[\s\S]*\.filter-indicator\s*\{[^}]*display:\s*none/);

  // Narrow-drawer height/scroll padding, wide column alignment, contrast & forced-colors contracts.
  assert.match(browserCss, /\.prefs-bar\.open\s*\{[^}]*max-height:\s*min\(220px,\s*40vh\)[^}]*scroll-padding-block:\s*4px/);
  assert.match(themeCss, /@container\s*\(min-width:\s*660px\)[\s\S]*\.actions,\s*\.row-actions\s*\{[^}]*min-width:\s*176px[^}]*justify-content:\s*flex-end/);
  assert.match(browserCss, /\.file-row\.selected\s+\.file-sub,\s*\.file-row\.selected\s+\.file-meta\s*\{[^}]*color:\s*var\(--text-secondary\)/);
  assert.match(inlineCss, /\.row\.is-deleted\s+\.name\s*\{[^}]*color:\s*var\(--text-secondary\)/);
  assert.equal(/\.row\.is-deleted\s+\.name\s*\{[^}]*opacity:/.test(inlineCss), false);
  assert.match(inlineCss, /\.row\.selected\s+\.sub,[\s\S]*\.row\.checked\s+\.size\s*\{[^}]*color:\s*var\(--text-secondary\)/);
  assert.match(questionCss, /\.ref-files-bar,\s*\.extra-files-bar\s*\{[^}]*scroll-padding-block:\s*4px/);
  assert.match(questionCss, /\.ref-files-label,\s*\.extra-files-label\s*\{[^}]*color:\s*var\(--text-secondary\)/);
  assert.match(questionCss, /\.q-footer-hint\s*\{[^}]*color:\s*var\(--text-secondary\)/);
  assert.match(questionCss, /\.qcard\[data-height-constrained\]\s+\.ref-files-bar,[\s\S]*max-height:\s*min\(120px,\s*28vh\)/);
  assert.match(
    questionCss,
    /\.qcard\[data-height-constrained\]:has\(\.ref-files-bar:not\(\.is-hidden\)\):has\(\.extra-files-bar:not\(\.is-hidden\)\)[\s\S]*max-height:\s*min\(96px,\s*18vh\)/
  );
  assert.match(questionCss, /\.qcard\[data-height-constrained\]\s+\.q-body\s*\{[^}]*min-height:\s*min\(88px,\s*28vh\)/);
  assert.match(questionCss, /@container\s+question-card\s*\(max-width:\s*420px\)[\s\S]*max-height:\s*min\(140px,\s*26vh\)/);
  assert.match(questionCss, /@container\s+question-card\s*\(max-width:\s*420px\)[\s\S]*max-height:\s*min\(96px,\s*16vh\)/);
  assert.match(questionCss, /\.q-body\s*\{[^}]*scroll-padding-block:\s*6px/);
  assert.equal(/\.q-textarea:focus-visible\s*\{/.test(questionCss), false);
  assert.match(inlineCss, /\.collapse-bar:focus-visible\s*\{[^}]*outline-offset:\s*-2px/);
  assert.match(browserCss, /\.root-chip:focus-visible\s*\{[^}]*outline-offset:\s*-2px/);
  assert.match(browserCss, /\.roots-bar\s*\{[^}]*scroll-padding-inline:\s*calc\(var\(--fade-size\)\s*\+\s*8px\)/);
  assert.match(browserCss, /\.breadcrumbs\s*\{[^}]*scroll-padding-inline:\s*calc\(var\(--fade-size\)\s*\+\s*8px\)/);
  assert.match(themeCss, /\.search-field-clear\s*\{[^}]*min-inline-size:\s*24px[^}]*min-block-size:\s*24px/);
  assert.match(themeCss, /\.win-modal-title\s*\{[^}]*margin:\s*0/);
  assert.match(themeCss, /\.status-bar\s*\{[^}]*padding:\s*0\s+var\(--card-pad-x,\s*14px\)/);
  assert.match(themeCss, /\.status-bar\.show\s*\{[^}]*padding:\s*6px\s+var\(--card-pad-x,\s*14px\)/);
  assert.match(inlineCss, /\.card\s*\{[^}]*--card-pad-x:\s*14px/);
  assert.match(questionCss, /\.qcard\s*\{[^}]*--card-pad-x:\s*16px/);
  const inlineTpl = fs.readFileSync(path.join(PLUGIN_ROOT, 'ui/inline/template.html'), 'utf8');
  const questionTpl = fs.readFileSync(path.join(PLUGIN_ROOT, 'ui/question/template.html'), 'utf8');
  const browserTpl = fs.readFileSync(path.join(PLUGIN_ROOT, 'ui/browser/template.html'), 'utf8');
  assert.match(inlineTpl, /<h1 class="title" id="title">/);
  assert.match(inlineTpl, /<div class="list" id="list" role="region" aria-labelledby="title" tabindex="0">/);
  assert.match(questionTpl, /<h1 class="q-title" id="q-title">/);
  assert.match(questionTpl, /<h1 class="img-lightbox-title win-modal-title" id="img-lightbox-title">/);
  assert.match(browserTpl, /<h1 class="ql-title win-modal-title" id="ql-title">/);
  assert.match(browserTpl, /<h1 class="action-dialog-title win-modal-title" id="action-dialog-title">/);
  assert.match(questionCss, /@media\s*\(forced-colors:\s*active\)[\s\S]*\.q-empty\.q-notice,\s*\.q-empty\.q-notice\.danger\s*\{[^}]*--icon-style-color:\s*CanvasText/);
  assert.match(themeCss, /\.ctx-sep\s*\{[^}]*height:\s*0;[^}]*border-top:\s*1px\s+solid\s+var\(--border-secondary\)/);
  assert.equal(/\.ctx-sep\s*\{[^}]*background:/.test(themeCss), false);
  assert.match(themeCss, /@media\s*\(forced-colors:\s*active\)[\s\S]*\.ctx-sep\s*\{[^}]*border-top-color:\s*CanvasText/);
  assert.match(themeCss, /@media\s*\(prefers-contrast:\s*more\)[\s\S]*--border-primary:\s*light-dark\(rgba\(15,\s*23,\s*42,\s*0\.50\)/);

  const qScripts = ['ui/question/state.js', 'ui/question/render.js', 'ui/question/events.js']
    .map((rel) => fs.readFileSync(path.join(PLUGIN_ROOT, rel), 'utf8'))
    .join('\n');
  assert.equal(qScripts.includes('[data-qid="'), false, 'question UI must use findQuestionBlock() instead of unescaped [data-qid="..."] selectors');

  // Inline .actions focus narrowing + wide static column + 8 overflow-wrap containers + FOUC guard + question helper dedup.
  assert.equal(inlineCss.includes('.row:focus-within .actions'), false);
  assert.match(inlineCss, /\.row\s+\.actions:focus-within\s*\{/);
  assert.match(
    inlineCss,
    /@container\s+inline-card\s*\(width\s*<\s*660px\)[\s\S]*\.row:has\(\.actions:focus-within\)\s+\.mtime/
  );
  assert.match(
    themeCss,
    /@container\s*\(min-width:\s*660px\)[\s\S]*\.actions,\s*\.row-actions\s*\{[^}]*position:\s*static/
  );
  assert.match(themeCss, /\.status-bar\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(questionCss, /\.q-subtitle\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(questionCss, /\.q-opt-hint\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(questionCss, /\.q-receipt-q\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(questionCss, /\.q-empty\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(inlineCss, /\.empty\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(browserCss, /\.empty-state\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(browserCss, /\.action-dialog-list\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(themeCss, /html:not\(\[data-host-ready\]\)\s*\{[^}]*background:\s*transparent/);
  assert.match(themeCss, /html:not\(\[data-host-ready\]\)\s+body\s*\{[^}]*opacity:\s*0/);
  const qRender = fs.readFileSync(path.join(PLUGIN_ROOT, 'ui/question/render.js'), 'utf8');
  assert.equal((qRender.match(/（其他补充说明）/g) || []).length, 1, 'question custom input box should be built via single helper');

  // Reduced-motion .is-copied unified rule, modal exit layout, status-bar opacity-only transition,
  // batch-bar exit state, narrow prefs-bar drawer padding, wide row-actions reset, and dead CSS cleanups.
  assert.match(themeCss, /dialog\.win-modal\s*\{[^}]*flex-direction:\s*column/);
  assert.equal(/dialog\.win-modal\[open\]\s*\{[^}]*flex-direction:\s*column/.test(themeCss), false);
  assert.match(themeCss, /\.status-bar\s*\{[^}]*transition:\s*opacity\s+var\(--dur-fast\)\s+var\(--ease-out\)/);
  assert.equal(/\.status-bar\s*\{[^}]*transition:[^;]*(?:height|padding-block|border-top-width)/.test(themeCss), false);
  assert.match(themeCss, /@keyframes\s+uiCopiedHold\s*\{\s*0%,\s*78%\s*\{[^}]*color:\s*var\(--text-success\)/);
  assert.equal(/(?:^|\n)\.is-copied\s*\{[^}]*background:\s*var\(--bg-success\)/.test(themeCss), false);
  assert.match(themeCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.is-copied,\s*\.is-copied:hover:not\(:disabled\)\s*\{[^}]*background:\s*var\(--bg-success\)\s*!important/);
  assert.equal(themeCss.includes(':is(.mini-btn, .hdr-btn, .hdr-btn.subtle-fill).is-copied'), false);
  assert.equal(browserCss.includes(':is(.icon-btn, .pill-btn, .pill-btn.primary).is-copied'), false);
  assert.match(browserCss, /\.batch-bar\s*\{[^}]*opacity:\s*0;[^}]*pointer-events:\s*none;/);
  assert.match(browserCss, /\.batch-bar\.is-open\s*\{[^}]*opacity:\s*1;[^}]*pointer-events:\s*auto;/);
  assert.match(browserCss, /@starting-style\s*\{\s*\.batch-bar\.is-open\s*\{\s*opacity:\s*0;/);
  assert.match(browserCss, /@container\s+browser-app\s*\(max-width:\s*420px\)[\s\S]*\.batch-bar\s+\.pill-btn\.is-copied\s*\{[^}]*--icon-start:\s*var\(--icon-check\)/);
  assert.match(browserCss, /\.prefs-bar\s*\{[^}]*--prefs-pad-x:\s*14px;[^}]*--prefs-pad-y:\s*8px;[^}]*padding:\s*0\s+var\(--prefs-pad-x\)/);
  assert.match(browserCss, /@container\s+browser-app\s*\(max-width:\s*380px\)[\s\S]*\.prefs-bar\s*\{[^}]*--prefs-pad-y:\s*6px/);
  assert.equal(/@container\s+browser-app\s*\(max-width:\s*380px\)[\s\S]*\.prefs-bar\s*\{[^}]*padding:\s*6px\s+10px/.test(browserCss), false);
  assert.match(themeCss, /@container\s*\(min-width:\s*660px\)[\s\S]*\.actions,\s*\.row-actions\s*\{[^}]*right:\s*auto;[\s\S]*transform:\s*none/);
  assert.equal(browserCss.includes('#2c313d'), false, 'browser active tab surface must derive from host tokens rather than hardcoded #2c313d');
  assert.match(browserCss, /\.tabs-indicator\s*\{[^}]*color-mix\(in oklab,\s*var\(--bg-secondary\)/);
  assert.equal(themeCss.includes('[data-icon="check"]'), false);
  assert.equal(themeCss.includes('[data-icon-start="check"]'), false);
  assert.equal(themeCss.includes('[data-icon-start="chevron-d"]'), false);
  assert.match(themeCss, /--icon-check:\s*url\(/);
  assert.match(themeCss, /--icon-chevron-d:\s*url\(/);
  assert.equal((questionCss.match(/border-top:\s*2px\s+solid\s+transparent/g) || []).length, 1);
  assert.equal(inlineCss.includes('box-shadow: inset 0 -2px 0 Highlight'), false);

  // Shared row-actions/empty-actions dedup, browser forced-colors indicator/loading-bar, and prefs-bar overflow-y step timing.
  assert.match(themeCss, /\.empty-actions\s*\{[^}]*display:\s*flex/);
  assert.equal(inlineCss.includes('.empty-actions'), false);
  assert.equal(browserCss.includes('.empty-actions'), false);
  assert.equal(browserCss.includes('--row-action-bg'), false);
  assert.match(browserCss, /@media\s*\(forced-colors:\s*active\)[\s\S]*\.tabs-indicator\s*\{[^}]*display:\s*none/);
  assert.match(browserCss, /@media\s*\(forced-colors:\s*active\)[\s\S]*\.loading-bar::after\s*\{[^}]*border-top:\s*2px\s+solid\s+Highlight/);
  assert.match(browserCss, /\.prefs-bar\s*\{[^}]*transition-property:[^;]*overflow-y[^;]*;[^}]*step-start/);
  assert.match(browserCss, /\.prefs-bar\.open\s*\{[^}]*step-end/);

  // Explicit label[for] bindings in browser #prefs-bar and text-correction opt-out on identifier/path/filter inputs.
  for (const id of ['chk-hidden', 'sel-folder-dbl', 'sel-terminal-app', 'sel-wt-mode', 'chk-internal']) {
    assert.match(browserTpl, new RegExp(`<label\\b[^>]*\\bfor="${id}"[^>]*>`), `prefs-bar label must explicitly target #${id}`);
  }
  for (const [tpl, id] of [
    [browserTpl, 'path-input'],
    [browserTpl, 'search-input'],
    [browserTpl, 'action-dialog-input'],
    [inlineTpl, 'filter-input'],
  ]) {
    const tag = tpl.match(new RegExp(`<input\\b[^>]*\\bid="${id}"[^>]*>`))?.[0] || '';
    assert.ok(tag, `expected input #${id}`);
    assert.match(tag, /\bautocomplete="off"/);
    assert.match(tag, /\bautocorrect="off"/);
    assert.match(tag, /\bautocapitalize="none"/);
    assert.match(tag, /\bspellcheck="false"/);
  }
  assert.equal(qRender.includes("spellcheck"), false, 'free-text question textarea must preserve browser spellcheck defaults');

  // Constrained-height 340px layout fixes + CSS dedup & browser-only animation ownership.
  assert.match(questionCss, /\.qcard\[data-height-constrained\]\s+\.q-subtitle\s*\{[^}]*flex-shrink:\s*1[^}]*overflow-y:\s*auto/);
  assert.match(questionCss, /\.qcard\[data-height-constrained\]\s+\.ref-files-bar,[\s\S]*flex-shrink:\s*1;/);
  assert.match(browserCss, /\.prefs-bar\.open\s*\{[^}]*flex-shrink:\s*1;[^}]*min-height:\s*36px/);
  assert.match(browserCss, /\.app:has\(\.batch-bar\.is-open\)\s+\.prefs-bar\.open\s*\{[^}]*max-height:\s*min\(120px,\s*22vh\)/);
  assert.match(themeCss, /(?:^|\n)\.flash\s*\{[^}]*animation:\s*flashOk/);
  assert.equal(inlineCss.includes('.row.flash'), false);
  assert.equal(questionCss.includes('.file-chip.flash'), false);
  assert.equal(browserCss.includes('.file-row.flash'), false);
  assert.equal(themeCss.includes('uiShakeX'), false);
  assert.equal(themeCss.includes('.ui-shake'), false);
  assert.equal(themeCss.includes('uiStarPop'), false);
  assert.equal(themeCss.includes('uiProgressSlide'), false);
  assert.match(themeCss, /\.mini-btn:disabled,\s*\.hdr-btn:disabled\s*\{[^}]*cursor:\s*not-allowed/);
  assert.match(browserCss, /@keyframes\s+uiStarPop\b/);
  assert.match(browserCss, /@keyframes\s+uiProgressSlide\b/);
  assert.match(browserCss, /\.ui-star-pop::before\s*\{[^}]*animation:\s*uiStarPop/);

  // Browser first-row action Tab reachability without breaking theme.css base visibility contract.
  assert.match(
    browserCss,
    /\.list-container:not\(:has\(\.file-row\.selected\s*~\s*\.file-row\.selected\)\)\s+\.row-actions:has\(button\[tabindex="0"\]\)\s*\{[^}]*visibility:\s*visible/
  );

  // Every data-icon / data-icon-start referenced in UI templates & scripts must be mapped in theme.css to a defined token.
  const definedIconTokens = new Set([...rootBlock.matchAll(/(--icon-[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
  const mappedDataIcons = new Map(
    [...themeCss.matchAll(/\[data-icon="([a-z0-9-]+)"\]\s*\{\s*--icon:\s*var\((--icon-[a-z0-9-]+)\);?\s*\}/g)].map(
      (m) => [m[1], m[2]]
    )
  );
  const mappedDataIconStarts = new Map(
    [...themeCss.matchAll(/\[data-icon-start="([a-z0-9-]+)"\]\s*\{\s*--icon-start:\s*var\((--icon-[a-z0-9-]+)\);?\s*\}/g)].map(
      (m) => [m[1], m[2]]
    )
  );
  for (const [name, token] of mappedDataIcons) {
    assert.ok(definedIconTokens.has(token), `[data-icon="${name}"] references undefined token ${token}`);
  }
  for (const [name, token] of mappedDataIconStarts) {
    assert.ok(definedIconTokens.has(token), `[data-icon-start="${name}"] references undefined token ${token}`);
  }
  const usedIcons = new Set();
  const usedIconStarts = new Set();
  const uiDir = path.join(PLUGIN_ROOT, 'ui');
  for (const sub of ['shared', 'inline', 'browser', 'question']) {
    const dirPath = path.join(uiDir, sub);
    for (const ent of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (!ent.isFile() || (!ent.name.endsWith('.html') && !ent.name.endsWith('.js'))) continue;
      const src = fs.readFileSync(path.join(dirPath, ent.name), 'utf8');
      for (const m of src.matchAll(/\bdata-icon="([a-z0-9-]+)"/g)) usedIcons.add(m[1]);
      for (const m of src.matchAll(/\bdata-icon-start="([a-z0-9-]+)"/g)) usedIconStarts.add(m[1]);
      for (const m of src.matchAll(/\bdataset\.icon\s*=\s*([^;\n]+)/g)) {
        for (const lit of m[1].matchAll(/'([a-z0-9-]+)'/g)) usedIcons.add(lit[1]);
      }
      for (const m of src.matchAll(/\bdataset\.iconStart\s*=\s*([^;\n]+)/g)) {
        for (const lit of m[1].matchAll(/'([a-z0-9-]+)'/g)) usedIconStarts.add(lit[1]);
      }
      for (const m of src.matchAll(/\bicon:\s*([^,\n}]+)/g)) {
        for (const lit of m[1].matchAll(/'([a-z0-9-]+)'/g)) usedIcons.add(lit[1]);
      }
    }
  }
  const actionsJs = fs.readFileSync(path.join(PLUGIN_ROOT, 'ui', 'shared', 'actions.js'), 'utf8');
  const getIconBody = actionsJs.match(/function getIconName\([\s\S]*?\n\}/)?.[0] || '';
  for (const m of getIconBody.matchAll(/return\s+'([a-z0-9-]+)'/g)) usedIcons.add(m[1]);
  assert.ok(usedIcons.has('clip') && usedIcons.has('cut') && usedIcons.has('select-all'));
  for (const name of usedIcons) {
    assert.ok(mappedDataIcons.has(name), `missing [data-icon="${name}"] mapping in ui/shared/theme.css`);
  }
  for (const name of usedIconStarts) {
    assert.ok(mappedDataIconStarts.has(name), `missing [data-icon-start="${name}"] mapping in ui/shared/theme.css`);
  }
});
