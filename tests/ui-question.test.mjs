import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_ROOT } from '../server/paths.mjs';
import { createPageSandbox } from './helpers/dom-sandbox.mjs';
import { ONE_PX_PNG, useTempDir } from './helpers/fixtures.mjs';
import { SAMPLE_DRIVES, createToolHarness } from './helpers/tool-harness.mjs';
import { answerInitialize, createTimedPageSandbox, emitHostContext, emitToolResult, emitToolResultParams, flush, getTarget, installManualTimers, reply, replyError } from './helpers/ui-host.mjs';

async function acknowledgeCommit(env, answers, formattedText) {
  const req = env.posted.findLast((msg) => msg.params?.name === 'submit_question_answer' && msg.params.arguments.phase === 'commit');
  assert.ok(req, 'delivery should be committed after host acknowledgment');
  assert.equal(req.params.arguments.deliveredVia, 'message');
  reply(env, req.id, { structuredContent: { submission: { answers, extraFiles: [], formattedText, deliveredVia: 'message' } } });
  await flush();
}

test('question card hides custom files when switching back to preset option, blocks dup ui/message, and supports edit-resubmit', async () => {
  const env = createPageSandbox(getTarget('question'));

  answerInitialize(env, { message: {}, updateModelContext: {} });
  await Promise.resolve();

  emitToolResult(env, {
    card: {
      cardId: 'qcard_ui_01',
      title: '选择方案',
      subtitle: '参考设计稿决定',
      files: [{ name: 'spec.md', path: 'D:\\repo\\spec.md', exists: true, isDirectory: false, fileUri: 'file:///D:/repo/spec.md', ext: '.md' }],
      questions: [
        {
          id: 'q1',
          prompt: '怎么改？',
          type: 'single',
          allowCustom: true,
          recommended: 'a',
          options: [
            { value: 'a', label: '方案 A' },
            { value: 'b', label: '方案 B' },
          ],
        },
      ],
    },
    submission: null,
  });

  const stateReq = env.posted.find((m) => m.method === 'tools/call' && m.params.name === 'get_question_state');
  reply(env, stateReq.id, { structuredContent: { submission: null } });

  const bodyEl = env.elements.get('q-body');
  // Open "其他：写下我的想法" and paste a file.
  bodyEl.querySelectorAll('.q-opt')[2].dispatch('click');
  const ta = bodyEl.querySelector('.q-textarea');
  ta.value = '自定义想法';
  ta.dispatch('input');
  ta.dispatch('paste', {
    clipboardData: { getData: () => '', files: [{ name: 'design.png' }], types: ['Files'] },
  });

  const clipReq = env.posted.find((m) => m.method === 'tools/call' && m.params.name === 'read_clipboard_files');
  reply(env, clipReq.id, {
    structuredContent: {
      kind: 'files',
      items: [{ name: 'design.png', path: 'D:\\docs\\design.png', exists: true, isDirectory: false, ext: '.png', fileUri: 'file:///D:/docs/design.png' }],
    },
  });
  await flush();

  // Regression Bug 1B: switch back to preset Option B -> hidden custom files MUST NOT be submitted!
  bodyEl.querySelectorAll('.q-opt')[1].dispatch('click');
  env.elements.get('btn-submit').dispatch('click');
  const submitReq1 = env.posted.find((m) => m.method === 'tools/call' && m.params.name === 'submit_question_answer');
  assert.deepEqual(JSON.parse(JSON.stringify(submitReq1.params.arguments.answers.q1.selected)), ['b']);
  assert.equal(submitReq1.params.arguments.answers.q1.custom, '');
  assert.deepEqual(JSON.parse(JSON.stringify(submitReq1.params.arguments.answers.q1.files)), []);

  // Regression Bug 1A: if server replies alreadySubmitted=true, frontend MUST NOT fire ui/message!
  const formattedA = '【回答 · 选择方案】\n1. 怎么改？\n   → 方案 A';
  reply(env, submitReq1.id, {
    structuredContent: {
      ok: true,
      alreadySubmitted: true,
      formattedText: formattedA,
      submission: { deliveredVia: 'message', answers: { q1: { selected: ['a'], custom: '', files: [] } }, extraFiles: [], formattedText: formattedA },
    },
  });
  await flush();
  assert.equal(env.posted.filter((m) => m.method === 'ui/message').length, 0);
  assert.equal(env.elements.get('qcard').classList.contains('settled'), true);

  // Edit-resubmit button reopens card, restores selection, and submits with allowOverwrite=true -> sends ui/message!
  env.elements.get('btn-edit-answer').dispatch('click');
  assert.equal(env.elements.get('qcard').classList.contains('settled'), false);
  bodyEl.querySelectorAll('.q-opt')[1].dispatch('click');
  env.elements.get('btn-submit').dispatch('click');

  const submitReqs = env.posted.filter((m) => m.method === 'tools/call' && m.params.name === 'submit_question_answer');
  assert.equal(submitReqs.length, 2);
  assert.equal(submitReqs[1].params.arguments.allowOverwrite, true);

  const formattedB = '【回答 · 选择方案】\n1. 怎么改？\n   → 方案 B';
  reply(env, submitReqs[1].id, {
    structuredContent: {
      ok: true,
      alreadySubmitted: false,
      formattedText: formattedB,
      submission: { deliveryId: 'attempt-b', deliveredVia: 'pending', answers: { q1: { selected: ['b'], custom: '', files: [] } }, extraFiles: [], formattedText: formattedB },
    },
  });
  await flush();

  const msgReqs = env.posted.filter((m) => m.method === 'ui/message');
  assert.equal(msgReqs.length, 1);
  assert.equal(msgReqs[0].params.content[0].text, formattedB);
  reply(env, msgReqs[0].id, {});
  await flush();
  await acknowledgeCommit(env, { q1: { selected: ['b'], custom: '', files: [] } }, formattedB);
  assert.equal(env.elements.get('qcard').classList.contains('settled'), true);
});

test('question card supports optional single unselect, cancel-edit without losing receipt, missing ref chip, cap guard, and live textarea paste', async () => {
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    card: {
      cardId: 'qcard_opt_01',
      title: '细节验证',
      limits: { maxAttachmentsPerQ: 2, maxCardAttachments: 2 },
      files: [
        {
          name: 'missing.md',
          path: 'D:\\repo\\missing.md',
          parentDir: 'D:\\repo',
          parentExists: true,
          exists: false,
          isDirectory: false,
          ext: '.md',
        },
      ],
      questions: [
        {
          id: 'optSingle',
          prompt: '可选单选？',
          type: 'single',
          optional: true,
          recommended: 'x',
          options: [
            { value: 'x', label: '选 X' },
            { value: 'y', label: '选 Y' },
          ],
        },
        {
          id: 'freeText',
          prompt: '备注',
          type: 'text',
          optional: true,
        },
      ],
    },
    submission: null,
  });

  // Missing ref file chip shows "不存在" badge and "上级目录" button.
  const refList = env.elements.get('ref-files-list');
  assert.ok(refList.querySelector('.missing-tag'));
  assert.ok(refList.querySelectorAll('.file-chip-btn').some((b) => b.textContent === '上级目录'));

  // Optional single-choice with pre-selected recommended can be unselected by clicking again.
  const bodyEl = env.elements.get('q-body');
  assert.equal(bodyEl.querySelectorAll('.q-opt')[0].classList.contains('selected'), true);
  bodyEl.querySelectorAll('.q-opt')[0].dispatch('click');
  assert.equal(bodyEl.querySelectorAll('.q-opt')[0].classList.contains('selected'), false);

  // Paste text into freeText while toggling another question mid-flight -> preserves textarea node and updates it!
  const oldTa = bodyEl.querySelector('.q-textarea');
  oldTa.dispatch('paste', { clipboardData: { getData: () => '', files: [], types: [] } });
  const clipReq1 = env.posted.filter((m) => m.method === 'tools/call' && m.params.name === 'read_clipboard_files').pop();
  // Toggling another question patches in-place without detaching oldTa.
  bodyEl.querySelectorAll('.q-opt')[1].dispatch('click');
  bodyEl.querySelectorAll('.q-opt')[1].dispatch('click');
  assert.equal(oldTa.isConnected, true);

  reply(env, clipReq1.id, { structuredContent: { kind: 'text', items: [], text: '粘贴成功', truncated: false } });
  await flush();
  const liveTa = bodyEl.querySelector('.q-textarea');
  assert.strictEqual(liveTa, oldTa);
  assert.equal(liveTa.isConnected, true);
  assert.equal(liveTa.value, '粘贴成功');

  // Attachment cap guard: card limit=2 drops 3rd file cleanly.
  env.elements.get('btn-paste-global').dispatch('click');
  const clipReq2 = env.posted.filter((m) => m.method === 'tools/call' && m.params.name === 'read_clipboard_files').pop();
  assert.equal(clipReq2.params.arguments.parseTextPaths, true);
  reply(env, clipReq2.id, {
    structuredContent: {
      kind: 'text_paths',
      items: [
        { name: '1.txt', path: 'D:\\repo\\1.txt', exists: true, isDirectory: false, ext: '.txt' },
        { name: '2.txt', path: 'D:\\repo\\2.txt', exists: true, isDirectory: false, ext: '.txt' },
        { name: '3.txt', path: 'D:\\repo\\3.txt', exists: true, isDirectory: false, ext: '.txt' },
      ],
    },
  });
  await flush();
  assert.equal(env.elements.get('extra-files-list').children.length, 2);
  assert.ok(env.elements.get('status-bar').textContent.includes('已忽略 1 个'));

  // Submit with optSingle skipped, then click "修改重填" -> optSingle MUST stay unselected (NOT re-selected to recommended)!
  env.elements.get('btn-submit').dispatch('click');
  const submitReq = env.posted.find((m) => m.method === 'tools/call' && m.params.name === 'submit_question_answer');
  reply(env, submitReq.id, {
    structuredContent: {
      ok: true,
      alreadySubmitted: false,
      formattedText: '【回答 · 细节验证】',
      submission: {
        deliveryId: 'attempt-free', deliveredVia: 'pending',
        answers: { freeText: { text: '粘贴成功', files: [] } },
        extraFiles: [],
        formattedText: '【回答 · 细节验证】',
      },
    },
  });
  await flush();
  const msgReq = env.posted.find((m) => m.method === 'ui/message');
  reply(env, msgReq.id, {});
  await flush();
  await acknowledgeCommit(env, { freeText: { text: '粘贴成功', files: [] } }, '【回答 · 细节验证】');
  assert.equal(env.elements.get('qcard').classList.contains('settled'), true);

  // Enter edit mode -> skipped optional question remains unselected, and Cancel button is visible!
  env.elements.get('btn-edit-answer').dispatch('click');
  assert.equal(env.elements.get('btn-cancel-edit').style.display, 'inline-flex');
  assert.equal(bodyEl.querySelectorAll('.q-opt')[0].classList.contains('selected'), false);

  // Click Cancel -> restores settled receipt without sending any new message!
  env.elements.get('btn-cancel-edit').dispatch('click');
  assert.equal(env.elements.get('qcard').classList.contains('settled'), true);
  assert.equal(env.elements.get('btn-cancel-edit').style.display, 'none');
  assert.equal(env.posted.filter((m) => m.method === 'ui/message').length, 1);
});

test('question card preserves edit drafts on alreadySubmitted conflict, escapes stale unsavedReceipt, measures flex height, and omits duplicate paste hint', async () => {
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { message: {} }, { theme: 'light', containerDimensions: { maxHeight: 680 } });
  await flush();

  const card = {
    cardId: 'qcard_conflict_01',
    title: '冲突保护测试',
    questions: [{ id: 'q1', prompt: '补充说明', type: 'text' }],
  };
  const initialSubmission = {
    deliveryId: 'del-v1',
    deliveredVia: 'message',
    answers: { q1: { text: '旧回答', files: [] } },
    extraFiles: [],
    formattedText: '旧回答',
  };
  emitToolResult(env, { card, submission: initialSubmission });
  await flush();

  // P0-1: measureQuestionHeight expands beyond clamped card viewport using q-body natural scrollHeight.
  env.elements.get('qcard').scrollHeight = 240;
  env.elements.get('q-body').clientHeight = 120;
  env.elements.get('q-body').scrollHeight = 520;
  emitHostContext(env, { containerDimensions: { maxHeight: 700 } });
  const lastSize = env.posted.filter((m) => m.method === 'ui/notifications/size-changed').at(-1);
  assert.equal(lastSize.params.height, 640);

  // Enter edit mode, verify duplicate .q-paste-hint is removed, and type new content.
  env.elements.get('btn-edit-answer').click();
  const body = env.elements.get('q-body');
  assert.equal(body.querySelector('.q-paste-hint'), null);
  const ta = body.querySelector('.q-textarea');
  ta.value = '刚写的长文不能丢';
  ta.dispatch('input');

  // Submit hits alreadySubmitted (another view updated to del-v2) -> MUST stay in edit mode and keep draft!
  env.elements.get('btn-submit').click();
  const prep1 = env.posted.filter((m) => m.params?.name === 'submit_question_answer').at(-1);
  assert.equal(prep1.params.arguments.previousDeliveryId, 'del-v1');
  const v2Sub = {
    deliveryId: 'del-v2',
    deliveredVia: 'message',
    answers: { q1: { text: '另一视图回答', files: [] } },
    extraFiles: [],
    formattedText: '另一视图回答',
  };
  reply(env, prep1.id, { structuredContent: { ok: true, alreadySubmitted: true, submission: v2Sub, formattedText: v2Sub.formattedText } });
  await flush();
  assert.equal(env.elements.get('qcard').classList.contains('settled'), false);
  assert.equal(env.elements.get('btn-cancel-edit').style.display, 'inline-flex');
  assert.equal(body.querySelector('.q-textarea').value, '刚写的长文不能丢');

  // Clicking submit again now sends updated previousDeliveryId = del-v2 and proceeds to delivery.
  env.elements.get('btn-submit').click();
  const prep2 = env.posted.filter((m) => m.params?.name === 'submit_question_answer').at(-1);
  assert.equal(prep2.params.arguments.previousDeliveryId, 'del-v2');
  const v3Pending = {
    deliveryId: 'del-v3',
    deliveredVia: 'pending',
    answers: { q1: { text: '刚写的长文不能丢', files: [] } },
    extraFiles: [],
    formattedText: '刚写的长文不能丢',
  };
  reply(env, prep2.id, { structuredContent: { ok: true, alreadySubmitted: false, submission: v3Pending, formattedText: v3Pending.formattedText } });
  await flush();
  const msgReq = env.posted.find((m) => m.method === 'ui/message');
  reply(env, msgReq.id, {});
  await flush();

  // First commit fails transiently -> enters unsavedReceipt mode with edit button locked and cardSnapshot preserved.
  const commit1 = env.posted.filter((m) => m.params?.name === 'submit_question_answer').at(-1);
  assert.equal(commit1.params.arguments.cardSnapshot.cardId, 'qcard_conflict_01');
  reply(env, commit1.id, { isError: true, content: [{ type: 'text', text: '磁盘忙' }] });
  await flush();
  assert.equal(env.elements.get('btn-retry-delivery').textContent, '重试保存回执');
  assert.equal(env.elements.get('btn-edit-answer').disabled, true);

  // Retry commit hits stale deliveryId error -> automatically syncs latest state and unlocks edit button!
  env.elements.get('btn-retry-delivery').click();
  const commit2 = env.posted.filter((m) => m.params?.name === 'submit_question_answer').at(-1);
  reply(env, commit2.id, { isError: true, content: [{ type: 'text', text: '这次投递已被更新，请重新读取卡片' }] });
  await flush();
  const syncReq = env.posted.filter((m) => m.params?.name === 'get_question_state').at(-1);
  assert.ok(syncReq, 'stale commit conflict must fetch latest question state to escape deadlock');
  const v4Sub = {
    deliveryId: 'del-v4',
    deliveredVia: 'message',
    answers: { q1: { text: '最新同步回执', files: [] } },
    extraFiles: [],
    formattedText: '最新同步回执',
  };
  reply(env, syncReq.id, { structuredContent: { submission: v4Sub } });
  await flush();
  assert.equal(env.elements.get('btn-edit-answer').disabled, false);
  assert.equal(env.elements.get('btn-retry-delivery').style.display, 'none');
  assert.equal(env.elements.get('qcard').classList.contains('settled'), true);
});

test('question card escapes evicted unsavedReceipt, guards concurrent/stale paste, and falls back to plain text on clipboard error', async () => {
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { message: {} });
  await flush();

  const card = {
    cardId: 'qcard_paste_guard_01',
    title: '粘贴并发与降级测试',
    questions: [
      {
        id: 'q1',
        prompt: '选择一个方向',
        type: 'single',
        allowCustom: true,
        options: [
          { value: 'a', label: '方向 A' },
          { value: 'b', label: '方向 B' },
        ],
      },
      { id: 'q2', prompt: '路径备注', type: 'text', optional: true },
    ],
  };
  emitToolResult(env, { card, submission: null });
  const initStateReq = env.posted.find((m) => m.params?.name === 'get_question_state');
  reply(env, initStateReq.id, { structuredContent: { submission: null } });
  await flush();

  const body = env.elements.get('q-body');
  // Open "其他" on single-choice q1 and fire two rapid Ctrl+V pastes -> only ONE RPC should be issued.
  body.querySelector('[data-qid="q1"]').querySelectorAll('.q-opt')[2].click();
  const q1Ta = body.querySelector('[data-qid="q1"] .q-textarea');
  const clipCalls = () => env.posted.filter((m) => m.params?.name === 'read_clipboard_files');
  q1Ta.dispatch('paste', { clipboardData: { getData: () => '', files: [{ name: 'shot.png' }], types: ['Files'] } });
  q1Ta.dispatch('paste', { clipboardData: { getData: () => '', files: [{ name: 'shot.png' }], types: ['Files'] } });
  assert.equal(clipCalls().length, 1, 'concurrent paste must be deduplicated while first clipboard RPC is in flight');

  // User switches back to preset Option B while clipboard RPC is still pending -> late screenshot must NOT clobber Option B!
  body.querySelector('[data-qid="q1"]').querySelectorAll('.q-opt')[1].click();
  reply(env, clipCalls()[0].id, {
    structuredContent: {
      kind: 'image',
      items: [{ name: 'clipboard-1.png', path: 'D:\\tmp\\clipboard-1.png', exists: true, isDirectory: false, ext: '.png' }],
    },
  });
  await flush();
  assert.equal(body.querySelector('[data-qid="q1"]').querySelectorAll('.q-opt')[1].classList.contains('selected'), true);
  assert.equal(body.querySelector('[data-qid="q1"]').querySelector('.q-textarea'), null);

  // Pasting a local path into q2 textarea falls back to raw text if read_clipboard_files fails.
  const q2Ta = body.querySelector('[data-qid="q2"] .q-textarea');
  q2Ta.dispatch('paste', {
    clipboardData: { getData: () => 'D:\\repo\\to-be-created.ts', files: [], types: ['text/plain'] },
  });
  assert.equal(clipCalls().length, 2);
  reply(env, clipCalls()[1].id, { isError: true, content: [{ type: 'text', text: '剪贴板被占用' }] });
  await flush();
  assert.equal(body.querySelector('[data-qid="q2"] .q-textarea').value, 'D:\\repo\\to-be-created.ts');

  // Evicted card record on unsavedReceipt retry ("未找到对应的提问卡片定义") must sync and unlock edit button!
  env.elements.get('btn-submit').click();
  const prep = env.posted.filter((m) => m.params?.name === 'submit_question_answer').at(-1);
  reply(env, prep.id, {
    structuredContent: {
      ok: true,
      alreadySubmitted: false,
      formattedText: '回答',
      submission: { deliveryId: 'del-evict', deliveredVia: 'pending', answers: { q1: { selected: ['b'] } }, extraFiles: [], formattedText: '回答' },
    },
  });
  await flush();
  const msgReq = env.posted.find((m) => m.method === 'ui/message');
  reply(env, msgReq.id, {});
  await flush();

  // While commit is still in flight, unsaved warning bar & retry button must NOT flash prematurely.
  assert.equal(body.querySelector('.q-notice'), null, 'unsaved notice must not flash while commit is in flight');
  assert.equal(env.elements.get('btn-retry-delivery').style.display, 'none');

  // First commit fails transiently -> enters unsavedReceipt mode; retry hits evicted-card error -> unlocks edit button!
  const commitTransient = env.posted.filter((m) => m.params?.name === 'submit_question_answer').at(-1);
  assert.equal(commitTransient.params.arguments.cardSnapshot.cardId, 'qcard_paste_guard_01');
  reply(env, commitTransient.id, { isError: true, content: [{ type: 'text', text: '临时写入失败' }] });
  await flush();
  assert.ok(body.querySelector('.q-notice')?.textContent.includes('投递结果尚未保存'));
  assert.equal(env.elements.get('btn-retry-delivery').style.display, 'inline-flex');
  assert.equal(env.elements.get('btn-retry-delivery').textContent, '重试保存回执');
  assert.equal(env.elements.get('btn-retry-delivery').disabled, false);
  assert.equal(env.elements.get('btn-edit-answer').disabled, true);

  env.elements.get('btn-retry-delivery').click();
  const commitEvict = env.posted.filter((m) => m.params?.name === 'submit_question_answer').at(-1);
  reply(env, commitEvict.id, { isError: true, content: [{ type: 'text', text: '未找到对应的提问卡片定义，请重试或直接回复' }] });
  await flush();
  const syncAfterEvict = env.posted.filter((m) => m.params?.name === 'get_question_state').at(-1);
  assert.ok(syncAfterEvict);
  reply(env, syncAfterEvict.id, { structuredContent: { submission: null } });
  await flush();
  assert.equal(env.elements.get('btn-edit-answer').disabled, false);
  assert.equal(env.elements.get('btn-retry-delivery').style.display, 'none');
});

test('question card avoids unsaved notice flash on normal submit and exposes accessible attachment & indicator markup', async () => {
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { message: {} });
  await flush();

  const card = {
    cardId: 'qcard_no_flash_a11y',
    title: '提交无闪与无障碍回归',
    files: [{ name: 'spec.md', path: 'D:\\repo\\spec.md', relativePath: 'spec.md', exists: true, isDirectory: false, ext: '.md' }],
    questions: [
      {
        id: 'q1',
        prompt: '选择一个方案',
        type: 'single',
        allowCustom: true,
        recommended: 'a',
        options: [
          { value: 'a', label: '方案 A' },
          { value: 'b', label: '方案 B' },
        ],
      },
    ],
  };
  emitToolResult(env, { card, submission: null });
  const initStateReq = env.posted.find((m) => m.params?.name === 'get_question_state');
  reply(env, initStateReq.id, { structuredContent: { submission: null } });
  await flush();

  const body = env.elements.get('q-body');
  const indicators = body.querySelectorAll('.q-opt-indicator');
  assert.equal(indicators.length, 3);
  assert.equal(indicators.every((el) => el.getAttribute('aria-hidden') === 'true'), true);

  const refIcon = env.elements.get('ref-files-list').querySelector('.file-chip')?.children[0];
  assert.equal(refIcon?.getAttribute('aria-hidden'), 'true');

  // Paste an extra attachment and verify remove button aria-label includes the file name.
  env.elements.get('btn-paste-global').click();
  const clipReq = env.posted.find((m) => m.params?.name === 'read_clipboard_files');
  reply(env, clipReq.id, {
    structuredContent: {
      kind: 'files',
      items: [{ name: 'notes.pdf', path: 'D:\\repo\\notes.pdf', relativePath: 'notes.pdf', exists: true, isDirectory: false, ext: '.pdf' }],
    },
  });
  await flush();
  const rmBtn = env.elements.get('extra-files-list').querySelector('.file-chip-btn.remove');
  assert.ok(rmBtn);
  assert.equal(rmBtn.getAttribute('aria-label'), '移除附件 notes.pdf');
  const chipBtns = env.elements.get('extra-files-list').querySelectorAll('.file-chip-btn');
  assert.equal(chipBtns[0].getAttribute('aria-label'), '定位 notes.pdf');

  // Normal submit: neither in-flight commit nor settled state shows the unsaved warning bar or retry button.
  env.elements.get('btn-submit').click();
  const prep = env.posted.filter((m) => m.params?.name === 'submit_question_answer').at(-1);
  reply(env, prep.id, {
    structuredContent: {
      ok: true,
      alreadySubmitted: false,
      formattedText: '回答 A',
      submission: { deliveryId: 'del-clean', deliveredVia: 'pending', answers: { q1: { selected: ['a'] } }, extraFiles: [], formattedText: '回答 A' },
    },
  });
  await flush();
  const msgReq = env.posted.find((m) => m.method === 'ui/message');
  reply(env, msgReq.id, {});
  await flush();

  assert.equal(body.querySelector('.q-notice'), null);
  assert.equal(env.elements.get('btn-retry-delivery').style.display, 'none');

  const commitReq = env.posted.filter((m) => m.params?.name === 'submit_question_answer').at(-1);
  reply(env, commitReq.id, {
    structuredContent: {
      ok: true,
      submission: { deliveryId: 'del-clean', deliveredVia: 'message', answers: { q1: { selected: ['a'] } }, extraFiles: [], formattedText: '回答 A' },
    },
  });
  await flush();
  assert.equal(body.querySelector('.q-notice'), null);
  assert.equal(env.elements.get('btn-retry-delivery').style.display, 'none');
  assert.equal(env.elements.get('btn-edit-answer').disabled, false);
});

test('question card ignores file-chip button dblclick and resizes iframe when textarea is resized', async () => {
  const env = createPageSandbox(getTarget('question'));
  const observed = [];
  let textareaCallback = null;
  let disconnectCount = 0;
  env.sandbox.ResizeObserver = class {
    constructor(cb) {
      textareaCallback = cb;
    }
    observe(target) {
      observed.push(target);
    }
    disconnect() {
      disconnectCount += 1;
    }
  };

  answerInitialize(env, { message: {} }, { theme: 'light', containerDimensions: { maxHeight: 600 } });
  await flush();

  emitToolResult(env, {
    card: {
      cardId: 'qcard_ux_01',
      title: '芯片与文本框交互',
      files: [{ name: 'spec.md', path: 'D:\\repo\\spec.md', exists: true, isDirectory: false, fileUri: 'file:///D:/repo/spec.md', ext: '.md' }],
      questions: [{ id: 'q1', prompt: '补充说明', type: 'text' }],
    },
    submission: null,
  });

  // Double-clicking button inside .file-chip must not trigger chip dblclick reveal; direct chip dblclick still reveals.
  const chip = env.elements.get('ref-files-list').querySelector('.file-chip');
  const chipBtn = chip.querySelector('.file-chip-btn');
  const revealCountBefore = env.posted.filter((m) => m.params?.name === 'reveal_in_explorer').length;
  chip.dispatch('dblclick', { target: chipBtn });
  assert.equal(env.posted.filter((m) => m.params?.name === 'reveal_in_explorer').length, revealCountBefore);
  chip.dispatch('dblclick');
  assert.equal(env.posted.filter((m) => m.params?.name === 'reveal_in_explorer').length, revealCountBefore + 1);

  // Textarea resize observer watches rendered .q-textarea and expands iframe height when body scrollHeight grows.
  const ta = env.elements.get('q-body').querySelector('.q-textarea');
  assert.equal(observed.length, 1);
  assert.strictEqual(observed[0], ta);
  env.elements.get('qcard').scrollHeight = 240;
  env.elements.get('q-body').clientHeight = 120;
  env.elements.get('q-body').scrollHeight = 210;
  textareaCallback();
  const lastSize = env.posted.filter((m) => m.method === 'ui/notifications/size-changed').at(-1);
  assert.equal(lastSize.params.height, 330);

  // Teardown disconnects textarea ResizeObserver cleanly.
  const disconnectsBeforeTeardown = disconnectCount;
  env.emitWindowMessage({ id: 909, method: 'ui/resource-teardown' });
  assert.equal(disconnectCount, disconnectsBeforeTeardown + 1);
});

test('question card renders tool-result isError, blocks premature submit while pasting, and ignores UNC paste text', async () => {
  // 1) tool-result isError cancels loading placeholder and renders error message.
  const errEnv = createPageSandbox(getTarget('question'));
  answerInitialize(errEnv, { message: {} }, { theme: 'dark' });
  await flush();

  const sizeBefore = errEnv.posted.filter((m) => m.method === 'ui/notifications/size-changed').length;
  errEnv.elements.get('qcard').scrollHeight = 148;
  emitToolResultParams(errEnv, {
    isError: true,
    content: [{ type: 'text', text: '提问卡片参数校验失败：\n- 缺少 questions' }],
  });
  assert.equal(errEnv.elements.get('q-title').textContent, '提问卡片加载失败');
  const errEmpty = errEnv.elements.get('q-body').querySelector('.q-empty');
  assert.ok(errEmpty);
  assert.ok(errEmpty.textContent.includes('提问卡片参数校验失败'));
  assert.ok(errEnv.posted.filter((m) => m.method === 'ui/notifications/size-changed').length > sizeBefore);

  // 2) While read_clipboard_files is in-flight, submit buttons are disabled and Ctrl+Enter is blocked so attachments are never lost.
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    card: {
      cardId: 'qcard_paste_race_01',
      title: '粘贴与提交竞态',
      files: [],
      questions: [{ id: 'q1', prompt: '补充说明', type: 'text' }],
    },
    submission: null,
  });

  // UNC text paste in textarea or document must NOT be intercepted or call read_clipboard_files.
  const ta = env.elements.get('q-body').querySelector('.q-textarea');
  let uncPrevented = false;
  ta.dispatch('paste', {
    clipboardData: {
      files: [],
      types: ['text/plain'],
      getData: () => '\\\\offline-host\\share\\spec.md',
    },
    preventDefault() { uncPrevented = true; },
  });
  assert.equal(uncPrevented, false);
  assert.equal(env.posted.filter((m) => m.params?.name === 'read_clipboard_files').length, 0);

  let docUncPrevented = false;
  env.emitDocumentEvent('paste', {
    target: env.sandbox.document.body,
    clipboardData: {
      files: [],
      types: ['text/plain'],
      getData: () => '\\\\offline-host\\share\\spec.md:10',
    },
    preventDefault() { docUncPrevented = true; },
  });
  assert.equal(docUncPrevented, false);
  assert.equal(env.posted.filter((m) => m.params?.name === 'read_clipboard_files').length, 0);

  // Start screenshot paste (RPC stays pending).
  ta.dispatch('paste', {
    clipboardData: { files: [{}], types: ['Files'], getData: () => '' },
  });
  const clipReq = env.posted.find((m) => m.params?.name === 'read_clipboard_files');
  assert.ok(clipReq);
  assert.equal(env.elements.get('btn-submit').disabled, true);
  assert.equal(env.elements.get('btn-attach').disabled, true);

  // Pressing Ctrl+Enter while pasting must NOT fire submit_question_answer and must notify user.
  env.emitWindowEvent('keydown', { ctrlKey: true, key: 'Enter' });
  assert.equal(env.posted.filter((m) => m.params?.name === 'submit_question_answer').length, 0);
  assert.ok(env.elements.get('status-bar').textContent.includes('正在读取剪贴板附件'));

  // Clipboard RPC completes with pasted screenshot -> chip attaches and buttons re-enable.
  reply(env, clipReq.id, {
    structuredContent: {
      kind: 'image',
      items: [{ name: 'shot.png', path: 'C:\\data\\pasted-images\\shot.png', exists: true, isDirectory: false, ext: '.png' }],
    },
  });
  await flush();
  assert.equal(env.elements.get('btn-submit').disabled, false);
  assert.equal(env.elements.get('btn-attach').disabled, false);

  // Submitting now includes the pasted screenshot instead of dropping it.
  env.elements.get('btn-submit').click();
  const submitReq = env.posted.find((m) => m.params?.name === 'submit_question_answer');
  assert.ok(submitReq);
  assert.deepEqual(JSON.parse(JSON.stringify(submitReq.params.arguments.answers.q1.files)), ['C:\\data\\pasted-images\\shot.png']);
});

test('question card keeps textarea DOM intact on validation error, locks extra-files-bar while submitting, and sets aria-pressed', async () => {
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    card: {
      cardId: 'qcard_focus_preserve_01',
      title: '焦点保持测试',
      files: [],
      questions: [
        { id: 'q1', prompt: '必选题', type: 'single', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
        { id: 'q2', prompt: '补充', type: 'text', optional: true },
      ],
    },
    submission: null,
  });

  const body = env.elements.get('q-body');
  const opts = body.querySelectorAll('.q-opt');
  assert.equal(opts[0].getAttribute('aria-pressed'), 'false');
  opts[0].click();
  assert.equal(body.querySelectorAll('.q-opt')[0].getAttribute('aria-pressed'), 'true');
  assert.equal(body.querySelectorAll('.q-opt')[1].getAttribute('aria-pressed'), 'false');

  // Keep reference to live textarea and caret selection before triggering a failed Ctrl+Enter submit.
  const taBefore = body.querySelector('.q-textarea');
  taBefore.value = '正在输入的草稿';
  taBefore.dispatch('input');
  taBefore.setSelectionRange(2, 5, 'forward');
  taBefore.focus();

  env.emitWindowEvent('keydown', { ctrlKey: true, key: 'Enter' });
  assert.equal(env.elements.get('q-body').inert, true);
  assert.equal(env.elements.get('extra-files-bar').inert, true);
  assert.equal(env.elements.get('btn-paste-global').disabled, true);
  assert.strictEqual(
    env.sandbox.document.activeElement,
    env.sandbox.document.body,
    'setting q-body.inert=true must simulate browser Focus Fixup blur'
  );

  const submitReq = env.posted.find((m) => m.params?.name === 'submit_question_answer');
  reply(env, submitReq.id, { isError: true, content: [{ type: 'text', text: '请先回答必填问题：必选题' }] });
  await flush();

  assert.equal(env.elements.get('q-body').inert, false);
  assert.equal(env.elements.get('extra-files-bar').inert, false);
  assert.equal(env.elements.get('btn-submit').disabled, false);
  assert.equal(env.elements.get('btn-paste-global').disabled, false);
  assert.strictEqual(body.querySelector('.q-textarea'), taBefore, 'Validation error must not recreate textarea DOM');
  assert.equal(taBefore.isConnected, true);
  assert.strictEqual(env.sandbox.document.activeElement, taBefore);
  assert.equal(taBefore.selectionStart, 2);
  assert.equal(taBefore.selectionEnd, 5);
  assert.equal(taBefore.selectionDirection, 'forward');
});

test('question card preserves keyboard focus across multi-select and optional Other toggles', async () => {
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    card: {
      cardId: 'qcard_multi_focus_01',
      title: '键盘焦点连贯性',
      files: [],
      questions: [
        {
          id: 'm1',
          prompt: '选择多个能力',
          type: 'multi',
          optional: true,
          options: [
            { value: 'a"1', label: '能力 A' },
            { value: 'b', label: '能力 B' },
          ],
        },
      ],
    },
    submission: null,
  });

  const body = env.elements.get('q-body');
  const firstOptBefore = body.querySelectorAll('.q-opt')[0];
  firstOptBefore.focus();
  firstOptBefore.click();
  const firstOptAfter = body.querySelectorAll('.q-opt')[0];
  assert.strictEqual(firstOptAfter, firstOptBefore);
  assert.equal(firstOptAfter.getAttribute('aria-pressed'), 'true');
  assert.strictEqual(env.sandbox.document.activeElement, firstOptAfter);

  const otherBefore = body.querySelectorAll('.q-opt')[2];
  otherBefore.focus();
  otherBefore.click();
  const openedTa = body.querySelector('.q-textarea');
  assert.ok(openedTa);
  assert.strictEqual(env.sandbox.document.activeElement, openedTa);

  // Closing Other should keep focus on the Other toggle button instead of dropping to body.
  const otherOpen = body.querySelectorAll('.q-opt')[2];
  otherOpen.focus();
  otherOpen.click();
  assert.equal(body.querySelector('.q-textarea'), null);
  const otherClosed = body.querySelectorAll('.q-opt')[2];
  assert.strictEqual(env.sandbox.document.activeElement, otherClosed);
});

test('question card scrolls and routes focus to first missing required question on submit button click while preserving textarea Ctrl+Enter caret', async () => {
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    card: {
      cardId: 'qcard_invalid_focus_01',
      title: '漏填引导测试',
      files: [],
      questions: [
        {
          id: 'q1',
          prompt: '必选题一',
          type: 'single',
          allowCustom: true,
          options: [
            { value: 'a', label: 'A' },
            { value: 'b', label: 'B' },
          ],
        },
        { id: 'q2', prompt: '必填文本', type: 'text' },
      ],
    },
    submission: null,
  });

  const body = env.elements.get('q-body');
  const q1Block = body.querySelectorAll('.q-item')[0];
  let q1Scrolled = null;
  q1Block.scrollIntoView = (opts) => {
    q1Scrolled = opts;
  };

  // 1) Clicking submit button with q1 unanswered validates locally in 0ms (no RPC), scrolls q1 into view, and moves focus to q1's first option.
  const btnSubmit = env.elements.get('btn-submit');
  btnSubmit.focus();
  btnSubmit.click();
  await flush();
  assert.equal(env.posted.filter((m) => m.params?.name === 'submit_question_answer').length, 0);
  assert.equal(q1Scrolled?.block, 'nearest');
  assert.strictEqual(env.sandbox.document.activeElement, q1Block.querySelector('.q-opt'));

  // 2) Pressing Ctrl+Enter from q2 textarea while q1 is STILL unanswered scrolls q1 into view but keeps caret in q2 textarea!
  const q2Ta = body.querySelectorAll('.q-item')[1].querySelector('.q-textarea');
  q2Ta.value = '草稿内容';
  q2Ta.dispatch('input');
  q2Ta.setSelectionRange(1, 3, 'forward');
  q2Ta.focus();
  q1Scrolled = null;
  env.emitWindowEvent('keydown', { ctrlKey: true, key: 'Enter' });
  await flush();
  assert.equal(env.posted.filter((m) => m.params?.name === 'submit_question_answer').length, 0);
  assert.equal(q1Scrolled?.block, 'nearest');
  assert.strictEqual(env.sandbox.document.activeElement, q2Ta);
  assert.equal(q2Ta.selectionStart, 1);
  assert.equal(q2Ta.selectionEnd, 3);
  assert.equal(q2Ta.selectionDirection, 'forward');

  // 3) Opening q1 "其他" (left blank) and clicking submit routes focus straight to q1's open textarea.
  q1Block.querySelectorAll('.q-opt')[2].click();
  const liveQ1Block = body.querySelectorAll('.q-item')[0];
  let customScrolled = null;
  liveQ1Block.scrollIntoView = (opts) => {
    customScrolled = opts;
  };
  btnSubmit.focus();
  btnSubmit.click();
  await flush();
  assert.equal(env.posted.filter((m) => m.params?.name === 'submit_question_answer').length, 0);
  assert.equal(customScrolled?.block, 'nearest');
  assert.strictEqual(env.sandbox.document.activeElement, liveQ1Block.querySelector('.q-textarea'));

  // 4) Answering q1 and leaving required text q2 empty -> clicking attach routes focus to q2's textarea.
  liveQ1Block.querySelectorAll('.q-opt')[0].click();
  const liveQ2Block = body.querySelectorAll('.q-item')[1];
  const liveQ2Ta = liveQ2Block.querySelector('.q-textarea');
  liveQ2Ta.value = '   ';
  liveQ2Ta.dispatch('input');
  let q2Scrolled = null;
  liveQ2Block.scrollIntoView = (opts) => {
    q2Scrolled = opts;
  };
  const btnAttach = env.elements.get('btn-attach');
  btnAttach.focus();
  btnAttach.click();
  await flush();
  assert.equal(env.posted.filter((m) => m.params?.name === 'submit_question_answer').length, 0);
  assert.equal(q2Scrolled?.block, 'nearest');
  assert.strictEqual(env.sandbox.document.activeElement, liveQ2Ta);
});

test('question card restores focus when hiding edit/cancel buttons or removing per-question and global attachment chips', async () => {
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  const fileItem = (name) => ({
    name,
    path: `D:\\repo\\${name}`,
    exists: true,
    isDirectory: false,
    ext: '.txt',
  });

  emitToolResult(env, {
    card: {
      cardId: 'qcard_focus_fallback_01',
      title: '隐藏与删附件焦点回落',
      files: [],
      questions: [
        {
          id: 'q1',
          prompt: '方案选择',
          type: 'single',
          allowCustom: true,
          options: [
            { value: 'a', label: '方案 A' },
            { value: 'b', label: '方案 B' },
          ],
        },
      ],
    },
    submission: {
      deliveryId: 'd-1',
      deliveredVia: 'message',
      answers: {
        q1: {
          selected: [],
          custom: '自定义说明',
          files: [fileItem('a.txt'), fileItem('b.txt'), fileItem('c.txt')],
        },
      },
      extraFiles: [fileItem('e1.txt'), fileItem('e2.txt')],
      formattedText: '【回答】',
    },
  });

  const btnEdit = env.elements.get('btn-edit-answer');
  const btnCancel = env.elements.get('btn-cancel-edit');
  const btnPasteGlobal = env.elements.get('btn-paste-global');
  const body = env.elements.get('q-body');
  const extraList = env.elements.get('extra-files-list');
  const extraBar = env.elements.get('extra-files-bar');

  // 1) Clicking "修改重填" hides btn-edit-answer and routes focus to q1's open custom textarea (never body).
  btnEdit.focus();
  assert.strictEqual(env.sandbox.document.activeElement, btnEdit);
  btnEdit.click();
  assert.equal(btnEdit.style.display, 'none');
  assert.strictEqual(env.sandbox.document.activeElement, body.querySelector('.q-textarea'));

  // 2) Removing per-question chips keeps focus on neighbor remove button, then falls back to textarea.
  let rmBtns = body.querySelectorAll('.file-chip-btn.remove');
  assert.equal(rmBtns.length, 3);
  rmBtns[1].focus();
  rmBtns[1].click(); // remove b.txt -> focus moves to c.txt remove button
  rmBtns = body.querySelectorAll('.file-chip-btn.remove');
  assert.equal(rmBtns.length, 2);
  assert.strictEqual(env.sandbox.document.activeElement, rmBtns[1]);
  assert.ok(rmBtns[1].getAttribute('aria-label').includes('c.txt'));

  rmBtns[1].click(); // remove c.txt (last) -> focus moves to previous a.txt remove button
  rmBtns = body.querySelectorAll('.file-chip-btn.remove');
  assert.equal(rmBtns.length, 1);
  assert.strictEqual(env.sandbox.document.activeElement, rmBtns[0]);
  assert.ok(rmBtns[0].getAttribute('aria-label').includes('a.txt'));

  rmBtns[0].click(); // remove a.txt (only remaining) -> focus falls back to q1 textarea
  assert.equal(body.querySelectorAll('.file-chip-btn.remove').length, 0);
  assert.strictEqual(env.sandbox.document.activeElement, body.querySelector('.q-textarea'));

  // 3) Removing global extraFiles chips moves to neighbor remove button, then clears DOM and falls back to btn-paste-global.
  let extraRm = extraList.querySelectorAll('.file-chip-btn.remove');
  assert.equal(extraRm.length, 2);
  extraRm[0].focus();
  extraRm[0].click(); // remove e1.txt -> focus moves to e2.txt remove button
  extraRm = extraList.querySelectorAll('.file-chip-btn.remove');
  assert.equal(extraRm.length, 1);
  assert.strictEqual(env.sandbox.document.activeElement, extraRm[0]);
  assert.ok(extraRm[0].getAttribute('aria-label').includes('e2.txt'));

  extraRm[0].click(); // remove last extra file -> extra-files-list cleared & hidden, focus moves to btn-paste-global
  assert.equal(extraList.children.length, 0);
  assert.equal(extraBar.style.display, 'none');
  assert.strictEqual(env.sandbox.document.activeElement, btnPasteGlobal);

  // 4) Clicking "取消修改" hides btn-cancel-edit and returns focus to btn-edit-answer.
  btnCancel.focus();
  assert.strictEqual(env.sandbox.document.activeElement, btnCancel);
  btnCancel.click();
  assert.equal(btnCancel.style.display, 'none');
  assert.equal(btnEdit.style.display, 'inline-flex');
  assert.strictEqual(env.sandbox.document.activeElement, btnEdit);

  // 5) When first question has no customOpen (preset selection), "修改重填" routes focus to the first option button.
  emitToolResult(env, {
    card: {
      cardId: 'qcard_focus_fallback_02',
      title: '预设选项焦点回落',
      files: [],
      questions: [
        {
          id: 'q1',
          prompt: '单选',
          type: 'single',
          options: [
            { value: 'a', label: 'A' },
            { value: 'b', label: 'B' },
          ],
        },
      ],
    },
    submission: {
      deliveryId: 'd-2',
      deliveredVia: 'message',
      answers: { q1: { selected: ['b'], custom: '', files: [] } },
      extraFiles: [],
      formattedText: '【回答】',
    },
  });
  btnEdit.focus();
  btnEdit.click();
  assert.strictEqual(env.sandbox.document.activeElement, body.querySelector('.q-opt'));
});

test('question card refreshes ref-files chips after connect capability downgrade, differentiates receipt tones, and restores focus after pick/paste', async () => {
  // 1) P0-1: tool-result arrives before rpc.connect() resolves without preview capability.
  const env = createPageSandbox(getTarget('question'));
  const card = {
    cardId: 'qcard_race_and_tones_01',
    title: '能力竞态与回执语义色',
    files: [
      {
        name: 'design.md',
        path: 'D:\\repo\\design.md',
        exists: true,
        isDirectory: false,
        ext: '.md',
        fileUri: 'file:///D:/repo/design.md',
      },
    ],
    questions: [
      {
        id: 'q1',
        prompt: '补充说明',
        type: 'text',
      },
      {
        id: 'q2',
        prompt: '其他备注',
        type: 'text',
        optional: true,
      },
    ],
  };
  emitToolResult(env, { card, submission: null });
  const initStateReq = env.posted.find((m) => m.params?.name === 'get_question_state');
  if (initStateReq) {
    reply(env, initStateReq.id, { structuredContent: { submission: null } });
  }
  await flush();

  const refList = env.elements.get('ref-files-list');
  assert.equal(refList.querySelector('.file-chip-btn')?.textContent, '预览');

  // Host connect completes with empty hostCapabilities -> canPreview() becomes false.
  answerInitialize(env, {}, { theme: 'dark' });
  await flush();
  assert.equal(refList.querySelector('.file-chip-btn')?.textContent, '定位');

  // 2) P1-3: focus recovery after disabling buttons during pickLocalFiles / pasteClipboardFiles.
  const btnPickGlobal = env.elements.get('btn-pick-global');
  const btnPasteGlobal = env.elements.get('btn-paste-global');
  const body = env.elements.get('q-body');

  btnPickGlobal.focus();
  btnPickGlobal.click();
  // Simulate browser dropping focus to body when button becomes disabled.
  env.sandbox.document.activeElement = env.sandbox.document.body;
  const pickReq1 = env.posted.filter((m) => m.params?.name === 'pick_local_files').at(-1);
  reply(env, pickReq1.id, { structuredContent: { cancelled: true, items: [] } });
  await flush();
  assert.strictEqual(env.sandbox.document.activeElement, btnPickGlobal);

  const perQPick = body.querySelector('.q-pick-btn');
  perQPick.focus();
  perQPick.click();
  env.sandbox.document.activeElement = env.sandbox.document.body;
  const pickReq2 = env.posted.filter((m) => m.params?.name === 'pick_local_files').at(-1);
  reply(env, pickReq2.id, { structuredContent: { cancelled: true, items: [] } });
  await flush();
  assert.strictEqual(env.sandbox.document.activeElement, body.querySelector('.q-pick-btn'));

  btnPasteGlobal.focus();
  btnPasteGlobal.click();
  env.sandbox.document.activeElement = env.sandbox.document.body;
  const pasteReq1 = env.posted.filter((m) => m.params?.name === 'read_clipboard_files').at(-1);
  reply(env, pasteReq1.id, {
    structuredContent: {
      kind: 'files',
      items: [{ name: 'extra.txt', path: 'D:\\repo\\extra.txt', exists: true, isDirectory: false, ext: '.txt' }],
    },
  });
  await flush();
  assert.strictEqual(env.sandbox.document.activeElement, btnPasteGlobal);

  // 3) P1-1: receipt status semantic classes and failed notice bar.
  const qcardEl = env.elements.get('qcard');
  const badgeEl = env.elements.get('q-kind-badge');
  const showReceiptState = (cardId, deliveredVia) => {
    emitToolResult(env, {
      card: { ...card, cardId },
      submission: {
        deliveryId: `del-${deliveredVia}`,
        deliveredVia,
        answers: { q1: { text: 'OK', files: [] } },
        extraFiles: [],
        formattedText: 'OK',
      },
    });
  };

  showReceiptState('qcard_tone_msg', 'message');
  assert.equal(qcardEl.className, 'qcard settled');
  assert.equal(body.querySelector('.q-notice'), null);

  showReceiptState('qcard_tone_ctx', 'context');
  assert.equal(qcardEl.className, 'qcard receipt-warning');
  assert.equal(badgeEl.textContent, '已引用到对话 · 待发送');

  showReceiptState('qcard_tone_clip', 'clipboard');
  assert.equal(qcardEl.className, 'qcard receipt-warning');
  assert.equal(badgeEl.textContent, '已复制 · 待粘贴发送');

  showReceiptState('qcard_tone_pend', 'pending');
  assert.equal(qcardEl.className, 'qcard receipt-warning');
  assert.ok(body.querySelector('.q-notice'));
  assert.equal(body.querySelector('.q-notice').classList.contains('danger'), false);

  showReceiptState('qcard_tone_fail', 'failed');
  assert.equal(qcardEl.className, 'qcard receipt-failed');
  assert.equal(badgeEl.textContent, '未发送');
  const failNotice = body.querySelector('.q-notice.danger');
  assert.ok(failNotice);
  assert.match(failNotice.textContent, /重试发送/);
});

test('question card blocks paste and Ctrl+Enter while image lightbox modal is open', async () => {
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    card: {
      cardId: 'qcard_lightbox_guard_01',
      title: '灯箱快捷键拦截',
      files: [
        {
          name: 'shot.png',
          path: 'D:\\repo\\shot.png',
          relativePath: 'shot.png',
          exists: true,
          isDirectory: false,
          ext: '.png',
          size: 120,
          thumbDataUrl: 'data:image/png;base64,AA==',
        },
      ],
      questions: [
        {
          id: 'q1',
          prompt: '确认结果',
          type: 'single',
          options: [
            { value: 'ok', label: '通过' },
            { value: 'no', label: '打回' },
          ],
          recommended: 'ok',
        },
      ],
    },
    submission: null,
  });

  const thumbBtn = env.elements.get('ref-files-list').querySelector('.file-chip-thumb-btn');
  assert.ok(thumbBtn);
  thumbBtn.click();

  const lightbox = env.elements.get('img-lightbox');
  assert.equal(lightbox.open, true);

  const countTool = (name) => env.posted.filter((m) => m.params?.name === name).length;
  const pasteBefore = countTool('read_clipboard_files');
  const submitBefore = countTool('submit_question_answer');

  let pastePrevented = false;
  env.emitDocumentEvent('paste', {
    target: lightbox,
    clipboardData: { files: [{}], types: ['Files'], getData: () => '' },
    preventDefault() {
      pastePrevented = true;
    },
  });
  assert.equal(pastePrevented, false);
  assert.equal(countTool('read_clipboard_files'), pasteBefore, 'paste must not penetrate open lightbox');

  let keyPrevented = false;
  env.emitWindowEvent('keydown', {
    key: 'Enter',
    ctrlKey: true,
    target: lightbox,
    preventDefault() {
      keyPrevented = true;
    },
  });
  assert.equal(keyPrevented, false);
  assert.equal(countTool('submit_question_answer'), submitBefore, 'Ctrl+Enter must not submit behind open lightbox');

  // Closing the lightbox restores paste and Ctrl+Enter shortcuts.
  env.elements.get('btn-lightbox-close').click();
  assert.equal(lightbox.open, false);

  env.emitDocumentEvent('paste', {
    target: env.sandbox.document.body,
    clipboardData: { files: [{}], types: ['Files'], getData: () => '' },
    preventDefault() {
      pastePrevented = true;
    },
  });
  assert.equal(pastePrevented, true);
  assert.equal(countTool('read_clipboard_files'), pasteBefore + 1);
  const clipReq = env.posted.filter((m) => m.params?.name === 'read_clipboard_files').at(-1);
  reply(env, clipReq.id, { structuredContent: { kind: 'empty', items: [] } });
  await flush();

  env.emitWindowEvent('keydown', {
    key: 'Enter',
    ctrlKey: true,
    target: env.sandbox.document.body,
    preventDefault() {
      keyPrevented = true;
    },
  });
  assert.equal(keyPrevented, true);
  assert.equal(countTool('submit_question_answer'), submitBefore + 1);
});

test('question lightbox shows inline error on failure without empty src, and required validation flags invalid blocks with aria-invalid', async () => {
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    card: {
      cardId: 'qcard_lightbox_and_validation',
      title: '灯箱与校验回归',
      files: [{ name: 'big.webp', path: 'D:\\imgs\\big.webp', exists: true, isDirectory: false, ext: '.webp' }],
      questions: [
        {
          id: 'q1',
          prompt: '必选题一',
          type: 'single',
          options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }],
        },
        {
          id: 'q2',
          prompt: '必填文本',
          type: 'text',
        },
      ],
    },
    submission: null,
  });

  // Fail initial thumbnail so cache has no thumb, then open lightbox and fail high-res preview.
  const thumbReq = env.posted.filter((m) => m.params?.name === 'get_image_preview').at(-1);
  reply(env, thumbReq.id, { isError: true, content: [{ type: 'text', text: '图片体积过大' }] });
  await flush();

  const thumbBtn = env.elements.get('ref-files-list').querySelector('.file-chip-thumb-btn');
  thumbBtn.click();
  const lightboxImg = env.elements.get('img-lightbox-img');
  const lightboxLoading = env.elements.get('img-lightbox-loading');
  assert.equal(lightboxImg.getAttribute('src'), null, 'missing thumb must remove src attribute instead of setting empty src');
  assert.equal(lightboxImg.style.display, 'none');

  const hiResReq = env.posted.filter((m) => m.params?.name === 'get_image_preview').at(-1);
  reply(env, hiResReq.id, { isError: true, content: [{ type: 'text', text: '图片体积过大，请使用默认程序查看' }] });
  await flush();

  assert.equal(lightboxLoading.style.display, 'flex');
  assert.equal(lightboxLoading.classList.contains('error'), true);
  assert.equal(lightboxLoading.getAttribute('role'), 'alert');
  assert.match(lightboxLoading.textContent, /图片体积过大/);
  assert.equal(lightboxLoading.querySelector('button')?.textContent, '重试');
  assert.equal(env.elements.get('status-bar').classList.contains('show'), false, 'lightbox failure must not rely on inert outer status bar');

  env.elements.get('btn-lightbox-close').click();
  assert.equal(env.elements.get('img-lightbox').open, false);

  // Trigger Ctrl+Enter submit from q2 textarea while both q1 and q2 are empty:
  // q2 textarea gets aria-invalid="true" & aria-describedby immediately via client pre-validation;
  // q1 role="group" must NOT carry aria-invalid, and q1 option buttons receive aria-describedby.
  const bodyEl = env.elements.get('q-body');
  const blocks = bodyEl.querySelectorAll('.q-item');
  const q1Opts = blocks[0].querySelector('.q-options');
  const q1OptBtns = blocks[0].querySelectorAll('.q-opt');
  const q2Textarea = blocks[1].querySelector('.q-textarea');
  assert.equal(q1Opts.getAttribute('aria-invalid'), null);
  assert.equal(q2Textarea.getAttribute('aria-invalid'), 'false');
  assert.equal(q1Opts.getAttribute('aria-describedby'), null);
  assert.equal(q1OptBtns.every((b) => b.getAttribute('aria-describedby') === null), true);

  q2Textarea.focus();
  env.emitWindowEvent('keydown', { key: 'Enter', ctrlKey: true, target: q2Textarea });
  await flush();
  assert.equal(env.posted.filter((m) => m.params?.name === 'submit_question_answer').length, 0);

  assert.equal(blocks[0].classList.contains('invalid'), true);
  assert.equal(blocks[1].classList.contains('invalid'), true);
  const q1ErrId = blocks[0].querySelector('.q-error-msg')?.id;
  const q2ErrId = blocks[1].querySelector('.q-error-msg')?.id;
  assert.ok(q1ErrId);
  assert.ok(q2ErrId);
  assert.equal(q1Opts.getAttribute('aria-invalid'), null, 'role="group" must not set aria-invalid');
  assert.equal(q1Opts.getAttribute('aria-describedby'), null);
  assert.equal(
    q1OptBtns.every((b) => b.getAttribute('aria-describedby') === q1ErrId && b.getAttribute('aria-invalid') === null),
    true
  );
  assert.equal(q2Textarea.getAttribute('aria-invalid'), 'true');
  assert.equal(q2Textarea.getAttribute('aria-describedby'), q2ErrId);
  assert.strictEqual(env.sandbox.document.activeElement, q2Textarea, 'Ctrl+Enter keeps caret in active textarea');

  // Typing in q2 clears only q2's invalid state in-place without dropping q1's flag.
  q2Textarea.value = '补充说明';
  q2Textarea.dispatch('input');
  assert.equal(blocks[1].classList.contains('invalid'), false);
  assert.equal(blocks[1].querySelector('.q-error-msg'), null);
  assert.equal(q2Textarea.getAttribute('aria-invalid'), 'false');
  assert.equal(q2Textarea.getAttribute('aria-describedby'), null);
  assert.equal(blocks[0].classList.contains('invalid'), true);

  // Selecting an option on q1 clears q1's invalid state and aria-describedby on options.
  blocks[0].querySelector('.q-opt').click();
  const freshBlocks = bodyEl.querySelectorAll('.q-item');
  assert.equal(freshBlocks[0].classList.contains('invalid'), false);
  assert.equal(freshBlocks[0].querySelector('.q-options').getAttribute('aria-invalid'), null);
  assert.equal(
    freshBlocks[0].querySelectorAll('.q-opt').every((b) => b.getAttribute('aria-describedby') === null),
    true
  );
});

test('question lightbox closes ctxMenu, shows in-dialog action feedback + ariaNotify, restores settled focus, and locks cancel-edit during async attach', async () => {
  const env = createPageSandbox(getTarget('question'));
  const ariaNotes = [];
  let docFocused = true;
  env.sandbox.document.hasFocus = () => docFocused;
  env.sandbox.document.ariaNotify = (msg, opts) => ariaNotes.push({ msg, priority: opts?.priority });

  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  const card = {
    cardId: 'qcard_p0_p1_regressions',
    title: '灯箱反馈与焦点回归',
    files: [{ name: 'shot.png', path: 'D:\\imgs\\shot.png', exists: true, isDirectory: false, ext: '.png' }],
    questions: [{ id: 'q1', prompt: '补充说明', type: 'text' }],
  };
  emitToolResult(env, { card, submission: null });

  // Verify dead class has-thumb is removed and per-question buttons reuse shared .mini-btn.
  const refChip = env.elements.get('ref-files-list').querySelector('.file-chip');
  assert.equal(refChip.classList.contains('has-thumb'), false);
  const perQPaste = env.elements.get('q-body').querySelector('.q-paste-btn');
  const perQPick = env.elements.get('q-body').querySelector('.q-pick-btn');
  assert.equal(perQPaste.classList.contains('mini-btn'), true);
  assert.equal(perQPick.classList.contains('mini-btn'), true);

  // 1) Right-click chip to open ctx-menu, then click thumb to open lightbox -> ctx-menu closes and height stays expanded (>=460).
  refChip.dispatch('contextmenu', { clientX: 20, clientY: 20 });
  const ctxMenuEl = env.elements.get('ctx-menu');
  assert.equal(ctxMenuEl.classList.contains('open'), true);
  refChip.querySelector('.file-chip-thumb-btn').click();
  assert.equal(env.elements.get('img-lightbox').open, true);
  assert.equal(ctxMenuEl.classList.contains('open'), false);
  const lastSize = env.posted.filter((m) => m.method === 'ui/notifications/size-changed').at(-1);
  assert.ok(lastSize && lastSize.params.height >= 460);

  // 2) Clicking Reveal / Open inside lightbox reports status inside #img-lightbox-status + ariaNotify, NOT inert outer #status-bar.
  const lightboxStatus = env.elements.get('img-lightbox-status');
  const outerStatus = env.elements.get('status-bar');
  env.elements.get('btn-lightbox-reveal').click();
  const revealReq = env.posted.filter((m) => m.params?.name === 'reveal_in_explorer').at(-1);
  reply(env, revealReq.id, { isError: true, content: [{ type: 'text', text: '文件已移动' }] });
  await flush();
  assert.equal(outerStatus.classList.contains('show'), false);
  assert.equal(lightboxStatus.classList.contains('show'), false);
  assert.equal(lightboxStatus.classList.contains('error'), true);
  assert.match(lightboxStatus.textContent, /定位失败：文件已移动/);
  assert.equal(ariaNotes.at(-1)?.priority, 'high');

  env.elements.get('btn-lightbox-open').click();
  const openReq = env.posted.filter((m) => m.params?.name === 'open_in_system').at(-1);
  reply(env, openReq.id, { structuredContent: { ok: true, mode: 'default' } });
  await flush();
  assert.equal(outerStatus.classList.contains('show'), false);
  assert.equal(lightboxStatus.classList.contains('show'), false);
  assert.equal(lightboxStatus.classList.contains('error'), false);
  assert.match(lightboxStatus.textContent, /已用默认程序打开：shot\.png/);
  assert.equal(ariaNotes.at(-1)?.priority, 'normal');

  env.elements.get('btn-lightbox-close').click();
  assert.equal(lightboxStatus.textContent, '');
  assert.equal(lightboxStatus.classList.contains('error'), false);

  // 3) Submitting via Ctrl+Enter when delivery fails routes focus to #btn-retry-delivery (while document has focus).
  const ta = env.elements.get('q-body').querySelector('.q-textarea');
  ta.value = '测试回答';
  ta.dispatch('input');
  ta.focus();
  env.emitWindowEvent('keydown', { key: 'Enter', ctrlKey: true, target: ta });
  const prepReq = env.posted.filter((m) => m.params?.name === 'submit_question_answer').at(-1);
  reply(env, prepReq.id, {
    structuredContent: {
      ok: true,
      alreadySubmitted: false,
      formattedText: '【回答】\n1. 补充说明\n   → 测试回答',
      submission: {
        deliveryId: 'del-fail-1',
        deliveredVia: 'pending',
        answers: { q1: { text: '测试回答', files: [] } },
        extraFiles: [],
        formattedText: '【回答】\n1. 补充说明\n   → 测试回答',
      },
    },
  });
  await flush();
  // Fail ui/message, ui/update-model-context, and copy_text_to_clipboard -> deliveredVia === 'failed'.
  const msgReq = env.posted.filter((m) => m.method === 'ui/message').at(-1);
  reply(env, msgReq.id, { isError: true });
  await flush();
  const ctxReq = env.posted.filter((m) => m.method === 'ui/update-model-context').at(-1);
  reply(env, ctxReq.id, { isError: true });
  await flush();
  const copyReq = env.posted.filter((m) => m.params?.name === 'copy_text_to_clipboard').at(-1);
  reply(env, copyReq.id, { isError: true, content: [{ type: 'text', text: 'fail' }] });
  await flush();
  const commitReq = env.posted.findLast(
    (m) => m.params?.name === 'submit_question_answer' && m.params.arguments.phase === 'commit'
  );
  assert.ok(commitReq);
  assert.equal(commitReq.params.arguments.deliveredVia, 'failed');
  reply(env, commitReq.id, {
    structuredContent: {
      submission: {
        deliveryId: 'del-fail-1',
        deliveredVia: 'failed',
        answers: { q1: { text: '测试回答', files: [] } },
        extraFiles: [],
        formattedText: '【回答】\n1. 补充说明\n   → 测试回答',
      },
    },
  });
  await flush();
  assert.strictEqual(env.sandbox.document.activeElement, env.elements.get('btn-retry-delivery'));

  // 4) Edit resubmit -> start pick_local_files -> #btn-cancel-edit must be disabled and ignore click while picking.
  const btnEdit = env.elements.get('btn-edit-answer');
  const btnCancel = env.elements.get('btn-cancel-edit');
  btnEdit.click();
  assert.equal(btnCancel.style.display, 'inline-flex');
  assert.equal(btnCancel.disabled, false);

  env.elements.get('btn-pick-global').click();
  assert.equal(btnCancel.disabled, true);
  btnCancel.click();
  assert.equal(btnCancel.style.display, 'inline-flex', 'cancel-edit click must be ignored while picking');
  const pickReq = env.posted.filter((m) => m.params?.name === 'pick_local_files').at(-1);
  reply(env, pickReq.id, { structuredContent: { cancelled: true, items: [] } });
  await flush();
  assert.equal(btnCancel.disabled, false);

  // 5) Normal submit with document focused moves focus to #btn-edit-answer.
  docFocused = true;
  env.elements.get('btn-submit').focus();
  env.elements.get('btn-submit').click();
  const prepReq2 = env.posted.filter((m) => m.params?.name === 'submit_question_answer').at(-1);
  reply(env, prepReq2.id, {
    structuredContent: {
      ok: true,
      alreadySubmitted: false,
      formattedText: '【回答】\n1. 补充说明\n   → 测试回答',
      submission: {
        deliveryId: 'del-ok-2',
        deliveredVia: 'pending',
        answers: { q1: { text: '测试回答', files: [] } },
        extraFiles: [],
        formattedText: '【回答】\n1. 补充说明\n   → 测试回答',
      },
    },
  });
  await flush();
  const msgReq2 = env.posted.filter((m) => m.method === 'ui/message').at(-1);
  reply(env, msgReq2.id, {});
  await flush();
  await acknowledgeCommit(env, { q1: { text: '测试回答', files: [] } }, '【回答】\n1. 补充说明\n   → 测试回答');
  assert.strictEqual(env.sandbox.document.activeElement, btnEdit);

  // 6) When document does NOT have focus on settled transition (host moved focus to chat input), do not steal focus.
  btnEdit.click();
  docFocused = false;
  env.elements.get('btn-submit').focus();
  env.elements.get('btn-submit').click();
  const prepReq3 = env.posted.filter((m) => m.params?.name === 'submit_question_answer').at(-1);
  reply(env, prepReq3.id, {
    structuredContent: {
      ok: true,
      alreadySubmitted: false,
      formattedText: '【回答】\n1. 补充说明\n   → 测试回答',
      submission: {
        deliveryId: 'del-ok-3',
        deliveredVia: 'pending',
        answers: { q1: { text: '测试回答', files: [] } },
        extraFiles: [],
        formattedText: '【回答】\n1. 补充说明\n   → 测试回答',
      },
    },
  });
  await flush();
  const msgReq3 = env.posted.filter((m) => m.method === 'ui/message').at(-1);
  reply(env, msgReq3.id, {});
  await flush();
  await acknowledgeCommit(env, { q1: { text: '测试回答', files: [] } }, '【回答】\n1. 补充说明\n   → 测试回答');
  assert.strictEqual(env.sandbox.document.activeElement, env.sandbox.document.body);
});

test('question card surfaces server truncation and omitted counts for clipboard and file picker attachments', async () => {
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  const card = {
    cardId: 'qcard_attach_truncation',
    title: '附件截断反馈回归',
    questions: [{ id: 'q1', prompt: '补充说明', type: 'text' }],
  };
  emitToolResult(env, { card, submission: null });

  const makeItems = (prefix, count) =>
    Array.from({ length: count }, (_, i) => ({
      name: `${prefix}${i + 1}.txt`,
      path: `D:\\files\\${prefix}${i + 1}.txt`,
      exists: true,
      isDirectory: false,
      ext: '.txt',
    }));

  const statusBar = env.elements.get('status-bar');

  // 1) Clipboard paste into empty card with 15 items + omittedCount=5 reports exact ignored count.
  env.elements.get('btn-paste-global').click();
  const clipReq1 = env.posted.filter((m) => m.params?.name === 'read_clipboard_files').at(-1);
  reply(env, clipReq1.id, {
    structuredContent: {
      kind: 'files',
      items: makeItems('clip', 15),
      truncated: true,
      omittedCount: 5,
    },
  });
  await flush();
  assert.match(statusBar.textContent, /已附加 15 个参考文件（附带上限 15 个，已忽略 5 个）/);
  assert.equal(statusBar.classList.contains('error'), false);

  // 2) Per-question picker returning 15 items + omittedCount=5 merges local per-question drop (5) + server omitted (5) = 10.
  const perQPick = env.elements.get('q-body').querySelector('.q-pick-btn');
  perQPick.click();
  const pickReq1 = env.posted.filter((m) => m.params?.name === 'pick_local_files').at(-1);
  reply(env, pickReq1.id, {
    structuredContent: {
      cancelled: false,
      items: makeItems('qfile', 15),
      truncated: true,
      omittedCount: 5,
    },
  });
  await flush();
  assert.match(statusBar.textContent, /已附加 10 个文件到当前问题（单题上限 10 个，已忽略 10 个）/);
  assert.equal(statusBar.classList.contains('error'), false);

  // 3) Source-truncated clipboard paste (>100 CF_HDROP items) reports "已忽略至少 ..." when slots remain.
  // Clear card extraFiles by loading a fresh card payload.
  emitToolResult(env, { card: { ...card, cardId: 'qcard_attach_truncation_2' }, submission: null });
  env.elements.get('btn-paste-global').click();
  const clipReq2 = env.posted.filter((m) => m.params?.name === 'read_clipboard_files').at(-1);
  reply(env, clipReq2.id, {
    structuredContent: {
      kind: 'files',
      items: makeItems('bulk', 15),
      truncated: true,
      omittedCount: 85,
      truncatedBySource: true,
    },
  });
  await flush();
  assert.match(statusBar.textContent, /已附加 15 个参考文件（附带上限 15 个，已忽略至少 85 个）/);

  // 4) Non-full list where all returned items are duplicates but server omitted extra items notes per-import cap.
  emitToolResult(env, { card: { ...card, cardId: 'qcard_attach_truncation_3' }, submission: null });
  const seedThree = makeItems('dup', 3);
  env.elements.get('btn-paste-global').click();
  const clipSeed = env.posted.filter((m) => m.params?.name === 'read_clipboard_files').at(-1);
  reply(env, clipSeed.id, { structuredContent: { kind: 'files', items: seedThree, truncated: false } });
  await flush();

  env.elements.get('btn-pick-global').click();
  const pickDup = env.posted.filter((m) => m.params?.name === 'pick_local_files').at(-1);
  reply(env, pickDup.id, { structuredContent: { cancelled: false, items: seedThree, truncated: true, omittedCount: 2 } });
  await flush();
  assert.match(statusBar.textContent, /所选文件已在附带列表中（单次导入上限 15 个，已忽略 2 个）/);
  assert.equal(statusBar.classList.contains('error'), true);
});

test('question card hides empty q-header-actions container in active state and shows it in settled/edit-resubmit states', async () => {
  const env = createPageSandbox(getTarget('question'));
  const headerActions = env.elements.get('q-header-actions');
  assert.ok(headerActions);

  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  const card = {
    cardId: 'qcard_header_actions_visibility',
    title: '一个较长的标题用于验证窄栏下头部动作区不占空行',
    questions: [{ id: 'q1', prompt: '选择方案', type: 'single', options: [{ value: 'a', label: '方案 A' }] }],
  };
  emitToolResult(env, { card, submission: null });
  assert.equal(headerActions.style.display, 'none', 'active card with all header buttons hidden must hide .q-header-actions');

  // Settled state shows header actions container (edit/copy buttons).
  const submission = {
    deliveryId: 'del-hdr-1',
    deliveredVia: 'message',
    answers: { q1: { selected: ['a'], files: [] } },
    extraFiles: [],
    formattedText: '【回答】\n1. 选择方案\n   → 方案 A',
  };
  emitToolResult(env, { card: { ...card, cardId: 'qcard_header_actions_settled' }, submission });
  assert.equal(headerActions.style.display, 'flex');

  // Edit-resubmit state keeps header actions visible for btn-cancel-edit.
  env.elements.get('btn-edit-answer').click();
  assert.equal(env.elements.get('btn-cancel-edit').style.display, 'inline-flex');
  assert.equal(headerActions.style.display, 'flex');

  // Cancelling edit returns to settled receipt where header actions remain visible.
  env.elements.get('btn-cancel-edit').click();
  assert.equal(env.elements.get('btn-cancel-edit').style.display, 'none');
  assert.equal(headerActions.style.display, 'flex');

  // Loading a new active card hides header actions again.
  emitToolResult(env, { card: { ...card, cardId: 'qcard_header_actions_active_2' }, submission: null });
  assert.equal(headerActions.style.display, 'none');
});

test('question card serializes and coalesces in-flight draft saves and cancels queued flushes on card switch', async () => {
  const { env, timers } = createTimedPageSandbox('question');

  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  const card1 = {
    cardId: 'qcard_draft_serial_1',
    title: '草稿串行队列',
    questions: [{ id: 'q1', prompt: '说明', type: 'text' }],
  };
  emitToolResult(env, { card: card1, submission: null });

  const draftRequests = () => env.posted.filter((m) => m.params?.name === 'save_question_draft');
  const fireLatestDraftTimer = () => {
    const t = timers.filter((item) => !item.cleared && item.ms === 500).at(-1);
    assert.ok(t, 'expected a pending 500ms draft save timer');
    t.cleared = true;
    t.fn();
  };

  const ta = env.elements.get('q-body').querySelector('.q-textarea');
  ta.value = '第一版（慢路径）';
  ta.dispatch('input');
  fireLatestDraftTimer();
  assert.equal(draftRequests().length, 1);
  assert.equal(draftRequests()[0].params.arguments.answers.q1.text, '第一版（慢路径）');

  // While save #1 is still in-flight, multiple subsequent debounce ticks coalesce without concurrent RPCs.
  ta.value = '第二版（中间态）';
  ta.dispatch('input');
  fireLatestDraftTimer();
  assert.equal(draftRequests().length, 1, 'must not overlap a second save_question_draft while #1 is in-flight');

  ta.value = '第三版（最终态）';
  ta.dispatch('input');
  fireLatestDraftTimer();
  assert.equal(draftRequests().length, 1, 'subsequent dirty edits must stay coalesced behind in-flight #1');

  // Completing save #1 immediately flushes a single coalesced save with the latest snapshot.
  reply(env, draftRequests()[0].id, { structuredContent: { ok: true, saved: true } });
  await flush();
  assert.equal(draftRequests().length, 2);
  assert.equal(draftRequests()[1].params.arguments.answers.q1.text, '第三版（最终态）');

  // Rejecting in-flight save #2 must still release the queue and flush dirty edit #4.
  ta.value = '第四版（失败后补发）';
  ta.dispatch('input');
  fireLatestDraftTimer();
  assert.equal(draftRequests().length, 2);

  replyError(env, draftRequests()[1].id, { code: -32000, message: 'transient write lock' });
  await flush();
  assert.equal(draftRequests().length, 3);
  assert.equal(draftRequests()[2].params.arguments.answers.q1.text, '第四版（失败后补发）');

  // Switching to a new card cancels any dirty flush queued behind an old in-flight save.
  ta.value = '第五版（切换前废弃）';
  ta.dispatch('input');
  fireLatestDraftTimer();
  assert.equal(draftRequests().length, 3);

  const card2 = {
    cardId: 'qcard_draft_serial_2',
    title: '新卡片',
    questions: [{ id: 'q1', prompt: '说明', type: 'text' }],
  };
  emitToolResult(env, { card: card2, submission: null });

  reply(env, draftRequests()[2].id, { structuredContent: { ok: true, saved: true } });
  await flush();
  assert.equal(draftRequests().length, 3, 'switching cards must cancel pending dirty flush from previous card');
});

test('question bootstrap recovery avoids duplicate get_question_state RPC and restores saved draft', async () => {
  const { env, timers } = createTimedPageSandbox('question');

  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  const cardInput = {
    cardId: 'qcard_recover_once',
    title: '恢复去重测试',
    questions: [{ id: 'q1', prompt: '请输入说明', type: 'text' }],
  };
  env.emitWindowMessage({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-input',
    params: { arguments: cardInput },
  });

  const recoveryTimer = timers.find((item) => !item.cleared && item.ms === 2500);
  assert.ok(recoveryTimer, 'expected 2500ms bootstrap recovery timer');
  recoveryTimer.cleared = true;
  recoveryTimer.fn();
  await flush();

  const stateReqs = () => env.posted.filter((m) => m.params?.name === 'get_question_state');
  assert.equal(stateReqs().length, 1);
  assert.deepEqual(stateReqs()[0].params.arguments.cardInput, cardInput);

  reply(env, stateReqs()[0].id, {
    structuredContent: {
      card: cardInput,
      submission: null,
      draft: { answers: { q1: { text: '已恢复草稿内容' } } },
    },
  });
  await flush();

  assert.equal(stateReqs().length, 1, 'bootstrap recovery must not trigger a second get_question_state RPC');
  assert.equal(env.elements.get('q-body').querySelector('.q-textarea').value, '已恢复草稿内容');
  assert.match(env.elements.get('status-bar').textContent, /已恢复上次未提交的草稿/);
});

test('question card patches DOM in-place preserving textarea identity, avoids async focus steal, prioritizes state/lightbox over thumbnails, and avoids duplicate lightbox announcements', async () => {
  const env = createPageSandbox(getTarget('question'));
  const ariaNotes = [];
  env.sandbox.document.ariaNotify = (msg, opts) => ariaNotes.push({ msg, priority: opts?.priority });

  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  const refImages = Array.from({ length: 6 }, (_, i) => ({
    name: `img-${i}.png`,
    path: `D:\\imgs\\img-${i}.png`,
    exists: true,
    isDirectory: false,
    ext: '.png',
  }));
  const card = {
    cardId: 'qcard_patch_and_prio',
    title: '局部补丁与优先级测试',
    subtitle: '用于验证不销毁文本框且缩略图不阻塞核心交互',
    files: refImages,
    questions: [
      { id: 'q1', prompt: '补充说明', type: 'text' },
      {
        id: 'q2',
        prompt: '部署目标',
        type: 'single',
        options: [
          { value: 'local', label: '本地' },
          { value: 'staging', label: '预发' },
        ],
      },
    ],
  };

  emitToolResult(env, { card, submission: null });

  // 1) P1-2: get_question_state must be dispatched BEFORE thumbnail get_image_preview calls,
  // and low-priority thumbnails must cap in-flight slots (<8) so lightbox / interactive calls aren't head-of-line blocked.
  const toolCalls = env.posted.filter((m) => m.method === 'tools/call');
  assert.equal(toolCalls[0].params.name, 'get_question_state', 'get_question_state must dispatch before thumbnails');
  const initialThumbCalls = toolCalls.filter((m) => m.params.name === 'get_image_preview');
  assert.equal(initialThumbCalls.length, 4, 'low-priority thumbnails must be capped to leave interactive slots free');

  // Opening lightbox immediately dispatches high-res preview even while 4 thumbnails + get_question_state are in flight.
  const firstChipThumb = env.elements.get('ref-files-list').querySelector('.file-chip-thumb-btn');
  firstChipThumb.click();
  const hiResReq = env.posted.filter((m) => m.params?.name === 'get_image_preview' && m.params?.arguments?.maxDim === 1440);
  assert.equal(hiResReq.length, 1, 'high-priority lightbox preview must not be blocked behind queued thumbnails');

  // Lightbox action status uses ariaNotify and sets aria-live="off" to prevent duplicate announcements.
  env.elements.get('btn-lightbox-open').click();
  const openReq = env.posted.filter((m) => m.params?.name === 'open_in_system').at(-1);
  // Complete get_question_state so slot opens if needed.
  reply(env, toolCalls[0].id, { structuredContent: { submission: null } });
  await flush();
  const openReqNow = openReq || env.posted.filter((m) => m.params?.name === 'open_in_system').at(-1);
  reply(env, openReqNow.id, { structuredContent: { ok: true, mode: 'default' } });
  await flush();
  const lbStatus = env.elements.get('img-lightbox-status');
  assert.equal(lbStatus.getAttribute('aria-live'), 'off');
  assert.equal(ariaNotes.length, 1);
  env.elements.get('btn-lightbox-close').click();

  // Complete remaining hi-res preview so interactive slots stay completely clear.
  reply(env, hiResReq[0].id, { structuredContent: { dataUrl: 'data:image/png;base64,AA==' } });
  await flush();

  // 2) P1-1: Clicking Q2 option patches DOM in-place without recreating Q1 textarea.
  const body = env.elements.get('q-body');
  const q1Ta = body.querySelector('[data-qid="q1"] .q-textarea');
  q1Ta.value = '正在输入的草稿内容';
  q1Ta.scrollTop = 90;
  q1Ta.dispatch('input');

  const q2Opts = body.querySelectorAll('[data-qid="q2"] .q-opt');
  q2Opts[1].click();
  assert.strictEqual(body.querySelector('[data-qid="q1"] .q-textarea'), q1Ta, 'clicking Q2 must preserve Q1 textarea DOM node');
  assert.equal(q1Ta.scrollTop, 90);
  assert.equal(q2Opts[1].classList.contains('selected'), true);
  assert.equal(q2Opts[1].getAttribute('aria-pressed'), 'true');

  // Re-clicking preset option works with live closure state (not stale initial closure).
  q2Opts[0].click();
  assert.equal(q2Opts[0].classList.contains('selected'), true);
  assert.equal(q2Opts[1].classList.contains('selected'), false);

  // 3) P1-1: Async pick_local_files for Q1 must NOT steal focus if user moved focus into Q2's custom textarea.
  const q2CustomBtn = body.querySelector('[data-qid="q2"] .q-opt[data-opt-kind="custom"]');
  q2CustomBtn.click();
  const q2Ta = body.querySelector('[data-qid="q2"] .q-textarea');
  assert.ok(q2Ta);

  const q1PickBtn = body.querySelector('[data-qid="q1"] .q-pick-btn');
  q1PickBtn.click();
  const pickReq = env.posted.filter((m) => m.params?.name === 'pick_local_files').at(-1);
  assert.ok(pickReq);

  // User moves focus to Q2 textarea while Q1's picker is pending.
  q2Ta.focus();
  assert.strictEqual(env.sandbox.document.activeElement, q2Ta);
  reply(env, pickReq.id, {
    structuredContent: {
      cancelled: false,
      items: [{ name: 'spec.md', path: 'D:\\repo\\spec.md', exists: true, isDirectory: false, ext: '.md' }],
    },
  });
  await flush();
  assert.strictEqual(env.sandbox.document.activeElement, q2Ta, 'async Q1 attach must not steal focus from Q2 textarea');
  assert.strictEqual(body.querySelector('[data-qid="q1"] .q-textarea'), q1Ta, 'attaching chip to Q1 must preserve Q1 textarea node');
  assert.equal(body.querySelectorAll('[data-qid="q1"] .file-chip').length, 1);

  // Header subtitle / actions toggle .is-hidden class cleanly without relying on inline style attribute selectors.
  assert.equal(env.elements.get('q-subtitle').classList.contains('is-hidden'), false);
  assert.equal(env.elements.get('q-header-actions').classList.contains('is-hidden'), true);
});

test('question card opens file-chip context menu via Shift+F10/ContextMenu and safely handles special legacy qids', async () => {
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { openFile: {}, message: {}, updateModelContext: {} });
  await flush();

  const card = {
    cardId: 'qcard_chip_kb_and_legacy_qid',
    title: '键盘菜单与特殊 qid',
    files: [
      { name: 'spec.md', path: 'D:\\repo\\spec.md', exists: true, isDirectory: false, ext: '.md', fileUri: 'file:///D:/repo/spec.md' },
      { name: 'gone.md', path: 'Z:\\gone\\gone.md', exists: false, parentDir: 'Z:\\gone', parentExists: false, isDirectory: false, ext: '.md' },
    ],
    questions: [
      {
        id: 'legacy"q[1]',
        prompt: '带特殊字符的旧 qid',
        type: 'single',
        allowCustom: true,
        options: [{ value: 'a', label: '选项 A' }],
      },
    ],
  };
  emitToolResult(env, { card, submission: null });

  // 1) Shift+F10 on a button inside .file-chip opens the file context menu and focuses first item; Escape restores focus.
  const chips = env.elements.get('ref-files-list').querySelectorAll('.file-chip');
  assert.equal(chips.length, 2);
  const previewBtn = chips[0].querySelector('.file-chip-btn');
  assert.ok(previewBtn);
  previewBtn.focus();
  env.emitWindowEvent('keydown', { key: 'F10', shiftKey: true, target: previewBtn, preventDefault() {} });
  const ctxMenu = env.elements.get('ctx-menu');
  assert.equal(ctxMenu.classList.contains('open'), true);
  assert.match(ctxMenu.textContent, /复制 Markdown 链接/);
  assert.equal(ctxMenu.querySelector('.ctx-menuitem').classList.contains('active'), true);
  env.emitWindowEvent('keydown', { key: 'Escape', preventDefault() {} });
  assert.equal(ctxMenu.classList.contains('open'), false);
  assert.strictEqual(env.sandbox.document.activeElement, previewBtn);

  // 2) Buttonless missing file chip receives tabIndex=0 and responds to ContextMenu key.
  assert.equal(chips[1].tabIndex, 0);
  chips[1].focus();
  env.emitWindowEvent('keydown', { key: 'ContextMenu', target: chips[1], preventDefault() {} });
  assert.equal(ctxMenu.classList.contains('open'), true);
  assert.match(ctxMenu.textContent, /复制完整路径/);
  env.emitWindowEvent('keydown', { key: 'Escape', preventDefault() {} });
  assert.strictEqual(env.sandbox.document.activeElement, chips[1]);

  // 3) Clicking custom option for a legacy qid containing quotes/brackets must not throw selector SyntaxError.
  const customBtn = Array.from(env.elements.get('q-body').querySelectorAll('.q-opt')).find(
    (b) => b.dataset.optKind === 'custom'
  );
  assert.ok(customBtn);
  customBtn.click();
  const ta = env.elements.get('q-body').querySelector('.q-textarea');
  assert.ok(ta);
  assert.strictEqual(env.sandbox.document.activeElement, ta);
});

test('question card keeps native text paste and notifies on attachment paste while picking or pasting', async () => {
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { openFile: {}, message: {}, updateModelContext: {} });
  await flush();

  const card = {
    cardId: 'qcard_busy_paste',
    title: '并发粘贴保护',
    questions: [{ id: 'q1', prompt: '补充说明', type: 'text' }],
  };
  emitToolResult(env, { card, submission: null });

  const ta = env.elements.get('q-body').querySelector('.q-textarea');
  const pickBtn = Array.from(env.elements.get('q-body').querySelectorAll('.q-pick-btn'))[0];
  assert.ok(ta && pickBtn);

  // Start file picker so state.picking === true.
  pickBtn.click();
  const pickReq = env.posted.filter((m) => m.params?.name === 'pick_local_files').at(-1);
  assert.ok(pickReq);

  const countClipCalls = () => env.posted.filter((m) => m.params?.name === 'read_clipboard_files').length;

  // 1) Pure path text paste into textarea while picking must NOT call preventDefault.
  let textPrevented = false;
  ta.dispatch('paste', {
    target: ta,
    clipboardData: { files: [], types: ['text/plain'], getData: (t) => (t === 'text/plain' ? 'D:\\work\\notes.md' : '') },
    preventDefault() {
      textPrevented = true;
    },
  });
  assert.equal(textPrevented, false, 'plain text paste in textarea must pass through natively while picking');
  assert.equal(countClipCalls(), 0);

  // 2) File/image paste into textarea while picking prevents default and informs user.
  let filePrevented = false;
  ta.dispatch('paste', {
    target: ta,
    clipboardData: { files: [{ name: 'shot.png' }], types: ['Files'], getData: () => '' },
    preventDefault() {
      filePrevented = true;
    },
  });
  assert.equal(filePrevented, true);
  assert.equal(countClipCalls(), 0);
  assert.match(env.elements.get('status-bar').textContent, /正在等待系统文件选择窗口/);

  // 3) Document-level paste outside textarea while picking also notifies instead of silently swallowing.
  let docPrevented = false;
  env.emitDocumentEvent('paste', {
    target: env.elements.get('card'),
    clipboardData: { files: [{ name: 'shot.png' }], types: ['Files'], getData: () => '' },
    preventDefault() {
      docPrevented = true;
    },
  });
  assert.equal(docPrevented, true);
  assert.equal(countClipCalls(), 0);
  assert.match(env.elements.get('status-bar').textContent, /正在等待系统文件选择窗口/);

  // Resolve file picker (cancelled) -> busy state and persisted status clear.
  reply(env, pickReq.id, { structuredContent: { cancelled: true, items: [] } });
  await flush();
  assert.equal(env.elements.get('status-bar').textContent, '');

  // 4) While clipboard read is in-flight (state.pasting === true), path text passes through and file paste shows busy notice.
  env.elements.get('btn-paste-global').click();
  const clipReq = env.posted.filter((m) => m.params?.name === 'read_clipboard_files').at(-1);
  assert.ok(clipReq);

  let textDuringPastePrevented = false;
  ta.dispatch('paste', {
    target: ta,
    clipboardData: { files: [], types: ['text/plain'], getData: (t) => (t === 'text/plain' ? 'D:\\work\\a.txt' : '') },
    preventDefault() {
      textDuringPastePrevented = true;
    },
  });
  assert.equal(textDuringPastePrevented, false);

  let fileDuringPastePrevented = false;
  ta.dispatch('paste', {
    target: ta,
    clipboardData: { files: [{ name: 'img.png' }], types: ['Files'], getData: () => '' },
    preventDefault() {
      fileDuringPastePrevented = true;
    },
  });
  assert.equal(fileDuringPastePrevented, true);
  assert.match(env.elements.get('status-bar').textContent, /正在读取剪贴板/);
  assert.equal(countClipCalls(), 1);

  reply(env, clipReq.id, { structuredContent: { kind: 'empty', items: [] } });
  await flush();
});

test('question card surfaces filesOmittedCount in ref-files-label and measures narrow file bar overflow without 42vh under-reporting', async () => {
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { message: {} }, { theme: 'light', containerDimensions: { maxHeight: 800 } });
  await flush();

  const cardEl = env.elements.get('qcard');
  const refBar = env.elements.get('ref-files-bar');
  const refLabel = env.elements.get('ref-files-label');
  const bodyEl = env.elements.get('q-body');
  cardEl.clientWidth = 340;
  cardEl.offsetHeight = 710;
  cardEl.clientHeight = 710;
  cardEl.scrollHeight = 710;
  bodyEl.clientHeight = 520;
  bodyEl.scrollHeight = 520;
  refBar.clientHeight = 52;
  refBar.offsetHeight = 53;
  refBar.scrollHeight = 140;

  emitToolResult(env, {
    card: {
      cardId: 'q-trunc-narrow-1',
      title: '窄屏截断测试',
      files: [
        { name: 'a.md', path: 'D:\\repo\\a.md', exists: true, size: 120, ext: '.md' },
        { name: 'b.md', path: 'D:\\repo\\b.md', exists: true, size: 120, ext: '.md' },
      ],
      questions: [{ id: 'q1', type: 'text', prompt: '补充说明' }],
    },
    submission: null,
    filesTruncated: true,
    filesOmittedCount: 3,
  });
  await flush();

  assert.equal(refLabel.textContent, '关联参考文件（已省略 3 项）');
  assert.match(refLabel.title, /另省略 3 项/);
  const lastSizeUnconstrained = env.posted.filter((m) => m.method === 'ui/notifications/size-changed').at(-1);
  assert.equal(lastSizeUnconstrained.params.height, 798, 'should include 88px narrow ref-files-bar overflow up to 180px cap');
  assert.equal(cardEl.getAttribute('data-height-constrained'), null);

  // When host caps maxHeight below total desired height, data-height-constrained activates and height clamps cleanly.
  emitHostContext(env, { containerDimensions: { maxHeight: 260 } });
  const lastSizeConstrained = env.posted.filter((m) => m.method === 'ui/notifications/size-changed').at(-1);
  assert.equal(lastSizeConstrained.params.height, 260);
  assert.equal(cardEl.getAttribute('data-height-constrained'), '');

  // Legacy payload without filesTruncated / filesOmittedCount keeps original label.
  emitToolResult(env, {
    card: {
      cardId: 'q-legacy-ref-2',
      title: '旧版卡片',
      files: [{ name: 'a.md', path: 'D:\\repo\\a.md', exists: true, size: 120, ext: '.md' }],
      questions: [{ id: 'q1', type: 'text', prompt: '补充说明' }],
    },
    submission: null,
  });
  await flush();
  assert.equal(refLabel.textContent, '关联参考文件');
  assert.equal(refLabel.title, '');
});

test('question card syncs is-hidden classes on dual file bars, guards IME Ctrl+Enter, and opens chip menu via Shift+F10', async () => {
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { message: {} });
  await flush();

  const refBar = env.elements.get('ref-files-bar');
  const extraBar = env.elements.get('extra-files-bar');
  emitToolResult(env, {
    card: {
      cardId: 'q-ime-bars-1',
      title: 'IME 与双栏保护',
      files: [{ name: 'spec.md', path: 'D:\\repo\\spec.md', exists: true, size: 100, ext: '.md' }],
      questions: [{ id: 'q1', type: 'text', prompt: '说明' }],
    },
    draft: {
      answers: { q1: { text: '草稿内容' } },
      extraFiles: [{ name: 'clip.png', path: 'D:\\repo\\clip.png', exists: true, size: 200, ext: '.png' }],
    },
    submission: null,
  });
  await flush();

  assert.equal(refBar.classList.contains('is-hidden'), false);
  assert.equal(extraBar.classList.contains('is-hidden'), false);

  // P1-4: Ctrl+Enter while IME is composing (isComposing or keyCode 229) must NOT submit.
  const msgsBefore = env.posted.filter((m) => m.method === 'ui/message').length;
  env.emitWindowEvent('keydown', { key: 'Enter', ctrlKey: true, isComposing: true });
  env.emitWindowEvent('keydown', { key: 'Enter', ctrlKey: true, keyCode: 229 });
  await flush();
  assert.equal(env.posted.filter((m) => m.method === 'ui/message').length, msgsBefore);

  // Shared context-menu shortcut helper still opens file-chip menu on Shift+F10.
  const chip = env.elements.get('ref-files-list').querySelector('.file-chip');
  assert.ok(chip);
  env.emitWindowEvent('keydown', { key: 'F10', shiftKey: true, target: chip });
  assert.equal(env.elements.get('ctx-menu').classList.contains('open'), true);
  env.emitWindowEvent('keydown', { key: 'Escape' });
});

test('question UX polish: multi-question progress, attachment undo submit guard, persistent restore-edit, retry label recovery, lightbox Space guards, and status hover/focus pause', async () => {
  const { env, timers } = createTimedPageSandbox('question');

  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    card: {
      cardId: 'q-ux-polish-1',
      title: '多题交互与撤销保护',
      questions: [
        {
          id: 'q1',
          prompt: '第一题',
          type: 'single',
          options: [{ value: 'a', label: '选项 A' }, { value: 'b', label: '选项 B' }],
        },
        { id: 'q2', prompt: '第二题', type: 'text' },
      ],
    },
    draft: {
      answers: {},
      extraFiles: [{ name: 'spec.png', path: 'D:\\repo\\spec.png', exists: true, size: 120, ext: '.png' }],
    },
    submission: null,
  });
  await flush();

  // 1) Multi-question live progress indicator.
  const qCount = env.elements.get('q-count');
  assert.equal(qCount.textContent, '已答 0 / 2 题');
  assert.equal(qCount.classList.contains('is-complete'), false);

  const bodyEl = env.elements.get('q-body');
  bodyEl.querySelectorAll('.q-opt')[0].dispatch('click');
  assert.equal(qCount.textContent, '已答 1 / 2 题');
  const ta = bodyEl.querySelector('.q-textarea');
  ta.value = '初始填写内容';
  ta.dispatch('input');
  assert.equal(qCount.textContent, '已答 2 / 2 题');
  assert.equal(qCount.classList.contains('is-complete'), true);

  // 2) Removing attachment shows undo status; pointerenter pauses auto-dismiss; submitting disables & guards undo callback.
  const extraRemoveBtn = env.elements.get('extra-files-list').querySelector('.file-chip-btn.remove');
  assert.ok(extraRemoveBtn);
  extraRemoveBtn.click();
  const statusBar = env.elements.get('status-bar');
  const undoBtn = statusBar.querySelector('.status-bar-action');
  assert.ok(undoBtn);
  assert.equal(undoBtn.textContent, '撤销');
  const undoTimer = timers.findLast((t) => t.ms === 5000 && !t.cleared);
  assert.ok(undoTimer);
  statusBar.dispatch('pointerenter');
  assert.equal(undoTimer.cleared, true, 'hovering status bar must pause undo auto-dismiss');

  // Start submit -> undo button becomes disabled and clicking it cannot mutate draft during in-flight RPC.
  env.elements.get('btn-submit').click();
  assert.equal(undoBtn.disabled, true);
  undoBtn.click();
  assert.equal(env.elements.get('extra-files-list').querySelectorAll('.file-chip').length, 0);

  // Settle as failed delivery so we can also test retry label recovery + persistent restore-edit.
  const prepReq = env.posted.findLast((m) => m.params?.name === 'submit_question_answer' && m.params.arguments.phase === 'prepare');
  assert.ok(prepReq);
  reply(env, prepReq.id, {
    structuredContent: {
      submission: {
        deliveryId: 'del-ux-1',
        answers: { q1: { selected: ['a'] }, q2: { text: '初始填写内容' } },
        extraFiles: [],
        formattedText: '回答文本',
      },
      formattedText: '回答文本',
    },
  });
  await flush();
  const msgReq = env.posted.findLast((m) => m.method === 'ui/message');
  reply(env, msgReq.id, { isError: true });
  await flush();
  const ctxReq = env.posted.findLast((m) => m.method === 'ui/update-model-context');
  reply(env, ctxReq.id, { isError: true });
  await flush();
  const clipCopyReq = env.posted.findLast((m) => m.params?.name === 'copy_text_to_clipboard');
  replyError(env, clipCopyReq.id, { code: -32000, message: 'clipboard blocked' });
  await flush();
  const commitReq = env.posted.findLast((m) => m.params?.name === 'submit_question_answer' && m.params.arguments.phase === 'commit');
  reply(env, commitReq.id, {
    structuredContent: {
      submission: {
        deliveryId: 'del-ux-1',
        answers: { q1: { selected: ['a'] }, q2: { text: '初始填写内容' } },
        extraFiles: [],
        formattedText: '回答文本',
        deliveredVia: 'failed',
      },
    },
  });
  await flush();

  // 3) Failed retry must restore idle label ("重试发送"), never stay stuck on "重试中…".
  const btnRetry = env.elements.get('btn-retry-delivery');
  assert.equal(btnRetry.textContent, '重试发送');
  btnRetry.click();
  assert.equal(btnRetry.textContent, '重试中…');
  const retryPrepReq = env.posted.findLast((m) => m.params?.name === 'submit_question_answer' && m.params.arguments.phase === 'prepare');
  replyError(env, retryPrepReq.id, { code: -32000, message: 'network blip' });
  await flush();
  assert.equal(btnRetry.disabled, false);
  assert.equal(btnRetry.textContent, '重试发送', 'failed retry must restore button text from 重试中… to 重试发送');

  // 4) Persistent restore-edit survives status-bar overwrite (e.g. Copy Answer).
  env.elements.get('btn-edit-answer').click();
  const editTa = bodyEl.querySelector('.q-textarea');
  editTa.value = '修改后的未提交内容';
  editTa.dispatch('input');
  env.elements.get('btn-cancel-edit').click();

  const btnRestore = env.elements.get('btn-restore-edit');
  assert.equal(btnRestore.style.display, 'inline-flex');

  // Copying answer overwrites status bar, yet #btn-restore-edit remains visible & clickable!
  env.elements.get('btn-copy-answer').click();
  const copyAnswerReq = env.posted.findLast((m) => m.params?.name === 'copy_text_to_clipboard');
  reply(env, copyAnswerReq.id, { structuredContent: { ok: true } });
  await flush();
  assert.equal(btnRestore.style.display, 'inline-flex');

  btnRestore.click();
  assert.equal(bodyEl.querySelector('.q-textarea').value, '修改后的未提交内容');
  assert.equal(btnRestore.style.display, 'none');

  // 5) Lightbox Space key ignores repeat & Shift+Space, closes cleanly on fresh Space.
  const lightbox = env.elements.get('img-lightbox');
  lightbox.showModal();
  lightbox.dispatch('keydown', { key: ' ', repeat: true, target: lightbox });
  assert.equal(lightbox.open, true);
  lightbox.dispatch('keydown', { key: ' ', shiftKey: true, target: lightbox });
  assert.equal(lightbox.open, true);
  lightbox.dispatch('keydown', { key: ' ', target: lightbox });
  assert.equal(lightbox.open, false);
});

test('question single-choice attachment undo preserves mutual exclusion and paste text fallback updates progress count', async () => {
  const env = createPageSandbox(getTarget('question'));
  const { timers } = installManualTimers(env);

  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    card: {
      cardId: 'q-undo-progress-1',
      title: '单选撤销互斥与粘贴进度同步',
      questions: [
        {
          id: 'q1',
          prompt: '单选含附件',
          type: 'single',
          options: [{ value: 'a', label: '选项 A' }, { value: 'b', label: '选项 B' }],
        },
        { id: 'q2', prompt: '纯文本题', type: 'text' },
      ],
    },
    draft: {
      answers: {
        q1: {
          selected: [],
          customOpen: true,
          custom: '',
          files: [{ name: 'shot.png', path: 'D:\\repo\\shot.png', exists: true, size: 120, ext: '.png' }],
        },
      },
      extraFiles: [],
    },
    submission: null,
  });
  await flush();

  const bodyEl = env.elements.get('q-body');
  const qCount = env.elements.get('q-count');
  const statusBar = env.elements.get('status-bar');
  const q1Block = () => bodyEl.querySelectorAll('.q-item')[0];
  assert.equal(qCount.textContent, '已答 1 / 2 题');

  // Remove attachment in q1 custom box -> select preset A -> click "撤销" within undo window.
  q1Block().querySelector('.file-chip-btn.remove').click();
  assert.equal(qCount.textContent, '已答 0 / 2 题');
  q1Block().querySelectorAll('.q-opt')[0].dispatch('click');
  assert.equal(q1Block().querySelectorAll('.q-opt')[0].classList.contains('selected'), true);
  assert.equal(qCount.textContent, '已答 1 / 2 题');

  const undoBtn = statusBar.querySelector('.status-bar-action');
  assert.ok(undoBtn);
  undoBtn.click();

  // Single-choice mutual exclusion must hold: preset A is deselected, "其他" is selected, and attachment is restored.
  const q1Opts = q1Block().querySelectorAll('.q-opt');
  assert.equal(q1Opts[0].classList.contains('selected'), false, 'undoing single-choice attachment must clear preset selection');
  assert.equal(q1Opts[2].classList.contains('selected'), true, 'undoing single-choice attachment must highlight custom option');
  assert.equal(q1Block().querySelectorAll('.file-chip').length, 1);

  const draftTimer = timers.findLast((t) => t.ms === 500 && !t.cleared);
  assert.ok(draftTimer);
  draftTimer.fn();
  await flush();
  const saveReq = env.posted.findLast((m) => m.params?.name === 'save_question_draft');
  assert.ok(saveReq);
  assert.deepEqual(Array.from(saveReq.params.arguments.answers.q1.selected), []);
  assert.equal(saveReq.params.arguments.answers.q1.customOpen, true);
  assert.equal(saveReq.params.arguments.answers.q1.files.length, 1);

  // Paste text fallback into q2 textarea (read_clipboard_files returns text) must immediately update progress indicator.
  const q2Ta = bodyEl.querySelectorAll('.q-item')[1].querySelector('.q-textarea');
  q2Ta.dispatch('paste', {
    clipboardData: { getData: () => 'D:\\repo\\notes.md', files: [], types: ['text/plain'] },
  });
  const clipReq = env.posted.findLast((m) => m.params?.name === 'read_clipboard_files');
  assert.ok(clipReq);
  reply(env, clipReq.id, { structuredContent: { kind: 'text', text: 'D:\\repo\\notes.md', items: [] } });
  await flush();
  assert.equal(q2Ta.value, 'D:\\repo\\notes.md');
  assert.equal(qCount.textContent, '已答 2 / 2 题');
  assert.equal(qCount.classList.contains('is-complete'), true);
});

test('question attachment undo restores keyboard focus and lightbox waits for exit animation before shrinking iframe', async () => {
  const env = createPageSandbox(getTarget('question'));
  const { timers } = installManualTimers(env);

  answerInitialize(env, { message: {}, updateModelContext: {} }, { theme: 'dark' });
  await flush();

  env.elements.get('qcard').clientHeight = 240;
  env.elements.get('q-body').clientHeight = 90;
  env.elements.get('q-body').scrollHeight = 90;

  emitToolResult(env, {
    card: {
      cardId: 'q-undo-focus-and-lightbox-exit',
      title: '撤销焦点与灯箱退场缩高',
      files: [{ name: 'preview.png', path: 'D:\\repo\\preview.png', exists: true, size: 512, ext: '.png' }],
      questions: [
        {
          id: 'q1',
          prompt: '单选含附件',
          type: 'single',
          options: [{ value: 'a', label: '选项 A' }],
        },
      ],
    },
    draft: {
      answers: {
        q1: {
          selected: [],
          customOpen: true,
          custom: '',
          files: [{ name: 'q1.png', path: 'D:\\repo\\q1.png', exists: true, size: 200, ext: '.png' }],
        },
      },
      extraFiles: [{ name: 'extra.png', path: 'D:\\repo\\extra.png', exists: true, size: 300, ext: '.png' }],
    },
    submission: null,
  });
  await flush();

  const statusBar = env.elements.get('status-bar');
  const extraList = env.elements.get('extra-files-list');
  const q1Block = () => env.elements.get('q-body').querySelectorAll('.q-item')[0];

  // 1) Extra attachment remove -> focus Undo button -> activate Undo -> focus returns to restored chip remove button (never BODY).
  extraList.querySelector('.file-chip-btn.remove').click();
  assert.strictEqual(env.sandbox.document.activeElement, env.elements.get('btn-paste-global'));
  const undoExtraBtn = statusBar.querySelector('.status-bar-action');
  assert.ok(undoExtraBtn);
  undoExtraBtn.focus();
  assert.strictEqual(env.sandbox.document.activeElement, undoExtraBtn);
  undoExtraBtn.click();
  const restoredExtraRm = extraList.querySelector('.file-chip-btn.remove');
  assert.ok(restoredExtraRm);
  assert.strictEqual(
    env.sandbox.document.activeElement,
    restoredExtraRm,
    'undoing extra attachment must restore focus to the restored chip remove button'
  );

  // 2) Single-choice per-question attachment remove -> switch to preset A -> focus & activate Undo -> custom box reopens and focus lands on restored remove button.
  q1Block().querySelector('.file-chip-btn.remove').click();
  q1Block().querySelectorAll('.q-opt')[0].dispatch('click');
  const undoQ1Btn = statusBar.querySelector('.status-bar-action');
  assert.ok(undoQ1Btn);
  undoQ1Btn.focus();
  undoQ1Btn.click();
  const restoredQ1Rm = q1Block().querySelector('.file-chip-btn.remove');
  assert.ok(restoredQ1Rm);
  assert.strictEqual(
    env.sandbox.document.activeElement,
    restoredQ1Rm,
    'undoing per-question attachment must restore focus to the restored chip remove button'
  );

  // 3) Lightbox close waits for active exit animations before shrinking iframe height, and clears failsafe timer on completion.
  const sizes = () => env.posted.filter((m) => m.method === 'ui/notifications/size-changed').map((m) => m.params.height);
  const refThumb = env.elements.get('ref-files-list').querySelector('.file-chip-thumb-btn');
  const lightbox = env.elements.get('img-lightbox');
  const makeDeferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  };

  refThumb.click();
  assert.equal(lightbox.open, true);
  assert.ok(sizes().at(-1) >= 460);

  const exitAnim1 = makeDeferred();
  lightbox.getAnimations = () => [{ playState: 'running', finished: exitAnim1.promise }];
  const sizeCountBeforeClose = sizes().length;
  env.elements.get('btn-lightbox-close').click();
  assert.equal(lightbox.open, false);
  assert.equal(sizes().length, sizeCountBeforeClose, 'must NOT shrink iframe synchronously while lightbox exit animation is running');
  const failsafe1 = timers.findLast((t) => t.ms === 220 && !t.cleared);
  assert.ok(failsafe1);

  exitAnim1.resolve();
  await flush();
  assert.equal(failsafe1.cleared, true, 'settling exit animation must clear the 220ms failsafe timer');
  assert.ok(sizes().length > sizeCountBeforeClose);
  assert.ok(sizes().at(-1) < 460, 'iframe height must shrink after lightbox exit animation finishes');

  // 4) Reopening lightbox before previous exit animation settles must invalidate stale shrink callback.
  refThumb.click();
  const exitAnim2 = makeDeferred();
  lightbox.getAnimations = () => [{ playState: 'running', finished: exitAnim2.promise }];
  env.elements.get('btn-lightbox-close').click();
  refThumb.click();
  assert.equal(lightbox.open, true);
  const countWhileReopened = sizes().length;
  exitAnim2.resolve();
  await flush();
  assert.equal(sizes().length, countWhileReopened, 'stale exit animation must not shrink reopened lightbox');
  assert.ok(sizes().at(-1) >= 460);

  // 5) Failsafe timeout shrinks iframe if animation stalls; zero-animation (reduced motion) shrinks synchronously.
  const stalledAnim = makeDeferred();
  lightbox.getAnimations = () => [{ playState: 'running', finished: stalledAnim.promise }];
  const countBeforeStall = sizes().length;
  env.elements.get('btn-lightbox-close').click();
  assert.equal(sizes().length, countBeforeStall);
  const failsafe2 = timers.findLast((t) => t.ms === 220 && !t.cleared);
  assert.ok(failsafe2);
  failsafe2.fn();
  await flush();
  assert.ok(sizes().at(-1) < 460, 'failsafe timeout must shrink iframe when exit animation stalls');

  refThumb.click();
  assert.ok(sizes().at(-1) >= 460);
  lightbox.getAnimations = () => [];
  env.elements.get('btn-lightbox-close').click();
  assert.ok(sizes().at(-1) < 460, 'zero active animations (e.g. prefers-reduced-motion) must shrink synchronously');
});

test('question card supports Ctrl+V keydown fallback, textarea context menu, rich-text paste pass-through, and multi-question button aria-labels', async () => {
  const env = createPageSandbox(getTarget('question'));
  const { timers } = installManualTimers(env);

  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    card: {
      cardId: 'q-paste-fallback-and-a11y',
      title: '自定义输入粘贴与无障碍',
      questions: [
        {
          id: 'q1',
          prompt: '部署策略',
          type: 'single',
          options: [{ value: 'a', label: '方案 A' }],
          allowCustom: true,
        },
        {
          id: 'q2',
          prompt: '补充备注',
          type: 'text',
        },
      ],
    },
    submission: null,
  });

  const blocks = () => env.elements.get('q-body').querySelectorAll('.q-item');
  const q1OtherBtn = Array.from(blocks()[0].querySelectorAll('.q-opt')).find((b) => b.dataset.optKind === 'custom');
  assert.ok(q1OtherBtn);
  q1OtherBtn.click();

  const ta1 = blocks()[0].querySelector('.q-textarea');
  const ta2 = blocks()[1].querySelector('.q-textarea');
  assert.ok(ta1 && ta2);

  // 1) Multi-question toolbar buttons carry disambiguated aria-labels starting with visible text.
  const q1PasteBtn = blocks()[0].querySelector('[data-btn-kind="paste"]');
  const q1PickBtn = blocks()[0].querySelector('[data-btn-kind="pick"]');
  const q2PasteBtn = blocks()[1].querySelector('[data-btn-kind="paste"]');
  assert.equal(q1PasteBtn.textContent, '粘贴');
  assert.equal(q1PasteBtn.getAttribute('aria-label'), '粘贴到「部署策略」');
  assert.equal(q1PickBtn.getAttribute('aria-label'), '选择本地文件到「部署策略」');
  assert.equal(q2PasteBtn.getAttribute('aria-label'), '粘贴到「补充备注」');

  const countClipCalls = () => env.posted.filter((m) => m.params?.name === 'read_clipboard_files').length;

  // 2) Rich-text paste (plain text + preview image file) passes through to native paste instead of converting to image attachment.
  let richPrevented = false;
  ta1.dispatch('paste', {
    target: ta1,
    clipboardData: {
      files: [{ name: 'image.png', type: 'image/png' }],
      types: ['text/plain', 'text/html', 'Files'],
      getData: (t) => (t === 'text/plain' ? '表格里的文字' : ''),
    },
    preventDefault() {
      richPrevented = true;
    },
  });
  assert.equal(richPrevented, false, 'rich-text with preview image must keep native text paste in textarea');
  assert.equal(countClipCalls(), 0);

  // 3) Ctrl+V keydown followed by native paste cancels fallback timer with zero extra RPC.
  ta1.dispatch('keydown', { key: 'v', code: 'KeyV', ctrlKey: true, target: ta1 });
  const canceledTimer = timers.findLast((t) => t.ms === 35);
  assert.ok(canceledTimer && !canceledTimer.cleared);
  ta1.dispatch('paste', {
    target: ta1,
    clipboardData: { files: [], types: ['text/plain'], getData: (t) => (t === 'text/plain' ? '原生粘贴' : '') },
    preventDefault() {},
  });
  assert.equal(canceledTimer.cleared, true, 'native paste must cancel keydown fallback timer');
  assert.equal(countClipCalls(), 0);

  // 4) Ctrl+V keydown when host iframe suppresses native paste falls back to read_clipboard_files and inserts text at cursor.
  ta1.value = '前缀 ';
  ta1.setSelectionRange(ta1.value.length, ta1.value.length);
  ta1.dispatch('keydown', { key: 'v', code: 'KeyV', ctrlKey: true, target: ta1 });
  const fallbackTimer = timers.findLast((t) => t.ms === 35 && !t.cleared);
  assert.ok(fallbackTimer);
  fallbackTimer.fn();

  const clipReq1 = env.posted.filter((m) => m.params?.name === 'read_clipboard_files').at(-1);
  assert.ok(clipReq1);
  assert.equal(clipReq1.params.arguments.preferText, true, 'textarea keydown fallback must pass preferText=true');
  reply(env, clipReq1.id, { structuredContent: { kind: 'text', items: [], text: '剪贴板文字', truncated: false } });
  await flush();
  assert.equal(ta1.value, '前缀 剪贴板文字');
  assert.strictEqual(env.sandbox.document.activeElement, ta1, 'fallback text paste must focus textarea');

  // 4b) Per-question toolbar Paste button and global Paste both keep image/file priority (no preferText).
  q1PasteBtn.click();
  const clipReqBtn = env.posted.filter((m) => m.params?.name === 'read_clipboard_files').at(-1);
  assert.ok(clipReqBtn && clipReqBtn.id !== clipReq1.id);
  assert.equal(clipReqBtn.params.arguments.preferText, undefined, 'per-question paste button must keep image/file priority');
  reply(env, clipReqBtn.id, { structuredContent: { kind: 'empty', items: [], text: '', truncated: false } });
  await flush();

  env.elements.get('btn-paste-global').click();
  const clipReqGlobal = env.posted.filter((m) => m.params?.name === 'read_clipboard_files').at(-1);
  assert.ok(clipReqGlobal && clipReqGlobal.id !== clipReqBtn.id);
  assert.equal(clipReqGlobal.params.arguments.preferText, undefined, 'global paste button must keep image priority');
  reply(env, clipReqGlobal.id, { structuredContent: { kind: 'empty', items: [], text: '', truncated: false } });
  await flush();

  // 5) Right-click context menu on textarea exposes Paste / Copy / Cut / Select All with aligned icons and works via Win32 clipboard RPC.
  ta1.setSelectionRange(0, 2);
  let ctxPrevented = false;
  ta1.dispatch('contextmenu', {
    target: ta1,
    clientX: 40,
    clientY: 60,
    preventDefault() { ctxPrevented = true; },
    stopPropagation() {},
  });
  assert.equal(ctxPrevented, true);
  const menuItems = Array.from(env.elements.get('ctx-menu').querySelectorAll('.ctx-menuitem'));
  const menuLabels = menuItems.map((b) => b.textContent);
  assert.ok(menuLabels.some((l) => l.includes('粘贴')));
  assert.ok(menuLabels.some((l) => l.includes('复制')));
  assert.ok(menuLabels.some((l) => l.includes('剪切')));
  assert.ok(menuLabels.some((l) => l.includes('全选')));
  const menuIcons = menuItems.map((b) => b.querySelector('.ctx-item-ico')?.dataset?.icon || null);
  assert.deepEqual(menuIcons, ['clip', 'copy', 'cut', 'select-all'], 'all textarea context-menu items must carry mapped icons');

  // Click Paste menu item to replace selected "前缀" with clipboard text (with preferText=true).
  menuItems.find((b) => b.textContent.includes('粘贴')).click();
  const clipReq2 = env.posted.filter((m) => m.params?.name === 'read_clipboard_files').at(-1);
  assert.ok(clipReq2 && clipReq2.id !== clipReqGlobal.id);
  assert.equal(clipReq2.params.arguments.preferText, true, 'textarea context-menu paste must pass preferText=true');
  reply(env, clipReq2.id, { structuredContent: { kind: 'text', items: [], text: '替换', truncated: false } });
  await flush();
  assert.equal(ta1.value, '替换 剪贴板文字');

  // 6) Context-menu Cut skips slicing when textarea value changed while async copy_text_to_clipboard was in flight.
  ta1.setSelectionRange(0, 2);
  ta1.dispatch('contextmenu', {
    target: ta1,
    clientX: 40,
    clientY: 60,
    preventDefault() {},
    stopPropagation() {},
  });
  const cutBtn1 = Array.from(env.elements.get('ctx-menu').querySelectorAll('.ctx-menuitem')).find((b) =>
    b.textContent.includes('剪切')
  );
  assert.ok(cutBtn1);
  cutBtn1.click();
  const copyReq1 = env.posted.filter((m) => m.params?.name === 'copy_text_to_clipboard').at(-1);
  assert.ok(copyReq1 && copyReq1.params.arguments.text === '替换');
  ta1.value = '用户新输入的完整句子';
  reply(env, copyReq1.id, { structuredContent: { ok: true } });
  await flush();
  assert.equal(ta1.value, '用户新输入的完整句子', 'cut must not slice modified textarea after async copy resolves');
  assert.match(env.elements.get('status-bar').textContent, /未删除/);

  // 7) Context-menu Cut deletes selection normally when textarea value is unchanged.
  ta1.setSelectionRange(0, 2);
  ta1.dispatch('contextmenu', {
    target: ta1,
    clientX: 40,
    clientY: 60,
    preventDefault() {},
    stopPropagation() {},
  });
  const cutBtn2 = Array.from(env.elements.get('ctx-menu').querySelectorAll('.ctx-menuitem')).find((b) =>
    b.textContent.includes('剪切')
  );
  cutBtn2.click();
  const copyReq2 = env.posted.filter((m) => m.params?.name === 'copy_text_to_clipboard').at(-1);
  assert.ok(copyReq2 && copyReq2.id !== copyReq1.id && copyReq2.params.arguments.text === '用户');
  reply(env, copyReq2.id, { structuredContent: { ok: true } });
  await flush();
  assert.equal(ta1.value, '新输入的完整句子');
});

test('question card restores and debounces drafts, opens the image lightbox, and attaches picked local files', async () => {
  const { env, timers } = createTimedPageSandbox('question');

  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  const card = {
    cardId: 'qcard_draft_ui_1',
    title: '草稿交互',
    files: [{ name: 'shot.png', path: 'D:\\shot.png', exists: true, isDirectory: false, ext: '.png', size: 1200, fileUri: 'file:///D:/shot.png' }],
    questions: [{ id: 'q1', prompt: '说明', type: 'text' }],
  };
  emitToolResult(env, { card, submission: null });

  // Respond to get_question_state with saved draft -> restores textarea without clobbering.
  const stateReq = env.posted.find((m) => m.params?.name === 'get_question_state');
  reply(env, stateReq.id, {
    structuredContent: {
      submission: null,
      draft: { answers: { q1: { text: '已恢复草稿', files: [] } }, extraFiles: [] },
    },
  });
  await flush();
  const ta = env.elements.get('q-body').querySelector('.q-textarea');
  assert.equal(ta.value, '已恢复草稿');

  // Typing triggers 500ms debounced save_question_draft.
  ta.value = '最新编辑内容';
  ta.dispatch('input');
  const draftTimer = timers.filter((t) => !t.cleared && t.ms === 500).at(-1);
  assert.ok(draftTimer);
  draftTimer.fn();
  const saveReq = env.posted.find((m) => m.params?.name === 'save_question_draft');
  assert.ok(saveReq);
  assert.equal(saveReq.params.arguments.answers.q1.text, '最新编辑内容');
  reply(env, saveReq.id, { structuredContent: { ok: true, saved: true } });
  await flush();

  // Clicking image thumbnail opens lightbox modal and requests high-res preview.
  const thumbBtn = env.elements.get('ref-files-list').querySelector('.file-chip-thumb-btn');
  assert.ok(thumbBtn);
  thumbBtn.click();
  assert.equal(env.elements.get('img-lightbox').open, true);
  assert.ok(env.posted.some((m) => m.params?.name === 'get_image_preview' && m.params.arguments.maxDim === 1440));

  // Clicking pick local files button calls pick_local_files and attaches result.
  env.elements.get('btn-pick-global').click();
  const pickReq = env.posted.find((m) => m.params?.name === 'pick_local_files');
  assert.ok(pickReq);
  reply(env, pickReq.id, {
    structuredContent: {
      cancelled: false,
      items: [{ name: 'doc.pdf', path: 'D:\\doc.pdf', exists: true, isDirectory: false, ext: '.pdf' }],
    },
  });
  await flush();
  assert.equal(env.elements.get('extra-files-bar').style.display, 'flex');
});

test('question draft restore keeps single-select exclusive and never resurrects abandoned custom input', async (t) => {
  const tmpDir = useTempDir(t);
  const h = createToolHarness(tmpDir, { drives: SAMPLE_DRIVES });
  const imgFile = path.join(h.pastedImagesDir, 'clipboard-20261127-130000-draft.png');
  fs.writeFileSync(imgFile, ONE_PX_PNG);

  const ask = await h.handle('ask_card', {
    title: '草稿互斥测试',
    questions: [
      { id: 'q1', prompt: '单选题', type: 'single', options: ['方案 A', '方案 B'] },
      { id: 'q2', prompt: '多选题', type: 'multi', options: ['项 1', '项 2'] },
      { id: 'q3', prompt: '历史兼容单选题', type: 'single', options: ['旧 A', '旧 B'] },
    ],
  });
  const card = ask.structuredContent.card;

  // Server normalizes stale custom content away when customOpen=false or single-select preset is selected.
  await h.handle('save_question_draft', {
    cardId: card.cardId,
    answers: {
      q1: { selected: ['o1'], customOpen: false, custom: '已放弃草稿', files: [imgFile] },
      q2: { selected: ['o1'], customOpen: false, custom: '多选已取消的其他', files: [imgFile] },
    },
    extraFiles: [],
  });
  const savedState = await h.handle('get_question_state', { cardId: card.cardId });
  assert.deepEqual(savedState.structuredContent.draft.answers.q1.selected, ['o1']);
  assert.equal(savedState.structuredContent.draft.answers.q1.customOpen, false);
  assert.equal(savedState.structuredContent.draft.answers.q1.custom, '');
  assert.deepEqual(savedState.structuredContent.draft.answers.q1.files, []);
  assert.equal(savedState.structuredContent.draft.answers.q2.customOpen, false);
  assert.equal(savedState.structuredContent.draft.answers.q2.custom, '');

  // UI side: even if an older persisted draft contains customOpen=false + stale custom/files, UI must respect customOpen=false and never submit stale custom.
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  emitToolResult(env, { card, submission: null });

  const stateReq = env.posted.find((m) => m.params?.name === 'get_question_state');
  reply(env, stateReq.id, {
    structuredContent: {
      submission: null,
      draft: {
        answers: {
          q1: { selected: ['o1'], customOpen: false, custom: '废弃草稿', files: [{ path: imgFile, name: 'draft.png', exists: true }] },
          q2: { selected: ['o1'], customOpen: false, custom: '废弃多选', files: [] },
          // Legacy draft without customOpen flag still restores custom input when no preset selected.
          q3: { selected: [], custom: '历史旧草稿', files: [] },
        },
        extraFiles: [],
      },
    },
  });
  await flush();

  const blocks = env.elements.get('q-body').querySelectorAll('.q-item');
  assert.equal(blocks[0].querySelectorAll('.q-opt.selected').length, 1, 'single-select must have exactly 1 selected option');
  assert.equal(blocks[0].querySelector('.q-textarea'), null, 'abandoned Other box must stay closed');
  assert.equal(blocks[1].querySelectorAll('.q-opt.selected').length, 1, 'multi-select must not re-open unchecked Other');
  assert.equal(blocks[1].querySelector('.q-textarea'), null);
  assert.equal(blocks[2].querySelector('.q-textarea')?.value, '历史旧草稿', 'legacy draft without customOpen still restores');

  // Submitting must send preset o1 for q1 and empty custom (never overwriting o1 with abandoned draft).
  env.elements.get('btn-submit').click();
  const prepReq = env.posted.find((m) => m.params?.name === 'submit_question_answer');
  assert.ok(prepReq);
  assert.deepEqual(Array.from(prepReq.params.arguments.answers.q1.selected), ['o1']);
  assert.equal(prepReq.params.arguments.answers.q1.custom, '');
  assert.deepEqual(Array.from(prepReq.params.arguments.answers.q1.files), []);
  assert.equal(prepReq.params.arguments.answers.q2.custom, '');
  assert.equal(prepReq.params.arguments.answers.q3.custom, '历史旧草稿');
});

test('question option clicks keep reference chips and file picking disables per-question buttons until settled', async () => {
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();
  emitToolResult(env, {
    card: {
      cardId: 'qcard_ui_p1_test',
      title: '交互验证',
      files: [{ name: 'ref.png', path: 'D:\\ref.png', exists: true, isDirectory: false, ext: '.png' }],
      questions: [
        { id: 'q1', prompt: '选择', type: 'single', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
        { id: 'q2', prompt: '文本', type: 'text' },
      ],
    },
    submission: null,
  });
  const initialRefChip = env.elements.get('ref-files-list').children[0];
  env.elements.get('q-body').querySelector('.q-opt').click();
  assert.strictEqual(env.elements.get('ref-files-list').children[0], initialRefChip, '#ref-files-list must not rebuild on option click');

  // Start picking -> per-question buttons disabled and status bar shows waiting message.
  const perQPickBtn = env.elements.get('q-body').querySelector('.q-pick-btn');
  const perQPasteBtn = env.elements.get('q-body').querySelector('.q-paste-btn');
  perQPickBtn.click();
  assert.equal(perQPickBtn.disabled, true);
  assert.equal(perQPasteBtn.disabled, true);
  assert.equal(env.elements.get('status-bar').classList.contains('show'), true);
  assert.match(env.elements.get('status-bar').textContent, /正在等待系统文件选择窗口/);

  const pickReq = env.posted.find((m) => m.params?.name === 'pick_local_files');
  reply(env, pickReq.id, { structuredContent: { cancelled: true, items: [] } });
  await flush();
  assert.equal(perQPickBtn.disabled, false);
  assert.equal(perQPasteBtn.disabled, false);
  assert.equal(env.elements.get('status-bar').classList.contains('show'), false);
});

test('question card latches textarea ResizeObserver oscillation at taller bound and shrinks immediately on explicit render', async () => {
  const env = createPageSandbox(getTarget('question'));
  let now = 2000;
  env.sandbox.Date = class extends Date {
    static now() {
      return now;
    }
  };
  let textareaCallback = null;
  env.sandbox.ResizeObserver = class {
    constructor(cb) {
      textareaCallback = cb;
    }
    observe() {}
    disconnect() {}
  };

  answerInitialize(env, { message: {} }, { theme: 'light', containerDimensions: { maxHeight: 700 } });
  await flush();

  const cardEl = env.elements.get('qcard');
  const bodyEl = env.elements.get('q-body');
  const setCardMetrics = (cardH, bodyClientH, bodyScrollH) => {
    cardEl.scrollHeight = cardH;
    bodyEl.clientHeight = bodyClientH;
    bodyEl.scrollHeight = bodyScrollH;
  };
  const sizeHeights = () =>
    env.posted.filter((m) => m.method === 'ui/notifications/size-changed').map((m) => m.params.height);

  setCardMetrics(280, 160, 160);
  emitToolResult(env, {
    card: {
      cardId: 'qcard_osc_01',
      title: '防抽动测试',
      questions: [
        {
          id: 'q1',
          prompt: '请选择方案',
          type: 'single',
          options: [
            { value: 'a', label: '方案 A', hint: '标准实现' },
            { value: 'b', label: '方案 B', hint: '备选实现' },
          ],
        },
      ],
    },
    submission: null,
  });

  // Expanding "Other" custom input triggers explicit render() and attaches textarea ResizeObserver.
  setCardMetrics(340, 220, 220);
  const customBtn = Array.from(bodyEl.querySelectorAll('.q-opt')).find((b) => b.dataset?.optKind === 'custom');
  assert.ok(customBtn);
  customBtn.click();
  assert.equal(typeof textareaCallback, 'function');
  assert.equal(sizeHeights().at(-1), 340);

  // Simulate scrollbar-induced A -> B -> A -> B oscillation on textarea ResizeObserver.
  now += 16;
  setCardMetrics(340, 220, 244); // +24px wrap -> 364
  textareaCallback();
  assert.equal(sizeHeights().at(-1), 364);

  const countAfterGrow = sizeHeights().length;
  for (let i = 0; i < 4; i += 1) {
    now += 16;
    setCardMetrics(340, 220, 220); // scrollbar gone -> tries to drop back to 340
    textareaCallback();
  }
  assert.equal(
    sizeHeights().length,
    countAfterGrow,
    'textarea ResizeObserver reversal must latch at 364 instead of bouncing between 340 and 364'
  );

  // Clicking a preset option collapses the custom box via explicit render(), clearing the hold immediately.
  now += 16;
  setCardMetrics(280, 160, 160);
  const presetBtn = Array.from(bodyEl.querySelectorAll('.q-opt')).find((b) => b.dataset?.optKind === 'preset');
  presetBtn.click();
  assert.equal(sizeHeights().at(-1), 280, 'explicit render() must clear oscillation hold and shrink immediately');
});

test('question UX upgrades: progress missing-required tooltip, delayed paste loading cue, and lightbox copy path', async () => {
  const env = createPageSandbox(getTarget('question'));
  const { timers } = installManualTimers(env);
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    card: {
      cardId: 'qcard_ux_01',
      title: '交互细节测试',
      files: [{ name: 'shot.png', path: 'D:\\repo\\shot.png', exists: true, ext: '.png', thumbDataUrl: 'data:image/png;base64,AA==' }],
      questions: [
        { id: 'q1', prompt: '必填题一', type: 'single', options: [{ value: 'a', label: 'A' }] },
        { id: 'q2', prompt: '选填题二', type: 'text', optional: true },
      ],
    },
    submission: null,
  });
  await flush();

  // 1) Progress tooltip surfaces missing required count, updating once answered.
  const qCount = env.elements.get('q-count');
  assert.match(qCount.title, /还有 1 道必填题未作答/);
  env.elements.get('q-body').querySelector('.q-opt').click();
  assert.match(qCount.title, /必填题已全部完成/);

  // 2) Slow clipboard paste shows delayed pending status at 220ms and clears cleanly on silent text insert.
  const q2Ta = env.elements.get('q-body').querySelector('.q-textarea');
  const q2PasteBtn = env.elements.get('q-body').querySelector('.q-paste-btn');
  q2PasteBtn.click();
  const pendingTimer = timers.findLast((t) => t.ms === 220 && !t.cleared);
  assert.ok(pendingTimer, 'paste must schedule delayed 220ms pending status timer');
  pendingTimer.fn();
  assert.equal(env.elements.get('status-bar').textContent, '正在读取剪贴板…');
  const clipReq = env.posted.filter((m) => m.params?.name === 'read_clipboard_files').at(-1);
  reply(env, clipReq.id, { structuredContent: { kind: 'text', text: '粘贴的文本', items: [] } });
  await flush();
  assert.equal(q2Ta.value, '粘贴的文本');
  assert.equal(env.elements.get('status-bar').textContent, '');

  // 4) Initial tool-result error without prior title must switch placeholder title from '正在加载提问卡片…' to '提问卡片加载失败'.
  const errEnv = createPageSandbox(getTarget('question'));
  errEnv.elements.get('q-title').textContent = '正在加载提问卡片…';
  answerInitialize(errEnv, { message: {} });
  await flush();
  errEnv.emitWindowMessage({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-result',
    params: { isError: true, content: [{ type: 'text', text: '卡片不存在' }] },
  });
  await flush();
  assert.equal(errEnv.elements.get('q-title').textContent, '提问卡片加载失败');

  // 3) Image Lightbox exposes copy-path button aligned with Quick Look.
  env.elements.get('ref-files-list').querySelector('.file-chip-thumb-btn').click();
  assert.equal(env.elements.get('img-lightbox').open, true);
  env.elements.get('btn-lightbox-copy').click();
  const copyReq = env.posted.filter((m) => m.params?.name === 'copy_text_to_clipboard').at(-1);
  assert.ok(copyReq);
  assert.equal(copyReq.params.arguments.text, 'D:\\repo\\shot.png');
  reply(env, copyReq.id, { structuredContent: { ok: true } });
  await flush();
  assert.match(env.elements.get('img-lightbox-status').textContent, /已复制完整路径/);
});

test('question card supports ArrowDown/ArrowUp option roving and lightbox zoom HUD + 0-key reset', async () => {
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { message: {} });
  await flush();

  emitToolResult(env, {
    card: {
      cardId: 'qcard_roving_01',
      title: '键盘选项漫游与灯箱缩放',
      files: [{ name: 'shot.png', path: 'D:\\repo\\shot.png', exists: true, ext: '.png', thumbDataUrl: 'data:image/png;base64,AA==' }],
      questions: [
        {
          id: 'q1',
          prompt: '选择策略',
          type: 'single',
          allowCustom: false,
          options: [
            { value: 'a', label: '选项 A' },
            { value: 'b', label: '选项 B' },
            { value: 'c', label: '选项 C' },
          ],
        },
      ],
    },
    submission: null,
  });
  await flush();

  const optsWrap = env.elements.get('q-body').querySelector('.q-options');
  const opts = optsWrap.querySelectorAll('.q-opt');
  opts[0].focus();
  optsWrap.dispatch('keydown', { key: 'ArrowDown', target: opts[0], preventDefault() {} });
  assert.strictEqual(env.sandbox.document.activeElement, opts[1]);
  optsWrap.dispatch('keydown', { key: 'ArrowUp', target: opts[1], preventDefault() {} });
  assert.strictEqual(env.sandbox.document.activeElement, opts[0]);
  optsWrap.dispatch('keydown', { key: 'ArrowUp', target: opts[0], preventDefault() {} });
  assert.strictEqual(env.sandbox.document.activeElement, opts[2], 'ArrowUp from first option wraps to last');

  // Lightbox mounts .zoom-hud and pressing 0 resets zoomed image back to 100%.
  env.elements.get('ref-files-list').querySelector('.file-chip-thumb-btn').click();
  const lbBody = env.elements.get('img-lightbox-body');
  const lbImg = env.elements.get('img-lightbox-img');
  const hud = lbBody.querySelector('.zoom-hud');
  assert.ok(hud, 'lightbox must mount .zoom-hud');
  lbImg.dispatch('click', { clientX: 100, clientY: 100 });
  assert.equal(lbBody.classList.contains('is-zoomed'), true);
  assert.equal(hud.getAttribute('aria-hidden'), 'false');
  env.elements.get('img-lightbox').dispatch('keydown', { key: '0', target: env.elements.get('img-lightbox'), preventDefault() {}, stopPropagation() {} });
  assert.equal(lbBody.classList.contains('is-zoomed'), false);
  assert.equal(hud.getAttribute('aria-hidden'), 'true');
});

test('question paste text fallback preserves original selection range without stealing focus from another question', async () => {
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    card: {
      cardId: 'qcard_paste_focus_range',
      title: '跨题粘贴光标保真',
      questions: [
        { id: 'q1', prompt: '第一题', type: 'text' },
        { id: 'q2', prompt: '第二题', type: 'text' },
      ],
    },
    submission: null,
  });
  const stateReq = env.posted.find((m) => m.params?.name === 'get_question_state');
  reply(env, stateReq.id, { structuredContent: { submission: null } });
  await flush();

  const textareas = env.elements.get('q-body').querySelectorAll('.q-textarea');
  assert.equal(textareas.length, 2);
  const [ta1, ta2] = textareas;

  // 1) User selects [2, 4] ("cd") in Q1, triggers Ctrl+V async clipboard read, then immediately moves focus to Q2.
  ta1.value = 'abcdef';
  ta1.dispatch('input');
  ta1.focus();
  ta1.setSelectionRange(2, 4);
  ta1.dispatch('paste', {
    clipboardData: { getData: () => '', files: [], types: [] },
    preventDefault() {},
  });
  const clipReq1 = env.posted.filter((m) => m.params?.name === 'read_clipboard_files').at(-1);
  assert.ok(clipReq1);
  assert.equal(clipReq1.params.arguments.preferText, true);

  ta2.focus();
  assert.strictEqual(env.sandbox.document.activeElement, ta2);

  reply(env, clipReq1.id, { structuredContent: { kind: 'text', items: [], text: 'XY' } });
  await flush();
  assert.equal(ta1.value, 'abXYef', 'text fallback must replace Q1 snapshot range [2, 4]');
  assert.strictEqual(
    env.sandbox.document.activeElement,
    ta2,
    'focus must remain on Q2 and never be stolen back to Q1'
  );

  // 2) When user stays on Q1 during async paste, caret lands right after inserted text and focus remains on Q1.
  ta1.focus();
  ta1.value = 'hello world';
  ta1.dispatch('input');
  ta1.setSelectionRange(5, 6);
  ta1.dispatch('paste', {
    clipboardData: { getData: () => '', files: [], types: [] },
    preventDefault() {},
  });
  const clipReq2 = env.posted.filter((m) => m.params?.name === 'read_clipboard_files').at(-1);
  assert.ok(clipReq2 && clipReq2.id !== clipReq1.id);
  reply(env, clipReq2.id, { structuredContent: { kind: 'text', items: [], text: '---' } });
  await flush();
  assert.equal(ta1.value, 'hello---world');
  assert.equal(ta1.selectionStart, 8);
  assert.equal(ta1.selectionEnd, 8);
  assert.strictEqual(env.sandbox.document.activeElement, ta1);
});

test('question picking/pasting concurrency lock blocks late hydration overwrite and disables all chip remove buttons', async () => {
  // 1) Late get_question_state hydration arriving during picking must not overwrite current draft.
  const envPick = createPageSandbox(getTarget('question'));
  answerInitialize(envPick, { message: {}, updateModelContext: {} });
  await flush();

  const seedFileQ = { name: 'q-note.txt', path: 'D:\\docs\\q-note.txt', exists: true, ext: '.txt' };
  const seedFileG = { name: 'global.txt', path: 'D:\\docs\\global.txt', exists: true, ext: '.txt' };
  emitToolResult(envPick, {
    card: {
      cardId: 'qcard_lock_pick',
      title: '并发锁测试（选文件）',
      questions: [{ id: 'q1', prompt: '说明', type: 'text' }],
    },
    draft: {
      answers: { q1: { text: '初始草稿', files: [seedFileQ] } },
      extraFiles: [seedFileG],
    },
    submission: null,
  });
  const hydratePickReq = envPick.posted.find((m) => m.params?.name === 'get_question_state');
  assert.ok(hydratePickReq);

  const qRemoveBtnsBefore = envPick.elements.get('q-body').querySelectorAll('.file-chip-btn.remove');
  const gRemoveBtnsBefore = envPick.elements.get('extra-files-list').querySelectorAll('.file-chip-btn.remove');
  assert.equal(qRemoveBtnsBefore.length, 1);
  assert.equal(gRemoveBtnsBefore.length, 1);
  assert.equal(qRemoveBtnsBefore[0].disabled, false);
  assert.equal(gRemoveBtnsBefore[0].disabled, false);

  // Start picking -> all per-question & global chip remove buttons must be disabled.
  envPick.elements.get('btn-pick-global').click();
  assert.equal(qRemoveBtnsBefore[0].disabled, true, 'per-question chip remove button must disable while picking');
  assert.equal(gRemoveBtnsBefore[0].disabled, true, 'global chip remove button must disable while picking');

  // Late hydration arrives while picking is in flight -> must be ignored instead of overwriting draft.
  reply(envPick, hydratePickReq.id, {
    structuredContent: {
      submission: null,
      draft: { answers: { q1: { text: '陈旧服务端草稿', files: [] } }, extraFiles: [] },
    },
  });
  await flush();
  assert.equal(envPick.elements.get('q-body').querySelector('.q-textarea').value, '初始草稿');
  assert.equal(envPick.elements.get('q-body').querySelectorAll('.file-chip').length, 1);
  assert.equal(envPick.elements.get('extra-files-list').querySelectorAll('.file-chip').length, 1);

  const pickReq = envPick.posted.find((m) => m.params?.name === 'pick_local_files');
  reply(envPick, pickReq.id, { structuredContent: { cancelled: true, items: [] } });
  await flush();
  assert.equal(envPick.elements.get('q-body').querySelector('.file-chip-btn.remove').disabled, false);
  assert.equal(envPick.elements.get('extra-files-list').querySelector('.file-chip-btn.remove').disabled, false);

  // 2) Late get_question_state hydration arriving during pasting must not overwrite current draft either.
  const envPaste = createPageSandbox(getTarget('question'));
  answerInitialize(envPaste, { message: {}, updateModelContext: {} });
  await flush();
  emitToolResult(envPaste, {
    card: {
      cardId: 'qcard_lock_paste',
      title: '并发锁测试（粘贴）',
      questions: [{ id: 'q1', prompt: '说明', type: 'text', recommended: '保留默认值' }],
    },
    submission: null,
  });
  const hydratePasteReq = envPaste.posted.find((m) => m.params?.name === 'get_question_state');
  assert.ok(hydratePasteReq);

  envPaste.elements.get('btn-paste-global').click();
  reply(envPaste, hydratePasteReq.id, {
    structuredContent: {
      submission: null,
      draft: { answers: { q1: { text: '迟到历史覆盖', files: [] } }, extraFiles: [] },
    },
  });
  await flush();
  assert.equal(envPaste.elements.get('q-body').querySelector('.q-textarea').value, '保留默认值');

  const clipReq = envPaste.posted.find((m) => m.params?.name === 'read_clipboard_files');
  reply(envPaste, clipReq.id, { structuredContent: { kind: 'empty', items: [] } });
  await flush();
  assert.equal(envPaste.elements.get('q-body').querySelector('.q-textarea').value, '保留默认值');
});

test('question surfaces explicit notice instead of silently dropping picked files when custom input hides mid-pick', async () => {
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    card: {
      cardId: 'qcard_pick_custom_hidden',
      title: '选文件期间切回预设选项',
      questions: [
        {
          id: 'q1',
          prompt: '选择实现路径',
          type: 'single',
          allowCustom: true,
          options: [
            { value: 'a', label: '方案 A' },
            { value: 'b', label: '方案 B' },
          ],
        },
      ],
    },
    submission: null,
  });
  const stateReq = env.posted.find((m) => m.params?.name === 'get_question_state');
  reply(env, stateReq.id, { structuredContent: { submission: null } });
  await flush();

  const bodyEl = env.elements.get('q-body');
  const statusBar = env.elements.get('status-bar');
  const customOpt = bodyEl.querySelectorAll('.q-opt').find((b) => b.dataset?.optKind === 'custom');
  const presetOptA = bodyEl.querySelectorAll('.q-opt').find((b) => b.dataset?.opt === 'a');
  assert.ok(customOpt && presetOptA);

  // Open "其他" custom box and launch per-question file picker.
  customOpt.click();
  const perQPickBtn = bodyEl.querySelector('.q-pick-btn');
  assert.ok(perQPickBtn);
  perQPickBtn.click();
  const pickReq = env.posted.filter((m) => m.params?.name === 'pick_local_files').at(-1);
  assert.ok(pickReq);

  // While picker dialog is open, user switches back to preset Option A (hiding the "其他" box).
  presetOptA.click();
  assert.equal(bodyEl.querySelector('.q-input-box'), null);

  // Picker resolves with 2 selected files -> must keep visible Chinese notice instead of clearing status bar silently.
  reply(env, pickReq.id, {
    structuredContent: {
      cancelled: false,
      items: [
        { name: 'spec.pdf', path: 'D:\\docs\\spec.pdf', exists: true, isDirectory: false, ext: '.pdf' },
        { name: 'shot.png', path: 'D:\\docs\\shot.png', exists: true, isDirectory: false, ext: '.png' },
      ],
    },
  });
  await flush();

  assert.equal(statusBar.classList.contains('show'), true, 'status bar must stay visible to warn about skipped files');
  assert.equal(statusBar.classList.contains('error'), true);
  assert.equal(statusBar.textContent, '原输入目标已切换，未附加所选的 2 个文件');
  assert.equal(bodyEl.querySelector('.q-input-box'), null);
  assert.equal(env.elements.get('btn-submit').disabled, false);

  // Submitting confirms preset A is sent with zero leaked files.
  env.elements.get('btn-submit').click();
  const submitReq = env.posted.filter((m) => m.params?.name === 'submit_question_answer').at(-1);
  assert.deepEqual(Array.from(submitReq.params.arguments.answers.q1.selected), ['a']);
  assert.deepEqual(Array.from(submitReq.params.arguments.answers.q1.files), []);
  assert.deepEqual(Array.from(submitReq.params.arguments.extraFiles), []);
});

test('question edit-resubmit syncs newly attached screenshots via editOnly without spamming on text edits and keeps protection across cancel-restore', async () => {
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  const oldShot = { name: 'clipboard-old.png', path: 'D:\\pasted\\clipboard-old.png', exists: true, isDirectory: false, ext: '.png' };
  const newShot = { name: 'clipboard-new.png', path: 'D:\\pasted\\clipboard-new.png', exists: true, isDirectory: false, ext: '.png' };
  const card = {
    cardId: 'qcard_edit_ref_sync',
    title: '修改态截图保护',
    questions: [{ id: 'q1', prompt: '补充说明', type: 'text' }],
  };
  const submission = {
    answers: { q1: { text: '初版回答', files: [oldShot] } },
    extraFiles: [],
    formattedText: '【回答 · 修改态截图保护】\n1. 补充说明\n   → 初版回答',
    deliveredVia: 'message',
    submittedAt: Date.now(),
  };

  emitToolResult(env, { card, submission });
  await flush();

  const draftReqs = () => env.posted.filter((m) => m.params?.name === 'save_question_draft');

  // 1) Enter edit-resubmit mode and change only text -> ZERO save_question_draft RPCs.
  env.elements.get('btn-edit-answer').click();
  const ta = env.elements.get('q-body').querySelector('.q-textarea');
  ta.value = '只改文字不加图';
  ta.dispatch('input');
  assert.equal(draftReqs().length, 0, 'text-only edit in resubmit mode must not send save_question_draft');

  // 2) Paste a new screenshot during edit-resubmit -> immediately syncs editOnly attachment references.
  env.elements.get('btn-paste-global').click();
  const pasteReq = env.posted.filter((m) => m.params?.name === 'read_clipboard_files').at(-1);
  reply(env, pasteReq.id, { structuredContent: { kind: 'image', items: [newShot] } });
  await flush();

  assert.equal(draftReqs().length, 1);
  assert.equal(draftReqs()[0].params.arguments.editOnly, true);
  assert.deepEqual(Array.from(draftReqs()[0].params.arguments.extraFiles), [oldShot.path, newShot.path]);
  reply(env, draftReqs()[0].id, { structuredContent: { ok: true, saved: true, editOnly: true } });
  await flush();

  // 3) Cancel edit -> restorableEditDraft still holds newShot, so protection stays active without clearing.
  env.elements.get('btn-cancel-edit').click();
  assert.equal(draftReqs().length, 1, 'cancel with restorable edit draft must keep edit references protected');

  // 3b) Clicking "修改回答" directly (discarding restorableEditDraft instead of clicking "恢复修改") must sync away abandoned newShot.
  env.elements.get('btn-edit-answer').click();
  assert.equal(draftReqs().length, 2, 're-entering fresh edit mode after abandoning restorable edit must sync cleared attachments');
  assert.equal(draftReqs()[1].params.arguments.editOnly, true);
  assert.deepEqual(Array.from(draftReqs()[1].params.arguments.extraFiles), [oldShot.path]);
  reply(env, draftReqs()[1].id, { structuredContent: { ok: true, saved: true, editOnly: true } });
  await flush();

  // Re-attach newShot, cancel, then use "恢复修改" to verify restore -> remove -> cancel path cleanly clears refs.
  env.elements.get('btn-paste-global').click();
  const pasteReq2 = env.posted.filter((m) => m.params?.name === 'read_clipboard_files').at(-1);
  reply(env, pasteReq2.id, { structuredContent: { kind: 'image', items: [newShot] } });
  await flush();
  assert.equal(draftReqs().length, 3);
  reply(env, draftReqs()[2].id, { structuredContent: { ok: true, saved: true, editOnly: true } });
  await flush();
  env.elements.get('btn-cancel-edit').click();

  // 4) Restore edit, remove newShot, and cancel again -> now no changes remain, so edit references clear.
  env.elements.get('btn-restore-edit').click();
  const removeBtn = env.elements.get('extra-files-list').querySelector('.file-chip-btn.remove');
  assert.ok(removeBtn);
  removeBtn.click();
  assert.equal(draftReqs().length, 4);
  assert.deepEqual(Array.from(draftReqs()[3].params.arguments.extraFiles), [oldShot.path]);
  reply(env, draftReqs()[3].id, { structuredContent: { ok: true, saved: true, editOnly: true } });
  await flush();

  // Revert text back to baseline so cancelling drops restorableEditDraft and clears edit references.
  const ta2 = env.elements.get('q-body').querySelector('.q-textarea');
  ta2.value = '初版回答';
  ta2.dispatch('input');
  env.elements.get('btn-cancel-edit').click();
  assert.equal(draftReqs().length, 5);
  assert.equal(draftReqs()[4].params.arguments.editOnly, true);
  assert.deepEqual(Array.from(draftReqs()[4].params.arguments.extraFiles), []);
});

test('question UX upgrades: single-text denoise, Home/End options, image preview lightbox + aux + retry, char counter, draft restore default, and edit submit label', async () => {
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { message: {}, updateModelContext: {}, openFile: {} });
  await flush();

  const el = (id) => env.elements.get(id);

  // 1) Single text question hides redundant footer paste/pick buttons and hides noisy "1 题" badge, while keeping progressive char counter.
  emitToolResult(env, {
    card: {
      cardId: 'qcard_ux_single_text',
      title: '单题降噪',
      files: [{ name: 'shot.png', path: 'D:\\repo\\shot.png', exists: true, isDirectory: false, ext: '.png', fileUri: 'file:///D:/repo/shot.png' }],
      questions: [{ id: 'q1', prompt: '请补充需求', type: 'text' }],
    },
    submission: null,
  });
  await flush();
  assert.equal(el('q-count').style.display, 'none');
  assert.equal(el('btn-paste-global').style.display, 'none');
  assert.equal(el('btn-pick-global').style.display, 'none');

  // Clicking "预览" button on image reference chip opens Lightbox directly and shows "侧栏预览" button inside Lightbox.
  const imgPreviewBtn = el('ref-files-list').querySelector('.file-chip-btn');
  assert.equal(imgPreviewBtn?.textContent, '预览');
  imgPreviewBtn.click();
  assert.equal(el('img-lightbox').open, true);
  assert.equal(el('btn-lightbox-preview').style.display, 'inline-flex');

  // Fail lightbox high-res preview -> Retry button re-triggers get_image_preview.
  const lbReq1 = env.posted.filter((m) => m.params?.name === 'get_image_preview').at(-1);
  reply(env, lbReq1.id, { isError: true, content: [{ type: 'text', text: '读取超时' }] });
  await flush();
  const lbRetryBtn = el('img-lightbox-loading').querySelector('button');
  assert.equal(lbRetryBtn?.textContent, '重试');
  lbRetryBtn.focus();
  const countBeforeRetry = env.posted.filter((m) => m.params?.name === 'get_image_preview').length;
  lbRetryBtn.click();
  assert.equal(env.posted.filter((m) => m.params?.name === 'get_image_preview').length, countBeforeRetry + 1);
  assert.strictEqual(env.sandbox.document.activeElement, el('img-lightbox'), 'retrying lightbox load must return focus to dialog');
  el('btn-lightbox-close').click();

  // Progressive char counter appears at >=80% of MAX_ANSWER_LEN (12000) and blocks over-limit locally without RPC.
  const ta = el('q-body').querySelector('.q-textarea');
  const counter = el('q-body').querySelector('.q-char-count');
  assert.equal(counter.style.display, 'none');
  ta.value = 'a'.repeat(10000);
  ta.dispatch('input');
  assert.equal(counter.style.display, 'inline');
  assert.match(counter.textContent, /10000 \/ 12000/);
  ta.value = 'a'.repeat(12005);
  ta.dispatch('input');
  assert.equal(counter.classList.contains('is-over'), true);
  el('btn-submit').click();
  await flush();
  assert.equal(env.posted.filter((m) => m.params?.name === 'submit_question_answer').length, 0);
  assert.match(el('status-bar').textContent, /12000/);

  // 2) Multi-question with optional item, restored draft "恢复默认" action, Home/End option nav, and edit-resubmit label.
  emitToolResult(env, {
    card: {
      cardId: 'qcard_ux_multi_draft',
      title: '多题与草稿恢复',
      questions: [
        {
          id: 'q1',
          prompt: '必选策略',
          type: 'single',
          recommended: 'a',
          options: [
            { value: 'a', label: 'A' },
            { value: 'b', label: 'B' },
            { value: 'c', label: 'C' },
          ],
        },
        { id: 'q2', prompt: '选填备注', type: 'text', optional: true },
      ],
    },
    draft: {
      answers: { q1: { selected: ['b'], custom: '', files: [] } },
      extraFiles: [],
    },
    submission: null,
  });
  await flush();

  const hydrateReq = env.posted.filter((m) => m.params?.name === 'get_question_state').at(-1);
  assert.ok(hydrateReq);
  reply(env, hydrateReq.id, {
    structuredContent: {
      draft: {
        answers: { q1: { selected: ['b'], custom: '', files: [] } },
        extraFiles: [],
      },
      submission: null,
    },
  });
  await flush();

  // Progress shows "可提交" when required items are answered and optional remains.
  assert.equal(el('q-count').textContent, '已答 1 / 2 题 · 可提交');

  // Restored draft status offers "恢复默认" restoring recommended option 'a'.
  const restoreDefaultBtn = el('status-bar').querySelector('.status-bar-action');
  assert.equal(restoreDefaultBtn?.textContent, '恢复默认');
  restoreDefaultBtn.click();
  const opts = el('q-body').querySelectorAll('.q-opt');
  assert.equal(opts[0].classList.contains('selected'), true);
  assert.equal(opts[1].classList.contains('selected'), false);

  // Home / End move focus to first / last option inside .q-options.
  const optsEl = el('q-body').querySelector('.q-options');
  opts[0].focus();
  optsEl.dispatch('keydown', { key: 'End', target: opts[0], preventDefault() {} });
  assert.strictEqual(env.sandbox.document.activeElement, opts.at(-1));
  optsEl.dispatch('keydown', { key: 'Home', target: opts.at(-1), preventDefault() {} });
  assert.strictEqual(env.sandbox.document.activeElement, opts[0]);

  // Edit-resubmit mode updates primary button text to "重新提交并发送".
  emitToolResult(env, {
    card: {
      cardId: 'qcard_ux_resubmit_label',
      title: '重填文案',
      questions: [{ id: 'q1', prompt: '意见', type: 'text' }],
    },
    submission: {
      deliveryId: 'd-edit-1',
      deliveredVia: 'message',
      answers: { q1: { text: '原回答', files: [] } },
      extraFiles: [],
      formattedText: '原回答',
    },
  });
  el('btn-edit-answer').click();
  assert.equal(el('btn-submit').textContent, '重新提交并发送');
  assert.equal(el('btn-attach').textContent, '引用到对话');
});

test('WP5: edit-resubmit validates locally, allowCustom=false drops files on restore, ref chip shows :L location, and global paste/drag/visibility/CSS guards hold', async () => {
  const env = createPageSandbox(getTarget('question'));
  installManualTimers(env);
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  const el = (id) => env.elements.get(id);

  // 1) Reference file chip shows compact :L10-L25 location and context menu offers copy-with-line.
  emitToolResult(env, {
    card: {
      cardId: 'qcard_wp5_resubmit_and_loc',
      title: 'WP5 综合回归',
      limits: { maxAnswerLen: 20, maxAttachmentsPerQ: 10, maxCardAttachments: 15 },
      files: [
        {
          name: 'app.js',
          relativePath: 'src/app.js',
          path: 'D:\\repo\\src\\app.js',
          location: 'L10-L25',
          note: '核心入口',
          exists: true,
          isDirectory: false,
          ext: '.js',
        },
      ],
      questions: [
        {
          id: 'q1',
          prompt: '必填说明',
          type: 'text',
        },
        {
          id: 'q2',
          prompt: '固定单选',
          type: 'single',
          allowCustom: false,
          options: [
            { value: 'a', label: 'A' },
            { value: 'b', label: 'B' },
          ],
        },
      ],
    },
    submission: {
      deliveryId: 'd-wp5-1',
      deliveredVia: 'message',
      answers: {
        q1: { text: '原回答', files: [] },
        q2: {
          selected: ['a'],
          custom: '不应恢复的自定义',
          files: [{ name: 'leak.png', path: 'D:\\repo\\leak.png', exists: true, ext: '.png' }],
        },
      },
      extraFiles: [],
      formattedText: '原回答',
    },
  });
  await flush();

  const refChip = el('ref-files-list').querySelector('.file-chip');
  assert.ok(refChip);
  assert.equal(refChip.querySelector('.file-chip-loc')?.textContent, ':L10-L25');
  assert.match(refChip.title, /src\\app\.js#L10-L25/);

  refChip.dispatch('contextmenu', { clientX: 20, clientY: 20, preventDefault() {}, stopPropagation() {} });
  const copyLineItem = Array.from(el('ctx-menu').querySelectorAll('.ctx-menuitem')).find((b) =>
    b.textContent.includes('复制路径（含行号）')
  );
  assert.ok(copyLineItem, 'reference chip with location must expose copy-with-line menu item');
  copyLineItem.click();
  const copyLineReq = env.posted.findLast((m) => m.params?.name === 'copy_text_to_clipboard');
  assert.equal(copyLineReq?.params?.arguments?.text, 'D:\\repo\\src\\app.js#L10-L25');
  reply(env, copyLineReq.id, { structuredContent: { ok: true } });
  await flush();

  // 2) Edit-resubmit drops disallowed custom/files on allowCustom=false and enforces required + maxAnswerLen locally.
  el('btn-edit-answer').click();
  const q2Block = el('q-body').querySelectorAll('.q-item')[1];
  assert.equal(q2Block.querySelector('.q-textarea'), null, 'allowCustom=false must not restore custom box');
  assert.equal(q2Block.querySelector('.file-chip'), null, 'allowCustom=false must not restore files');

  const ta = el('q-body').querySelector('.q-textarea');
  const submitCountBefore = env.posted.filter((m) => m.params?.name === 'submit_question_answer').length;

  // Empty required text in edit-resubmit -> blocked locally with invalid state.
  ta.value = '';
  ta.dispatch('input');
  el('btn-submit').click();
  await flush();
  assert.equal(env.posted.filter((m) => m.params?.name === 'submit_question_answer').length, submitCountBefore);
  assert.equal(el('q-body').querySelectorAll('.q-item')[0].classList.contains('invalid'), true);
  assert.match(el('status-bar').textContent, /必填问题/);

  // Overlength text in edit-resubmit -> blocked locally using card.limits.maxAnswerLen (20).
  ta.value = 'x'.repeat(25);
  ta.dispatch('input');
  el('btn-submit').click();
  await flush();
  assert.equal(env.posted.filter((m) => m.params?.name === 'submit_question_answer').length, submitCountBefore);
  assert.match(el('status-bar').textContent, /20/);

  // Valid edit-resubmit -> proceeds to prepare with cleaned allowCustom=false answer.
  ta.value = '新回答';
  ta.dispatch('input');
  el('btn-submit').click();
  const prepEdit = env.posted.findLast((m) => m.params?.name === 'submit_question_answer');
  assert.equal(prepEdit.params.arguments.phase, 'prepare');
  assert.equal(prepEdit.params.arguments.allowOverwrite, true);
  assert.deepEqual(
    JSON.parse(JSON.stringify(prepEdit.params.arguments.answers.q2)),
    { selected: ['a'], custom: '', files: [] }
  );

  // 3) Draft flush on visibilitychange (hidden) & pagehide, global Ctrl+V 35ms fallback, and dragover/drop guard.
  const env2 = createPageSandbox(getTarget('question'));
  const { timers: timers2 } = installManualTimers(env2);
  answerInitialize(env2, { message: {} });
  await flush();

  emitToolResult(env2, {
    card: {
      cardId: 'qcard_wp5_draft_and_events',
      title: '草稿与快捷键兜底',
      questions: [
        { id: 'q1', prompt: '方案', type: 'single', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
        { id: 'q2', prompt: '备注', type: 'text', optional: true },
      ],
    },
    submission: null,
  });
  reply(env2, env2.posted.findLast((m) => m.params?.name === 'get_question_state').id, { structuredContent: { submission: null } });
  await flush();

  // Select option -> schedules 500ms draftSaveTimer without sending immediately.
  const countDrafts = () => env2.posted.filter((m) => m.params?.name === 'save_question_draft').length;
  env2.elements.get('q-body').querySelector('.q-opt').click();
  assert.equal(countDrafts(), 0);

  // visibilityState='visible' must not flush; 'hidden' flushes immediately once.
  env2.sandbox.document.visibilityState = 'visible';
  env2.emitDocumentEvent('visibilitychange');
  assert.equal(countDrafts(), 0);
  env2.sandbox.document.visibilityState = 'hidden';
  env2.emitDocumentEvent('visibilitychange');
  assert.equal(countDrafts(), 1);
  reply(env2, env2.posted.findLast((m) => m.params?.name === 'save_question_draft').id, { structuredContent: { ok: true } });
  await flush();

  // Non-input Ctrl+V: cancelled if document paste arrives within 35ms; otherwise fires read_clipboard_files.
  const clipCount = () => env2.posted.filter((m) => m.params?.name === 'read_clipboard_files').length;
  env2.sandbox.document.activeElement = env2.sandbox.document.body;
  env2.emitWindowEvent('keydown', { key: 'v', code: 'KeyV', ctrlKey: true, target: env2.sandbox.document.body });
  const canceledGlobalTimer = timers2.findLast((t) => t.ms === 35 && !t.cleared);
  assert.ok(canceledGlobalTimer, 'non-input Ctrl+V must arm 35ms fallback timer');
  env2.emitDocumentEvent('paste', {
    target: env2.sandbox.document.body,
    clipboardData: { files: [], types: ['text/plain'], getData: () => '普通文本' },
    preventDefault() {},
  });
  assert.equal(canceledGlobalTimer.cleared, true, 'DOM paste must cancel global Ctrl+V fallback timer');
  assert.equal(clipCount(), 0);

  env2.emitWindowEvent('keydown', { key: 'v', code: 'KeyV', ctrlKey: true, target: env2.sandbox.document.body });
  const firedGlobalTimer = timers2.findLast((t) => t.ms === 35 && !t.cleared);
  assert.ok(firedGlobalTimer);
  firedGlobalTimer.fn();
  assert.equal(clipCount(), 1, 'suppressed DOM paste must trigger clipboard read via 35ms fallback');
  const globalClipReq = env2.posted.findLast((m) => m.params?.name === 'read_clipboard_files');
  assert.equal(globalClipReq.params.arguments.parseTextPaths, true);
  assert.equal(globalClipReq.params.arguments.preferText, undefined);
  reply(env2, globalClipReq.id, { structuredContent: { kind: 'empty', items: [], text: '' } });
  await flush();

  // dragover and drop preventDefault() before teardown; pending draft flushes BEFORE pagehide disposes RPC, and teardown unbinds listeners.
  let dragoverPrevented = false;
  let dropPrevented = false;
  const dt = { dropEffect: 'copy' };
  env2.emitWindowEvent('dragover', { type: 'dragover', dataTransfer: dt, preventDefault() { dragoverPrevented = true; } });
  env2.emitWindowEvent('drop', { type: 'drop', preventDefault() { dropPrevented = true; } });
  assert.equal(dragoverPrevented, true);
  assert.equal(dt.dropEffect, 'none');
  assert.equal(dropPrevented, true);

  const ta2 = env2.elements.get('q-body').querySelector('.q-textarea');
  ta2.value = '退出前草稿';
  ta2.dispatch('input');
  assert.equal(countDrafts(), 1);
  env2.emitWindowEvent('pagehide');
  assert.equal(countDrafts(), 2, 'pagehide must flush pending draft via onBeforeTeardown before rpc disposes');
  env2.emitWindowEvent('pagehide');
  assert.equal(countDrafts(), 2, 'repeated pagehide must be idempotent and never double-save');

  let afterTeardownDrag = false;
  let afterTeardownDrop = false;
  env2.emitWindowEvent('dragover', { preventDefault() { afterTeardownDrag = true; } });
  env2.emitWindowEvent('drop', { preventDefault() { afterTeardownDrop = true; } });
  assert.equal(afterTeardownDrag, false, 'dragover listener must be removed on pagehide teardown');
  assert.equal(afterTeardownDrop, false, 'drop listener must be removed on pagehide teardown');

  // 4) CSS guards: short-viewport .q-body has min-height: 0 and lightbox drops hardcoded 130px magic number.
  const cssText = fs.readFileSync(path.join(PLUGIN_ROOT, 'ui', 'question', 'question.css'), 'utf8');
  assert.equal(cssText.includes('min(88px, 28vh)'), false);
  assert.equal(cssText.includes('130px'), false);
  assert.match(cssText, /\.qcard\[data-height-constrained\]\s*\.q-body\s*\{[^}]*min-height:\s*0;/s);
  assert.match(cssText, /\.img-lightbox-img\s*\{[^}]*max-height:\s*100%;/s);
  assert.match(cssText, /\.img-lightbox-img\s*\{[^}]*min-height:\s*0;/s);
});

test('question card unlocked status message distinguishes message delivery vs non-message delivery on initial submit and retry', async () => {
  const setupCard = async (cardId) => {
    const env = createPageSandbox(getTarget('question'));
    answerInitialize(env, { message: {} });
    await flush();
    const card = {
      cardId,
      title: 'unlocked 文案区分测试',
      questions: [
        {
          id: 'q1',
          prompt: '选择一个方案',
          type: 'single',
          recommended: 'a',
          options: [
            { value: 'a', label: '方案 A' },
            { value: 'b', label: '方案 B' },
          ],
        },
      ],
    };
    emitToolResult(env, { card, submission: null });
    const initState = env.posted.filter((m) => m.params?.name === 'get_question_state').at(-1);
    reply(env, initState.id, { structuredContent: { submission: null } });
    await flush();
    return env;
  };

  const replyPrepare = async (env, deliveryId) => {
    const prep = env.posted.filter((m) => m.params?.name === 'submit_question_answer').at(-1);
    assert.equal(prep.params.arguments.phase, 'prepare');
    reply(env, prep.id, {
      structuredContent: {
        ok: true,
        alreadySubmitted: false,
        formattedText: '回答 A',
        submission: {
          deliveryId,
          deliveredVia: 'pending',
          answers: { q1: { selected: ['a'] } },
          extraFiles: [],
          formattedText: '回答 A',
        },
      },
    });
    await flush();
  };

  // 1) Initial submit hits unlocked with deliveredVia === 'message' -> "已解锁修改回答"
  {
    const env = await setupCard('qcard_unlocked_init_msg');
    env.elements.get('btn-submit').click();
    await replyPrepare(env, 'del-init-msg');
    const msgReq = env.posted.filter((m) => m.method === 'ui/message').at(-1);
    reply(env, msgReq.id, {});
    await flush();

    const commitReq = env.posted.filter((m) => m.params?.name === 'submit_question_answer').at(-1);
    assert.equal(commitReq.params.arguments.phase, 'commit');
    assert.equal(commitReq.params.arguments.deliveredVia, 'message');
    reply(env, commitReq.id, { isError: true, content: [{ type: 'text', text: '未找到对应的提问卡片定义，请重试或直接回复' }] });
    await flush();

    const syncReq = env.posted.filter((m) => m.params?.name === 'get_question_state').at(-1);
    reply(env, syncReq.id, { structuredContent: { submission: null } });
    await flush();

    assert.equal(env.elements.get('status-bar').textContent, '服务端无此投递记录，已解锁修改回答');
  }

  // 2) Initial submit hits unlocked with deliveredVia === 'failed' -> "已解锁重试与修改"
  {
    const env = await setupCard('qcard_unlocked_init_fail');
    env.elements.get('btn-submit').click();
    await replyPrepare(env, 'del-init-fail');
    const msgReq = env.posted.filter((m) => m.method === 'ui/message').at(-1);
    reply(env, msgReq.id, { isError: true });
    await flush();
    const copyReq = env.posted.filter((m) => m.params?.name === 'copy_text_to_clipboard').at(-1);
    assert.ok(copyReq);
    reply(env, copyReq.id, { isError: true, content: [{ type: 'text', text: '剪贴板不可用' }] });
    await flush();

    const commitReq = env.posted.filter((m) => m.params?.name === 'submit_question_answer').at(-1);
    assert.equal(commitReq.params.arguments.phase, 'commit');
    assert.equal(commitReq.params.arguments.deliveredVia, 'failed');
    reply(env, commitReq.id, { isError: true, content: [{ type: 'text', text: '未找到对应的提问卡片定义，请重试或直接回复' }] });
    await flush();

    const syncReq = env.posted.filter((m) => m.params?.name === 'get_question_state').at(-1);
    reply(env, syncReq.id, { structuredContent: { submission: null } });
    await flush();

    assert.equal(env.elements.get('status-bar').textContent, '服务端无此投递记录，已解锁重试与修改');
  }

  // 3) Retry path hits unlocked with state.submission.deliveredVia === 'message' -> "已解锁修改回答", keeps submission & hides retry
  {
    const env = await setupCard('qcard_unlocked_retry_msg');
    env.elements.get('btn-submit').click();
    await replyPrepare(env, 'del-retry-msg');
    const msgReq = env.posted.filter((m) => m.method === 'ui/message').at(-1);
    reply(env, msgReq.id, {});
    await flush();

    const commitTransient = env.posted.filter((m) => m.params?.name === 'submit_question_answer').at(-1);
    reply(env, commitTransient.id, { isError: true, content: [{ type: 'text', text: '临时写入失败' }] });
    await flush();
    assert.equal(env.elements.get('btn-retry-delivery').style.display, 'inline-flex');
    assert.equal(env.elements.get('btn-edit-answer').disabled, true);

    env.elements.get('btn-retry-delivery').click();
    const commitEvict = env.posted.filter((m) => m.params?.name === 'submit_question_answer').at(-1);
    reply(env, commitEvict.id, { isError: true, content: [{ type: 'text', text: '未找到对应的提问卡片定义，请重试或直接回复' }] });
    await flush();
    const syncReq = env.posted.filter((m) => m.params?.name === 'get_question_state').at(-1);
    reply(env, syncReq.id, { structuredContent: { submission: null } });
    await flush();

    assert.equal(env.elements.get('status-bar').textContent, '服务端无此投递记录，已解锁修改回答');
    assert.equal(env.elements.get('btn-edit-answer').disabled, false);
    assert.equal(env.elements.get('btn-retry-delivery').style.display, 'none');
  }

  // 4) Retry path hits unlocked with state.submission.deliveredVia === 'failed' -> "已解锁重试与修改", keeps retry available
  {
    const env = await setupCard('qcard_unlocked_retry_fail');
    env.elements.get('btn-submit').click();
    await replyPrepare(env, 'del-retry-fail');
    const msgReq = env.posted.filter((m) => m.method === 'ui/message').at(-1);
    reply(env, msgReq.id, { isError: true });
    await flush();
    const copyReq = env.posted.filter((m) => m.params?.name === 'copy_text_to_clipboard').at(-1);
    reply(env, copyReq.id, { isError: true, content: [{ type: 'text', text: '剪贴板不可用' }] });
    await flush();

    const commitTransient = env.posted.filter((m) => m.params?.name === 'submit_question_answer').at(-1);
    assert.equal(commitTransient.params.arguments.deliveredVia, 'failed');
    reply(env, commitTransient.id, { isError: true, content: [{ type: 'text', text: '临时写入失败' }] });
    await flush();
    assert.equal(env.elements.get('btn-retry-delivery').style.display, 'inline-flex');
    assert.equal(env.elements.get('btn-edit-answer').disabled, true);

    env.elements.get('btn-retry-delivery').click();
    const commitEvict = env.posted.filter((m) => m.params?.name === 'submit_question_answer').at(-1);
    reply(env, commitEvict.id, { isError: true, content: [{ type: 'text', text: '未找到对应的提问卡片定义，请重试或直接回复' }] });
    await flush();
    const syncReq = env.posted.filter((m) => m.params?.name === 'get_question_state').at(-1);
    reply(env, syncReq.id, { structuredContent: { submission: null } });
    await flush();

    assert.equal(env.elements.get('status-bar').textContent, '服务端无此投递记录，已解锁重试与修改');
    assert.equal(env.elements.get('btn-edit-answer').disabled, false);
    assert.equal(env.elements.get('btn-retry-delivery').style.display, 'inline-flex');
    assert.equal(env.elements.get('btn-retry-delivery').textContent, '重试发送');
  }
});

test('question card slims draft payloads after server confirmation, retries once on cardMissing without looping, and resets on card switch', async () => {
  const { env, timers } = createTimedPageSandbox('question');
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  const card1 = {
    cardId: 'qcard_draft_slim_01',
    title: '草稿瘦身测试一',
    questions: [{ id: 'q1', prompt: '补充说明', type: 'text' }],
  };
  emitToolResult(env, { card: card1, submission: null });
  const initState1 = env.posted.findLast((m) => m.params?.name === 'get_question_state');
  assert.ok(initState1);
  reply(env, initState1.id, { structuredContent: { submission: null } });
  await flush();

  const draftReqs = () => env.posted.filter((m) => m.params?.name === 'save_question_draft');
  const fireLatestDraftTimer = () => {
    const t = timers.filter((item) => !item.cleared && item.ms === 500).at(-1);
    assert.ok(t, 'expected a pending 500ms draft save timer');
    t.cleared = true;
    t.fn();
  };

  // 1) First debounced draft save carries cardSnapshot; server confirms with { ok: true, saved: true }.
  const ta1 = env.elements.get('q-body').querySelector('.q-textarea');
  ta1.value = '第一版草稿';
  ta1.dispatch('input');
  fireLatestDraftTimer();

  assert.equal(draftReqs().length, 1);
  assert.equal(draftReqs()[0].params.arguments.cardId, card1.cardId);
  assert.equal(draftReqs()[0].params.arguments.answers.q1.text, '第一版草稿');
  assert.equal(draftReqs()[0].params.arguments.cardSnapshot?.cardId, card1.cardId);

  reply(env, draftReqs()[0].id, { structuredContent: { ok: true, saved: true } });
  await flush();

  // 2) Second debounced draft save omits cardSnapshot once server has confirmed the card.
  ta1.value = '第二版草稿（已瘦身）';
  ta1.dispatch('input');
  fireLatestDraftTimer();

  assert.equal(draftReqs().length, 2);
  assert.equal(draftReqs()[1].params.arguments.cardId, card1.cardId);
  assert.equal(draftReqs()[1].params.arguments.answers.q1.text, '第二版草稿（已瘦身）');
  assert.equal(draftReqs()[1].params.arguments.cardSnapshot, undefined);

  reply(env, draftReqs()[1].id, { structuredContent: { ok: true, saved: true } });
  await flush();

  // 3) Third edit hits simulated server restart (cardMissing: true, non-isError) -> immediately retries once with cardSnapshot.
  ta1.value = '第三版草稿（服务端丢卡重试）';
  ta1.dispatch('input');
  fireLatestDraftTimer();

  assert.equal(draftReqs().length, 3);
  assert.equal(draftReqs()[2].params.arguments.cardSnapshot, undefined);

  reply(env, draftReqs()[2].id, { structuredContent: { ok: false, saved: false, cardMissing: true } });
  await flush();

  assert.equal(draftReqs().length, 4, 'cardMissing must trigger an immediate automatic retry with cardSnapshot');
  assert.equal(draftReqs()[3].params.arguments.cardId, card1.cardId);
  assert.equal(draftReqs()[3].params.arguments.answers.q1.text, '第三版草稿（服务端丢卡重试）');
  assert.equal(draftReqs()[3].params.arguments.cardSnapshot?.cardId, card1.cardId);

  reply(env, draftReqs()[3].id, { structuredContent: { ok: true, saved: true } });
  await flush();
  assert.equal(draftReqs().length, 4);

  // Confirm recovery re-established confirmed state so subsequent save omits cardSnapshot again.
  ta1.value = '第四版草稿（恢复后再次瘦身）';
  ta1.dispatch('input');
  fireLatestDraftTimer();
  assert.equal(draftReqs().length, 5);
  assert.equal(draftReqs()[4].params.arguments.cardSnapshot, undefined);
  reply(env, draftReqs()[4].id, { structuredContent: { ok: true, saved: true } });
  await flush();

  // 4) Switching to a new card while previous card was confirmed resets confirmation state and sends cardSnapshot again.
  const card2 = {
    cardId: 'qcard_draft_slim_02',
    title: '草稿瘦身测试二',
    questions: [{ id: 'q1', prompt: '新问题说明', type: 'text' }],
  };
  emitToolResult(env, { card: card2, submission: null });
  const initState2 = env.posted.findLast((m) => m.params?.name === 'get_question_state');
  assert.ok(initState2);
  reply(env, initState2.id, { structuredContent: { submission: null } });
  await flush();

  const ta2 = env.elements.get('q-body').querySelector('.q-textarea');
  ta2.value = '卡片二首版草稿';
  ta2.dispatch('input');
  fireLatestDraftTimer();

  assert.equal(draftReqs().length, 6);
  assert.equal(draftReqs()[5].params.arguments.cardId, card2.cardId);
  assert.equal(draftReqs()[5].params.arguments.answers.q1.text, '卡片二首版草稿');
  assert.equal(draftReqs()[5].params.arguments.cardSnapshot?.cardId, card2.cardId);

  reply(env, draftReqs()[5].id, { structuredContent: { ok: true, saved: true } });
  await flush();

  // 5) Guard against infinite retry loops: if both slim save and auto-retry return cardMissing: true, stop after 1 retry.
  ta2.value = '卡片二防死循环草稿';
  ta2.dispatch('input');
  fireLatestDraftTimer();

  assert.equal(draftReqs().length, 7);
  assert.equal(draftReqs()[6].params.arguments.cardSnapshot, undefined);

  reply(env, draftReqs()[6].id, { structuredContent: { ok: false, saved: false, cardMissing: true } });
  await flush();

  assert.equal(draftReqs().length, 8);
  assert.equal(draftReqs()[7].params.arguments.cardSnapshot?.cardId, card2.cardId);

  reply(env, draftReqs()[7].id, { structuredContent: { ok: false, saved: false, cardMissing: true } });
  await flush();
  await flush();

  assert.equal(
    draftReqs().length,
    8,
    'persistent cardMissing must retry at most once and never enter an infinite retry loop'
  );
});

test('question card flushes dirty edit queued during cardMissing auto-retry without re-sending cardSnapshot', async () => {
  const { env, timers } = createTimedPageSandbox('question');
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  const card = {
    cardId: 'qcard_retry_dirty_01',
    title: '重试期间新编辑排队测试',
    questions: [{ id: 'q1', prompt: '补充说明', type: 'text' }],
  };
  emitToolResult(env, { card, submission: null });
  const initState = env.posted.findLast((m) => m.params?.name === 'get_question_state');
  assert.ok(initState);
  reply(env, initState.id, { structuredContent: { submission: null } });
  await flush();

  const draftReqs = () => env.posted.filter((m) => m.params?.name === 'save_question_draft');
  const fireLatestDraftTimer = () => {
    const t = timers.filter((item) => !item.cleared && item.ms === 500).at(-1);
    assert.ok(t, 'expected a pending 500ms draft save timer');
    t.cleared = true;
    t.fn();
  };

  // 1) Establish confirmed snapshot state on the server.
  const ta = env.elements.get('q-body').querySelector('.q-textarea');
  ta.value = '初始已确认草稿';
  ta.dispatch('input');
  fireLatestDraftTimer();

  assert.equal(draftReqs().length, 1);
  assert.equal(draftReqs()[0].params.arguments.cardSnapshot?.cardId, card.cardId);
  reply(env, draftReqs()[0].id, { structuredContent: { ok: true, saved: true } });
  await flush();

  // 2) Slim save hits cardMissing: true -> immediately triggers auto-retry with cardSnapshot while holding draftSaveInFlight.
  ta.value = '触发服务端丢卡的草稿';
  ta.dispatch('input');
  fireLatestDraftTimer();

  assert.equal(draftReqs().length, 2);
  assert.equal(draftReqs()[1].params.arguments.cardSnapshot, undefined);
  reply(env, draftReqs()[1].id, { structuredContent: { ok: false, saved: false, cardMissing: true } });
  await flush();

  assert.equal(draftReqs().length, 3, 'cardMissing must immediately dispatch auto-retry with cardSnapshot');
  assert.equal(draftReqs()[2].params.arguments.answers.q1.text, '触发服务端丢卡的草稿');
  assert.equal(draftReqs()[2].params.arguments.cardSnapshot?.cardId, card.cardId);

  // 3) While auto-retry is still in-flight, user edits again and debounce expires -> marks draftSaveDirty without overlapping RPC.
  ta.value = '重试锁期间新增的草稿内容';
  ta.dispatch('input');
  fireLatestDraftTimer();
  assert.equal(draftReqs().length, 3, 'dirty edit during in-flight cardMissing retry must wait behind the retry lock');

  // 4) Completing auto-retry immediately flushes the queued dirty edit with latest text and omits redundant cardSnapshot.
  reply(env, draftReqs()[2].id, { structuredContent: { ok: true, saved: true } });
  await flush();

  assert.equal(draftReqs().length, 4, 'completing cardMissing retry must immediately flush queued dirty edit');
  assert.equal(draftReqs()[3].params.arguments.cardId, card.cardId);
  assert.equal(draftReqs()[3].params.arguments.answers.q1.text, '重试锁期间新增的草稿内容');
  assert.equal(
    draftReqs()[3].params.arguments.cardSnapshot,
    undefined,
    'follow-up flush after confirmed cardMissing retry must omit redundant cardSnapshot'
  );

  reply(env, draftReqs()[3].id, { structuredContent: { ok: true, saved: true } });
  await flush();
  assert.equal(draftReqs().length, 4);
});

test('question card ignores late saved response from previous card after switching cards so new card still sends cardSnapshot', async () => {
  const { env, timers } = createTimedPageSandbox('question');
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  const draftReqs = () => env.posted.filter((m) => m.params?.name === 'save_question_draft');
  const fireLatestDraftTimer = () => {
    const t = timers.filter((item) => !item.cleared && item.ms === 500).at(-1);
    assert.ok(t, 'expected a pending 500ms draft save timer');
    t.cleared = true;
    t.fn();
  };
  const replyLatestState = async () => {
    const req = env.posted.findLast((m) => m.params?.name === 'get_question_state');
    assert.ok(req, 'expected get_question_state request');
    reply(env, req.id, { structuredContent: { submission: null } });
    await flush();
  };

  // 1) Start first draft save on cardA and leave it in-flight.
  const cardA = {
    cardId: 'qcard_late_ack_a',
    title: '旧卡片 A',
    questions: [{ id: 'q1', prompt: '旧卡说明', type: 'text' }],
  };
  emitToolResult(env, { card: cardA, submission: null });
  await replyLatestState();

  const taA = env.elements.get('q-body').querySelector('.q-textarea');
  taA.value = '旧卡在途首版草稿';
  taA.dispatch('input');
  fireLatestDraftTimer();

  assert.equal(draftReqs().length, 1);
  assert.equal(draftReqs()[0].params.arguments.cardId, cardA.cardId);
  assert.equal(draftReqs()[0].params.arguments.cardSnapshot?.cardId, cardA.cardId);

  // 2) Switch to cardB via applyPayload while cardA's first save is still in-flight.
  const cardB = {
    cardId: 'qcard_late_ack_b',
    title: '新卡片 B',
    questions: [{ id: 'q1', prompt: '新卡说明', type: 'text' }],
  };
  emitToolResult(env, { card: cardB, submission: null });
  await replyLatestState();

  // 3) Late saved:true for cardA arrives after switching to cardB -> must not pollute cardB's snapshot ack state.
  reply(env, draftReqs()[0].id, { structuredContent: { ok: true, saved: true } });
  await flush();
  assert.equal(draftReqs().length, 1, 'late response from cardA must not trigger an unrequested save on cardB');

  // 4) First draft save on cardB must still carry cardB's own cardSnapshot.
  const taB = env.elements.get('q-body').querySelector('.q-textarea');
  taB.value = '新卡 B 首版草稿';
  taB.dispatch('input');
  fireLatestDraftTimer();

  assert.equal(draftReqs().length, 2);
  assert.equal(draftReqs()[1].params.arguments.cardId, cardB.cardId);
  assert.equal(draftReqs()[1].params.arguments.answers.q1.text, '新卡 B 首版草稿');
  assert.equal(
    draftReqs()[1].params.arguments.cardSnapshot?.cardId,
    cardB.cardId,
    'new card first save must still include its own cardSnapshot after late old-card confirmation'
  );

  // 5) Even if switched away and back to a fresh card instance with the same cardId while an earlier save is still in-flight,
  // the late saved:true for the stale card instance must not ack the newly applied card instance.
  const cardC = {
    cardId: 'qcard_late_ack_c',
    title: '中转卡片 C',
    questions: [{ id: 'q1', prompt: '中转说明', type: 'text' }],
  };
  const cardBReloaded = {
    cardId: cardB.cardId,
    title: '重载卡片 B',
    questions: [{ id: 'q1', prompt: '新卡说明', type: 'text' }],
  };
  emitToolResult(env, { card: cardC, submission: null });
  await replyLatestState();
  emitToolResult(env, { card: cardBReloaded, submission: null });
  await replyLatestState();

  // Late response for original cardB arrives while state.card is now cardBReloaded.
  reply(env, draftReqs()[1].id, { structuredContent: { ok: true, saved: true } });
  await flush();

  const taBReloaded = env.elements.get('q-body').querySelector('.q-textarea');
  taBReloaded.value = '重载卡 B 首版草稿';
  taBReloaded.dispatch('input');
  fireLatestDraftTimer();

  assert.equal(draftReqs().length, 3);
  assert.equal(draftReqs()[2].params.arguments.cardId, cardBReloaded.cardId);
  assert.equal(draftReqs()[2].params.arguments.answers.q1.text, '重载卡 B 首版草稿');
  assert.equal(
    draftReqs()[2].params.arguments.cardSnapshot?.title,
    cardBReloaded.title,
    'late saved:true for a stale card instance must not pollute draftSnapshotAckCardId for the newly applied card'
  );

  reply(env, draftReqs()[2].id, { structuredContent: { ok: true, saved: true } });
  await flush();
});

test('WP-2B-3: light Markdown renders pure DOM without XSS, preserves a*b*c, and keeps plain text tag-free', async () => {
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { message: {} });
  await flush();

  emitToolResult(env, {
    card: {
      cardId: 'qcard_light_md_01',
      title: '轻量 Markdown 测试',
      subtitle: '请阅读 `config.json` 与 **重要说明**\n并注意 *斜体重点* 和 a*b*c 以及 <script>alert(1)</script>',
      questions: [
        {
          id: 'q1',
          prompt: '是否启用 **热更新** (`HMR`) 与 *安全模式*？',
          type: 'single',
          options: [
            {
              value: 'a',
              label: '使用 `fast-path` 与 **默认策略**',
              hint: '避免误伤 2*3*4\n支持 `*code*` 原始输出',
            },
            {
              value: 'b',
              label: '纯文本选项无标记',
              hint: '纯文本说明',
            },
          ],
        },
      ],
    },
    submission: null,
  });
  const initReq = env.posted.findLast((m) => m.params?.name === 'get_question_state');
  reply(env, initReq.id, { structuredContent: { submission: null } });
  await flush();

  const subtitleEl = env.elements.get('q-subtitle');
  assert.equal(subtitleEl.querySelector('code.q-inline-code')?.textContent, 'config.json');
  assert.equal(subtitleEl.querySelector('strong.q-inline-strong')?.textContent, '重要说明');
  assert.equal(subtitleEl.querySelector('em.q-inline-em')?.textContent, '斜体重点');
  assert.equal(subtitleEl.querySelectorAll('br').length, 1);
  assert.equal(subtitleEl.querySelector('script'), null, 'HTML tags must never be parsed as DOM nodes');
  assert.ok(subtitleEl.textContent.includes('a*b*c'), 'a*b*c must remain plain literal text');
  assert.ok(subtitleEl.textContent.includes('<script>alert(1)</script>'));
  assert.equal(subtitleEl.querySelectorAll('em.q-inline-em').length, 1, 'a*b*c must not spawn a second <em>');

  const bodyEl = env.elements.get('q-body');
  const promptEl = bodyEl.querySelector('.q-prompt');
  assert.equal(promptEl.querySelector('strong.q-inline-strong')?.textContent, '热更新');
  assert.equal(promptEl.querySelector('code.q-inline-code')?.textContent, 'HMR');
  assert.equal(promptEl.querySelector('em.q-inline-em')?.textContent, '安全模式');

  const optBtns = bodyEl.querySelectorAll('.q-opt');
  const optALabel = optBtns[0].querySelector('.q-opt-label');
  const optAHint = optBtns[0].querySelector('.q-opt-hint');
  assert.equal(optALabel.querySelector('code.q-inline-code')?.textContent, 'fast-path');
  assert.equal(optALabel.querySelector('strong.q-inline-strong')?.textContent, '默认策略');
  assert.equal(optAHint.querySelectorAll('br').length, 1);
  assert.equal(optAHint.querySelector('code.q-inline-code')?.textContent, '*code*');
  assert.equal(optAHint.querySelector('em.q-inline-em'), null, 'asterisks inside code and 2*3*4 must not become <em>');
  assert.ok(optAHint.textContent.includes('2*3*4'));

  // Plain text without syntax markers must produce zero extra element nodes.
  const optBLabel = optBtns[1].querySelector('.q-opt-label');
  const optBHint = optBtns[1].querySelector('.q-opt-hint');
  assert.equal(optBLabel.textContent, '纯文本选项无标记');
  assert.equal(optBLabel.querySelectorAll('*').length, 0);
  assert.equal(optBHint.textContent, '纯文本说明');
  assert.equal(optBHint.querySelectorAll('*').length, 0);
});

test('WP-2B-3: single scroll surface keeps sub-chrome in #q-body, #extra-files-bar outside, error states preserve containers, and compact Other toggles .active', async () => {
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { message: {} });
  await flush();

  const body = env.elements.get('q-body');
  const subtitle = env.elements.get('q-subtitle');
  const refBar = env.elements.get('ref-files-bar');
  const navBar = env.elements.get('q-nav-bar');
  const questionsEl = env.elements.get('q-questions');
  const extraBar = env.elements.get('extra-files-bar');

  // Verify unified scroll-surface hierarchy.
  assert.equal(body.contains(subtitle), true);
  assert.equal(body.contains(refBar), true);
  assert.equal(body.contains(navBar), true);
  assert.equal(body.contains(questionsEl), true);
  assert.equal(body.contains(extraBar), false, '#extra-files-bar must stay outside #q-body');

  // Trigger error state before any card loads -> renders .q-empty inside #q-questions without destroying siblings.
  emitToolResultParams(env, { isError: true, content: [{ type: 'text', text: '测试加载失败' }] });
  assert.equal(body.contains(subtitle), true);
  assert.equal(body.contains(refBar), true);
  assert.equal(body.contains(navBar), true);
  assert.equal(body.contains(questionsEl), true);
  assert.ok(questionsEl.querySelector('.q-empty')?.textContent.includes('测试加载失败'));
  assert.equal(subtitle.style.display, 'none');
  assert.equal(refBar.style.display, 'none');
  assert.equal(navBar.style.display, 'none');
  assert.equal(extraBar.style.display, 'none');

  // Subsequent valid card renders cleanly into preserved containers.
  emitToolResult(env, {
    card: {
      cardId: 'qcard_single_scroll_01',
      title: '单滚动面恢复测试',
      subtitle: '背景说明',
      files: [{ name: 'a.md', path: 'D:\\repo\\a.md', exists: true, ext: '.md' }],
      questions: [
        {
          id: 'q1',
          prompt: '选择方向',
          type: 'single',
          allowCustom: true,
          options: [
            { value: 'a', label: 'A' },
            { value: 'b', label: 'B' },
          ],
        },
        { id: 'q2', prompt: '补充', type: 'text', optional: true },
      ],
    },
    submission: null,
  });
  const initReq = env.posted.findLast((m) => m.params?.name === 'get_question_state');
  reply(env, initReq.id, { structuredContent: { submission: null } });
  await flush();

  assert.equal(subtitle.style.display, 'block');
  assert.equal(refBar.style.display, 'flex');
  assert.equal(navBar.style.display, 'flex');
  assert.equal(questionsEl.querySelectorAll('.q-item').length, 2);

  // Compact "其他" option carries .is-custom-opt, starts inactive with no .q-input-box, toggles .active on click.
  const q1Block = questionsEl.querySelectorAll('.q-item')[0];
  const customOpt = q1Block.querySelectorAll('.q-opt').find((b) => b.dataset?.optKind === 'custom');
  assert.ok(customOpt);
  assert.equal(customOpt.classList.contains('is-custom-opt'), true);
  assert.equal(customOpt.classList.contains('active'), false);
  assert.equal(q1Block.querySelector('.q-input-box'), null);
  customOpt.click();
  assert.equal(customOpt.classList.contains('active'), true);
  assert.equal(customOpt.classList.contains('selected'), true);
  assert.ok(q1Block.querySelector('.q-input-box'));
  q1Block.querySelectorAll('.q-opt')[0].click();
  assert.equal(customOpt.classList.contains('active'), false);
  assert.equal(q1Block.querySelector('.q-input-box'), null);

  // CSS guard: .q-subtitle and .ref-files-bar must not declare nested overflow-y scroll caps.
  const cssText = fs.readFileSync(path.join(PLUGIN_ROOT, 'ui', 'question', 'question.css'), 'utf8');
  assert.doesNotMatch(cssText, /\.q-subtitle\s*\{[^}]*overflow-y:\s*auto/s);
  assert.doesNotMatch(cssText, /\.qcard\[data-height-constrained\]\s*\.q-subtitle\s*\{/);
  assert.doesNotMatch(cssText, /\.qcard\[data-height-constrained\]\s*\.ref-files-bar/);
});

test('WP-2B-3: full-recommended submit label, #btn-reset-recommended with undo, #q-nav-bar pills, and 1-9 quick-select guards', async () => {
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  const el = (id) => env.elements.get(id);
  emitToolResult(env, {
    card: {
      cardId: 'qcard_rec_nav_keys_01',
      title: '推荐与快选测试',
      questions: [
        {
          id: 'q1',
          prompt: '方案一',
          type: 'single',
          recommended: 'a',
          options: [
            { value: 'a', label: 'A' },
            { value: 'b', label: 'B' },
          ],
        },
        {
          id: 'q2',
          prompt: '方案二',
          type: 'multi',
          recommended: ['x'],
          options: [
            { value: 'x', label: 'X' },
            { value: 'y', label: 'Y' },
          ],
        },
        {
          id: 'q3',
          prompt: '可选备注',
          type: 'text',
          optional: true,
        },
      ],
    },
    submission: null,
  });
  const initReq = env.posted.findLast((m) => m.params?.name === 'get_question_state');
  reply(env, initReq.id, { structuredContent: { submission: null } });
  await flush();

  // 1) Initial full-recommended state -> "按推荐提交", #btn-reset-recommended hidden.
  assert.equal(el('btn-submit').textContent, '按推荐提交');
  assert.equal(el('btn-reset-recommended').style.display, 'none');

  // 2) #q-nav-bar renders 3 pills with answered states and clicks scroll+focus target question.
  const navBar = el('q-nav-bar');
  assert.equal(navBar.style.display, 'flex');
  const pills = navBar.querySelectorAll('.q-nav-pill');
  assert.equal(pills.length, 3);
  assert.equal(pills[0].textContent, '1');
  assert.equal(pills[0].dataset.qNav, 'q1');
  assert.equal(pills[0].classList.contains('is-answered'), true);
  assert.equal(pills[1].classList.contains('is-answered'), true);
  assert.equal(pills[2].classList.contains('is-answered'), false);

  const blocks = el('q-questions').querySelectorAll('.q-item');
  let scrolledBlock = null;
  blocks[2].scrollIntoView = () => {
    scrolledBlock = blocks[2];
  };
  pills[2].click();
  assert.strictEqual(scrolledBlock, blocks[2]);
  assert.strictEqual(env.sandbox.document.activeElement, blocks[2].querySelector('.q-textarea'));

  // 3) Modifying text switches submit label to "提交并发送" and shows #btn-reset-recommended; nav pill 3 marks answered.
  const q3Ta = blocks[2].querySelector('.q-textarea');
  q3Ta.value = '我的补充';
  q3Ta.dispatch('input');
  assert.equal(el('btn-submit').textContent, '提交并发送');
  assert.equal(el('btn-reset-recommended').style.display, 'inline-flex');
  assert.equal(navBar.querySelectorAll('.q-nav-pill')[2].classList.contains('is-answered'), true);

  // 4) Clicking #btn-reset-recommended restores recommendations, moves focus to .status-bar-action Undo, and supports undo.
  el('btn-reset-recommended').focus();
  el('btn-reset-recommended').click();
  assert.equal(el('btn-submit').textContent, '按推荐提交');
  assert.equal(el('btn-reset-recommended').style.display, 'none');
  assert.equal(blocks[2].querySelector('.q-textarea').value, '');
  assert.match(el('status-bar').textContent, /已恢复推荐选项/);
  const undoBtn = el('status-bar').querySelector('.status-bar-action');
  assert.equal(undoBtn?.textContent, '撤销');
  assert.strictEqual(
    env.sandbox.document.activeElement,
    undoBtn,
    'hiding focused #btn-reset-recommended must move focus to .status-bar-action Undo button'
  );
  undoBtn.click();
  assert.equal(blocks[2].querySelector('.q-textarea').value, '我的补充');
  assert.equal(el('btn-submit').textContent, '提交并发送');
  assert.equal(el('btn-reset-recommended').style.display, 'inline-flex');

  // 5) Number keys 1-9 quick-select + guards.
  // Focused inside textarea -> digit ignored.
  q3Ta.focus();
  let preventedInTa = false;
  env.emitWindowEvent('keydown', { key: '2', target: q3Ta, preventDefault() { preventedInTa = true; } });
  assert.equal(preventedInTa, false);
  assert.equal(blocks[0].querySelectorAll('.q-opt')[1].classList.contains('selected'), false);

  // Focused on Q2 option -> pressing '2' toggles Q2's 2nd preset option (y), NOT Q1.
  const q2Opts = blocks[1].querySelectorAll('.q-opt');
  q2Opts[0].focus();
  let preventedQ2 = false;
  env.emitWindowEvent('keydown', { key: '2', target: q2Opts[0], preventDefault() { preventedQ2 = true; } });
  assert.equal(preventedQ2, true);
  assert.equal(q2Opts[1].classList.contains('selected'), true);
  assert.equal(blocks[0].querySelectorAll('.q-opt')[1].classList.contains('selected'), false);

  // Pressing '3' on 2-preset Q2 (where 3rd button is "其他") must NOT open "其他".
  let preventedCustom = false;
  env.emitWindowEvent('keydown', { key: '3', target: q2Opts[0], preventDefault() { preventedCustom = true; } });
  assert.equal(preventedCustom, false);
  assert.equal(q2Opts[2].classList.contains('selected'), false);

  // Modifier key / IME / repeat guards -> ignored.
  let preventedMod = false;
  env.emitWindowEvent('keydown', { key: '1', ctrlKey: true, target: q2Opts[0], preventDefault() { preventedMod = true; } });
  env.emitWindowEvent('keydown', { key: '1', isComposing: true, target: q2Opts[0], preventDefault() { preventedMod = true; } });
  env.emitWindowEvent('keydown', { key: '1', repeat: true, target: q2Opts[0], preventDefault() { preventedMod = true; } });
  assert.equal(preventedMod, false);
  assert.equal(q2Opts[0].classList.contains('selected'), true, 'guarded keys must not toggle Q2 option 1');

  // Body focused with all choice Qs answered -> picks first choice Q (q1) and selects preset 2.
  env.sandbox.document.activeElement = env.sandbox.document.body;
  let preventedBody = false;
  env.emitWindowEvent('keydown', { key: '2', target: env.sandbox.document.body, preventDefault() { preventedBody = true; } });
  assert.equal(preventedBody, true);
  assert.equal(blocks[0].querySelectorAll('.q-opt')[1].classList.contains('selected'), true);
});

test('WP-2B-3: Lightbox supports multi-image navigation, 2-up side-by-side compare with zoom disabled, and clean close reset', async () => {
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { message: {} });
  await flush();

  const el = (id) => env.elements.get(id);
  const img1 = { name: 'before.png', path: 'D:\\imgs\\before.png', exists: true, size: 1024, ext: '.png' };
  const img2 = { name: 'after.png', path: 'D:\\imgs\\after.png', exists: true, size: 2048, ext: '.png' };
  const img3 = { name: 'diff.png', path: 'D:\\imgs\\diff.png', exists: true, size: 3072, ext: '.png' };

  emitToolResult(env, {
    card: {
      cardId: 'qcard_lb_multi_01',
      title: '多图灯箱与并排对比',
      files: [img1, img2],
      questions: [{ id: 'q1', prompt: '确认截图', type: 'text' }],
    },
    draft: {
      answers: { q1: { text: '', files: [img2, img3] } }, // img2 duplicated -> deduped to 3 images total
      extraFiles: [],
    },
    submission: null,
  });
  const initReq = env.posted.findLast((m) => m.params?.name === 'get_question_state');
  reply(env, initReq.id, { structuredContent: { submission: null } });
  await flush();

  // Fail thumbnail requests so we test clean hi-res transitions.
  for (const req of env.posted.filter((m) => m.params?.name === 'get_image_preview')) {
    reply(env, req.id, { isError: true, content: [{ type: 'text', text: 'skip thumb' }] });
  }
  await flush();

  // Open lightbox from first reference image chip.
  el('ref-files-list').querySelector('.file-chip-thumb-btn').click();
  const lightbox = el('img-lightbox');
  const lbBody = el('img-lightbox-body');
  const lbImg = el('img-lightbox-img');
  const lbImgB = el('img-lightbox-img-b');
  const lbComparePane = el('img-lightbox-compare-pane');
  const lbNav = el('img-lightbox-nav');
  const lbPos = el('img-lightbox-pos');
  const btnCompare = el('btn-lightbox-compare');

  assert.equal(lightbox.open, true);
  assert.equal(lbNav.style.display, 'inline-flex');
  assert.equal(btnCompare.style.display, 'inline-flex');
  assert.equal(btnCompare.getAttribute('aria-pressed'), 'false');
  assert.equal(lbPos.textContent, '1 / 3');
  assert.equal(el('img-lightbox-title').textContent, 'before.png');

  const hiReq1 = env.posted.filter((m) => m.params?.name === 'get_image_preview').at(-1);
  assert.equal(hiReq1.params.arguments.path, img1.path);
  reply(env, hiReq1.id, {
    structuredContent: { ok: true, dataUrl: 'data:image/png;base64,IMG1', origWidth: 2400, origHeight: 1200 },
  });
  await flush();
  assert.equal(lbImg.src, 'data:image/png;base64,IMG1');

  // Zoom in single mode, then press ArrowRight -> resets zoom and advances to img2 (2 / 3).
  lbImg.dispatch('click', { clientX: 100, clientY: 100 });
  assert.equal(lbBody.classList.contains('is-zoomed'), true);
  lightbox.dispatch('keydown', { key: 'ArrowRight', target: lightbox, preventDefault() {}, stopPropagation() {} });
  assert.equal(lbBody.classList.contains('is-zoomed'), false, 'switching image must reset zoom');
  assert.equal(lbPos.textContent, '2 / 3');
  assert.equal(el('img-lightbox-title').textContent, 'after.png');

  const hiReq2 = env.posted.filter((m) => m.params?.name === 'get_image_preview').at(-1);
  assert.equal(hiReq2.params.arguments.path, img2.path);
  reply(env, hiReq2.id, {
    structuredContent: { ok: true, dataUrl: 'data:image/png;base64,IMG2', origWidth: 1600, origHeight: 900 },
  });
  await flush();

  // Toggle 2-up compare mode -> parallel loads img2 (idx 1) + img3 (idx 2), disables zoom, updates labels.
  const reqsBeforeCompare = env.posted.filter((m) => m.params?.name === 'get_image_preview').length;
  btnCompare.click();
  assert.equal(btnCompare.getAttribute('aria-pressed'), 'true');
  assert.equal(lightbox.classList.contains('is-comparing'), true);
  assert.equal(lbBody.classList.contains('is-comparing'), true);
  assert.notEqual(lbComparePane.style.display, 'none');
  assert.match(el('img-lightbox-label-a').textContent, /after\.png/);
  assert.match(el('img-lightbox-label-b').textContent, /diff\.png/);

  // Zoom must be disabled in 2-up compare mode.
  lbImg.dispatch('click', { clientX: 100, clientY: 100 });
  assert.equal(lbBody.classList.contains('is-zoomed'), false, 'zoom must be disabled in 2-up compare mode');

  const compareReqs = env.posted.filter((m) => m.params?.name === 'get_image_preview').slice(reqsBeforeCompare);
  assert.equal(compareReqs.length, 2, '2-up compare must fetch both images in parallel');
  assert.equal(compareReqs[0].params.arguments.path, img2.path);
  assert.equal(compareReqs[1].params.arguments.path, img3.path);
  reply(env, compareReqs[0].id, {
    structuredContent: { ok: true, dataUrl: 'data:image/png;base64,CMP_A', origWidth: 1600, origHeight: 900 },
  });
  reply(env, compareReqs[1].id, {
    structuredContent: { ok: true, dataUrl: 'data:image/png;base64,CMP_B', origWidth: 1600, origHeight: 900 },
  });
  await flush();
  assert.equal(lbImg.src, 'data:image/png;base64,CMP_A');
  assert.equal(lbImgB.src, 'data:image/png;base64,CMP_B');
  assert.equal(lbImgB.style.display, 'block');

  // ArrowLeft wraps back to idx 0 (before.png vs after.png).
  lightbox.dispatch('keydown', { key: 'ArrowLeft', target: lightbox, preventDefault() {}, stopPropagation() {} });
  assert.equal(lbPos.textContent, '1 / 3');
  assert.match(el('img-lightbox-label-a').textContent, /before\.png/);
  assert.match(el('img-lightbox-label-b').textContent, /after\.png/);

  // Closing lightbox resets compare mode and clears secondary image.
  el('btn-lightbox-close').click();
  assert.equal(lightbox.open, false);
  assert.equal(lightbox.classList.contains('is-comparing'), false);
  assert.equal(lbBody.classList.contains('is-comparing'), false);
  assert.equal(btnCompare.getAttribute('aria-pressed'), 'false');
  assert.equal(lbComparePane.style.display, 'none');
  assert.equal(lbImgB.getAttribute('src'), null);
  assert.equal(lbImgB.style.display, 'none');
});

test('WP-2B-3: #q-nav-bar syncs .is-invalid on validation, and prepare sends isResubmit=true on edit-resubmit vs false on retry', async () => {
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { message: {} });
  await flush();

  const el = (id) => env.elements.get(id);
  emitToolResult(env, {
    card: {
      cardId: 'qcard_nav_invalid_resubmit_01',
      title: '校验胶囊与重填标志',
      questions: [
        {
          id: 'q1',
          prompt: '必选一',
          type: 'single',
          options: [
            { value: 'a', label: 'A' },
            { value: 'b', label: 'B' },
          ],
        },
        {
          id: 'q2',
          prompt: '必填二',
          type: 'text',
        },
      ],
    },
    submission: null,
  });
  const initReq = env.posted.findLast((m) => m.params?.name === 'get_question_state');
  reply(env, initReq.id, { structuredContent: { submission: null } });
  await flush();

  // Submitting empty triggers .is-invalid on both nav pills; answering q2 clears only pill 2.
  el('btn-submit').click();
  const pills = el('q-nav-bar').querySelectorAll('.q-nav-pill');
  assert.equal(pills[0].classList.contains('is-invalid'), true);
  assert.equal(pills[1].classList.contains('is-invalid'), true);

  const q2Ta = el('q-questions').querySelector('.q-textarea');
  q2Ta.value = '初版';
  q2Ta.dispatch('input');
  assert.equal(pills[0].classList.contains('is-invalid'), true);
  assert.equal(pills[1].classList.contains('is-invalid'), false);
  assert.equal(pills[1].classList.contains('is-answered'), true);

  el('q-questions').querySelector('.q-opt').click();
  assert.equal(pills[0].classList.contains('is-invalid'), false);
  assert.equal(pills[0].classList.contains('is-answered'), true);

  // Initial submit -> prepare carries isResubmit: false; fail delivery so retry button appears.
  el('btn-submit').click();
  const prep1 = env.posted.findLast((m) => m.params?.name === 'submit_question_answer');
  assert.equal(prep1.params.arguments.phase, 'prepare');
  assert.equal(prep1.params.arguments.isResubmit, false);
  reply(env, prep1.id, {
    structuredContent: {
      ok: true,
      alreadySubmitted: false,
      formattedText: '初版回答',
      submission: {
        deliveryId: 'd-init-1',
        deliveredVia: 'pending',
        answers: { q1: { selected: ['a'] }, q2: { text: '初版', files: [] } },
        extraFiles: [],
        formattedText: '初版回答',
      },
    },
  });
  await flush();
  reply(env, env.posted.findLast((m) => m.method === 'ui/message').id, { isError: true });
  await flush();
  reply(env, env.posted.findLast((m) => m.params?.name === 'copy_text_to_clipboard').id, { isError: true });
  await flush();
  const commit1 = env.posted.findLast((m) => m.params?.name === 'submit_question_answer');
  reply(env, commit1.id, {
    structuredContent: {
      submission: {
        deliveryId: 'd-init-1',
        deliveredVia: 'failed',
        answers: { q1: { selected: ['a'] }, q2: { text: '初版', files: [] } },
        extraFiles: [],
        formattedText: '初版回答',
      },
    },
  });
  await flush();

  // Retry failed send -> allowOverwrite: true, isResubmit: false.
  el('btn-retry-delivery').click();
  const prepRetry = env.posted.findLast((m) => m.params?.name === 'submit_question_answer');
  assert.equal(prepRetry.params.arguments.phase, 'prepare');
  assert.equal(prepRetry.params.arguments.allowOverwrite, true);
  assert.equal(prepRetry.params.arguments.isResubmit, false);
  reply(env, prepRetry.id, {
    structuredContent: {
      ok: true,
      alreadySubmitted: false,
      formattedText: '初版回答',
      submission: {
        deliveryId: 'd-retry-2',
        deliveredVia: 'pending',
        answers: { q1: { selected: ['a'] }, q2: { text: '初版', files: [] } },
        extraFiles: [],
        formattedText: '初版回答',
      },
    },
  });
  await flush();
  reply(env, env.posted.findLast((m) => m.method === 'ui/message').id, {});
  await flush();
  await acknowledgeCommit(env, { q1: { selected: ['a'] }, q2: { text: '初版', files: [] } }, '初版回答');

  // Edit-resubmit -> allowOverwrite: true, isResubmit: true.
  el('btn-edit-answer').click();
  el('btn-submit').click();
  const prepEdit = env.posted.findLast((m) => m.params?.name === 'submit_question_answer');
  assert.equal(prepEdit.params.arguments.phase, 'prepare');
  assert.equal(prepEdit.params.arguments.allowOverwrite, true);
  assert.equal(prepEdit.params.arguments.isResubmit, true);
});

test('Batch 3B question card: non-image ref file Quick Look (content + diff tabs) and resourceLinks delivery', async () => {
  const env = createPageSandbox(getTarget('question'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { message: {}, updateModelContext: {}, preview: {} });
  await flush();

  const card = {
    cardId: 'card-3b-ql',
    title: 'Batch 3B 快览校验',
    files: [
      {
        name: 'app.js',
        path: 'D:\\repo\\app.js',
        relativePath: 'app.js',
        exists: true,
        isDirectory: false,
        ext: '.js',
        location: 'L2',
        gitBase: 'HEAD~1',
        fileUri: 'file:///D:/repo/app.js',
      },
    ],
    questions: [{ id: 'q1', prompt: '确认方案', type: 'single', options: [{ value: 'ok', label: '通过' }] }],
  };
  emitToolResult(env, { card, submission: null });
  const initStateReq = env.posted.find((m) => m.params?.name === 'get_question_state');
  if (initStateReq) reply(env, initStateReq.id, { structuredContent: { submission: null } });
  await flush();

  const qlBtn = el('ref-files-list').querySelector('.file-chip-btn.quicklook');
  assert.ok(qlBtn);
  assert.equal(qlBtn.textContent, '差异');
  qlBtn.click();
  await flush();
  assert.equal(el('file-quicklook').open, true);

  const diffReq = env.posted.findLast((m) => m.params?.name === 'get_git_diff');
  assert.equal(diffReq.params.arguments.base, 'HEAD~1');
  reply(env, diffReq.id, {
    structuredContent: {
      sections: [{ label: '对比 HEAD~1', added: 1, deleted: 0, hunks: [{ header: '@@ -1 +1,2 @@', lines: [{ t: '+', s: 'const x = 1;' }] }] }],
    },
  });
  await flush();
  assert.ok(el('file-ql-body').textContent.includes('+const x = 1;'));

  el('btn-file-ql-tab-content').click();
  const prevReq = env.posted.findLast((m) => m.params?.name === 'preview_file_content');
  reply(env, prevReq.id, {
    structuredContent: { ok: true, preview: { kind: 'text', text: 'line1\nline2\nline3', lineCount: 3 } },
  });
  await flush();
  const targetLines = el('file-ql-body').querySelectorAll('.file-ql-line.is-target');
  assert.equal(targetLines.length, 1);
  assert.equal(targetLines[0].textContent, 'line2');

  el('btn-file-ql-browser').click();
  const targetReq = env.posted.findLast((m) => m.params?.name === 'set_browser_target');
  assert.equal(targetReq.params.arguments.path, 'D:\\repo\\app.js');
  reply(env, targetReq.id, { structuredContent: { ok: true } });
  await flush();

  el('btn-file-ql-close').click();
  assert.equal(el('file-quicklook').open, false);

  // Submitting answer forwards resourceLinks from prepare into ui/message content.
  el('q-questions').querySelector('.q-opt').click();
  el('btn-submit').click();
  const prep = env.posted.findLast((m) => m.params?.name === 'submit_question_answer');
  const sampleLink = { type: 'resource_link', uri: 'win-explorer://file/tok123', name: 'shot.png', mimeType: 'image/png' };
  reply(env, prep.id, {
    structuredContent: {
      ok: true,
      alreadySubmitted: false,
      formattedText: '回答：通过',
      resourceLinks: [sampleLink],
      submission: {
        deliveryId: 'd-rl-1',
        deliveredVia: 'pending',
        answers: { q1: { selected: ['ok'] } },
        extraFiles: [],
        formattedText: '回答：通过',
      },
    },
  });
  await flush();
  const msgReq = env.posted.findLast((m) => m.method === 'ui/message');
  assert.equal(msgReq.params.content.length, 2);
  assert.deepEqual(msgReq.params.content[1], sampleLink);
});
