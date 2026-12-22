import { validateConditionExpression, validateTemplateExpressions } from './card-expr.mjs';

export const MAX_CARD_BLOCKS = 24;
export const MAX_CARD_DEPTH = 3;
export const MAX_STATE_KEYS = 32;
export const MAX_ACTIONS = 3;
export const MAX_TABLE_COLUMNS = 8;
export const MAX_TABLE_ROWS = 40;
export const MAX_BAR_ITEMS = 12;
export const MAX_TAB_ITEMS = 6;
export const MAX_SEGMENTED_OPTIONS = 6;
export const MAX_CHECKLIST_ITEMS = 24;
export const MAX_TIMELINE_ITEMS = 16;

export const ALLOWED_TONES = Object.freeze(['neutral', 'info', 'success', 'warning', 'danger']);
export const ALLOWED_TIMELINE_STATUSES = Object.freeze(['done', 'active', 'pending', 'warning', 'danger']);
export const ALLOWED_BLOCK_TYPES = Object.freeze([
  'grid',
  'tabs',
  'callout',
  'markdown',
  'metric',
  'table',
  'bar',
  'slider',
  'toggle',
  'segmented',
  'checklist',
  'timeline',
]);
export const ALLOWED_ACTION_TYPES = Object.freeze(['copy', 'send', 'reset']);

const TONE_SET = new Set(ALLOWED_TONES);
const BLOCK_TYPE_SET = new Set(ALLOWED_BLOCK_TYPES);
const ACTION_TYPE_SET = new Set(ALLOWED_ACTION_TYPES);
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,47}$/;
const RESERVED_STATE_KEYS = new Set([
  '__proto__',
  'prototype',
  'constructor',
  'true',
  'false',
  'null',
]);

function trimString(value, maxLen = 2000) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim().slice(0, maxLen);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function normalizeTone(raw, fallback = 'neutral') {
  if (typeof raw !== 'string') return fallback;
  const lowered = raw.trim().toLowerCase();
  return TONE_SET.has(lowered) ? lowered : fallback;
}

function normalizeBindKey(raw, label, issues) {
  const key = typeof raw === 'string' ? raw.trim() : '';
  if (!key) {
    issues.push(`${label}: 缺少必填字段 bind`);
    return '';
  }
  if (!IDENT_RE.test(key) || RESERVED_STATE_KEYS.has(key)) {
    issues.push(`${label}.bind ("${key}") 不是合法的状态标识符（仅允许字母/数字/下划线且以字母或下划线开头）`);
    return '';
  }
  return key;
}

function checkTemplate(str, label, issues) {
  if (!str) return;
  const res = validateTemplateExpressions(str);
  if (!res.ok) {
    issues.push(`${label} 公式语法错误：${res.error}`);
  }
}

function checkCondition(raw, label, issues) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') {
    issues.push(`${label}.when 必须是字符串表达式`);
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const res = validateConditionExpression(trimmed);
  if (!res.ok) {
    issues.push(`${label}.when 条件表达式错误：${res.error}`);
    return undefined;
  }
  return trimmed;
}

function normalizeStateMap(rawState, issues) {
  const out = {};
  if (rawState === undefined || rawState === null) return out;
  if (typeof rawState !== 'object' || Array.isArray(rawState)) {
    issues.push('state 必须是键值对象');
    return out;
  }
  const entries = Object.entries(rawState);
  if (entries.length > MAX_STATE_KEYS) {
    issues.push(`state 键数量超过上限 ${MAX_STATE_KEYS}`);
  }
  for (const [key, val] of entries.slice(0, MAX_STATE_KEYS)) {
    if (!IDENT_RE.test(key) || RESERVED_STATE_KEYS.has(key)) {
      issues.push(`state 键名 "${key}" 不合法`);
      continue;
    }
    if (typeof val === 'number') {
      if (!Number.isFinite(val)) {
        issues.push(`state.${key} 必须是有限数字`);
        continue;
      }
      out[key] = val;
    } else if (typeof val === 'boolean') {
      out[key] = val;
    } else if (typeof val === 'string') {
      out[key] = val.slice(0, 200);
    } else {
      issues.push(`state.${key} 仅支持数字、布尔值或字符串`);
    }
  }
  return out;
}

function normalizeBadge(rawBadge, issues) {
  if (rawBadge === undefined || rawBadge === null) return null;
  if (typeof rawBadge === 'string') {
    const label = trimString(rawBadge, 40);
    return label ? { label, tone: 'info' } : null;
  }
  if (typeof rawBadge !== 'object' || Array.isArray(rawBadge)) {
    issues.push('badge 必须是对象（包含 label 与可选 tone）');
    return null;
  }
  const label = trimString(rawBadge.label ?? rawBadge.text, 40);
  if (!label) {
    issues.push('badge.label 不能为空');
    return null;
  }
  return { label, tone: normalizeTone(rawBadge.tone, 'info') };
}

function normalizeActions(rawActions, issues) {
  if (rawActions === undefined || rawActions === null) return [];
  if (!Array.isArray(rawActions)) {
    issues.push('actions 必须是数组');
    return [];
  }
  if (rawActions.length > MAX_ACTIONS) {
    issues.push(`actions 最多支持 ${MAX_ACTIONS} 个按钮`);
  }
  const out = [];
  for (let i = 0; i < Math.min(rawActions.length, MAX_ACTIONS); i += 1) {
    const raw = rawActions[i];
    const labelPath = `actions[${i}]`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      issues.push(`${labelPath} 必须是对象`);
      continue;
    }
    const type = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : '';
    if (!ACTION_TYPE_SET.has(type)) {
      issues.push(`${labelPath}.type 必须是 copy、send 或 reset 之一`);
      continue;
    }
    const defaultLabel = type === 'copy' ? '复制结果' : type === 'send' ? '发送到对话' : '恢复默认';
    const label = trimString(raw.label, 40) || defaultLabel;
    const rawTpl = typeof raw.template === 'string' ? raw.template : typeof raw.text === 'string' ? raw.text : '';
    const template = rawTpl.slice(0, 4000);
    if (template) {
      checkTemplate(template, `${labelPath}.template`, issues);
    }
    const isPrimary =
      raw.primary === true || (typeof raw.tone === 'string' && raw.tone.trim().toLowerCase() === 'primary');
    out.push({
      type,
      label,
      ...(template ? { template } : {}),
      ...(isPrimary ? { primary: true } : {}),
    });
  }
  return out;
}

function coerceScalarOrExprString(raw, fallback = '') {
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  if (typeof raw === 'boolean') return raw ? 'true' : 'false';
  if (typeof raw === 'string') return raw.trim();
  return fallback;
}

function normalizeBlocks(rawBlocks, ctx, depth, pathPrefix) {
  if (!Array.isArray(rawBlocks) || rawBlocks.length === 0) {
    ctx.issues.push(`${pathPrefix} 必须是非空数组`);
    return [];
  }
  if (depth > MAX_CARD_DEPTH) {
    ctx.issues.push(`${pathPrefix} 嵌套深度超过上限 ${MAX_CARD_DEPTH}`);
    return [];
  }

  const out = [];
  for (let i = 0; i < rawBlocks.length; i += 1) {
    const raw = rawBlocks[i];
    const loc = `${pathPrefix}[${i}]`;
    ctx.blockCount += 1;
    if (ctx.blockCount > MAX_CARD_BLOCKS) {
      if (!ctx.blockLimitReported) {
        ctx.issues.push(`卡片积木总数超过上限 ${MAX_CARD_BLOCKS}`);
        ctx.blockLimitReported = true;
      }
      break;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      ctx.issues.push(`${loc} 必须是对象`);
      continue;
    }
    const type = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : '';
    if (!BLOCK_TYPE_SET.has(type)) {
      ctx.issues.push(`${loc}.type ("${type}") 无效，可选：${ALLOWED_BLOCK_TYPES.join(', ')}`);
      continue;
    }
    const when = checkCondition(raw.when, loc, ctx.issues);
    const base = when ? { type, when } : { type };

    if (type === 'grid') {
      const rawCols = raw.gridColumns !== undefined ? raw.gridColumns : raw.columns;
      const cols = rawCols === 3 ? 3 : 2;
      if (rawCols !== undefined && rawCols !== 2 && rawCols !== 3) {
        ctx.issues.push(`${loc}.gridColumns 仅支持 2 或 3`);
      }
      const children = normalizeBlocks(raw.blocks, ctx, depth + 1, `${loc}.blocks`);
      out.push({ ...base, columns: cols, blocks: children });
      continue;
    }

    if (type === 'tabs') {
      let bind = '';
      if (raw.bind !== undefined && raw.bind !== null && raw.bind !== '') {
        bind = normalizeBindKey(raw.bind, loc, ctx.issues);
      }
      const rawTabItems = Array.isArray(raw.tabs) ? raw.tabs : raw.items;
      if (!Array.isArray(rawTabItems) || rawTabItems.length < 2) {
        ctx.issues.push(`${loc}.tabs 至少需要 2 个标签页`);
        continue;
      }
      if (rawTabItems.length > MAX_TAB_ITEMS) {
        ctx.issues.push(`${loc}.tabs 最多支持 ${MAX_TAB_ITEMS} 个标签页`);
      }
      const tabItems = [];
      const seenValues = new Set();
      for (let t = 0; t < Math.min(rawTabItems.length, MAX_TAB_ITEMS); t += 1) {
        const item = rawTabItems[t];
        const tabLoc = `${loc}.tabs[${t}]`;
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          ctx.issues.push(`${tabLoc} 必须是对象`);
          continue;
        }
        const label = trimString(item.label, 48);
        if (!label) {
          ctx.issues.push(`${tabLoc}.label 不能为空`);
          continue;
        }
        let value = trimString(item.value, 48) || `tab_${t + 1}`;
        while (seenValues.has(value)) value = `${value}_${t + 1}`;
        seenValues.add(value);
        const childBlocks = normalizeBlocks(item.blocks, ctx, depth + 1, `${tabLoc}.blocks`);
        tabItems.push({ value, label, blocks: childBlocks });
      }
      if (tabItems.length < 2) {
        ctx.issues.push(`${loc}.tabs 有效标签页不足 2 个`);
        continue;
      }
      if (bind && !Object.hasOwn(ctx.state, bind)) {
        ctx.state[bind] = tabItems[0].value;
      }
      out.push({
        ...base,
        ...(bind ? { bind } : {}),
        items: tabItems,
      });
      continue;
    }

    if (type === 'callout') {
      const text = trimString(raw.text, 2000);
      if (!text) {
        ctx.issues.push(`${loc}.text 不能为空`);
        continue;
      }
      checkTemplate(text, `${loc}.text`, ctx.issues);
      const title = trimString(raw.title, 100);
      if (title) checkTemplate(title, `${loc}.title`, ctx.issues);
      out.push({
        ...base,
        tone: normalizeTone(raw.tone, 'info'),
        ...(title ? { title } : {}),
        text,
      });
      continue;
    }

    if (type === 'markdown') {
      const text = trimString(raw.text, 6000);
      if (!text) {
        ctx.issues.push(`${loc}.text 不能为空`);
        continue;
      }
      checkTemplate(text, `${loc}.text`, ctx.issues);
      out.push({ ...base, text });
      continue;
    }

    if (type === 'metric') {
      const label = trimString(raw.label, 80);
      if (!label) {
        ctx.issues.push(`${loc}.label 不能为空`);
        continue;
      }
      const value = coerceScalarOrExprString(raw.value);
      if (!value) {
        ctx.issues.push(`${loc}.value 不能为空`);
        continue;
      }
      checkTemplate(label, `${loc}.label`, ctx.issues);
      checkTemplate(value, `${loc}.value`, ctx.issues);
      const unit = trimString(raw.unit, 24);
      const delta = trimString(raw.delta, 60);
      const hint = trimString(raw.hint, 160);
      const progress = coerceScalarOrExprString(raw.progress, '');
      if (unit) checkTemplate(unit, `${loc}.unit`, ctx.issues);
      if (delta) checkTemplate(delta, `${loc}.delta`, ctx.issues);
      if (hint) checkTemplate(hint, `${loc}.hint`, ctx.issues);
      if (progress) checkTemplate(progress, `${loc}.progress`, ctx.issues);
      out.push({
        ...base,
        label,
        value,
        ...(unit ? { unit } : {}),
        ...(delta ? { delta } : {}),
        ...(hint ? { hint } : {}),
        ...(progress ? { progress } : {}),
        tone: normalizeTone(raw.tone, 'neutral'),
      });
      continue;
    }

    if (type === 'table') {
      if (!Array.isArray(raw.columns) || raw.columns.length < 2) {
        ctx.issues.push(`${loc}.columns 至少需要 2 列`);
        continue;
      }
      if (raw.columns.length > MAX_TABLE_COLUMNS) {
        ctx.issues.push(`${loc}.columns 最多支持 ${MAX_TABLE_COLUMNS} 列`);
      }
      const columns = raw.columns
        .slice(0, MAX_TABLE_COLUMNS)
        .map((col, idx) => {
          const text = typeof col === 'object' && col !== null ? trimString(col.label, 60) : trimString(col, 60);
          if (!text) ctx.issues.push(`${loc}.columns[${idx}] 不能为空`);
          checkTemplate(text, `${loc}.columns[${idx}]`, ctx.issues);
          return text;
        });
      if (!Array.isArray(raw.rows) || raw.rows.length === 0) {
        ctx.issues.push(`${loc}.rows 至少需要 1 行数据`);
        continue;
      }
      if (raw.rows.length > MAX_TABLE_ROWS) {
        ctx.issues.push(`${loc}.rows 最多支持 ${MAX_TABLE_ROWS} 行`);
      }
      const rows = [];
      for (let r = 0; r < Math.min(raw.rows.length, MAX_TABLE_ROWS); r += 1) {
        const rawRow = raw.rows[r];
        if (!Array.isArray(rawRow)) {
          ctx.issues.push(`${loc}.rows[${r}] 必须是单元格数组`);
          continue;
        }
        const cells = [];
        for (let c = 0; c < columns.length; c += 1) {
          const cell = coerceScalarOrExprString(rawRow[c], '');
          checkTemplate(cell, `${loc}.rows[${r}][${c}]`, ctx.issues);
          cells.push(cell);
        }
        rows.push(cells);
      }
      let highlightColumn = null;
      if (raw.highlightColumn !== undefined && raw.highlightColumn !== null) {
        if (
          Number.isInteger(raw.highlightColumn) &&
          raw.highlightColumn >= 0 &&
          raw.highlightColumn < columns.length
        ) {
          highlightColumn = raw.highlightColumn;
        } else {
          ctx.issues.push(`${loc}.highlightColumn 超出列范围 (0..${columns.length - 1})`);
        }
      }
      const caption = trimString(raw.caption, 140);
      if (caption) checkTemplate(caption, `${loc}.caption`, ctx.issues);
      out.push({
        ...base,
        columns,
        rows,
        ...(highlightColumn !== null ? { highlightColumn } : {}),
        ...(caption ? { caption } : {}),
        sortable: raw.sortable !== false,
      });
      continue;
    }

    if (type === 'bar') {
      if (!Array.isArray(raw.items) || raw.items.length === 0) {
        ctx.issues.push(`${loc}.items 至少需要 1 项`);
        continue;
      }
      if (raw.items.length > MAX_BAR_ITEMS) {
        ctx.issues.push(`${loc}.items 最多支持 ${MAX_BAR_ITEMS} 项`);
      }
      const label = trimString(raw.label, 80);
      if (label) checkTemplate(label, `${loc}.label`, ctx.issues);
      const unit = trimString(raw.unit, 24);
      const rawMax = raw.maxExpr !== undefined && raw.maxExpr !== null && raw.maxExpr !== ''
        ? raw.maxExpr
        : raw.max;
      const maxStr = coerceScalarOrExprString(rawMax, '');
      if (maxStr) checkTemplate(maxStr, `${loc}.max`, ctx.issues);
      const items = [];
      for (let b = 0; b < Math.min(raw.items.length, MAX_BAR_ITEMS); b += 1) {
        const rawItem = raw.items[b];
        const bLoc = `${loc}.items[${b}]`;
        if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
          ctx.issues.push(`${bLoc} 必须是对象`);
          continue;
        }
        const itemLabel = trimString(rawItem.label, 80);
        if (!itemLabel) {
          ctx.issues.push(`${bLoc}.label 不能为空`);
          continue;
        }
        const value = coerceScalarOrExprString(rawItem.value);
        if (!value) {
          ctx.issues.push(`${bLoc}.value 不能为空`);
          continue;
        }
        checkTemplate(itemLabel, `${bLoc}.label`, ctx.issues);
        checkTemplate(value, `${bLoc}.value`, ctx.issues);
        const display = trimString(rawItem.display, 60);
        if (display) checkTemplate(display, `${bLoc}.display`, ctx.issues);
        items.push({
          label: itemLabel,
          value,
          ...(display ? { display } : {}),
          tone: normalizeTone(rawItem.tone, 'info'),
        });
      }
      if (items.length === 0) {
        ctx.issues.push(`${loc}.items 没有有效条形项`);
        continue;
      }
      out.push({
        ...base,
        ...(label ? { label } : {}),
        ...(unit ? { unit } : {}),
        ...(maxStr ? { max: maxStr } : {}),
        items,
      });
      continue;
    }

    if (type === 'slider') {
      const bind = normalizeBindKey(raw.bind, loc, ctx.issues);
      const label = trimString(raw.label, 80);
      if (!label) ctx.issues.push(`${loc}.label 不能为空`);
      const min = typeof raw.min === 'number' && Number.isFinite(raw.min) ? raw.min : 0;
      const max = typeof raw.max === 'number' && Number.isFinite(raw.max) ? raw.max : 100;
      const step = typeof raw.step === 'number' && Number.isFinite(raw.step) && raw.step > 0 ? raw.step : 1;
      if (min >= max) {
        ctx.issues.push(`${loc}: min (${min}) 必须小于 max (${max})`);
        continue;
      }
      if (!bind || !label) continue;
      if (!Object.hasOwn(ctx.state, bind) || typeof ctx.state[bind] !== 'number') {
        ctx.state[bind] = min;
      } else {
        ctx.state[bind] = Math.min(max, Math.max(min, ctx.state[bind]));
      }
      const unit = trimString(raw.unit, 24);
      const hint = trimString(raw.hint, 160);
      if (hint) checkTemplate(hint, `${loc}.hint`, ctx.issues);
      out.push({
        ...base,
        bind,
        label,
        min,
        max,
        step,
        ...(unit ? { unit } : {}),
        showValue: raw.showValue !== false,
        ...(hint ? { hint } : {}),
      });
      continue;
    }

    if (type === 'toggle') {
      const bind = normalizeBindKey(raw.bind, loc, ctx.issues);
      const label = trimString(raw.label, 80);
      if (!label) ctx.issues.push(`${loc}.label 不能为空`);
      if (!bind || !label) continue;
      if (!Object.hasOwn(ctx.state, bind) || typeof ctx.state[bind] !== 'boolean') {
        ctx.state[bind] = Boolean(ctx.state[bind]);
      }
      const hint = trimString(raw.hint, 160);
      if (hint) checkTemplate(hint, `${loc}.hint`, ctx.issues);
      out.push({
        ...base,
        bind,
        label,
        ...(hint ? { hint } : {}),
      });
      continue;
    }

    if (type === 'segmented') {
      const bind = normalizeBindKey(raw.bind, loc, ctx.issues);
      const label = trimString(raw.label, 80);
      if (!Array.isArray(raw.options) || raw.options.length < 2) {
        ctx.issues.push(`${loc}.options 至少需要 2 个选项`);
        continue;
      }
      if (raw.options.length > MAX_SEGMENTED_OPTIONS) {
        ctx.issues.push(`${loc}.options 最多支持 ${MAX_SEGMENTED_OPTIONS} 个选项`);
      }
      const options = [];
      const seenValues = new Set();
      for (let o = 0; o < Math.min(raw.options.length, MAX_SEGMENTED_OPTIONS); o += 1) {
        const opt = raw.options[o];
        const oLoc = `${loc}.options[${o}]`;
        if (!opt || typeof opt !== 'object' || Array.isArray(opt)) {
          ctx.issues.push(`${oLoc} 必须是对象`);
          continue;
        }
        const optLabel = trimString(opt.label, 48);
        if (!optLabel) {
          ctx.issues.push(`${oLoc}.label 不能为空`);
          continue;
        }
        const optVal = trimString(opt.value, 48) || optLabel;
        if (seenValues.has(optVal)) continue;
        seenValues.add(optVal);
        options.push({ value: optVal, label: optLabel });
      }
      if (!bind || options.length < 2) {
        if (options.length < 2) ctx.issues.push(`${loc}.options 有效选项不足 2 个`);
        continue;
      }
      if (!Object.hasOwn(ctx.state, bind) || !seenValues.has(String(ctx.state[bind]))) {
        ctx.state[bind] = options[0].value;
      } else {
        ctx.state[bind] = String(ctx.state[bind]);
      }
      out.push({
        ...base,
        bind,
        ...(label ? { label } : {}),
        options,
      });
      continue;
    }

    if (type === 'checklist') {
      if (!Array.isArray(raw.items) || raw.items.length === 0) {
        ctx.issues.push(`${loc}.items 至少需要 1 个待办项`);
        continue;
      }
      if (raw.items.length > MAX_CHECKLIST_ITEMS) {
        ctx.issues.push(`${loc}.items 最多支持 ${MAX_CHECKLIST_ITEMS} 项`);
      }
      let bind = '';
      if (raw.bind !== undefined && raw.bind !== null && raw.bind !== '') {
        bind = normalizeBindKey(raw.bind, loc, ctx.issues);
      }
      const label = trimString(raw.label, 80);
      if (label) checkTemplate(label, `${loc}.label`, ctx.issues);
      const listId = trimString(raw.id, 48) || `cl_${ctx.checklistCount + 1}`;
      ctx.checklistCount += 1;
      const items = [];
      const seenIds = new Set();
      let checkedCount = 0;
      for (let c = 0; c < Math.min(raw.items.length, MAX_CHECKLIST_ITEMS); c += 1) {
        const item = raw.items[c];
        const cLoc = `${loc}.items[${c}]`;
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          ctx.issues.push(`${cLoc} 必须是对象`);
          continue;
        }
        const itemLabel = trimString(item.label, 200);
        if (!itemLabel) {
          ctx.issues.push(`${cLoc}.label 不能为空`);
          continue;
        }
        checkTemplate(itemLabel, `${cLoc}.label`, ctx.issues);
        const note = trimString(item.note, 200);
        if (note) checkTemplate(note, `${cLoc}.note`, ctx.issues);
        let id = trimString(item.id, 48) || `${listId}_${c + 1}`;
        while (seenIds.has(id)) id = `${id}_${c + 1}`;
        seenIds.add(id);
        const checked = Boolean(item.checked);
        if (checked) checkedCount += 1;
        items.push({
          id,
          label: itemLabel,
          checked,
          ...(note ? { note } : {}),
        });
      }
      if (items.length === 0) {
        ctx.issues.push(`${loc}.items 没有有效待办项`);
        continue;
      }
      if (bind) {
        ctx.state[bind] = checkedCount;
      }
      out.push({
        ...base,
        id: listId,
        ...(bind ? { bind } : {}),
        ...(label ? { label } : {}),
        items,
      });
      continue;
    }

    if (type === 'timeline') {
      if (!Array.isArray(raw.items) || raw.items.length === 0) {
        ctx.issues.push(`${loc}.items 至少需要 1 个时间线节点`);
        continue;
      }
      if (raw.items.length > MAX_TIMELINE_ITEMS) {
        ctx.issues.push(`${loc}.items 最多支持 ${MAX_TIMELINE_ITEMS} 个节点`);
      }
      const label = trimString(raw.label, 80);
      if (label) checkTemplate(label, `${loc}.label`, ctx.issues);
      const items = [];
      for (let t = 0; t < Math.min(raw.items.length, MAX_TIMELINE_ITEMS); t += 1) {
        const rawItem = raw.items[t];
        const tLoc = `${loc}.items[${t}]`;
        if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
          ctx.issues.push(`${tLoc} 必须是对象`);
          continue;
        }
        const itemLabel = trimString(rawItem.label, 120);
        if (!itemLabel) {
          ctx.issues.push(`${tLoc}.label 不能为空`);
          continue;
        }
        checkTemplate(itemLabel, `${tLoc}.label`, ctx.issues);
        const detail = trimString(rawItem.detail, 300);
        if (detail) checkTemplate(detail, `${tLoc}.detail`, ctx.issues);
        const time = trimString(rawItem.time, 48);
        if (time) checkTemplate(time, `${tLoc}.time`, ctx.issues);
        const rawStatus = trimString(rawItem.status, 120) || 'pending';
        if (rawStatus.includes('{{')) {
          checkTemplate(rawStatus, `${tLoc}.status`, ctx.issues);
        }
        const status = rawStatus.includes('{{')
          ? rawStatus
          : ALLOWED_TIMELINE_STATUSES.includes(rawStatus.toLowerCase())
            ? rawStatus.toLowerCase()
            : 'pending';
        items.push({
          label: itemLabel,
          status,
          ...(detail ? { detail } : {}),
          ...(time ? { time } : {}),
        });
      }
      if (items.length === 0) {
        ctx.issues.push(`${loc}.items 没有有效时间线节点`);
        continue;
      }
      out.push({
        ...base,
        ...(label ? { label } : {}),
        items,
      });
    }
  }
  return out;
}

export function normalizeDeclarativeCardInput(args) {
  const issues = [];
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, issues: ['参数必须是对象'] };
  }

  const title = trimString(args.title, 120);
  if (!title) {
    issues.push('title 不能为空');
  } else {
    checkTemplate(title, 'title', issues);
  }

  const subtitle = trimString(args.subtitle, 300);
  if (subtitle) checkTemplate(subtitle, 'subtitle', issues);

  const badge = normalizeBadge(args.badge, issues);
  const state = normalizeStateMap(args.state, issues);
  const actions = normalizeActions(args.actions, issues);

  const ctx = {
    issues,
    state,
    blockCount: 0,
    blockLimitReported: false,
    checklistCount: 0,
  };
  const blocks = normalizeBlocks(args.blocks, ctx, 1, 'blocks');

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  return {
    ok: true,
    card: {
      title,
      ...(subtitle ? { subtitle } : {}),
      ...(badge ? { badge } : {}),
      state,
      blocks,
      actions,
    },
    blockCount: ctx.blockCount,
  };
}
