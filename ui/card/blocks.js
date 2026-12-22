// Declarative card 11-block DOM renderer with zero-reflow reactive bindings.
// Shares top-level helpers from expr.js within the assembled card page IIFE.

function buildCardSvgEl(tag) {
  if (typeof document.createElementNS === 'function') {
    return document.createElementNS('http://www.w3.org/2000/svg', tag);
  }
  return document.createElement(tag);
}

function createResetDotButton(labelText, onReset) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'd-reset-dot';
  btn.hidden = true;
  const safeLabel = labelText || '当前项';
  btn.title = `点击恢复「${safeLabel}」默认值`;
  btn.setAttribute('aria-label', `恢复${safeLabel}默认值`);

  const icon = document.createElement('span');
  icon.className = 'd-reset-dot-icon ui-icon';
  icon.dataset.icon = 'refresh';
  icon.setAttribute('aria-hidden', 'true');
  btn.appendChild(icon);

  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    onReset();
  });
  return btn;
}

function snapSliderNumber(raw, min, max, step) {
  const clamped = Math.min(max, Math.max(min, raw));
  if (!(step > 0)) return clamped;
  const steps = Math.round((clamped - min) / step);
  const snapped = min + steps * step;
  const bounded = Math.min(max, Math.max(min, snapped));
  return Number(bounded.toPrecision(12));
}

function parseTableSortNumeric(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return null;
  const normalized = trimmed.replace(/,/g, '');
  const m = /^[¥$€£+-]?\s*(-?\d+(?:\.\d+)?)(?:\s*%|\s*[a-zA-Z\u4e00-\u9fa5/]+)?$/.exec(normalized);
  if (!m) return null;
  const sign = normalized.startsWith('-') && !m[1].startsWith('-') ? -1 : 1;
  const num = Number(m[1]) * sign;
  return Number.isFinite(num) ? num : null;
}

function compareTableCells(aText, bText) {
  const numA = parseTableSortNumeric(aText);
  const numB = parseTableSortNumeric(bText);
  if (numA !== null && numB !== null) {
    if (numA !== numB) return numA - numB;
    return 0;
  }
  return String(aText ?? '').localeCompare(String(bText ?? ''), 'zh-CN', { numeric: true });
}

function normalizeTimelineStatus(raw) {
  const lowered = String(raw ?? '').trim().toLowerCase();
  if (
    lowered === 'done' ||
    lowered === 'active' ||
    lowered === 'pending' ||
    lowered === 'warning' ||
    lowered === 'danger'
  ) {
    return lowered;
  }
  return 'pending';
}

function positionCardIndicator(trackEl, indicatorEl, activeBtn, immediate = false) {
  if (!trackEl || !indicatorEl || !activeBtn) return;
  const motion = window.WinExplorerMotion;
  if (motion && typeof motion.moveSlidingIndicator === 'function') {
    const moved = motion.moveSlidingIndicator(trackEl, indicatorEl, activeBtn, { immediate });
    if (moved) {
      indicatorEl.classList.add('is-ready');
      return;
    }
  }
  const left = activeBtn.offsetLeft || 0;
  const width = activeBtn.offsetWidth || 0;
  if (width > 0) {
    indicatorEl.style.width = `${width}px`;
    indicatorEl.style.transform = `translateX(${left}px)`;
    indicatorEl.classList.add('is-ready');
  }
}

function attachSegmentedKeyboardNav(trackEl, getButtons, onActivate) {
  trackEl.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') {
      return;
    }
    const btns = getButtons();
    if (btns.length < 2) return;
    const idx = btns.indexOf(document.activeElement);
    if (idx < 0) return;
    e.preventDefault();
    const nextIdx =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? btns.length - 1
          : e.key === 'ArrowRight'
            ? (idx + 1) % btns.length
            : (idx - 1 + btns.length) % btns.length;
    const nextBtn = btns[nextIdx];
    if (nextBtn) {
      nextBtn.focus();
      onActivate(nextIdx);
    }
  });
}

function createBlockElement(block, ctx) {
  const wrapper = document.createElement('div');
  wrapper.className = 'd-block';
  wrapper.dataset.blockType = block.type;

  if (block.when) {
    ctx.updaters.push(() => {
      const visible = evalCardCondition(block.when, ctx.state);
      wrapper.hidden = !visible;
    });
  }

  switch (block.type) {
    case 'grid': {
      const grid = document.createElement('div');
      grid.className = 'd-grid';
      grid.dataset.columns = String(block.columns === 3 ? 3 : 2);
      for (const child of block.blocks || []) {
        grid.appendChild(createBlockElement(child, ctx));
      }
      wrapper.appendChild(grid);
      break;
    }

    case 'tabs': {
      const root = document.createElement('div');
      root.className = 'd-tabs';
      const items = Array.isArray(block.items) ? block.items : [];
      const tabTrack = document.createElement('div');
      tabTrack.className = 'd-seg-track';
      tabTrack.setAttribute('role', 'tablist');

      const indicator = document.createElement('span');
      indicator.className = 'd-seg-indicator';
      indicator.setAttribute('aria-hidden', 'true');
      tabTrack.appendChild(indicator);

      let localActive = block.bind && Object.prototype.hasOwnProperty.call(ctx.state, block.bind)
        ? String(ctx.state[block.bind])
        : (items[0]?.value || '');
      const tabButtons = [];
      const tabPanels = [];

      const getCurrentVal = () => {
        if (block.bind && Object.prototype.hasOwnProperty.call(ctx.state, block.bind)) {
          return String(ctx.state[block.bind]);
        }
        return localActive;
      };

      const syncTabs = (animateDir = null, immediate = false) => {
        const curVal = getCurrentVal();
        let activeIdx = items.findIndex((it) => it.value === curVal);
        if (activeIdx < 0) activeIdx = 0;
        let activeBtn = null;
        for (let i = 0; i < items.length; i += 1) {
          const isActive = i === activeIdx;
          const btn = tabButtons[i];
          const panel = tabPanels[i];
          btn.classList.toggle('active', isActive);
          btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
          btn.tabIndex = isActive ? 0 : -1;
          panel.hidden = !isActive;
          if (isActive) {
            activeBtn = btn;
            if (animateDir && window.WinExplorerMotion?.animateDirectionalEnter) {
              window.WinExplorerMotion.animateDirectionalEnter(panel, animateDir);
            }
          }
        }
        positionCardIndicator(tabTrack, indicator, activeBtn, immediate);
      };

      const activateIndex = (nextIdx) => {
        const nextItem = items[nextIdx];
        if (!nextItem) return;
        const prevIdx = items.findIndex((it) => it.value === getCurrentVal());
        if (prevIdx === nextIdx) return;
        const dir = prevIdx >= 0 && nextIdx < prevIdx ? 'tab-left' : 'tab-right';
        localActive = nextItem.value;
        if (block.bind) {
          ctx.setState(block.bind, nextItem.value, { skipSync: true });
          syncTabs(dir, false);
          ctx.syncAll({ animateMetric: true });
        } else {
          syncTabs(dir, false);
          ctx.onLayoutChange();
        }
      };

      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'd-seg-btn';
        btn.setAttribute('role', 'tab');
        btn.textContent = item.label;
        btn.addEventListener('click', () => activateIndex(i));
        tabTrack.appendChild(btn);
        tabButtons.push(btn);

        const panel = document.createElement('div');
        panel.className = 'd-tab-panel';
        panel.setAttribute('role', 'tabpanel');
        for (const child of item.blocks || []) {
          panel.appendChild(createBlockElement(child, ctx));
        }
        tabPanels.push(panel);
      }

      attachSegmentedKeyboardNav(tabTrack, () => tabButtons, activateIndex);
      root.appendChild(tabTrack);
      for (const panel of tabPanels) root.appendChild(panel);
      wrapper.appendChild(root);

      ctx.indicatorSyncers.push((immediate) => syncTabs(null, immediate));
      ctx.resetHooks.push(() => {
        localActive = items[0]?.value || '';
      });
      ctx.updaters.push(() => syncTabs(null, false));
      break;
    }

    case 'callout': {
      const box = document.createElement('div');
      box.className = 'd-callout';
      box.dataset.tone = block.tone || 'info';
      let titleEl = null;
      if (block.title) {
        titleEl = document.createElement('div');
        titleEl.className = 'd-callout-title';
        box.appendChild(titleEl);
      }
      const textEl = document.createElement('div');
      textEl.className = 'd-callout-text';
      box.appendChild(textEl);
      wrapper.appendChild(box);

      let lastTitle = null;
      let lastText = null;
      ctx.updaters.push(() => {
        if (titleEl) {
          const nextTitle = evalCardTemplate(block.title, ctx.state);
          if (nextTitle !== lastTitle) {
            lastTitle = nextTitle;
            titleEl.textContent = nextTitle;
          }
        }
        const nextText = evalCardTemplate(block.text, ctx.state);
        if (nextText !== lastText) {
          lastText = nextText;
          renderInlineMarkdown(textEl, nextText, ctx.onOpenLink);
        }
      });
      break;
    }

    case 'markdown': {
      const md = document.createElement('div');
      md.className = 'd-markdown';
      wrapper.appendChild(md);
      let lastRendered = null;
      ctx.updaters.push(() => {
        const nextMd = evalCardTemplate(block.text, ctx.state);
        if (nextMd !== lastRendered) {
          lastRendered = nextMd;
          renderLightMarkdown(md, nextMd, ctx.onOpenLink);
        }
      });
      break;
    }

    case 'metric': {
      const card = document.createElement('div');
      card.className = 'd-metric';
      card.dataset.tone = block.tone || 'neutral';

      const top = document.createElement('div');
      top.className = 'd-metric-top';
      const labelEl = document.createElement('span');
      labelEl.className = 'd-metric-label';
      top.appendChild(labelEl);

      let deltaEl = null;
      let ringWrap = null;
      let ringFg = null;
      const RING_CIRC = 2 * Math.PI * 14;
      if (block.delta || block.progress) {
        const right = document.createElement('span');
        right.className = 'd-metric-top-right';
        if (block.delta) {
          deltaEl = document.createElement('span');
          deltaEl.className = 'd-metric-delta';
          right.appendChild(deltaEl);
        }
        if (block.progress) {
          ringWrap = document.createElement('span');
          ringWrap.className = 'd-metric-ring';
          ringWrap.setAttribute('role', 'img');
          const svg = buildCardSvgEl('svg');
          svg.setAttribute('viewBox', '0 0 36 36');
          svg.setAttribute('aria-hidden', 'true');
          const bgCircle = buildCardSvgEl('circle');
          bgCircle.setAttribute('class', 'd-ring-bg');
          bgCircle.setAttribute('cx', '18');
          bgCircle.setAttribute('cy', '18');
          bgCircle.setAttribute('r', '14');
          ringFg = buildCardSvgEl('circle');
          ringFg.setAttribute('class', 'd-ring-fg');
          ringFg.setAttribute('cx', '18');
          ringFg.setAttribute('cy', '18');
          ringFg.setAttribute('r', '14');
          ringFg.setAttribute('stroke-dasharray', RING_CIRC.toFixed(2));
          ringFg.setAttribute('stroke-dashoffset', RING_CIRC.toFixed(2));
          svg.appendChild(bgCircle);
          svg.appendChild(ringFg);
          ringWrap.appendChild(svg);
          right.appendChild(ringWrap);
        }
        top.appendChild(right);
      }
      card.appendChild(top);

      const valRow = document.createElement('div');
      valRow.className = 'd-metric-val-row';
      const valEl = document.createElement('span');
      valEl.className = 'd-metric-value';
      valRow.appendChild(valEl);

      let unitEl = null;
      if (block.unit) {
        unitEl = document.createElement('span');
        unitEl.className = 'd-metric-unit';
        valRow.appendChild(unitEl);
      }
      card.appendChild(valRow);

      let hintEl = null;
      if (block.hint) {
        hintEl = document.createElement('div');
        hintEl.className = 'd-metric-hint';
        card.appendChild(hintEl);
      }
      wrapper.appendChild(card);

      let prevVal = null;
      ctx.updaters.push((opts) => {
        labelEl.textContent = evalCardTemplate(block.label, ctx.state);
        const nextVal = evalCardTemplate(block.value, ctx.state);
        if (nextVal !== prevVal) {
          const hadPrev = prevVal !== null;
          prevVal = nextVal;
          valEl.textContent = nextVal;
          if (hadPrev && opts?.animateMetric && window.WinExplorerMotion?.animateNumericChange) {
            window.WinExplorerMotion.animateNumericChange(valEl);
          }
        }
        if (unitEl) unitEl.textContent = evalCardTemplate(block.unit, ctx.state);
        if (deltaEl) {
          const d = evalCardTemplate(block.delta, ctx.state);
          deltaEl.textContent = d;
          deltaEl.hidden = !d;
        }
        if (ringFg && ringWrap) {
          const rawPct = evalCardNumber(block.progress, ctx.state, 0);
          const pct = Math.min(100, Math.max(0, rawPct));
          const offset = RING_CIRC * (1 - pct / 100);
          ringFg.setAttribute('stroke-dashoffset', offset.toFixed(2));
          ringWrap.setAttribute('aria-label', `进度 ${Math.round(pct)}%`);
        }
        if (hintEl) {
          const h = evalCardTemplate(block.hint, ctx.state);
          hintEl.textContent = h;
          hintEl.hidden = !h;
        }
      });
      break;
    }

    case 'table': {
      const wrap = document.createElement('div');
      wrap.className = 'd-table-wrap';
      const scroll = document.createElement('div');
      scroll.className = 'd-table-scroll';
      const table = document.createElement('table');
      table.className = 'd-table';

      const hlCol = Number.isInteger(block.highlightColumn) ? block.highlightColumn : -1;
      const sortable = block.sortable !== false;
      const sortState = { col: -1, dir: 0 };
      const thead = document.createElement('thead');
      const headTr = document.createElement('tr');
      const headCells = (block.columns || []).map((colTpl, cIdx) => {
        const th = document.createElement('th');
        if (cIdx === hlCol) th.classList.add('is-highlight');
        if (sortable) {
          th.classList.add('is-sortable');
          th.setAttribute('aria-sort', 'none');
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'd-th-btn';
          const textSpan = document.createElement('span');
          const ind = document.createElement('span');
          ind.className = 'd-sort-ind';
          ind.setAttribute('aria-hidden', 'true');
          btn.appendChild(textSpan);
          btn.appendChild(ind);
          btn.addEventListener('click', () => {
            if (sortState.col !== cIdx) {
              sortState.col = cIdx;
              sortState.dir = 1;
            } else if (sortState.dir === 1) {
              sortState.dir = -1;
            } else {
              sortState.col = -1;
              sortState.dir = 0;
            }
            applyTableSort();
          });
          th.appendChild(btn);
          headTr.appendChild(th);
          return { th, textEl: textSpan, tpl: colTpl, last: null };
        }
        headTr.appendChild(th);
        return { th, textEl: th, tpl: colTpl, last: null };
      });
      thead.appendChild(headTr);
      table.appendChild(thead);

      const tbody = document.createElement('tbody');
      const rowEntries = [];
      for (let rIdx = 0; rIdx < (block.rows || []).length; rIdx += 1) {
        const row = block.rows[rIdx];
        const tr = document.createElement('tr');
        const cells = [];
        for (let c = 0; c < headCells.length; c += 1) {
          const td = document.createElement('td');
          if (c === hlCol) td.classList.add('is-highlight');
          tr.appendChild(td);
          cells.push({ el: td, tpl: row[c] ?? '', last: null });
        }
        tbody.appendChild(tr);
        rowEntries.push({ tr, origIndex: rIdx, cells });
      }
      table.appendChild(tbody);
      scroll.appendChild(table);
      wrap.appendChild(scroll);

      function applyTableSort() {
        for (let i = 0; i < headCells.length; i += 1) {
          if (!sortable) continue;
          const sortVal =
            sortState.col === i
              ? sortState.dir === 1
                ? 'ascending'
                : 'descending'
              : 'none';
          headCells[i].th.setAttribute('aria-sort', sortVal);
        }
        const ordered = rowEntries.slice();
        if (sortState.col >= 0 && sortState.dir !== 0) {
          const colIdx = sortState.col;
          const dir = sortState.dir;
          ordered.sort((a, b) => {
            const cmp = compareTableCells(a.cells[colIdx]?.last ?? '', b.cells[colIdx]?.last ?? '');
            if (cmp !== 0) return cmp * dir;
            return a.origIndex - b.origIndex;
          });
        } else {
          ordered.sort((a, b) => a.origIndex - b.origIndex);
        }
        for (const entry of ordered) {
          tbody.appendChild(entry.tr);
        }
      }

      let captionEl = null;
      if (block.caption) {
        captionEl = document.createElement('div');
        captionEl.className = 'd-table-caption';
        wrap.appendChild(captionEl);
      }
      wrapper.appendChild(wrap);

      ctx.resetHooks.push(() => {
        if (sortState.col !== -1 || sortState.dir !== 0) {
          sortState.col = -1;
          sortState.dir = 0;
          applyTableSort();
        }
      });

      ctx.updaters.push(() => {
        for (const h of headCells) {
          const next = evalCardTemplate(h.tpl, ctx.state);
          if (next !== h.last) {
            h.last = next;
            h.textEl.textContent = next;
          }
        }
        let changed = false;
        for (const entry of rowEntries) {
          for (const cell of entry.cells) {
            const next = evalCardTemplate(cell.tpl, ctx.state);
            if (next !== cell.last) {
              cell.last = next;
              renderInlineMarkdown(cell.el, next, ctx.onOpenLink);
              changed = true;
            }
          }
        }
        if (changed && sortState.col >= 0 && sortState.dir !== 0) {
          applyTableSort();
        }
        if (captionEl) {
          captionEl.textContent = evalCardTemplate(block.caption, ctx.state);
        }
      });
      break;
    }

    case 'bar': {
      const card = document.createElement('div');
      card.className = 'd-bar-card';
      let headEl = null;
      if (block.label) {
        headEl = document.createElement('div');
        headEl.className = 'd-bar-head';
        card.appendChild(headEl);
      }
      const list = document.createElement('div');
      list.className = 'd-bar-list';
      const rows = (block.items || []).map((item) => {
        const row = document.createElement('div');
        row.className = 'd-bar-row';
        const meta = document.createElement('div');
        meta.className = 'd-bar-meta';
        const labelEl = document.createElement('span');
        labelEl.className = 'd-bar-label';
        const valEl = document.createElement('span');
        valEl.className = 'd-bar-val';
        meta.appendChild(labelEl);
        meta.appendChild(valEl);

        const track = document.createElement('div');
        track.className = 'd-bar-track';
        const fill = document.createElement('div');
        fill.className = 'd-bar-fill';
        fill.dataset.tone = item.tone || 'info';
        track.appendChild(fill);

        row.appendChild(meta);
        row.appendChild(track);
        list.appendChild(row);
        return { item, labelEl, valEl, fill };
      });
      card.appendChild(list);
      wrapper.appendChild(card);

      ctx.updaters.push(() => {
        if (headEl) headEl.textContent = evalCardTemplate(block.label, ctx.state);
        const nums = rows.map((r) => Math.max(0, evalCardNumber(r.item.value, ctx.state, 0)));
        const explicitMax = block.max ? evalCardNumber(block.max, ctx.state, 0) : 0;
        const autoMax = nums.reduce((acc, n) => (n > acc ? n : acc), 0);
        const denom = explicitMax > 0 ? explicitMax : autoMax;

        for (let i = 0; i < rows.length; i += 1) {
          const r = rows[i];
          const num = nums[i];
          r.labelEl.textContent = evalCardTemplate(r.item.label, ctx.state);
          if (r.item.display) {
            r.valEl.textContent = evalCardTemplate(r.item.display, ctx.state);
          } else {
            const unitSuffix = block.unit ? ` ${block.unit}` : '';
            r.valEl.textContent = `${num}${unitSuffix}`;
          }
          const pct = denom > 0 ? Math.min(100, Math.max(0, (num / denom) * 100)) : 0;
          r.fill.style.width = `${pct.toFixed(2)}%`;
        }
      });
      break;
    }

    case 'slider': {
      const card = document.createElement('div');
      card.className = 'd-control-card';
      const unitStr = block.unit ? ` ${block.unit}` : '';
      const initVal = Number(ctx.initialState[block.bind]);
      const defaultVal = Number.isFinite(initVal)
        ? Math.min(block.max, Math.max(block.min, initVal))
        : block.min;
      const defaultRatio = block.max > block.min ? (defaultVal - block.min) / (block.max - block.min) : 0;

      const head = document.createElement('div');
      head.className = 'd-slider-head';
      const labelGroup = document.createElement('span');
      labelGroup.className = 'd-label-group';
      const labelEl = document.createElement('label');
      labelEl.className = 'd-control-label';
      const inputId = `d-slider-${block.bind}-${ctx.nextUid()}`;
      labelEl.htmlFor = inputId;
      labelEl.textContent = block.label;
      const resetDot = createResetDotButton(block.label, () => ctx.resetKey(block.bind));
      labelGroup.appendChild(labelEl);
      labelGroup.appendChild(resetDot);
      head.appendChild(labelGroup);

      let valWrap = null;
      let valBadge = null;
      let isEditingValue = false;

      if (block.showValue !== false) {
        valWrap = document.createElement('span');
        valWrap.className = 'd-slider-val-wrap';
        valBadge = document.createElement('button');
        valBadge.type = 'button';
        valBadge.className = 'd-slider-val';
        valBadge.title = '点击输入精确数值，或左右拖动微调';
        valBadge.setAttribute('aria-label', `${block.label}当前数值，点击手输或拖动微调`);

        const enterInlineEdit = () => {
          if (isEditingValue) return;
          isEditingValue = true;
          const editInput = document.createElement('input');
          editInput.type = 'text';
          editInput.className = 'd-slider-edit';
          editInput.setAttribute('inputmode', 'decimal');
          editInput.setAttribute('aria-label', `输入${block.label}数值`);
          editInput.value = String(ctx.state[block.bind] ?? block.min);
          valWrap.replaceChildren(editInput);
          editInput.focus();
          if (typeof editInput.select === 'function') editInput.select();

          let settled = false;
          const finishEdit = (commit) => {
            if (settled) return;
            settled = true;
            isEditingValue = false;
            if (commit) {
              const rawText = String(editInput.value ?? '').trim();
              const ast = rawText ? cardParseExpr(rawText) : null;
              const parsed = ast ? cardToFiniteNumber(cardEvalAst(ast, ctx.state), NaN) : NaN;
              if (Number.isFinite(parsed)) {
                const next = snapSliderNumber(parsed, block.min, block.max, block.step);
                ctx.setState(block.bind, next, { animateMetric: true });
              } else if (window.WinExplorerMotion?.shake) {
                window.WinExplorerMotion.shake(valWrap);
              }
            }
            valWrap.replaceChildren(valBadge);
            ctx.syncAll({ animateMetric: false });
          };

          editInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              finishEdit(true);
              valBadge.focus();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              finishEdit(false);
              valBadge.focus();
            }
          });
          editInput.addEventListener('blur', () => finishEdit(true));
        };

        let scrubPointerId = null;
        let scrubStartX = 0;
        let scrubStartVal = defaultVal;
        let didScrub = false;

        valBadge.addEventListener('pointerdown', (e) => {
          if (e.button !== undefined && e.button !== 0) return;
          scrubPointerId = e.pointerId ?? 1;
          scrubStartX = e.clientX || 0;
          const cur = Number(ctx.state[block.bind]);
          scrubStartVal = Number.isFinite(cur) ? cur : block.min;
          didScrub = false;
          if (typeof valBadge.setPointerCapture === 'function' && e.pointerId !== undefined) {
            try {
              valBadge.setPointerCapture(e.pointerId);
            } catch {
              // Ignore synthetic pointer capture error.
            }
          }
        });

        valBadge.addEventListener('pointermove', (e) => {
          if (scrubPointerId === null) return;
          const dx = (e.clientX || 0) - scrubStartX;
          if (!didScrub && Math.abs(dx) < 4) return;
          didScrub = true;
          valBadge.classList.add('is-scrubbing');
          const mult = e.shiftKey ? 10 : 1;
          const deltaSteps = Math.trunc(dx / 6) * mult;
          const next = snapSliderNumber(scrubStartVal + deltaSteps * block.step, block.min, block.max, block.step);
          if (next !== ctx.state[block.bind]) {
            ctx.setState(block.bind, next, { animateMetric: false });
          }
        });

        const endScrub = () => {
          if (scrubPointerId === null) return;
          scrubPointerId = null;
          valBadge.classList.remove('is-scrubbing');
        };
        valBadge.addEventListener('pointerup', endScrub);
        valBadge.addEventListener('pointercancel', endScrub);
        valBadge.addEventListener('click', () => {
          if (didScrub) {
            didScrub = false;
            return;
          }
          enterInlineEdit();
        });

        valWrap.appendChild(valBadge);
        head.appendChild(valWrap);
      }
      card.appendChild(head);

      const rangeWrap = document.createElement('div');
      rangeWrap.className = 'd-range-wrap';

      const defaultTick = document.createElement('span');
      defaultTick.className = 'd-range-default-tick';
      defaultTick.style.setProperty('--default-ratio', String(defaultRatio));
      defaultTick.setAttribute('aria-hidden', 'true');
      rangeWrap.appendChild(defaultTick);

      const input = document.createElement('input');
      input.type = 'range';
      input.id = inputId;
      input.className = 'd-range';
      input.min = String(block.min);
      input.max = String(block.max);
      input.step = String(block.step);
      input.setAttribute('aria-label', block.label);
      input.addEventListener('input', () => {
        const nextVal = Number(input.value);
        if (Number.isFinite(nextVal)) {
          ctx.setState(block.bind, nextVal, { animateMetric: false });
        }
      });

      const vernierBar = document.createElement('div');
      vernierBar.className = 'd-vernier-bar';
      vernierBar.hidden = true;
      const vernierLabel = document.createElement('span');
      vernierLabel.textContent = '精调 0.5×';
      const vernierTicks = document.createElement('span');
      vernierTicks.className = 'd-vernier-ticks';
      vernierTicks.setAttribute('aria-hidden', 'true');
      vernierBar.appendChild(vernierLabel);
      vernierBar.appendChild(vernierTicks);

      // Vernier caliper precision drag when pulling pointer vertically off the slider rail
      let vernierPointerId = null;
      let vernierCenterY = 0;
      let vernierTrackW = 200;
      let vernierLastX = 0;
      let vernierAccVal = defaultVal;
      let vernierActive = false;

      input.addEventListener('pointerdown', (e) => {
        if (e.button !== undefined && e.button !== 0) return;
        const rect = typeof input.getBoundingClientRect === 'function' ? input.getBoundingClientRect() : null;
        if (!rect || !rect.width) return;
        vernierPointerId = e.pointerId ?? 1;
        vernierCenterY = rect.top + rect.height / 2;
        vernierTrackW = Math.max(40, rect.width);
        vernierLastX = e.clientX || 0;
        const cur = Number(ctx.state[block.bind]);
        vernierAccVal = Number.isFinite(cur) ? cur : block.min;
        vernierActive = false;
      });

      input.addEventListener('pointermove', (e) => {
        if (vernierPointerId === null) return;
        const dy = Math.abs((e.clientY || 0) - vernierCenterY);
        const cx = e.clientX || 0;
        const dx = cx - vernierLastX;
        vernierLastX = cx;

        if (dy >= 28) {
          if (!vernierActive) {
            vernierActive = true;
            const cur = Number(ctx.state[block.bind]);
            vernierAccVal = Number.isFinite(cur) ? cur : block.min;
            if (typeof input.setPointerCapture === 'function' && e.pointerId !== undefined) {
              try {
                input.setPointerCapture(e.pointerId);
              } catch {
                // Ignore pointer capture failure in synthetic environments.
              }
            }
          }
          if (typeof e.preventDefault === 'function') e.preventDefault();
          const rate = dy >= 115 ? 0.1 : dy >= 68 ? 0.2 : 0.5;
          vernierLabel.textContent = `游标精调 ${rate}×`;
          vernierBar.hidden = false;
          const span = block.max - block.min;
          vernierAccVal = Math.min(block.max, Math.max(block.min, vernierAccVal + (dx / vernierTrackW) * span * rate));
          const snapped = snapSliderNumber(vernierAccVal, block.min, block.max, block.step);
          vernierTicks.style.setProperty('--vernier-shift', `${((-vernierAccVal / Math.max(block.step, 0.001)) * 4).toFixed(1)}px`);
          if (snapped !== ctx.state[block.bind]) {
            ctx.setState(block.bind, snapped, { animateMetric: false });
          }
        } else if (vernierActive) {
          vernierActive = false;
          vernierBar.hidden = true;
        }
      });

      const stopVernier = () => {
        if (vernierPointerId === null) return;
        vernierPointerId = null;
        if (vernierActive) {
          vernierActive = false;
          vernierBar.hidden = true;
          ctx.onLayoutChange();
        }
      };
      input.addEventListener('pointerup', stopVernier);
      input.addEventListener('pointercancel', stopVernier);

      rangeWrap.appendChild(input);
      card.appendChild(rangeWrap);
      card.appendChild(vernierBar);

      const bounds = document.createElement('div');
      bounds.className = 'd-slider-bounds';
      const minSpan = document.createElement('span');
      minSpan.textContent = `${block.min}${unitStr}`;
      const maxSpan = document.createElement('span');
      maxSpan.textContent = `${block.max}${unitStr}`;
      bounds.appendChild(minSpan);
      bounds.appendChild(maxSpan);
      card.appendChild(bounds);

      let hintEl = null;
      if (block.hint) {
        hintEl = document.createElement('div');
        hintEl.className = 'd-control-hint';
        card.appendChild(hintEl);
      }
      wrapper.appendChild(card);

      ctx.updaters.push(() => {
        const raw = Number(ctx.state[block.bind]);
        const clamped = Number.isFinite(raw) ? Math.min(block.max, Math.max(block.min, raw)) : block.min;
        if (String(input.value) !== String(clamped)) {
          input.value = String(clamped);
        }
        const pct = block.max > block.min ? ((clamped - block.min) / (block.max - block.min)) * 100 : 0;
        input.style.setProperty('--slider-pct', `${pct.toFixed(2)}%`);
        const isAtDefault = clamped === defaultVal;
        defaultTick.classList.toggle('is-at-default', isAtDefault);
        resetDot.hidden = isAtDefault;
        if (valBadge && !isEditingValue) {
          valBadge.textContent = `${clamped}${unitStr}`;
        }
        if (hintEl) {
          hintEl.textContent = evalCardTemplate(block.hint, ctx.state);
        }
      });
      break;
    }

    case 'toggle': {
      const row = document.createElement('div');
      row.className = 'd-toggle-row';
      const initBool = Boolean(ctx.initialState[block.bind]);

      const textWrap = document.createElement('div');
      textWrap.className = 'd-toggle-text';
      const labelGroup = document.createElement('span');
      labelGroup.className = 'd-label-group';
      const labelEl = document.createElement('span');
      labelEl.className = 'd-control-label';
      labelEl.textContent = block.label;
      const resetDot = createResetDotButton(block.label, () => ctx.resetKey(block.bind));
      labelGroup.appendChild(labelEl);
      labelGroup.appendChild(resetDot);
      textWrap.appendChild(labelGroup);

      let hintEl = null;
      if (block.hint) {
        hintEl = document.createElement('span');
        hintEl.className = 'd-control-hint';
        textWrap.appendChild(hintEl);
      }

      const sw = document.createElement('button');
      sw.type = 'button';
      sw.className = 'd-switch';
      sw.setAttribute('role', 'switch');
      sw.setAttribute('aria-label', block.label);

      const toggleVal = () => {
        ctx.setState(block.bind, !Boolean(ctx.state[block.bind]), { animateMetric: true });
      };
      sw.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleVal();
      });
      row.addEventListener('click', () => {
        toggleVal();
        sw.focus();
      });

      row.appendChild(textWrap);
      row.appendChild(sw);
      wrapper.appendChild(row);

      ctx.updaters.push(() => {
        const checked = Boolean(ctx.state[block.bind]);
        sw.setAttribute('aria-checked', checked ? 'true' : 'false');
        resetDot.hidden = checked === initBool;
        if (hintEl) hintEl.textContent = evalCardTemplate(block.hint, ctx.state);
      });
      break;
    }

    case 'segmented': {
      const field = document.createElement('div');
      field.className = 'd-seg-field';
      const options = Array.isArray(block.options) ? block.options : [];
      const initSegVal = String(ctx.initialState[block.bind] ?? options[0]?.value ?? '');

      const segHead = document.createElement('div');
      segHead.className = 'd-seg-head';
      const labelGroup = document.createElement('span');
      labelGroup.className = 'd-label-group';
      if (block.label) {
        const labelEl = document.createElement('span');
        labelEl.className = 'd-control-label';
        labelEl.textContent = block.label;
        labelGroup.appendChild(labelEl);
      }
      const resetDot = createResetDotButton(block.label || '选项', () => ctx.resetKey(block.bind));
      labelGroup.appendChild(resetDot);
      segHead.appendChild(labelGroup);
      if (!block.label) segHead.hidden = true;
      field.appendChild(segHead);

      const track = document.createElement('div');
      track.className = 'd-seg-track full-width';
      track.setAttribute('role', 'radiogroup');
      if (block.label) track.setAttribute('aria-label', block.label);

      const indicator = document.createElement('span');
      indicator.className = 'd-seg-indicator';
      indicator.setAttribute('aria-hidden', 'true');
      track.appendChild(indicator);

      const btns = [];

      const activateIdx = (idx) => {
        const opt = options[idx];
        if (!opt) return;
        if (String(ctx.state[block.bind]) === opt.value) return;
        ctx.setState(block.bind, opt.value, { animateMetric: true });
      };

      for (let i = 0; i < options.length; i += 1) {
        const opt = options[i];
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'd-seg-btn';
        btn.setAttribute('role', 'radio');
        btn.textContent = opt.label;
        btn.addEventListener('click', () => activateIdx(i));
        track.appendChild(btn);
        btns.push(btn);
      }

      attachSegmentedKeyboardNav(track, () => btns, activateIdx);
      field.appendChild(track);
      wrapper.appendChild(field);

      const syncSeg = (immediate = false) => {
        const curVal = String(ctx.state[block.bind] ?? options[0]?.value ?? '');
        const isDirty = curVal !== initSegVal;
        resetDot.hidden = !isDirty;
        if (!block.label) segHead.hidden = !isDirty;
        let activeBtn = btns[0] || null;
        for (let i = 0; i < options.length; i += 1) {
          const isActive = options[i].value === curVal;
          btns[i].classList.toggle('active', isActive);
          btns[i].setAttribute('aria-checked', isActive ? 'true' : 'false');
          btns[i].tabIndex = isActive ? 0 : -1;
          if (isActive) activeBtn = btns[i];
        }
        positionCardIndicator(track, indicator, activeBtn, immediate);
      };

      ctx.indicatorSyncers.push((immediate) => syncSeg(immediate));
      ctx.updaters.push(() => syncSeg(false));
      break;
    }

    case 'checklist': {
      const box = document.createElement('div');
      box.className = 'd-checklist';
      const items = Array.isArray(block.items) ? block.items : [];
      const listId = block.id || `cl_${ctx.nextUid()}`;
      const checkedMap = ctx.ensureChecklistState(listId, items);

      const head = document.createElement('div');
      head.className = 'd-checklist-head';
      const titleEl = document.createElement('span');
      titleEl.className = 'd-checklist-title';
      titleEl.textContent = block.label || '待办清单';
      const rightGroup = document.createElement('span');
      rightGroup.className = 'd-checklist-right';
      const resetDot = createResetDotButton(block.label || '待办清单', () => ctx.resetChecklist(listId, block.bind));
      const countEl = document.createElement('span');
      countEl.className = 'd-checklist-count';
      rightGroup.appendChild(resetDot);
      rightGroup.appendChild(countEl);
      head.appendChild(titleEl);
      head.appendChild(rightGroup);
      box.appendChild(head);

      const progTrack = document.createElement('div');
      progTrack.className = 'd-checklist-progress';
      const progFill = document.createElement('div');
      progFill.className = 'd-checklist-progress-fill';
      progTrack.appendChild(progFill);
      box.appendChild(progTrack);

      const listEl = document.createElement('div');
      listEl.className = 'd-checklist-items';

      const rows = items.map((item) => {
        const rowBtn = document.createElement('button');
        rowBtn.type = 'button';
        rowBtn.className = 'd-check-row';
        rowBtn.setAttribute('role', 'checkbox');
        rowBtn.dataset.itemId = item.id;

        const checkBox = document.createElement('span');
        checkBox.className = 'd-check-box';
        const mark = document.createElement('span');
        mark.className = 'd-check-mark ui-icon';
        mark.dataset.icon = 'check';
        mark.setAttribute('aria-hidden', 'true');
        checkBox.appendChild(mark);

        const content = document.createElement('span');
        content.className = 'd-check-content';
        const labelEl = document.createElement('span');
        labelEl.className = 'd-check-label';
        content.appendChild(labelEl);

        let noteEl = null;
        if (item.note) {
          noteEl = document.createElement('span');
          noteEl.className = 'd-check-note';
          content.appendChild(noteEl);
        }

        rowBtn.appendChild(checkBox);
        rowBtn.appendChild(content);
        rowBtn.addEventListener('click', () => {
          const nextChecked = !Boolean(checkedMap.get(item.id));
          checkedMap.set(item.id, nextChecked);
          let doneCount = 0;
          for (const it of items) {
            if (checkedMap.get(it.id)) doneCount += 1;
          }
          if (block.bind) {
            ctx.setState(block.bind, doneCount, { animateMetric: true });
          } else {
            ctx.syncAll({ animateMetric: true });
          }
        });

        listEl.appendChild(rowBtn);
        return { item, rowBtn, labelEl, noteEl };
      });

      box.appendChild(listEl);
      wrapper.appendChild(box);

      ctx.updaters.push(() => {
        if (block.label) titleEl.textContent = evalCardTemplate(block.label, ctx.state);
        let doneCount = 0;
        for (const r of rows) {
          const checked = Boolean(checkedMap.get(r.item.id));
          if (checked) doneCount += 1;
          r.rowBtn.setAttribute('aria-checked', checked ? 'true' : 'false');
          r.labelEl.textContent = evalCardTemplate(r.item.label, ctx.state);
          if (r.noteEl) r.noteEl.textContent = evalCardTemplate(r.item.note, ctx.state);
        }
        resetDot.hidden = !ctx.isChecklistModified(listId);
        countEl.textContent = `${doneCount} / ${items.length}`;
        const pct = items.length > 0 ? (doneCount / items.length) * 100 : 0;
        progFill.style.width = `${pct.toFixed(1)}%`;
      });
      break;
    }

    case 'timeline': {
      const box = document.createElement('div');
      box.className = 'd-timeline';
      let headEl = null;
      if (block.label) {
        headEl = document.createElement('div');
        headEl.className = 'd-timeline-head';
        box.appendChild(headEl);
      }
      const list = document.createElement('div');
      list.className = 'd-timeline-list';

      const rows = (block.items || []).map((item) => {
        const itemEl = document.createElement('div');
        itemEl.className = 'd-tl-item';
        itemEl.dataset.status = normalizeTimelineStatus(item.status);

        const rail = document.createElement('div');
        rail.className = 'd-tl-rail';
        const dot = document.createElement('span');
        dot.className = 'd-tl-dot';
        const mark = document.createElement('span');
        mark.className = 'd-tl-dot-mark ui-icon';
        mark.dataset.icon = 'check';
        mark.setAttribute('aria-hidden', 'true');
        dot.appendChild(mark);
        const line = document.createElement('span');
        line.className = 'd-tl-line';
        line.setAttribute('aria-hidden', 'true');
        rail.appendChild(dot);
        rail.appendChild(line);

        const body = document.createElement('div');
        body.className = 'd-tl-body';
        const top = document.createElement('div');
        top.className = 'd-tl-top';
        const labelEl = document.createElement('span');
        labelEl.className = 'd-tl-label';
        top.appendChild(labelEl);

        let timeEl = null;
        if (item.time) {
          timeEl = document.createElement('span');
          timeEl.className = 'd-tl-time';
          top.appendChild(timeEl);
        }
        body.appendChild(top);

        let detailEl = null;
        if (item.detail) {
          detailEl = document.createElement('div');
          detailEl.className = 'd-tl-detail';
          body.appendChild(detailEl);
        }

        itemEl.appendChild(rail);
        itemEl.appendChild(body);
        list.appendChild(itemEl);
        return { item, itemEl, labelEl, timeEl, detailEl, lastDetail: null };
      });

      box.appendChild(list);
      wrapper.appendChild(box);

      ctx.updaters.push(() => {
        if (headEl) headEl.textContent = evalCardTemplate(block.label, ctx.state);
        for (const r of rows) {
          const nextStatus = normalizeTimelineStatus(evalCardTemplate(r.item.status, ctx.state));
          r.itemEl.dataset.status = nextStatus;
          r.labelEl.textContent = evalCardTemplate(r.item.label, ctx.state);
          if (r.timeEl) r.timeEl.textContent = evalCardTemplate(r.item.time, ctx.state);
          if (r.detailEl) {
            const nextDetail = evalCardTemplate(r.item.detail, ctx.state);
            if (nextDetail !== r.lastDetail) {
              r.lastDetail = nextDetail;
              renderInlineMarkdown(r.detailEl, nextDetail, ctx.onOpenLink);
            }
          }
        }
      });
      break;
    }

    default:
      break;
  }

  return wrapper;
}
