import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { TARGETS, buildAll, getSyncedVersion } from '../scripts/build-ui.mjs';
import { PLUGIN_ROOT, readPluginVersion } from '../server/paths.mjs';
import { createPageSandbox } from './helpers/dom-sandbox.mjs';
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

test('dist/inline.html and dist/question.html keep browser-only Quick Look previewers isolated in dist/app.html', () => {
  const browserOnlyMarkers = [
    'list_archive_entries',
    'read_archive_entry',
    'ql-archive-view',
    'inspect_pdf_file',
    'render_pdf_page',
    'ql-pdf-view',
    'inspect_sqlite_file',
    'prepare_media_stream',
    'runQuickLookToolCall',
  ];
  const appHtml = fs.readFileSync(path.join(PLUGIN_ROOT, 'dist', 'app.html'), 'utf8');
  for (const marker of browserOnlyMarkers) {
    assert.ok(appHtml.includes(marker), `dist/app.html should include ${marker}`);
  }
  for (const bundle of ['inline.html', 'question.html']) {
    const html = fs.readFileSync(path.join(PLUGIN_ROOT, 'dist', bundle), 'utf8');
    for (const marker of browserOnlyMarkers) {
      assert.equal(html.includes(marker), false, `dist/${bundle} must not bundle ${marker}`);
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
    assert.match(tag, /\bautocorrect="off"/);
    assert.match(tag, /\bautocapitalize="none"/);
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
  for (const name of usedIcons) {
    assert.ok(mappedDataIcons.has(name), `missing [data-icon="${name}"] mapping in ui/shared/theme.css`);
  }
  for (const name of usedIconStarts) {
    assert.ok(mappedDataIconStarts.has(name), `missing [data-icon-start="${name}"] mapping in ui/shared/theme.css`);
  }
});
