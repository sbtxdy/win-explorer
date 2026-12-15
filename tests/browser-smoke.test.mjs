import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  CARD_DIST_FILES,
  REPO_ROOT,
  VALID_CARDS,
  VALID_THEMES,
  buildHarnessHtml,
  buildMockPayloads,
  createSamplePngBuffer,
  createSamplePngDataUrl,
  getBrowserCandidates,
  getThemeVariables,
  isValidPngBuffer,
  parseCliArgs,
  readPngDimensions,
  resolveBrowserPath,
  runSmokeSuite,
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

test('real Chromium smoke test runs inline card cleanly when browser is available', async (t) => {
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
  const distInline = path.join(REPO_ROOT, CARD_DIST_FILES.inline);
  if (!fs.existsSync(distInline)) {
    t.skip('dist/inline.html not built');
    return;
  }

  const summary = await runSmokeSuite({
    cards: ['inline'],
    themes: ['dark'],
    screenshots: false,
    browserPath: browserBinary,
    rootDir: REPO_ROOT,
  });

  assert.equal(summary.ok, true, JSON.stringify(summary.results, null, 2));
  assert.equal(summary.results.length, 1);
  assert.deepEqual(summary.results[0].errors, []);
  assert.ok(summary.results[0].checks.includes('handshake+theme'));
  assert.ok(summary.results[0].checks.some((c) => c.startsWith('diffPanel(')));
});
