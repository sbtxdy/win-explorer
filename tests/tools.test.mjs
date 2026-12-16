import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { collectSchemaIssues } from '../scripts/doctor.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readImagePreviewDataUrl, readQuickLookPreview, validateWindowsEntryName } from '../server/file-preview.mjs';
import { readDirectoryEntries } from '../server/fs-browse.mjs';
import { buildInlineItems } from '../server/inline-card.mjs';
import { PLUGIN_ROOT, resetRemoteProbeState, samePath } from '../server/paths.mjs';
import {
  PASTED_IMAGE_RECENT_GRACE_MS,
  clearSessionPastedImages,
  getSessionPastedImages,
  inspectPastedImagesCache,
  normalizeDraftInput,
  validateAndNormalizeAnswers,
} from '../server/questions.mjs';
import { resolveDrivesForPaths } from '../server/tools/common.mjs';
import { TOOLS, createToolHandler } from '../server/tools/index.mjs';
import { ONE_PX_PNG, makeTempDir, useTempDir } from './helpers/fixtures.mjs';
import { SAMPLE_DRIVES, createToolHarness } from './helpers/tool-harness.mjs';

const HAS_GIT = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
})();

// Dynamic classification registry for every MCP tool in TOOLS.
// Any newly registered tool missing from this table fails the contract tests immediately.
const TOOL_PATH_POLICY = {
  // Model/navigation tools that allow #L10 / #L10-L20 / :10 / :10:5 line-ref stripping when literal does not exist
  open_explorer_browser: { pathMode: 'suffix-strip', remoteMode: 'direct' },
  list_directory: { pathMode: 'suffix-strip', remoteMode: 'direct' },
  show_files_inline: { pathMode: 'suffix-strip', remoteMode: 'direct' },
  reveal_in_explorer: { pathMode: 'suffix-strip', remoteMode: 'direct' },
  ask_card: { pathMode: 'suffix-strip', remoteMode: 'direct' },
  get_question_state: { pathMode: 'suffix-strip', remoteMode: 'direct' },

  // Mixed tool: `paths` is strictly literalOnly; `directory` & `git` modes allow suffix stripping
  refresh_inline_files: { pathMode: 'mixed', remoteMode: 'direct' },

  // Strictly literalOnly tools: never strip #L1 / #L1-L5 / :10 / :10:5 onto sibling files or directories
  update_browser_prefs: { pathMode: 'literal-only', remoteMode: 'direct' },
  create_directory: { pathMode: 'literal-only', remoteMode: 'direct' },
  create_file: { pathMode: 'literal-only', remoteMode: 'direct' },
  paste_entries: { pathMode: 'literal-only', remoteMode: 'direct' },
  compress_to_zip: { pathMode: 'literal-only', remoteMode: 'direct' },
  rename_entry: { pathMode: 'literal-only', remoteMode: 'direct' },
  trash_entries: { pathMode: 'literal-only', remoteMode: 'direct' },
  preview_file_content: { pathMode: 'literal-only', remoteMode: 'direct' },
  prepare_html_preview: { pathMode: 'literal-only', remoteMode: 'direct' },
  get_git_diff: { pathMode: 'literal-only', remoteMode: 'direct' },
  git_stage_file: { pathMode: 'literal-only', remoteMode: 'direct' },
  list_git_commits: { pathMode: 'literal-only', remoteMode: 'direct' },
  set_browser_target: { pathMode: 'literal-only', remoteMode: 'direct' },
  create_context_resource_links: { pathMode: 'literal-only', remoteMode: 'direct' },
  open_folder_in_explorer: { pathMode: 'literal-only', remoteMode: 'direct' },
  open_in_system: { pathMode: 'literal-only', remoteMode: 'direct' },
  open_terminal: { pathMode: 'literal-only', remoteMode: 'direct' },
  copy_file_to_clipboard: { pathMode: 'literal-only', remoteMode: 'direct' },
  copy_image_to_clipboard: { pathMode: 'literal-only', remoteMode: 'direct' },
  show_properties: { pathMode: 'literal-only', remoteMode: 'direct' },
  open_in_editor: { pathMode: 'literal-only', remoteMode: 'direct' },
  compare_files: { pathMode: 'literal-only', remoteMode: 'direct' },
  submit_question_answer: { pathMode: 'literal-only', remoteMode: 'direct' },
  save_question_draft: { pathMode: 'literal-only', remoteMode: 'direct' },
  get_image_preview: { pathMode: 'literal-only', remoteMode: 'direct' },
  ocr_image: { pathMode: 'literal-only', remoteMode: 'direct' },

  // Indirect path sources (OS clipboard or OpenFileDialog rather than explicit path args)
  read_clipboard_files: { pathMode: 'indirect-mixed', remoteMode: 'indirect' },
  pick_local_files: { pathMode: 'indirect-literal-only', remoteMode: 'indirect' },

  // Non-path tools (no filesystem path parameters)
  get_recent_artifacts: { pathMode: 'no-path', remoteMode: 'none' },
  consume_browser_target: { pathMode: 'no-path', remoteMode: 'none' },
  manage_pasted_cache: { pathMode: 'no-path', remoteMode: 'none' },
  copy_text_to_clipboard: { pathMode: 'no-path', remoteMode: 'none' },
  capture_screen_clip: { pathMode: 'no-path', remoteMode: 'none' },
  get_clipboard_history: { pathMode: 'no-path', remoteMode: 'none' },
};

const PATH_LIKE_PROP_NAMES = new Set([
  'path',
  'paths',
  'parentDir',
  'directory',
  'baseDir',
  'pinPath',
  'unpinPath',
  'git',
  'oldPath',
  'files',
  'extraFiles',
]);

function assertToolPolicyRegistryComplete() {
  const registered = TOOLS.map((tool) => tool.name).sort();
  const classified = Object.keys(TOOL_PATH_POLICY).sort();
  assert.deepEqual(
    classified,
    registered,
    'Every tool in TOOLS must be classified in TOOL_PATH_POLICY (add new tools to the registry and test cases)'
  );
  for (const tool of TOOLS) {
    const policy = TOOL_PATH_POLICY[tool.name];
    if (policy.pathMode === 'no-path') {
      const props = Object.keys(tool.inputSchema?.properties || {});
      const leakedPathProps = props.filter((prop) => PATH_LIKE_PROP_NAMES.has(prop));
      assert.deepEqual(
        leakedPathProps,
        [],
        `${tool.name} is classified as no-path but declares path-like properties: ${leakedPathProps.join(', ')}`
      );
    }
  }
}

function flipAsciiCase(str) {
  return String(str).replace(/[a-zA-Z]/g, (ch) =>
    ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase()
  );
}

test('show_files_inline warns in model text for unexpected missing paths and resolves baseDir', async (t) => {
  const tmpDir = useTempDir(t);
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
  assert.ok(res.content[0].text.includes('极短一句收口'));
  assert.ok(res.content[0].text.includes('勿留空'));
  assert.equal(res.content[0].text.includes('勿补话'), false);
  assert.ok(res.content[0].text.includes('enter_plan_mode'));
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
});

test('show_files_inline resolves baseDir consistently across directory/git/paths and non-drive absolute forms, and persists list gitBase', async (t) => {
  const rootDir = useTempDir(t);
  const projA = path.join(rootDir, 'projA');
  const subA = path.join(projA, 'src');
  const projB = path.join(rootDir, 'projB');
  fs.mkdirSync(subA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });
  fs.writeFileSync(path.join(subA, 'a.js'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(projB, 'b.js'), 'export const b = 2;\n', 'utf8');

  const { handle } = createToolHarness(rootDir);

  // 1) Relative directory ("src" and ".") must resolve against baseDir, not process.cwd().
  const relDir = await handle('show_files_inline', { baseDir: projA, directory: 'src' });
  assert.equal(relDir.isError, undefined);
  assert.equal(relDir.structuredContent.sourceDir.toLowerCase(), subA.toLowerCase());
  assert.deepEqual(relDir.structuredContent.items.map((it) => it.name), ['a.js']);

  const dotDir = await handle('show_files_inline', { baseDir: subA, directory: '.' });
  assert.equal(dotDir.isError, undefined);
  assert.equal(dotDir.structuredContent.sourceDir.toLowerCase(), subA.toLowerCase());
  assert.deepEqual(dotDir.structuredContent.items.map((it) => it.name), ['a.js']);

  // 2) Non-drive absolute formats (file:// URI, Git Bash /d/..., quoted path) ignore unrelated baseDir.
  const toFileUrl = (p) => `file:///${p.replace(/\\/g, '/')}`;
  const toGitBashPath = (p) => {
    const m = /^([A-Za-z]):[\\/](.*)$/.exec(p);
    return m ? `/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}` : p;
  };
  for (const rawDir of [toFileUrl(projB), toGitBashPath(projB), `"${projB}"`]) {
    const res = await handle('show_files_inline', { baseDir: projA, directory: rawDir });
    assert.equal(res.isError, undefined, `directory=${rawDir} should resolve cleanly`);
    assert.equal(res.structuredContent.sourceDir.toLowerCase(), projB.toLowerCase());
    assert.deepEqual(res.structuredContent.items.map((it) => it.name), ['b.js']);
  }

  if (HAS_GIT) {
    const gitExec = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
    gitExec(projB, ['init']);
    gitExec(projB, ['config', 'user.email', 'test@example.com']);
    gitExec(projB, ['config', 'user.name', 'Test User']);
    const repoSub = path.join(projB, 'nested');
    fs.mkdirSync(repoSub);
    const trackedFile = path.join(repoSub, 'tracked.js');
    fs.writeFileSync(trackedFile, 'v1\n', 'utf8');
    gitExec(projB, ['add', '.']);
    gitExec(projB, ['commit', '-m', 'init']);
    fs.writeFileSync(path.join(projB, 'b.js'), 'export const b = 22;\n', 'utf8');
    gitExec(projB, ['add', 'b.js']);
    gitExec(projB, ['commit', '-m', 'second']);
    fs.writeFileSync(trackedFile, 'v2\n', 'utf8');

    // 3) git mode resolves relative subdir against baseDir AND handles file://, /d/..., quoted paths even with another baseDir.
    const gitRel = await handle('show_files_inline', { baseDir: projB, git: 'nested' });
    assert.equal(gitRel.isError, undefined);
    assert.equal(gitRel.structuredContent.sourceMode, 'git');
    assert.deepEqual(gitRel.structuredContent.items.map((it) => it.name), ['tracked.js']);

    for (const rawGit of [toFileUrl(projB), toGitBashPath(projB), `"${projB}"`]) {
      const gitRes = await handle('show_files_inline', { baseDir: projA, git: rawGit });
      assert.equal(gitRes.isError, undefined, `git=${rawGit} should resolve cleanly`);
      assert.equal(gitRes.structuredContent.sourceDir.toLowerCase(), projB.toLowerCase());
      assert.deepEqual(gitRes.structuredContent.items.map((it) => it.name), ['tracked.js']);
    }

    // 4) list mode persists explicit gitBase even when the listed files currently have zero diff against gitBase.
    const cleanList = await handle('show_files_inline', {
      baseDir: projB,
      paths: ['b.js'],
      gitBase: 'HEAD',
    });
    assert.equal(cleanList.isError, undefined);
    assert.equal(cleanList.structuredContent.sourceMode, 'list');
    assert.equal(cleanList.structuredContent.gitBase, 'HEAD');
    assert.equal(cleanList.structuredContent.items[0].git ?? null, null);
  }
});

test('show_files_inline surfaces truncation and omittedCount when exceeding 200 unique items', async (t) => {
  const tmpDir = useTempDir(t);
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

  // Directory mode exceeding 200 entries must report totalCount, 200 cap, and omittedCount in model text & structuredContent.
  const bigDir = path.join(tmpDir, 'many-files');
  fs.mkdirSync(bigDir);
  for (let i = 0; i < 205; i += 1) {
    fs.writeFileSync(path.join(bigDir, `item-${String(i).padStart(3, '0')}.txt`), 'x', 'utf8');
  }
  const dirTruncRes = await handle('show_files_inline', { directory: bigDir });
  assert.equal(dirTruncRes.isError, undefined);
  assert.equal(dirTruncRes.structuredContent.items.length, 200);
  assert.equal(dirTruncRes.structuredContent.truncated, true);
  assert.equal(dirTruncRes.structuredContent.totalCount, 205);
  assert.equal(dirTruncRes.structuredContent.omittedCount, 5);
  assert.match(dirTruncRes.content[0].text, /目录共 205 项，已达 200 项上限，另省略 5 项/);

  const refreshDirRes = await handle('refresh_inline_files', { directory: bigDir });
  assert.equal(refreshDirRes.structuredContent.items.length, 200);
  assert.equal(refreshDirRes.structuredContent.truncated, true);
  assert.equal(refreshDirRes.structuredContent.totalCount, 205);
  assert.equal(refreshDirRes.structuredContent.omittedCount, 5);
  assert.match(refreshDirRes.content[0].text, /共 205 项，已截断省略 5 项/);
});

test('open_explorer_browser skips directory scan in artifacts mode and falls back on unreadable default dir', async (t) => {
  const tmpDir = useTempDir(t);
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
});

test('open_explorer_browser and list_directory avoid sync stat/lstat on UNC and offline network paths', async (t) => {
  const tmpDir = useTempDir(t);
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
});

test('action tools validate missing paths, support batch copy, and avoid redundant prefs writes or drive refreshes', async (t) => {
  const tmpDir = useTempDir(t);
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
});

test('ask_card warns on missing ref files, supports allowOverwrite resubmit, and surfaces clipboard truncation', async (t) => {
  const tmpDir = useTempDir(t);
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
  assert.ok(askRes.content[0].text.includes('极短一句收口'));
  assert.ok(askRes.content[0].text.includes('勿留空'));
  assert.equal(askRes.content[0].text.includes('勿补话'), false);
  assert.ok(askRes.content[0].text.includes('enter_plan_mode'));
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
  assert.match(askCard.description, /1-8 题/);
  assert.match(askCard.inputSchema.properties.questions.description, /1-8 个问题/);
  assert.match(askCard.inputSchema.properties.questions.items.properties.id.description, /q1\.\.q8/);
  assert.match(optsDesc, /2-12 个选项/);
  assert.deepEqual(askCard.annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  });
  const inlineTool = TOOLS.find((tool) => tool.name === 'show_files_inline');
  assert.match(inlineTool.inputSchema.properties.paths.description, /baseDir/);
  assert.match(inlineTool.inputSchema.properties.directory.description, /最近产出/);
  assert.match(inlineTool.description, /禁止空正文提前调用/);
  assert.deepEqual(inlineTool.annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
});

test('eager MCP tool schemas and agent instruction files stay within context byte budgets', () => {
  const mcpCfg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'mcp_config.json'), 'utf8'));
  const explorerTools = mcpCfg?.mcpServers?.explorer?.tools || {};
  const eagerBytes = TOOLS
    .filter((tool) => explorerTools[tool.name]?.eager)
    .reduce(
      (sum, tool) =>
        sum +
        Buffer.byteLength(
          JSON.stringify({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }),
          'utf8'
        ),
      0
    );
  assert.ok(eagerBytes <= 3600, `eager MCP tool schemas grew to ${eagerBytes} bytes (budget <= 3600)`);

  const rulesText = fs.readFileSync(path.join(PLUGIN_ROOT, 'rules', 'AGENTS.md'), 'utf8');
  const rulesBytes = Buffer.byteLength(rulesText, 'utf8');
  assert.ok(rulesBytes <= 1100, `rules/AGENTS.md grew to ${rulesBytes} bytes (budget <= 1100)`);
  assert.ok(rulesText.includes('极短一句收口'));
  assert.ok(rulesText.includes('勿留空'));
  assert.equal(rulesText.includes('不在卡片下方补话'), false);
  assert.ok(rulesText.includes('`enter_plan_mode`'));

  const agentsBytes = Buffer.byteLength(fs.readFileSync(path.join(PLUGIN_ROOT, 'AGENTS.md'), 'utf8'), 'utf8');
  assert.ok(agentsBytes <= 750, `AGENTS.md grew to ${agentsBytes} bytes (budget <= 750)`);
});

test('CF_HDROP clipboard files and all TOOLS path-probing tools stay async and bound offline UNC/network probes', async (t) => {
  assertToolPolicyRegistryComplete();
  t.after(() => resetRemoteProbeState());
  const tmpDir = useTempDir(t);
  const h = createToolHarness(tmpDir);
  h.setDrivesMock([
    { letter: 'C', path: 'C:\\', driveType: 'fixed' },
    { letter: 'Z', path: 'Z:\\', driveType: 'network' },
  ], []);

  const origExistsSync = fs.existsSync;
  const origStatSync = fs.statSync;
  const origLstatSync = fs.lstatSync;
  const origAsyncLstat = fs.promises.lstat;
  const origAsyncStat = fs.promises.stat;
  const remoteSyncHits = [];
  const isRemote = (target) => {
    const s = String(target);
    return s.startsWith('\\\\offline-nas') || s.toUpperCase().startsWith('Z:');
  };

  t.mock.method(fs, 'existsSync', (target, ...rest) => {
    if (isRemote(target)) remoteSyncHits.push(['existsSync', String(target)]);
    return origExistsSync(target, ...rest);
  });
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

  const coveredRemoteTools = new Set();

  // CF_HDROP paths containing offline UNC and offline mapped drive must not block sync or hang indefinitely.
  h.setClipboardMock({
    kind: 'files',
    paths: ['\\\\offline-nas\\share\\a.pdf', 'Z:\\offline\\b.docx'],
    text: '',
    truncated: false,
  });
  const started = Date.now();
  const clipRes = await h.handle('read_clipboard_files', {});
  coveredRemoteTools.add('read_clipboard_files');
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
  coveredRemoteTools.add('show_files_inline');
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
  coveredRemoteTools.add('refresh_inline_files');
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
  coveredRemoteTools.add('ask_card');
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
  coveredRemoteTools.add('submit_question_answer');
  assert.equal(submitRes.isError, undefined);
  assert.equal(submitRes.structuredContent.submission.extraFiles.length, 2);
  assert.ok(
    Date.now() - cardsStarted < 7000,
    'show_files_inline / refresh_inline_files / ask_card / submit_question_answer must bound hanging remote probes'
  );

  // Create an unsubmitted card so save_question_draft exercises real remote attachment probing.
  const draftCardRes = await h.handle('ask_card', {
    title: '离线草稿卡片',
    questions: [{ id: 'q1', prompt: '说明', type: 'text' }],
  });
  const draftCardId = draftCardRes.structuredContent.card.cardId;

  // Dynamic concurrent execution across ALL remaining path-probing tools in TOOLS (including v2.1.0 tools).
  const localFile = path.join(tmpDir, 'keep-local.txt');
  fs.writeFileSync(localFile, 'local', 'utf8');
  h.setPickFilesMock({
    cancelled: false,
    paths: ['Z:\\offline\\picked.png', '\\\\offline-nas\\share\\picked.txt'],
  });
  resetRemoteProbeState();

  const concurrentCases = [
    {
      tool: 'open_explorer_browser',
      run: () => h.handle('open_explorer_browser', { path: 'Z:\\offline\\dir' }),
      check: (res) => {
        assert.equal(res.isError, undefined);
        assert.equal(res.structuredContent.missingRequestedPath, 'Z:\\offline\\dir');
      },
    },
    {
      tool: 'list_directory',
      run: () => h.handle('list_directory', { path: 'Z:\\offline\\dir' }).catch((e) => e),
      check: (err) => assert.match(err instanceof Error ? err.message : '', /路径不存在/),
    },
    {
      tool: 'update_browser_prefs',
      run: () => h.handle('update_browser_prefs', { pinPath: 'Z:\\offline\\dir' }),
      check: (res) => {
        assert.equal(res.isError, true);
        assert.match(res.content[0].text, /无法收藏/);
        assert.equal(h.stateStore.getState().pinnedPaths.length, 0);
      },
    },
    {
      tool: 'create_directory',
      run: () => h.handle('create_directory', { parentDir: 'Z:\\offline\\dir', name: 'sub' }),
      check: (res) => {
        assert.equal(res.isError, true);
        assert.match(res.content[0].text, /父目录不存在/);
      },
    },
    {
      tool: 'rename_entry',
      run: () => h.handle('rename_entry', { path: 'Z:\\offline\\old.txt', newName: 'new.txt' }),
      check: (res) => {
        assert.equal(res.isError, true);
        assert.match(res.content[0].text, /文件或目录不存在/);
      },
    },
    {
      tool: 'trash_entries',
      run: () => h.handle('trash_entries', { paths: ['Z:\\offline\\gone.txt'] }),
      check: (res) => {
        assert.equal(res.isError, true);
        assert.match(res.content[0].text, /网络路径不支持安全移入回收站/);
      },
    },
    {
      tool: 'preview_file_content',
      run: () => h.handle('preview_file_content', { path: 'Z:\\offline\\note.txt' }),
      check: (res) => {
        assert.equal(res.isError, true);
        assert.match(res.content[0].text, /文件或目录不存在/);
      },
    },
    {
      tool: 'prepare_html_preview',
      run: () => h.handle('prepare_html_preview', { path: 'Z:\\offline\\widget.html' }),
      check: (res) => {
        assert.equal(res.isError, true);
        assert.match(res.content[0].text, /HTML 文件不存在/);
      },
    },
    {
      tool: 'show_files_inline',
      label: 'show_files_inline(directory)',
      run: () => h.handle('show_files_inline', { directory: 'Z:\\offline\\dir' }).catch((e) => e),
      check: (err) => assert.match(err instanceof Error ? err.message : '', /路径不存在/),
    },
    {
      tool: 'show_files_inline',
      label: 'show_files_inline(git)',
      run: () => h.handle('show_files_inline', { git: 'Z:\\offline\\repo' }).catch((e) => e),
      check: (err) => assert.match(err instanceof Error ? err.message : '', /路径不存在|网络路径访问超时/),
    },
    {
      tool: 'refresh_inline_files',
      label: 'refresh_inline_files(directory)',
      run: () => h.handle('refresh_inline_files', { directory: 'Z:\\offline\\dir' }).catch((e) => e),
      check: (err) => assert.match(err instanceof Error ? err.message : '', /路径不存在/),
    },
    {
      tool: 'refresh_inline_files',
      label: 'refresh_inline_files(git)',
      run: () => h.handle('refresh_inline_files', { mode: 'git', git: 'Z:\\offline\\repo' }).catch((e) => e),
      check: (err) => assert.match(err instanceof Error ? err.message : '', /路径不存在|网络路径访问超时/),
    },
    {
      tool: 'get_git_diff',
      run: () => h.handle('get_git_diff', { path: 'Z:\\offline\\repo\\a.txt' }),
      check: (res) => {
        assert.equal(res.isError, true);
        assert.match(res.content[0].text, /网络路径访问超时|不在 git 仓库内/);
      },
    },
    {
      tool: 'reveal_in_explorer',
      run: () => h.handle('reveal_in_explorer', { path: '\\\\offline-nas\\share\\x.txt' }),
      check: (res) => assert.equal(res.isError, true),
    },
    {
      tool: 'open_folder_in_explorer',
      run: () => h.handle('open_folder_in_explorer', { path: 'Z:\\offline\\dir' }),
      check: (res) => assert.equal(res.isError, true),
    },
    {
      tool: 'open_in_system',
      run: () => h.handle('open_in_system', { path: '\\\\offline-nas\\share\\x.txt' }),
      check: (res) => assert.equal(res.isError, true),
    },
    {
      tool: 'open_terminal',
      run: () => h.handle('open_terminal', { path: 'Z:\\offline\\dir' }),
      check: (res) => assert.equal(res.isError, true),
    },
    {
      tool: 'copy_file_to_clipboard',
      label: 'copy_file_to_clipboard(mixed)',
      run: () => h.handle('copy_file_to_clipboard', {
        paths: [localFile, 'Z:\\offline\\gone.txt', '\\\\offline-nas\\share\\gone.pdf'],
      }),
      check: (res) => {
        assert.equal(res.isError, undefined);
        assert.equal(res.structuredContent.count, 1);
        assert.equal(res.structuredContent.skipped, 2);
        assert.deepEqual(res.structuredContent.paths, [localFile]);
      },
    },
    {
      tool: 'copy_file_to_clipboard',
      label: 'copy_file_to_clipboard(remote-only)',
      run: () => h.handle('copy_file_to_clipboard', { path: '\\\\offline-nas\\share\\x.txt' }),
      check: (res) => assert.equal(res.isError, true),
    },
    {
      tool: 'get_question_state',
      run: () => h.handle('get_question_state', {
        cardInput: {
          title: '离线重连卡片',
          files: [{ path: 'Z:\\offline\\ref.md' }],
          questions: [{ id: 'q1', prompt: '说明', type: 'text' }],
        },
      }),
      check: (res) => {
        assert.equal(res.isError, true);
        assert.match(res.content[0].text, /未能确定对应的提问卡片/);
      },
    },
    {
      tool: 'save_question_draft',
      run: () => h.handle('save_question_draft', {
        cardId: draftCardId,
        answers: { q1: { text: 'draft', files: ['Z:\\offline\\draft.txt'] } },
        extraFiles: ['\\\\offline-nas\\share\\extra.txt'],
      }),
      check: (res) => {
        assert.equal(res.isError, undefined);
        assert.equal(res.structuredContent.saved, true);
        const rec = h.questionStore.getRecord(draftCardId);
        assert.equal(rec.draft.answers.q1.files[0].exists, false);
        assert.equal(rec.draft.extraFiles[0].exists, false);
      },
    },
    {
      tool: 'get_image_preview',
      run: () => h.handle('get_image_preview', { path: 'Z:\\offline\\shot.png', maxDim: 160 }),
      check: (res) => {
        assert.equal(res.isError, true);
        assert.match(res.content[0].text, /图片文件不存在/);
      },
    },
    {
      tool: 'pick_local_files',
      run: () => h.handle('pick_local_files', { multiple: true }),
      check: (res) => {
        assert.equal(res.isError, undefined);
        assert.equal(res.structuredContent.cancelled, false);
        assert.equal(res.structuredContent.items.length, 2);
        assert.equal(res.structuredContent.items[0].exists, false);
        assert.equal(res.structuredContent.items[1].exists, false);
      },
    },
    {
      tool: 'set_browser_target',
      run: () => h.handle('set_browser_target', { path: 'Z:\\offline\\target.txt' }),
      check: (res) => {
        assert.equal(res.isError, true);
      },
    },
    {
      tool: 'create_context_resource_links',
      run: () => h.handle('create_context_resource_links', { items: [{ path: 'Z:\\offline\\a.txt' }] }),
      check: (res) => {
        assert.equal(res.isError, undefined);
        assert.deepEqual(res.structuredContent.links, []);
      },
    },
    {
      tool: 'git_stage_file',
      run: () => h.handle('git_stage_file', { paths: ['Z:\\offline\\a.txt'], action: 'stage' }),
      check: (res) => {
        assert.equal(res.isError, true);
      },
    },
    {
      tool: 'list_git_commits',
      run: () => h.handle('list_git_commits', { path: 'Z:\\offline\\repo' }),
      check: (res) => {
        assert.equal(res.isError, true);
      },
    },
    {
      tool: 'create_file',
      run: () => h.handle('create_file', { parentDir: 'Z:\\offline', name: 'x.txt' }),
      check: (res) => {
        assert.equal(res.isError, true);
      },
    },
    {
      tool: 'paste_entries',
      run: () => h.handle('paste_entries', { destDir: 'Z:\\offline', paths: ['Z:\\offline\\a.txt'] }),
      check: (res) => {
        assert.equal(res.isError, true);
      },
    },
    {
      tool: 'compress_to_zip',
      run: () => h.handle('compress_to_zip', { paths: ['Z:\\offline\\a.txt'], destDir: 'Z:\\offline' }),
      check: (res) => {
        assert.equal(res.isError, true);
      },
    },
    {
      tool: 'show_properties',
      run: () => h.handle('show_properties', { path: 'Z:\\offline\\a.txt' }),
      check: (res) => {
        assert.equal(res.isError, true);
      },
    },
    {
      tool: 'open_in_editor',
      run: () => h.handle('open_in_editor', { path: 'Z:\\offline\\a.txt' }),
      check: (res) => {
        assert.equal(res.isError, true);
      },
    },
    {
      tool: 'compare_files',
      run: () => h.handle('compare_files', { leftPath: 'Z:\\offline\\a.txt', rightPath: 'Z:\\offline\\b.txt' }),
      check: (res) => {
        assert.equal(res.isError, true);
      },
    },
    {
      tool: 'copy_image_to_clipboard',
      run: () => h.handle('copy_image_to_clipboard', { path: 'Z:\\offline\\shot.png' }),
      check: (res) => {
        assert.equal(res.isError, true);
      },
    },
    {
      tool: 'ocr_image',
      run: () => h.handle('ocr_image', { path: 'Z:\\offline\\shot.png' }),
      check: (res) => {
        assert.equal(res.isError, true);
      },
    },
  ];

  const actionsStarted = Date.now();
  const results = await Promise.all(concurrentCases.map((c) => c.run()));
  for (let i = 0; i < concurrentCases.length; i += 1) {
    const c = concurrentCases[i];
    coveredRemoteTools.add(c.tool);
    c.check(results[i]);
  }
  assert.ok(
    Date.now() - actionsStarted < 5500,
    'all path-probing tools in TOOLS must bound hanging offline remote probes well below 15s RPC timeout'
  );

  // Verify every path-bearing tool in TOOLS was exercised against offline remote paths.
  const expectedRemoteTools = TOOLS
    .map((tool) => tool.name)
    .filter((name) => TOOL_PATH_POLICY[name].remoteMode !== 'none')
    .sort();
  assert.deepEqual([...coveredRemoteTools].sort(), expectedRemoteTools);
  assert.deepEqual(remoteSyncHits, [], 'zero fs.existsSync/statSync/lstatSync calls allowed on remote paths');
});

test('read_clipboard_files and pick_local_files report truncation metadata when exceeding attachment limit', async (t) => {
  const tmpDir = useTempDir(t);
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

test('ask_card surfaces reference file truncation and omittedCount when exceeding 20 unique files', async (t) => {
  const tmpDir = useTempDir(t);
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
});

test('update_browser_prefs rejects pinning past 50 favorites instead of silently truncating', async (t) => {
  const tmpDir = useTempDir(t);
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
});

test('MRU persistence failures degrade gracefully for show_files_inline, open_explorer_browser, and list_directory', async (t) => {
  const dir = useTempDir(t);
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
  if (typeof h.stateStore.setLastPathAsync === 'function') {
    h.stateStore.setLastPathAsync = async () => {
      throw new Error('lock timed out');
    };
  }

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
});

test('question drafts persist until submit, protect referenced screenshots from prune, and image preview/picker return data URLs', async (t) => {
  const tmpDir = useTempDir(t);
  const h = createToolHarness(tmpDir, { drives: SAMPLE_DRIVES });
  const imgFile = path.join(h.pastedImagesDir, 'clipboard-20261127-120000-abcdef.png');
  const orphanImg = path.join(h.pastedImagesDir, 'clipboard-20261127-110000-orphan.png');
  const recentImg = path.join(h.pastedImagesDir, 'clipboard-20261127-125900-recent.png');
  fs.writeFileSync(imgFile, ONE_PX_PNG);
  fs.writeFileSync(orphanImg, ONE_PX_PNG);
  fs.writeFileSync(recentImg, ONE_PX_PNG);
  const pastGrace = new Date(Date.now() - PASTED_IMAGE_RECENT_GRACE_MS - 60_000);
  fs.utimesSync(imgFile, pastGrace, pastGrace);
  fs.utimesSync(orphanImg, pastGrace, pastGrace);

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

  // Draft-referenced and within-grace screenshots are protected while aged orphan screenshot is pruned.
  const cacheBefore = inspectPastedImagesCache(h.pastedImagesDir, {
    keepPaths: h.questionStore.getReferencedFilePaths(),
    minAgeMs: PASTED_IMAGE_RECENT_GRACE_MS,
  });
  assert.equal(cacheBefore.totalCount, 3);
  assert.equal(cacheBefore.unreferencedCount, 1);

  const statsBefore = await h.handle('manage_pasted_cache', { action: 'stats' });
  assert.equal(statsBefore.structuredContent.totalCount, 3);
  assert.equal(statsBefore.structuredContent.unreferencedCount, 1);

  const pruned = await h.handle('manage_pasted_cache', { action: 'prune' });
  assert.equal(pruned.structuredContent.removed, 1);
  assert.equal(pruned.structuredContent.unreferencedCount, 0);
  assert.equal(fs.existsSync(imgFile), true, 'draft screenshot must be preserved');
  assert.equal(fs.existsSync(recentImg), true, 'within-grace screenshot must be preserved');
  assert.equal(fs.existsSync(orphanImg), false, 'aged orphan screenshot must be pruned');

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
});

test('manage_pasted_cache protects session-pasted screenshots beyond grace period without editOnly and cleans up after session restart', async (t) => {
  t.after(() => clearSessionPastedImages());
  clearSessionPastedImages();
  const tmpDir = useTempDir(t);
  const h = createToolHarness(tmpDir, { drives: SAMPLE_DRIVES });
  const pastGrace = new Date(Date.now() - PASTED_IMAGE_RECENT_GRACE_MS - 120_000);

  const submittedImg = path.join(h.pastedImagesDir, 'clipboard-20261127-100001-sub.png');
  const sessionEditImg = path.join(h.pastedImagesDir, 'clipboard-20261127-100002-edit.png');
  const finalImg = path.join(h.pastedImagesDir, 'clipboard-20261127-100003-final.png');
  const agedOrphan = path.join(h.pastedImagesDir, 'clipboard-20261127-100004-orphan.png');
  const freshRecent = path.join(h.pastedImagesDir, 'clipboard-20261127-100005-fresh.png');
  for (const f of [submittedImg, sessionEditImg, finalImg, agedOrphan, freshRecent]) {
    fs.writeFileSync(f, ONE_PX_PNG);
  }
  for (const f of [submittedImg, sessionEditImg, finalImg, agedOrphan]) {
    fs.utimesSync(f, pastGrace, pastGrace);
  }

  const ask = await h.handle('ask_card', {
    title: '会话级截图保护生命周期',
    questions: [{ id: 'q1', prompt: '说明', type: 'text' }],
  });
  const cardId = ask.structuredContent.card.cardId;

  // 1) Initial submit pins submittedImg durably in questionStore.
  const prep1 = await h.handle('submit_question_answer', {
    cardId,
    phase: 'prepare',
    answers: { q1: { text: '初版', files: [submittedImg] } },
  });
  assert.equal(prep1.isError, undefined);
  const deliveryId1 = prep1.structuredContent.submission.deliveryId;
  const commit1 = await h.handle('submit_question_answer', {
    cardId,
    phase: 'commit',
    deliveryId: deliveryId1,
    deliveredVia: 'message',
  });
  assert.equal(commit1.isError, undefined);

  // 2) Normal save_question_draft still skips on submitted card without altering submission/draft.
  const skipped = await h.handle('save_question_draft', {
    cardId,
    answers: { q1: { text: '被忽略的草稿', files: [sessionEditImg] } },
  });
  assert.equal(skipped.structuredContent.skipped, true);

  // 3) Pasting screenshots via read_clipboard_files records them in bounded sessionPastedImages automatically.
  h.setClipboardMock({ kind: 'image', paths: [sessionEditImg], text: '', truncated: false });
  const paste1 = await h.handle('read_clipboard_files', {});
  assert.equal(paste1.structuredContent.kind, 'image');

  const stateDuringEdit = await h.handle('get_question_state', { cardId });
  assert.equal(stateDuringEdit.structuredContent.draft, null);
  assert.equal(stateDuringEdit.structuredContent.submission.answers.q1.text, '初版');

  // stats & prune agree: only agedOrphan and finalImg (not yet pasted/referenced) are cleanable; submittedImg, sessionEditImg, freshRecent stay safe.
  const stats1 = await h.handle('manage_pasted_cache', { action: 'stats' });
  assert.equal(stats1.structuredContent.totalCount, 5);
  assert.equal(stats1.structuredContent.unreferencedCount, 2);

  // Paste finalImg in this session as well -> prune deletes ONLY agedOrphan while keeping sessionEditImg & finalImg safe past grace period.
  h.setClipboardMock({ kind: 'image', paths: [finalImg], text: '', truncated: false });
  await h.handle('read_clipboard_files', {});

  const prune1 = await h.handle('manage_pasted_cache', { action: 'prune' });
  assert.equal(prune1.structuredContent.removed, 1);
  assert.equal(prune1.structuredContent.unreferencedCount, 0);
  assert.equal(fs.existsSync(agedOrphan), false);
  assert.equal(fs.existsSync(submittedImg), true);
  assert.equal(fs.existsSync(sessionEditImg), true);
  assert.equal(fs.existsSync(finalImg), true);
  assert.equal(fs.existsSync(freshRecent), true);

  // 4) Resubmit with finalImg; after process restart (clearSessionPastedImages), durable questionStore keeps finalImg while abandoned aged submittedImg & sessionEditImg are pruned.
  const prep2 = await h.handle('submit_question_answer', {
    cardId,
    phase: 'prepare',
    allowOverwrite: true,
    previousDeliveryId: deliveryId1,
    answers: { q1: { text: '修订版', files: [finalImg] } },
  });
  assert.equal(prep2.isError, undefined);
  const commit2 = await h.handle('submit_question_answer', {
    cardId,
    phase: 'commit',
    deliveryId: prep2.structuredContent.submission.deliveryId,
    deliveredVia: 'message',
  });
  assert.equal(commit2.isError, undefined);

  clearSessionPastedImages();
  const prune2 = await h.handle('manage_pasted_cache', { action: 'prune' });
  assert.equal(prune2.structuredContent.removed, 2);
  assert.equal(fs.existsSync(submittedImg), false);
  assert.equal(fs.existsSync(sessionEditImg), false);
  assert.equal(fs.existsSync(finalImg), true);
  assert.equal(fs.existsSync(freshRecent), true);
});

test('tools expose drive labels, recursive search, persisted sort/terminal prefs, guarded file operations, Quick Look, and inline rescans', async (t) => {
  const tmpDir = useTempDir(t);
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
});

test('trash_entries blocks UNC, network, removable and RAM drives; image previews skip GDI+ for large WebP and remote files', async (t) => {
  const tmpDir = useTempDir(t);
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
  const tmpDir = useTempDir(t);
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
});

test('oversized local images skip STA GDI+ thumb and 64MP pixel cap refuses base64 fallback', async (t) => {
  const tmpDir = useTempDir(t);
  const h = createToolHarness(tmpDir, { drives: SAMPLE_DRIVES });

  // 1) Local image exceeding MAX_GDI_THUMB_BYTES (32MB) must skip STA makeImageThumb and return size error.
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

  // 2) Highly compressed 200KB-2MB image exceeding 64MP pixel cap must NOT fall back to direct base64 read.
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
});

test('list_directory saveSort merges state lock and degrades gracefully alongside ask_card saveCard failures', async (t) => {
  const tmpDir = useTempDir(t);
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
  if (typeof h.stateStore.mutateAsync === 'function') {
    const origMutateAsync = h.stateStore.mutateAsync;
    h.stateStore.mutateAsync = (fn) => {
      mutateCalls += 1;
      return origMutateAsync(fn);
    };
  }
  const origSetLastPath = h.stateStore.setLastPath;
  h.stateStore.setLastPath = (p) => {
    setLastPathCalls += 1;
    return origSetLastPath(p);
  };
  if (typeof h.stateStore.setLastPathAsync === 'function') {
    const origSetLastPathAsync = h.stateStore.setLastPathAsync;
    h.stateStore.setLastPathAsync = (p) => {
      setLastPathCalls += 1;
      return origSetLastPathAsync(p);
    };
  }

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
  if (typeof h.stateStore.mutateAsync === 'function') {
    h.stateStore.mutateAsync = async () => {
      throw new Error('state lock timed out');
    };
  }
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
});

test('all TOOLS enforce their classified literalOnly vs suffix-stripping path contract', async (t) => {
  assertToolPolicyRegistryComplete();
  const tmpDir = useTempDir(t);
  const h = createToolHarness(tmpDir, { drives: SAMPLE_DRIVES });

  // Sibling targets WITHOUT #L / :line siblings on disk.
  const siblingFile = path.join(tmpDir, 'note.txt');
  const siblingDir = path.join(tmpDir, 'sub');
  const siblingPng = path.join(tmpDir, 'shot.png');
  const siblingHtml = path.join(tmpDir, 'page.html');
  fs.writeFileSync(siblingFile, 'hello sibling\nline 2', 'utf8');
  fs.mkdirSync(siblingDir);
  fs.writeFileSync(siblingPng, ONE_PX_PNG);
  fs.writeFileSync(siblingHtml, '<h1>hi</h1>', 'utf8');

  // Real literal #L1 / #L1-L5 files alongside a base file (Windows permits '#' in filenames).
  const realBase = path.join(tmpDir, 'real.txt');
  const realLiteralL1 = path.join(tmpDir, 'real.txt#L1');
  const realLiteralRange = path.join(tmpDir, 'real.txt#L1-L5');
  fs.writeFileSync(realBase, 'base-content', 'utf8');
  fs.writeFileSync(realLiteralL1, 'literal-hash-1', 'utf8');
  fs.writeFileSync(realLiteralRange, 'literal-hash-range', 'utf8');

  // Optional mini git repo so get_git_diff tests literalOnly against a real modified tracked file.
  let gitTrackedFile = siblingFile;
  if (HAS_GIT) {
    const repoDir = path.join(tmpDir, 'mini-repo');
    fs.mkdirSync(repoDir);
    const runGitSync = (...args) => execFileSync('git', [
      '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args,
    ], { cwd: repoDir, stdio: 'pipe', windowsHide: true });
    runGitSync('init', '-q');
    gitTrackedFile = path.join(repoDir, 'tracked.txt');
    fs.writeFileSync(gitTrackedFile, 'v1\n', 'utf8');
    runGitSync('add', '.');
    runGitSync('commit', '-qm', 'init');
    fs.writeFileSync(gitTrackedFile, 'v1\nv2\n', 'utf8');
    const baselineDiff = await h.handle('get_git_diff', { path: gitTrackedFile });
    assert.equal(baselineDiff.isError, undefined);
    assert.equal(baselineDiff.structuredContent.clean, false);
    assert.ok(baselineDiff.structuredContent.sections.length > 0);
  }

  // Save a card for get_question_state(cardInput) suffix-stripping check and another for submit/draft literalOnly checks.
  const reconnectCardArgs = {
    title: '重连后缀剥离校验',
    files: [{ path: siblingFile }],
    questions: [{ id: 'q1', prompt: '说明', type: 'text' }],
  };
  const reconnectAsk = await h.handle('ask_card', reconnectCardArgs);
  const reconnectCardId = reconnectAsk.structuredContent.card.cardId;

  const literalCardAsk = await h.handle('ask_card', {
    title: '附件字面路径校验',
    questions: [{ id: 'q1', prompt: '说明', type: 'text' }],
  });
  const literalCardId = literalCardAsk.structuredContent.card.cardId;

  const draftLiteralCardAsk = await h.handle('ask_card', {
    title: '草稿字面路径校验',
    questions: [{ id: 'q1', prompt: '说明', type: 'text' }],
  });
  const draftLiteralCardId = draftLiteralCardAsk.structuredContent.card.cardId;

  const coveredSuffixTools = new Set();
  const coveredLiteralTools = new Set();

  // ---- A1. Suffix-stripping tools: strip #L10 / #L10-L20 / :10 / :10:5 onto existing siblings ----
  const jumpSuffixCases = [
    ['#L10', 'L10'],
    ['#L10-L20', 'L10-L20'],
    [':10', 'L10'],
    [':10:5', 'L10:5'],
  ];
  for (const [suffix, expectedLoc] of jumpSuffixCases) {
    const fileRef = `${siblingFile}${suffix}`;
    const dirRef = `${siblingDir}${suffix}`;

    const openRes = await h.handle('open_explorer_browser', { path: fileRef });
    coveredSuffixTools.add('open_explorer_browser');
    assert.equal(openRes.isError, undefined, `open_explorer_browser must strip ${suffix}`);
    assert.equal(openRes.structuredContent.missingRequestedPath, null);
    assert.equal(openRes.structuredContent.highlightPath.toLowerCase(), siblingFile.toLowerCase());

    const listRes = await h.handle('list_directory', { path: fileRef });
    coveredSuffixTools.add('list_directory');
    assert.equal(listRes.isError, undefined, `list_directory must strip ${suffix}`);
    assert.equal(listRes.structuredContent.highlightPath.toLowerCase(), siblingFile.toLowerCase());

    const inlineRes = await h.handle('show_files_inline', { paths: [fileRef] });
    coveredSuffixTools.add('show_files_inline');
    assert.equal(inlineRes.isError, undefined, `show_files_inline must strip ${suffix}`);
    assert.equal(inlineRes.structuredContent.items[0].exists, true);
    assert.equal(inlineRes.structuredContent.items[0].path.toLowerCase(), siblingFile.toLowerCase());
    assert.equal(inlineRes.structuredContent.items[0].location, expectedLoc);

    const inlineDirRes = await h.handle('show_files_inline', { directory: dirRef });
    assert.equal(inlineDirRes.isError, undefined, `show_files_inline(directory) must strip ${suffix}`);
    assert.equal(inlineDirRes.structuredContent.sourceDir.toLowerCase(), siblingDir.toLowerCase());

    const refreshDirRes = await h.handle('refresh_inline_files', { directory: dirRef });
    coveredSuffixTools.add('refresh_inline_files');
    assert.equal(refreshDirRes.isError, undefined, `refresh_inline_files(directory) must strip ${suffix}`);
    assert.equal(refreshDirRes.structuredContent.sourceDir.toLowerCase(), siblingDir.toLowerCase());

    const revealRes = await h.handle('reveal_in_explorer', { path: fileRef });
    coveredSuffixTools.add('reveal_in_explorer');
    assert.equal(revealRes.isError, undefined, `reveal_in_explorer must strip ${suffix}`);
    assert.equal(revealRes.structuredContent.path.toLowerCase(), siblingFile.toLowerCase());

    const askRes = await h.handle('ask_card', {
      title: `参考文件剥离 ${suffix}`,
      files: [{ path: fileRef }],
      questions: [{ prompt: 'ok?', type: 'text' }],
    });
    coveredSuffixTools.add('ask_card');
    assert.equal(askRes.isError, undefined, `ask_card must strip ${suffix}`);
    assert.equal(askRes.structuredContent.card.files[0].exists, true);
    assert.equal(askRes.structuredContent.card.files[0].path.toLowerCase(), siblingFile.toLowerCase());

    const stateRes = await h.handle('get_question_state', {
      cardInput: { ...reconnectCardArgs, files: [{ path: fileRef }] },
    });
    coveredSuffixTools.add('get_question_state');
    assert.equal(stateRes.isError, undefined, `get_question_state(cardInput) must strip ${suffix}`);
    assert.equal(stateRes.structuredContent.card.cardId, reconnectCardId);

    h.setClipboardMock({ kind: 'text', paths: [], text: fileRef, truncated: false });
    const clipTextRes = await h.handle('read_clipboard_files', { parseTextPaths: true });
    coveredSuffixTools.add('read_clipboard_files');
    assert.equal(clipTextRes.structuredContent.kind, 'text_paths', `read_clipboard_files(parseTextPaths) must strip ${suffix}`);
    assert.equal(clipTextRes.structuredContent.items[0].path.toLowerCase(), siblingFile.toLowerCase());
  }

  // Literal-first precedence: when real.txt#L1 / real.txt#L1-L5 exist on disk, suffix-strip tools match them literally.
  for (const literalPath of [realLiteralL1, realLiteralRange]) {
    const inlineLit = await h.handle('show_files_inline', { paths: [literalPath] });
    assert.equal(inlineLit.structuredContent.items[0].exists, true);
    assert.equal(inlineLit.structuredContent.items[0].path.toLowerCase(), literalPath.toLowerCase());
    assert.equal(inlineLit.structuredContent.items[0].location, null);

    const openLit = await h.handle('open_explorer_browser', { path: literalPath });
    assert.equal(openLit.structuredContent.highlightPath.toLowerCase(), literalPath.toLowerCase());

    const revealLit = await h.handle('reveal_in_explorer', { path: literalPath });
    assert.equal(revealLit.structuredContent.path.toLowerCase(), literalPath.toLowerCase());
  }

  // ---- A2. Strictly literalOnly tools: never strip #L1 / #L1-L5 / :10 / :10:5 onto existing siblings ----
  const literalSuffixes = ['#L1', '#L1-L5', ':10', ':10:5'];
  const expectErrorTools = [
    ['update_browser_prefs', (s) => ({ pinPath: `${siblingDir}${s}` })],
    ['create_directory', (s) => ({ parentDir: `${siblingDir}${s}`, name: 'should-not-create' })],
    ['rename_entry', (s) => ({ path: `${siblingFile}${s}`, newName: 'hijacked.txt' })],
    ['trash_entries', (s) => ({ paths: [`${siblingFile}${s}`] })],
    ['preview_file_content', (s) => ({ path: `${siblingFile}${s}` })],
    ['prepare_html_preview', (s) => ({ path: `${siblingHtml}${s}` })],
    ['open_folder_in_explorer', (s) => ({ path: `${siblingDir}${s}` })],
    ['open_in_system', (s) => ({ path: `${siblingFile}${s}` })],
    ['open_terminal', (s) => ({ path: `${siblingDir}${s}` })],
    ['copy_file_to_clipboard', (s) => ({ paths: [`${siblingFile}${s}`] })],
    ['copy_image_to_clipboard', (s) => ({ path: `${siblingPng}${s}` })],
    ['get_image_preview', (s) => ({ path: `${siblingPng}${s}`, maxDim: 160 })],
    ['set_browser_target', (s) => ({ path: `${siblingFile}${s}` })],
    ['git_stage_file', (s) => ({ paths: [`${siblingFile}${s}`], action: 'stage' })],
    ['list_git_commits', (s) => ({ path: `${siblingDir}${s}` })],
    ['create_file', (s) => ({ parentDir: `${siblingDir}${s}`, name: 'new.txt' })],
    ['paste_entries', (s) => ({ destDir: `${siblingDir}${s}`, paths: [siblingFile] })],
    ['compress_to_zip', (s) => ({ paths: [`${siblingFile}${s}`] })],
    ['show_properties', (s) => ({ path: `${siblingFile}${s}` })],
    ['open_in_editor', (s) => ({ path: `${siblingFile}${s}` })],
    ['compare_files', (s) => ({ leftPath: `${siblingFile}${s}`, rightPath: siblingFile })],
    ['ocr_image', (s) => ({ path: `${siblingPng}${s}` })],
  ];

  let prevDeliveryId = null;
  for (const suffix of literalSuffixes) {
    for (const [toolName, buildArgs] of expectErrorTools) {
      const res = await h.handle(toolName, buildArgs(suffix));
      coveredLiteralTools.add(toolName);
      assert.equal(
        res.isError,
        true,
        `${toolName} must reject missing ${suffix} path instead of stripping onto sibling`
      );
    }

    // get_git_diff treats path strictly literally (never strips suffix to match sibling tracked.txt).
    const diffRes = await h.handle('get_git_diff', { path: `${gitTrackedFile}${suffix}` });
    coveredLiteralTools.add('get_git_diff');
    if (HAS_GIT) {
      assert.ok(
        diffRes.isError === true || (diffRes.structuredContent.clean === true && diffRes.structuredContent.sections.length === 0),
        `get_git_diff must not strip ${suffix} onto modified sibling tracked.txt`
      );
    } else {
      assert.equal(diffRes.isError, true);
    }

    // create_context_resource_links enforces literalOnly and ignores missing suffixed paths.
    const linkRes = await h.handle('create_context_resource_links', { items: [{ path: `${siblingFile}${suffix}` }] });
    coveredLiteralTools.add('create_context_resource_links');
    assert.equal(linkRes.isError, undefined);
    assert.deepEqual(linkRes.structuredContent.links, []);

    // refresh_inline_files(paths) checks exact paths without suffix stripping.
    const refPathsRes = await h.handle('refresh_inline_files', { paths: [`${siblingFile}${suffix}`] });
    coveredLiteralTools.add('refresh_inline_files');
    assert.equal(refPathsRes.structuredContent.items[0].exists, false);
    assert.equal(refPathsRes.structuredContent.items[0].path.endsWith(suffix), true);

    // read_clipboard_files (CF_HDROP) enforces literalOnly.
    h.setClipboardMock({ kind: 'files', paths: [`${siblingFile}${suffix}`], text: '', truncated: false });
    const dropClip = await h.handle('read_clipboard_files', {});
    coveredLiteralTools.add('read_clipboard_files');
    assert.equal(dropClip.structuredContent.items[0].exists, false);
    assert.equal(dropClip.structuredContent.items[0].path.endsWith(suffix), true);

    // pick_local_files enforces literalOnly.
    h.setPickFilesMock({ cancelled: false, paths: [`${siblingFile}${suffix}`] });
    const picked = await h.handle('pick_local_files', { multiple: true });
    coveredLiteralTools.add('pick_local_files');
    assert.equal(picked.structuredContent.items[0].exists, false);
    assert.equal(picked.structuredContent.items[0].path.endsWith(suffix), true);

    // save_question_draft & submit_question_answer enforce literalOnly on answer/extra attachments for every suffix.
    const draftSaveRes = await h.handle('save_question_draft', {
      cardId: draftLiteralCardId,
      answers: { q1: { text: 'draft', files: [`${siblingFile}${suffix}`] } },
      extraFiles: [`${siblingFile}${suffix}`],
    });
    coveredLiteralTools.add('save_question_draft');
    assert.equal(draftSaveRes.isError, undefined);
    assert.equal(draftSaveRes.structuredContent.saved, true);
    const storedDraft = h.questionStore.getRecord(draftLiteralCardId).draft;
    assert.equal(storedDraft.answers.q1.files[0].exists, false);
    assert.equal(storedDraft.answers.q1.files[0].path.endsWith(suffix), true);
    assert.equal(storedDraft.extraFiles[0].exists, false);
    assert.equal(storedDraft.extraFiles[0].path.endsWith(suffix), true);

    const submitRes = await h.handle('submit_question_answer', {
      cardId: literalCardId,
      phase: 'prepare',
      ...(prevDeliveryId ? { allowOverwrite: true, previousDeliveryId: prevDeliveryId } : {}),
      answers: { q1: { text: 'ok', files: [`${siblingFile}${suffix}`] } },
      extraFiles: [`${siblingFile}${suffix}`],
    });
    coveredLiteralTools.add('submit_question_answer');
    assert.equal(submitRes.isError, undefined);
    assert.equal(submitRes.structuredContent.submission.answers.q1.files[0].exists, false);
    assert.equal(submitRes.structuredContent.submission.answers.q1.files[0].path.endsWith(suffix), true);
    assert.equal(submitRes.structuredContent.submission.extraFiles[0].exists, false);
    assert.equal(submitRes.structuredContent.submission.extraFiles[0].path.endsWith(suffix), true);
    prevDeliveryId = submitRes.structuredContent.submission.deliveryId;
    await h.handle('submit_question_answer', {
      cardId: literalCardId,
      phase: 'commit',
      deliveryId: prevDeliveryId,
      deliveredVia: 'message',
    });
  }

  // Confirm siblings were never mutated, deleted, registered, or rendered.
  assert.equal(fs.existsSync(siblingFile), true);
  assert.equal(fs.existsSync(path.join(siblingDir, 'should-not-create')), false);
  assert.equal(fs.existsSync(path.join(tmpDir, 'hijacked.txt')), false);
  assert.equal(h.calls.filter((c) => c[0] === 'move_to_recycle_bin').length, 0);
  assert.equal(h.stateStore.getState().pinnedPaths.length, 0);

  // Real literal #L1 / #L1-L5 files on disk are operated on accurately by literalOnly tools without hitting real.txt.
  const previewL1 = await h.handle('preview_file_content', { path: realLiteralL1 });
  assert.equal(previewL1.isError, undefined);
  assert.equal(previewL1.structuredContent.preview.text, 'literal-hash-1');

  const previewRange = await h.handle('preview_file_content', { path: realLiteralRange });
  assert.equal(previewRange.isError, undefined);
  assert.equal(previewRange.structuredContent.preview.text, 'literal-hash-range');

  const copyLit = await h.handle('copy_file_to_clipboard', { paths: [realLiteralL1] });
  assert.equal(copyLit.isError, undefined);
  assert.equal(copyLit.structuredContent.paths[0].toLowerCase(), realLiteralL1.toLowerCase());

  const refreshLit = await h.handle('refresh_inline_files', { paths: [realLiteralL1, realLiteralRange] });
  assert.deepEqual(refreshLit.structuredContent.items.map((it) => it.exists), [true, true]);

  // Destructive literalOnly tools touch ONLY the real #L1 file and leave its sibling untouched.
  const disposableBase = path.join(tmpDir, 'keep.txt');
  const disposableLit = path.join(tmpDir, 'keep.txt#L1');
  fs.writeFileSync(disposableBase, 'preserve', 'utf8');
  fs.writeFileSync(disposableLit, 'disposable', 'utf8');
  const renamedLit = await h.handle('rename_entry', { path: disposableLit, newName: 'keep.txt#L1-L5' });
  assert.equal(renamedLit.isError, undefined);
  assert.equal(fs.existsSync(disposableBase), true);
  assert.equal(fs.existsSync(disposableLit), false);
  const trashedLit = await h.handle('trash_entries', { paths: [renamedLit.structuredContent.newPath] });
  assert.equal(trashedLit.isError, undefined);
  assert.equal(fs.existsSync(disposableBase), true);
  assert.equal(fs.readFileSync(disposableBase, 'utf8'), 'preserve');

  // Verify every tool in TOOLS was covered according to its classification in TOOL_PATH_POLICY.
  const expectedSuffixTools = TOOLS
    .map((tool) => tool.name)
    .filter((name) => ['suffix-strip', 'mixed', 'indirect-mixed'].includes(TOOL_PATH_POLICY[name].pathMode))
    .sort();
  const expectedLiteralTools = TOOLS
    .map((tool) => tool.name)
    .filter((name) => ['literal-only', 'mixed', 'indirect-mixed', 'indirect-literal-only'].includes(TOOL_PATH_POLICY[name].pathMode))
    .sort();
  assert.deepEqual([...coveredSuffixTools].sort(), expectedSuffixTools);
  assert.deepEqual([...coveredLiteralTools].sort(), expectedLiteralTools);

  // Direct unit checks on question attachment normalizers stay covered.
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
});

test('get_git_diff and refresh_inline_files (git mode) handle case-mismatched Windows paths', { skip: process.platform !== 'win32' || !HAS_GIT }, async (t) => {
  const repoDir = useTempDir(t, 'win-explorer-git-case-');
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args,
  ], { cwd: repoDir, stdio: 'pipe', windowsHide: true });

  git('init', '-q');
  const subDir = path.join(repoDir, 'Src', 'Sub');
  fs.mkdirSync(subDir, { recursive: true });
  const demoFile = path.join(subDir, 'DemoFile.txt');
  const untrackedFile = path.join(subDir, 'NewNote.txt');
  fs.writeFileSync(demoFile, 'line1\nline2\n', 'utf8');
  git('add', '.');
  git('commit', '-qm', 'init');

  fs.writeFileSync(demoFile, 'line1\nline2-edited\nline3\n', 'utf8');
  fs.writeFileSync(untrackedFile, 'hello-case\n', 'utf8');

  const dataDir = useTempDir(t, 'win-explorer-git-case-data-');
  const h = createToolHarness(dataDir, { drives: SAMPLE_DRIVES });
  const flippedDemo = flipAsciiCase(demoFile);
  const flippedUntracked = flipAsciiCase(untrackedFile);
  const flippedSubDir = flipAsciiCase(subDir);
  const flippedRepoDir = flipAsciiCase(repoDir);
  assert.notEqual(flippedDemo, demoFile);

  const diffMod = await h.handle('get_git_diff', { path: flippedDemo });
  assert.equal(diffMod.isError, undefined, diffMod.content?.[0]?.text);
  assert.equal(diffMod.structuredContent.clean, false);
  assert.equal(diffMod.structuredContent.sections.length, 1);
  assert.equal(diffMod.structuredContent.sections[0].added, 2);
  assert.equal(diffMod.structuredContent.sections[0].deleted, 1);
  assert.ok(diffMod.structuredContent.sections[0].hunks[0].lines.some((l) => l.t === '+' && l.s === 'line2-edited'));
  assert.ok(diffMod.structuredContent.sections[0].hunks[0].lines.some((l) => l.t === '-' && l.s === 'line2'));

  const diffUntracked = await h.handle('get_git_diff', { path: flippedUntracked });
  assert.equal(diffUntracked.isError, undefined, diffUntracked.content?.[0]?.text);
  assert.equal(diffUntracked.structuredContent.clean, false);
  assert.equal(diffUntracked.structuredContent.sections[0].label, '未跟踪的新文件');
  assert.ok(diffUntracked.structuredContent.sections[0].hunks[0].lines.some((l) => l.t === '+' && l.s === 'hello-case'));

  const refreshSub = await h.handle('refresh_inline_files', { mode: 'git', git: flippedSubDir });
  assert.equal(refreshSub.isError, undefined, refreshSub.content?.[0]?.text);
  assert.equal(refreshSub.structuredContent.mode, 'git');
  const subNames = refreshSub.structuredContent.items.map((it) => it.name).sort();
  assert.deepEqual(subNames, ['DemoFile.txt', 'NewNote.txt']);
  const modItem = refreshSub.structuredContent.items.find((it) => it.name === 'DemoFile.txt');
  assert.equal(modItem.status.key, 'modified');
  assert.equal(modItem.git.added, 2);
  assert.equal(modItem.git.deleted, 1);

  const refreshRoot = await h.handle('refresh_inline_files', { mode: 'git', git: flippedRepoDir });
  assert.equal(refreshRoot.isError, undefined, refreshRoot.content?.[0]?.text);
  assert.equal(refreshRoot.structuredContent.mode, 'git');
  assert.deepEqual(
    refreshRoot.structuredContent.items.map((it) => it.name).sort(),
    ['DemoFile.txt', 'NewNote.txt']
  );
});

test('prepare_html_preview returns zero-port srcdoc with CSP/theme shim and enforces 512 KiB, extension, and cloud placeholder guards', async (t) => {
  const tmpDir = useTempDir(t);
  const h = createToolHarness(tmpDir, { drives: SAMPLE_DRIVES });
  const toolSchema = TOOLS.find((tool) => tool.name === 'prepare_html_preview');
  assert.deepEqual(toolSchema?._meta?.ui?.visibility, ['app']);
  assert.match(toolSchema.description, /srcdoc/);

  const htmlFile = path.join(tmpDir, 'widget.html');
  const oversizedFile = path.join(tmpDir, 'oversized.html');
  const txtFile = path.join(tmpDir, 'note.txt');
  fs.writeFileSync(htmlFile, '<!DOCTYPE html><html data-class="keep"><head></head><body><h1>Zero Port</h1></body></html>', 'utf8');
  fs.writeFileSync(oversizedFile, Buffer.alloc(512 * 1024 + 64, 0x20));
  fs.writeFileSync(txtFile, 'plain text', 'utf8');

  const staticRes = await h.handle('prepare_html_preview', { path: htmlFile, allowScripts: false, theme: 'light' });
  assert.equal(staticRes.isError, undefined);
  assert.equal(staticRes.structuredContent.ok, true);
  assert.equal(staticRes.structuredContent.html.allowScripts, false);
  assert.equal(staticRes.structuredContent.html.theme, 'light');
  assert.equal('url' in staticRes.structuredContent.html, false);
  assert.equal('token' in staticRes.structuredContent.html, false);
  assert.ok(staticRes.structuredContent.html.srcdoc.includes('<meta http-equiv="Content-Security-Policy"'));
  assert.equal(staticRes.structuredContent.html.srcdoc.includes('script-src'), false);
  assert.ok(staticRes.structuredContent.html.srcdoc.includes('<html data-class="keep" class="light">'));

  const scriptRes = await h.handle('prepare_html_preview', { path: htmlFile, allowScripts: true, theme: 'dark' });
  assert.equal(scriptRes.isError, undefined);
  assert.equal(scriptRes.structuredContent.html.allowScripts, true);
  assert.equal(scriptRes.structuredContent.html.theme, 'dark');
  assert.ok(scriptRes.structuredContent.html.srcdoc.includes('tailwindcss.min.js'));
  assert.ok(scriptRes.structuredContent.html.srcdoc.includes('<html data-class="keep" class="dark">'));

  const hugeRes = await h.handle('prepare_html_preview', { path: oversizedFile });
  assert.equal(hugeRes.isError, true);
  assert.match(hugeRes.content[0].text, /超过 512 KiB/);

  const badExtRes = await h.handle('prepare_html_preview', { path: txtFile });
  assert.equal(badExtRes.isError, true);
  assert.match(badExtRes.content[0].text, /不支持的 HTML 预览格式/);

  h.shell.isCloudPlaceholder = async () => true;
  const cloudRes = await h.handle('prepare_html_preview', { path: htmlFile });
  assert.equal(cloudRes.isError, true);
  assert.match(cloudRes.content[0].text, /OneDrive.*占位/);
});

test('inline paths retain line references and refresh exact paths after removal', async (t) => {
  const dir = useTempDir(t, 'win-explorer-inline-');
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
});

test('ask_card omits title from required schema with default fallback and resolves remote { filePath }/{ file } entries', async (t) => {
  t.after(() => resetRemoteProbeState());
  const tmpDir = useTempDir(t);
  const h = createToolHarness(tmpDir, { drives: SAMPLE_DRIVES });

  const askCardSchema = TOOLS.find((tool) => tool.name === 'ask_card');
  assert.ok(askCardSchema);
  assert.deepEqual(askCardSchema.inputSchema.required, ['questions']);
  assert.equal(askCardSchema.inputSchema.required.includes('title'), false);

  const noTitleAsk = await h.handle('ask_card', {
    questions: [
      {
        title: '是否启用自动瘦身？',
        type: 'radio',
        options: [{ text: '启用' }, { name: '暂不启用' }],
      },
    ],
  });
  assert.equal(noTitleAsk.isError, undefined);
  assert.equal(noTitleAsk.structuredContent.card.title, '方案确认');
  assert.equal(noTitleAsk.structuredContent.card.questions[0].type, 'single');
  assert.ok(noTitleAsk.content[0].text.includes('方案确认'));
  assert.equal(
    h.calls.some(([name]) => name === 'warmUp'),
    false,
    'plain ask_card without files must not eagerly warm up winShell'
  );
  assert.equal(h.getShellDriveQueries(), 0, 'plain ask_card without files must not probe drives');

  // Direct resolveDrivesForPaths check: { filePath } and { file } must trigger drive probing for mapped network drives.
  const queriesBeforeDirect = h.getShellDriveQueries();
  const byFilePath = await resolveDrivesForPaths([{ filePath: 'Z:\\offline\\spec.md' }], h.shell);
  assert.equal(h.getShellDriveQueries(), queriesBeforeDirect + 1);
  assert.equal(byFilePath.some((d) => d.letter === 'Z' && d.driveType === 'network'), true);

  const byFile = await resolveDrivesForPaths([{ file: 'Z:\\offline\\note.md' }], h.shell);
  assert.equal(h.getShellDriveQueries(), queriesBeforeDirect + 2);
  assert.equal(byFile.some((d) => d.letter === 'Z' && d.driveType === 'network'), true);

  // End-to-end ask_card.files & show_files_inline.paths with hanging Z: lstat must treat { filePath } as remote.
  const origAsyncLstat = fs.promises.lstat;
  const remoteAsyncHits = [];
  t.mock.method(fs.promises, 'lstat', (target, ...rest) => {
    const s = String(target);
    if (s.toUpperCase().startsWith('Z:')) {
      remoteAsyncHits.push(s);
      return new Promise(() => {});
    }
    return origAsyncLstat(target, ...rest);
  });

  resetRemoteProbeState();
  const queriesBeforeAsk = h.getShellDriveQueries();
  const askStarted = Date.now();
  const askRemoteRes = await h.handle('ask_card', {
    files: [{ filePath: 'Z:\\offline\\ref.md#L5', note: '远端参考' }],
    questions: [{ prompt: '确认远端文件', type: 'text' }],
  });
  assert.equal(askRemoteRes.isError, undefined);
  assert.equal(h.getShellDriveQueries(), queriesBeforeAsk + 1, 'ask_card.files { filePath } must probe drives');
  assert.equal(askRemoteRes.structuredContent.card.title, '方案确认');
  assert.equal(askRemoteRes.structuredContent.card.files.length, 1);
  assert.equal(askRemoteRes.structuredContent.card.files[0].path, 'Z:\\offline\\ref.md');
  assert.equal(askRemoteRes.structuredContent.card.files[0].location, 'L5');
  assert.equal(askRemoteRes.structuredContent.card.files[0].note, '远端参考');
  assert.equal(askRemoteRes.structuredContent.card.files[0].exists, false);
  assert.equal(remoteAsyncHits.length, 1);
  assert.ok(Date.now() - askStarted < 2000, 'ask_card remote { filePath } must settle within remote timeout');

  resetRemoteProbeState();
  remoteAsyncHits.length = 0;
  const queriesBeforeInline = h.getShellDriveQueries();
  const inlineStarted = Date.now();
  const inlineRemoteRes = await h.handle('show_files_inline', {
    paths: [{ filePath: 'Z:\\offline\\inline.ts#L12', note: '远端内联' }],
  });
  assert.equal(inlineRemoteRes.isError, undefined);
  assert.equal(h.getShellDriveQueries(), queriesBeforeInline + 1, 'show_files_inline.paths { filePath } must probe drives');
  assert.equal(inlineRemoteRes.structuredContent.items.length, 1);
  assert.equal(inlineRemoteRes.structuredContent.items[0].path, 'Z:\\offline\\inline.ts');
  assert.equal(inlineRemoteRes.structuredContent.items[0].location, 'L12');
  assert.equal(inlineRemoteRes.structuredContent.items[0].note, '远端内联');
  assert.equal(inlineRemoteRes.structuredContent.items[0].exists, false);
  assert.equal(remoteAsyncHits.length, 1);
  assert.equal(h.stateStore.getState().recentDirs.length, 0, 'remote { filePath } sourceDir must not enter recentDirs');
  assert.ok(Date.now() - inlineStarted < 2000, 'show_files_inline remote { filePath } must settle within remote timeout');
});

test('show_files_inline normalizes mixed paths/items objects and rejects non-empty all-invalid inputs while keeping paths: [] valid', async (t) => {
  const tmpDir = useTempDir(t);
  const srcDir = path.join(tmpDir, 'src');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'from-paths-obj.js'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(srcDir, 'from-paths-str.txt'), 'plain\n', 'utf8');
  fs.writeFileSync(path.join(srcDir, 'from-items-filepath.ts'), 'export const b = 2;\n', 'utf8');
  fs.writeFileSync(path.join(srcDir, 'from-items-str.md'), '# md\n', 'utf8');
  fs.writeFileSync(path.join(srcDir, 'from-items-badge.json'), '{}\n', 'utf8');

  const h = createToolHarness(tmpDir, { drives: SAMPLE_DRIVES });
  const mixedRes = await h.handle('show_files_inline', {
    baseDir: tmpDir,
    paths: [
      { file: 'src/from-paths-obj.js', line: 7, note: '来自 paths 对象' },
      'src/from-paths-str.txt',
    ],
    items: [
      { filePath: 'src/from-items-filepath.ts', status: 'modified', note: '来自 filePath' },
      'src/from-items-str.md',
      { file: 'src/from-items-badge.json', badge: 'added', line: 3 },
    ],
  });

  assert.equal(mixedRes.isError, undefined);
  assert.equal(mixedRes.structuredContent.sourceMode, 'list');
  assert.equal(mixedRes.structuredContent.items.length, 5);
  const byName = new Map(mixedRes.structuredContent.items.map((it) => [it.name, it]));

  const pObj = byName.get('from-paths-obj.js');
  assert.ok(pObj);
  assert.equal(pObj.exists, true);
  assert.equal(pObj.location, 'L7');
  assert.equal(pObj.note, '来自 paths 对象');
  assert.equal(pObj.relativePath.replace(/\\/g, '/'), 'src/from-paths-obj.js');

  const pStr = byName.get('from-paths-str.txt');
  assert.ok(pStr);
  assert.equal(pStr.exists, true);

  const iFilePath = byName.get('from-items-filepath.ts');
  assert.ok(iFilePath);
  assert.equal(iFilePath.exists, true);
  assert.equal(iFilePath.status?.key, 'modified');
  assert.equal(iFilePath.note, '来自 filePath');

  const iStr = byName.get('from-items-str.md');
  assert.ok(iStr);
  assert.equal(iStr.exists, true);

  const iBadge = byName.get('from-items-badge.json');
  assert.ok(iBadge);
  assert.equal(iBadge.exists, true);
  assert.equal(iBadge.status?.key, 'added');
  assert.equal(iBadge.location, 'L3');

  // Non-empty all-invalid paths / items without directory or git must return isError: true (no ghost 0-item card).
  const invalidPathsRes = await h.handle('show_files_inline', { paths: [null, '   ', {}] });
  assert.equal(invalidPathsRes.isError, true);
  assert.equal(invalidPathsRes.structuredContent, undefined);
  assert.ok(invalidPathsRes.content?.[0]?.text?.length > 0);

  const invalidItemsRes = await h.handle('show_files_inline', { items: [{ wrongKey: 'a.js' }] });
  assert.equal(invalidItemsRes.isError, true);
  assert.equal(invalidItemsRes.structuredContent, undefined);
  assert.ok(invalidItemsRes.content?.[0]?.text?.length > 0);

  const invalidMixedRes = await h.handle('show_files_inline', { paths: [123, ''], items: [{ path: '   ' }, null] });
  assert.equal(invalidMixedRes.isError, true);
  assert.equal(invalidMixedRes.structuredContent, undefined);

  // Blank-only paths alongside a valid directory must fall back to directory mode instead of erroring.
  const blankPathsWithDirRes = await h.handle('show_files_inline', {
    paths: ['  '],
    directory: srcDir,
  });
  assert.equal(blankPathsWithDirRes.isError, undefined);
  assert.equal(blankPathsWithDirRes.structuredContent.sourceMode, 'directory');
  assert.equal(blankPathsWithDirRes.structuredContent.items.length, 5);

  // Explicit empty arrays preserve 0-item non-error contract.
  const emptyPathsRes = await h.handle('show_files_inline', { paths: [] });
  assert.equal(emptyPathsRes.isError, undefined);
  assert.equal(emptyPathsRes.structuredContent.sourceMode, 'list');
  assert.deepEqual(emptyPathsRes.structuredContent.items, []);

  const emptyItemsRes = await h.handle('show_files_inline', { items: [] });
  assert.equal(emptyItemsRes.isError, undefined);
  assert.equal(emptyItemsRes.structuredContent.sourceMode, 'list');
  assert.deepEqual(emptyItemsRes.structuredContent.items, []);
});

test('update_browser_prefs and list_directory omit redundant roots, and save_question_draft signals cardMissing without isError', async (t) => {
  const tmpDir = useTempDir(t);
  const subDir = path.join(tmpDir, 'workspace');
  const vanishedDir = path.join(tmpDir, 'vanished-pin');
  fs.mkdirSync(subDir);
  fs.mkdirSync(vanishedDir);
  fs.writeFileSync(path.join(subDir, 'demo.txt'), 'ok', 'utf8');

  const h = createToolHarness(tmpDir, { drives: SAMPLE_DRIVES });

  // 1) update_browser_prefs: pure preference changes omit roots; pin mutations return roots.
  const hideRes = await h.handle('update_browser_prefs', { showHidden: true });
  assert.equal(hideRes.isError, undefined);
  assert.equal(hideRes.structuredContent.prefs.showHidden, true);
  assert.equal(hideRes.structuredContent.roots, undefined);

  const sortRes = await h.handle('update_browser_prefs', { sortBy: 'mtime', sortDir: 'desc', diffWrap: false });
  assert.equal(sortRes.isError, undefined);
  assert.equal(sortRes.structuredContent.prefs.sortBy, 'mtime');
  assert.equal(sortRes.structuredContent.prefs.diffWrap, false);
  assert.equal(sortRes.structuredContent.roots, undefined);

  const pinRes = await h.handle('update_browser_prefs', { pinPath: subDir });
  assert.equal(pinRes.isError, undefined);
  assert.ok(Array.isArray(pinRes.structuredContent.roots));
  assert.equal(pinRes.structuredContent.roots.some((r) => r.category === 'pinned'), true);

  const unpinRes = await h.handle('update_browser_prefs', { unpinPath: subDir });
  assert.equal(unpinRes.isError, undefined);
  assert.ok(Array.isArray(unpinRes.structuredContent.roots));
  assert.equal(unpinRes.structuredContent.roots.some((r) => r.category === 'pinned'), false);

  await h.handle('update_browser_prefs', { pinPath: vanishedDir });
  fs.rmSync(vanishedDir, { recursive: true, force: true });
  const clearRes = await h.handle('update_browser_prefs', { clearInvalidPins: true });
  assert.equal(clearRes.isError, undefined);
  assert.equal(clearRes.structuredContent.removedPins, 1);
  assert.ok(Array.isArray(clearRes.structuredContent.roots));
  assert.equal(clearRes.structuredContent.roots.some((r) => r.category === 'pinned'), false);

  // 2) list_directory: explicit path without forceRefresh omits roots; forceRefresh: true or omitted path returns roots.
  const navRes = await h.handle('list_directory', { path: subDir });
  assert.equal(navRes.isError, undefined);
  assert.equal(navRes.structuredContent.listing.currentPath.toLowerCase(), subDir.toLowerCase());
  assert.equal(navRes.structuredContent.roots, undefined);

  const navFalseRes = await h.handle('list_directory', { path: subDir, forceRefresh: false });
  assert.equal(navFalseRes.isError, undefined);
  assert.equal(navFalseRes.structuredContent.roots, undefined);

  const forceRes = await h.handle('list_directory', { path: subDir, forceRefresh: true });
  assert.equal(forceRes.isError, undefined);
  assert.ok(Array.isArray(forceRes.structuredContent.roots));
  assert.ok(forceRes.structuredContent.roots.length > 0);

  const defaultRes = await h.handle('list_directory', {});
  assert.equal(defaultRes.isError, undefined);
  assert.ok(Array.isArray(defaultRes.structuredContent.roots));
  assert.ok(defaultRes.structuredContent.roots.length > 0);

  // 3) save_question_draft: missing card record + omitted cardSnapshot returns non-isError cardMissing; resending with cardSnapshot succeeds.
  const cardId = 'qcard_missing_draft_01';
  const cardSnapshot = {
    cardId,
    title: '重启后补发快照测试',
    questions: [{ id: 'q1', prompt: '补充说明', type: 'text' }],
  };

  const missingRes = await h.handle('save_question_draft', {
    cardId,
    answers: { q1: { text: '尚未入库草稿', files: [] } },
    extraFiles: [],
  });
  assert.equal(missingRes.isError, undefined);
  assert.equal(missingRes.structuredContent.ok, false);
  assert.equal(missingRes.structuredContent.saved, false);
  assert.equal(missingRes.structuredContent.cardMissing, true);
  assert.equal(h.questionStore.getRecord(cardId), null);

  const recoveredRes = await h.handle('save_question_draft', {
    cardId,
    answers: { q1: { text: '补发快照草稿', files: [] } },
    extraFiles: [],
    cardSnapshot,
  });
  assert.equal(recoveredRes.isError, undefined);
  assert.equal(recoveredRes.structuredContent.ok, true);
  assert.equal(recoveredRes.structuredContent.saved, true);
  assert.equal(recoveredRes.structuredContent.cardMissing, undefined);

  const stateAfterRecover = await h.handle('get_question_state', { cardId });
  assert.equal(stateAfterRecover.structuredContent.draft.answers.q1.text, '补发快照草稿');

  // Once card record exists on server, subsequent slim draft saves without cardSnapshot succeed.
  const slimRes = await h.handle('save_question_draft', {
    cardId,
    answers: { q1: { text: '后续瘦身草稿', files: [] } },
    extraFiles: [],
  });
  assert.equal(slimRes.isError, undefined);
  assert.equal(slimRes.structuredContent.ok, true);
  assert.equal(slimRes.structuredContent.saved, true);
  const stateAfterSlim = await h.handle('get_question_state', { cardId });
  assert.equal(stateAfterSlim.structuredContent.draft.answers.q1.text, '后续瘦身草稿');
});

test('show_files_inline directory mode and refresh_inline_files auto-annotate Git status in a real repo', {
  skip: !HAS_GIT && 'git not installed',
}, async (t) => {
  const repoDir = useTempDir(t);
  const runGitSync = (...args) => execFileSync('git', [
    '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args,
  ], { cwd: repoDir, stdio: 'pipe', windowsHide: true });

  runGitSync('init', '-q');
  fs.writeFileSync(path.join(repoDir, 'clean.txt'), 'same\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'mod.txt'), 'old\n', 'utf8');
  runGitSync('add', '.');
  runGitSync('commit', '-qm', 'init');

  fs.writeFileSync(path.join(repoDir, 'mod.txt'), 'old\nnew-line\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'fresh.txt'), 'hello\nworld\n', 'utf8');

  const h = createToolHarness(repoDir, { drives: SAMPLE_DRIVES });
  const dirRes = await h.handle('show_files_inline', { directory: repoDir });
  assert.equal(dirRes.isError, undefined);
  assert.equal(dirRes.structuredContent.sourceMode, 'directory');
  const byName = new Map(dirRes.structuredContent.items.map((it) => [it.name, it]));
  assert.equal(byName.get('mod.txt')?.status?.key, 'modified');
  assert.equal(byName.get('mod.txt')?.statusFromGit, true);
  assert.equal(byName.get('mod.txt')?.note, '未暂存');
  assert.equal(byName.get('mod.txt')?.git?.added, 1);
  assert.equal(byName.get('fresh.txt')?.status?.key, 'untracked');
  assert.equal(byName.get('fresh.txt')?.statusFromGit, true);
  assert.equal(byName.get('fresh.txt')?.git?.added, 2);
  assert.equal(byName.get('clean.txt')?.status, null);
  assert.equal(byName.get('clean.txt')?.git, null);

  const refreshRes = await h.handle('refresh_inline_files', { directory: repoDir });
  assert.equal(refreshRes.isError, undefined);
  const refreshedMod = refreshRes.structuredContent.items.find((it) => it.name === 'mod.txt');
  assert.equal(refreshedMod?.status?.key, 'modified');
  assert.equal(refreshedMod?.git?.added, 1);
});

test('read_clipboard_files parseTextPaths allows /mnt/<drive> and WSL2 UNC lexical paths while rejecting non-WSL UNC', async (t) => {
  const tmpDir = useTempDir(t);
  const sampleFile = path.join(tmpDir, 'wsl-clip.md');
  fs.writeFileSync(sampleFile, '# wsl clip\n', 'utf8');
  const driveLetter = sampleFile[0].toLowerCase();
  const mntPath = `/mnt/${driveLetter}${sampleFile.slice(2).replace(/\\/g, '/')}`;

  const h = createToolHarness(tmpDir, { drives: SAMPLE_DRIVES });

  // 1) /mnt/<drive>/... resolves to the real local file (with and without :line suffix).
  h.setClipboardMock({ kind: 'text', paths: [], text: `${mntPath}:5`, truncated: false });
  const mntClip = await h.handle('read_clipboard_files', { parseTextPaths: true });
  assert.equal(mntClip.structuredContent.kind, 'text_paths');
  assert.equal(mntClip.structuredContent.items.length, 1);
  assert.equal(samePath(mntClip.structuredContent.items[0].path, sampleFile), true);

  // 2) \\wsl.localhost\... and //wsl.localhost/... and \\wsl$\... pass lexical & remote checks when present.
  const origLstat = fs.promises.lstat;
  const fakeStat = {
    isDirectory: () => false,
    isSymbolicLink: () => false,
    isFile: () => true,
    size: 42,
    mtimeMs: Date.now(),
  };
  const lstatMock = t.mock.method(fs.promises, 'lstat', async (target, ...rest) => {
    const s = String(target).toLowerCase();
    if (s === '\\\\wsl.localhost\\ubuntu\\home\\dev\\app.js' || s === '\\\\wsl$\\ubuntu\\home\\dev\\app.js') {
      return fakeStat;
    }
    if (s.startsWith('\\\\wsl.localhost\\') || s.startsWith('\\\\wsl$\\')) {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }
    return origLstat.call(fs.promises, target, ...rest);
  });

  for (const wslText of [
    '\\\\wsl.localhost\\Ubuntu\\home\\dev\\app.js',
    '//wsl.localhost/Ubuntu/home/dev/app.js:12',
    '\\\\wsl$\\Ubuntu\\home\\dev\\app.js#L1-L4',
  ]) {
    h.setClipboardMock({ kind: 'text', paths: [], text: wslText, truncated: false });
    const wslClip = await h.handle('read_clipboard_files', { parseTextPaths: true });
    assert.equal(wslClip.structuredContent.kind, 'text_paths', `expected text_paths for ${wslText}`);
    assert.equal(wslClip.structuredContent.items.length, 1);
    assert.equal(wslClip.structuredContent.items[0].name, 'app.js');
    assert.equal(wslClip.structuredContent.items[0].exists, true);
  }

  // Non-WSL UNC paths remain rejected.
  h.setClipboardMock({ kind: 'text', paths: [], text: '\\\\offline-nas\\share\\doc.md', truncated: false });
  const nonWslUnc = await h.handle('read_clipboard_files', { parseTextPaths: true });
  assert.equal(nonWslUnc.structuredContent.kind, 'text');
  assert.equal(nonWslUnc.structuredContent.items.length, 0);
  lstatMock.mock.restore();
});

test('Batch 3B tools: browser target handoff, pinned conversations, dynamic resource links, git stage & commits', async (t) => {
  const tmpDir = useTempDir(t);
  const h = createToolHarness(tmpDir, { drives: SAMPLE_DRIVES });
  const sampleFile = path.join(tmpDir, 'notes.txt');
  fs.writeFileSync(sampleFile, 'line1\nline2\nline3\n', 'utf8');

  // 1) set_browser_target + consume_browser_target + open_explorer_browser auto-consume
  const setRes = await h.handle('set_browser_target', { path: sampleFile });
  assert.equal(setRes.isError, undefined);
  assert.equal(setRes.structuredContent.ok, true);
  assert.equal(setRes.structuredContent.target.highlightPath.toLowerCase(), sampleFile.toLowerCase());
  const firstSeq = setRes.structuredContent.target.seq;

  const peekRes = await h.handle('consume_browser_target', { afterSeq: 0, consume: false });
  assert.equal(peekRes.structuredContent.hasTarget, true);
  assert.equal(peekRes.structuredContent.target.seq, firstSeq);

  const openRes = await h.handle('open_explorer_browser', {});
  assert.equal(openRes.isError, undefined);
  assert.equal(openRes.structuredContent.highlightPath.toLowerCase(), sampleFile.toLowerCase());
  const afterOpenConsume = await h.handle('consume_browser_target', { afterSeq: 0 });
  assert.equal(afterOpenConsume.structuredContent.hasTarget, false);

  // 2) update_browser_prefs pinConversationId / unpinConversationId
  const pin1 = await h.handle('update_browser_prefs', { pinConversationId: 'conv-alpha' });
  assert.deepEqual(pin1.structuredContent.prefs.pinnedConversationIds, ['conv-alpha']);
  const pin2 = await h.handle('update_browser_prefs', { pinConversationId: 'conv-beta' });
  assert.deepEqual(pin2.structuredContent.prefs.pinnedConversationIds, ['conv-beta', 'conv-alpha']);
  const unpin1 = await h.handle('update_browser_prefs', { unpinConversationId: 'conv-alpha' });
  assert.deepEqual(unpin1.structuredContent.prefs.pinnedConversationIds, ['conv-beta']);

  // 3) create_context_resource_links + readDynamicResource
  const linkRes = await h.handle('create_context_resource_links', {
    items: [{ kind: 'file', path: sampleFile, location: 'L2' }],
  });
  assert.equal(linkRes.isError, undefined);
  assert.equal(linkRes.structuredContent.links.length, 1);
  const link = linkRes.structuredContent.links[0];
  assert.equal(link.type, 'resource_link');
  assert.match(link.uri, /^win-explorer:\/\/file\/[A-Za-z0-9_-]+$/);
  const dynRead = await h.resourceLinkStore.readDynamicResource(link.uri, { shell: h.shell });
  assert.equal(dynRead.ok, true);
  assert.match(dynRead.contents[0].text, /> 2: line2/);

  // 4) git_stage_file & list_git_commits on a real temporary repo
  if (HAS_GIT) {
    const repoDir = path.join(tmpDir, 'stage-repo');
    fs.mkdirSync(repoDir);
    const runGitSync = (...args) => execFileSync('git', [
      '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args,
    ], { cwd: repoDir, stdio: 'pipe', windowsHide: true });
    runGitSync('init', '-q');
    const tracked = path.join(repoDir, 'app.js');
    fs.writeFileSync(tracked, 'const a = 1;\n', 'utf8');
    runGitSync('add', '.');
    runGitSync('commit', '-qm', 'initial commit');
    fs.writeFileSync(tracked, 'const a = 2;\n', 'utf8');

    const commitsRes = await h.handle('list_git_commits', { path: repoDir, limit: 10 });
    assert.equal(commitsRes.isError, undefined);
    assert.equal(commitsRes.structuredContent.commits.length, 1);
    assert.equal(commitsRes.structuredContent.commits[0].subject, 'initial commit');

    const stageRes = await h.handle('git_stage_file', { paths: [tracked], action: 'stage' });
    assert.equal(stageRes.isError, undefined);
    assert.equal(stageRes.structuredContent.action, 'stage');
    assert.equal(stageRes.structuredContent.count, 1);

    const inlineStaged = await h.handle('show_files_inline', { git: repoDir });
    assert.equal(inlineStaged.structuredContent.items[0].git.stage, 'staged');

    const unstageRes = await h.handle('git_stage_file', { paths: [tracked], action: 'unstage' });
    assert.equal(unstageRes.isError, undefined);
    assert.equal(unstageRes.structuredContent.action, 'unstage');

    const inlineUnstaged = await h.handle('show_files_inline', { git: repoDir });
    assert.equal(inlineUnstaged.structuredContent.items[0].git.stage, 'unstaged');
  }
});

test('Batch 3C tools: create_file, cut/paste_entries, compress_to_zip, show_properties, open_in_editor, compare_files', async (t) => {
  const tmpDir = useTempDir(t);
  const h = createToolHarness(tmpDir, { drives: SAMPLE_DRIVES });
  const subDir = path.join(tmpDir, 'dest');
  fs.mkdirSync(subDir);

  // 1) create_file creates empty file and rejects duplicate
  const cf1 = await h.handle('create_file', { parentDir: tmpDir, name: 'draft.md' });
  assert.equal(cf1.isError, undefined);
  assert.equal(fs.existsSync(cf1.structuredContent.path), true);
  const cfDup = await h.handle('create_file', { parentDir: tmpDir, name: 'draft.md' });
  assert.equal(cfDup.isError, true);

  // 2) copy_file_to_clipboard with cut=true and paste_entries from clipboard (move clears clipboard)
  const fileA = cf1.structuredContent.path;
  const fileB = path.join(tmpDir, 'second.md');
  fs.writeFileSync(fileB, 'hello', 'utf8');
  const cutRes = await h.handle('copy_file_to_clipboard', { paths: [fileA], cut: true });
  assert.equal(cutRes.isError, undefined);
  assert.equal(cutRes.structuredContent.effect, 'move');

  h.setClipboardMock({ kind: 'files', paths: [fileA], text: '', truncated: false, dropEffect: 'move' });
  const pasteRes = await h.handle('paste_entries', { destDir: subDir });
  assert.equal(pasteRes.isError, undefined);
  assert.equal(pasteRes.structuredContent.mode, 'move');
  assert.equal(pasteRes.structuredContent.count, 1);
  assert.equal(fs.existsSync(path.join(subDir, 'draft.md')), true);
  assert.equal(fs.existsSync(fileA), false);
  assert.ok(h.calls.some((c) => c[0] === 'copy_text' && c[1] === ''), 'move paste must clear clipboard');

  // 3) compress_to_zip creates unique archive name and increments on collision
  const movedA = path.join(subDir, 'draft.md');
  const zip1 = await h.handle('compress_to_zip', { paths: [movedA], destDir: subDir });
  assert.equal(zip1.isError, undefined);
  assert.equal(zip1.structuredContent.name, 'draft.zip');
  assert.equal(fs.existsSync(zip1.structuredContent.path), true);
  const zip2 = await h.handle('compress_to_zip', { paths: [movedA], destDir: subDir });
  assert.equal(zip2.isError, undefined);
  assert.equal(zip2.structuredContent.name, 'draft (2).zip');
  const zipEmptyName = await h.handle('compress_to_zip', { paths: [movedA], destDir: subDir, archiveName: ' .zip ' });
  assert.equal(zipEmptyName.isError, true);

  // 4) show_properties, open_in_editor (with location + editorApp pref), compare_files
  const prefRes = await h.handle('update_browser_prefs', { editorApp: 'cursor' });
  assert.equal(prefRes.structuredContent.prefs.editorApp, 'cursor');

  const propRes = await h.handle('show_properties', { path: movedA });
  assert.equal(propRes.isError, undefined);
  assert.ok(h.calls.some((c) => c[0] === 'show_properties'));

  const edRes = await h.handle('open_in_editor', { path: movedA, location: 'L42' });
  assert.equal(edRes.isError, undefined);
  const edCall = h.calls.findLast((c) => c[0] === 'open_in_editor');
  assert.equal(edCall[2].editorApp, 'cursor');
  assert.equal(edCall[2].line, 42);

  const cmpRes = await h.handle('compare_files', { leftPath: movedA, rightPath: fileB });
  assert.equal(cmpRes.isError, undefined);
  assert.ok(h.calls.some((c) => c[0] === 'compare_files'));
});

test('Batch 3 UX tail tools: multi-path reveal_in_explorer, copy_image_to_clipboard, compress_to_zip copyToClipboard, paste_entries image, list_directory pagination', async (t) => {
  const tmpDir = useTempDir(t, 'win-explorer-batch3-tail-tools-');
  const dirA = path.join(tmpDir, 'dir-a');
  const dirB = path.join(tmpDir, 'dir-b');
  fs.mkdirSync(dirA);
  fs.mkdirSync(dirB);
  const f1 = path.join(dirA, 'a1.txt');
  const f2 = path.join(dirA, 'a2.txt');
  const fOther = path.join(dirB, 'b1.txt');
  const imgFile = path.join(dirA, 'pic.png');
  fs.writeFileSync(f1, 'one', 'utf8');
  fs.writeFileSync(f2, 'two', 'utf8');
  fs.writeFileSync(fOther, 'other', 'utf8');
  fs.writeFileSync(imgFile, ONE_PX_PNG);

  const h = createToolHarness(tmpDir, { drives: SAMPLE_DRIVES });
  const copyImgCalls = [];
  h.shell.copyImageToSystemClipboard = async (p) => {
    copyImgCalls.push(p);
    return { engine: 'win_clipboard_image', path: p, width: 120, height: 80, bytes: 1024, formats: ['PNG', 'DIB'] };
  };
  h.shell.revealInSystemExplorer = async (arg) => {
    h.calls.push(['reveal', arg]);
    return Array.isArray(arg)
      ? { engine: 'shell_multi', count: arg.length, paths: arg }
      : { engine: 'sh_select' };
  };

  // 0) Visibility invariant: model-visible tool count stays 4; copy_image_to_clipboard is app-only
  const modelVisibleTools = TOOLS.filter((tool) => {
    const vis = tool._meta?.ui?.visibility;
    return vis === undefined || vis.includes('model');
  });
  assert.equal(modelVisibleTools.length, 4);
  const copyImgSchema = TOOLS.find((tool) => tool.name === 'copy_image_to_clipboard');
  assert.deepEqual(copyImgSchema?._meta?.ui?.visibility, ['app']);
  const revealSchema = TOOLS.find((tool) => tool.name === 'reveal_in_explorer');
  assert.deepEqual(revealSchema.inputSchema.required, ['path']);
  assert.equal(revealSchema.inputSchema.properties.paths?.type, 'array');

  // 1) reveal_in_explorer multi-path same-directory vs cross-directory vs single
  const multiRev = await h.handle('reveal_in_explorer', { path: f1, paths: [f1, f2, fOther] });
  assert.equal(multiRev.isError, undefined);
  assert.equal(multiRev.structuredContent.ok, true);
  assert.equal(multiRev.structuredContent.count, 2);
  assert.deepEqual(
    multiRev.structuredContent.paths.map((p) => p.toLowerCase()),
    [f1.toLowerCase(), f2.toLowerCase()]
  );
  assert.equal(multiRev.structuredContent.engine, 'shell_multi');
  const lastRevealCall = h.calls.findLast((c) => c[0] === 'reveal');
  assert.equal(Array.isArray(lastRevealCall[1]), true);
  assert.equal(lastRevealCall[1].length, 2);

  const crossDirRev = await h.handle('reveal_in_explorer', { path: f1, paths: [f1, fOther] });
  assert.equal(crossDirRev.isError, undefined);
  assert.equal(crossDirRev.structuredContent.count, 1);
  assert.equal(crossDirRev.structuredContent.path.toLowerCase(), f1.toLowerCase());

  // 2) copy_image_to_clipboard
  const copyImgRes = await h.handle('copy_image_to_clipboard', { path: imgFile });
  assert.equal(copyImgRes.isError, undefined);
  assert.equal(copyImgRes.structuredContent.ok, true);
  assert.equal(copyImgRes.structuredContent.action, 'copy_image');
  assert.equal(copyImgRes.structuredContent.width, 120);
  assert.equal(copyImgRes.structuredContent.height, 80);
  assert.match(copyImgRes.content[0].text, /120×80/);
  assert.equal(copyImgCalls.length, 1);

  const copyDirErr = await h.handle('copy_image_to_clipboard', { path: dirA });
  assert.equal(copyDirErr.isError, true);

  // 3) compress_to_zip with copyToClipboard: true (success + graceful clipboard error degradation)
  const zipCopyOk = await h.handle('compress_to_zip', {
    paths: [f1, f2],
    destDir: dirB,
    archiveName: 'bundle-ok',
    copyToClipboard: true,
  });
  assert.equal(zipCopyOk.isError, undefined);
  assert.equal(zipCopyOk.structuredContent.copiedToClipboard, true);
  assert.match(zipCopyOk.content[0].text, /并复制到剪贴板/);
  const lastCopyFiles = h.calls.findLast((c) => c[0] === 'copy_files');
  assert.equal(lastCopyFiles[1][0].toLowerCase(), zipCopyOk.structuredContent.path.toLowerCase());
  assert.deepEqual(lastCopyFiles[2], { cut: false });

  const origCopyFiles = h.shell.copyFilesToSystemClipboard;
  h.shell.copyFilesToSystemClipboard = async () => {
    throw new Error('剪贴板正被其他程序占用，请稍后重试');
  };
  const zipCopyFail = await h.handle('compress_to_zip', {
    paths: [f1],
    destDir: dirB,
    archiveName: 'bundle-clip-fail',
    copyToClipboard: true,
  });
  h.shell.copyFilesToSystemClipboard = origCopyFiles;
  assert.equal(zipCopyFail.isError, undefined, 'clipboard failure must not fail ZIP creation');
  assert.equal(zipCopyFail.structuredContent.ok, true);
  assert.equal(fs.existsSync(zipCopyFail.structuredContent.path), true);
  assert.equal(zipCopyFail.structuredContent.copiedToClipboard, false);
  assert.match(zipCopyFail.structuredContent.clipboardError, /剪贴板正被其他程序占用/);
  assert.match(zipCopyFail.content[0].text, /但复制到剪贴板失败/);

  // 4) paste_entries from clipboard image saves directly into destDir with timestamp naming
  const pastedPng = path.join(dirB, 'pasted-20261215-160000.png');
  fs.writeFileSync(pastedPng, ONE_PX_PNG);
  h.setClipboardMock({ kind: 'image', path: pastedPng, paths: [pastedPng], text: '', truncated: false });
  const transfersBefore = h.calls.filter((c) => c[0] === 'transfer_files').length;
  const pasteImgRes = await h.handle('paste_entries', { destDir: dirB });
  assert.equal(pasteImgRes.isError, undefined);
  assert.equal(pasteImgRes.structuredContent.ok, true);
  assert.equal(pasteImgRes.structuredContent.mode, 'image');
  assert.equal(pasteImgRes.structuredContent.count, 1);
  assert.equal(pasteImgRes.structuredContent.skipped, 0);
  assert.deepEqual(pasteImgRes.structuredContent.createdPaths, [pastedPng]);
  assert.equal(pasteImgRes.structuredContent.highlightPath, pastedPng);
  assert.match(pasteImgRes.content[0].text, /pasted-20261215-160000\.png/);
  assert.equal(h.calls.filter((c) => c[0] === 'transfer_files').length, transfersBefore);
  const clipReadCall = h.calls.findLast((c) => c[0] === 'read_clipboard');
  assert.equal(clipReadCall[1].toLowerCase(), dirB.toLowerCase());
  assert.deepEqual(clipReadCall[2], { preferText: false, imageNameStyle: 'timestamp' });

  // 5) list_directory forwards offset & limit and returns pagination metadata
  const pageDir = path.join(tmpDir, 'paged');
  fs.mkdirSync(pageDir);
  for (let i = 0; i < 15; i += 1) {
    fs.writeFileSync(path.join(pageDir, `entry-${String(i).padStart(2, '0')}.txt`), 'x', 'utf8');
  }
  const page1 = await h.handle('list_directory', { path: pageDir, offset: 0, limit: 6 });
  assert.equal(page1.isError, undefined);
  assert.equal(page1.structuredContent.listing.totalCount, 15);
  assert.equal(page1.structuredContent.listing.offset, 0);
  assert.equal(page1.structuredContent.listing.limit, 6);
  assert.equal(page1.structuredContent.listing.hasMore, true);
  assert.equal(page1.structuredContent.listing.entries.length, 6);
  assert.equal(page1.structuredContent.listing.entries[0].name, 'entry-00.txt');

  const page3 = await h.handle('list_directory', { path: pageDir, offset: 12, limit: 6 });
  assert.equal(page3.isError, undefined);
  assert.equal(page3.structuredContent.listing.offset, 12);
  assert.equal(page3.structuredContent.listing.hasMore, false);
  assert.equal(page3.structuredContent.listing.truncated, false);
  assert.deepEqual(
    page3.structuredContent.listing.entries.map((e) => e.name),
    ['entry-12.txt', 'entry-13.txt', 'entry-14.txt']
  );
});

test('Batch 4C: ocr_image, capture_screen_clip, get_clipboard_history, and lock-file culprit diagnostics', async (t) => {
  const tmpDir = useTempDir(t, 'win-explorer-batch4c-');
  clearSessionPastedImages();
  t.after(() => clearSessionPastedImages());

  const h = createToolHarness(tmpDir, { drives: SAMPLE_DRIVES });

  // 0) Visibility invariant: model-visible remains 4 and all 3 new tools are app-only.
  const modelVisibleTools = TOOLS.filter((tool) => {
    const vis = tool._meta?.ui?.visibility;
    return vis === undefined || vis.includes('model');
  });
  assert.equal(modelVisibleTools.length, 4);
  for (const name of ['ocr_image', 'capture_screen_clip', 'get_clipboard_history']) {
    const schema = TOOLS.find((tool) => tool.name === name);
    assert.ok(schema, `${name} must be registered in TOOLS`);
    assert.deepEqual(schema._meta?.ui?.visibility, ['app']);
  }

  // 1) ocr_image
  const imgFile = path.join(tmpDir, 'receipt.png');
  fs.writeFileSync(imgFile, ONE_PX_PNG);

  h.shell.ocrImageFile = undefined;
  const ocrUnavailable = await h.handle('ocr_image', { path: imgFile });
  assert.equal(ocrUnavailable.isError, true);
  assert.match(ocrUnavailable.content[0].text, /不支持.*OCR/);

  const ocrCalls = [];
  h.shell.ocrImageFile = async (p) => {
    ocrCalls.push(p);
    return { ok: true, text: '第一行\n第二行', language: 'zh-Hans-CN', lineCount: 2 };
  };
  const ocrRes = await h.handle('ocr_image', { path: imgFile });
  assert.equal(ocrRes.isError, undefined);
  assert.equal(ocrRes.structuredContent.ok, true);
  assert.equal(ocrRes.structuredContent.path.toLowerCase(), imgFile.toLowerCase());
  assert.equal(ocrRes.structuredContent.text, '第一行\n第二行');
  assert.equal(ocrRes.structuredContent.language, 'zh-Hans-CN');
  assert.equal(ocrRes.structuredContent.lineCount, 2);
  assert.equal(ocrCalls.length, 1);

  const ocrDirErr = await h.handle('ocr_image', { path: tmpDir });
  assert.equal(ocrDirErr.isError, true);

  // 2) capture_screen_clip (success tracks sessionPastedImages + thumb; cancel returns non-isError cancelled:true)
  const clipPng = path.join(h.pastedImagesDir, 'clip-20261215.png');
  fs.writeFileSync(clipPng, ONE_PX_PNG);
  const clipArgsSeen = [];
  h.shell.captureScreenClip = async (saveDir, opts) => {
    clipArgsSeen.push([saveDir, opts]);
    return { ok: true, path: clipPng, width: 1, height: 1 };
  };
  const capRes = await h.handle('capture_screen_clip', { timeoutMs: 12000 });
  assert.equal(capRes.isError, undefined);
  assert.equal(capRes.structuredContent.ok, true);
  assert.equal(capRes.structuredContent.kind, 'image');
  assert.equal(capRes.structuredContent.path.toLowerCase(), clipPng.toLowerCase());
  assert.equal(capRes.structuredContent.paths.length, 1);
  assert.equal(capRes.structuredContent.items.length, 1);
  assert.ok(capRes.structuredContent.items[0].thumbDataUrl.startsWith('data:image/png;base64,'));
  assert.ok(
    getSessionPastedImages().some((p) => samePath(p, clipPng)),
    'capture_screen_clip must track captured image in sessionPastedImages'
  );
  assert.equal(clipArgsSeen[0][0].toLowerCase(), h.pastedImagesDir.toLowerCase());
  assert.equal(clipArgsSeen[0][1].timeoutMs, 12000);

  h.shell.captureScreenClip = async () => ({ ok: false, cancelled: true });
  const capCancel = await h.handle('capture_screen_clip', {});
  assert.equal(capCancel.isError, undefined);
  assert.equal(capCancel.structuredContent.ok, false);
  assert.equal(capCancel.structuredContent.cancelled, true);
  assert.equal(capCancel.structuredContent.timedOut, undefined);
  assert.match(capCancel.content[0].text, /已取消或超时未捕获截图/);

  h.shell.captureScreenClip = async () => ({ ok: false, cancelled: true, timedOut: true });
  const capTimeout = await h.handle('capture_screen_clip', { timeoutMs: 500 });
  assert.equal(capTimeout.isError, undefined);
  assert.equal(capTimeout.structuredContent.ok, false);
  assert.equal(capTimeout.structuredContent.cancelled, true);
  assert.equal(capTimeout.structuredContent.timedOut, true);
  assert.match(capTimeout.content[0].text, /超时/);

  const abortedCtrl = new AbortController();
  abortedCtrl.abort();
  const capAborted = await h.handle('capture_screen_clip', { timeoutMs: 500 }, { signal: abortedCtrl.signal });
  assert.equal(capAborted.isError, undefined);
  assert.equal(capAborted.structuredContent.cancelled, true);
  assert.equal(capAborted.structuredContent.timedOut, undefined);

  // 3) get_clipboard_history (list + materializeId tracks sessionPastedImages, attaches thumbDataUrl, and preserves truncated text flag)
  const histPng = path.join(h.pastedImagesDir, 'hist-img.png');
  fs.writeFileSync(histPng, ONE_PX_PNG);
  const histCalls = [];
  h.shell.getClipboardHistory = async (opts) => {
    histCalls.push(opts);
    if (opts.materializeId === 'img-1') {
      return {
        ok: true,
        enabled: true,
        items: [],
        materialized: { id: 'img-1', kind: 'image', path: histPng },
      };
    }
    if (opts.materializeId === 'txt-big') {
      return {
        ok: true,
        enabled: true,
        items: [],
        materialized: { id: 'txt-big', kind: 'text', text: 'x'.repeat(65536), truncated: true },
      };
    }
    return {
      ok: true,
      enabled: true,
      items: [
        { id: 'txt-1', kind: 'text', preview: 'hello world' },
        { id: 'img-1', kind: 'image', preview: 'PNG 1x1' },
      ],
      materialized: null,
    };
  };

  const histList = await h.handle('get_clipboard_history', { limit: 99 });
  assert.equal(histList.isError, undefined);
  assert.equal(histList.structuredContent.ok, true);
  assert.equal(histList.structuredContent.enabled, true);
  assert.equal(histList.structuredContent.items.length, 2);
  assert.equal(histList.structuredContent.materialized, null);
  assert.equal(histCalls[0].limit, 25, 'limit must be clamped to max 25');

  const histMat = await h.handle('get_clipboard_history', { materializeId: 'img-1' });
  assert.equal(histMat.isError, undefined);
  assert.equal(histMat.structuredContent.ok, true);
  assert.equal(histMat.structuredContent.materialized.kind, 'image');
  assert.equal(histMat.structuredContent.materialized.path.toLowerCase(), histPng.toLowerCase());
  assert.ok(histMat.structuredContent.materialized.thumbDataUrl.startsWith('data:image/png;base64,'));
  assert.ok(
    getSessionPastedImages().some((p) => samePath(p, histPng)),
    'get_clipboard_history materializeId image must track path in sessionPastedImages'
  );

  const histTruncText = await h.handle('get_clipboard_history', { materializeId: 'txt-big' });
  assert.equal(histTruncText.isError, undefined);
  assert.equal(histTruncText.structuredContent.materialized.kind, 'text');
  assert.equal(histTruncText.structuredContent.materialized.text.length, 65536);
  assert.equal(histTruncText.structuredContent.materialized.truncated, true);

  // 4) Lock-file rstrtmgr.dll culprit enrichment on rename_entry, trash_entries, and paste_entries
  const lockedFile = path.join(tmpDir, 'locked.docx');
  const destDir = path.join(tmpDir, 'dest');
  fs.writeFileSync(lockedFile, 'locked content', 'utf8');
  fs.mkdirSync(destDir);

  const lockProbes = [];
  h.shell.findLockingProcesses = async (paths, opts) => {
    lockProbes.push([paths, opts]);
    return [
      { pid: 4321, name: 'WINWORD.EXE', appName: 'Microsoft Word', appType: 'main_window' },
      { pid: 8765, name: 'Code.exe', type: 'other_window' },
    ];
  };

  // 4a) rename_entry EBUSY
  const origRename = fs.promises.rename;
  const renameMock = t.mock.method(fs.promises, 'rename', async (src, dst) => {
    if (samePath(String(src), lockedFile)) {
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    }
    return origRename.call(fs.promises, src, dst);
  });
  const rnLocked = await h.handle('rename_entry', { path: lockedFile, newName: 'renamed.docx' });
  renameMock.mock.restore();
  assert.equal(rnLocked.isError, true);
  assert.match(rnLocked.content[0].text, /占用进程：WINWORD\.EXE \(PID 4321\)、Code\.exe \(PID 8765\)/);
  assert.equal(rnLocked.structuredContent.lockingProcesses.length, 2);
  assert.equal(rnLocked.structuredContent.lockingProcesses[0].pid, 4321);
  assert.equal(rnLocked.structuredContent.lockingProcesses[0].appType, 'main_window');
  assert.equal(rnLocked.structuredContent.lockingProcesses[1].appType, 'other_window');

  // 4b) trash_entries throwing SHARING_VIOLATION + returning failed lock items
  const origTrash = h.shell.moveToRecycleBin;
  h.shell.moveToRecycleBin = async () => {
    throw new Error('SHARING_VIOLATION (0x80070020): file is being used by another process');
  };
  const trashThrow = await h.handle('trash_entries', { paths: [lockedFile] });
  assert.equal(trashThrow.isError, true);
  assert.match(trashThrow.content[0].text, /占用进程：WINWORD\.EXE \(PID 4321\)/);
  assert.equal(trashThrow.structuredContent.lockingProcesses.length, 2);

  h.shell.moveToRecycleBin = async () => ({
    engine: 'mock_recycle',
    count: 0,
    paths: [],
    skipped: 0,
    failed: [{ path: lockedFile, error: '文件正由另一进程使用 (0x80070020)' }],
  });
  const trashFailed = await h.handle('trash_entries', { paths: [lockedFile] });
  h.shell.moveToRecycleBin = origTrash;
  assert.equal(trashFailed.isError, true);
  assert.match(trashFailed.content[0].text, /占用进程：WINWORD\.EXE \(PID 4321\)/);
  assert.equal(trashFailed.structuredContent.lockingProcesses.length, 2);

  // 4c) paste_entries move/copy lock error (including IFileOperation CopyEngine HRESULTs)
  const origTransfer = h.shell.transferFiles;
  h.shell.transferFiles = async () => {
    throw new Error('目标文件被占用，无法移动');
  };
  const pasteLocked = await h.handle('paste_entries', { destDir, paths: [lockedFile], mode: 'move' });
  assert.equal(pasteLocked.isError, true);
  assert.match(pasteLocked.content[0].text, /占用进程：WINWORD\.EXE \(PID 4321\)/);
  assert.equal(pasteLocked.structuredContent.lockingProcesses.length, 2);

  for (const hr of ['0x80270027', '0x80270028', '0x80070021', '0x80270025', '0x80270026']) {
    const probesBeforeHr = lockProbes.length;
    h.shell.transferFiles = async () => {
      throw new Error(`IFileOperation transfer failed with HRESULT ${hr}: ${lockedFile}`);
    };
    const hrRes = await h.handle('paste_entries', { destDir, paths: [lockedFile], mode: 'move' });
    assert.equal(hrRes.isError, true);
    assert.equal(lockProbes.length, probesBeforeHr + 1, `HRESULT ${hr} must trigger findLockingProcesses`);
    assert.match(hrRes.content[0].text, /占用进程：WINWORD\.EXE \(PID 4321\)/);
  }

  // 4d) Diagnostic failure never crashes the error path; non-lock error skips findLockingProcesses.
  const probesBeforeNonLock = lockProbes.length;
  h.shell.transferFiles = async () => {
    throw new Error('磁盘空间不足');
  };
  const nonLockRes = await h.handle('paste_entries', { destDir, paths: [lockedFile], mode: 'copy' });
  assert.equal(nonLockRes.isError, true);
  assert.equal(lockProbes.length, probesBeforeNonLock, 'non-lock error must not call findLockingProcesses');

  h.shell.findLockingProcesses = async () => {
    throw new Error('rstrtmgr timeout');
  };
  h.shell.transferFiles = async () => {
    throw new Error('EBUSY: locked');
  };
  const diagCrashRes = await h.handle('paste_entries', { destDir, paths: [lockedFile], mode: 'move' });
  h.shell.transferFiles = origTransfer;
  assert.equal(diagCrashRes.isError, true);
  assert.match(diagCrashRes.content[0].text, /EBUSY/);
});

test('copy_image_to_clipboard and ocr_image resolve symlinks before cloud placeholder and remote checks', async (t) => {
  const tmpDir = useTempDir(t, 'win-explorer-symlink-img-guard-');
  const cloudTarget = path.join(tmpDir, 'cloud-only.png');
  const localTarget = path.join(tmpDir, 'local-real.png');
  const cloudLink = path.join(tmpDir, 'link-to-cloud.png');
  const localLink = path.join(tmpDir, 'link-to-local.png');
  const uncLink = path.join(tmpDir, 'link-to-unc.png');
  const uncTarget = '\\\\fileserver\\share\\remote.png';
  fs.writeFileSync(cloudTarget, ONE_PX_PNG);
  fs.writeFileSync(localTarget, ONE_PX_PNG);

  const linkMap = new Map([
    [cloudLink.toLowerCase(), cloudTarget],
    [localLink.toLowerCase(), localTarget],
    [uncLink.toLowerCase(), uncTarget],
  ]);

  const origLstat = fs.promises.lstat;
  const origStat = fs.promises.stat;
  const origReadlink = fs.promises.readlink;
  const origRealpath = fs.promises.realpath;
  t.mock.method(fs.promises, 'lstat', async (p, ...rest) => {
    if (linkMap.has(String(p).toLowerCase())) {
      return { isSymbolicLink: () => true, isDirectory: () => false, size: 0, mtimeMs: 1000 };
    }
    return origLstat.call(fs.promises, p, ...rest);
  });
  t.mock.method(fs.promises, 'stat', async (p, ...rest) => {
    if (linkMap.has(String(p).toLowerCase())) {
      return { isSymbolicLink: () => false, isDirectory: () => false, size: ONE_PX_PNG.length, mtimeMs: 1000 };
    }
    return origStat.call(fs.promises, p, ...rest);
  });
  t.mock.method(fs.promises, 'readlink', async (p, ...rest) => {
    const mapped = linkMap.get(String(p).toLowerCase());
    if (mapped) return mapped;
    return origReadlink.call(fs.promises, p, ...rest);
  });
  t.mock.method(fs.promises, 'realpath', async (p, ...rest) => {
    const mapped = linkMap.get(String(p).toLowerCase());
    if (mapped) return mapped;
    return origRealpath.call(fs.promises, p, ...rest);
  });

  const h = createToolHarness(tmpDir, { drives: SAMPLE_DRIVES });
  const cloudChecked = [];
  const copyImgCalls = [];
  const ocrCalls = [];
  h.shell.isCloudPlaceholder = async (p) => {
    cloudChecked.push(p);
    return samePath(p, cloudTarget);
  };
  h.shell.copyImageToSystemClipboard = async (p) => {
    copyImgCalls.push(p);
    return { engine: 'win_clipboard_image', path: p, width: 1, height: 1, bytes: ONE_PX_PNG.length, formats: ['PNG'] };
  };
  h.shell.ocrImageFile = async (p) => {
    ocrCalls.push(p);
    return { ok: true, text: 'OK', language: 'en-US', lineCount: 1 };
  };

  // 1) Symlink -> OneDrive cloud placeholder must be blocked using resolved target before helper invocation.
  const copyCloud = await h.handle('copy_image_to_clipboard', { path: cloudLink });
  assert.equal(copyCloud.isError, true);
  assert.match(copyCloud.content[0].text, /OneDrive/);
  assert.equal(copyImgCalls.length, 0);
  assert.equal(samePath(cloudChecked[0], cloudTarget), true);

  const ocrCloud = await h.handle('ocr_image', { path: cloudLink });
  assert.equal(ocrCloud.isError, true);
  assert.match(ocrCloud.content[0].text, /OneDrive/);
  assert.equal(ocrCalls.length, 0);
  assert.equal(samePath(cloudChecked[1], cloudTarget), true);

  // 2) Symlink -> hydrated local image passes resolved target to helper while keeping original path in response.
  const copyLocal = await h.handle('copy_image_to_clipboard', { path: localLink });
  assert.equal(copyLocal.isError, undefined);
  assert.equal(samePath(copyImgCalls[0], localTarget), true);
  assert.equal(samePath(copyLocal.structuredContent.path, localLink), true);

  const ocrLocal = await h.handle('ocr_image', { path: localLink });
  assert.equal(ocrLocal.isError, undefined);
  assert.equal(samePath(ocrCalls[0], localTarget), true);
  assert.equal(samePath(ocrLocal.structuredContent.path, localLink), true);

  // 3) Symlink -> remote UNC target skips local isCloudPlaceholder and forwards resolved UNC path.
  const cloudCountBeforeUnc = cloudChecked.length;
  const copyUnc = await h.handle('copy_image_to_clipboard', { path: uncLink });
  assert.equal(copyUnc.isError, undefined);
  assert.equal(cloudChecked.length, cloudCountBeforeUnc);
  assert.equal(samePath(copyImgCalls[1], uncTarget), true);

  const ocrUnc = await h.handle('ocr_image', { path: uncLink });
  assert.equal(ocrUnc.isError, undefined);
  assert.equal(cloudChecked.length, cloudCountBeforeUnc);
  assert.equal(samePath(ocrCalls[1], uncTarget), true);
});

test('set_browser_target wakes waiting consume_browser_target immediately, reports delivered state, and honors abort', async (t) => {
  const tmpDir = useTempDir(t);
  const h = createToolHarness(tmpDir, { drives: SAMPLE_DRIVES });
  const fileA = path.join(tmpDir, 'alpha.txt');
  const fileB = path.join(tmpDir, 'beta.txt');
  fs.writeFileSync(fileA, 'a\n', 'utf8');
  fs.writeFileSync(fileB, 'b\n', 'utf8');

  // 1) No active browser panel listener -> delivered: false, target stays queued.
  const noListenerRes = await h.handle('set_browser_target', { path: fileA });
  assert.equal(noListenerRes.isError, undefined);
  assert.equal(noListenerRes.structuredContent.ok, true);
  assert.equal(noListenerRes.structuredContent.delivered, false);
  const consumedQueued = await h.handle('consume_browser_target', { afterSeq: 0 });
  assert.equal(consumedQueued.structuredContent.hasTarget, true);
  const seqAfterFirst = consumedQueued.structuredContent.target.seq;

  // 2) Active long-poll waiter -> set_browser_target wakes it immediately and reports delivered: true.
  const waitPromise = h.handle('consume_browser_target', { afterSeq: seqAfterFirst, waitMs: 5000 });
  const liveSetRes = await h.handle('set_browser_target', { path: fileB });
  const wokenRes = await waitPromise;
  assert.equal(liveSetRes.structuredContent.delivered, true);
  assert.match(liveSetRes.content[0].text, /已在文件浏览器中定位/);
  assert.equal(wokenRes.structuredContent.hasTarget, true);
  assert.equal(samePath(wokenRes.structuredContent.target.highlightPath, fileB), true);
  const afterWake = await h.handle('consume_browser_target', { afterSeq: 0 });
  assert.equal(afterWake.structuredContent.hasTarget, false);

  // 3) Reconnect grace window between long-poll cycles delivers when next consume arrives within 250ms.
  const seqAfterSecond = wokenRes.structuredContent.target.seq;
  const graceSetPromise = h.handle('set_browser_target', { path: fileA });
  await new Promise((r) => setTimeout(r, 20));
  const graceConsumeRes = await h.handle('consume_browser_target', { afterSeq: seqAfterSecond, waitMs: 5000 });
  const graceSetRes = await graceSetPromise;
  assert.equal(graceSetRes.structuredContent.delivered, true);
  assert.equal(graceConsumeRes.structuredContent.hasTarget, true);
  assert.equal(samePath(graceConsumeRes.structuredContent.target.highlightPath, fileA), true);

  // 4) AbortSignal cancels an active long-poll cleanly without leaking listeners.
  const ac = new AbortController();
  const abortedPromise = h.handle(
    'consume_browser_target',
    { afterSeq: graceConsumeRes.structuredContent.target.seq, waitMs: 5000 },
    { signal: ac.signal }
  );
  ac.abort();
  const abortedRes = await abortedPromise;
  assert.equal(abortedRes.structuredContent.hasTarget, false);
  assert.equal(abortedRes.structuredContent.target, null);
});
