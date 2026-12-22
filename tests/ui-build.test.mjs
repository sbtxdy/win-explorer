import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  TARGETS,
  assembleHtml,
  buildAll,
  extractTemplateIds,
  getSyncedVersion,
  minifyCss,
  minifyHtmlTemplate,
  minifyJs,
  validateAppToolCalls,
  validateDomIds,
  validateSharedExports,
  validateUiSourceCoverage,
} from '../scripts/build-ui.mjs';
import { PLUGIN_ROOT, readPluginVersion } from '../server/paths.mjs';
import { createPageSandbox } from './helpers/dom-sandbox.mjs';
import { useTempDir } from './helpers/fixtures.mjs';
import { emitToolResult, flush, reply } from './helpers/ui-host.mjs';

function walkJsFiles(dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkJsFiles(full));
    else if (ent.isFile() && ent.name.endsWith('.js')) out.push(full);
  }
  return out;
}

test('dist HTML artifacts match ui/ sources, carry generated banner and synced version, and UI uses no emoji icons', () => {
  const results = buildAll({ checkOnly: true });
  assert.equal(results.length, 4);

  const version = getSyncedVersion();
  assert.equal(version, readPluginVersion());

  const inlineHtml = fs.readFileSync(path.join(PLUGIN_ROOT, 'dist', 'inline.html'), 'utf8');
  const appHtml = fs.readFileSync(path.join(PLUGIN_ROOT, 'dist', 'app.html'), 'utf8');
  const questionHtml = fs.readFileSync(path.join(PLUGIN_ROOT, 'dist', 'question.html'), 'utf8');
  const cardHtml = fs.readFileSync(path.join(PLUGIN_ROOT, 'dist', 'card.html'), 'utf8');

  assert.ok(inlineHtml.includes('GENERATED FILE: DO NOT EDIT'));
  assert.ok(appHtml.includes('GENERATED FILE: DO NOT EDIT'));
  assert.ok(questionHtml.includes('GENERATED FILE: DO NOT EDIT'));
  assert.ok(cardHtml.includes('GENERATED FILE: DO NOT EDIT'));
  assert.ok(inlineHtml.includes(`appVersion: '${version}'`));
  assert.ok(appHtml.includes(`appVersion: '${version}'`));
  assert.ok(questionHtml.includes(`appVersion: '${version}'`));
  assert.ok(cardHtml.includes(`appVersion: '${version}'`));


  const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
  for (const rel of [
    'ui/inline/template.html',
    'ui/inline/render.js',
    'ui/question/template.html',
    'ui/question/render.js',
    'ui/browser/template.html',
    'ui/browser/render.js',
    'ui/card/template.html',
    'ui/card/expr.js',
    'ui/card/blocks.js',
    'ui/card/card.js',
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

test('dist/inline.html and dist/question.html keep browser-only Quick Look previewers isolated in dist/app.html and removed heavy engines stay absent', () => {
  const browserOnlyMarkers = [
    'prepare_html_preview',
    'ql-html-wrap',
    'ql-md-view',
    'runQuickLookToolCall',
  ];
  const removedPreviewMarkers = [
    'inspect_pdf_file',
    'render_pdf_page',
    'ql-pdf-view',
    'inspect_sqlite_file',
    'ql-sqlite-',
    'list_archive_entries',
    'read_archive_entry',
    'ql-archive-view',
    'prepare_media_stream',
    'revoke_media_stream',
    'ql-media-wrap',
  ];
  const bundles = {
    'app.html': fs.readFileSync(path.join(PLUGIN_ROOT, 'dist', 'app.html'), 'utf8'),
    'inline.html': fs.readFileSync(path.join(PLUGIN_ROOT, 'dist', 'inline.html'), 'utf8'),
    'question.html': fs.readFileSync(path.join(PLUGIN_ROOT, 'dist', 'question.html'), 'utf8'),
  };
  for (const marker of browserOnlyMarkers) {
    assert.ok(bundles['app.html'].includes(marker), `dist/app.html should include ${marker}`);
  }
  for (const bundle of ['inline.html', 'question.html']) {
    for (const marker of browserOnlyMarkers) {
      assert.equal(bundles[bundle].includes(marker), false, `dist/${bundle} must not bundle ${marker}`);
    }
  }
  for (const [bundle, html] of Object.entries(bundles)) {
    for (const marker of removedPreviewMarkers) {
      assert.equal(html.includes(marker), false, `dist/${bundle} must not include removed preview marker ${marker}`);
    }
  }

  // Zoom-pan assets must be bundled only into browser (app.html) and question.html, never inline.html.
  for (const marker of ['WinExplorerZoomPan', 'attachZoomPanSurface', 'zoom-hud', 'zoom-pan-viewport']) {
    assert.equal(bundles['inline.html'].includes(marker), false, `dist/inline.html must not bundle ${marker}`);
  }
  assert.ok(bundles['app.html'].includes('WinExplorerZoomPan'), 'dist/app.html should include WinExplorerZoomPan');
  assert.ok(bundles['question.html'].includes('WinExplorerZoomPan'), 'dist/question.html should include WinExplorerZoomPan');

  // Legacy attributes, prefixes, and deleted motion hooks must stay absent across all built dist/*.html artifacts.
  const forbiddenGlobalMarkers = [
    'autocorrect',
    'autocapitalize',
    '-webkit-backdrop-filter',
    'motion-ghost',
    'data-pressed',
  ];
  for (const [bundle, html] of Object.entries(bundles)) {
    for (const marker of forbiddenGlobalMarkers) {
      assert.equal(html.includes(marker), false, `dist/${bundle} must not contain removed marker ${marker}`);
    }
  }
});

test('all 3 built dist/*.html artifacts smoke-boot and handle tool-result cleanly in strict DOM sandbox', async () => {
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
    reply(env, initMsg.id, { hostCapabilities: { message: {}, updateModelContext: {} }, hostContext: { theme: 'light' } });
    await flush();
    emitToolResult(env, payloads[target.name]);
    await flush();
    assert.ok(
      env.posted.some((m) => m.method === 'ui/notifications/size-changed'),
      `${target.outPath} should report size after init/tool-result`
    );
  }
});

test('theme tokens meet WCAG contrast, avoid IACVT light-dark() values, and templates keep a11y and icon contracts', () => {
  const themeCss = fs.readFileSync(path.join(PLUGIN_ROOT, 'ui', 'shared', 'theme.css'), 'utf8');
  const zoomPanCss = fs.readFileSync(path.join(PLUGIN_ROOT, 'ui', 'shared', 'zoom-pan.css'), 'utf8');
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

  // Guard against IACVT light-dark() shadow/length tokens across all UI stylesheets.
  for (const [name, css] of [
    ['theme.css', themeCss],
    ['zoom-pan.css', zoomPanCss],
    ['inline.css', inlineCss],
    ['browser.css', browserCss],
    ['question.css', questionCss],
  ]) {
    for (const match of css.matchAll(/light-dark\(([^;{}]+)\)/g)) {
      const expr = match[1];
      assert.equal(/\binset\b|\b\d+px\b/i.test(expr), false, `${name} must not pass shadow/length into light-dark(): ${match[0]}`);
    }
    // Root html/:root must stay at browser default (1rem = 16px) so rem-based --fs-* tokens never compound-shrink.
    for (const match of css.matchAll(/(^|[}\s,])(?:html|:root)(?:\[[^\]]*\])?(?:\s*,\s*body)?\s*\{([^}]*)\}/gm)) {
      assert.equal(
        /\bfont-size\s*:/i.test(match[2]),
        false,
        `${name} must not set font-size on html/:root (breaks rem --fs-* scale)`
      );
    }
  }
  const remScale = ['--fs-title', '--fs-heading', '--fs-body', '--fs-sub', '--fs-caption', '--fs-micro'].map((token) => {
    const val = parseFloat(rootBlock.match(new RegExp(`${token}:\\s*([0-9.]+)rem;`))?.[1] || 'NaN');
    assert.ok(Number.isFinite(val), `missing rem typography token ${token}`);
    return val;
  });
  for (let i = 1; i < remScale.length; i += 1) {
    assert.ok(remScale[i - 1] > remScale[i], `typography scale must be strictly descending: ${remScale.join(' > ')}`);
  }
  assert.ok(remScale[2] >= 0.8125 && remScale[5] >= 0.6875, `typography scale too small (rem): ${remScale.join(', ')}`);
  assert.match(themeCss, /(^|\n)body\s*\{[^}]*font-size:\s*var\(--fs-body\);/);
  const inlineTpl = fs.readFileSync(path.join(PLUGIN_ROOT, 'ui/inline/template.html'), 'utf8');
  const questionTpl = fs.readFileSync(path.join(PLUGIN_ROOT, 'ui/question/template.html'), 'utf8');
  const browserTpl = fs.readFileSync(path.join(PLUGIN_ROOT, 'ui/browser/template.html'), 'utf8');
  assert.match(inlineTpl, /<h1 class="title" id="title">/);
  assert.match(inlineTpl, /<div class="list" id="list" role="region" aria-labelledby="title" tabindex="0">/);
  assert.match(questionTpl, /<h1 class="q-title" id="q-title">/);
  assert.match(questionTpl, /<h1 class="img-lightbox-title win-modal-title" id="img-lightbox-title">/);
  assert.match(browserTpl, /<h1 class="ql-title win-modal-title" id="ql-title">/);
  assert.match(browserTpl, /<h1 class="action-dialog-title win-modal-title" id="action-dialog-title">/);
  for (const id of [
    'browser-workspace',
    'preview-splitter',
    'preview-pane',
    'preview-pane-empty',
    'ql-surface',
    'btn-toggle-preview-pane',
    'btn-view-mode',
    'btn-batch-chat',
  ]) {
    assert.match(browserTpl, new RegExp(`\\bid="${id}"`), `browser template must declare #${id}`);
  }
  const qScripts = ['ui/question/state.js', 'ui/question/render.js', 'ui/question/events.js']
    .map((rel) => fs.readFileSync(path.join(PLUGIN_ROOT, rel), 'utf8'))
    .join('\n');
  assert.equal(qScripts.includes('[data-qid="'), false, 'question UI must use findQuestionBlock() instead of unescaped [data-qid="..."] selectors');
  const qRender = fs.readFileSync(path.join(PLUGIN_ROOT, 'ui/question/render.js'), 'utf8');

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
    assert.match(tag, /\bspellcheck="false"/);
  }
  assert.equal(qRender.includes("spellcheck"), false, 'free-text question textarea must preserve browser spellcheck defaults');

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
  assert.ok(usedIcons.has('pane') && usedIcons.has('grid') && usedIcons.has('list'));
  assert.ok(usedIconStarts.has('chat') && usedIconStarts.has('wrap'));
  for (const name of usedIcons) {
    assert.ok(mappedDataIcons.has(name), `missing [data-icon="${name}"] mapping in ui/shared/theme.css`);
  }
  for (const name of usedIconStarts) {
    assert.ok(mappedDataIconStarts.has(name), `missing [data-icon-start="${name}"] mapping in ui/shared/theme.css`);
  }

  // Visual Token, Hit-Target, High-Contrast & Liquid Glass Layering Guardrails
  const targetMinPx = parseFloat(rootBlock.match(/--target-min:\s*([0-9.]+)px;/)?.[1] || 'NaN');
  assert.ok(targetMinPx >= 28, `desktop --target-min (${targetMinPx}px) must be >= 28px`);
  const coarseBlock = themeCss.match(/@media\s*\(pointer:\s*coarse\)\s*\{\s*:root\s*\{([\s\S]*?)\}/)?.[1] || '';
  const coarseTargetPx = parseFloat(coarseBlock.match(/--target-min:\s*([0-9.]+)px;/)?.[1] || 'NaN');
  const coarseCtrlSmPx = parseFloat(coarseBlock.match(/--ctrl-min-h-sm:\s*([0-9.]+)px;/)?.[1] || 'NaN');
  assert.ok(coarseTargetPx >= 44 && coarseCtrlSmPx >= 44, `coarse pointer hit targets must be >= 44px`);

  const borderControlStrong = parseColorToken('--border-control-strong');
  const primarySolidHover = parseColorToken('--bg-primary-solid-hover');
  assert.ok(borderControlStrong && primarySolidHover);
  for (const mode of ['light', 'dark']) {
    assert.ok(
      contrastRatio(borderControlStrong[mode], bgPrimary[mode]) >= 3.0,
      `${mode} --border-control-strong vs --bg-primary must be >= 3.0:1`
    );
    assert.ok(
      contrastRatio(borderControlStrong[mode], bgSecondary[mode]) >= 3.0,
      `${mode} --border-control-strong vs --bg-secondary must be >= 3.0:1`
    );
    assert.ok(
      contrastRatio(primarySolidHover[mode], '#ffffff') >= 4.5,
      `${mode} --bg-primary-solid-hover vs #ffffff must be >= 4.5:1`
    );
  }
  assert.ok(
    luminance(primarySolidHover.dark) > luminance(primarySolid.dark),
    `dark --bg-primary-solid-hover (${primarySolidHover.dark}) must lighten vs --bg-primary-solid (${primarySolid.dark})`
  );

  const hcBlock = themeCss.match(/@media\s*\(prefers-contrast:\s*more\)\s*\{\s*:root\s*\{([\s\S]*?)\}/)?.[1] || '';
  const parseHcToken = (name) => {
    const line = hcBlock.match(new RegExp(`${name}:\\s*([^;]+);`))?.[1] || '';
    const pair = line.match(/light-dark\(\s*(#[0-9a-fA-F]{6})\s*,\s*(#[0-9a-fA-F]{6})\s*\)/);
    return pair ? { light: pair[1], dark: pair[2] } : null;
  };
  const hcPrim = parseHcToken('--text-primary');
  const hcSec = parseHcToken('--text-secondary');
  const hcTert = parseHcToken('--text-tertiary');
  const hcThumb = parseHcToken('--scrollbar-thumb');
  const syntaxKw = parseColorToken('--text-syntax-keyword');
  assert.ok(hcPrim && hcSec && hcTert && hcThumb, 'prefers-contrast: more must define AAA text and scrollbar hierarchy');
  assert.ok(syntaxKw, '--text-syntax-keyword token must be defined');
  for (const mode of ['light', 'dark']) {
    const pRatio = contrastRatio(hcPrim[mode], bgPrimary[mode]);
    const sRatio = contrastRatio(hcSec[mode], bgPrimary[mode]);
    const tRatio = contrastRatio(hcTert[mode], bgSecondary[mode]);
    assert.ok(pRatio > sRatio && sRatio > tRatio, `${mode} prefers-contrast: more hierarchy inverted`);
    assert.ok(tRatio >= 7.0, `${mode} prefers-contrast: more --text-tertiary vs --bg-secondary (${tRatio.toFixed(2)}) < 7.0:1`);
    assert.ok(
      contrastRatio(hcThumb[mode], bgSecondary[mode]) >= 7.0,
      `${mode} prefers-contrast: more --scrollbar-thumb vs --bg-secondary < 7.0:1`
    );
    assert.ok(
      contrastRatio(syntaxKw[mode], bgPrimary[mode]) >= 4.5,
      `${mode} --text-syntax-keyword vs --bg-primary < 4.5:1`
    );
  }

  for (const [name, css] of [
    ['theme.css', themeCss],
    ['zoom-pan.css', zoomPanCss],
    ['inline.css', inlineCss],
    ['browser.css', browserCss],
    ['question.css', questionCss],
  ]) {
    const cleaned = css
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/:root\s*\{[\s\S]*?\n\}/g, '')
      .replace(/@media\s*\((?:prefers-contrast:\s*more|prefers-reduced-transparency:\s*reduce)\)\s*\{\s*:root\s*\{[\s\S]*?\n  \}/g, '');
    assert.equal(
      /#[0-9a-fA-F]{3,8}\b|%23[0-9a-fA-F]{3,6}/.test(cleaned),
      false,
      `${name} must not hardcode hex colors outside :root / accessibility token overrides`
    );
  }

  const qFooterBlock = questionCss.match(/\.q-footer\s*\{([^}]*)\}/)?.[1] || '';
  assert.equal(/backdrop-filter\s*:/.test(qFooterBlock), false, '.q-footer is a non-floating sibling and must not use backdrop-filter');
  for (const [label, css, sel] of [
    ['.diff-ln', inlineCss, /\.diff-ln\s*\{([^}]*)\}/],
    ['#hint-text', browserCss, /#hint-text\s*\{([^}]*)\}/],
    ['.root-chip.active .root-badge', browserCss, /\.root-chip\.active\s+\.root-badge\s*\{([^}]*)\}/],
    ['.ql-code-line::before', browserCss, /\.ql-code-line::before\s*\{([^}]*)\}/],
  ]) {
    const body = css.match(sel)?.[1] || '';
    assert.equal(/\bopacity\s*:\s*0\.[0-8]/.test(body), false, `${label} must not reduce contrast via opacity`);
  }

  // Step 2 visual & IA regression guards: no scattered color-mix outside :root, valid hit targets, contrast-safe word diffs, zero duplicate OCR rules.
  for (const [name, css] of [
    ['inline.css', inlineCss],
    ['browser.css', browserCss],
    ['question.css', questionCss],
  ]) {
    assert.equal(/\bcolor-mix\(/.test(css), false, `${name} must use semantic :root tokens instead of inline color-mix()`);
  }
  assert.equal(/var\(--fw-normal\)/.test(browserCss), false, 'browser.css must not reference undefined --fw-normal');
  const pinRule = browserCss.match(/\.artifact-group-pin\s*\{([^}]*)\}/)?.[1] || '';
  assert.equal(/\b(?:width|height)\s*:\s*(?:1\d|2[0-7])px\b/.test(pinRule), false, '.artifact-group-pin must not shrink hit target below 28px');
  const wordDiffRule = inlineCss.match(/\.diff-word-add\s*,\s*\.diff-word-del\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(wordDiffRule, /color\s*:\s*var\(--text-primary\)/, 'word-level diff marks must use --text-primary for AA/AAA contrast');
  const ocrPanelMatches = questionCss.match(/\.img-lightbox-ocr-panel\s*\{/g) || [];
  assert.equal(ocrPanelMatches.length, 1, 'question.css must not duplicate .img-lightbox-ocr-panel rules');
  assert.equal(/--ls-body:\s*0(?:em)?;/.test(rootBlock), true, 'body letter-spacing must stay natural (0em)');

  // Step 2 audit follow-up guards: prevent cascade overrides on page a11y rules, keep menu item specificity above .hdr-btn, bridge host solid hover tokens, and align Question shortcut card.
  const themeA11yTail = themeCss.slice(themeCss.indexOf('@media (prefers-reduced-transparency: reduce)'));
  for (const leakedSel of ['.pill-btn', '.icon-btn', '.root-chip', '.filter-chip', '.q-btn', '.q-nav-pill', '.file-chip', '.list-container.is-grid-view .row-actions']) {
    assert.equal(
      themeA11yTail.includes(leakedSel),
      false,
      `theme.css a11y media blocks must not target page-owned "${leakedSel}" (later page CSS overrides equal-specificity rules)`
    );
  }
  for (const [name, css] of [
    ['browser.css', browserCss],
    ['inline.css', inlineCss],
    ['question.css', questionCss],
  ]) {
    assert.match(css, /@media\s*\(prefers-contrast:\s*more\)/, `${name} must declare its own prefers-contrast: more overrides`);
  }
  assert.match(
    themeCss,
    /:is\(\.inline-more-menu\s+\.more-menu-item,\s*\.batch-more-menu\s+\.batch-menu-item\):hover/,
    'popover menu item hover rule must use :is() so .hdr-btn:hover cannot override it'
  );
  assert.match(
    rootBlock,
    /--bg-primary-solid-hover:\s*var\(--color-accent-solid-hover,\s*var\(--_accent-hover-derived,/,
    '--bg-primary-solid-hover must bridge host --color-accent-solid overrides'
  );
  const qShortcutKv = questionCss.match(/\.file-ql-shortcut-kv\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(qShortcutKv, /background:\s*var\(--bg-secondary\)/, 'Question shortcut kv card must match Browser grouped surface');
});

test('build-ui enforces single-pass substitution, closing-tag guards, comment stripping, optional-chain exports, Quick Look tool calls, synced pkg version, and dist cleanup', (t) => {
  // 1) extractTemplateIds ignores IDs inside HTML comments.
  const ids = extractTemplateIds('<!-- <div id="commented-only"></div> --><div id="real-id"></div>');
  assert.equal(ids.has('real-id'), true);
  assert.equal(ids.has('commented-only'), false);
  assert.throws(
    () => validateDomIds(
      '<!-- <div id="commented-only"></div> --><div id="real-id"></div>',
      [{ relPath: 'ui/test.js', code: "document.getElementById('commented-only');" }],
      'ui/test.html'
    ),
    /missing DOM id "#commented-only"/
  );

  // 2) validateSharedExports catches optional-chained calls to non-exported members.
  const shared = [{ relPath: 'ui/shared/foo.js', code: 'window.WinExplorerFoo = { ok() {} };' }];
  validateSharedExports(shared, [{ relPath: 'ui/page.js', code: 'window.WinExplorerFoo?.ok?.();' }], 'page');
  assert.throws(
    () => validateSharedExports(shared, [{ relPath: 'ui/page.js', code: 'window.WinExplorerFoo?.ghost?.();' }], 'page'),
    /WinExplorerFoo\.ghost is not exported/
  );

  // 3) validateAppToolCalls checks runQuickLookToolCall (single-line and multi-line).
  const tools = [
    { name: 'allowed_tool', _meta: { ui: { visibility: ['app'] } } },
    { name: 'model_only_tool', _meta: { ui: { visibility: ['model'] } } },
  ];
  validateAppToolCalls(
    [{ relPath: 'ui/browser/state.js', code: "runQuickLookToolCall(item, seq, 'allowed_tool', { path: item.path });" }],
    tools
  );
  assert.throws(
    () => validateAppToolCalls(
      [{ relPath: 'ui/browser/state.js', code: "runQuickLookToolCall(item, seq, 'missing_ql_tool', {});" }],
      tools
    ),
    /missing_ql_tool/
  );
  assert.throws(
    () => validateAppToolCalls(
      [{ relPath: 'ui/browser/doc.js', code: "runQuickLookToolCall(\n  item,\n  seq,\n  'model_only_tool',\n  {}\n);" }],
      tools
    ),
    /model_only_tool/
  );

  // 4) Isolated temp workspace: missing pkgVer, single-pass non-injection, $ safety, closing-tag guard, and dist cleanup.
  const tmpRoot = useTempDir(t, 'win-explorer-buildui-');
  fs.mkdirSync(path.join(tmpRoot, 'ui', 'shared'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'ui', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, 'plugin.json'), JSON.stringify({ name: 'win-explorer', version: '2.0.0-$&' }), 'utf8');
  fs.writeFileSync(path.join(tmpRoot, 'package.json'), JSON.stringify({ name: 'win-explorer' }), 'utf8');

  assert.throws(() => getSyncedVersion(tmpRoot), /package\.json is missing a valid "version"/);

  fs.writeFileSync(path.join(tmpRoot, 'package.json'), JSON.stringify({ name: 'win-explorer', version: '2.0.0-$&' }), 'utf8');
  assert.equal(getSyncedVersion(tmpRoot), '2.0.0-$&');

  const tplRel = 'ui/demo/template.html';
  const sharedCssRel = 'ui/shared/theme.css';
  const pageCssRel = 'ui/demo/demo.css';
  const sharedJsRel = 'ui/shared/mod.js';
  const pageJsRel = 'ui/demo/app.js';
  fs.writeFileSync(
    path.join(tmpRoot, tplRel),
    '<!DOCTYPE html>\n<html><head><style>\n/*__SHARED_CSS__*/\n/*__PAGE_CSS__*/\n</style></head><body><div id="root"></div><script>\n/*__SHARED_JS__*/\n/*__PAGE_JS__*/\n</script></body></html>\n',
    'utf8'
  );
  // Shared CSS embeds literal /*__PAGE_CSS__*/ to verify single-pass substitution does not cross-inject.
  fs.writeFileSync(path.join(tmpRoot, sharedCssRel), '/* literal /*__PAGE_CSS__*/ marker */\n.a { color: red; }\n', 'utf8');
  fs.writeFileSync(path.join(tmpRoot, pageCssRel), '.b { content: "$$"; }\n', 'utf8');
  fs.writeFileSync(path.join(tmpRoot, sharedJsRel), "window.WinExplorerDemo = { ver: '__APP_VERSION__' };\n", 'utf8');
  fs.writeFileSync(path.join(tmpRoot, pageJsRel), "const root = document.getElementById('root'); const dollar = '$&$$';\n", 'utf8');

  const target = {
    name: 'demo',
    outPath: 'dist/demo.html',
    template: tplRel,
    sharedCss: sharedCssRel,
    pageCss: pageCssRel,
    sharedScripts: [sharedJsRel],
    pageScripts: [pageJsRel],
  };

  const assembled = assembleHtml({ ...target, version: '2.0.0-$&', rootDir: tmpRoot, minify: false });
  const pageCssOccurrences = assembled.split('.b { content: "$$"; }').length - 1;
  assert.equal(pageCssOccurrences, 1, '/*__PAGE_CSS__*/ inside shared CSS must NOT be expanded');
  assert.ok(assembled.includes("ver: '2.0.0-$&'"), 'version replacement must not trigger $-pattern expansion');
  assert.ok(assembled.includes("const dollar = '$&$$';"));

  // Closing </style> in CSS and </script> in JS must fail before substitution.
  fs.writeFileSync(path.join(tmpRoot, pageCssRel), '.b { content: "</STYLE >"; }\n', 'utf8');
  assert.throws(() => assembleHtml({ ...target, version: '2.0.0-$&', rootDir: tmpRoot }), /closing <\/style>/i);
  fs.writeFileSync(path.join(tmpRoot, pageCssRel), '.b { content: "$$"; }\n', 'utf8');

  fs.writeFileSync(path.join(tmpRoot, pageJsRel), "const s = '</script/>';\n", 'utf8');
  assert.throws(() => assembleHtml({ ...target, version: '2.0.0-$&', rootDir: tmpRoot }), /closing <\/script>/i);
  fs.writeFileSync(path.join(tmpRoot, pageJsRel), "const root = document.getElementById('root'); const dollar = '$&$$';\n", 'utf8');

  // buildAll({ checkOnly: false }) cleans stale dist files; checkOnly: true rejects them.
  fs.mkdirSync(path.join(tmpRoot, 'dist', 'old-sub'), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, 'dist', 'stale.html'), 'old', 'utf8');
  fs.writeFileSync(path.join(tmpRoot, 'dist', 'old-sub', 'orphan.html'), 'old', 'utf8');
  assert.throws(
    () => buildAll({ checkOnly: true, rootDir: tmpRoot, targets: [target] }),
    /Extra artifact\(s\) in dist\//
  );
  buildAll({ checkOnly: false, rootDir: tmpRoot, targets: [target] });
  assert.equal(fs.existsSync(path.join(tmpRoot, 'dist', 'stale.html')), false);
  assert.equal(fs.existsSync(path.join(tmpRoot, 'dist', 'old-sub')), false);
  assert.equal(fs.existsSync(path.join(tmpRoot, 'dist', 'demo.html')), true);
  assert.equal(buildAll({ checkOnly: true, rootDir: tmpRoot, targets: [target] }).length, 1);

  fs.writeFileSync(path.join(tmpRoot, 'dist', 'leftover.html'), 'extra', 'utf8');
  assert.throws(
    () => buildAll({ checkOnly: true, rootDir: tmpRoot, targets: [target] }),
    /leftover\.html/
  );
});

test('zero-dep minifiers preserve CSS/JS/HTML semantics and assembleHtml supports minify true/false and sharedCss arrays', (t) => {
  // 1) minifyCss: strips comments and redundant spacing while strictly protecting calc/min/max/clamp, @container/@media `and (`, strings, and url(data:...).
  const rawCss = [
    '/* top comment */',
    ':root {',
    '  --icon-demo: url("data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' viewBox=\'0 0 16 16\'%3E%3C/svg%3E");',
    '  --w: calc(100% - 8px);',
    '  --h: clamp(12px, 1rem + 2px, 18px);',
    '  --m: min(100%, 400px);',
    '}',
    '@container card (min-width: 300px) and (max-width: 600px) {',
    '  .row :is(button) {',
    '    width: calc(100% - 8px);',
    '    content: "keep /* comment */ ; } space";',
    '    padding: 4px/*sep*/8px;',
    '  }',
    '}',
  ].join('\n');
  const minCss = minifyCss(rawCss);
  assert.equal(minCss.includes('top comment'), false);
  assert.ok(minCss.includes('calc(100% - 8px)'), 'calc() spaces around `-` must be preserved');
  assert.ok(minCss.includes('clamp(12px,1rem + 2px,18px)'), 'clamp() spaces around `+` must be preserved');
  assert.ok(minCss.includes('min(100%,400px)'));
  assert.ok(
    minCss.includes('@container card (min-width:300px) and (max-width:600px){'),
    '@container `and (` spacing must be preserved'
  );
  assert.ok(
    minCss.includes('url("data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' viewBox=\'0 0 16 16\'%3E%3C/svg%3E")'),
    'data:image/svg+xml URL must be preserved verbatim'
  );
  assert.ok(minCss.includes('content:"keep /* comment */ ; } space"'), 'quoted string must be preserved verbatim');
  assert.ok(minCss.includes('.row :is(button){'), 'descendant space before pseudo-class `:` must be preserved');
  assert.ok(minCss.includes('padding:4px 8px}'), 'trailing semicolon before `}` must be removed without merging tokens');

  // 2) minifyJs: strips line/block comments and indent/blank lines while protecting regexes, nested templates, divisions, and ASI newlines.
  const rawJs = [
    '  // header line comment',
    '  const urlRe = /https?:\\/\\/[^/]+/g;   // trailing comment',
    '',
    '  const tpl = `a ${`b // not comment`} /* keep */`;',
    '  const multiTpl = `line1',
    '    indented',
    '  `;',
    '  function calc(a, b, c, obj) {',
    '    /* inline comment */ const ratio = a / b / c;',
    '    const propDiv = obj.return / 2;',
    '    if (ratio > 0) /foo\\/bar/.test(tpl);',
    '    let reHit = false;',
    '    while (ratio > 0) {',
    '      if (ratio < 0) break',
    '      /[/*]/.test("/*");',
    '      reHit = true;',
    '      break;',
    '    }',
    '    const of = 10; const ofDiv = of / 2; /* trailing after of / 2 */',
    '    const fixedNum = 1/*c*/.toFixed(1);',
    '    const x = 1 /* multi',
    '      line comment */ const y = 2;',
    '    return { ratio, propDiv, reHit, ofDiv, fixedNum, sum: x + y, appVersion: \'1.2.3\' };',
    '  }',
  ].join('\n');
  const minJs = minifyJs(rawJs);
  assert.equal(minJs.includes('header line comment'), false);
  assert.equal(minJs.includes('trailing comment'), false);
  assert.equal(minJs.includes('inline comment'), false);
  assert.equal(minJs.includes('trailing after of / 2'), false);
  assert.ok(minJs.includes('const urlRe = /https?:\\/\\/[^/]+/g;'), 'regex with escaped slashes and [/] class must survive');
  assert.ok(minJs.includes('const tpl = `a ${`b // not comment`} /* keep */`;'), 'nested template literal must survive verbatim');
  assert.ok(minJs.includes('`line1\n    indented\n  `'), 'multiline template indentation must survive verbatim');
  assert.ok(minJs.includes('const ratio = a / b / c;'), 'division operators must survive');
  assert.ok(minJs.includes('const propDiv = obj.return / 2;'), 'division after property named keyword must survive');
  assert.ok(minJs.includes('if (ratio > 0) /foo\\/bar/.test(tpl);'), 'regex after if (...) header must survive');
  assert.ok(minJs.includes('/[/*]/.test("/*");'), 'regex after ASI break newline must not be treated as block comment');
  assert.ok(minJs.includes('const ofDiv = of / 2;'), 'division after variable named `of` must not start regex mode');
  assert.ok(minJs.includes('const fixedNum = 1 .toFixed(1);'), 'number followed by block comment and dot must preserve separator space');
  assert.ok(minJs.includes('const x = 1\nconst y = 2;'), 'multiline block comment must preserve one newline for ASI safety');
  assert.ok(minJs.includes("appVersion: '1.2.3'"), 'inline spacing inside code lines must be preserved');
  // Execute minified JS to verify exact runtime equivalence.
  const evalResult = new Function(`${minJs}\nreturn { urlRe, tpl, multiTpl, out: calc(24, 3, 2, { return: 10 }) };`)();
  assert.equal(evalResult.urlRe.test('https://example.com/a'), true);
  assert.equal(evalResult.tpl, 'a b // not comment /* keep */');
  assert.equal(evalResult.multiTpl, 'line1\n    indented\n  ');
  assert.deepEqual(evalResult.out, { ratio: 4, propDiv: 5, reHit: true, ofDiv: 5, fixedNum: '1.0', sum: 3, appVersion: '1.2.3' });

  // 3) minifyHtmlTemplate: strips normal comments and blank/indent lines while protecting banner and <style>/<script>/<pre>/<textarea>.
  const rawHtml = [
    '<!DOCTYPE html>',
    '<!-- GENERATED FILE: DO NOT EDIT. Edit ui/ and run "npm run build". -->',
    '<!-- strip this dev comment -->',
    '<html>',
    '  <head>',
    '    <style>',
    '/*__SHARED_CSS__*/',
    '    </style>',
    '  </head>',
    '',
    '  <body>',
    '    <pre>  keep',
    '      indent  </pre>',
    '    <textarea>  keep <!-- inside textarea -->  </textarea>',
    '    <script>',
    '/*__SHARED_JS__*/',
    '    </script>',
    '  </body>',
    '</html>',
  ].join('\n');
  const minHtml = minifyHtmlTemplate(rawHtml);
  assert.ok(minHtml.includes('GENERATED FILE: DO NOT EDIT'));
  assert.equal(minHtml.includes('strip this dev comment'), false);
  assert.ok(minHtml.includes('<pre>  keep\n      indent  </pre>'));
  assert.ok(minHtml.includes('<textarea>  keep <!-- inside textarea -->  </textarea>'));
  assert.ok(minHtml.includes('/*__SHARED_CSS__*/'));
  assert.ok(minHtml.includes('/*__SHARED_JS__*/'));

  // 4) assembleHtml({ minify: true }) vs { minify: false } with sharedCss array and validateUiSourceCoverage.
  const tmpRoot = useTempDir(t, 'win-explorer-minify-');
  fs.mkdirSync(path.join(tmpRoot, 'ui', 'shared'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'ui', 'card'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpRoot, 'ui', 'card', 'template.html'),
    [
      '<!DOCTYPE html>',
      '<html>',
      '  <!-- template dev note -->',
      '  <head>',
      '    <style>',
      '/*__SHARED_CSS__*/',
      '/*__PAGE_CSS__*/',
      '    </style>',
      '  </head>',
      '  <body>',
      '    <div id="app"></div>',
      '    <script>',
      '/*__SHARED_JS__*/',
      '/*__PAGE_JS__*/',
      '    </script>',
      '  </body>',
      '</html>',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(path.join(tmpRoot, 'ui', 'shared', 'base.css'), '/* base comment */\n.base { width: calc(100% - 8px); }\n', 'utf8');
  fs.writeFileSync(path.join(tmpRoot, 'ui', 'shared', 'extra.css'), '/* extra comment */\n.extra { margin: 0; }\n', 'utf8');
  fs.writeFileSync(path.join(tmpRoot, 'ui', 'card', 'card.css'), '/* page comment */\n.card { padding: 4px; }\n', 'utf8');
  fs.writeFileSync(
    path.join(tmpRoot, 'ui', 'shared', 'mod.js'),
    "  // shared comment\n  window.WinExplorerMod = { appVersion: '__APP_VERSION__' };\n",
    'utf8'
  );
  fs.writeFileSync(
    path.join(tmpRoot, 'ui', 'card', 'app.js'),
    "  // page comment\n  const el = document.getElementById('app');\n  const re = /https?:\\/\\/[^/]+/g;\n",
    'utf8'
  );

  const multiCssTarget = {
    name: 'card',
    outPath: 'dist/card.html',
    template: 'ui/card/template.html',
    sharedCss: ['ui/shared/base.css', 'ui/shared/extra.css'],
    pageCss: 'ui/card/card.css',
    sharedScripts: ['ui/shared/mod.js'],
    pageScripts: ['ui/card/app.js'],
  };

  validateUiSourceCoverage(tmpRoot, [multiCssTarget]);

  const minified = assembleHtml({ ...multiCssTarget, version: '3.1.4', rootDir: tmpRoot, minify: true });
  const pretty = assembleHtml({ ...multiCssTarget, version: '3.1.4', rootDir: tmpRoot, minify: false });

  assert.ok(minified.length < pretty.length, 'minified output must be smaller than pretty output');
  assert.ok(minified.includes('GENERATED FILE: DO NOT EDIT'));
  assert.ok(minified.includes("appVersion: '3.1.4'"));
  assert.ok(minified.includes('.base{width:calc(100% - 8px)}'));
  assert.ok(minified.includes('.extra{margin:0}'));
  assert.ok(minified.indexOf('.base{') < minified.indexOf('.extra{'), 'sharedCss array order must be preserved');
  assert.equal(minified.includes('// --- ui/shared/mod.js ---'), false, 'minified JS must omit file header comments');
  assert.equal(minified.includes('base comment'), false);
  assert.equal(minified.includes('template dev note'), false);
  assert.ok(pretty.includes('// --- ui/shared/mod.js ---'), 'pretty mode must preserve file header comments');
  assert.ok(pretty.includes('/* base comment */'), 'pretty mode must preserve CSS comments');

  // Closing </style> guard must check every file in sharedCss array.
  fs.writeFileSync(path.join(tmpRoot, 'ui', 'shared', 'extra.css'), '.bad { content: "</style>"; }\n', 'utf8');
  assert.throws(
    () => assembleHtml({ ...multiCssTarget, version: '3.1.4', rootDir: tmpRoot, minify: true }),
    /extra\.css.*closing <\/style>/i
  );
});

test('minifyHtmlTemplate strips comments containing paired protected tags while preserving banner and real protected blocks', () => {
  const banner = '<!-- GENERATED FILE: DO NOT EDIT. Edit ui/ and run "npm run build". -->';
  const rawHtml = [
    '<!DOCTYPE html>',
    banner,
    '<!-- example snippet: <pre>example</pre> and <script>x()</script> -->',
    '<html>',
    '  <head>',
    '    <!-- multiline fake blocks:',
    '      <style>.fake { color: red; }</style>',
    '      <textarea>fake-area</textarea>',
    '    -->',
    '    <style>',
    '      .real { color: red; }',
    '    </style>',
    '  </head>',
    '  <body>',
    '    <p>hello<!-- <pre>inline-fake</pre> --> world</p>',
    '    <pre>  real',
    '      indent  </pre>',
    '    <textarea>  keep <!-- inside textarea -->  </textarea>',
    '    <script>',
    '      const ok = 1;',
    '    </script>',
    '  </body>',
    '</html>',
  ].join('\n');

  const minHtml = minifyHtmlTemplate(rawHtml);
  assert.ok(minHtml.includes(banner), 'GENERATED_BANNER must be preserved verbatim');
  assert.equal(minHtml.includes('example snippet'), false);
  assert.equal(minHtml.includes('<pre>example</pre>'), false);
  assert.equal(minHtml.includes('<script>x()</script>'), false);
  assert.equal(minHtml.includes('.fake'), false);
  assert.equal(minHtml.includes('fake-area'), false);
  assert.equal(minHtml.includes('inline-fake'), false);
  assert.ok(minHtml.includes('<p>hello world</p>'), 'inline comment containing paired tag must strip cleanly without splitting line');
  assert.ok(minHtml.includes('<style>\n      .real { color: red; }\n    </style>'), 'real <style> block must be preserved verbatim');
  assert.ok(minHtml.includes('<pre>  real\n      indent  </pre>'), 'real <pre> block must be preserved verbatim');
  assert.ok(minHtml.includes('<textarea>  keep <!-- inside textarea -->  </textarea>'), 'real <textarea> block must preserve inner comment');
  assert.ok(minHtml.includes('<script>\n      const ok = 1;\n    </script>'), 'real <script> block must be preserved verbatim');

  // Outside real <textarea> and GENERATED_BANNER, no stray comment delimiters should remain.
  const withoutBannerAndTextarea = minHtml
    .replace(banner, '')
    .replace(/<textarea>[\s\S]*?<\/textarea>/g, '');
  assert.equal(withoutBannerAndTextarea.includes('<!--'), false, 'no stray opening comment delimiter should remain');
  assert.equal(withoutBannerAndTextarea.includes('-->'), false, 'no stray closing comment delimiter should remain');
});

test('minifyCss avoids synthetic descendant spaces across block comments while preserving required token separators', () => {
  const rawCss = [
    'div/*c*/.cls { color: red; }',
    'div /*c*/ .desc { color: blue; }',
    'div/*c*/:hover, div/*c*/[data-a], div/*c*/>span, div/*c*/+p, div/*c*/~em { display: block; }',
    '.box {',
    '  --flag: ;',
    '  padding: 4px/*sep*/8px;',
    '  padding-inline: 4px/*a*//*b*/8px;',
    '  background-position: 10%/*c*/20%;',
    '  margin: var(--a)/*c*/10px;',
    '  margin-top: 4px/*c*/-8px;',
    '  border: 1px/*c*/solid/*c*/#fff;',
    '  content: "a"/*c*/"b";',
    '  width: calc(100% - 8px);',
    '  height: clamp(12px, 1rem + 2px, 18px);',
    '  max-width: min(100%, max(200px, 50%));',
    '  background-image: url("data:image/svg+xml,%3Csvg/%3E")/*c*/no-repeat;',
    '}',
    '@media screen and (min-width: 300px) {',
    '  @container card (min-width: 200px) and (max-width: 500px) {',
    '    .item/*c*/.active { opacity: 1; }',
    '  }',
    '}',
  ].join('\n');

  const minCss = minifyCss(rawCss);
  assert.ok(minCss.includes('div.cls{color:red}'), 'div/*c*/.cls must not become descendant selector `div .cls`');
  assert.equal(minCss.includes('div .cls'), false);
  assert.ok(minCss.includes('div .desc{color:blue}'), 'explicit whitespace around comment must still keep descendant selector');
  assert.ok(
    minCss.includes('div:hover,div[data-a],div>span,div+p,div~em{display:block}'),
    'non-gluing combinators and punctuation must not gain spaces after block comments'
  );
  assert.ok(minCss.includes('--flag: ;'), 'custom-property space toggle must be preserved');
  assert.ok(minCss.includes('padding:4px 8px;'), '4px/*sep*/8px must keep single separating space');
  assert.ok(minCss.includes('padding-inline:4px 8px;'), 'adjacent block comments between glued tokens must keep single separating space');
  assert.ok(minCss.includes('background-position:10% 20%;'), '10%/*c*/20% must keep single separating space');
  assert.ok(minCss.includes('margin:var(--a) 10px;'), 'var(--a)/*c*/10px must keep single separating space');
  assert.ok(minCss.includes('margin-top:4px -8px;'), '4px/*c*/-8px must keep single separating space');
  assert.ok(minCss.includes('border:1px solid #fff;'), 'identifier/color separated by comment must keep single space');
  assert.ok(minCss.includes('content:"a" "b";'), 'adjacent quoted strings separated by comment must keep single space');
  assert.ok(minCss.includes('width:calc(100% - 8px);'));
  assert.ok(minCss.includes('height:clamp(12px,1rem + 2px,18px);'));
  assert.ok(minCss.includes('max-width:min(100%,max(200px,50%));'));
  assert.ok(minCss.includes('background-image:url("data:image/svg+xml,%3Csvg/%3E") no-repeat}'));
  assert.ok(
    minCss.includes('@media screen and (min-width:300px){@container card (min-width:200px) and (max-width:500px){.item.active{opacity:1}}}'),
    '@media/@container `and (` spacing and non-descendant compound selector must both hold'
  );
});

test('minifyJs disambiguates regex vs division for for-await, labeled break/continue, class extends, and expression vs block braces', async () => {
  // 1) for await (... of /[/*]/) must treat `of` inside `for await (...)` as expr-kw so /[/*]/ is parsed as a regex.
  const forAwaitSrc = [
    'async function runForAwait(s) {',
    '  const items = [];',
    '  for await (const x of /[/*]/g.exec(s) || []) {',
    '    items.push(x);',
    '  }',
    '  /* tail comment */ return items;',
    '}',
  ].join('\n');
  const minForAwait = minifyJs(forAwaitSrc);
  assert.ok(minForAwait.includes('for await (const x of /[/*]/g.exec(s) || []) {'), 'for-await regex literal must survive');
  assert.ok(minForAwait.includes('items.push(x);'), 'for-await loop body must not be swallowed into block comment');
  assert.equal(minForAwait.includes('tail comment'), false);
  const runForAwait = new Function(`${minForAwait}\nreturn runForAwait;`)();
  assert.deepEqual(await runForAwait('a/*b'), ['/']);

  // 2) Labeled `break lbl` and `continue lbl` followed by newline + regex must reset to regex-capable state.
  const labeledSrc = [
    'function runLabeled(s) {',
    '  let hits = 0;',
    '  outer: for (let i = 0; i < 2; i += 1) {',
    '    if (i === 0) {',
    '      continue outer',
    '      /[/*]/.test(s);',
    '    }',
    '    hits += 1;',
    '    if (hits > 0) {',
    '      break outer /* inline comment before newline */',
    '      /[/*]/.test(s);',
    '    }',
    '  }',
    '  /* after loop */ return hits;',
    '}',
  ].join('\n');
  const minLabeled = minifyJs(labeledSrc);
  assert.equal(minLabeled.includes('inline comment before newline'), false);
  assert.equal(minLabeled.includes('after loop'), false);
  assert.ok(minLabeled.includes('continue outer\n/[/*]/.test(s);'), 'regex after labeled continue newline must survive');
  assert.ok(minLabeled.includes('break outer\n/[/*]/.test(s);'), 'regex after labeled break newline must survive');
  assert.ok(minLabeled.includes('hits += 1;'), 'statements between labeled continue/break and trailing comment must survive');
  const runLabeled = new Function(`${minLabeled}\nreturn runLabeled;`)();
  assert.equal(runLabeled('/*'), 1);

  // 3) `class C extends /[/*]/...` must parse regex after `extends`.
  const extendsSrc = [
    'function runExtends() {',
    '  class CustomRe extends /[/*]/.constructor {',
    '    tag() { return "ok"; }',
    '  }',
    '  /* trailing */ return new CustomRe("a").tag();',
    '}',
  ].join('\n');
  const minExtends = minifyJs(extendsSrc);
  assert.ok(minExtends.includes('class CustomRe extends /[/*]/.constructor {'), 'regex after class extends must survive');
  assert.ok(minExtends.includes('tag() { return "ok"; }'), 'class body must not be swallowed into block comment');
  assert.equal(minExtends.includes('trailing'), false);
  const runExtends = new Function(`${minExtends}\nreturn runExtends;`)();
  assert.equal(runExtends(), 'ok');

  // 4) Expression-closing `}` followed by `/` must parse `/` as division, while block-closing `}` still permits regex.
  const braceSrc = [
    'function runBraces(ok) {',
    '  const a = { valueOf: () => 20 } / 2; const y = "a/b"; // strip obj comment',
    '  const b = ({ valueOf: () => 20 } / 2); const y2 = "c/d"; // strip paren obj comment',
    '  const c = `${ { valueOf: () => 20 } / 2 }`; // strip tpl obj comment',
    '  const d = ok ? 0 : { valueOf: () => 20 } / 2; // strip ternary obj comment',
    '  const e = { nested: { valueOf() { return 20; } } / 2 }; // strip nested obj comment',
    '  const kwObj = { class: 1, function: 2, async: 3, valueOf() { return 20; } } / 2; // strip kw obj comment',
    '  const fnDiv = function () { return 1; } / 2; // strip fn expr comment',
    '  const fnNamedDiv = function* gen() { yield 1; } / 2; // strip gen expr comment',
    '  const asyncFnDiv = async function () { return 1; } / 2; // strip async fn expr comment',
    '  const clsDiv = class Sub extends /[/*]/.constructor { m() { return 1; } } / 2; // strip cls expr comment',
    '  function helper() { return 1; }',
    '  /[/*]/.test("/*");',
    '  const arrow = () => { return 2; }',
    '  /[/*]/.test("/*");',
    '  let blockHit = false;',
    '  if (ok) { blockHit = true; } else { blockHit = false; }',
    '  /[/*]/.test("/*");',
    '  try { blockHit = blockHit && true; } catch { blockHit = false; } finally { blockHit = Boolean(blockHit); }',
    '  /[/*]/.test("/*");',
    '  switch (a) { default: { blockHit = blockHit && true; } }',
    '  /[/*]/.test("/*");',
    '  lbl: { blockHit = blockHit && true; }',
    '  /[/*]/.test("/*");',
    '  class Decl { m() {} }',
    '  /[/*]/.test("/*");',
    '  /* strip end comment */ return { a, b, c, d, nested: e.nested, kwObj, y, y2, fnNaN: Number.isNaN(fnDiv), fnNamedNaN: Number.isNaN(fnNamedDiv), asyncFnNaN: Number.isNaN(asyncFnDiv), clsNaN: Number.isNaN(clsDiv), blockHit, helperOut: helper(), arrowOut: arrow(), declOk: typeof Decl === "function" };',
    '}',
  ].join('\n');
  const minBraces = minifyJs(braceSrc);
  for (const stripped of [
    'strip obj comment',
    'strip paren obj comment',
    'strip tpl obj comment',
    'strip ternary obj comment',
    'strip nested obj comment',
    'strip kw obj comment',
    'strip fn expr comment',
    'strip gen expr comment',
    'strip async fn expr comment',
    'strip cls expr comment',
    'strip end comment',
  ]) {
    assert.equal(minBraces.includes(stripped), false, `comment "${stripped}" must be stripped after expression brace division`);
  }
  assert.ok(minBraces.includes('const a = { valueOf: () => 20 } / 2; const y = "a/b";'));
  assert.ok(minBraces.includes('const b = ({ valueOf: () => 20 } / 2); const y2 = "c/d";'));
  assert.ok(minBraces.includes('function helper() { return 1; }\n/[/*]/.test("/*");'));
  assert.ok(minBraces.includes('const arrow = () => { return 2; }\n/[/*]/.test("/*");'));
  assert.ok(minBraces.includes('class Decl { m() {} }\n/[/*]/.test("/*");'));
  const runBraces = new Function(`${minBraces}\nreturn runBraces;`)();
  assert.deepEqual(runBraces(false), {
    a: 10,
    b: 10,
    c: '10',
    d: 10,
    nested: 10,
    kwObj: 10,
    y: 'a/b',
    y2: 'c/d',
    fnNaN: true,
    fnNamedNaN: true,
    asyncFnNaN: true,
    clsNaN: true,
    blockHit: false,
    helperOut: 1,
    arrowOut: 2,
    declOk: true,
  });
  assert.equal(runBraces(true).blockHit, true);

  // Also verify `return { valueOf: () => 20 } / 2;` vs ASI `return\n{ ... }\n/[/*]/`.
  const retExprSrc = 'function retExpr() {\n  return { valueOf: () => 20 } / 2; // strip ret comment\n}';
  const minRetExpr = minifyJs(retExprSrc);
  assert.equal(minRetExpr.includes('strip ret comment'), false);
  assert.equal(new Function(`${minRetExpr}\nreturn retExpr();`)(), 10);

  const retAsiSrc = 'function retAsi() {\n  return\n  { const x = 1; }\n  /[/*]/.test("/*");\n  /* tail */ const dead = 1;\n}';
  const minRetAsi = minifyJs(retAsiSrc);
  assert.equal(minRetAsi.includes('tail'), false);
  assert.ok(minRetAsi.includes('/[/*]/.test("/*");'));
  assert.equal(new Function(`${minRetAsi}\nreturn retAsi();`)(), undefined);

  // 5) Function-expression / IIFE / class-expression bodies (`expr-block`) must parse statements inside while yielding `'ident'` on closing `}`.
  const exprBlockCases = [
    {
      name: 'IIFE with leading function declaration + regex',
      src: 'const res = (function() {\n  function helper() { return 1; }\n  /[/*]/.test("/*");\n  /* tail */ return helper();\n})();\nres',
      expected: 1,
    },
    {
      name: 'bare parenthesized IIFE with leading function declaration + regex',
      src: '(function() {\n  function helper() { return 1; }\n  /[/*]/.test("/*");\n  /* tail */ return helper();\n})()',
      evalPrefix: 'return ',
      expected: 1,
    },
    {
      name: 'function expression with leading block + regex',
      src: 'const f = function() {\n  { const a = 1; }\n  /[/*]/.test("/*");\n  /* tail */ return 42;\n};\nf()',
      expected: 42,
    },
    {
      name: 'function expression with labeled block + regex',
      src: 'const f = function() {\n  const x = 1;\n  lbl: { break lbl; }\n  /[/*]/.test("/*");\n  /* tail */ return 41 + x;\n};\nf()',
      expected: 42,
    },
    {
      name: 'function expression with leading class declaration + regex',
      src: 'const f = function() {\n  class Inner { m() { return 7; } }\n  /[/*]/.test("/*");\n  /* tail */ return new Inner().m();\n};\nf()',
      expected: 7,
    },
    {
      name: 'class expression with static block + method leading decl + trailing division',
      src: [
        'const C = class {',
        '  a = { valueOf: () => 20 } / 2; // strip cls field comment',
        '  static {',
        '    function h() { return 1; }',
        '    /[/*]/.test("/*");',
        '    /* tail static */',
        '  }',
        '  m() {',
        '    function inner() { return 2; }',
        '    /[/*]/.test("/*");',
        '    /* tail method */ return inner();',
        '  }',
        '} / 2; // strip after cls expr comment',
        'Number.isNaN(C)',
      ].join('\n'),
      expected: true,
    },
  ];
  for (const tc of exprBlockCases) {
    const min = minifyJs(tc.src);
    assert.ok(min.includes('/[/*]/.test("/*");'), `${tc.name}: regex must survive without being eaten as block comment`);
    assert.equal(min.includes('tail'), false, `${tc.name}: block comment must be stripped`);
    assert.equal(min.includes('strip '), false, `${tc.name}: line comment must be stripped`);
    const lines = min.split('\n');
    const exprBody = tc.evalPrefix
      ? `${tc.evalPrefix}${min}`
      : `${lines.slice(0, -1).join('\n')}\nreturn (${lines[lines.length - 1]});`;
    assert.equal(new Function(exprBody)(), tc.expected, `${tc.name}: runtime result must match`);
  }
});

test('minifyCss preserves token separation across comments for leading-dot/signed numbers without breaking selectors, and assembleHtml guards closing tags post-minification', (t) => {
  const cssWithCommentBoundaries = [
    'div/*c*/.cls { color: red; }',
    '.col-1/*c*/.active { color: blue; }',
    'div/*c*/+p { margin: 0; }',
    '.box {',
    '  margin: 0/*c*/.5rem;',
    '  padding: 0/*a*//*b*/.5rem 4px/*c*/.25rem;',
    '  gap: var(--g)/*c*/.5rem;',
    '  background-position: 50%/*c*/.5rem;',
    '  inset: 0/*c*/+1px/*c*/+.5rem;',
    '  width: calc(10px +/*c*/8px);',
    '  height: calc(10px +/*c*/.5rem);',
    '  --dot-split: 0./*c*/5;',
    '  --slash-star: a//*c*/*b;',
    '}',
  ].join('\n');
  const minCss = minifyCss(cssWithCommentBoundaries);
  assert.ok(minCss.includes('div.cls{color:red}'), 'div/*c*/.cls must remain compound selector');
  assert.ok(minCss.includes('.col-1.active{color:blue}'), '.col-1/*c*/.active must remain compound selector');
  assert.ok(minCss.includes('div+p{margin:0}'), 'div/*c*/+p must not gain space before combinator');
  assert.ok(minCss.includes('margin:0 .5rem;'), '0/*c*/.5rem must not collapse into 0.5rem');
  assert.equal(minCss.includes('margin:0.5rem'), false);
  assert.ok(minCss.includes('padding:0 .5rem 4px .25rem;'), 'adjacent comments before leading-dot dimension must keep separator space');
  assert.ok(minCss.includes('gap:var(--g) .5rem;'), 'function call followed by comment and leading-dot dimension must keep separator space');
  assert.ok(minCss.includes('background-position:50% .5rem;'), 'percentage followed by comment and leading-dot dimension must keep separator space');
  assert.ok(minCss.includes('inset:0 +1px +.5rem;'), 'signed-plus numbers across comments must keep separator space');
  assert.ok(minCss.includes('width:calc(10px + 8px);'), 'calc() plus operator across comment must keep space');
  assert.ok(minCss.includes('height:calc(10px + .5rem);'), 'calc() plus operator before .5rem across comment must keep space');
  assert.ok(minCss.includes('--dot-split:0. 5;'), 'trailing dot and digit across comment must not fuse');
  assert.ok(minCss.includes('--slash-star:a/ *b}'), 'slash and star across comment must not form /*');

  // Post-minification and post-version-substitution closing-tag checks in assembleHtml.
  const tmpRoot = useTempDir(t, 'win-explorer-postmin-tag-');
  fs.mkdirSync(path.join(tmpRoot, 'ui', 'shared'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'ui', 'demo'), { recursive: true });
  const tplRel = 'ui/demo/template.html';
  const sharedCssRel = 'ui/shared/base.css';
  const pageCssRel = 'ui/demo/page.css';
  const sharedJsRel = 'ui/shared/shared.js';
  const pageJsRel = 'ui/demo/page.js';

  const resetFiles = () => {
    fs.writeFileSync(
      path.join(tmpRoot, tplRel),
      '<!DOCTYPE html>\n<html><head><style>\n/*__SHARED_CSS__*/\n/*__PAGE_CSS__*/\n</style></head><body><div id="root"></div><script>\n/*__SHARED_JS__*/\n/*__PAGE_JS__*/\n</script></body></html>\n',
      'utf8'
    );
    fs.writeFileSync(path.join(tmpRoot, sharedCssRel), '.base { margin: 0; }\n', 'utf8');
    fs.writeFileSync(path.join(tmpRoot, pageCssRel), '.page { padding: 0; }\n', 'utf8');
    fs.writeFileSync(path.join(tmpRoot, sharedJsRel), 'window.WinExplorerPostTag = { ok: true };\n', 'utf8');
    fs.writeFileSync(path.join(tmpRoot, pageJsRel), "const el = document.getElementById('root'); void el;\n", 'utf8');
  };
  const target = {
    name: 'demo',
    outPath: 'dist/demo.html',
    template: tplRel,
    sharedCss: [sharedCssRel],
    pageCss: pageCssRel,
    sharedScripts: [sharedJsRel],
    pageScripts: [pageJsRel],
  };

  // 1) Comment stripping in JS synthesizing </script/ or </script>.
  resetFiles();
  fs.writeFileSync(path.join(tmpRoot, pageJsRel), "const el = document.getElementById('root'); const x = el</*c*//script/g;\n", 'utf8');
  assert.throws(
    () => assembleHtml({ ...target, version: '1.0.0', rootDir: tmpRoot, minify: true }),
    /page\.js: minified JS asset must not contain closing <\/script> tag/
  );

  // 2) Comment stripping in shared JS synthesizing </script>.
  resetFiles();
  fs.writeFileSync(path.join(tmpRoot, sharedJsRel), 'window.WinExplorerPostTag = { ok: 1</*c*//script/g };\n', 'utf8');
  assert.throws(
    () => assembleHtml({ ...target, version: '1.0.0', rootDir: tmpRoot, minify: true }),
    /shared\.js: minified JS asset must not contain closing <\/script> tag/
  );

  // 3) Comment stripping in CSS synthesizing </style>.
  resetFiles();
  fs.writeFileSync(path.join(tmpRoot, pageCssRel), '.bad { --x: </*c*//style>; }\n', 'utf8');
  assert.throws(
    () => assembleHtml({ ...target, version: '1.0.0', rootDir: tmpRoot, minify: true }),
    /page\.css: minified CSS asset must not contain closing <\/style> tag/
  );

  // 4) Comment stripping in shared CSS synthesizing </style>.
  resetFiles();
  fs.writeFileSync(path.join(tmpRoot, sharedCssRel), '.bad { --x: </*c*//style>; }\n', 'utf8');
  assert.throws(
    () => assembleHtml({ ...target, version: '1.0.0', rootDir: tmpRoot, minify: true }),
    /base\.css: minified CSS asset must not contain closing <\/style> tag/
  );

  // 5) Version placeholder substitution synthesizing </style> or </script>.
  resetFiles();
  fs.writeFileSync(path.join(tmpRoot, pageCssRel), '.v { content: "</__APP_VERSION__>"; }\n', 'utf8');
  assert.throws(
    () => assembleHtml({ ...target, version: 'style', rootDir: tmpRoot, minify: true }),
    /inlined CSS must not contain closing <\/style> tag/
  );

  resetFiles();
  fs.writeFileSync(path.join(tmpRoot, pageJsRel), "const el = document.getElementById('root'); const s = '</__APP_VERSION__>';\n", 'utf8');
  assert.throws(
    () => assembleHtml({ ...target, version: 'script', rootDir: tmpRoot, minify: true }),
    /inlined JS must not contain closing <\/script> tag/
  );

  // 6) Trailing </style or </script at EOF (which template newline turns into a valid closing tag).
  resetFiles();
  fs.writeFileSync(path.join(tmpRoot, pageCssRel), '.eof { color: red; } /* </style', 'utf8');
  assert.throws(
    () => assembleHtml({ ...target, version: '1.0.0', rootDir: tmpRoot, minify: false }),
    /closing <\/style> tag/
  );

  resetFiles();
  fs.writeFileSync(path.join(tmpRoot, pageJsRel), "const el = document.getElementById('root'); // </script", 'utf8');
  assert.throws(
    () => assembleHtml({ ...target, version: '1.0.0', rootDir: tmpRoot, minify: false }),
    /closing <\/script> tag/
  );
});
