import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_ROOT } from '../server/paths.mjs';
import { ONE_PX_PNG, useTempDir } from './helpers/fixtures.mjs';
import { SAMPLE_DRIVES, createToolHarness } from './helpers/tool-harness.mjs';
import { acknowledgeCommit, answerInitialize, createPageSandbox, createTimedPageSandbox, emitToolResult, flush, getTarget, installManualTimers, reply, replyError } from './helpers/ui-question-harness.mjs';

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
