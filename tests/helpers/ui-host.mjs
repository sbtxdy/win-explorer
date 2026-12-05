import { TARGETS } from '../../scripts/build-ui.mjs';
import { createPageSandbox } from './dom-sandbox.mjs';

export const flush = () => new Promise((resolve) => setImmediate(resolve));

export const getTarget = (name) => TARGETS.find((target) => target.name === name);

export function reply(env, id, result) {
  if (arguments.length > 3) {
    throw new TypeError('reply() takes 3 arguments (env, id, result); use replyError(env, id, error) for RPC errors');
  }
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

export function installManualTimers(env) {
  const origSet = env.sandbox.setTimeout;
  const origClear = env.sandbox.clearTimeout;
  let nextId = 1;
  const timers = [];
  env.sandbox.setTimeout = (fn, ms = 0) => {
    const entry = { id: nextId++, fn, ms: Number(ms) || 0, cleared: false };
    timers.push(entry);
    return entry.id;
  };
  env.sandbox.clearTimeout = (id) => {
    const entry = timers.find((item) => item.id === id);
    if (entry) entry.cleared = true;
  };
  const active = () => timers.filter((item) => !item.cleared);
  const runEntry = (entry) => {
    if (!entry || entry.cleared) return false;
    entry.cleared = true;
    entry.fn();
    return true;
  };
  return {
    timers,
    active,
    runNext(predicate = null) {
      const entry = active().find((item) => (predicate ? predicate(item) : true));
      return runEntry(entry);
    },
    flushAll(predicate = null) {
      let ran = 0;
      while (this.runNext(predicate)) ran += 1;
      return ran;
    },
    restore() {
      env.sandbox.setTimeout = origSet;
      env.sandbox.clearTimeout = origClear;
    },
  };
}

export function createTimedPageSandbox(cardName, { withRaf = false, ...options } = {}) {
  const target = getTarget(cardName);
  const env = createPageSandbox(target, { ...options, loadScripts: false });
  const raf = withRaf ? installManualRaf(env) : null;
  const clock = installManualTimers(env);
  for (const relPath of target.sharedScripts) env.loadScript(relPath);
  env.loadScriptsTogether(target.pageScripts);
  return { env, clock, timers: clock.timers, raf };
}

export function installManualRaf(env) {
  const origRaf = env.sandbox.requestAnimationFrame;
  const origCancel = env.sandbox.cancelAnimationFrame;
  let nextId = 1;
  const frames = [];
  env.sandbox.requestAnimationFrame = (fn) => {
    const entry = { id: nextId++, fn, cancelled: false };
    frames.push(entry);
    return entry.id;
  };
  env.sandbox.cancelAnimationFrame = (id) => {
    const entry = frames.find((item) => item.id === id);
    if (entry) entry.cancelled = true;
  };
  return {
    frames,
    active: () => frames.filter((item) => !item.cancelled),
    flush(now = 0) {
      const pending = frames.splice(0, frames.length);
      let ran = 0;
      for (const entry of pending) {
        if (entry.cancelled) continue;
        entry.cancelled = true;
        entry.fn(now);
        ran += 1;
      }
      return ran;
    },
    flushAll(now = 0) {
      let ran = 0;
      while (frames.length > 0) ran += this.flush(now);
      return ran;
    },
    restore() {
      env.sandbox.requestAnimationFrame = origRaf;
      env.sandbox.cancelAnimationFrame = origCancel;
    },
  };
}
