import { TARGETS } from '../../scripts/build-ui.mjs';

export const flush = () => new Promise((resolve) => setImmediate(resolve));

export const getTarget = (name) => TARGETS.find((target) => target.name === name);

export function reply(env, id, result) {
  env.emitWindowMessage({ jsonrpc: '2.0', id, result });
}

export function replyError(env, id, error) {
  env.emitWindowMessage({ jsonrpc: '2.0', id, error });
}

export function answerInitialize(env, hostCapabilities, hostContext = { theme: 'light' }) {
  reply(env, env.posted[0].id, { hostCapabilities, hostContext });
}

export function emitToolResult(env, structuredContent) {
  env.emitWindowMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent } });
}

export function emitToolResultParams(env, params) {
  env.emitWindowMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params });
}

export function emitHostContext(env, params) {
  env.emitWindowMessage({ jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params });
}
