import assert from 'node:assert/strict';
import { createPageSandbox } from './dom-sandbox.mjs';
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
  replyError,
} from './ui-host.mjs';

export {
  answerInitialize,
  createPageSandbox,
  createTimedPageSandbox,
  emitHostContext,
  emitToolResult,
  emitToolResultParams,
  flush,
  getTarget,
  installManualTimers,
  reply,
  replyError,
};

export function createQuestionSandbox(options) {
  return createPageSandbox(getTarget('question'), options);
}

export function createTimedQuestionSandbox(options) {
  return createTimedPageSandbox('question', options);
}

export async function acknowledgeCommit(env, answers, formattedText) {
  const req = env.posted.findLast((msg) => msg.params?.name === 'submit_question_answer' && msg.params.arguments.phase === 'commit');
  assert.ok(req, 'delivery should be committed after host acknowledgment');
  assert.equal(req.params.arguments.deliveredVia, 'message');
  reply(env, req.id, { structuredContent: { submission: { answers, extraFiles: [], formattedText, deliveredVia: 'message' } } });
  await flush();
}
