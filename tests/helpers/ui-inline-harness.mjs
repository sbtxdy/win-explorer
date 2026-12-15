import { createBrowserSandbox, createPageSandbox } from './dom-sandbox.mjs';
import {
  answerInitialize,
  createTimedPageSandbox,
  emitHostContext,
  emitToolResult,
  emitToolResultParams,
  flush,
  getTarget,
  reply,
} from './ui-host.mjs';

export {
  answerInitialize,
  createBrowserSandbox,
  createPageSandbox,
  createTimedPageSandbox,
  emitHostContext,
  emitToolResult,
  emitToolResultParams,
  flush,
  getTarget,
  reply,
};

export function createInlineSandbox(options) {
  return createPageSandbox(getTarget('inline'), options);
}

export function createTimedInlineSandbox(options) {
  return createTimedPageSandbox('inline', options);
}

export async function bootInlineCard({
  capabilities = { updateModelContext: {} },
  hostContext = { theme: 'light' },
  options,
} = {}) {
  const env = createInlineSandbox(options);
  answerInitialize(env, capabilities, hostContext);
  await flush();
  return { env, el: (id) => env.elements.get(id) };
}
