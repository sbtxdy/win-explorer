import { BROWSER_TOOLS } from './browser-tools.mjs';
import { CARD_TOOLS } from './card-tools.mjs';
import { errorResult } from './common.mjs';
import { INLINE_TOOLS } from './inline-tools.mjs';
import { QUESTION_TOOLS } from './question-tools.mjs';
import { SHELL_TOOLS } from './shell-tools.mjs';

const TOOL_DEFINITIONS = [
  ...BROWSER_TOOLS,
  ...INLINE_TOOLS,
  ...SHELL_TOOLS,
  ...QUESTION_TOOLS,
  ...CARD_TOOLS,
];

export const TOOLS = TOOL_DEFINITIONS.map((def) => def.schema);
const TOOL_HANDLERS = new Map(TOOL_DEFINITIONS.map((def) => [def.schema.name, def.handler]));

export function createToolHandler(deps) {
  return async function handleToolCall(name, args = {}, options = {}) {
    const handler = TOOL_HANDLERS.get(name);
    if (!handler) {
      return errorResult(`未知工具：${name}`);
    }
    const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    const { signal } = options && typeof options === 'object' ? options : {};
    return handler(safeArgs, { ...deps, signal });
  };
}
