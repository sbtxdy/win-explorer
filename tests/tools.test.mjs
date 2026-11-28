import test from 'node:test';
import { collectSchemaIssues } from '../scripts/doctor.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBrowserService } from '../server/fs-browse.mjs';
import { resetRemoteProbeState } from '../server/paths.mjs';
import { createQuestionStore } from '../server/questions.mjs';
import { createStateStore } from '../server/state.mjs';
import { TOOLS, createToolHandler } from '../server/tools/index.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'win-explorer-tools-'));
}

function createHarness(tmpDir) {
  const stateStore = createStateStore(path.join(tmpDir, 'state.json'));
  const questionStore = createQuestionStore(path.join(tmpDir, 'question-answers.json'));
  const pastedImagesDir = path.join(tmpDir, 'pasted-images');
  const calls = [];
  let driveRefreshCalls = 0;
  let clipboardMock = { kind: 'empty', paths: [], text: '', truncated: false };
  let pickFilesMock = { cancelled: true, paths: [] };
  let drivesMock = [];
  let cachedDrivesMock = [];
  let shellDriveQueries = 0;

  const browserService = createBrowserService({
    stateStore,
    getDrives: async (forceRefresh) => {
      if (forceRefresh) driveRefreshCalls += 1;
      return [{ letter: 'C', path: 'C:\\', driveType: 'fixed' }];
    },
  });

  const shell = {
    warmUp: () => calls.push(['warmUp']),
    revealInSystemExplorer: async (p) => {
      calls.push(['reveal', p]);
      return { engine: 'mock' };
    },
    openFolderInSystemExplorer: async (p, opts) => {
      calls.push(['open_folder', p, opts]);
      return { engine: 'mock' };
    },
    openWithDefaultApp: async (p) => {
      calls.push(['open', p]);
      return { engine: 'mock', mode: 'openas' };
    },
    openTerminalInDir: async (p, opts) => {
      calls.push(['open_terminal', p, opts]);
      return { engine: 'mock', dir: p };
    },
    copyFilesToSystemClipboard: async (paths) => {
      calls.push(['copy_files', paths]);
      return { engine: 'mock', count: paths.length };
    },
    copyTextToSystemClipboard: async (text) => {
      calls.push(['copy_text', text]);
      return { engine: 'mock' };
    },
    readFilesFromSystemClipboard: async (...args) => {
      calls.push(['read_clipboard', ...args]);
      return clipboardMock;
    },
    pickLocalFiles: async () => pickFilesMock,
    getDrives: async () => {
      shellDriveQueries += 1;
      return drivesMock;
    },
    getCachedDrives: () => cachedDrivesMock,
  };

  const handle = createToolHandler({ stateStore, questionStore, pastedImagesDir, shell, browserService });
  return {
    stateStore,
    questionStore,
    pastedImagesDir,
    browserService,
    shell,
    handle,
    calls,
    setClipboardMock: (val) => {
      clipboardMock = val;
    },
    setPickFilesMock: (val) => {
      pickFilesMock = val;
    },
    setDrivesMock: (drives, cached = []) => {
      drivesMock = drives;
      cachedDrivesMock = cached;
    },
    getShellDriveQueries: () => shellDriveQueries,
    getDriveRefreshCalls: () => driveRefreshCalls,
  };
}

test('show_files_inline warns in model text for unexpected missing paths and resolves baseDir', async () => {
  const tmpDir = makeTempDir();
  try {
    const sub = path.join(tmpDir, 'src');
    fs.mkdirSync(sub);
    const existing = path.join(sub, 'ok.mjs');
    fs.writeFileSync(existing, 'export {}', 'utf8');
    const missing = path.join(sub, 'typo.mjs');
    const deleted = path.join(sub, 'old.mjs');

    const { handle } = createHarness(tmpDir);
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
    const { handle } = createHarness(tmpDir);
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
    const h = createHarness(tmpDir);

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
    const h = createHarness(tmpDir);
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

    const h = createHarness(tmpDir);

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

    const h = createHarness(tmpDir);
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

    const attachRes = await h.handle('submit_question_answer', {
      cardId,
      mode: 'attach',
      answers: { env: { selected: ['local'], files: [pastedFile] } },
    });
    assert.equal(attachRes.isError, undefined);
    assert.ok(attachRes.structuredContent.formattedText.includes('本地插件目录'));

    const stateBeforeSend = await h.handle('get_question_state', { cardId });
    assert.equal(stateBeforeSend.structuredContent.submission, null);

    const sendRes = await h.handle('submit_question_answer', {
      cardId,
      mode: 'send',
      answers: { env: { selected: ['local'], files: [pastedFile] } },
    });
    assert.equal(sendRes.structuredContent.alreadySubmitted, false);

    // Duplicate send without allowOverwrite returns alreadySubmitted=true with original receipt.
    const dupSend = await h.handle('submit_question_answer', {
      cardId,
      mode: 'send',
      answers: { env: { selected: ['skip'] } },
    });
    assert.equal(dupSend.structuredContent.alreadySubmitted, true);
    assert.ok(dupSend.structuredContent.formattedText.includes('本地插件目录'));

    // Explicit edit-resubmit with allowOverwrite=true updates persisted submission.
    const overwriteSend = await h.handle('submit_question_answer', {
      cardId,
      mode: 'send',
      allowOverwrite: true,
      answers: { env: { selected: ['skip'] } },
    });
    assert.equal(overwriteSend.structuredContent.alreadySubmitted, false);
    assert.ok(overwriteSend.structuredContent.formattedText.includes('暂不发布'));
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
    const h = createHarness(tmpDir);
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
      mode: 'attach',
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
    const h = createHarness(tmpDir);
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
    const h = createHarness(tmpDir);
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
    const h = createHarness(tmpDir);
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
    const h = createHarness(tmpDir);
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
