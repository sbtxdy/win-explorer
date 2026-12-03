// Safe read-only SQLite 3 Quick Look preview (browser view only).
// Uses lazy `node:sqlite` on the server with graceful Node 20 fallback and LIMIT+1 pagination.

const SQLITE_PREVIEW_EXTS = new Set(['.sqlite', '.sqlite3', '.db', '.db3']);
const SQLITE_PAGE_SIZE = 50;

function getSqliteItemExt(item) {
  if (!item) return '';
  if (typeof item.ext === 'string' && item.ext.trim()) {
    const raw = item.ext.trim().toLowerCase();
    return raw.startsWith('.') ? raw : `.${raw}`;
  }
  const p = typeof item.path === 'string' ? item.path : '';
  const idx = p.lastIndexOf('.');
  return idx > 0 ? p.slice(idx).toLowerCase() : '';
}

function isSqliteQuickLookItem(item) {
  if (!item || item.isDirectory || item.isBrokenLink) return false;
  return SQLITE_PREVIEW_EXTS.has(getSqliteItemExt(item));
}

function renderSqliteMetaLine(meta, extraParts = []) {
  const safeMeta = meta || {};
  const parts = [...extraParts];
  if (!safeMeta.isDirectory && typeof safeMeta.size === 'number') {
    parts.push(`${formatSize(safeMeta.size)} (${safeMeta.size.toLocaleString()} B)`);
  }
  if (safeMeta.mtimeMs) parts.push(`修改于 ${formatFullTime(safeMeta.mtimeMs)}`);
  if (safeMeta.isSymlink) parts.push(safeMeta.isBrokenLink ? '失效符号链接' : '符号链接');

  const metaNodes = [];
  if (safeMeta.path) {
    const pathSpan = document.createElement('span');
    pathSpan.className = 'ql-meta-path';
    pathSpan.textContent = safeMeta.path;
    metaNodes.push(pathSpan);
  }
  for (const part of parts) {
    const seg = document.createElement('span');
    seg.className = 'ql-meta-seg';
    seg.textContent = metaNodes.length > 0 ? `· ${part}` : part;
    metaNodes.push(seg);
  }
  el.qlMeta.replaceChildren(...metaNodes);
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
  el.qlTitle.textContent = meta.name || meta.path || 'SQLite 预览';
  el.qlBadge.textContent = meta.ext || 'SQLite';
  el.qlBadge.style.display = 'inline-block';

  if (payload.fallback && payload.fallback.message) {
    const notice = document.createElement('div');
    notice.className = 'ql-placeholder ql-sqlite-fallback ql-content-enter';
    notice.dataset.fallbackCode = payload.fallback.code || '';
    notice.textContent = payload.fallback.message;
    el.qlBody.replaceChildren(notice);
    renderSqliteMetaLine(meta);
    return;
  }

  if (!sqlite || !Array.isArray(sqlite.tables)) {
    setEmptyMessage(el.qlBody, '无法读取 SQLite 数据库预览', 'ql-placeholder');
    renderSqliteMetaLine(meta);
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
    renderSqliteMetaLine(meta, ['0 张表']);
    return;
  }

  const toolbar = document.createElement('div');
  toolbar.className = 'ql-sqlite-toolbar';

  const selectWrap = document.createElement('div');
  selectWrap.className = 'ql-sqlite-picker';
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
    viewState.table = select.value;
    viewState.offset = 0;
    viewState.showSchema = false;
    viewState.navDir = 'fade';
    loadSqlitePage(item, viewState);
  });
  selectWrap.appendChild(select);
  toolbar.appendChild(selectWrap);

  const actionsWrap = document.createElement('div');
  actionsWrap.className = 'ql-sqlite-actions';

  const btnSchema = document.createElement('button');
  btnSchema.type = 'button';
  btnSchema.className = 'ql-sqlite-btn ql-sqlite-schema-btn';
  btnSchema.textContent = viewState.showSchema ? '隐藏建表 SQL' : '建表 SQL';
  btnSchema.setAttribute('aria-pressed', viewState.showSchema ? 'true' : 'false');
  btnSchema.disabled = !sqlite.schemaSql;

  const btnCopyTsv = document.createElement('button');
  btnCopyTsv.type = 'button';
  btnCopyTsv.className = 'ql-sqlite-btn';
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
  btnPrev.className = 'ql-sqlite-btn ql-sqlite-prev';
  btnPrev.textContent = '上一页';
  btnPrev.disabled = sqlite.offset <= 0;
  btnPrev.addEventListener('click', () => {
    viewState.offset = Math.max(0, sqlite.offset - sqlite.limit);
    viewState.navDir = 'back';
    loadSqlitePage(item, viewState);
  });

  const pageNum = Math.floor(sqlite.offset / Math.max(1, sqlite.limit)) + 1;
  const startRow = sqlite.rows.length > 0 ? sqlite.offset + 1 : 0;
  const endRow = sqlite.offset + sqlite.rows.length;
  const pageInfo = document.createElement('span');
  pageInfo.className = 'ql-sqlite-page-info';
  pageInfo.textContent = sqlite.rows.length > 0
    ? `第 ${pageNum} 页 · 第 ${startRow}–${endRow} 行${sqlite.hasMore ? '（含更多）' : '（已到底）'}`
    : `第 ${pageNum} 页 · 无记录`;

  const btnNext = document.createElement('button');
  btnNext.type = 'button';
  btnNext.className = 'ql-sqlite-btn ql-sqlite-next';
  btnNext.textContent = '下一页';
  btnNext.disabled = !sqlite.hasMore;
  btnNext.addEventListener('click', () => {
    viewState.offset = sqlite.offset + sqlite.limit;
    viewState.navDir = 'forward';
    loadSqlitePage(item, viewState);
  });

  pager.appendChild(btnPrev);
  pager.appendChild(pageInfo);
  pager.appendChild(btnNext);
  wrap.appendChild(pager);

  const navDir = viewState.navDir || 'none';
  viewState.navDir = null;
  el.qlBody.replaceChildren(wrap);
  if (navDir !== 'none' && window.WinExplorerMotion) {
    window.WinExplorerMotion.animateDirectionalEnter(tableScroll, navDir, { distance: 8, duration: 160 });
  }
  const tableCountLabel = sqlite.tablesTruncated
    ? `显示前 ${sqlite.tables.length} 张表/视图`
    : `${sqlite.tables.length} 张表/视图`;
  renderSqliteMetaLine(meta, [tableCountLabel, `${sqlite.columns.length} 列`]);
}

function showSqliteContentError(message, viewState = null) {
  const tableScroll = el.qlBody.querySelector('.ql-sqlite-table-scroll');
  if (!tableScroll) {
    setEmptyMessage(el.qlBody, message, 'ql-placeholder');
    return;
  }
  const errDiv = document.createElement('div');
  errDiv.className = 'ql-placeholder ql-sqlite-query-error';
  errDiv.textContent = message;
  tableScroll.replaceChildren(errDiv);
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
  const prevBtn = el.qlBody.querySelector('.ql-sqlite-prev');
  if (prevBtn) prevBtn.disabled = !viewState || viewState.offset <= 0;
  const nextBtn = el.qlBody.querySelector('.ql-sqlite-next');
  if (nextBtn) nextBtn.disabled = true;
}

async function loadSqlitePage(item, viewState) {
  const seq = ++quickLookReqSeq;
  try {
    const res = await rpc.callServerTool('inspect_sqlite_file', {
      path: item.path,
      ...(typeof viewState.table === 'string' && viewState.table.length > 0 ? { table: viewState.table } : {}),
      offset: viewState.offset,
      limit: viewState.limit,
    });
    if (seq !== quickLookReqSeq || state.quickLookItem !== item) return;
    if (res?.isError) {
      const errText = res.content?.[0]?.text || '加载 SQLite 视图失败';
      showSqliteContentError(errText, viewState);
      return;
    }
    const sc = res?.structuredContent;
    if (!sc) {
      showSqliteContentError('无法读取 SQLite 数据库预览', viewState);
      return;
    }
    if (sc.sqlite && sc.sqlite.activeTable) {
      viewState.table = sc.sqlite.activeTable;
      viewState.offset = sc.sqlite.offset || 0;
    }
    renderSqliteQuickLook(item, sc, viewState);
  } catch (err) {
    if (seq !== quickLookReqSeq || state.quickLookItem !== item) return;
    showSqliteContentError(`加载 SQLite 预览失败：${err.message}`, viewState);
  }
}

function openSqliteQuickLook(item, initialSeq) {
  const viewState = {
    table: null,
    offset: 0,
    limit: SQLITE_PAGE_SIZE,
    showSchema: false,
  };
  rpc.callServerTool('inspect_sqlite_file', {
    path: item.path,
    offset: 0,
    limit: SQLITE_PAGE_SIZE,
  })
    .then((res) => {
      if (initialSeq !== quickLookReqSeq || state.quickLookItem !== item) return;
      const sc = res?.structuredContent;
      if (!sc) {
        setEmptyMessage(el.qlBody, '无法读取 SQLite 数据库预览', 'ql-placeholder');
        return;
      }
      if (sc.sqlite && sc.sqlite.activeTable) {
        viewState.table = sc.sqlite.activeTable;
        viewState.offset = sc.sqlite.offset || 0;
      }
      renderSqliteQuickLook(item, sc, viewState);
    })
    .catch((err) => {
      if (initialSeq !== quickLookReqSeq || state.quickLookItem !== item) return;
      setEmptyMessage(el.qlBody, `加载 SQLite 预览失败：${err.message}`, 'ql-placeholder');
    });
}
