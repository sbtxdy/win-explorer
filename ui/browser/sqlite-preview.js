// Safe read-only SQLite 3 Quick Look preview (browser view only).
// Uses lazy `node:sqlite` on the server with graceful Node 20 fallback and LIMIT+1 pagination.

const SQLITE_PREVIEW_EXTS = new Set(['.sqlite', '.sqlite3', '.db', '.db3']);
const SQLITE_PAGE_SIZE = 50;

function isSqliteQuickLookItem(item) {
  if (!item || item.isDirectory || item.isBrokenLink) return false;
  return SQLITE_PREVIEW_EXTS.has(getQuickLookItemExt(item));
}

function formatSqliteRowsAsTsv(columns, rows) {
  const escapeCell = (val) => {
    if (val === null || val === undefined) return 'NULL';
    return String(val).replace(/[\t\r\n]+/g, ' ');
  };
  const header = (columns || []).map((c) => escapeCell(c.name)).join('\t');
  const lines = (rows || []).map((row) => row.map(escapeCell).join('\t'));
  return [header, ...lines].join('\n');
}

function renderSqliteQuickLook(item, payload, viewState) {
  const meta = payload.meta || item || {};
  const sqlite = payload.sqlite;
  setQuickLookHeader(meta.name || meta.path || 'SQLite 预览', meta.ext || 'SQLite');

  if (payload.fallback && payload.fallback.message) {
    const notice = document.createElement('div');
    notice.className = 'ql-placeholder ql-sqlite-fallback ql-content-enter';
    notice.dataset.fallbackCode = payload.fallback.code || '';
    notice.textContent = payload.fallback.message;
    el.qlBody.replaceChildren(notice);
    renderQuickLookMeta(meta);
    consumeQuickLookDirEnter(notice);
    return;
  }

  if (!sqlite || !Array.isArray(sqlite.tables)) {
    setEmptyMessage(el.qlBody, '无法读取 SQLite 数据库预览', 'ql-placeholder');
    renderQuickLookMeta(meta);
    consumeQuickLookDirEnter();
    return;
  }

  const wrap = document.createElement('div');
  const isInitialRender = !viewState.navDir;
  wrap.className = isInitialRender ? 'ql-sqlite-wrap ql-content-enter' : 'ql-sqlite-wrap';

  if (sqlite.tables.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'ql-placeholder';
    empty.textContent = '此 SQLite 数据库不包含用户表或视图';
    wrap.appendChild(empty);
    el.qlBody.replaceChildren(wrap);
    renderQuickLookMeta(meta, ['0 张表']);
    consumeQuickLookDirEnter(wrap);
    return;
  }

  const toolbar = document.createElement('div');
  toolbar.className = 'ql-sqlite-toolbar';

  const selectWrap = document.createElement('div');
  selectWrap.className = 'ql-sqlite-picker';
  const selectBox = document.createElement('span');
  selectBox.className = 'select-wrap ql-sqlite-select-wrap';
  const select = document.createElement('select');
  select.className = 'ql-sqlite-select';
  select.setAttribute('aria-label', '选择数据表或视图');
  for (const t of sqlite.tables) {
    const opt = document.createElement('option');
    opt.value = t.name;
    opt.textContent = `${t.type === 'view' ? '[视图] ' : ''}${t.name}`;
    if (t.name === sqlite.activeTable) opt.selected = true;
    select.appendChild(opt);
  }
  select.value = sqlite.activeTable || sqlite.tables[0].name;
  select.addEventListener('change', () => {
    loadSqlitePage(item, viewState, ++quickLookReqSeq, {
      table: select.value,
      offset: 0,
      limit: sqlite.limit || viewState.limit || SQLITE_PAGE_SIZE,
      navDir: 'fade',
      resetSchema: true,
    });
  });
  selectBox.appendChild(select);
  selectWrap.appendChild(selectBox);
  toolbar.appendChild(selectWrap);

  const actionsWrap = document.createElement('div');
  actionsWrap.className = 'ql-sqlite-actions';

  const btnSchema = document.createElement('button');
  btnSchema.type = 'button';
  btnSchema.className = 'pill-btn ql-sqlite-btn ql-sqlite-schema-btn';
  btnSchema.textContent = viewState.showSchema ? '隐藏建表 SQL' : '建表 SQL';
  btnSchema.setAttribute('aria-pressed', viewState.showSchema ? 'true' : 'false');
  btnSchema.disabled = !sqlite.schemaSql;

  const btnCopyTsv = document.createElement('button');
  btnCopyTsv.type = 'button';
  btnCopyTsv.className = 'pill-btn ql-sqlite-btn';
  btnCopyTsv.dataset.iconStart = 'copy';
  btnCopyTsv.textContent = '复制本页';
  btnCopyTsv.disabled = !sqlite.rows || sqlite.rows.length === 0;
  btnCopyTsv.addEventListener('click', async () => {
    const tsv = formatSqliteRowsAsTsv(sqlite.columns, sqlite.rows);
    const ok = await actions.copyText(tsv, '已复制当前页数据');
    if (ok) flashButtonCopied(btnCopyTsv);
  });

  actionsWrap.appendChild(btnSchema);
  actionsWrap.appendChild(btnCopyTsv);
  toolbar.appendChild(actionsWrap);
  wrap.appendChild(toolbar);

  const schemaPre = document.createElement('pre');
  schemaPre.className = 'ql-sqlite-schema';
  schemaPre.style.display = viewState.showSchema && sqlite.schemaSql ? 'block' : 'none';
  const schemaCode = document.createElement('code');
  schemaCode.textContent = sqlite.schemaSql || '';
  schemaPre.appendChild(schemaCode);
  wrap.appendChild(schemaPre);

  btnSchema.addEventListener('click', () => {
    viewState.showSchema = !viewState.showSchema;
    const show = Boolean(viewState.showSchema && sqlite.schemaSql);
    const applySchemaState = () => {
      schemaPre.style.display = show ? 'block' : 'none';
      btnSchema.textContent = viewState.showSchema ? '隐藏建表 SQL' : '建表 SQL';
      btnSchema.setAttribute('aria-pressed', viewState.showSchema ? 'true' : 'false');
    };
    const motion = window.WinExplorerMotion;
    if (motion && typeof motion.animateDrawerToggle === 'function') {
      motion.animateDrawerToggle(schemaPre, show, [tableScroll, pager], {
        key: 'sqlite-schema',
        scrollContainer: el.qlBody,
        overlayHost: el.quickLookDialog,
        onMutate: applySchemaState,
      });
    } else {
      applySchemaState();
    }
  });

  const tableScroll = document.createElement('div');
  tableScroll.className = 'ql-sqlite-table-scroll';
  if (sqlite.queryError) {
    const errDiv = document.createElement('div');
    errDiv.className = 'ql-placeholder ql-sqlite-query-error';
    errDiv.textContent = `查询「${sqlite.activeTable || ''}」失败：${sqlite.queryError}`;
    tableScroll.appendChild(errDiv);
  } else if (!sqlite.columns || sqlite.columns.length === 0) {
    const emptyCols = document.createElement('div');
    emptyCols.className = 'ql-placeholder';
    emptyCols.textContent = '当前表暂无可展示的列或记录';
    tableScroll.appendChild(emptyCols);
  } else {
    const tbl = document.createElement('table');
    tbl.className = 'ql-sqlite-table';

    const thead = document.createElement('thead');
    const headTr = document.createElement('tr');
    for (const col of sqlite.columns) {
      const th = document.createElement('th');
      const nameSpan = document.createElement('span');
      nameSpan.className = 'ql-sqlite-col-name';
      nameSpan.textContent = col.name;
      th.appendChild(nameSpan);
      if (col.pk) {
        const pkBadge = document.createElement('span');
        pkBadge.className = 'ql-sqlite-pk';
        pkBadge.textContent = 'PK';
        th.appendChild(pkBadge);
      }
      if (col.type) {
        const typeSpan = document.createElement('span');
        typeSpan.className = 'ql-sqlite-col-type';
        typeSpan.textContent = col.type;
        th.appendChild(typeSpan);
      }
      headTr.appendChild(th);
    }
    thead.appendChild(headTr);
    tbl.appendChild(thead);

    const tbody = document.createElement('tbody');
    if (sqlite.rows.length === 0) {
      const emptyTr = document.createElement('tr');
      const emptyTd = document.createElement('td');
      emptyTd.className = 'ql-sqlite-empty-cell';
      emptyTd.setAttribute('colspan', String(sqlite.columns.length));
      emptyTd.textContent = sqlite.offset > 0 ? '当前页无更多数据' : '表为空（0 行）';
      emptyTr.appendChild(emptyTd);
      tbody.appendChild(emptyTr);
    } else {
      for (const row of sqlite.rows) {
        const tr = document.createElement('tr');
        for (let i = 0; i < sqlite.columns.length; i += 1) {
          const td = document.createElement('td');
          const cell = row[i];
          if (cell === null || cell === undefined) {
            td.className = 'ql-sqlite-null';
            td.textContent = 'NULL';
          } else {
            const text = String(cell);
            if (/^\[BLOB \d+ B\]$/.test(text)) {
              td.className = 'ql-sqlite-blob';
            }
            td.textContent = text;
          }
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }
    }
    tbl.appendChild(tbody);
    tableScroll.appendChild(tbl);
  }
  wrap.appendChild(tableScroll);

  const pager = document.createElement('div');
  pager.className = 'ql-sqlite-pager';

  const btnPrev = document.createElement('button');
  btnPrev.type = 'button';
  btnPrev.className = 'pill-btn ql-sqlite-btn ql-sqlite-prev';
  btnPrev.textContent = '上一页';
  const pageLimit = sqlite.limit || viewState.limit || SQLITE_PAGE_SIZE;
  btnPrev.disabled = sqlite.offset <= 0;
  btnPrev.addEventListener('click', () => {
    if (btnPrev.disabled) return;
    loadSqlitePage(item, viewState, ++quickLookReqSeq, {
      table: sqlite.activeTable,
      offset: Math.max(0, sqlite.offset - pageLimit),
      limit: pageLimit,
      navDir: 'back',
    });
  });

  const pageNum = Math.floor(sqlite.offset / Math.max(1, pageLimit)) + 1;
  const startRow = sqlite.rows.length > 0 ? sqlite.offset + 1 : 0;
  const endRow = sqlite.offset + sqlite.rows.length;
  const pageInfo = document.createElement('span');
  pageInfo.className = 'ql-sqlite-page-info';
  pageInfo.textContent = sqlite.rows.length > 0
    ? `第 ${pageNum} 页 · 第 ${startRow}–${endRow} 行${sqlite.hasMore ? '（含更多）' : '（已到底）'}`
    : `第 ${pageNum} 页 · 无记录`;

  const btnNext = document.createElement('button');
  btnNext.type = 'button';
  btnNext.className = 'pill-btn ql-sqlite-btn ql-sqlite-next';
  btnNext.textContent = '下一页';
  btnNext.disabled = !sqlite.hasMore;
  btnNext.addEventListener('click', () => {
    if (btnNext.disabled) return;
    loadSqlitePage(item, viewState, ++quickLookReqSeq, {
      table: sqlite.activeTable,
      offset: sqlite.offset + pageLimit,
      limit: pageLimit,
      navDir: 'forward',
    });
  });

  pager.appendChild(btnPrev);
  pager.appendChild(pageInfo);
  pager.appendChild(btnNext);
  wrap.appendChild(pager);

  const focusWasInBody = Boolean(
    document.activeElement &&
    typeof el.qlBody.contains === 'function' &&
    el.qlBody.contains(document.activeElement)
  );
  const navDir = viewState.navDir || 'none';
  viewState.navDir = null;
  el.qlBody.replaceChildren(wrap);
  if ((focusWasInBody || isFocusLost()) && el.quickLookDialog.open) {
    focusIfAvailable(el.quickLookDialog);
  }
  if (navDir !== 'none' && window.WinExplorerMotion) {
    window.WinExplorerMotion.animateDirectionalEnter(tableScroll, navDir, {
      distance: 8,
      duration: window.WinExplorerMotion.MOTION_DURATIONS.enterFast,
    });
  }
  const tableCountLabel = sqlite.tablesTruncated
    ? `显示前 ${sqlite.tables.length} 张表/视图`
    : `${sqlite.tables.length} 张表/视图`;
  renderQuickLookMeta(meta, [tableCountLabel, `${sqlite.columns.length} 列`]);
  if (isInitialRender) consumeQuickLookDirEnter(wrap);
}

function setSqliteNavDisabled(disabled) {
  const activeEl = document.activeElement;
  let disabledFocused = false;
  const setDisabled = (node, val) => {
    if (!node) return;
    if (val && activeEl === node) disabledFocused = true;
    node.disabled = val;
  };
  setDisabled(el.qlBody.querySelector('.ql-sqlite-prev'), disabled);
  setDisabled(el.qlBody.querySelector('.ql-sqlite-next'), disabled);
  setDisabled(el.qlBody.querySelector('.ql-sqlite-select'), disabled);
  if (disabled) setDisabled(el.qlBody.querySelector('.ql-sqlite-schema-btn'), true);
  if (disabledFocused && el.quickLookDialog.open) {
    focusIfAvailable(el.quickLookDialog);
  }
}

function setSqliteLoadingState(loading) {
  setSqliteNavDisabled(loading);
  const tableScroll = el.qlBody.querySelector('.ql-sqlite-table-scroll');
  if (tableScroll) tableScroll.setAttribute('aria-busy', loading ? 'true' : 'false');
  if (loading) {
    const pageInfo = el.qlBody.querySelector('.ql-sqlite-page-info');
    if (pageInfo) pageInfo.textContent = '正在加载…';
  }
}

function buildSqliteErrorElement(message, retryHandler = null) {
  const errDiv = document.createElement('div');
  errDiv.className = 'ql-placeholder ql-sqlite-query-error';
  const msgEl = document.createElement('div');
  msgEl.textContent = message;
  errDiv.appendChild(msgEl);
  if (typeof retryHandler === 'function') {
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'pill-btn ql-sqlite-retry';
    retryBtn.textContent = '重试';
    retryBtn.addEventListener('click', () => {
      if (retryBtn.disabled) return;
      const wasFocused = document.activeElement === retryBtn;
      retryBtn.disabled = true;
      if (wasFocused && el.quickLookDialog.open) focusIfAvailable(el.quickLookDialog);
      retryHandler();
    });
    errDiv.appendChild(retryBtn);
  }
  return errDiv;
}

function showSqliteContentError(message, { item = null, viewState = null, request = null } = {}) {
  const retryHandler = item && viewState && request
    ? () => loadSqlitePage(item, viewState, ++quickLookReqSeq, { ...request })
    : null;
  const tableScroll = el.qlBody.querySelector('.ql-sqlite-table-scroll');
  if (!tableScroll) {
    el.qlBody.replaceChildren(buildSqliteErrorElement(message, retryHandler));
    return;
  }
  tableScroll.replaceChildren(buildSqliteErrorElement(message, retryHandler));
  const schemaPre = el.qlBody.querySelector('.ql-sqlite-schema');
  if (schemaPre) schemaPre.style.display = 'none';
  if (viewState) viewState.showSchema = false;
  const schemaBtn = el.qlBody.querySelector('.ql-sqlite-schema-btn');
  if (schemaBtn) {
    schemaBtn.textContent = '建表 SQL';
    schemaBtn.setAttribute('aria-pressed', 'false');
    schemaBtn.disabled = true;
  }
  const copyBtn = [...el.qlBody.querySelectorAll('.ql-sqlite-btn')].find((b) => b.textContent === '复制本页');
  if (copyBtn) copyBtn.disabled = true;
  const pageInfo = el.qlBody.querySelector('.ql-sqlite-page-info');
  if (pageInfo) pageInfo.textContent = '加载失败';
  tableScroll.setAttribute('aria-busy', 'false');
  setSqliteNavDisabled(true);
  const select = el.qlBody.querySelector('.ql-sqlite-select');
  if (select) select.disabled = false;
}

async function loadSqlitePage(item, viewState, seq = ++quickLookReqSeq, request = null) {
  window.WinExplorerMotion?.clearExitGhost('sqlite-schema');
  const req = request
    ? {
        table: typeof request.table === 'string' && request.table.length > 0 ? request.table : null,
        offset: typeof request.offset === 'number' && Number.isFinite(request.offset) ? Math.max(0, request.offset) : 0,
        limit: typeof request.limit === 'number' && request.limit > 0 ? request.limit : (viewState.limit || SQLITE_PAGE_SIZE),
        navDir: request.navDir || null,
        resetSchema: Boolean(request.resetSchema),
      }
    : {
        table: typeof viewState.table === 'string' && viewState.table.length > 0 ? viewState.table : null,
        offset: typeof viewState.offset === 'number' && Number.isFinite(viewState.offset) ? Math.max(0, viewState.offset) : 0,
        limit: viewState.limit || SQLITE_PAGE_SIZE,
        navDir: viewState.navDir || null,
        resetSchema: false,
      };
  setSqliteLoadingState(true);
  try {
    const res = await rpc.callServerTool('inspect_sqlite_file', {
      path: item.path,
      ...(req.table ? { table: req.table } : {}),
      offset: req.offset,
      limit: req.limit,
    });
    if (seq !== quickLookReqSeq || state.quickLookItem !== item) return;
    if (res?.isError) {
      const errText = res.content?.[0]?.text || '加载 SQLite 视图失败';
      showSqliteContentError(errText, { item, viewState, request: req });
      return;
    }
    const sc = res?.structuredContent;
    if (!sc) {
      showSqliteContentError('无法读取 SQLite 数据库预览', { item, viewState, request: req });
      return;
    }
    if (sc.sqlite && sc.sqlite.activeTable) {
      if (req.resetSchema || (viewState.table && viewState.table !== sc.sqlite.activeTable)) {
        viewState.showSchema = false;
      }
      viewState.table = sc.sqlite.activeTable;
      viewState.offset = sc.sqlite.offset || 0;
      if (typeof sc.sqlite.limit === 'number' && sc.sqlite.limit > 0) {
        viewState.limit = sc.sqlite.limit;
      }
    }
    viewState.navDir = req.navDir || null;
    renderSqliteQuickLook(item, sc, viewState);
  } catch (err) {
    if (seq !== quickLookReqSeq || state.quickLookItem !== item) return;
    showSqliteContentError(`加载 SQLite 预览失败：${err.message}`, { item, viewState, request: req });
  }
}

function openSqliteQuickLook(item, initialSeq) {
  const viewState = {
    table: null,
    offset: 0,
    limit: SQLITE_PAGE_SIZE,
    showSchema: false,
    navDir: null,
  };
  loadSqlitePage(item, viewState, initialSeq, {
    table: null,
    offset: 0,
    limit: SQLITE_PAGE_SIZE,
    navDir: null,
  });
}
