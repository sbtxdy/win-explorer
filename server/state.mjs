import { createJsonStore } from './json-store.mjs';
import {
  dedupePaths,
  getBrainDir,
  isDirectoryPathAsync,
  normalizePathValue,
  samePath,
} from './paths.mjs';
import { sanitizePreviewAddons } from './preview-addons.mjs';

export const VALID_SORT_BY = new Set(['name', 'mtime', 'size', 'ext']);
export const VALID_TERMINAL_APPS = new Set(['auto', 'wt', 'pwsh', 'gitbash', 'powershell']);
export const MAX_PINNED_PATHS = 50;

const DEFAULT_STATE = Object.freeze({
  pinnedPaths: [],
  recentDirs: [],
  lastPath: null,
  showHidden: false,
  folderDoubleClick: 'enter', // 'enter' | 'reveal'
  sortBy: 'name', // 'name' | 'mtime' | 'size' | 'ext'
  sortDir: 'asc', // 'asc' | 'desc'
  terminalApp: 'auto', // 'auto' | 'wt' | 'pwsh' | 'gitbash' | 'powershell'
  wtMode: 'new_tab', // 'new_tab' | 'new_window'
  previewAddons: [], // optional offline preview modules injected into app.html on demand
});

function createDefaultState() {
  return { ...DEFAULT_STATE, pinnedPaths: [], recentDirs: [], previewAddons: [] };
}

function sanitizeState(parsed) {
  if (!parsed || typeof parsed !== 'object') {
    return createDefaultState();
  }
  return {
    pinnedPaths: dedupePaths(parsed.pinnedPaths, MAX_PINNED_PATHS),
    recentDirs: dedupePaths(parsed.recentDirs, 5),
    lastPath:
      typeof parsed.lastPath === 'string' && parsed.lastPath.trim()
        ? normalizePathValue(parsed.lastPath)
        : null,
    showHidden: Boolean(parsed.showHidden),
    folderDoubleClick: parsed.folderDoubleClick === 'reveal' ? 'reveal' : 'enter',
    sortBy: VALID_SORT_BY.has(parsed.sortBy) ? parsed.sortBy : 'name',
    sortDir: parsed.sortDir === 'desc' ? 'desc' : 'asc',
    terminalApp: VALID_TERMINAL_APPS.has(parsed.terminalApp) ? parsed.terminalApp : 'auto',
    wtMode: parsed.wtMode === 'new_window' ? 'new_window' : 'new_tab',
    previewAddons: sanitizePreviewAddons(parsed.previewAddons),
  };
}

export function createStateStore(stateFile) {
  const store = createJsonStore({
    filePath: stateFile,
    logTag: 'state',
    createDefault: createDefaultState,
    sanitize: sanitizeState,
    clone: (s) => ({
      ...s,
      pinnedPaths: [...s.pinnedPaths],
      recentDirs: [...s.recentDirs],
      previewAddons: [...(s.previewAddons || [])],
    }),
  });

  function mutate(updater) {
    return store.mutate(updater).data;
  }

  function setLastPath(dirPath) {
    if (!dirPath) return false;
    const resolved = normalizePathValue(dirPath);
    return store.mutate((draft) => {
      if (samePath(draft.lastPath, resolved)) return false;
      draft.lastPath = resolved;
      return true;
    }).changed;
  }

  async function recordRecentDir(dirPath, { verified = false } = {}) {
    if (!dirPath) return false;
    const resolved = normalizePathValue(dirPath);
    if (!verified && !(await isDirectoryPathAsync(resolved))) return false;
    if (samePath(resolved, normalizePathValue(getBrainDir()))) return false;
    return store.mutate((draft) => {
      if (draft.recentDirs.length > 0 && samePath(draft.recentDirs[0], resolved)) {
        return false;
      }
      const filtered = draft.recentDirs.filter((d) => !samePath(d, resolved));
      draft.recentDirs = [resolved, ...filtered].slice(0, 5);
      return true;
    }).changed;
  }

  return {
    getState: store.getData,
    getVersion: store.getVersion,
    mutate,
    setLastPath,
    recordRecentDir,
  };
}
