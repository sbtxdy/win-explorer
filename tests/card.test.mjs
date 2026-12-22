import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateExpression,
  parseExpression,
  renderTemplate,
  validateConditionExpression,
  validateTemplateExpressions,
} from '../server/card-expr.mjs';
import { MAX_CARD_BLOCKS, normalizeDeclarativeCardInput } from '../server/card.mjs';
import { createToolHandler } from '../server/tools/index.mjs';
import { createPageSandbox, validateToolCallAgainstSchema } from './helpers/dom-sandbox.mjs';
import { answerInitialize, emitToolResult, emitToolResultParams, flush, getTarget, reply } from './helpers/ui-host.mjs';

const callTool = createToolHandler({});

test('card-expr evaluates arithmetic, comparisons, ternary, logical ops, precision, and helpers safely', () => {
  const scope = { count: 7, price: 75, discount: true, tier: 'pro', done: 3, total: 4 };

  assert.equal(evaluateExpression('count * price', scope), 525);
  assert.equal(evaluateExpression('0.1 + 0.2', scope), 0.3);
  assert.equal(evaluateExpression('10 / 0', scope), 0);
  assert.equal(evaluateExpression('10 % 0', scope), 0);
  assert.equal(evaluateExpression('discount ? count * price * 0.8 : count * price', scope), 420);
  assert.equal(evaluateExpression('tier == "pro" && count >= 5', scope), true);
  assert.equal(evaluateExpression('tier == "free" || !discount', scope), false);
  assert.equal(evaluateExpression('round(3.14159, 2)', scope), 3.14);
  assert.equal(evaluateExpression('floor(3.9)', scope), 3);
  assert.equal(evaluateExpression('ceil(3.1)', scope), 4);
  assert.equal(evaluateExpression('abs(-42)', scope), 42);
  assert.equal(evaluateExpression('min(9, 2, 5)', scope), 2);
  assert.equal(evaluateExpression('max(9, 2, 5)', scope), 9);
  assert.equal(evaluateExpression('clamp(150, 0, 100)', scope), 100);
  assert.equal(evaluateExpression('pow(2, 10)', scope), 1024);
  assert.equal(evaluateExpression('sqrt(81)', scope), 9);
  assert.equal(evaluateExpression('sqrt(-9)', scope), 0);
  assert.equal(evaluateExpression('fixed(12.3, 2)', scope), '12.30');
  assert.equal(evaluateExpression('pct(done, total)', scope), '75%');
  assert.equal(evaluateExpression('pct(1, 3, 1)', scope), '33.3%');
  assert.equal(evaluateExpression('pct(1, 0)', scope), '0%');
  assert.equal(evaluateExpression('fmt(1234567.5, 1)', scope), '1,234,567.5');
  assert.equal(evaluateExpression('if(discount, "折后", "原价")', scope), '折后');
  assert.equal(evaluateExpression('missingVar + 5', scope), 5);

  assert.equal(
    renderTemplate('共 {{count}} 份，折后 {{fmt(round(count * price * 0.8))}} 元，字面 \\{{ok}}', scope),
    '共 7 份，折后 420 元，字面 {{ok}}'
  );
});

test('card-expr rejects forbidden identifiers, unknown functions, syntax errors, and oversize/deep expressions', () => {
  for (const dangerous of [
    '__proto__',
    'constructor',
    'window',
    'document',
    'globalThis',
    'eval("1")',
    'Function("return 1")()',
    'alert(1)',
    'a.b',
    'a[0]',
    'a = 1',
  ]) {
    assert.throws(() => parseExpression(dangerous), `Expected rejection for: ${dangerous}`);
  }

  assert.equal(validateTemplateExpressions('ok {{round(a + 1)}}').ok, true);
  assert.equal(validateTemplateExpressions('bad {{unknownFn(1)}}').ok, false);
  assert.equal(validateConditionExpression('a > 0 && b <= 10').ok, true);
  assert.equal(validateConditionExpression('a ? 1').ok, false);

  const tooLong = '1+'.repeat(140) + '1';
  assert.throws(() => parseExpression(tooLong), /过长/);

  const tooDeep = '('.repeat(30) + '1' + ')'.repeat(30);
  assert.throws(() => parseExpression(tooDeep), /过深/);
});

test('show_card normalizes all 11 blocks, supports aliases, enforces limits, and passes Gemini strict schema check', async () => {
  const validArgs = {
    title: '配方缩放计算器（{{servings}} 人份）',
    subtitle: '拖动份数或切换风味实时重算用量',
    badge: { label: '可交互', tone: 'info' },
    state: { servings: 4, spicy: false, mode: 'classic' },
    blocks: [
      {
        type: 'grid',
        gridColumns: 2,
        blocks: [
          { type: 'slider', bind: 'servings', label: '人数', min: 1, max: 12, step: 1, unit: '人' },
          {
            type: 'segmented',
            bind: 'mode',
            label: '风味',
            options: [
              { value: 'classic', label: '经典' },
              { value: 'light', label: '轻脂' },
            ],
          },
        ],
      },
      { type: 'toggle', bind: 'spicy', label: '加辣模式', hint: '开启后自动增加辣椒面配比' },
      {
        type: 'grid',
        gridColumns: 3,
        blocks: [
          { type: 'metric', label: '主料', value: '{{servings * 120}}', unit: 'g', tone: 'info' },
          { type: 'metric', label: '热量', value: '{{fmt(servings * (mode == "light" ? 260 : 380))}}', unit: 'kcal' },
          {
            type: 'metric',
            label: '已完成步骤',
            value: '{{pct(stepsDone, 2)}}',
            progress: '{{round(stepsDone / 2 * 100)}}',
            tone: 'success',
          },
        ],
      },
      {
        type: 'callout',
        when: 'spicy',
        tone: 'warning',
        title: '辣度提醒',
        text: '当前为 **{{servings}} 人份** 加辣版，建议准备 `{{servings * 5}}g` 干辣椒。',
      },
      {
        type: 'tabs',
        bind: 'activeTab',
        tabs: [
          {
            value: 'chart',
            label: '营养占比',
            blocks: [
              {
                type: 'bar',
                label: '单人宏量营养',
                unit: 'g',
                maxExpr: '{{mode == "light" ? 60 : 80}}',
                items: [
                  { label: '蛋白质', value: '{{servings * 8}}', tone: 'info' },
                  { label: '碳水', value: '{{servings * 12}}', tone: 'success' },
                ],
              },
            ],
          },
          {
            value: 'table',
            label: '明细表',
            blocks: [
              {
                type: 'table',
                columns: ['原料', '经典', '轻脂（推荐）'],
                rows: [['主料', '{{servings * 120}}g', '{{servings * 100}}g']],
                highlightColumn: 2,
                caption: '按 {{servings}} 人份换算',
              },
            ],
          },
        ],
      },
      {
        type: 'markdown',
        text: '### 备菜提示\n- 提前解冻\n- 查阅 [官方指南](https://example.com/guide)',
      },
      {
        type: 'checklist',
        id: 'prep',
        bind: 'stepsDone',
        label: '备菜清单',
        items: [
          { id: 's1', label: '洗净切配', checked: true },
          { id: 's2', label: '调好酱汁', checked: false, note: '约 {{servings * 15}} ml' },
        ],
      },
      {
        type: 'timeline',
        label: '出餐进度',
        items: [
          { label: '备料切配', status: 'done', time: '已完成', detail: '按 **{{servings}} 人份** 称重' },
          { label: '酱汁调制', status: '{{stepsDone >= 2 ? "done" : "active"}}', time: '{{stepsDone >= 2 ? "已完成" : "进行中"}}' },
          { label: '装盘上桌', status: 'pending' },
        ],
      },
    ],
    actions: [
      { type: 'reset', label: '重置' },
      { type: 'copy', label: '复制配方', template: '{{servings}}人/{{mode}}/辣={{spicy}}' },
      { type: 'send', label: '按此生成采购单', primary: true, template: '请按 {{servings}} 人 {{mode}} 方案列采购清单' },
    ],
  };

  // Must pass strict Gemini single-type schema validator with zero errors
  const schemaCheck = validateToolCallAgainstSchema('show_card', validArgs);
  assert.equal(schemaCheck.ok, true, `Schema errors: ${schemaCheck.errors.join('; ')}`);

  const res = await callTool('show_card', validArgs);
  assert.notEqual(res.isError, true);
  assert.ok(res.structuredContent?.card);
  assert.equal(res.structuredContent.card.state.stepsDone, 1);
  assert.equal(res.structuredContent.card.state.activeTab, 'chart');
  assert.equal(res.structuredContent.card.blocks[0].columns, 2);

  // Alias support: grid.columns, tabs.items, bar.max, badge.text, action.text & action.tone="primary"
  const aliasNorm = normalizeDeclarativeCardInput({
    title: 'Alias Test',
    badge: { text: '试运行', tone: 'info' },
    blocks: [
      {
        type: 'grid',
        columns: 3,
        blocks: [{ type: 'metric', label: 'A', value: 42 }],
      },
      {
        type: 'tabs',
        items: [
          { label: 'T1', blocks: [{ type: 'markdown', text: 'One' }] },
          { label: 'T2', blocks: [{ type: 'bar', max: 100, items: [{ label: 'X', value: 50 }] }] },
        ],
      },
    ],
    actions: [
      { type: 'copy', label: '复制', text: '复制 {{42}}' },
      { type: 'send', label: '提交', tone: 'primary', text: '已确认 {{42}}' },
    ],
  });
  assert.equal(aliasNorm.ok, true);
  assert.equal(aliasNorm.card.badge.label, '试运行');
  assert.equal(aliasNorm.card.actions[0].template, '复制 {{42}}');
  assert.equal(aliasNorm.card.actions[1].template, '已确认 {{42}}');
  assert.equal(aliasNorm.card.actions[1].primary, true);
  assert.equal(aliasNorm.card.blocks[0].columns, 3);
  assert.equal(aliasNorm.card.blocks[0].blocks[0].value, '42');

  // Formula error rejected upfront
  const badFormula = await callTool('show_card', {
    title: 'Bad',
    blocks: [{ type: 'metric', label: 'X', value: '{{eval(1)}}' }],
  });
  assert.equal(badFormula.isError, true);
  assert.match(badFormula.content[0].text, /公式语法错误/);

  // Depth limit (>3) rejected
  const tooDeep = normalizeDeclarativeCardInput({
    title: 'Deep',
    blocks: [
      {
        type: 'grid',
        blocks: [
          {
            type: 'grid',
            blocks: [
              {
                type: 'grid',
                blocks: [{ type: 'markdown', text: 'Level 4' }],
              },
            ],
          },
        ],
      },
    ],
  });
  assert.equal(tooDeep.ok, false);
  assert.ok(tooDeep.issues.some((s) => s.includes('嵌套深度')));

  // Block count limit (>24) rejected
  const tooMany = normalizeDeclarativeCardInput({
    title: 'Many',
    blocks: Array.from({ length: MAX_CARD_BLOCKS + 1 }, (_, i) => ({
      type: 'markdown',
      text: `Item ${i}`,
    })),
  });
  assert.equal(tooMany.ok, false);
  assert.ok(tooMany.issues.some((s) => s.includes('积木总数')));
});

test('card UI boots in DOM sandbox, updates reactively across controls, sanitizes links, and dispatches copy/send/reset', async () => {
  const env = createPageSandbox(getTarget('card'));
  const initId = env.posted[0].id;
  answerInitialize(env, { message: {}, updateModelContext: {} }, { theme: 'dark' });
  await flush();

  const toolRes = await callTool('show_card', {
    title: '预算试算（{{nodes}} 节点）',
    subtitle: '模式：{{plan}}',
    badge: { label: '实时', tone: 'info' },
    state: { nodes: 2, ha: false, plan: 'std' },
    blocks: [
      { type: 'slider', bind: 'nodes', label: '节点数', min: 1, max: 10, step: 1, unit: '台' },
      { type: 'toggle', bind: 'ha', label: '双活容灾' },
      {
        type: 'segmented',
        bind: 'plan',
        label: '规格',
        options: [
          { value: 'std', label: '标准' },
          { value: 'pro', label: '专业' },
        ],
      },
      {
        type: 'metric',
        label: '总月费',
        value: '{{fmt(round(nodes * (plan == "pro" ? 300 : 100) * (ha ? 1.5 : 1)))}}',
        unit: '元',
        tone: 'info',
      },
      {
        type: 'callout',
        when: 'ha',
        tone: 'success',
        title: '高可用已启用',
        text: '当前 **{{nodes}}** 节点双活',
      },
      {
        type: 'bar',
        label: '资源占比',
        items: [{ label: '节点占比', value: '{{nodes * 10}}', tone: 'info' }],
        max: 100,
      },
      {
        type: 'markdown',
        text: '查看 [安全链接](https://example.com) 与 [危险脚本](javascript:alert(1)) 以及 <script>evil()</script>',
      },
      {
        type: 'checklist',
        id: 'ops',
        bind: 'doneOps',
        label: '检查项',
        items: [
          { id: 'o1', label: '已评审', checked: false },
          { id: 'o2', label: '已压测', checked: true },
        ],
      },
      { type: 'metric', label: '进度', value: '{{pct(doneOps, 2)}}' },
    ],
    actions: [
      { type: 'reset', label: '恢复默认' },
      { type: 'copy', label: '复制', template: 'nodes={{nodes}},plan={{plan}},ha={{ha}},done={{doneOps}}' },
      { type: 'send', label: '发送', primary: true, template: '确认方案：{{nodes}}台 {{plan}}' },
    ],
  });

  emitToolResult(env, toolRes.structuredContent);
  await flush();

  assert.equal(env.sandbox.document.getElementById('d-title').textContent, '预算试算（2 节点）');
  assert.equal(env.sandbox.document.getElementById('d-badge').textContent, '实时');
  assert.equal(env.sandbox.document.getElementById('d-badge').hidden, false);

  const metrics = env.sandbox.document.querySelectorAll('.d-metric-value');
  assert.equal(metrics.length, 2);
  assert.equal(metrics[0].textContent, '200');
  assert.equal(metrics[1].textContent, '50%');

  const calloutBlock = env.sandbox.document.querySelector('.d-block[data-block-type="callout"]');
  assert.equal(calloutBlock.hidden, true);

  // Markdown security: safe link present & calls ui/open-link, javascript: stripped, raw <script> escaped as text
  const links = env.sandbox.document.querySelectorAll('.d-md-link');
  assert.equal(links.length, 1);
  assert.equal(links[0].href, 'https://example.com');
  assert.equal(env.sandbox.document.querySelectorAll('script').length, 0);
  links[0].dispatchEvent({ type: 'click', preventDefault() {} });
  await flush();
  assert.ok(env.posted.some((m) => m.method === 'ui/open-link' && m.params?.url === 'https://example.com'));

  // 1. Slider change -> updates title, metric, bar width without rebuilding DOM
  const rangeEl = env.sandbox.document.querySelector('.d-range');
  rangeEl.value = '5';
  rangeEl.dispatchEvent({ type: 'input' });
  await flush();
  assert.equal(env.sandbox.document.getElementById('d-title').textContent, '预算试算（5 节点）');
  assert.equal(metrics[0].textContent, '500');
  assert.equal(env.sandbox.document.querySelector('.d-bar-fill').style.width, '50.00%');

  // 2. Segmented switch to pro -> 5 * 300 = 1,500
  const segBtns = env.sandbox.document.querySelectorAll('.d-seg-field .d-seg-btn');
  segBtns[1].dispatchEvent({ type: 'click' });
  await flush();
  assert.equal(metrics[0].textContent, '1,500');

  // 3. Toggle HA -> 1500 * 1.5 = 2,250 and callout becomes visible
  env.sandbox.document.querySelector('.d-switch').dispatchEvent({ type: 'click', stopPropagation() {} });
  await flush();
  assert.equal(metrics[0].textContent, '2,250');
  assert.equal(calloutBlock.hidden, false);

  // 4. Checklist check -> doneOps 1 -> 2 -> 100%
  const checkRows = env.sandbox.document.querySelectorAll('.d-check-row');
  checkRows[0].dispatchEvent({ type: 'click' });
  await flush();
  assert.equal(metrics[1].textContent, '100%');

  // 5. Copy action -> invokes copy_text_to_clipboard with evaluated template
  const copyBtn = env.sandbox.document.querySelector('button[data-action-type="copy"]');
  copyBtn.dispatchEvent({ type: 'click' });
  await flush();
  const copyRpc = env.posted.find((m) => m.method === 'tools/call' && m.params?.name === 'copy_text_to_clipboard');
  assert.ok(copyRpc, 'copy action should call copy_text_to_clipboard');
  assert.equal(copyRpc.params.arguments.text, 'nodes=5,plan=pro,ha=true,done=2');
  reply(env, copyRpc.id, { structuredContent: { ok: true } });
  await flush();

  // 6. Send action -> invokes ui/message with evaluated template
  const sendBtn = env.sandbox.document.querySelector('button[data-action-type="send"]');
  sendBtn.dispatchEvent({ type: 'click' });
  await flush();
  const sendRpc = env.posted.find((m) => m.method === 'ui/message');
  assert.ok(sendRpc, 'send action should call ui/message');
  assert.equal(sendRpc.params.content[0].text, '确认方案：5台 pro');
  reply(env, sendRpc.id, {});
  await flush();

  // 7. Reset action -> restores initial state & checklist & hides callout
  const resetBtn = env.sandbox.document.querySelector('button[data-action-type="reset"]');
  resetBtn.dispatchEvent({ type: 'click' });
  await flush();
  assert.equal(env.sandbox.document.getElementById('d-title').textContent, '预算试算（2 节点）');
  assert.equal(metrics[0].textContent, '200');
  assert.equal(metrics[1].textContent, '50%');
  assert.equal(calloutBlock.hidden, true);
  assert.ok(initId !== undefined);

  // Error payload handling in a fresh sandbox
  const errEnv = createPageSandbox(getTarget('card'));
  answerInitialize(errEnv, {}, { theme: 'light' });
  await flush();
  emitToolResultParams(errEnv, { isError: true, content: [{ type: 'text', text: '参数无效' }] });
  await flush();
  assert.equal(errEnv.sandbox.document.getElementById('d-title').textContent, '卡片加载失败');
  assert.match(errEnv.sandbox.document.getElementById('d-blocks').textContent, /参数无效/);
});

test('card UI upgraded micro-interactions: reset-dot, inline numeric edit/scrub, vernier, sortable table, metric ring, timeline', async () => {
  const env = createPageSandbox(getTarget('card'));
  answerInitialize(env, { message: {} }, { theme: 'light' });
  await flush();

  const toolRes = await callTool('show_card', {
    title: '微交互全功能测试',
    state: { nodes: 4, ha: false, plan: 'pro', doneOps: 1 },
    blocks: [
      { type: 'slider', bind: 'nodes', label: '节点数', min: 1, max: 20, step: 1, unit: '台' },
      { type: 'toggle', bind: 'ha', label: '开启双活' },
      {
        type: 'segmented',
        bind: 'plan',
        label: '规格',
        options: [
          { value: 'std', label: '标准' },
          { value: 'pro', label: '专业' },
        ],
      },
      {
        type: 'metric',
        label: '完成进度',
        value: '{{pct(doneOps, 2)}}',
        progress: '{{round(doneOps / 2 * 100)}}',
        tone: 'success',
      },
      {
        type: 'table',
        columns: ['方案', '月费', '吞吐'],
        rows: [
          ['C-基础', '1,200 元', '800'],
          ['A-旗舰', '3,840 元', '4,800'],
          ['B-标准', '600 元', '1,500'],
        ],
      },
      {
        type: 'checklist',
        id: 'ops2',
        bind: 'doneOps',
        label: '发布核对',
        items: [
          { id: 'k1', label: '构建', checked: true },
          { id: 'k2', label: '压测', checked: false },
        ],
      },
      {
        type: 'timeline',
        label: '上线节奏',
        items: [
          { label: '代码冻结', status: 'done', time: '10:00' },
          { label: '压测验证', status: '{{doneOps >= 2 ? "done" : "active"}}', detail: '已完成 **{{doneOps}}/2**' },
          { label: '全量发布', status: 'pending' },
        ],
      },
    ],
    actions: [{ type: 'reset', label: '整卡重置' }],
  });

  emitToolResult(env, toolRes.structuredContent);
  await flush();

  // 1) Metric SVG ring & timeline initial dynamic status
  const ringFg = env.sandbox.document.querySelector('.d-ring-fg');
  assert.ok(ringFg, 'metric.progress should render SVG ring circle');
  const halfOffset = Number(ringFg.getAttribute('stroke-dashoffset'));
  assert.ok(halfOffset > 40 && halfOffset < 48, `Expected ~43.98 half circumference, got ${halfOffset}`);

  const tlItems = env.sandbox.document.querySelectorAll('.d-tl-item');
  assert.equal(tlItems.length, 3);
  assert.equal(tlItems[0].dataset.status, 'done');
  assert.equal(tlItems[1].dataset.status, 'active');

  // Check second checklist item -> ring goes to 0 offset (100%) and timeline item 2 flips to done
  const checkRows = env.sandbox.document.querySelectorAll('.d-check-row');
  checkRows[1].dispatchEvent({ type: 'click' });
  await flush();
  assert.equal(Number(ringFg.getAttribute('stroke-dashoffset')), 0);
  assert.equal(tlItems[1].dataset.status, 'done');

  // Checklist single reset-dot resets ONLY checklist back to 1/2
  const clResetDot = env.sandbox.document.querySelector('.d-checklist .d-reset-dot');
  assert.equal(clResetDot.hidden, false);
  clResetDot.dispatchEvent({ type: 'click', stopPropagation() {} });
  await flush();
  assert.equal(clResetDot.hidden, true);
  assert.equal(tlItems[1].dataset.status, 'active');

  // 2) Slider badge click-to-edit (supports expression 3*2 -> 6) + per-control reset-dot
  const sliderValBtn = env.sandbox.document.querySelector('.d-slider-val');
  const sliderResetDot = env.sandbox.document.querySelector('.d-control-card .d-reset-dot');
  assert.equal(sliderResetDot.hidden, true);

  sliderValBtn.dispatchEvent({ type: 'click' });
  await flush();
  const editInput = env.sandbox.document.querySelector('.d-slider-edit');
  assert.ok(editInput, 'Clicking slider value badge should open inline numeric edit input');
  editInput.value = '3*2';
  editInput.dispatchEvent({ type: 'keydown', key: 'Enter', preventDefault() {} });
  await flush();
  assert.equal(sliderValBtn.textContent, '6 台');
  assert.equal(sliderResetDot.hidden, false);

  // Scrub badge horizontally (+18px => +3 steps => 9)
  sliderValBtn.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 1, clientX: 100 });
  sliderValBtn.dispatchEvent({ type: 'pointermove', pointerId: 1, clientX: 118 });
  sliderValBtn.dispatchEvent({ type: 'pointerup', pointerId: 1 });
  await flush();
  assert.equal(sliderValBtn.textContent, '9 台');

  // Vernier drag on range input (pulling pointer >= 28px vertically off rail activates vernier bar)
  const rangeEl = env.sandbox.document.querySelector('.d-range');
  rangeEl.getBoundingClientRect = () => ({ top: 100, height: 24, width: 200 });
  const vernierBar = env.sandbox.document.querySelector('.d-vernier-bar');
  assert.equal(vernierBar.hidden, true);
  rangeEl.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 2, clientX: 50, clientY: 112 });
  rangeEl.dispatchEvent({ type: 'pointermove', pointerId: 2, clientX: 90, clientY: 190, preventDefault() {} });
  await flush();
  assert.equal(vernierBar.hidden, false);
  rangeEl.dispatchEvent({ type: 'pointerup', pointerId: 2 });
  await flush();
  assert.equal(vernierBar.hidden, true);

  // Toggle HA & change segmented -> then single reset-dot on slider only resets slider, leaving toggle untouched
  env.sandbox.document.querySelector('.d-switch').dispatchEvent({ type: 'click', stopPropagation() {} });
  await flush();
  const toggleResetDot = env.sandbox.document.querySelector('.d-toggle-row .d-reset-dot');
  assert.equal(toggleResetDot.hidden, false);

  sliderResetDot.dispatchEvent({ type: 'click', stopPropagation() {} });
  await flush();
  assert.equal(sliderValBtn.textContent, '4 台');
  assert.equal(sliderResetDot.hidden, true);
  assert.equal(toggleResetDot.hidden, false, 'Resetting slider must not reset toggle');

  // 3) Sortable table: click column 1 (月费) -> asc (600, 1200, 3840) -> desc (3840, 1200, 600) -> none (original)
  const thBtns = env.sandbox.document.querySelectorAll('.d-th-btn');
  assert.equal(thBtns.length, 3);
  const readFirstCol = () =>
    env.sandbox.document.querySelectorAll('.d-table tbody tr').map((tr) => tr.children[0].textContent);

  assert.deepEqual(readFirstCol(), ['C-基础', 'A-旗舰', 'B-标准']);
  thBtns[1].dispatchEvent({ type: 'click' });
  await flush();
  assert.deepEqual(readFirstCol(), ['B-标准', 'C-基础', 'A-旗舰']);

  thBtns[1].dispatchEvent({ type: 'click' });
  await flush();
  assert.deepEqual(readFirstCol(), ['A-旗舰', 'C-基础', 'B-标准']);

  thBtns[1].dispatchEvent({ type: 'click' });
  await flush();
  assert.deepEqual(readFirstCol(), ['C-基础', 'A-旗舰', 'B-标准']);
});
