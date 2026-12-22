import {
  ALLOWED_ACTION_TYPES,
  ALLOWED_BLOCK_TYPES,
  ALLOWED_TONES,
  normalizeDeclarativeCardInput,
} from '../card.mjs';
import { CARD_URI } from '../paths.mjs';
import { errorResult } from './common.mjs';

const LEAF_BLOCK_TYPES = ALLOWED_BLOCK_TYPES.filter((t) => t !== 'grid' && t !== 'tabs');

function buildLeafBlockProperties() {
  return {
    type: {
      type: 'string',
      enum: LEAF_BLOCK_TYPES,
      description: '积木类型：callout|markdown|metric|table|bar|slider|toggle|segmented|checklist|timeline',
    },
    when: {
      type: 'string',
      description: '可选条件表达式（为真才显示，如 "tier == \'pro\'"）',
    },
    tone: {
      type: 'string',
      enum: ALLOWED_TONES,
      description: '语义色调（用于 callout/metric）',
    },
    title: { type: 'string', description: '可选小标题（用于 callout）' },
    text: { type: 'string', description: '正文内容，支持轻 Markdown 与 {{表达式}}（用于 markdown/callout）' },
    label: { type: 'string', description: '标签文案（用于 metric/bar/slider/toggle/segmented/checklist/timeline）' },
    value: { type: 'string', description: '展示数值或 {{表达式}}（用于 metric）' },
    unit: { type: 'string', description: '单位文案，如 "g"、"%"、"ms"（用于 metric/bar/slider）' },
    delta: { type: 'string', description: '对比/变化说明，支持 {{表达式}}（用于 metric）' },
    hint: { type: 'string', description: '辅助说明（用于 metric/slider/toggle）' },
    progress: { type: 'string', description: '可选 0-100 进度百分比或 {{表达式}}，传入时在指标卡右上角展示环形进度（用于 metric）' },
    columns: {
      type: 'array',
      items: { type: 'string' },
      description: '表格列标题数组（2-8 列，用于 table）',
    },
    rows: {
      type: 'array',
      items: {
        type: 'array',
        items: { type: 'string' },
      },
      description: '表格行数据，每行单元格支持 {{表达式}} 与轻 Markdown（用于 table）',
    },
    highlightColumn: {
      type: 'integer',
      description: '可选高亮推荐列的 0 起始索引（用于 table）',
    },
    caption: { type: 'string', description: '可选表注（用于 table）' },
    sortable: { type: 'boolean', description: '是否允许点击表头排序（用于 table，默认 true）' },
    max: { type: 'string', description: '可选最大值或 {{表达式}}（用于 bar）' },
    bind: { type: 'string', description: '绑定的 state 键名（用于 slider/toggle/segmented，checklist 可选）' },
    min: { type: 'number', description: '最小值（用于 slider，默认 0）' },
    maxVal: { type: 'number', description: '同 max；slider 请直接传数值范围，若与 bar 区分请用 sliderMax 或直接传 slider 上下界' },
    step: { type: 'number', description: '步长（用于 slider，默认 1）' },
    showValue: { type: 'boolean', description: '是否显示滑块当前读数（用于 slider，默认 true）' },
    options: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          value: { type: 'string' },
          label: { type: 'string' },
        },
        required: ['label'],
      },
      description: '分段选项数组（2-6 项，用于 segmented）',
    },
    id: { type: 'string', description: '可选清单 ID（用于 checklist）' },
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          label: { type: 'string' },
          value: { type: 'string', description: '数值或 {{表达式}}（用于 bar）' },
          display: { type: 'string', description: '可选右侧显示文案（用于 bar）' },
          tone: { type: 'string', enum: ALLOWED_TONES },
          checked: { type: 'boolean', description: '初始勾选状态（用于 checklist）' },
          note: { type: 'string', description: '可选说明（用于 checklist）' },
          status: { type: 'string', description: '节点状态 done|active|pending|warning|danger 或 {{表达式}}（用于 timeline）' },
          detail: { type: 'string', description: '节点说明，支持轻 Markdown 与 {{表达式}}（用于 timeline）' },
          time: { type: 'string', description: '可选右侧时间/阶段标记，支持 {{表达式}}（用于 timeline）' },
        },
        required: ['label'],
      },
      description: '条形项（bar）、待办项（checklist）或时间线节点（timeline）数组',
    },
  };
}

// Note: slider.max is a number while bar.max can be an expression string.
// Keep schema strictly single-typed per property for Gemini hosts:
// - slider uses `min` (number), `max` (number), `step` (number)
// - bar uses `maxValue` (string) or `max` (number) — we normalize both in server/card.mjs!
function buildCleanLeafBlockSchema() {
  const props = buildLeafBlockProperties();
  delete props.maxVal;
  props.max = {
    type: 'number',
    description: '最大值（slider 必填上限数字；bar 可选静态数字上限，动态公式请用 maxExpr）',
  };
  props.maxExpr = {
    type: 'string',
    description: '可选动态最大值表达式（仅用于 bar，如 "{{totalCount}}"）',
  };
  return {
    type: 'object',
    properties: props,
    required: ['type'],
  };
}

function buildTopLevelBlockSchema() {
  const leafSchema = buildCleanLeafBlockSchema();
  const topProps = {
    ...leafSchema.properties,
    type: {
      type: 'string',
      enum: ALLOWED_BLOCK_TYPES,
      description: '积木类型：grid|tabs|callout|markdown|metric|table|bar|slider|toggle|segmented|checklist|timeline',
    },
    gridColumns: {
      type: 'integer',
      description: '网格列数（2 或 3，用于 grid；也可简写 columns，单类型 schema 推荐 gridColumns）',
    },
    blocks: {
      type: 'array',
      items: leafSchema,
      description: '子积木列表（用于 grid）',
    },
    tabs: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          value: { type: 'string' },
          label: { type: 'string' },
          blocks: {
            type: 'array',
            items: leafSchema,
          },
        },
        required: ['label', 'blocks'],
      },
      description: '标签页列表（2-6 项，用于 tabs）',
    },
  };
  return {
    type: 'object',
    properties: topProps,
    required: ['type'],
  };
}

async function handleShowCard(args) {
  const parsed = normalizeDeclarativeCardInput(args);
  if (!parsed.ok) {
    return errorResult(`声明式卡片参数校验失败：\n- ${parsed.issues.join('\n- ')}`);
  }
  const { card, blockCount } = parsed;
  const actionHint = card.actions.length > 0 ? `，附 ${card.actions.length} 个底部动作` : '';
  return {
    content: [
      {
        type: 'text',
        text: `已在消息中展示声明式卡片「${card.title}」（共 ${blockCount} 个积木${actionHint}）。请仅回复极短一句收口，勿复述卡片中的表格或数值细节。`,
      },
    ],
    structuredContent: {
      card,
    },
  };
}

export const CARD_TOOLS = [
  {
    schema: {
      name: 'show_card',
      description:
        '在当前调用位置渲染轻量声明式展示与微交互卡片（零手写 HTML，统一苹果风格深浅色）：支持 grid/tabs/callout/markdown/metric(含进度环)/table(可点击表头排序)/bar/timeline 及 slider(支持游标精调与读数点击手输)/toggle/segmented/checklist，自带单项复位点、state + {{安全公式}} + when 条件实时联动与底部动作。',
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '卡片标题（支持 {{表达式}}）' },
          subtitle: { type: 'string', description: '可选副标题（支持 {{表达式}}）' },
          badge: {
            type: 'object',
            description: '可选标题旁状态徽标',
            properties: {
              label: { type: 'string' },
              tone: { type: 'string', enum: ALLOWED_TONES },
            },
            required: ['label'],
          },
          state: {
            type: 'object',
            description: '可选初始状态键值表（值为数字、布尔或字符串），供控件 bind 与 {{表达式}} 联动',
          },
          blocks: {
            type: 'array',
            items: buildTopLevelBlockSchema(),
            description: '积木数组（1-24 块，支持最多 3 层嵌套）',
          },
          actions: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                type: {
                  type: 'string',
                  enum: ALLOWED_ACTION_TYPES,
                  description: 'copy（复制结果）| send（发回当前对话）| reset（恢复默认状态）',
                },
                label: { type: 'string', description: '按钮文案' },
                template: {
                  type: 'string',
                  description: 'copy/send 输出文本模板，支持 {{表达式}}；缺省自动汇总当前状态',
                },
                primary: { type: 'boolean', description: '是否高亮为主按钮' },
              },
              required: ['type'],
            },
            description: '可选底部操作按钮（最多 3 个）',
          },
        },
        required: ['title', 'blocks'],
      },
      _meta: {
        ui: {
          resourceUri: CARD_URI,
        },
      },
    },
    handler: handleShowCard,
  },
];
