import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TARGETS } from '../scripts/build-ui.mjs';
import { collectRecentArtifacts } from '../server/artifacts.mjs';
import { readImagePreviewDataUrl, readQuickLookPreview, validateWindowsEntryName } from '../server/file-preview.mjs';
import { createBrowserService, readDirectoryEntries } from '../server/fs-browse.mjs';
import { createJsonStore } from '../server/json-store.mjs';
import { resetRemoteProbeState } from '../server/paths.mjs';
import {
  createQuestionStore,
  inspectPastedImagesCache,
  normalizeDraftInput,
  prunePastedImages,
  validateAndNormalizeAnswers,
} from '../server/questions.mjs';
import { createStateStore } from '../server/state.mjs';
import { createToolHandler } from '../server/tools/index.mjs';
import { createPageSandbox } from './helpers/dom-sandbox.mjs';

const flush = () => new Promise((resolve) => setImmediate(resolve));
const getTarget = (name) => TARGETS.find((t) => t.name === name);

// Tiny valid 1x1 PNG bytes for image thumbnail / Quick Look tests.
const ONE_PX_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
  'base64'
);

function makeTempDir(prefix = 'win-explorer-enh-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMockHarness(tmpDir) {
  const stateStore = createStateStore(path.join(tmpDir, 'state.json'));
  const questionStore = createQuestionStore(path.join(tmpDir, 'question-answers.json'));
  const pastedImagesDir = path.join(tmpDir, 'pasted-images');
  fs.mkdirSync(pastedImagesDir, { recursive: true });
  const calls = [];
  let pickerResult = { cancelled: true, paths: [] };

  const browserService = createBrowserService({
    stateStore,
    getDrives: async () => [
      { letter: 'C', path: 'C:\\', driveType: 'fixed', label: 'System' },
      { letter: 'D', path: 'D:\\', driveType: 'fixed', label: 'Work' },
      { letter: 'Z', path: 'Z:\\', driveType: 'network', label: '' },
    ],
  });

  const shell = {
    warmUp: () => calls.push(['warmUp']),
    revealInSystemExplorer: async (p) => ({ engine: 'mock', path: p }),
    openFolderInSystemExplorer: async (p) => ({ engine: 'mock', path: p }),
    openWithDefaultApp: async (p) => ({ engine: 'mock', path: p }),
    openTerminalInDir: async (p, opts) => {
      calls.push(['open_terminal', p, opts]);
      return { engine: opts?.terminalApp || 'wt', dir: p };
    },
    copyFilesToSystemClipboard: async (paths) => ({ engine: 'mock', count: paths.length, paths }),
    copyTextToSystemClipboard: async () => ({ engine: 'mock' }),
    readFilesFromSystemClipboard: async () => ({ kind: 'empty', paths: [], text: '', truncated: false }),
    pickLocalFiles: async (opts) => {
      calls.push(['pick_local_files', opts]);
      return pickerResult;
    },
    makeImageThumb: async (p, opts) => {
      calls.push(['make_image_thumb', p, opts]);
      return {
        dataUrl: `data:image/png;base64,${ONE_PX_PNG.toString('base64')}`,
        width: 1,
        height: 1,
        origWidth: 1,
        origHeight: 1,
      };
    },
    moveToRecycleBin: async (paths) => {
      calls.push(['move_to_recycle_bin', paths]);
      for (const p of paths) {
        fs.rmSync(p, { recursive: true, force: true });
      }
      return { engine: 'mock_recycle', count: paths.length, paths, skipped: 0 };
    },
    getDrives: async () => [
      { letter: 'C', path: 'C:\\', driveType: 'fixed', label: 'System' },
      { letter: 'D', path: 'D:\\', driveType: 'fixed', label: 'Work' },
      { letter: 'Z', path: 'Z:\\', driveType: 'network', label: '' },
    ],
    getCachedDrives: () => [
      { letter: 'C', path: 'C:\\', driveType: 'fixed', label: 'System' },
      { letter: 'Z', path: 'Z:\\', driveType: 'network', label: '' },
    ],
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
    setPickerResult: (val) => {
      pickerResult = val;
    },
  };
}

test('json-store reclaims stale lock files and always removes lock after mutate', () => {
  const dir = makeTempDir();
  try {
    const filePath = path.join(dir, 'store.json');
    const lockPath = `${filePath}.lock`;
    fs.writeFileSync(lockPath, '99999:0', 'utf8');
    const staleDate = new Date(Date.now() - 20_000);
    fs.utimesSync(lockPath, staleDate, staleDate);

    const store = createJsonStore({
      filePath,
      createDefault: () => ({ count: 0 }),
      sanitize: (v) => ({ count: Number(v?.count) || 0 }),
    });
    const res = store.mutate((draft) => {
      draft.count = 42;
      return true;
    });
    assert.equal(res.changed, true);
    assert.equal(store.getData().count, 42);
    assert.equal(fs.existsSync(lockPath), false, 'lock file must be removed after mutate');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('json-store fails closed on live lock timeout, reclaims dead-PID lock promptly, retries EBUSY, and detects same-size same-mtime replacement', (t) => {
  const dir = makeTempDir();
  try {
    const filePath = path.join(dir, 'store.json');
    const lockPath = `${filePath}.lock`;
    const store = createJsonStore({
      filePath,
      createDefault: () => ({ count: 0 }),
      sanitize: (v) => ({ count: Number(v?.count) || 0 }),
      lockTimeoutMs: 90,
      staleLockMs: 5000,
    });
    store.mutate((draft) => {
      draft.count = 1;
      return true;
    });

    // 1) Active lock owned by a live PID must fail closed instead of writing without a lock.
    fs.writeFileSync(lockPath, `${process.pid}:${Date.now()}`, 'utf8');
    assert.throws(
      () => store.mutate((draft) => { draft.count = 99; return true; }),
      /Timed out acquiring lock/
    );
    assert.equal(JSON.parse(fs.readFileSync(filePath, 'utf8')).count, 1);
    assert.equal(store.getData().count, 1);
    fs.unlinkSync(lockPath);

    // 2) Fresh lock owned by a dead PID must be reclaimed immediately without waiting for staleLockMs.
    const deadPid = [2147483000, 999999, 888888].find((pid) => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (err) {
        return err?.code === 'ESRCH';
      }
    });
    assert.ok(deadPid, 'expected at least one unused PID for dead-lock test');
    fs.writeFileSync(lockPath, `${deadPid}:${Date.now()}`, 'utf8');
    const started = Date.now();
    store.mutate((draft) => {
      draft.count = 2;
      return true;
    });
    assert.ok(Date.now() - started < 500, 'dead-PID lock should be reclaimed immediately');
    assert.equal(store.getData().count, 2);
    assert.equal(fs.existsSync(lockPath), false);

    // 3) Atomic replacement preserving exact byte size & mtime (different ino) must be detected by sync().
    const prevStat = fs.statSync(filePath);
    const tmpSwap = path.join(dir, 'swap.tmp');
    const sameLenPayload = JSON.stringify({ count: 3 }, null, 2);
    assert.equal(Buffer.byteLength(sameLenPayload, 'utf8'), prevStat.size);
    fs.writeFileSync(tmpSwap, sameLenPayload, 'utf8');
    fs.utimesSync(tmpSwap, prevStat.atime, prevStat.mtime);
    fs.renameSync(tmpSwap, filePath);
    assert.equal(store.getData().count, 3);

    // 4) Transient EBUSY on readFileSync retries; persistent EBUSY fails closed inside mutate().
    const origReadFileSync = fs.readFileSync;
    let remainingBusy = 2;
    let failAllBusy = false;
    t.mock.method(fs, 'readFileSync', (target, ...rest) => {
      if (String(target) === filePath) {
        if (failAllBusy || remainingBusy > 0) {
          remainingBusy -= 1;
          throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
        }
      }
      return origReadFileSync(target, ...rest);
    });
    fs.writeFileSync(filePath, JSON.stringify({ count: 4 }, null, 2), 'utf8');
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(filePath, future, future);
    assert.equal(store.getData().count, 4);

    fs.writeFileSync(filePath, JSON.stringify({ count: 5 }, null, 2), 'utf8');
    const future2 = new Date(Date.now() + 4000);
    fs.utimesSync(filePath, future2, future2);
    failAllBusy = true;
    assert.throws(
      () => store.mutate((draft) => { draft.count = 6; return true; }),
      /Failed to read/
    );
    failAllBusy = false;
    assert.equal(JSON.parse(origReadFileSync(filePath, 'utf8')).count, 5, 'disk state must not be clobbered on read error');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MRU persistence failures degrade gracefully for show_files_inline, open_explorer_browser, and list_directory', async (t) => {
  const dir = makeTempDir();
  try {
    const docsDir = path.join(dir, 'docs');
    fs.mkdirSync(docsDir);
    const sample = path.join(docsDir, 'note.md');
    fs.writeFileSync(sample, '# ok', 'utf8');
    const h = createMockHarness(dir);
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

test('collectRecentArtifacts runs fully asynchronously without sync stat/readdir calls', async (t) => {
  const brain = makeTempDir('win-explorer-brain-');
  try {
    const conv = path.join(brain, 'conv-async');
    fs.mkdirSync(path.join(conv, 'scratch'), { recursive: true });
    fs.writeFileSync(path.join(conv, 'report.md'), '# async', 'utf8');
    fs.writeFileSync(path.join(conv, 'scratch', 'helper.js'), 'export {}', 'utf8');

    const syncHits = [];
    t.mock.method(fs, 'statSync', (target) => {
      syncHits.push(['statSync', String(target)]);
      throw new Error('unexpected statSync');
    });
    t.mock.method(fs, 'readdirSync', (target) => {
      syncHits.push(['readdirSync', String(target)]);
      throw new Error('unexpected readdirSync');
    });

    const res = await collectRecentArtifacts({ brainDirOverride: brain, forceRefresh: true });
    assert.equal(syncHits.length, 0);
    assert.equal(res.totalConversations, 1);
    assert.equal(res.items.length, 2);
  } finally {
    fs.rmSync(brain, { recursive: true, force: true });
  }
});

test('server tools support question draft persistence, screenshot protection, image preview, and local file picker', async () => {
  const tmpDir = makeTempDir();
  try {
    const h = createMockHarness(tmpDir);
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
    h.setPickerResult({ cancelled: false, paths: [imgFile] });
    const picked = await h.handle('pick_local_files', { multiple: true });
    assert.equal(picked.structuredContent.cancelled, false);
    assert.equal(picked.structuredContent.items.length, 1);
    assert.ok(picked.structuredContent.items[0].thumbDataUrl.startsWith('data:image/png;base64,'));

    // Submitting clears draft.
    await h.handle('submit_question_answer', {
      cardId,
      mode: 'send',
      answers: { q1: { selected: ['o1'] }, q2: { text: '最终提交' } },
    });
    const afterSub = await h.handle('get_question_state', { cardId });
    assert.equal(afterSub.structuredContent.draft, null);
    assert.ok(afterSub.structuredContent.submission);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('server supports drive volume labels, recursive search, persisted sort/terminal prefs, file ops, and Quick Look', async () => {
  const tmpDir = makeTempDir();
  try {
    const h = createMockHarness(tmpDir);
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

test('inline UI supports line-ref attach, markdown link copy, 4-item status chips, checkbox multi-select, and keyboard nav', async () => {
  const env = createPageSandbox(getTarget('inline'));
  env.emitWindowMessage({
    jsonrpc: '2.0',
    id: env.posted[0].id,
    result: { hostCapabilities: { updateModelContext: {}, message: {} }, hostContext: { theme: 'light' } },
  });
  await flush();

  const items = [
    { name: 'a.ts', path: 'D:\\repo\\a.ts', relativePath: 'a.ts', location: 'L10-L25', exists: true, size: 100, mtimeMs: Date.now() - 60000, ext: '.ts', fileUri: 'file:///D:/repo/a.ts', status: { key: 'added', label: '新增' } },
    { name: 'b.ts', path: 'D:\\repo\\b.ts', relativePath: 'b.ts', location: null, exists: true, size: 200, mtimeMs: Date.now() - 120000, ext: '.ts', fileUri: 'file:///D:/repo/b.ts', status: { key: 'modified', label: '修改' } },
    { name: 'c.ts', path: 'D:\\repo\\c.ts', relativePath: 'c.ts', location: null, exists: true, size: 300, mtimeMs: Date.now() - 180000, ext: '.ts', fileUri: 'file:///D:/repo/c.ts', status: { key: 'modified', label: '修改' } },
    { name: 'd.ts', path: 'D:\\repo\\d.ts', relativePath: 'd.ts', location: null, exists: false, size: 0, mtimeMs: 0, ext: '.ts', fileUri: 'file:///D:/repo/d.ts', status: { key: 'deleted', label: '删除' } },
  ];
  env.emitWindowMessage({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-result',
    params: { structuredContent: { title: '4 文件混合状态', sourceDir: 'D:\\repo', maxVisible: 5, items } },
  });

  // Status filter chips show even for <= 8 items when expanded and mixed statuses exist.
  assert.equal(env.elements.get('status-filters').style.display, 'flex');
  assert.equal(env.elements.get('filter-bar').style.display, 'none');

  // Right-click item with location includes line-ref copy & Markdown link copy.
  const rows = env.elements.get('list').querySelectorAll('.row');
  assert.ok(rows[0].querySelector('.mtime'), 'mtime element should render');
  rows[0].dispatch('contextmenu', { clientX: 10, clientY: 10 });
  const menuLabels = env.elements.get('ctx-menu').querySelectorAll('.ctx-item').map((b) => b.children[0].textContent);
  assert.ok(menuLabels.includes('复制路径（含行号）'));
  assert.ok(menuLabels.includes('复制 Markdown 链接'));
  env.emitWindowEvent('keydown', { key: 'Escape' });

  // Right-click selected row 0 (a.ts); ArrowDown moves to row 1 (b.ts), ArrowUp moves back to row 0, Space checks a.ts!
  env.emitWindowEvent('keydown', { key: 'ArrowDown' });
  env.emitWindowEvent('keydown', { key: 'ArrowUp' });
  env.emitWindowEvent('keydown', { key: ' ' });
  assert.equal(env.elements.get('btn-attach-all').textContent, '引用已选 (1)');
  assert.equal(env.elements.get('btn-clear-check').style.display, 'inline-block');

  env.elements.get('btn-attach-all').click();
  const attachReq = env.posted.find((m) => m.method === 'ui/update-model-context');
  assert.ok(attachReq.params.content[0].text.includes('D:\\repo\\a.ts#L10-L25'));
});

test('question UI auto-saves debounced drafts, restores on hydration, opens image lightbox, and picks local files', async () => {
  const target = getTarget('question');
  const env = createPageSandbox(target, { loadScripts: false });
  const timers = [];
  env.sandbox.setTimeout = (fn, ms) => {
    const id = timers.length + 1;
    timers.push({ id, fn, ms, cleared: false });
    return id;
  };
  env.sandbox.clearTimeout = (id) => {
    const t = timers.find((item) => item.id === id);
    if (t) t.cleared = true;
  };
  for (const relPath of target.sharedScripts) env.loadScript(relPath);
  env.loadScriptsTogether(target.pageScripts);

  env.emitWindowMessage({
    jsonrpc: '2.0',
    id: env.posted[0].id,
    result: { hostCapabilities: { message: {}, updateModelContext: {} }, hostContext: { theme: 'light' } },
  });
  await flush();

  const card = {
    cardId: 'qcard_draft_ui_1',
    title: '草稿交互',
    files: [{ name: 'shot.png', path: 'D:\\shot.png', exists: true, isDirectory: false, ext: '.png', size: 1200, fileUri: 'file:///D:/shot.png' }],
    questions: [{ id: 'q1', prompt: '说明', type: 'text' }],
  };
  env.emitWindowMessage({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-result',
    params: { structuredContent: { card, submission: null } },
  });

  // Respond to get_question_state with saved draft -> restores textarea without clobbering.
  const stateReq = env.posted.find((m) => m.params?.name === 'get_question_state');
  env.emitWindowMessage({
    jsonrpc: '2.0',
    id: stateReq.id,
    result: {
      structuredContent: {
        submission: null,
        draft: { answers: { q1: { text: '已恢复草稿', files: [] } }, extraFiles: [] },
      },
    },
  });
  await flush();
  const ta = env.elements.get('q-body').querySelector('.q-textarea');
  assert.equal(ta.value, '已恢复草稿');

  // Typing triggers 500ms debounced save_question_draft.
  ta.value = '最新编辑内容';
  ta.dispatch('input');
  const draftTimer = timers.filter((t) => !t.cleared && t.ms === 500).at(-1);
  assert.ok(draftTimer);
  draftTimer.fn();
  const saveReq = env.posted.find((m) => m.params?.name === 'save_question_draft');
  assert.ok(saveReq);
  assert.equal(saveReq.params.arguments.answers.q1.text, '最新编辑内容');
  env.emitWindowMessage({ jsonrpc: '2.0', id: saveReq.id, result: { structuredContent: { ok: true, saved: true } } });
  await flush();

  // Clicking image thumbnail opens lightbox modal and requests high-res preview.
  const thumbBtn = env.elements.get('ref-files-list').querySelector('.file-chip-thumb-btn');
  assert.ok(thumbBtn);
  thumbBtn.click();
  assert.equal(env.elements.get('img-lightbox').open, true);
  assert.ok(env.posted.some((m) => m.params?.name === 'get_image_preview' && m.params.arguments.maxDim === 1440));

  // Clicking pick local files button calls pick_local_files and attaches result.
  env.elements.get('btn-pick-global').click();
  const pickReq = env.posted.find((m) => m.params?.name === 'pick_local_files');
  assert.ok(pickReq);
  env.emitWindowMessage({
    jsonrpc: '2.0',
    id: pickReq.id,
    result: {
      structuredContent: {
        cancelled: false,
        items: [{ name: 'doc.pdf', path: 'D:\\doc.pdf', exists: true, isDirectory: false, ext: '.pdf' }],
      },
    },
  });
  await flush();
  assert.equal(env.elements.get('extra-files-bar').style.display, 'flex');
});

test('browser UI supports multi-select batch toolbar, roots right-click menu, global Quick Look, and inline rename', async () => {
  const env = createPageSandbox(getTarget('browser'));
  // Connect as global view (no conversation capabilities -> canPreview() === false).
  env.emitWindowMessage({
    jsonrpc: '2.0',
    id: env.posted[0].id,
    result: { hostCapabilities: {}, hostContext: { theme: 'dark' } },
  });
  await flush();

  env.emitWindowMessage({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-result',
    params: {
      structuredContent: {
        mode: 'directory',
        listing: {
          currentPath: 'D:\\repo',
          parentPath: 'D:\\',
          breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
          entries: [
            { name: 'alpha.md', path: 'D:\\repo\\alpha.md', isDirectory: false, size: 50, mtimeMs: 100, ext: '.md', fileUri: 'file:///D:/repo/alpha.md' },
            { name: 'beta.ts', path: 'D:\\repo\\beta.ts', isDirectory: false, size: 80, mtimeMs: 200, ext: '.ts', fileUri: 'file:///D:/repo/beta.ts' },
            { name: 'gamma.json', path: 'D:\\repo\\gamma.json', isDirectory: false, size: 90, mtimeMs: 300, ext: '.json', fileUri: 'file:///D:/repo/gamma.json' },
          ],
          totalCount: 3,
          truncated: false,
        },
        roots: [
          { label: 'D: Work', path: 'D:\\', category: 'drive', badge: '磁盘' },
          { label: 'gone', path: 'D:\\gone', category: 'pinned-invalid', badge: '已失效' },
        ],
        prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: ['D:\\gone'], sortBy: 'name', sortDir: 'asc', terminalApp: 'auto', wtMode: 'new_tab' },
      },
    },
  });

  // In global view (canPreview() === false), Preview button still renders and opens built-in Quick Look!
  const rows = env.elements.get('list-container').querySelectorAll('.file-row');
  const previewBtn = rows[0].querySelector('.mini-btn.preview');
  assert.ok(previewBtn, 'global view must show Quick Look preview button');
  previewBtn.click();
  assert.equal(env.elements.get('quick-look-dialog').open, true);
  const qlReq = env.posted.find((m) => m.params?.name === 'preview_file_content');
  assert.ok(qlReq);
  env.emitWindowMessage({
    jsonrpc: '2.0',
    id: qlReq.id,
    result: { structuredContent: { ok: true, preview: { kind: 'text', meta: { name: 'alpha.md', path: 'D:\\repo\\alpha.md', size: 50 }, text: '# Alpha', lineCount: 1 } } },
  });
  await flush();
  assert.ok(env.elements.get('ql-body').querySelector('code').textContent.includes('# Alpha'));
  env.elements.get('btn-ql-close').click();
  assert.equal(env.elements.get('quick-look-dialog').open, false);

  // Quick root chip right-click on invalid pin offers unpin.
  const chips = env.elements.get('roots-bar').querySelectorAll('.root-chip');
  chips[1].dispatch('contextmenu', { clientX: 5, clientY: 5 });
  const rootMenu = env.elements.get('ctx-menu').querySelectorAll('.ctx-item').map((b) => b.children[0].textContent);
  assert.ok(rootMenu.includes('移除此失效收藏'));
  env.emitWindowEvent('keydown', { key: 'Escape' });

  // Shift+Click selects range and displays floating batch toolbar.
  rows[0].dispatch('click');
  rows[2].dispatch('click', { shiftKey: true });
  assert.equal(env.elements.get('batch-bar').style.display, 'flex');
  assert.equal(env.elements.get('batch-count').textContent, '已选 3 项');

  // F2 triggers inline rename input on active selected row.
  rows[0].dispatch('click');
  env.emitWindowEvent('keydown', { key: 'F2' });
  const renameInput = env.elements.get('list-container').querySelector('.inline-rename-input');
  assert.ok(renameInput);
  assert.equal(renameInput.value, 'alpha.md');
});

test('P0-1: question draft restore preserves single-select mutual exclusion and never resurrects abandoned custom input', async () => {
  const tmpDir = makeTempDir();
  try {
    const h = createMockHarness(tmpDir);
    const imgFile = path.join(h.pastedImagesDir, 'clipboard-20261127-130000-draft.png');
    fs.writeFileSync(imgFile, ONE_PX_PNG);

    const ask = await h.handle('ask_card', {
      title: '草稿互斥测试',
      questions: [
        { id: 'q1', prompt: '单选题', type: 'single', options: ['方案 A', '方案 B'] },
        { id: 'q2', prompt: '多选题', type: 'multi', options: ['项 1', '项 2'] },
        { id: 'q3', prompt: '历史兼容单选题', type: 'single', options: ['旧 A', '旧 B'] },
      ],
    });
    const card = ask.structuredContent.card;

    // Server normalizes stale custom content away when customOpen=false or single-select preset is selected.
    await h.handle('save_question_draft', {
      cardId: card.cardId,
      answers: {
        q1: { selected: ['o1'], customOpen: false, custom: '已放弃草稿', files: [imgFile] },
        q2: { selected: ['o1'], customOpen: false, custom: '多选已取消的其他', files: [imgFile] },
      },
      extraFiles: [],
    });
    const savedState = await h.handle('get_question_state', { cardId: card.cardId });
    assert.deepEqual(savedState.structuredContent.draft.answers.q1.selected, ['o1']);
    assert.equal(savedState.structuredContent.draft.answers.q1.customOpen, false);
    assert.equal(savedState.structuredContent.draft.answers.q1.custom, '');
    assert.deepEqual(savedState.structuredContent.draft.answers.q1.files, []);
    assert.equal(savedState.structuredContent.draft.answers.q2.customOpen, false);
    assert.equal(savedState.structuredContent.draft.answers.q2.custom, '');

    // UI side: even if an older persisted draft contains customOpen=false + stale custom/files, UI must respect customOpen=false and never submit stale custom.
    const env = createPageSandbox(getTarget('question'));
    env.emitWindowMessage({
      jsonrpc: '2.0',
      id: env.posted[0].id,
      result: { hostCapabilities: { message: {}, updateModelContext: {} }, hostContext: { theme: 'light' } },
    });
    await flush();

    env.emitWindowMessage({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { structuredContent: { card, submission: null } },
    });

    const stateReq = env.posted.find((m) => m.params?.name === 'get_question_state');
    env.emitWindowMessage({
      jsonrpc: '2.0',
      id: stateReq.id,
      result: {
        structuredContent: {
          submission: null,
          draft: {
            answers: {
              q1: { selected: ['o1'], customOpen: false, custom: '废弃草稿', files: [{ path: imgFile, name: 'draft.png', exists: true }] },
              q2: { selected: ['o1'], customOpen: false, custom: '废弃多选', files: [] },
              // Legacy draft without customOpen flag still restores custom input when no preset selected.
              q3: { selected: [], custom: '历史旧草稿', files: [] },
            },
            extraFiles: [],
          },
        },
      },
    });
    await flush();

    const blocks = env.elements.get('q-body').querySelectorAll('.q-item');
    assert.equal(blocks[0].querySelectorAll('.q-opt.selected').length, 1, 'single-select must have exactly 1 selected option');
    assert.equal(blocks[0].querySelector('.q-textarea'), null, 'abandoned Other box must stay closed');
    assert.equal(blocks[1].querySelectorAll('.q-opt.selected').length, 1, 'multi-select must not re-open unchecked Other');
    assert.equal(blocks[1].querySelector('.q-textarea'), null);
    assert.equal(blocks[2].querySelector('.q-textarea')?.value, '历史旧草稿', 'legacy draft without customOpen still restores');

    // Submitting must send preset o1 for q1 and empty custom (never overwriting o1 with abandoned draft).
    env.elements.get('btn-submit').click();
    const prepReq = env.posted.find((m) => m.params?.name === 'submit_question_answer');
    assert.ok(prepReq);
    assert.deepEqual(Array.from(prepReq.params.arguments.answers.q1.selected), ['o1']);
    assert.equal(prepReq.params.arguments.answers.q1.custom, '');
    assert.deepEqual(Array.from(prepReq.params.arguments.answers.q1.files), []);
    assert.equal(prepReq.params.arguments.answers.q2.custom, '');
    assert.equal(prepReq.params.arguments.answers.q3.custom, '历史旧草稿');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-2 & P0-4: trash_entries blocks UNC/network paths; image preview skips GDI+ for WebP and remote drives', async () => {
  const tmpDir = makeTempDir();
  try {
    const h = createMockHarness(tmpDir);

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
    h.setPickerResult({ cancelled: false, paths: ['Z:\\remote-shot.png'] });
    const pickedRemote = await h.handle('pick_local_files', { multiple: true });
    assert.equal(pickedRemote.structuredContent.cancelled, false);
    assert.equal(h.calls.filter((c) => c[0] === 'make_image_thumb').length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1-1, P1-2 & Cleanup: focus continuity, roving tabindex recovery, action-dialog guard, cache-on-prefs, and ref-list stability', async () => {
  // 1) Inline card preserves checkbox focus across re-render.
  const inlineEnv = createPageSandbox(getTarget('inline'));
  inlineEnv.emitWindowMessage({
    jsonrpc: '2.0',
    id: inlineEnv.posted[0].id,
    result: { hostCapabilities: { updateModelContext: {} }, hostContext: { theme: 'light' } },
  });
  await flush();
  inlineEnv.emitWindowMessage({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-result',
    params: {
      structuredContent: {
        title: '焦点测试',
        sourceDir: 'D:\\repo',
        maxVisible: 5,
        items: [
          { name: 'a.ts', path: 'D:\\repo\\a.ts', exists: true, size: 10, ext: '.ts' },
          { name: 'b.ts', path: 'D:\\repo\\b.ts', exists: true, size: 20, ext: '.ts' },
        ],
      },
    },
  });
  const firstCheck = inlineEnv.elements.get('list').querySelector('.row-check');
  firstCheck.focus();
  assert.strictEqual(inlineEnv.sandbox.document.activeElement, firstCheck);
  firstCheck.dispatch('change');
  const reRenderedCheck = inlineEnv.elements.get('list').querySelector('.row-check');
  assert.notStrictEqual(reRenderedCheck, firstCheck);
  assert.strictEqual(inlineEnv.sandbox.document.activeElement, reRenderedCheck, 'checkbox focus must survive re-render');

  // 2) Browser card: removed controls absent, Quick Look skips cache scan, roving tabindex recovers when focused button hides,
  //    rename Escape returns focus to list-container, and Enter in action dialog ignores re-entry while disabled.
  const browserEnv = createPageSandbox(getTarget('browser'));
  assert.equal(browserEnv.elements.get('btn-sort-dir'), undefined);
  assert.equal(browserEnv.elements.get('ql-cache-text'), undefined);
  assert.equal(browserEnv.elements.get('btn-ql-clean-cache'), undefined);

  browserEnv.emitWindowMessage({
    jsonrpc: '2.0',
    id: browserEnv.posted[0].id,
    result: { hostCapabilities: { updateModelContext: {} }, hostContext: { theme: 'light' } },
  });
  await flush();
  browserEnv.emitWindowMessage({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-result',
    params: {
      structuredContent: {
        mode: 'directory',
        listing: {
          currentPath: 'D:\\repo',
          parentPath: 'D:\\',
          breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
          entries: [
            { name: 'a.md', path: 'D:\\repo\\a.md', isDirectory: false, size: 10, mtimeMs: 100, ext: '.md' },
            { name: 'b.md', path: 'D:\\repo\\b.md', isDirectory: false, size: 20, mtimeMs: 200, ext: '.md' },
          ],
          totalCount: 2,
          truncated: false,
        },
        roots: [],
        prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [], sortBy: 'name', sortDir: 'asc' },
      },
    },
  });

  // Quick Look must NOT call manage_pasted_cache.
  const bRows = browserEnv.elements.get('list-container').querySelectorAll('.file-row');
  bRows[0].dispatch('click');
  browserEnv.emitWindowEvent('keydown', { key: ' ' });
  assert.equal(browserEnv.elements.get('quick-look-dialog').open, true);
  assert.equal(browserEnv.posted.filter((m) => m.params?.name === 'manage_pasted_cache').length, 0);
  browserEnv.elements.get('btn-ql-close').click();

  // Select 2 items -> batch bar roving tabindex keeps single tab stop (0 on first visible, -1 on others).
  const batchIds = ['btn-batch-attach', 'btn-batch-copy-files', 'btn-batch-copy-paths', 'btn-batch-trash', 'btn-batch-select-all', 'btn-batch-clear'];
  const getVisibleBatch = () => batchIds.map((id) => browserEnv.elements.get(id)).filter((b) => b && b.style.display !== 'none');
  bRows[1].dispatch('click', { shiftKey: true });
  assert.equal(getVisibleBatch().filter((b) => b.tabIndex === 0).length, 1);

  // Move roving active tab stop to btn-batch-trash, then switch to artifacts mode where btn-batch-trash hides.
  const btnTrash = browserEnv.elements.get('btn-batch-trash');
  btnTrash.focus();
  browserEnv.elements.get('batch-bar').dispatch('focusin', { target: btnTrash });
  assert.equal(btnTrash.tabIndex, 0);

  browserEnv.elements.get('tab-artifacts').click();
  const artReq = browserEnv.posted.find((m) => m.params?.name === 'get_recent_artifacts');
  browserEnv.emitWindowMessage({
    jsonrpc: '2.0',
    id: artReq.id,
    result: {
      structuredContent: {
        mode: 'artifacts',
        artifacts: {
          items: [
            { name: 'r1.md', path: 'C:\\brain\\c1\\r1.md', conversationId: 'c1', relativePath: 'r1.md', isDirectory: false, size: 10, mtimeMs: 10 },
            { name: 'r2.md', path: 'C:\\brain\\c1\\r2.md', conversationId: 'c1', relativePath: 'r2.md', isDirectory: false, size: 20, mtimeMs: 20 },
          ],
        },
        roots: [],
      },
    },
  });
  await flush();
  const artRows = browserEnv.elements.get('list-container').querySelectorAll('.file-row');
  artRows[0].dispatch('click');
  artRows[1].dispatch('click', { shiftKey: true });
  assert.equal(btnTrash.style.display, 'none');
  assert.equal(getVisibleBatch().filter((b) => b.tabIndex === 0).length, 1, 'visible batch toolbar button must regain tabIndex=0');

  // Switch back to directory mode, test Escape on inline rename returns focus to list-container.
  browserEnv.elements.get('tab-dir').click();
  const dirReq = browserEnv.posted.filter((m) => m.params?.name === 'list_directory').at(-1);
  browserEnv.emitWindowMessage({
    jsonrpc: '2.0',
    id: dirReq.id,
    result: {
      structuredContent: {
        mode: 'directory',
        listing: {
          currentPath: 'D:\\repo',
          parentPath: 'D:\\',
          breadcrumbs: [{ name: 'D:\\', path: 'D:\\' }, { name: 'repo', path: 'D:\\repo' }],
          entries: [{ name: 'a.md', path: 'D:\\repo\\a.md', isDirectory: false, size: 10, mtimeMs: 100, ext: '.md' }],
          totalCount: 1,
          truncated: false,
        },
        roots: [],
      },
    },
  });
  await flush();
  browserEnv.elements.get('list-container').querySelector('.file-row').dispatch('click');
  browserEnv.emitWindowEvent('keydown', { key: 'F2' });
  const renInput = browserEnv.elements.get('list-container').querySelector('.inline-rename-input');
  renInput.dispatch('keydown', { key: 'Escape' });
  assert.strictEqual(browserEnv.sandbox.document.activeElement, browserEnv.elements.get('list-container'));

  // Action Dialog rapid Enter while disabled must not send duplicate create_directory.
  browserEnv.elements.get('btn-new-folder').click();
  browserEnv.elements.get('action-dialog-input').value = 'sub-a';
  browserEnv.elements.get('action-dialog-input').dispatch('keydown', { key: 'Enter' });
  browserEnv.elements.get('action-dialog-input').dispatch('keydown', { key: 'Enter' });
  assert.equal(browserEnv.posted.filter((m) => m.params?.name === 'create_directory').length, 1);

  // 3) Question card: picking disables per-question paste/pick buttons & shows waiting status;
  //    clicking an option does not rebuild immutable #ref-files-list DOM.
  const qEnv = createPageSandbox(getTarget('question'));
  qEnv.emitWindowMessage({
    jsonrpc: '2.0',
    id: qEnv.posted[0].id,
    result: { hostCapabilities: { message: {}, updateModelContext: {} }, hostContext: { theme: 'light' } },
  });
  await flush();
  qEnv.emitWindowMessage({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-result',
    params: {
      structuredContent: {
        card: {
          cardId: 'qcard_ui_p1_test',
          title: '交互验证',
          files: [{ name: 'ref.png', path: 'D:\\ref.png', exists: true, isDirectory: false, ext: '.png' }],
          questions: [
            { id: 'q1', prompt: '选择', type: 'single', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
            { id: 'q2', prompt: '文本', type: 'text' },
          ],
        },
        submission: null,
      },
    },
  });
  const initialRefChip = qEnv.elements.get('ref-files-list').children[0];
  qEnv.elements.get('q-body').querySelector('.q-opt').click();
  assert.strictEqual(qEnv.elements.get('ref-files-list').children[0], initialRefChip, '#ref-files-list must not rebuild on option click');

  // Start picking -> per-question buttons disabled and status bar shows waiting message.
  const perQPickBtn = qEnv.elements.get('q-body').querySelector('.q-pick-btn');
  const perQPasteBtn = qEnv.elements.get('q-body').querySelector('.q-paste-btn');
  perQPickBtn.click();
  assert.equal(perQPickBtn.disabled, true);
  assert.equal(perQPasteBtn.disabled, true);
  assert.equal(qEnv.elements.get('status-bar').classList.contains('show'), true);
  assert.match(qEnv.elements.get('status-bar').textContent, /正在等待系统文件选择窗口/);

  const pickReq = qEnv.posted.find((m) => m.params?.name === 'pick_local_files');
  qEnv.emitWindowMessage({
    jsonrpc: '2.0',
    id: pickReq.id,
    result: { structuredContent: { cancelled: true, items: [] } },
  });
  await flush();
  assert.equal(perQPickBtn.disabled, false);
  assert.equal(perQPasteBtn.disabled, false);
  assert.equal(qEnv.elements.get('status-bar').classList.contains('show'), false);
});

test('P1-4: Quick Look decodes UTF-16LE/BE BOM text files while rejecting UTF-32LE and NUL-bearing binaries', async () => {
  const tmpDir = makeTempDir();
  try {
    const lePath = path.join(tmpDir, 'ps-log.txt');
    const leContent = '第一行 PowerShell 输出\r\n第二行 OK';
    fs.writeFileSync(lePath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(leContent, 'utf16le')]));

    const bePath = path.join(tmpDir, 'export-be.reg');
    const beContent = 'Windows Registry Editor\n中文键=值';
    const beBody = Buffer.from(beContent, 'utf16le');
    beBody.swap16();
    fs.writeFileSync(bePath, Buffer.concat([Buffer.from([0xfe, 0xff]), beBody]));

    const emptyBomPath = path.join(tmpDir, 'empty-utf16.txt');
    fs.writeFileSync(emptyBomPath, Buffer.from([0xff, 0xfe]));

    const utf32Path = path.join(tmpDir, 'utf32.bin');
    fs.writeFileSync(utf32Path, Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00]));

    const nulUtf16Path = path.join(tmpDir, 'bad-utf16.bin');
    fs.writeFileSync(nulUtf16Path, Buffer.from([0xff, 0xfe, 0x41, 0x00, 0x00, 0x00, 0x42, 0x00]));

    const leRes = await readQuickLookPreview(lePath);
    assert.equal(leRes.ok, true);
    assert.equal(leRes.preview.kind, 'text');
    assert.equal(leRes.preview.text, leContent);
    assert.equal(leRes.preview.lineCount, 2);

    const beRes = await readQuickLookPreview(bePath);
    assert.equal(beRes.ok, true);
    assert.equal(beRes.preview.kind, 'text');
    assert.equal(beRes.preview.text, beContent);

    const emptyRes = await readQuickLookPreview(emptyBomPath);
    assert.equal(emptyRes.ok, true);
    assert.equal(emptyRes.preview.kind, 'text');
    assert.equal(emptyRes.preview.text, '');

    const utf32Res = await readQuickLookPreview(utf32Path);
    assert.equal(utf32Res.ok, true);
    assert.equal(utf32Res.preview.kind, 'binary');

    const nulRes = await readQuickLookPreview(nulUtf16Path);
    assert.equal(nulRes.ok, true);
    assert.equal(nulRes.preview.kind, 'binary');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('readQuickLookPreview decodes GBK/GB18030 text and handles truncated UTF-8 multi-byte boundaries', async () => {
  const tmpDir = makeTempDir();
  try {
    const gbkPath = path.join(tmpDir, 'report.csv');
    // GBK bytes for "中文,123\r\n测试"
    const gbkBytes = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x2c, 0x31, 0x32, 0x33, 0x0d, 0x0a, 0xb2, 0xe2, 0xca, 0xd4]);
    fs.writeFileSync(gbkPath, gbkBytes);

    const gbkRes = await readQuickLookPreview(gbkPath);
    assert.equal(gbkRes.ok, true);
    assert.equal(gbkRes.preview.kind, 'text');
    assert.equal(gbkRes.preview.text, '中文,123\r\n测试');
    assert.equal(gbkRes.preview.lineCount, 2);
    assert.equal(gbkRes.preview.truncated, false);

    const gbkTruncRes = await readQuickLookPreview(gbkPath, { maxBytes: 3 });
    assert.equal(gbkTruncRes.ok, true);
    assert.equal(gbkTruncRes.preview.kind, 'text');
    assert.equal(gbkTruncRes.preview.text, '中');
    assert.equal(gbkTruncRes.preview.truncated, true);

    const utf8Path = path.join(tmpDir, 'utf8-cn.txt');
    fs.writeFileSync(utf8Path, '中文内容', 'utf8');
    // 5 bytes cuts right inside the second 3-byte UTF-8 character ("文"); must stay UTF-8 instead of falling back to GB18030.
    const utf8TruncRes = await readQuickLookPreview(utf8Path, { maxBytes: 5 });
    assert.equal(utf8TruncRes.ok, true);
    assert.equal(utf8TruncRes.preview.kind, 'text');
    assert.equal(utf8TruncRes.preview.text, '中');
    assert.equal(utf8TruncRes.preview.truncated, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('readQuickLookPreview treats unambiguous binary extensions (e.g. .pdf) and late-offset binary bytes as binary without hurting .ts/.ps/.pl', async () => {
  const tmpDir = makeTempDir();
  try {
    // Uncompressed pure-ASCII PDF must classify as binary without reading/dumping PDF source.
    const pdfPath = path.join(tmpDir, 'spec.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'utf8');
    const pdfRes = await readQuickLookPreview(pdfPath);
    assert.equal(pdfRes.ok, true);
    assert.equal(pdfRes.preview.kind, 'binary');

    // Extensionless/unknown file with >8KB text preamble followed by NUL/binary bytes must be caught by full-slice scan.
    const lateBinPath = path.join(tmpDir, 'mixed-late-binary.dat');
    const headerText = Buffer.from('A'.repeat(9000), 'utf8');
    const binaryTail = Buffer.from([0x78, 0x9c, 0x00, 0x01, 0x02, 0xff]);
    fs.writeFileSync(lateBinPath, Buffer.concat([headerText, binaryTail]));
    const lateBinRes = await readQuickLookPreview(lateBinPath);
    assert.equal(lateBinRes.ok, true);
    assert.equal(lateBinRes.preview.kind, 'binary');

    // UTF-16LE text >8KB stays text; UTF-16LE with NUL unit after 8KB is classified as binary.
    const utf16TextPath = path.join(tmpDir, 'long-utf16.txt');
    const longBody = 'Hello\r\n'.repeat(1500);
    fs.writeFileSync(utf16TextPath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(longBody, 'utf16le')]));
    const utf16TextRes = await readQuickLookPreview(utf16TextPath);
    assert.equal(utf16TextRes.ok, true);
    assert.equal(utf16TextRes.preview.kind, 'text');
    assert.equal(utf16TextRes.preview.text.startsWith('Hello\r\n'), true);

    const utf16LateNulPath = path.join(tmpDir, 'late-nul-utf16.bin');
    fs.writeFileSync(
      utf16LateNulPath,
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('B'.repeat(4500), 'utf16le'), Buffer.from([0x00, 0x00])])
    );
    const utf16LateNulRes = await readQuickLookPreview(utf16LateNulPath);
    assert.equal(utf16LateNulRes.ok, true);
    assert.equal(utf16LateNulRes.preview.kind, 'binary');

    // Ambiguous extensions (.ts, .ps, .pl) with text content must NOT be short-circuited as binary.
    for (const [name, content] of [
      ['app.ts', 'export const x: number = 1;\n'],
      ['script.ps', '%!PS-Adobe-3.0\nshowpage\n'],
      ['tool.pl', 'use strict;\nprint "ok\\n";\n'],
    ]) {
      const p = path.join(tmpDir, name);
      fs.writeFileSync(p, content, 'utf8');
      const r = await readQuickLookPreview(p);
      assert.equal(r.ok, true);
      assert.equal(r.preview.kind, 'text', `${name} must remain text previewable`);
      assert.equal(r.preview.text, content);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('create_directory and rename_entry bound stalled remote/network existence probes and write I/O', async (t) => {
  const tmpDir = makeTempDir();
  try {
    const h = createMockHarness(tmpDir);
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
    const h = createMockHarness(tmpDir);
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
    h.setPickerResult({ cancelled: false, paths: [imgFile] });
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
    const h = createMockHarness(tmpDir);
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

    const h = createMockHarness(tmpDir);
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
    const h = createMockHarness(tmpDir);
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
