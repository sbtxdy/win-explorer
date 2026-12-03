import test from 'node:test';
import { collectSchemaIssues } from '../scripts/doctor.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readImagePreviewDataUrl, readQuickLookPreview, validateWindowsEntryName } from '../server/file-preview.mjs';
import { readDirectoryEntries } from '../server/fs-browse.mjs';
import { buildInlineItems } from '../server/inline-card.mjs';
import { resetRemoteProbeState } from '../server/paths.mjs';
import { inspectPastedImagesCache, normalizeDraftInput, validateAndNormalizeAnswers } from '../server/questions.mjs';
import { TOOLS, createToolHandler } from '../server/tools/index.mjs';
import { ONE_PX_PNG, makeTempDir } from './helpers/fixtures.mjs';
import { SAMPLE_DRIVES, createToolHarness } from './helpers/tool-harness.mjs';

test('show_files_inline warns in model text for unexpected missing paths and resolves baseDir', async () => {
  const tmpDir = makeTempDir();
  try {
    const sub = path.join(tmpDir, 'src');
    fs.mkdirSync(sub);
    const existing = path.join(sub, 'ok.mjs');
    fs.writeFileSync(existing, 'export {}', 'utf8');
    const missing = path.join(sub, 'typo.mjs');
    const deleted = path.join(sub, 'old.mjs');

    const { handle } = createToolHarness(tmpDir);
    const res = await handle('show_files_inline', {
      baseDir: tmpDir,
      items: [
        { path: 'src/ok.mjs', status: 'added' },
        { path: missing, status: 'modified' },
        { path: deleted, status: 'deleted' },
      ],
    });

    assert.equal(res.isError, undefined);
    assert.ok(res.content[0].text.includes('1 个路径不存在'));
    assert.ok(res.content[0].text.includes('typo.mjs'));
    assert.ok(res.content[0].text.includes('勿在卡片下方重复长篇汇报'));
    assert.equal(res.content[0].text.includes('双击'), false);
    assert.equal(res.content[0].text.includes('old.mjs'), false);
    assert.equal(res.structuredContent.items[0].relativePath.replace(/\\/g, '/'), 'src/ok.mjs');

    // Empty paths/items arrays must NOT swallow an explicit directory parameter.
    const dirFallback = await handle('show_files_inline', { directory: sub, paths: [], items: [] });
    assert.equal(dirFallback.isError, undefined);
    assert.equal(dirFallback.structuredContent.items.length, 1);
    assert.equal(dirFallback.structuredContent.items[0].name, 'ok.mjs');

    // Explicit empty paths without directory preserves empty-list semantics.
    const emptyExplicit = await handle('show_files_inline', { paths: [] });
    assert.equal(emptyExplicit.isError, undefined);
    assert.equal(emptyExplicit.structuredContent.items.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('show_files_inline surfaces truncation and omittedCount when exceeding 200 unique items', async () => {
  const tmpDir = makeTempDir();
  try {
    const { handle } = createToolHarness(tmpDir);
    const overLimitItems = Array.from({ length: 205 }, (_, i) => ({
      path: path.join(tmpDir, `file-${i}.txt`),
      status: 'deleted',
    }));
    const truncRes = await handle('show_files_inline', {
      title: '大批量文件',
      items: overLimitItems,
    });
    assert.equal(truncRes.isError, undefined);
    assert.equal(truncRes.structuredContent.items.length, 200);
    assert.equal(truncRes.structuredContent.truncated, true);
    assert.equal(truncRes.structuredContent.omittedCount, 5);
    assert.match(truncRes.content[0].text, /已达 200 项上限，另省略 5 项/);

    // Duplicate inputs exceeding 200 raw items but deduplicating under 200 must NOT report truncation.
    const dupPaths = Array.from({ length: 210 }, (_, i) => path.join(tmpDir, `dup-${i % 10}.txt`));
    const dedupRes = await handle('show_files_inline', { paths: dupPaths });
    assert.equal(dedupRes.isError, undefined);
    assert.equal(dedupRes.structuredContent.items.length, 10);
    assert.equal(dedupRes.structuredContent.truncated, undefined);
    assert.equal(dedupRes.structuredContent.omittedCount, undefined);
    assert.equal(dedupRes.content[0].text.includes('省略'), false);
    assert.equal(dedupRes.content[0].text.includes('截断'), false);

    // Directory mode exceeding 80 entries must report totalCount, 80 cap, and omittedCount in model text & structuredContent.
    const bigDir = path.join(tmpDir, 'many-files');
    fs.mkdirSync(bigDir);
    for (let i = 0; i < 85; i += 1) {
      fs.writeFileSync(path.join(bigDir, `item-${String(i).padStart(3, '0')}.txt`), 'x', 'utf8');
    }
    const dirTruncRes = await handle('show_files_inline', { directory: bigDir });
    assert.equal(dirTruncRes.isError, undefined);
    assert.equal(dirTruncRes.structuredContent.items.length, 80);
    assert.equal(dirTruncRes.structuredContent.truncated, true);
    assert.equal(dirTruncRes.structuredContent.totalCount, 85);
    assert.equal(dirTruncRes.structuredContent.omittedCount, 5);
    assert.match(dirTruncRes.content[0].text, /目录共 85 项，已达 80 项上限，另省略 5 项/);

    const refreshDirRes = await handle('refresh_inline_files', { directory: bigDir });
    assert.equal(refreshDirRes.structuredContent.items.length, 80);
    assert.equal(refreshDirRes.structuredContent.truncated, true);
    assert.equal(refreshDirRes.structuredContent.totalCount, 85);
    assert.equal(refreshDirRes.structuredContent.omittedCount, 5);
    assert.match(refreshDirRes.content[0].text, /共 85 项，已截断省略 5 项/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('open_explorer_browser skips directory scan in artifacts mode and falls back on unreadable default dir', async () => {
  const tmpDir = makeTempDir();
  try {
    const h = createToolHarness(tmpDir);

    const artRes = await h.handle('open_explorer_browser', { mode: 'artifacts' });
    assert.equal(artRes.structuredContent.mode, 'artifacts');
    assert.equal(artRes.structuredContent.listing, null);
    assert.ok(artRes.structuredContent.artifacts);

    const brokenService = {
      ...h.browserService,
      readDefaultDirectory: (reqPath, opts) => {
        return h.browserService.readDirectoryEntries(tmpDir, opts);
      },
    };
    const handleFallback = createToolHandler({
      stateStore: h.stateStore,
      shell: h.shell,
      browserService: brokenService,
    });
    const dirRes = await handleFallback('open_explorer_browser', {});
    assert.equal(dirRes.isError, undefined);
    assert.equal(dirRes.structuredContent.listing.currentPath.toLowerCase(), tmpDir.toLowerCase());

    const missingPath = path.join(tmpDir, 'does-not-exist-dir');
    const missingRes = await handleFallback('open_explorer_browser', { path: missingPath });
    assert.equal(missingRes.isError, undefined);
    assert.ok(missingRes.content[0].text.includes('指定路径不存在'));
    assert.equal(missingRes.content[0].text.includes('双击'), false);
    assert.equal(missingRes.structuredContent.missingRequestedPath, missingPath);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('open_explorer_browser and list_directory avoid sync stat/lstat on UNC and offline network paths', async (t) => {
  const tmpDir = makeTempDir();
  try {
    const h = createToolHarness(tmpDir);
    const origStatSync = fs.statSync;
    const origLstatSync = fs.lstatSync;
    const origAsyncLstat = fs.promises.lstat;
    const remoteSyncHits = [];
    const isRemoteTarget = (target) => {
      const s = String(target);
      return s.startsWith('\\\\offline-nas') || s.toUpperCase().startsWith('Z:');
    };

    t.mock.method(fs, 'statSync', (target, ...rest) => {
      if (isRemoteTarget(target)) remoteSyncHits.push(['statSync', String(target)]);
      return origStatSync(target, ...rest);
    });
    t.mock.method(fs, 'lstatSync', (target, ...rest) => {
      if (isRemoteTarget(target)) remoteSyncHits.push(['lstatSync', String(target)]);
      return origLstatSync(target, ...rest);
    });
    t.mock.method(fs.promises, 'lstat', async (target, ...rest) => {
      if (isRemoteTarget(target)) throw Object.assign(new Error('offline'), { code: 'ENOENT' });
      return origAsyncLstat(target, ...rest);
    });

    const openRes = await h.handle('open_explorer_browser', { path: '\\\\offline-nas\\share\\spec.md:10' });
    assert.equal(openRes.isError, undefined);
    assert.equal(openRes.structuredContent.missingRequestedPath, '\\\\offline-nas\\share\\spec.md:10');

    await assert.rejects(
      () => h.handle('list_directory', { path: 'Z:\\offline-dir\\file.ts:10' }),
      /路径不存在/
    );
    await assert.rejects(
      () => h.handle('show_files_inline', { directory: 'Z:\\offline-dir' }),
      /路径不存在/
    );
    assert.deepEqual(remoteSyncHits, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('action tools validate missing paths, support batch copy, and avoid redundant prefs writes or drive refreshes', async () => {
  const tmpDir = makeTempDir();
  try {
    const f1 = path.join(tmpDir, 'a.txt');
    const f2 = path.join(tmpDir, 'b.txt');
    fs.writeFileSync(f1, 'a', 'utf8');
    fs.writeFileSync(f2, 'b', 'utf8');

    const h = createToolHarness(tmpDir);

    for (const tool of ['reveal_in_explorer', 'open_folder_in_explorer', 'open_in_system', 'open_terminal', 'copy_file_to_clipboard']) {
      const errRes = await h.handle(tool, { path: path.join(tmpDir, 'missing.txt') });
      assert.equal(errRes.isError, true, `${tool} should return isError for missing path`);
    }

    const unknownRes = await h.handle('nonexistent_tool', {});
    assert.equal(unknownRes.isError, true);

    const openRes = await h.handle('open_in_system', { path: f1 });
    assert.ok(openRes.content[0].text.includes('打开方式'));

    await h.handle('open_folder_in_explorer', { path: tmpDir });
    await h.handle('open_folder_in_explorer', { path: f1 });
    await h.handle('open_terminal', { path: tmpDir });
    await h.handle('open_terminal', { path: f1 });
    assert.deepEqual(h.calls.slice(-4), [
      ['open_folder', tmpDir, { isDirectory: true }],
      ['open_folder', f1, { isDirectory: false }],
      ['open_terminal', tmpDir, { isDirectory: true }],
      ['open_terminal', f1, { isDirectory: false }],
    ]);

    const batchRes = await h.handle('copy_file_to_clipboard', { paths: [f1, f2, f1] });
    assert.equal(batchRes.isError, undefined);
    assert.equal(batchRes.structuredContent.count, 2);
    assert.equal(batchRes.structuredContent.paths.length, 2);

    const partial = await h.handle('copy_file_to_clipboard', { paths: [f1, path.join(tmpDir, 'missing.txt')] });
    assert.equal(partial.structuredContent.count, 1);
    assert.equal(partial.structuredContent.skipped, 1);
    assert.deepEqual(partial.structuredContent.paths, [f1]);
    assert.ok(partial.content[0].text.includes('跳过'));

    // Neither showHidden nor pinPath should force a Windows drive cache refresh; no-op prefs should not bump version.
    await h.handle('update_browser_prefs', { showHidden: true, folderDoubleClick: 'reveal' });
    const vAfterToggle = h.stateStore.getVersion();
    await h.handle('update_browser_prefs', { showHidden: true });
    assert.equal(h.stateStore.getVersion(), vAfterToggle, 'No-op prefs update must not write disk');

    const pinRes = await h.handle('update_browser_prefs', { pinPath: tmpDir });
    assert.equal(pinRes.structuredContent.prefs.pinnedPaths.length, 1);
    assert.ok(pinRes.structuredContent.roots.some((r) => r.category === 'pinned'));
    assert.equal(h.getDriveRefreshCalls(), 0, 'Pinning a folder must refresh roots via state version without forcing drive probe');

    const missingPinRes = await h.handle('update_browser_prefs', { pinPath: path.join(tmpDir, 'missing-dir') });
    assert.equal(missingPinRes.isError, true);
    assert.match(missingPinRes.content[0].text, /目录不存在或暂不可访问/);
    const filePinRes = await h.handle('update_browser_prefs', { pinPath: f1 });
    assert.equal(filePinRes.isError, true);
    assert.match(filePinRes.content[0].text, /只能收藏目录/);
    assert.equal(h.stateStore.getState().pinnedPaths.length, 1);

    // Explicit forceRefresh on get_recent_artifacts SHOULD refresh drives.
    await h.handle('get_recent_artifacts', { forceRefresh: true });
    if (process.platform === 'win32') {
      assert.equal(h.getDriveRefreshCalls(), 1);
    }

    assert.equal(new Set(TOOLS.map((tool) => tool.name)).size, TOOLS.length);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ask_card warns on missing ref files, supports allowOverwrite resubmit, and surfaces clipboard truncation', async (t) => {
  const tmpDir = makeTempDir();
  try {
    const refFile = path.join(tmpDir, 'ref.md');
    const missingRef = path.join(tmpDir, 'missing-ref.md');
    const pastedFile = path.join(tmpDir, 'pasted.txt');
    fs.writeFileSync(refFile, '# ref', 'utf8');
    fs.writeFileSync(pastedFile, 'hello', 'utf8');

    const h = createToolHarness(tmpDir);
    h.setClipboardMock({ kind: 'text', paths: [], text: 'clipped...', truncated: true });

    const askRes = await h.handle('ask_card', {
      title: '发布确认',
      files: [refFile, missingRef],
      questions: [
        {
          id: 'env',
          prompt: '发布到哪里？',
          options: [
            { value: 'local', label: '本地插件目录', hint: '立即生效' },
            { value: 'skip', label: '暂不发布' },
          ],
          recommended: 'local',
        },
      ],
    });
    assert.equal(askRes.isError, undefined);
    assert.ok(askRes.content[0].text.includes('1 个参考路径不存在'));
    assert.ok(askRes.content[0].text.includes('missing-ref.md'));
    const cardId = askRes.structuredContent.card.cardId;

    const clipRes = await h.handle('read_clipboard_files', {});
    assert.equal(clipRes.structuredContent.kind, 'text');
    assert.equal(clipRes.structuredContent.truncated, true);

    // parseTextPaths=true turns existing local path lines (including line suffixes) into file items, while normal prose stays text.
    h.setClipboardMock({ kind: 'text', paths: [], text: `"${refFile}:10"\n${pastedFile}#L1-L2`, truncated: false });
    const parsedClip = await h.handle('read_clipboard_files', { parseTextPaths: true });
    assert.equal(parsedClip.structuredContent.kind, 'text_paths');
    assert.equal(parsedClip.structuredContent.items.length, 2);

    h.setClipboardMock({ kind: 'text', paths: [], text: 'just normal notes', truncated: false });
    const plainClip = await h.handle('read_clipboard_files', { parseTextPaths: true });
    assert.equal(plainClip.structuredContent.kind, 'text');
    assert.equal(plainClip.structuredContent.items.length, 0);

    const prefClip = await h.handle('read_clipboard_files', { parseTextPaths: true, preferText: true });
    assert.equal(prefClip.structuredContent.kind, 'text');
    const lastClipCall = h.calls.filter((c) => c[0] === 'read_clipboard').at(-1);
    assert.deepEqual(lastClipCall, ['read_clipboard', h.pastedImagesDir, { preferText: true }]);
    const prevClipCall = h.calls.filter((c) => c[0] === 'read_clipboard').at(-2);
    assert.deepEqual(prevClipCall, ['read_clipboard', h.pastedImagesDir]);

    // UNC and mapped network drive text paths (with or without :line / #L suffixes) must never trigger synchronous fs.lstatSync/statSync.
    const origLstatSync = fs.lstatSync;
    const origStatSync = fs.statSync;
    const syncProbes = [];
    const lstatSpy = t.mock.method(fs, 'lstatSync', (target, ...rest) => {
      syncProbes.push(['lstatSync', String(target)]);
      return origLstatSync(target, ...rest);
    });
    const statSpy = t.mock.method(fs, 'statSync', (target, ...rest) => {
      syncProbes.push(['statSync', String(target)]);
      return origStatSync(target, ...rest);
    });

    const queriesBeforeUnc = h.getShellDriveQueries();
    for (const uncSample of [
      '\\\\offline-host\\share\\spec.md',
      '\\\\offline-host\\share\\spec.md:10',
      'file://offline-host/share/spec.md',
      'file://offline-host/share/spec.md:10',
    ]) {
      h.setClipboardMock({ kind: 'text', paths: [], text: uncSample, truncated: false });
      const uncClip = await h.handle('read_clipboard_files', { parseTextPaths: true });
      assert.equal(uncClip.structuredContent.kind, 'text');
      assert.equal(uncClip.structuredContent.items.length, 0);
    }
    assert.equal(h.getShellDriveQueries(), queriesBeforeUnc, 'UNC paths should short-circuit without probing drives');

    // Marking the real temp file's drive letter as network proves pathExistsAsync is skipped even with :line / #L suffixes.
    const refDrive = refFile[0].toUpperCase();
    h.setDrivesMock([{ letter: refDrive, path: `${refDrive}:\\`, driveType: 'network' }], []);
    for (const netSample of [refFile, `${refFile}:42`, `${refFile}#L10-L20`]) {
      h.setClipboardMock({ kind: 'text', paths: [], text: netSample, truncated: false });
      const netDriveClip = await h.handle('read_clipboard_files', { parseTextPaths: true });
      assert.equal(netDriveClip.structuredContent.kind, 'text');
      assert.equal(netDriveClip.structuredContent.items.length, 0);
    }
    assert.equal(h.getShellDriveQueries(), queriesBeforeUnc + 3);
    assert.deepEqual(syncProbes, [], 'remote/network clipboard text paths must trigger zero sync stat/lstat calls');
    lstatSpy.mock.restore();
    statSpy.mock.restore();
    h.setDrivesMock([], []);

    const missingPhaseRes = await h.handle('submit_question_answer', {
      cardId,
      answers: { env: { selected: ['local'], files: [pastedFile] } },
    });
    assert.equal(missingPhaseRes.isError, true);

    const stateBeforeSend = await h.handle('get_question_state', { cardId });
    assert.equal(stateBeforeSend.structuredContent.submission, null);

    const prepRes = await h.handle('submit_question_answer', {
      cardId,
      phase: 'prepare',
      answers: { env: { selected: ['local'], files: [pastedFile] } },
    });
    assert.equal(prepRes.structuredContent.alreadySubmitted, false);
    assert.ok(prepRes.structuredContent.formattedText.includes('本地插件目录'));
    const firstDeliveryId = prepRes.structuredContent.submission.deliveryId;
    const commitRes = await h.handle('submit_question_answer', {
      cardId,
      phase: 'commit',
      deliveryId: firstDeliveryId,
      deliveredVia: 'message',
    });
    assert.equal(commitRes.isError, undefined);

    // Duplicate prepare without allowOverwrite returns alreadySubmitted=true with original receipt.
    const dupSend = await h.handle('submit_question_answer', {
      cardId,
      phase: 'prepare',
      answers: { env: { selected: ['skip'] } },
    });
    assert.equal(dupSend.structuredContent.alreadySubmitted, true);
    assert.ok(dupSend.structuredContent.formattedText.includes('本地插件目录'));

    // Explicit edit-resubmit with allowOverwrite=true + previousDeliveryId updates persisted submission.
    const overwriteSend = await h.handle('submit_question_answer', {
      cardId,
      phase: 'prepare',
      allowOverwrite: true,
      previousDeliveryId: firstDeliveryId,
      answers: { env: { selected: ['skip'] } },
    });
    assert.equal(overwriteSend.structuredContent.alreadySubmitted, false);
    assert.ok(overwriteSend.structuredContent.formattedText.includes('暂不发布'));
    await h.handle('submit_question_answer', {
      cardId,
      phase: 'commit',
      deliveryId: overwriteSend.structuredContent.submission.deliveryId,
      deliveredVia: 'message',
    });
    const stateAfterEdit = await h.handle('get_question_state', { cardId });
    assert.ok(stateAfterEdit.structuredContent.submission.formattedText.includes('暂不发布'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('all MCP tool schemas pass recursive Gemini-compatible JSON Schema validation', () => {
  for (const tool of TOOLS) {
    assert.deepEqual(collectSchemaIssues(tool.inputSchema, tool.name), []);
  }
  const askCard = TOOLS.find((tool) => tool.name === 'ask_card');
  const optsDesc = askCard.inputSchema.properties.questions.items.properties.options.description;
  const filesDesc = askCard.inputSchema.properties.files.description;
  assert.equal(optsDesc.includes('兼容'), false);
  assert.equal(filesDesc.includes('兼容'), false);
  assert.equal(optsDesc.includes('{ label'), false);
  assert.equal(filesDesc.includes('{ path'), false);
  assert.match(askCard.description, /禁止空正文提前调用/);
  const inlineTool = TOOLS.find((tool) => tool.name === 'show_files_inline');
  assert.match(inlineTool.inputSchema.properties.paths.description, /baseDir/);
  assert.match(inlineTool.inputSchema.properties.directory.description, /最近产出/);
  assert.match(inlineTool.description, /禁止空正文提前调用/);
});

test('CF_HDROP clipboard files and all path-probing tools stay async and bound offline UNC/network probes', async (t) => {
  const tmpDir = makeTempDir();
  try {
    const h = createToolHarness(tmpDir);
    h.setDrivesMock([
      { letter: 'C', path: 'C:\\', driveType: 'fixed' },
      { letter: 'Z', path: 'Z:\\', driveType: 'network' },
    ], []);

    const origStatSync = fs.statSync;
    const origLstatSync = fs.lstatSync;
    const origAsyncLstat = fs.promises.lstat;
    const origAsyncStat = fs.promises.stat;
    const remoteSyncHits = [];
    const isRemote = (target) => {
      const s = String(target);
      return s.startsWith('\\\\offline-nas') || s.toUpperCase().startsWith('Z:');
    };

    t.mock.method(fs, 'statSync', (target, ...rest) => {
      if (isRemote(target)) remoteSyncHits.push(['statSync', String(target)]);
      return origStatSync(target, ...rest);
    });
    t.mock.method(fs, 'lstatSync', (target, ...rest) => {
      if (isRemote(target)) remoteSyncHits.push(['lstatSync', String(target)]);
      return origLstatSync(target, ...rest);
    });
    const remoteAsyncHits = [];
    t.mock.method(fs.promises, 'lstat', (target, ...rest) => {
      if (isRemote(target)) {
        remoteAsyncHits.push(String(target));
        return new Promise(() => {});
      }
      return origAsyncLstat(target, ...rest);
    });
    t.mock.method(fs.promises, 'stat', (target, ...rest) => {
      if (isRemote(target)) return new Promise(() => {});
      return origAsyncStat(target, ...rest);
    });

    // CF_HDROP paths containing offline UNC and offline mapped drive must not block sync or hang indefinitely.
    h.setClipboardMock({
      kind: 'files',
      paths: ['\\\\offline-nas\\share\\a.pdf', 'Z:\\offline\\b.docx'],
      text: '',
      truncated: false,
    });
    const started = Date.now();
    const clipRes = await h.handle('read_clipboard_files', {});
    assert.equal(clipRes.structuredContent.kind, 'files');
    assert.equal(clipRes.structuredContent.items.length, 2);
    assert.equal(clipRes.structuredContent.items[0].exists, false);
    assert.equal(clipRes.structuredContent.items[1].exists, false);
    assert.ok(Date.now() - started < 2500, 'offline CF_HDROP paths should settle quickly within remote timeout');

    // Keep hanging remote promises active across inline card, refresh, ask_card, and submit_question_answer.
    const cardsStarted = Date.now();
    // Immediate repeat probe to already-timed-out Z: hits short-TTL negative cache without issuing another lstat.
    remoteAsyncHits.length = 0;
    const cachedInlineRes = await h.handle('show_files_inline', {
      paths: ['Z:\\offline\\cached-skip.txt'],
    });
    assert.equal(cachedInlineRes.structuredContent.items[0].exists, false);
    assert.equal(remoteAsyncHits.length, 0, 'timed-out remote root should short-circuit repeat probes via negative cache');

    // Reset cache to verify single-probe #L behavior for inline card and ask_card independently.
    resetRemoteProbeState();
    remoteAsyncHits.length = 0;
    const inlineRes = await h.handle('show_files_inline', {
      baseDir: '\\\\offline-nas\\share',
      paths: ['\\\\offline-nas\\share\\x.txt', 'Z:\\offline\\y.ts#L10'],
    });
    assert.equal(inlineRes.structuredContent.items.length, 2);
    assert.equal(inlineRes.structuredContent.items[0].exists, false);
    assert.equal(inlineRes.structuredContent.items[1].exists, false);
    assert.equal(inlineRes.structuredContent.items[1].name, 'y.ts');
    assert.equal(inlineRes.structuredContent.items[1].ext, '.ts');
    assert.equal(
      remoteAsyncHits.filter((p) => p.toUpperCase().startsWith('Z:\\OFFLINE\\Y.TS')).length,
      1,
      'inline card timed-out remote #L path must not probe twice'
    );
    assert.equal(h.stateStore.getState().recentDirs.length, 0, 'remote sourceDir must not be recorded into recentDirs');

    const refreshRes = await h.handle('refresh_inline_files', {
      paths: ['\\\\offline-nas\\share\\x.txt', 'Z:\\offline\\x.txt'],
    });
    assert.equal(refreshRes.structuredContent.items.length, 2);
    assert.equal(refreshRes.structuredContent.items[0].exists, false);
    assert.equal(refreshRes.structuredContent.items[1].exists, false);

    resetRemoteProbeState();
    remoteAsyncHits.length = 0;
    const askRes = await h.handle('ask_card', {
      title: '异步校验',
      files: ['\\\\offline-nas\\share\\spec.md', 'Z:\\offline\\ref.md#L5'],
      questions: [{ id: 'q1', prompt: '说明', type: 'text' }],
    });
    assert.equal(askRes.isError, undefined);
    assert.equal(askRes.structuredContent.card.files.length, 2);
    assert.equal(askRes.structuredContent.card.files[0].exists, false);
    assert.equal(askRes.structuredContent.card.files[1].exists, false);
    assert.equal(askRes.structuredContent.card.files[1].name, 'ref.md');
    assert.equal(askRes.structuredContent.card.files[1].ext, '.md');
    assert.equal(
      remoteAsyncHits.filter((p) => p.toUpperCase().startsWith('Z:\\OFFLINE\\REF.MD')).length,
      1,
      'ask_card timed-out remote #L path must not probe twice'
    );

    const submitRes = await h.handle('submit_question_answer', {
      cardId: askRes.structuredContent.card.cardId,
      answers: { q1: { text: 'ok', files: ['Z:\\offline\\ref.png', '\\\\offline-nas\\share\\clip.pdf#L2'] } },
      extraFiles: ['\\\\offline-nas\\share\\extra.txt', 'Z:\\offline\\b.docx'],
      phase: 'prepare',
    });
    assert.equal(submitRes.isError, undefined);
    assert.equal(submitRes.structuredContent.submission.extraFiles.length, 2);
    assert.ok(
      Date.now() - cardsStarted < 4500,
      'show_files_inline / refresh_inline_files / ask_card / submit_question_answer must bound hanging remote probes'
    );

    // Keep hanging remote promises active across ALL remaining fallback & explicit action tools (run concurrently).
    const localFile = path.join(tmpDir, 'keep-local.txt');
    fs.writeFileSync(localFile, 'local', 'utf8');
    const actionsStarted = Date.now();
    const [
      openBrowserRes,
      mixedCopyRes,
      remoteCopyRes,
      pinRemoteRes,
      revealRes,
      openFolderRes,
      openSysRes,
      openTermRes,
      listErr,
      dirInlineErr,
    ] = await Promise.all([
      h.handle('open_explorer_browser', { path: 'Z:\\offline\\dir' }),
      h.handle('copy_file_to_clipboard', {
        paths: [localFile, 'Z:\\offline\\gone.txt', '\\\\offline-nas\\share\\gone.pdf'],
      }),
      h.handle('copy_file_to_clipboard', { path: '\\\\offline-nas\\share\\x.txt' }),
      h.handle('update_browser_prefs', { pinPath: 'Z:\\offline\\dir' }),
      h.handle('reveal_in_explorer', { path: '\\\\offline-nas\\share\\x.txt' }),
      h.handle('open_folder_in_explorer', { path: 'Z:\\offline\\dir' }),
      h.handle('open_in_system', { path: '\\\\offline-nas\\share\\x.txt' }),
      h.handle('open_terminal', { path: 'Z:\\offline\\dir' }),
      h.handle('list_directory', { path: 'Z:\\offline\\dir' }).catch((e) => e),
      h.handle('show_files_inline', { directory: 'Z:\\offline\\dir' }).catch((e) => e),
    ]);

    assert.equal(openBrowserRes.isError, undefined);
    assert.equal(openBrowserRes.structuredContent.missingRequestedPath, 'Z:\\offline\\dir');
    assert.equal(mixedCopyRes.isError, undefined);
    assert.equal(mixedCopyRes.structuredContent.count, 1);
    assert.equal(mixedCopyRes.structuredContent.skipped, 2);
    assert.deepEqual(mixedCopyRes.structuredContent.paths, [localFile]);
    assert.equal(remoteCopyRes.isError, true);
    assert.equal(pinRemoteRes.isError, true);
    assert.match(pinRemoteRes.content[0].text, /无法收藏/);
    assert.equal(h.stateStore.getState().pinnedPaths.length, 0);
    assert.equal(revealRes.isError, true);
    assert.equal(openFolderRes.isError, true);
    assert.equal(openSysRes.isError, true);
    assert.equal(openTermRes.isError, true);
    assert.match(listErr instanceof Error ? listErr.message : '', /路径不存在/);
    assert.match(dirInlineErr instanceof Error ? dirInlineErr.message : '', /路径不存在/);
    assert.ok(
      Date.now() - actionsStarted < 5500,
      'all remaining browser/action/directory tools must bound hanging offline remote probes well below 15s RPC timeout'
    );
    assert.deepEqual(remoteSyncHits, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('read_clipboard_files and pick_local_files report truncation metadata when exceeding attachment limit', async () => {
  const tmpDir = makeTempDir();
  try {
    const h = createToolHarness(tmpDir);
    const files = [];
    for (let i = 0; i < 20; i += 1) {
      const p = path.join(tmpDir, `item-${i}.txt`);
      fs.writeFileSync(p, `item-${i}`, 'utf8');
      files.push(p);
    }

    h.setClipboardMock({ kind: 'files', paths: files, text: '', truncated: false });
    const clipRes = await h.handle('read_clipboard_files', {});
    assert.equal(clipRes.structuredContent.items.length, 15);
    assert.equal(clipRes.structuredContent.truncated, true);
    assert.equal(clipRes.structuredContent.omittedCount, 5);
    assert.equal(clipRes.structuredContent.truncatedBySource, undefined);

    h.setClipboardMock({ kind: 'files', paths: files, text: '', truncated: true });
    const clipBulkRes = await h.handle('read_clipboard_files', {});
    assert.equal(clipBulkRes.structuredContent.items.length, 15);
    assert.equal(clipBulkRes.structuredContent.truncated, true);
    assert.equal(clipBulkRes.structuredContent.omittedCount, 5);
    assert.equal(clipBulkRes.structuredContent.truncatedBySource, true);

    h.setPickFilesMock({ cancelled: false, paths: files });
    const pickRes = await h.handle('pick_local_files', { multiple: true });
    assert.equal(pickRes.structuredContent.items.length, 15);
    assert.equal(pickRes.structuredContent.truncated, true);
    assert.equal(pickRes.structuredContent.omittedCount, 5);

    const exactUnique = [...files.slice(0, 15), files[0].toUpperCase(), files[1].toUpperCase(), files[2].toUpperCase()];
    h.setPickFilesMock({ cancelled: false, paths: exactUnique });
    const pickExactRes = await h.handle('pick_local_files', { multiple: true });
    assert.equal(pickExactRes.structuredContent.items.length, 15);
    assert.equal(pickExactRes.structuredContent.truncated, false);
    assert.equal(pickExactRes.structuredContent.omittedCount, undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveKnownDrives delegates to getDrives(false) TTL instead of stale getCachedDrives, and create_directory/rename_entry avoid redundant re-probes', async () => {
  const tmpDir = makeTempDir();
  try {
    const h = createToolHarness(tmpDir);
    const { resolveKnownDrives } = await import('../server/tools/common.mjs');
    const pathsMod = await import('../server/paths.mjs');
    assert.equal('isDirectoryPath' in pathsMod, false, 'unused sync isDirectoryPath helper should stay removed');

    const staleCached = [{ letter: 'C', path: 'C:\\', driveType: 'fixed' }];
    const freshLive = [
      { letter: 'C', path: 'C:\\', driveType: 'fixed' },
      { letter: 'Z', path: 'Z:\\', driveType: 'network' },
    ];
    h.setDrivesMock(freshLive, staleCached);

    const before = h.getShellDriveQueries();
    const resolved = await resolveKnownDrives(h.shell);
    assert.equal(h.getShellDriveQueries(), before + 1);
    assert.equal(resolved.some((d) => d.letter === 'Z' && d.driveType === 'network'), true);

    // Newly mapped network drive must be recognized even when getCachedDrives still has only C:.
    const netTrash = await h.handle('trash_entries', { paths: ['Z:\\mapped\\late.txt'] });
    assert.equal(netTrash.isError, true);
    assert.match(netTrash.content[0].text, /网络路径不支持安全移入回收站/);

    // Exception in getDrives(false) gracefully falls back to getCachedDrives().
    const fallbackResolved = await resolveKnownDrives({
      getDrives: async () => {
        throw new Error('probe failed');
      },
      getCachedDrives: () => staleCached,
    });
    assert.deepEqual(fallbackResolved, staleCached);

    // create_directory & rename_entry must not re-probe drives when initialDrives came back empty.
    h.setDrivesMock([], []);
    const beforeCreate = h.getShellDriveQueries();
    const mkRes = await h.handle('create_directory', { parentDir: tmpDir, name: 'single-probe-dir' });
    assert.equal(mkRes.isError, undefined);
    assert.equal(h.getShellDriveQueries(), beforeCreate + 1);

    const createdPath = mkRes.structuredContent.path;
    const beforeRename = h.getShellDriveQueries();
    const rnRes = await h.handle('rename_entry', { path: createdPath, newName: 'single-probe-dir-2' });
    assert.equal(rnRes.isError, undefined);
    assert.equal(h.getShellDriveQueries(), beforeRename + 1);
  } finally {
    resetRemoteProbeState();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ask_card surfaces reference file truncation and omittedCount when exceeding 20 unique files', async () => {
  const tmpDir = makeTempDir();
  try {
    const h = createToolHarness(tmpDir);
    const files = Array.from({ length: 23 }, (_, i) => {
      const p = path.join(tmpDir, `ref-${i}.md`);
      fs.writeFileSync(p, `# ${i}`, 'utf8');
      return { path: p };
    });
    const res = await h.handle('ask_card', {
      title: '参考文件截断测试',
      files,
      questions: [{ prompt: '确认方案？', type: 'text' }],
    });
    assert.equal(res.isError, undefined);
    assert.equal(res.structuredContent.card.files.length, 20);
    assert.equal(res.structuredContent.filesTruncated, true);
    assert.equal(res.structuredContent.filesOmittedCount, 3);
    assert.match(res.content[0].text, /参考文件已达 20 项上限，另省略 3 项/);

    // Reconnect recovery via get_question_state(cardInput) must preserve filesTruncated and filesOmittedCount.
    const reconnectRes = await h.handle('get_question_state', {
      cardInput: {
        title: '参考文件截断测试',
        files,
        questions: [{ prompt: '确认方案？', type: 'text' }],
      },
    });
    assert.equal(reconnectRes.isError, undefined);
    assert.equal(reconnectRes.structuredContent.card.cardId, res.structuredContent.card.cardId);
    assert.equal(reconnectRes.structuredContent.filesTruncated, true);
    assert.equal(reconnectRes.structuredContent.filesOmittedCount, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('update_browser_prefs rejects pinning past 50 favorites instead of silently truncating', async () => {
  const tmpDir = makeTempDir();
  try {
    const h = createToolHarness(tmpDir);
    const dirs = Array.from({ length: 51 }, (_, i) => {
      const d = path.join(tmpDir, `pin-${i}`);
      fs.mkdirSync(d);
      return d;
    });
    h.stateStore.mutate((draft) => {
      draft.pinnedPaths = dirs.slice(0, 50);
      return true;
    });
    const versionAtCap = h.stateStore.getVersion();

    // 51st distinct directory must return an explicit error and avoid mutating state.
    const overCapRes = await h.handle('update_browser_prefs', { pinPath: dirs[50] });
    assert.equal(overCapRes.isError, true);
    assert.match(overCapRes.content[0].text, /50 个上限/);
    assert.equal(h.stateStore.getVersion(), versionAtCap);
    assert.equal(h.stateStore.getState().pinnedPaths.length, 50);

    // Re-pinning an already pinned directory at cap remains idempotent.
    const dupPinRes = await h.handle('update_browser_prefs', { pinPath: dirs[0] });
    assert.equal(dupPinRes.isError, undefined);
    assert.equal(dupPinRes.structuredContent.prefs.pinnedPaths.length, 50);

    // Replacing one slot via simultaneous unpinPath + pinPath succeeds.
    const swapRes = await h.handle('update_browser_prefs', { unpinPath: dirs[0], pinPath: dirs[50] });
    assert.equal(swapRes.isError, undefined);
    assert.equal(swapRes.structuredContent.prefs.pinnedPaths.length, 50);
    assert.equal(swapRes.structuredContent.prefs.pinnedPaths.includes(dirs[50]), true);
    assert.equal(swapRes.structuredContent.prefs.pinnedPaths.includes(dirs[0]), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('MRU persistence failures degrade gracefully for show_files_inline, open_explorer_browser, and list_directory', async (t) => {
  const dir = makeTempDir();
  try {
    const docsDir = path.join(dir, 'docs');
    fs.mkdirSync(docsDir);
    const sample = path.join(docsDir, 'note.md');
    fs.writeFileSync(sample, '# ok', 'utf8');
    const h = createToolHarness(dir, { drives: SAMPLE_DRIVES });
    const warnings = [];
    t.mock.method(process.stderr, 'write', (chunk) => {
      warnings.push(String(chunk));
      return true;
    });
    h.stateStore.recordRecentDir = async () => {
      throw new Error('lock timed out');
    };
    h.stateStore.setLastPath = () => {
      throw new Error('lock timed out');
    };

    const inlineList = await h.handle('show_files_inline', { paths: [sample] });
    assert.equal(inlineList.isError, undefined);
    assert.equal(inlineList.structuredContent.items.length, 1);

    const inlineDir = await h.handle('show_files_inline', { directory: docsDir });
    assert.equal(inlineDir.isError, undefined);
    assert.equal(inlineDir.structuredContent.items.length, 1);

    const browserOpen = await h.handle('open_explorer_browser', { path: docsDir });
    assert.equal(browserOpen.isError, undefined);
    assert.equal(browserOpen.structuredContent.listing.totalCount, 1);

    const listed = await h.handle('list_directory', { path: docsDir });
    assert.equal(listed.isError, undefined);
    assert.equal(listed.structuredContent.listing.totalCount, 1);
    assert.ok(warnings.length >= 4, 'degraded MRU failures should log stderr warnings');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('question drafts persist until submit, protect referenced screenshots from prune, and image preview/picker return data URLs', async () => {
  const tmpDir = makeTempDir();
  try {
    const h = createToolHarness(tmpDir, { drives: SAMPLE_DRIVES });
    const imgFile = path.join(h.pastedImagesDir, 'clipboard-20261127-120000-abcdef.png');
    const orphanImg = path.join(h.pastedImagesDir, 'clipboard-20261127-110000-orphan.png');
    fs.writeFileSync(imgFile, ONE_PX_PNG);
    fs.writeFileSync(orphanImg, ONE_PX_PNG);

    const ask = await h.handle('ask_card', {
      title: '草稿测试',
      questions: [
        { id: 'q1', prompt: '选择方案', options: ['A', 'B'] },
        { id: 'q2', prompt: '补充说明', type: 'text' },
      ],
    });
    const cardId = ask.structuredContent.card.cardId;

    const saveDraft = await h.handle('save_question_draft', {
      cardId,
      answers: {
        q1: { selected: [], customOpen: true, custom: '我的想法', files: [imgFile] },
        q2: { text: '未完成草稿', files: [] },
      },
      extraFiles: [],
    });
    assert.equal(saveDraft.structuredContent.saved, true);

    const stateRes = await h.handle('get_question_state', { cardId });
    assert.equal(stateRes.structuredContent.submission, null);
    assert.equal(stateRes.structuredContent.draft.answers.q1.custom, '我的想法');
    assert.equal(stateRes.structuredContent.draft.answers.q1.customOpen, true);
    assert.equal(stateRes.structuredContent.draft.answers.q2.text, '未完成草稿');

    // Draft-referenced screenshot is protected from cache prune while orphan screenshot is pruned.
    const cacheBefore = inspectPastedImagesCache(h.pastedImagesDir, {
      keepPaths: h.questionStore.getReferencedFilePaths(),
    });
    assert.equal(cacheBefore.totalCount, 2);
    assert.equal(cacheBefore.unreferencedCount, 1);

    const pruned = await h.handle('manage_pasted_cache', { action: 'prune' });
    assert.equal(pruned.structuredContent.removed, 1);
    assert.equal(fs.existsSync(imgFile), true, 'draft screenshot must be preserved');
    assert.equal(fs.existsSync(orphanImg), false, 'orphan screenshot must be pruned');

    // Image preview returns data URL.
    const prev = await h.handle('get_image_preview', { path: imgFile, maxDim: 160 });
    assert.equal(prev.isError, undefined);
    assert.ok(prev.structuredContent.dataUrl.startsWith('data:image/png;base64,'));

    // Native file picker returns resolved items with thumbDataUrl for images.
    h.setPickFilesMock({ cancelled: false, paths: [imgFile] });
    const picked = await h.handle('pick_local_files', { multiple: true });
    assert.equal(picked.structuredContent.cancelled, false);
    assert.equal(picked.structuredContent.items.length, 1);
    assert.ok(picked.structuredContent.items[0].thumbDataUrl.startsWith('data:image/png;base64,'));

    // Submitting clears draft.
    const draftPrep = await h.handle('submit_question_answer', {
      cardId,
      phase: 'prepare',
      answers: { q1: { selected: ['o1'] }, q2: { text: '最终提交' } },
    });
    assert.equal(draftPrep.isError, undefined);
    const afterSub = await h.handle('get_question_state', { cardId });
    assert.equal(afterSub.structuredContent.draft, null);
    assert.ok(afterSub.structuredContent.submission);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('tools expose drive labels, recursive search, persisted sort/terminal prefs, guarded file operations, Quick Look, and inline rescans', async () => {
  const tmpDir = makeTempDir();
  try {
    const h = createToolHarness(tmpDir, { drives: SAMPLE_DRIVES });
    fs.mkdirSync(path.join(tmpDir, 'src', 'nested'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'node_modules', 'pkg'), { recursive: true });
    const deepFile = path.join(tmpDir, 'src', 'nested', 'needle-feature.ts');
    const ignoredFile = path.join(tmpDir, 'node_modules', 'pkg', 'needle-ignored.ts');
    fs.writeFileSync(deepFile, 'export const ok = true;\n// line 2', 'utf8');
    fs.writeFileSync(ignoredFile, 'ignored', 'utf8');

    // Drive volume label appears in quick roots.
    const roots = await h.browserService.getQuickRoots(true);
    const cRoot = roots.find((r) => r.path === 'C:\\');
    assert.ok(cRoot);
    assert.equal(cRoot.label, 'C: System');

    // Recursive search finds nested file with relativePath and skips node_modules.
    const recList = await readDirectoryEntries(tmpDir, {
      query: 'needle',
      recursive: true,
    });
    assert.equal(recList.recursive, true);
    assert.equal(recList.entries.length, 1);
    assert.equal(recList.entries[0].name, 'needle-feature.ts');
    assert.equal(recList.entries[0].relativePath.replace(/\\/g, '/'), 'src/nested/needle-feature.ts');

    // Persisted sort & terminal preferences.
    await h.handle('list_directory', { path: tmpDir, sortBy: 'mtime', sortDir: 'desc', saveSort: true });
    assert.equal(h.stateStore.getState().sortBy, 'mtime');
    assert.equal(h.stateStore.getState().sortDir, 'desc');

    await h.handle('update_browser_prefs', { terminalApp: 'gitbash', wtMode: 'new_window' });
    await h.handle('open_terminal', { path: tmpDir });
    const termCall = h.calls.find((c) => c[0] === 'open_terminal');
    assert.equal(termCall[2].terminalApp, 'gitbash');
    assert.equal(termCall[2].wtMode, 'new_window');

    // Local reversible file operations: create_directory, rename_entry, trash_entries.
    assert.equal(validateWindowsEntryName('CON').ok, false);
    assert.equal(validateWindowsEntryName('bad:name').ok, false);

    const created = await h.handle('create_directory', { parentDir: tmpDir, name: 'docs-out' });
    assert.equal(created.isError, undefined);
    assert.equal(fs.existsSync(created.structuredContent.path), true);

    const dupCreate = await h.handle('create_directory', { parentDir: tmpDir, name: 'docs-out' });
    assert.equal(dupCreate.isError, true);

    const renamed = await h.handle('rename_entry', { path: created.structuredContent.path, newName: 'Docs-Renamed' });
    assert.equal(renamed.isError, undefined);
    assert.equal(fs.existsSync(renamed.structuredContent.newPath), true);

    const rootTrash = await h.handle('trash_entries', { paths: ['C:\\'] });
    assert.equal(rootTrash.isError, true);

    const trashed = await h.handle('trash_entries', { paths: [renamed.structuredContent.newPath] });
    assert.equal(trashed.isError, undefined);
    assert.equal(trashed.structuredContent.count, 1);
    assert.equal(fs.existsSync(renamed.structuredContent.newPath), false);

    // Quick Look preview on text & directory.
    const textPreview = await readQuickLookPreview(deepFile);
    assert.equal(textPreview.ok, true);
    assert.equal(textPreview.preview.kind, 'text');
    assert.ok(textPreview.preview.text.includes('export const ok = true'));
    assert.equal(textPreview.preview.lineCount, 2);

    const dirPreview = await h.handle('preview_file_content', { path: path.join(tmpDir, 'src') });
    assert.equal(dirPreview.structuredContent.preview.kind, 'directory');
    assert.equal(dirPreview.structuredContent.preview.childCount, 1);

    // Inline card directory mode rescan picks up newly added files.
    const inlineInit = await h.handle('show_files_inline', { directory: path.join(tmpDir, 'src', 'nested') });
    assert.equal(inlineInit.structuredContent.sourceMode, 'directory');
    assert.equal(inlineInit.structuredContent.items.length, 1);
    fs.writeFileSync(path.join(tmpDir, 'src', 'nested', 'new-file.md'), '# hi', 'utf8');
    const inlineRefresh = await h.handle('refresh_inline_files', { directory: inlineInit.structuredContent.sourceDirectory });
    assert.equal(inlineRefresh.structuredContent.mode, 'directory');
    assert.equal(inlineRefresh.structuredContent.items.length, 2);

    // Inline card artifacts mode starts empty and rescans new conversations/files immediately (bypassing 5s cache).
    const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
    const fakeAppData = path.join(tmpDir, 'antigravity-data');
    const fakeBrain = path.join(fakeAppData, 'brain');
    fs.mkdirSync(fakeBrain, { recursive: true });
    process.env.ANTIGRAVITY_APP_DATA_DIR = fakeAppData;
    try {
      const artInit = await h.handle('show_files_inline', {});
      assert.equal(artInit.structuredContent.sourceMode, 'artifacts');
      assert.equal(artInit.structuredContent.items.length, 0);

      const conv1 = path.join(fakeBrain, 'conv-1');
      fs.mkdirSync(conv1, { recursive: true });
      fs.writeFileSync(path.join(conv1, 'report.md'), '# report', 'utf8');
      const artRef1 = await h.handle('refresh_inline_files', { mode: 'artifacts' });
      assert.equal(artRef1.structuredContent.mode, 'artifacts');
      assert.equal(artRef1.structuredContent.items.length, 1);
      assert.equal(artRef1.structuredContent.items[0].name, 'report.md');

      const conv2 = path.join(fakeBrain, 'conv-2');
      fs.mkdirSync(conv2, { recursive: true });
      fs.writeFileSync(path.join(conv2, 'summary.txt'), 'done', 'utf8');
      const artRef2 = await h.handle('refresh_inline_files', { mode: 'artifacts' });
      assert.equal(artRef2.structuredContent.mode, 'artifacts');
      assert.equal(artRef2.structuredContent.items.length, 2);
    } finally {
      if (prevAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
      else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('trash_entries blocks UNC, network, removable and RAM drives; image previews skip GDI+ for large WebP and remote files', async () => {
  const tmpDir = makeTempDir();
  try {
    const h = createToolHarness(tmpDir, { drives: SAMPLE_DRIVES });

    // P0-2: UNC and mapped network drives are rejected before touching Recycle Bin.
    const uncTrash = await h.handle('trash_entries', { paths: ['\\\\server\\share\\secret.txt'] });
    assert.equal(uncTrash.isError, true);
    assert.match(uncTrash.content[0].text, /网络路径不支持安全移入回收站/);

    const netDriveTrash = await h.handle('trash_entries', { paths: ['Z:\\mapped\\file.txt'] });
    assert.equal(netDriveTrash.isError, true);
    assert.match(netDriveTrash.content[0].text, /网络路径不支持安全移入回收站/);

    // P0: removable (USB/SD) and ramdisk drives must also be blocked to prevent silent permanent deletion.
    const extendedDrives = [
      { letter: 'C', path: 'C:\\', driveType: 'fixed', label: 'System' },
      { letter: 'E', path: 'E:\\', driveType: 'removable', label: 'USB' },
      { letter: 'R', path: 'R:\\', driveType: 'ramdisk', label: 'RAM' },
      { letter: 'Z', path: 'Z:\\', driveType: 'network', label: '' },
    ];
    h.shell.getCachedDrives = () => extendedDrives;
    h.shell.getDrives = async () => extendedDrives;
    const usbTrash = await h.handle('trash_entries', { paths: ['E:\\usb\\secret.txt'] });
    assert.equal(usbTrash.isError, true);
    assert.match(usbTrash.content[0].text, /非本地固定磁盘不支持安全移入回收站/);

    const ramTrash = await h.handle('trash_entries', { paths: ['R:\\temp\\secret.txt'] });
    assert.equal(ramTrash.isError, true);
    assert.match(ramTrash.content[0].text, /非本地固定磁盘不支持安全移入回收站/);
    assert.equal(h.calls.filter((c) => c[0] === 'move_to_recycle_bin').length, 0);

    // P0-4: large .webp (>200KB) skips GDI+ makeImageThumb and reads directly as data:image/webp.
    const bigWebp = path.join(tmpDir, 'large.webp');
    fs.writeFileSync(bigWebp, Buffer.alloc(220 * 1024, 0x52));
    const webpRes = await readImagePreviewDataUrl(bigWebp, { maxDim: 160, shell: h.shell });
    assert.equal(webpRes.ok, true);
    assert.ok(webpRes.dataUrl.startsWith('data:image/webp;base64,'));
    assert.equal(h.calls.filter((c) => c[0] === 'make_image_thumb').length, 0, '.webp must not be sent to GDI+');

    // P0-4: remote image skips STA makeImageThumb and caps >200KB remote thumbnails.
    const bigPng = path.join(tmpDir, 'big.png');
    fs.writeFileSync(bigPng, Buffer.alloc(220 * 1024, 0x89));
    const remoteThumbRes = await readImagePreviewDataUrl(bigPng, {
      maxDim: 160,
      shell: h.shell,
      isRemote: true,
    });
    assert.equal(remoteThumbRes.ok, false);
    assert.equal(h.calls.filter((c) => c[0] === 'make_image_thumb').length, 0, 'remote image must skip STA makeImageThumb');

    // P0-4: pick_local_files skips thumbnail generation for network drive paths.
    h.setPickFilesMock({ cancelled: false, paths: ['Z:\\remote-shot.png'] });
    const pickedRemote = await h.handle('pick_local_files', { multiple: true });
    assert.equal(pickedRemote.structuredContent.cancelled, false);
    assert.equal(h.calls.filter((c) => c[0] === 'make_image_thumb').length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('create_directory and rename_entry bound stalled remote/network existence probes and write I/O', async (t) => {
  const tmpDir = makeTempDir();
  try {
    const h = createToolHarness(tmpDir, { drives: SAMPLE_DRIVES });
    const handleFastTimeout = createToolHandler({
      stateStore: h.stateStore,
      questionStore: h.questionStore,
      pastedImagesDir: h.pastedImagesDir,
      shell: h.shell,
      browserService: h.browserService,
      remoteTimeoutMs: 40,
    });

    const fakeDirStat = { isSymbolicLink: () => false, isDirectory: () => true };
    const fakeFileStat = { isSymbolicLink: () => false, isDirectory: () => false };
    const origLstat = fs.promises.lstat;
    const origMkdir = fs.promises.mkdir;
    const origRename = fs.promises.rename;

    t.mock.method(fs.promises, 'lstat', (target, ...rest) => {
      const p = String(target);
      if (p === '\\\\offline-nas\\share' || p === 'Z:\\share') return Promise.resolve(fakeDirStat);
      if (p === '\\\\offline-nas\\share\\src.txt' || p === 'Z:\\share\\src.txt') return Promise.resolve(fakeFileStat);
      if (p === '\\\\offline-nas\\share\\stall-probe' || p === '\\\\offline-nas\\share\\stall-target.txt') {
        return new Promise(() => {});
      }
      if (p === 'Z:\\share\\stall-mkdir' || p === 'Z:\\share\\dst.txt') {
        const err = new Error('ENOENT');
        err.code = 'ENOENT';
        return Promise.reject(err);
      }
      return origLstat(target, ...rest);
    });
    t.mock.method(fs.promises, 'mkdir', (target, ...rest) => {
      if (String(target) === 'Z:\\share\\stall-mkdir') return new Promise(() => {});
      return origMkdir(target, ...rest);
    });
    t.mock.method(fs.promises, 'rename', (from, to, ...rest) => {
      if (String(from) === 'Z:\\share\\src.txt' && String(to) === 'Z:\\share\\dst.txt') {
        return new Promise(() => {});
      }
      return origRename(from, to, ...rest);
    });

    resetRemoteProbeState();
    const started = Date.now();
    const mkdirProbeTimeout = await handleFastTimeout('create_directory', {
      parentDir: '\\\\offline-nas\\share',
      name: 'stall-probe',
    });
    assert.equal(mkdirProbeTimeout.isError, true);
    assert.match(mkdirProbeTimeout.content[0].text, /新建文件夹超时（网络路径暂不可达）：stall-probe/);

    const mkdirWriteTimeout = await handleFastTimeout('create_directory', {
      parentDir: 'Z:\\share',
      name: 'stall-mkdir',
    });
    assert.equal(mkdirWriteTimeout.isError, true);
    assert.match(mkdirWriteTimeout.content[0].text, /新建文件夹超时（网络路径暂不可达）：stall-mkdir/);

    // Reset remote probe state between independent never-resolving mock sub-cases.
    resetRemoteProbeState();
    const renameProbeTimeout = await handleFastTimeout('rename_entry', {
      path: '\\\\offline-nas\\share\\src.txt',
      newName: 'stall-target.txt',
    });
    assert.equal(renameProbeTimeout.isError, true);
    assert.match(renameProbeTimeout.content[0].text, /重命名超时（网络路径暂不可达）：stall-target\.txt/);

    const renameWriteTimeout = await handleFastTimeout('rename_entry', {
      path: 'Z:\\share\\src.txt',
      newName: 'dst.txt',
    });
    assert.equal(renameWriteTimeout.isError, true);
    assert.match(renameWriteTimeout.content[0].text, /重命名超时（网络路径暂不可达）：dst\.txt/);

    assert.ok(Date.now() - started < 1500, 'bounded remote write operations should time out quickly');
  } finally {
    resetRemoteProbeState();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('preview_file_content, get_image_preview, and pick_local_files reuse prefetched metadata without duplicate lstat probes', async (t) => {
  const tmpDir = makeTempDir();
  try {
    const h = createToolHarness(tmpDir, { drives: SAMPLE_DRIVES });
    const imgFile = path.join(tmpDir, 'sample.png');
    const txtFile = path.join(tmpDir, 'notes.txt');
    const missingFile = path.join(tmpDir, 'missing.png');
    fs.writeFileSync(imgFile, ONE_PX_PNG);
    fs.writeFileSync(txtFile, 'hello preview\nline 2', 'utf8');

    const lstatCounts = new Map();
    const origLstat = fs.promises.lstat.bind(fs.promises);
    t.mock.method(fs.promises, 'lstat', (target, ...rest) => {
      const key = String(target).toLowerCase();
      lstatCounts.set(key, (lstatCounts.get(key) || 0) + 1);
      return origLstat(target, ...rest);
    });
    const countFor = (p) => lstatCounts.get(String(p).toLowerCase()) || 0;

    // 1) preview_file_content on image: requireExistingPath + readQuickLookPreview + readImagePreviewDataUrl => 1 lstat total.
    lstatCounts.clear();
    const imgQl = await h.handle('preview_file_content', { path: imgFile });
    assert.equal(imgQl.isError, undefined);
    assert.equal(imgQl.structuredContent.preview.kind, 'image');
    assert.ok(imgQl.structuredContent.preview.dataUrl.startsWith('data:image/png;base64,'));
    assert.equal(countFor(imgFile), 1, 'image preview_file_content must perform only 1 lstat');

    // 2) preview_file_content on text: requireExistingPath + readQuickLookPreview => 1 lstat total.
    lstatCounts.clear();
    const txtQl = await h.handle('preview_file_content', { path: txtFile });
    assert.equal(txtQl.isError, undefined);
    assert.equal(txtQl.structuredContent.preview.kind, 'text');
    assert.equal(txtQl.structuredContent.preview.lineCount, 2);
    assert.equal(countFor(txtFile), 1, 'text preview_file_content must perform only 1 lstat');

    // 3) get_image_preview: requireExistingPath + readImagePreviewDataUrl => 1 lstat total.
    lstatCounts.clear();
    const imgPrev = await h.handle('get_image_preview', { path: imgFile, maxDim: 160 });
    assert.equal(imgPrev.isError, undefined);
    assert.ok(imgPrev.structuredContent.dataUrl.startsWith('data:image/png;base64,'));
    assert.equal(countFor(imgFile), 1, 'get_image_preview must perform only 1 lstat');

    // 4) Direct readQuickLookPreview on image without prefetchedMeta => 1 lstat total.
    lstatCounts.clear();
    const directQl = await readQuickLookPreview(imgFile);
    assert.equal(directQl.ok, true);
    assert.equal(directQl.preview.kind, 'image');
    assert.equal(countFor(imgFile), 1, 'direct readQuickLookPreview on image must perform only 1 lstat');

    // 5) pick_local_files with an image => resolveFileListWithMeta + thumbnail reuse => 1 lstat total.
    lstatCounts.clear();
    h.setPickFilesMock({ cancelled: false, paths: [imgFile] });
    const picked = await h.handle('pick_local_files', { multiple: true });
    assert.equal(picked.isError, undefined);
    assert.ok(picked.structuredContent.items[0].thumbDataUrl.startsWith('data:image/png;base64,'));
    assert.equal(countFor(imgFile), 1, 'pick_local_files thumbnail generation must reuse prefetched metadata');

    // 6) Existing error messages for missing paths and unsupported image extensions stay intact.
    const missingQl = await h.handle('preview_file_content', { path: missingFile });
    assert.equal(missingQl.isError, true);
    assert.match(missingQl.content[0].text, /文件或目录不存在/);

    const missingImg = await h.handle('get_image_preview', { path: missingFile });
    assert.equal(missingImg.isError, true);
    assert.match(missingImg.content[0].text, /图片文件不存在/);

    const badExt = await h.handle('get_image_preview', { path: txtFile });
    assert.equal(badExt.isError, true);
    assert.match(badExt.content[0].text, /不支持的图片格式/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('destructive app-only tools use literalOnly resolution and oversized local images skip STA GDI+ thumb', async () => {
  const tmpDir = makeTempDir();
  try {
    const h = createToolHarness(tmpDir, { drives: SAMPLE_DRIVES });
    const siblingFile = path.join(tmpDir, 'spec');
    const siblingDir = path.join(tmpDir, 'folder');
    fs.writeFileSync(siblingFile, 'keep me', 'utf8');
    fs.mkdirSync(siblingDir);

    // 1) Missing #L1 paths must never fall back to stripping suffix onto existing siblings.
    const createRes = await h.handle('create_directory', {
      parentDir: `${siblingDir}#L1`,
      name: 'should-not-create',
    });
    assert.equal(createRes.isError, true);
    assert.equal(fs.existsSync(path.join(siblingDir, 'should-not-create')), false);

    const renameRes = await h.handle('rename_entry', {
      path: `${siblingFile}#L1`,
      newName: 'hijacked',
    });
    assert.equal(renameRes.isError, true);
    assert.equal(fs.existsSync(siblingFile), true);
    assert.equal(fs.existsSync(path.join(tmpDir, 'hijacked')), false);

    const trashRes = await h.handle('trash_entries', {
      paths: [`${siblingFile}#L1`],
    });
    assert.equal(trashRes.isError, true);
    assert.equal(h.calls.filter((c) => c[0] === 'move_to_recycle_bin').length, 0);
    assert.equal(fs.existsSync(siblingFile), true);

    // 2) Local image exceeding MAX_GDI_THUMB_BYTES (32MB) must skip STA makeImageThumb and return size error.
    const giantPng = path.join(tmpDir, 'giant.png');
    fs.writeFileSync(giantPng, ONE_PX_PNG);
    const giantRes = await readImagePreviewDataUrl(giantPng, {
      maxDim: 256,
      shell: h.shell,
      prefetchedMeta: {
        exists: true,
        isDirectory: false,
        isBrokenLink: false,
        size: 33 * 1024 * 1024,
      },
    });
    assert.equal(giantRes.ok, false);
    assert.match(giantRes.error, /图片体积过大/);
    assert.equal(h.calls.filter((c) => c[0] === 'make_image_thumb').length, 0);

    // 3) Highly compressed 200KB-2MB image exceeding 64MP pixel cap must NOT fall back to direct base64 read.
    const pixelLimitShell = {
      ...h.shell,
      makeImageThumb: async () => {
        throw new Error('Image dimensions exceed safety limit: 9000x9000');
      },
    };
    const pixelLimitRes = await readImagePreviewDataUrl(giantPng, {
      maxDim: 256,
      shell: pixelLimitShell,
      prefetchedMeta: {
        exists: true,
        isDirectory: false,
        isBrokenLink: false,
        size: 512 * 1024,
      },
    });
    assert.equal(pixelLimitRes.ok, false);
    assert.match(pixelLimitRes.error, /6400 万像素上限/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('list_directory saveSort merges state lock and degrades gracefully alongside ask_card saveCard failures', async (t) => {
  const tmpDir = makeTempDir();
  try {
    const docsDir = path.join(tmpDir, 'docs');
    fs.mkdirSync(docsDir);
    fs.writeFileSync(path.join(docsDir, 'a.txt'), '1', 'utf8');
    fs.writeFileSync(path.join(docsDir, 'b.txt'), '22', 'utf8');

    const h = createToolHarness(tmpDir, { drives: SAMPLE_DRIVES });
    const warnings = [];
    t.mock.method(process.stderr, 'write', (chunk) => {
      warnings.push(String(chunk));
      return true;
    });

    let mutateCalls = 0;
    let setLastPathCalls = 0;
    const origMutate = h.stateStore.mutate;
    h.stateStore.mutate = (fn) => {
      mutateCalls += 1;
      return origMutate(fn);
    };
    const origSetLastPath = h.stateStore.setLastPath;
    h.stateStore.setLastPath = (p) => {
      setLastPathCalls += 1;
      return origSetLastPath(p);
    };

    const okList = await h.handle('list_directory', {
      path: docsDir,
      sortBy: 'size',
      sortDir: 'desc',
      saveSort: true,
    });
    assert.equal(okList.isError, undefined);
    assert.equal(mutateCalls, 1, 'saveSort should combine lastPath + sort into a single mutate call');
    assert.equal(setLastPathCalls, 0);
    assert.equal(h.stateStore.getState().sortBy, 'size');
    assert.equal(h.stateStore.getState().sortDir, 'desc');

    h.stateStore.mutate = () => {
      throw new Error('state lock timed out');
    };
    const degradedList = await h.handle('list_directory', {
      path: docsDir,
      sortBy: 'mtime',
      sortDir: 'desc',
      saveSort: true,
    });
    assert.equal(degradedList.isError, undefined);
    assert.equal(degradedList.structuredContent.listing.totalCount, 2);

    h.questionStore.saveCard = () => {
      throw new Error('question lock timed out');
    };
    const degradedCard = await h.handle('ask_card', {
      title: '锁降级测试',
      questions: [{ prompt: '选择方案', options: [{ label: 'A' }, { label: 'B' }] }],
    });
    assert.equal(degradedCard.isError, undefined);
    assert.equal(degradedCard.structuredContent.card.title, '锁降级测试');
    assert.ok(warnings.some((w) => w.includes('Failed to persist lastPath/sort')));
    assert.ok(warnings.some((w) => w.includes('Failed to persist card')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('non-destructive app-only tools and question attachments enforce literalOnly resolution', async () => {
  const tmpDir = makeTempDir();
  try {
    const h = createToolHarness(tmpDir, { drives: SAMPLE_DRIVES });
    const siblingFile = path.join(tmpDir, 'note');
    const siblingDir = path.join(tmpDir, 'sub');
    const siblingPng = path.join(tmpDir, 'shot.png');
    fs.writeFileSync(siblingFile, 'hello', 'utf8');
    fs.mkdirSync(siblingDir);
    fs.writeFileSync(siblingPng, ONE_PX_PNG);

    for (const [toolName, args] of [
      ['open_folder_in_explorer', { path: `${siblingDir}#L1` }],
      ['open_in_system', { path: `${siblingFile}#L1` }],
      ['open_terminal', { path: `${siblingDir}#L1` }],
      ['copy_file_to_clipboard', { paths: [`${siblingFile}#L1`] }],
      ['preview_file_content', { path: `${siblingFile}#L1` }],
      ['update_browser_prefs', { pinPath: `${siblingDir}#L1` }],
      ['get_image_preview', { path: `${siblingPng}#L1` }],
    ]) {
      const res = await h.handle(toolName, args);
      assert.equal(res.isError, true, `${toolName} must reject missing #L1 path instead of matching sibling`);
    }

    const card = {
      cardId: 'card-literal',
      title: 'Literal Check',
      questions: [{ id: 'q1', type: 'text', prompt: '补充说明' }],
    };
    const validated = await validateAndNormalizeAnswers(
      card,
      { q1: { text: 'ok', files: [`${siblingFile}#L1`] } },
      [`${siblingFile}#L2`]
    );
    assert.equal(validated.ok, true);
    assert.equal(validated.answers.q1.files[0].exists, false);
    assert.equal(validated.answers.q1.files[0].path.endsWith('#L1'), true);
    assert.equal(validated.extraFiles[0].exists, false);
    assert.equal(validated.extraFiles[0].path.endsWith('#L2'), true);

    const draftRes = await normalizeDraftInput(
      card,
      { q1: { text: 'draft', files: [`${siblingFile}#L3`] } },
      [`${siblingFile}#L4`]
    );
    assert.equal(draftRes.ok, true);
    assert.equal(draftRes.draft.answers.q1.files[0].exists, false);
    assert.equal(draftRes.draft.answers.q1.files[0].path.endsWith('#L3'), true);
    assert.equal(draftRes.draft.extraFiles[0].exists, false);
    assert.equal(draftRes.draft.extraFiles[0].path.endsWith('#L4'), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('inline paths retain line references and refresh exact paths after removal', async () => {
  const dir = makeTempDir('win-explorer-inline-');
  try {
    const regular = path.join(dir, 'file.ts');
    const literal = path.join(dir, 'file.ts#L9');
    fs.writeFileSync(regular, 'abc');
    fs.writeFileSync(literal, 'xyz');
    const card = await buildInlineItems({ baseDir: dir, items: [
      { path: 'file.ts#L10-L25', status: 'modified' }, { path: 'file.ts#L9' },
      { path: 'removed.ts', line: 8 },
    ] });
    assert.deepEqual(card.items.map((it) => it.location), ['L10-L25', null, 'L8']);
    fs.unlinkSync(literal);
    fs.writeFileSync(regular, 'updated');
    const refresh = await createToolHandler({})('refresh_inline_files', { paths: card.items.map((it) => it.path) });
    assert.deepEqual(refresh.structuredContent.items.map((it) => [it.exists, it.size]),
      [[true, 7], [false, 0], [false, 0]]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
