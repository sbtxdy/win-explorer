import { createPageSandbox, installIntersectionObserver, installResizeObserver } from './dom-sandbox.mjs';
import {
  answerInitialize,
  createTimedPageSandbox,
  emitHostContext,
  emitToolResult,
  emitToolResultParams,
  flush,
  getTarget,
  installManualTimers,
  reply,
} from './ui-host.mjs';

export function createBrowserSandbox(options) {
  return createPageSandbox(getTarget('browser'), options);
}

export function createTimedBrowserSandbox(options) {
  return createTimedPageSandbox('browser', options);
}

export {
  answerInitialize,
  createPageSandbox,
  createTimedPageSandbox,
  emitHostContext,
  emitToolResult,
  emitToolResultParams,
  flush,
  getTarget,
  installIntersectionObserver,
  installManualTimers,
  installResizeObserver,
  reply,
};
