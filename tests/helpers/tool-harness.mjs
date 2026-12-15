import fs from 'node:fs';
import path from 'node:path';
import { createBrowserService } from '../../server/fs-browse.mjs';
import { createQuestionStore } from '../../server/questions.mjs';
import { createResourceLinkStore } from '../../server/resource-links.mjs';
import { createStateStore } from '../../server/state.mjs';
import { createToolHandler } from '../../server/tools/index.mjs';
import { ONE_PX_PNG } from './fixtures.mjs';

export const SAMPLE_DRIVES = [
  { letter: 'C', path: 'C:\\', driveType: 'fixed', label: 'System' },
  { letter: 'D', path: 'D:\\', driveType: 'fixed', label: 'Work' },
  { letter: 'Z', path: 'Z:\\', driveType: 'network', label: '' },
];


export function createToolHarness(tmpDir, { drives, listDirectoryFast = null } = {}) {
  const stateStore = createStateStore(path.join(tmpDir, 'state.json'));
  const questionStore = createQuestionStore(path.join(tmpDir, 'question-answers.json'));
  const pastedImagesDir = path.join(tmpDir, 'pasted-images');
  fs.mkdirSync(pastedImagesDir, { recursive: true });
  const calls = [];
  let driveRefreshCalls = 0;
  let shellDriveQueries = 0;
  let clipboardMock = { kind: 'empty', paths: [], text: '', truncated: false };
  let pickFilesMock = { cancelled: true, paths: [] };
  let drivesMock = drives || [];
  let cachedDrivesMock = drives || [];
  const browserDrives = drives || [{ letter: 'C', path: 'C:\\', driveType: 'fixed' }];

  const browserService = createBrowserService({
    stateStore,
    getDrives: async (forceRefresh) => {
      if (forceRefresh) driveRefreshCalls += 1;
      return browserDrives;
    },
    ...(typeof listDirectoryFast === 'function' ? { listDirectoryFast } : {}),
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
    copyFilesToSystemClipboard: async (paths, opts = {}) => {
      calls.push(['copy_files', paths, opts]);
      return { engine: 'mock', count: paths.length, effect: opts?.cut ? 'move' : 'copy' };
    },
    copyImageToSystemClipboard: async (imagePath) => {
      calls.push(['copy_image', imagePath]);
      return { engine: 'mock', path: imagePath, width: 1, height: 1, bytes: 68, formats: ['PNG', 'DIB'] };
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
    makeImageThumb: async (p, opts) => {
      calls.push(['make_image_thumb', p, opts]);
      return { dataUrl: `data:image/png;base64,${ONE_PX_PNG.toString('base64')}`, width: 1, height: 1, origWidth: 1, origHeight: 1 };
    },
    isCloudPlaceholder: async () => false,
    moveToRecycleBin: async (paths) => {
      calls.push(['move_to_recycle_bin', paths]);
      for (const p of paths) fs.rmSync(p, { recursive: true, force: true });
      return { engine: 'mock_recycle', count: paths.length, paths, skipped: 0 };
    },
    transferFiles: async (paths, destDir, opts = {}) => {
      calls.push(['transfer_files', paths, destDir, opts]);
      const createdPaths = [];
      for (const src of paths) {
        const dst = path.join(destDir, path.basename(src));
        if (opts.mode === 'move') {
          fs.renameSync(src, dst);
        } else {
          fs.cpSync(src, dst, { recursive: true });
        }
        createdPaths.push(dst);
      }
      return { engine: 'mock_file_op', mode: opts.mode === 'move' ? 'move' : 'copy', count: paths.length, createdPaths, skipped: 0 };
    },
    showFileProperties: async (p) => {
      calls.push(['show_properties', p]);
      return { engine: 'mock_properties', path: p };
    },
    createZipArchive: async (paths, destZip) => {
      calls.push(['create_zip', paths, destZip]);
      fs.writeFileSync(destZip, Buffer.from('PK\x05\x06' + '\x00'.repeat(18)));
      return { engine: 'mock_zip', path: destZip, entryCount: paths.length, bytes: 22 };
    },
    openInExternalEditor: async (p, opts = {}) => {
      calls.push(['open_in_editor', p, opts]);
      return { engine: 'mock_editor', editor: opts.editorApp || 'vscode', label: 'VS Code' };
    },
    compareTwoFiles: async (left, right, opts = {}) => {
      calls.push(['compare_files', left, right, opts]);
      return { engine: 'mock_diff', tool: 'vscode', label: 'VS Code' };
    },
    getDrives: async () => {
      shellDriveQueries += 1;
      return drivesMock;
    },
    getCachedDrives: () => cachedDrivesMock,
  };

  const resourceLinkStore = createResourceLinkStore();
  const browserTargetState = { target: null, seq: 0 };
  const handle = createToolHandler({
    stateStore,
    questionStore,
    pastedImagesDir,
    shell,
    browserService,
    resourceLinkStore,
    browserTargetState,
  });
  return {
    stateStore,
    questionStore,
    pastedImagesDir,
    browserService,
    resourceLinkStore,
    browserTargetState,
    shell,
    handle,
    calls,
    setClipboardMock: (val) => {
      clipboardMock = val;
    },
    setPickFilesMock: (val) => {
      pickFilesMock = val;
    },
    setDrivesMock: (next, cached = []) => {
      drivesMock = next;
      cachedDrivesMock = cached;
    },
    getShellDriveQueries: () => shellDriveQueries,
    getDriveRefreshCalls: () => driveRefreshCalls,
  };
}
