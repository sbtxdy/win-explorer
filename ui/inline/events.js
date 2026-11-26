elBtnRefresh.addEventListener('click', refreshFiles);

elBtnAttachAll.addEventListener('click', () => {
  const list = getFilteredItems();
  actions.attachManyToContext(list, '文件卡片');
});

elBtnCopyFiles.addEventListener('click', () => {
  const existing = getFilteredItems()
    .filter((it) => it.exists !== false && !it.isBrokenLink)
    .map((it) => it.path);
  actions.copyFiles(existing);
});

elBtnCopyAll.addEventListener('click', () => {
  const list = getFilteredItems();
  if (!list.length) return;
  const text = list.map((it) => it.path).join('\n');
  actions.copyText(text, `已复制 ${list.length} 条路径`);
});

elBtnDir.addEventListener('click', () => {
  if (state.sourceDir) actions.openFolder(state.sourceDir);
});

elCollapseBar.addEventListener('click', () => {
  const limit = state.maxVisible || 5;
  if (state.items.length <= limit) return;
  state.collapsed = !state.collapsed;
  if (state.collapsed) {
    state.filterQuery = '';
    state.statusFilter = null;
    elFilterInput.value = '';
    elClearFilter.style.display = 'none';
  }
  render();
});

elFilterInput.addEventListener('input', () => {
  state.filterQuery = elFilterInput.value;
  elClearFilter.style.display = state.filterQuery ? 'block' : 'none';
  render();
});

elClearFilter.addEventListener('click', () => {
  state.filterQuery = '';
  elFilterInput.value = '';
  elClearFilter.style.display = 'none';
  render();
  elFilterInput.focus();
});

window.addEventListener('keydown', (e) => {
  ctxMenu.handleKeydown(e);
});

async function init() {
  try {
    await rpc.connect();
    if (state.hasPayload) render();
    else if (!state.receivedInitial && !state.receivedToolInput) recovery.schedule(1200);
    reportSize();
  } catch (err) {
    setEmptyMessage(elList, `连接失败：${err.message}`, 'empty');
  }
}

init();
