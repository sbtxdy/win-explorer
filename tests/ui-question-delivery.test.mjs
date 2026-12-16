import test from 'node:test';
import assert from 'node:assert/strict';
import { acknowledgeCommit, answerInitialize, createPageSandbox, emitHostContext, emitToolResult, emitToolResultParams, flush, getTarget, reply } from './helpers/ui-question-harness.mjs';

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

  assert.equal(el('btn-file-ql-browser'), undefined, 'removed browser target button must be absent');

  el('btn-file-ql-close').click();
  assert.equal(el('file-quicklook').open, false);

  // Direct submit sends text-only ui/message (Antigravity ui/message rejects resource_link blocks).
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
  assert.equal(msgReq.params.content.length, 1);
  assert.equal(msgReq.params.content[0].type, 'text');
  assert.equal(msgReq.params.content[0].text, '回答：通过');
  reply(env, msgReq.id, {});
  await flush();
  const commitMsg = env.posted.findLast((m) => m.params?.name === 'submit_question_answer');
  assert.equal(commitMsg.params.arguments.deliveredVia, 'message');
  reply(env, commitMsg.id, {
    structuredContent: {
      submission: {
        deliveryId: 'd-rl-1',
        deliveredVia: 'message',
        answers: { q1: { selected: ['ok'] } },
        extraFiles: [],
        formattedText: '回答：通过',
      },
    },
  });
  await flush();

  // Explicit attach mode ("引用到对话") forwards resourceLinks into ui/update-model-context.
  el('btn-edit-answer').click();
  el('btn-attach').click();
  const prepAttach = env.posted.findLast((m) => m.params?.name === 'submit_question_answer');
  reply(env, prepAttach.id, {
    structuredContent: {
      ok: true,
      alreadySubmitted: false,
      formattedText: '回答：通过',
      resourceLinks: [sampleLink],
      submission: {
        deliveryId: 'd-rl-2',
        deliveredVia: 'pending',
        answers: { q1: { selected: ['ok'] } },
        extraFiles: [],
        formattedText: '回答：通过',
      },
    },
  });
  await flush();
  const ctxReq = env.posted.findLast((m) => m.method === 'ui/update-model-context');
  assert.equal(ctxReq.params.content.length, 2);
  assert.deepEqual(ctxReq.params.content[1], sampleLink);
});

test('question card submits on Ctrl+Enter and ignores macOS Meta+Enter', async () => {
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { message: {} });
  await flush();

  emitToolResult(env, {
    card: {
      cardId: 'qcard_ctrl_enter_only',
      title: '快捷键校验',
      questions: [{ id: 'q1', prompt: '输入内容', type: 'text' }],
    },
    submission: null,
  });
  const initStateReq = env.posted.find((m) => m.params?.name === 'get_question_state');
  if (initStateReq) reply(env, initStateReq.id, { structuredContent: { submission: null } });
  await flush();

  const ta = env.elements.get('q-body').querySelector('.q-textarea');
  ta.value = '确认提交';
  ta.dispatch('input');
  ta.focus();

  // Meta+Enter must NOT submit on Windows.
  env.emitWindowEvent('keydown', { key: 'Enter', metaKey: true, ctrlKey: false, target: ta });
  assert.equal(env.posted.filter((m) => m.params?.name === 'submit_question_answer').length, 0);

  // Ctrl+Enter submits with cardSnapshot intact.
  env.emitWindowEvent('keydown', { key: 'Enter', ctrlKey: true, metaKey: false, target: ta });
  const prep = env.posted.findLast((m) => m.params?.name === 'submit_question_answer');
  assert.ok(prep);
  assert.equal(prep.params.arguments.phase, 'prepare');
  assert.equal(prep.params.arguments.deliveryIntent, 'send');
  assert.equal(prep.params.arguments.cardSnapshot?.cardId, 'qcard_ctrl_enter_only');
});

test('M1 & M9: malformed prepare shows edit-safe error copy, errors are humanized, and persistent unsavedReceipt failures unlock edit-resubmit', async () => {
  const env = createPageSandbox(getTarget('question'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { message: {} });
  await flush();

  const card = {
    cardId: 'qcard_m1_m9_unlock',
    title: '持久化保存失败解锁',
    questions: [{ id: 'q1', prompt: '处理建议', type: 'text' }],
  };
  emitToolResult(env, { card, submission: null });
  const initStateReq = env.posted.find((m) => m.params?.name === 'get_question_state');
  if (initStateReq) reply(env, initStateReq.id, { structuredContent: { submission: null } });
  await flush();

  const ta = el('q-body').querySelector('.q-textarea');
  ta.value = '保留本地改动';
  ta.dispatch('input');

  // 1) Malformed prepare response (no deliveryId / formattedText) shows edit-safe error copy without referencing invisible 复制回答.
  el('btn-submit').click();
  const badPrep = env.posted.findLast((m) => m.params?.name === 'submit_question_answer');
  reply(env, badPrep.id, { structuredContent: { ok: true, submission: {} } });
  await flush();
  assert.equal(el('status-bar').textContent, '提交服务状态异常，请重试，或手动复制输入框内容后发送');

  // 2) Normal prepare -> ui/message ok -> 1st commit fails with raw ENOENT (humanized) -> btn-edit-answer still locked.
  el('btn-submit').click();
  const prep = env.posted.findLast((m) => m.params?.name === 'submit_question_answer');
  reply(env, prep.id, {
    structuredContent: {
      ok: true,
      alreadySubmitted: false,
      formattedText: '保留本地改动',
      submission: {
        deliveryId: 'd-persist-fail',
        deliveredVia: 'pending',
        answers: { q1: { text: '保留本地改动', files: [] } },
        extraFiles: [],
        formattedText: '保留本地改动',
      },
    },
  });
  await flush();
  const msgReq = env.posted.findLast((m) => m.method === 'ui/message');
  reply(env, msgReq.id, {});
  await flush();

  const commit1 = env.posted.findLast((m) => m.params?.name === 'submit_question_answer');
  assert.equal(commit1.params.arguments.phase, 'commit');
  assert.equal(commit1.params.arguments.deliveryIntent, 'send');
  reply(env, commit1.id, { isError: true, content: [{ type: 'text', text: 'ENOENT: no such file or directory, open C:\\store.json' }] });
  await flush();

  assert.match(el('status-bar').textContent, /文件或目录不存在/);
  assert.equal(el('btn-edit-answer').disabled, true, '1st transient commit failure keeps edit locked');
  assert.equal(el('q-questions').querySelector('.q-notice-action'), null);

  // 3) 2nd commit retry fails -> unlocks #btn-edit-answer AND renders explicit 解锁修改重填 button.
  el('btn-retry-delivery').click();
  const commit2 = env.posted.findLast((m) => m.params?.name === 'submit_question_answer');
  reply(env, commit2.id, { isError: true, content: [{ type: 'text', text: 'EBUSY: resource busy or locked' }] });
  await flush();

  assert.match(el('status-bar').textContent, /文件正被其他程序占用/);
  assert.equal(el('btn-edit-answer').disabled, false, 'persistent commit failure must unlock #btn-edit-answer');
  const unlockBtn = el('q-questions').querySelector('.q-notice-action');
  assert.ok(unlockBtn);
  assert.equal(unlockBtn.textContent, '解锁修改重填');

  // 4) Clicking 解锁修改重填 clears unsavedReceipt and enters edit-resubmit with preserved user text.
  unlockBtn.click();
  assert.equal(el('q-kind-badge').textContent, '修改中');
  assert.equal(el('q-body').querySelector('.q-textarea').value, '保留本地改动');
});
