// Optional offline preview addon registry & Quick Look host bridge (browser-only, ~3.5 KB).
// Addon scripts under ui/browser/addons/ are NOT bundled into default dist/app.html;
// the server injects enabled addons at resources/read time when opted in via preferences.

const ADDON_META_LIST = [
  {
    id: 'model3d',
    title: '3D 模型预览',
    shortLabel: '3D 模型',
    exts: ['.stl', '.obj', '.ply', '.glb', '.gltf'],
    summary: '离线零依赖 3D 交互渲染（STL / OBJ / PLY / GLB / GLTF）',
  },
  {
    id: 'hardware',
    title: '硬件与科研工程格式',
    shortLabel: '硬件/科研',
    exts: ['.kicad_sch', '.kicad_pcb', '.vcd', '.jdx', '.dx', '.jcamp', '.hex', '.ihex', '.dfu'],
    summary: '离线解析 KiCad / VCD 波形 / JCAMP-DX 光谱 / Intel HEX / DFU',
  },
];

const registeredAddons = new Map();
let activeAddonCleanup = null;

function decodeBase64ToBytes(b64) {
  const bin = atob(String(b64 || ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function createAddonEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function getEffectiveAddonExt(item) {
  const raw = String((item && (item.ext || item.name || item.path)) || '').toLowerCase();
  for (const meta of ADDON_META_LIST) {
    for (const ext of meta.exts) {
      if (raw === ext || raw.endsWith(ext)) return ext;
    }
  }
  return '';
}

function matchAddonMetaForItem(item) {
  if (!item || item.isDirectory) return null;
  const ext = getEffectiveAddonExt(item);
  if (!ext) return null;
  return ADDON_META_LIST.find((m) => m.exts.includes(ext)) || null;
}

function disposeActiveAddon() {
  if (typeof activeAddonCleanup === 'function') {
    try {
      activeAddonCleanup();
    } catch {
      // ignore cleanup failures
    }
  }
  activeAddonCleanup = null;
}

function renderAddonPromptCard(container, { title, desc, buttonText, onEnable }) {
  container.replaceChildren();
  const box = createAddonEl('div', 'ql-addon-prompt ql-content-enter');
  box.appendChild(createAddonEl('div', 'ql-addon-prompt-title', title));
  box.appendChild(createAddonEl('p', 'ql-addon-prompt-desc', desc));
  if (buttonText && typeof onEnable === 'function') {
    const btn = createAddonEl('button', 'pill-btn primary', buttonText);
    btn.type = 'button';
    btn.addEventListener('click', () => {
      btn.disabled = true;
      onEnable(btn);
    });
    box.appendChild(btn);
  }
  container.appendChild(box);
}

const previewAddonHost = {
  register(id, impl) {
    if (!id || !impl || typeof impl.render !== 'function') return;
    registeredAddons.set(String(id), impl);
  },
  has(id) {
    return registeredAddons.has(String(id));
  },
  getLoadedIds() {
    return [...registeredAddons.keys()];
  },
  getCatalog() {
    return ADDON_META_LIST;
  },
  matchItem: matchAddonMetaForItem,
  disposeActive: disposeActiveAddon,
  renderLoaded(addonId, container, payload) {
    disposeActiveAddon();
    const impl = registeredAddons.get(String(addonId));
    if (!impl) return false;
    container.replaceChildren();
    const res = impl.render(container, payload, {
      formatSize: (bytes) => formatSize(bytes),
      decodeBase64: decodeBase64ToBytes,
      el: createAddonEl,
    });
    if (typeof res === 'function') {
      activeAddonCleanup = res;
    } else if (res && typeof res.dispose === 'function') {
      activeAddonCleanup = () => res.dispose();
    }
    return true;
  },
  renderPrompt: renderAddonPromptCard,
};

window.WinExplorerPreviewAddons = previewAddonHost;
