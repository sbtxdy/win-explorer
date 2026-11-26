import { createJsonStore } from './json-store.mjs';
import {
  dedupePaths,
  getBrainDir,
  isDirectoryPathAsync,
  normalizePathValue,
  samePath,
} from './paths.mjs';

const DEFAULT_STATE = Object.freeze({
  pinnedPaths: [],
  recentDirs: [],
  lastPath: null,
  showHidden: false,
  folderDoubleClick: 'enter', // 'enter' | 'reveal'
});

function createDefaultState() {
  return { ...DEFAULT_STATE, pinnedPaths: [], recentDirs: [] };
}

function sanitizeState(parsed) {
  if (!parsed || typeof parsed !== 'object') {
    return createDefaultState();
  }
  return {
    pinnedPaths: dedupePaths(parsed.pinnedPaths, 50),
    recentDirs: dedupePaths(parsed.recentDirs, 5),
    lastPath:
      typeof parsed.lastPath === 'string' && parsed.lastPath.trim()
        ? normalizePathValue(parsed.lastPath)
        : null,
    showHidden: Boolean(parsed.showHidden),
    folderDoubleClick: parsed.folderDoubleClick === 'reveal' ? 'reveal' : 'enter',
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
