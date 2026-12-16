import test from 'node:test';
import assert from 'node:assert/strict';
import { TARGETS } from '../scripts/build-ui.mjs';
import { createPageSandbox } from './helpers/dom-sandbox.mjs';
import { flush, installManualTimers, reply } from './helpers/ui-host.mjs';
import { createQuestionStore, normalizeQuestionCardInput } from '../server/questions.mjs';
import { handleGetQuestionState, handleSubmitQuestionAnswer } from '../server/tools/question-tools.mjs';

const cardInput = { title: '交付', questions: [{ prompt: '名称', recommended: '分支' }] };

test('question delivery reserves once, records the actual channel, and rejects stale writes', async () => {
  const questionStore = createQuestionStore();
  const { card } = await normalizeQuestionCardInput(cardInput);
  questionStore.saveCard(card);
  const call = (args) => handleSubmitQuestionAnswer({ cardId: card.cardId, ...args }, { questionStore });
  const draft = { answers: { q1: '代码' }, phase: 'prepare' };
  assert.equal((await call({ answers: { q1: '代码' } })).isError, true, 'missing phase must be rejected');
  const prepared = (await call(draft)).structuredContent.submission;
  assert.equal(prepared.deliveredVia, 'pending');
  assert.ok(prepared.deliveryId);
  assert.equal((await call(draft)).structuredContent.alreadySubmitted, true);
  const commit = { phase: 'commit', deliveryId: prepared.deliveryId, deliveredVia: 'context' };
  assert.equal((await call(commit)).structuredContent.submission.deliveredVia, 'context');
  assert.equal((await call(commit)).structuredContent.submission.deliveryId, prepared.deliveryId);
  const retry = (await call({ ...draft, allowOverwrite: true, previousDeliveryId: prepared.deliveryId })).structuredContent.submission;
  assert.notEqual(retry.deliveryId, prepared.deliveryId);
  assert.equal((await call(commit)).isError, true);
  assert.equal((await call({ ...commit, deliveryId: retry.deliveryId, deliveredVia: 'message' })).structuredContent.submission.deliveredVia, 'message');
  assert.equal((await call(draft)).structuredContent.submission.deliveredVia, 'message');
});

test('recovery reuses a unique unanswered question and avoids choosing between repeated unanswered prompts', async () => {
  const questionStore = createQuestionStore();
  const { card } = await normalizeQuestionCardInput(cardInput);
  questionStore.saveCard(card);
  const lookup = () => handleGetQuestionState({ cardInput }, { questionStore });
  assert.equal((await lookup()).structuredContent.card.cardId, card.cardId);
  const oldSub = await handleSubmitQuestionAnswer({ cardId: card.cardId, phase: 'prepare', answers: { q1: '旧回答' } }, { questionStore });
  await handleSubmitQuestionAnswer({ cardId: card.cardId, phase: 'commit', deliveryId: oldSub.structuredContent.submission.deliveryId, deliveredVia: 'message' }, { questionStore });
  assert.equal((await lookup()).isError, true, 'Input recovery must never load a previous conversation answer');
  const { card: newCard } = await normalizeQuestionCardInput(cardInput);
  questionStore.saveCard(newCard);
  const recovered = await lookup();
  assert.equal(recovered.isError, undefined, 'Historical answered card must not block recovering a unique new unanswered card');
  assert.equal(recovered.structuredContent.card.cardId, newCard.cardId);
  assert.equal(recovered.structuredContent.submission, null);
  questionStore.saveCard((await normalizeQuestionCardInput(cardInput)).card);
  assert.equal((await lookup()).isError, true, 'Two unanswered cards with identical definition must remain ambiguous');
});

test('question UI retries a rejected send and can save its acknowledgement without resending', async () => {
  const questionStore = createQuestionStore();
  const { card } = await normalizeQuestionCardInput(cardInput);
  questionStore.saveCard(card);
  const env = createPageSandbox(TARGETS.find((t) => t.name === 'question'));
  const respond = (request, result) => reply(env, request.id, result);
  const lastTool = (name) => env.posted.filter((m) => m.params?.name === name).at(-1);
  const lastHost = (method) => env.posted.filter((m) => m.method === method).at(-1);
  async function processAnswerCall() {
    const req = lastTool('submit_question_answer');
    respond(req, await handleSubmitQuestionAnswer(req.params.arguments, { questionStore }));
    await flush();
  }

  // Some hosts deliver the tool result before they return capabilities.
  env.emitWindowMessage({ method: 'ui/notifications/tool-result', params: { structuredContent: { card } } });
  respond(env.posted[0], { hostCapabilities: { message: {}, updateModelContext: {} } });
  respond(lastTool('get_question_state'), { structuredContent: { submission: null } });
  await flush();
  assert.equal(env.elements.get('btn-attach').style.display, 'inline-flex');
  const body = env.elements.get('q-body');
  assert.equal(body.querySelector('.q-textarea').value, '分支');
  body.querySelector('.q-paste-btn').click();
  assert.equal(lastTool('read_clipboard_files').params.arguments.parseTextPaths, true);
  respond(lastTool('read_clipboard_files'), { structuredContent: { kind: 'empty' } });
  await flush();

  env.elements.get('btn-submit').click();
  await processAnswerCall();
  const firstMsg = lastHost('ui/message');
  assert.equal(firstMsg.params.content[0]._meta, undefined);
  respond(firstMsg, { isError: true });
  await flush();
  const ctxReq = lastHost('ui/update-model-context');
  assert.equal(ctxReq.params.content[0]._meta['com.google.antigravity/ui'].label, '回答：交付');
  respond(ctxReq, {});
  await flush();
  await processAnswerCall();
  const retry = env.elements.get('btn-retry-delivery');
  assert.equal(questionStore.getRecord(card.cardId).submission.deliveredVia, 'context');
  assert.equal(env.elements.get('qcard').classList.contains('settled'), false);
  assert.equal(retry.textContent, '重试发送');

  retry.click();
  await processAnswerCall();
  respond(lastHost('ui/message'), {});
  await flush();
  respond(lastTool('submit_question_answer'), { isError: true, content: [{ type: 'text', text: '保存失败' }] });
  await flush();
  assert.equal(retry.textContent, '重试保存回执');
  retry.click();
  await processAnswerCall();
  assert.equal(env.posted.filter((m) => m.method === 'ui/message').length, 2);
  assert.equal(questionStore.getRecord(card.cardId).submission.deliveredVia, 'message');
  assert.equal(env.elements.get('qcard').classList.contains('settled'), true);
  assert.equal(retry.style.display, 'none');
});

test('rejected context falls back to clipboard and exposes failed copying for a retry', async () => {
  for (const copied of [true, false]) {
    const { card } = await normalizeQuestionCardInput(cardInput);
    const env = createPageSandbox(TARGETS.find((t) => t.name === 'question'));
    const respond = (request, result) => env.emitWindowMessage({ id: request.id, result });
    const lastTool = (name) => env.posted.filter((m) => m.params?.name === name).at(-1);
    const submission = { deliveryId: 'paste', deliveredVia: 'pending', formattedText: '回答',
      answers: { q1: { text: '分支' } }, extraFiles: [] };
    respond(env.posted[0], { hostCapabilities: { message: {}, updateModelContext: {} } });
    env.emitWindowMessage({ method: 'ui/notifications/tool-result', params: { structuredContent: { card } } });
    respond(lastTool('get_question_state'), { structuredContent: { submission: null } });
    await flush();
    env.elements.get('btn-submit').click();
    respond(lastTool('submit_question_answer'), { structuredContent: { submission, formattedText: '回答' } });
    await flush();
    const message = env.posted.find((m) => m.method === 'ui/message');
    respond(message, { isError: true });
    await flush();
    respond(env.posted.find((m) => m.method === 'ui/update-model-context'), { isError: true });
    await flush();
    respond(lastTool('copy_text_to_clipboard'), { isError: !copied });
    await flush();
    const commit = lastTool('submit_question_answer');
    const channel = copied ? 'clipboard' : 'failed';
    assert.equal(commit.params.arguments.deliveredVia, channel);
    assert.equal(commit.params.arguments.messageUnconfirmed, false);
    respond(commit, { structuredContent: { submission: { ...submission, deliveredVia: channel, messageUnconfirmed: false } } });
    await flush();
    assert.equal(env.elements.get('qcard').classList.contains('settled'), false);
    assert.equal(env.elements.get('btn-retry-delivery').style.display, 'inline-flex');
    if (channel === 'failed') {
      assert.match(env.elements.get('q-body').querySelector('.q-empty').textContent, /未能自动投递/);
    }
  }
});

test('unconfirmed ui/message timeout skips auto context fallback to prevent double delivery', async () => {
  for (const mode of ['code-timeout', 'legacy-msg-timeout']) {
    const { card } = await normalizeQuestionCardInput(cardInput);
    const env = createPageSandbox(TARGETS.find((t) => t.name === 'question'));
    const { timers } = installManualTimers(env);
    const respond = (request, result) => env.emitWindowMessage({ id: request.id, result });
    const lastTool = (name) => env.posted.filter((m) => m.params?.name === name).at(-1);
    const submission = {
      deliveryId: `unconfirmed-${mode}`,
      deliveredVia: 'pending',
      formattedText: '回答',
      answers: { q1: { text: '分支' } },
      extraFiles: [],
    };
    respond(env.posted[0], { hostCapabilities: { message: {}, updateModelContext: {} } });
    env.emitWindowMessage({ method: 'ui/notifications/tool-result', params: { structuredContent: { card } } });
    respond(lastTool('get_question_state'), { structuredContent: { submission: null } });
    await flush();

    env.elements.get('btn-submit').click();
    respond(lastTool('submit_question_answer'), { structuredContent: { submission, formattedText: '回答' } });
    await flush();

    const message = env.posted.find((m) => m.method === 'ui/message');
    assert.ok(message);
    if (mode === 'code-timeout') {
      // Trigger the real 15000ms RPC timeout which attaches err.code = 'TIMEOUT'.
      const msgTimer = timers.findLast((t) => t.ms === 15000 && !t.cleared);
      assert.ok(msgTimer, 'ui/message must register a 15s timeout timer');
      msgTimer.fn();
    } else {
      env.emitWindowMessage({ id: message.id, error: { message: '请求超时: ui/message' } });
    }
    await flush();

    assert.equal(
      env.posted.filter((m) => m.method === 'ui/update-model-context').length,
      0,
      'unconfirmed ui/message must NEVER auto-fallback to ui/update-model-context'
    );
    assert.equal(
      env.posted.filter((m) => m.params?.name === 'copy_text_to_clipboard').length,
      0,
      'unconfirmed ui/message must not silently overwrite clipboard'
    );
    const commit = lastTool('submit_question_answer');
    assert.equal(commit.params.arguments.phase, 'commit');
    assert.equal(commit.params.arguments.deliveredVia, 'failed');
    assert.equal(commit.params.arguments.messageUnconfirmed, true);
    respond(commit, {
      structuredContent: { submission: { ...submission, deliveredVia: 'failed', messageUnconfirmed: true } },
    });
    await flush();

    assert.equal(env.elements.get('qcard').classList.contains('settled'), false);
    assert.equal(env.elements.get('qcard').classList.contains('receipt-warning'), true);
    assert.equal(env.elements.get('q-kind-badge').textContent, '发送结果待确认');
    assert.equal(env.elements.get('btn-retry-delivery').style.display, 'inline-flex');
    assert.match(env.elements.get('q-body').querySelector('.q-empty').textContent, /查看对话记录/);
  }
});

test('question UI waits for commit settlement before showing green settled badge', async () => {
  const questionStore = createQuestionStore();
  const { card } = await normalizeQuestionCardInput(cardInput);
  questionStore.saveCard(card);
  const env = createPageSandbox(TARGETS.find((t) => t.name === 'question'));
  const respond = (request, result) => reply(env, request.id, result);
  const lastTool = (name) => env.posted.filter((m) => m.params?.name === name).at(-1);
  const lastHost = (method) => env.posted.filter((m) => m.method === method).at(-1);

  respond(env.posted[0], { hostCapabilities: { message: {} } });
  env.emitWindowMessage({ method: 'ui/notifications/tool-result', params: { structuredContent: { card } } });
  respond(lastTool('get_question_state'), { structuredContent: { submission: null } });
  await flush();

  env.elements.get('btn-submit').click();
  const prepReq = lastTool('submit_question_answer');
  respond(prepReq, await handleSubmitQuestionAnswer(prepReq.params.arguments, { questionStore }));
  await flush();
  respond(lastHost('ui/message'), {});
  await flush();

  // Commit is in flight: card must NOT flash green settled badge prematurely.
  assert.equal(env.elements.get('qcard').classList.contains('settled'), false);
  assert.notEqual(env.elements.get('q-kind-badge').textContent, '已发送');

  // Transient commit failure lands directly on warning state without ever flashing settled.
  const commit1 = lastTool('submit_question_answer');
  respond(commit1, { isError: true, content: [{ type: 'text', text: '保存超时' }] });
  await flush();
  assert.equal(env.elements.get('qcard').classList.contains('settled'), false);
  assert.equal(env.elements.get('qcard').classList.contains('receipt-warning'), true);
  assert.equal(env.elements.get('btn-retry-delivery').textContent, '重试保存回执');

  // Retry commit succeeds -> now card transitions to green settled badge.
  env.elements.get('btn-retry-delivery').click();
  const commit2 = lastTool('submit_question_answer');
  respond(commit2, await handleSubmitQuestionAnswer(commit2.params.arguments, { questionStore }));
  await flush();
  assert.equal(env.elements.get('qcard').classList.contains('settled'), true);
  assert.equal(env.elements.get('q-kind-badge').textContent, '已发送');
});

test('legacy receipts remain editable and optional Other can be deselected', async () => {
  const env = createPageSandbox(TARGETS.find((t) => t.name === 'question'));
  const { card } = await normalizeQuestionCardInput({
    title: '旧记录',
    questions: [
      { prompt: '颜色', optional: true, options: ['红', '绿'] },
      { prompt: '分支', optional: true, recommended: '默认分支' },
    ],
  });
  env.emitWindowMessage({ id: env.posted[0].id, result: { hostCapabilities: { message: {} } } });
  env.emitWindowMessage({ method: 'ui/notifications/tool-result', params: { structuredContent: {
    card, submission: { deliveredVia: 'send', answers: {}, extraFiles: [], formattedText: '（跳过）' },
  } } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(env.elements.get('q-kind-badge').textContent, /发送未核实/);
  env.elements.get('btn-edit-answer').click();
  const body = env.elements.get('q-body');
  assert.equal(body.querySelector('.q-textarea').value, '', 'Editing a skipped text answer must keep it empty');
  body.querySelectorAll('.q-opt')[2].click();
  assert.equal(body.querySelectorAll('.q-opt')[2].classList.contains('selected'), true);
  body.querySelectorAll('.q-opt')[2].click();
  assert.equal(body.querySelectorAll('.q-opt')[2].classList.contains('selected'), false);
  env.elements.get('btn-cancel-edit').click();
  assert.match(env.elements.get('q-kind-badge').textContent, /发送未核实/);
  assert.equal(env.posted.filter((m) => m.method === 'ui/message').length, 0);
});

test('question UI sends isResubmit=false on failed-send retry and isResubmit=true on edit-resubmit end-to-end', async () => {
  const questionStore = createQuestionStore();
  const { card } = await normalizeQuestionCardInput({
    title: '重填链路',
    questions: [
      { id: 'q1', prompt: '选择方案', options: ['方案 A', '方案 B'], recommended: '方案 A' },
      { id: 'q2', prompt: '补充说明', type: 'text', recommended: '初版' },
    ],
  });
  questionStore.saveCard(card);
  const env = createPageSandbox(TARGETS.find((t) => t.name === 'question'));
  const respond = (request, result) => reply(env, request.id, result);
  const lastTool = (name) => env.posted.filter((m) => m.params?.name === name).at(-1);
  const lastHost = (method) => env.posted.filter((m) => m.method === method).at(-1);
  const runAnswerCall = async () => {
    const req = lastTool('submit_question_answer');
    respond(req, await handleSubmitQuestionAnswer(req.params.arguments, { questionStore }));
    await flush();
    return req;
  };

  respond(env.posted[0], { hostCapabilities: { message: {} } });
  env.emitWindowMessage({ method: 'ui/notifications/tool-result', params: { structuredContent: { card } } });
  respond(lastTool('get_question_state'), { structuredContent: { submission: null } });
  await flush();

  // 1) Initial submit fails ui/message & clipboard -> failed receipt.
  env.elements.get('btn-submit').click();
  const initPrep = await runAnswerCall();
  assert.equal(initPrep.params.arguments.isResubmit, false);
  respond(lastHost('ui/message'), { isError: true });
  await flush();
  respond(lastTool('copy_text_to_clipboard'), { isError: true });
  await flush();
  await runAnswerCall(); // commit failed

  // 2) Failed-send retry sends allowOverwrite=true, isResubmit=false -> keeps 【回答】 header.
  env.elements.get('btn-retry-delivery').click();
  const retryPrep = await runAnswerCall();
  assert.equal(retryPrep.params.arguments.allowOverwrite, true);
  assert.equal(retryPrep.params.arguments.isResubmit, false);
  const retryMsg = lastHost('ui/message');
  assert.ok(retryMsg.params.content[0].text.startsWith('【回答 · 重填链路】\n'));
  assert.equal(retryMsg.params.content[0].text.includes('(已修改)'), false);
  respond(retryMsg, {});
  await flush();
  await runAnswerCall(); // commit message

  // 3) Edit-resubmit modifies only q2 -> sends isResubmit=true -> 【修改回答】 + only q2 marked (已修改).
  env.elements.get('btn-edit-answer').click();
  const ta = env.elements.get('q-body').querySelector('.q-textarea');
  ta.value = '修订版';
  ta.dispatch('input');
  env.elements.get('btn-submit').click();
  const editPrep = await runAnswerCall();
  assert.equal(editPrep.params.arguments.allowOverwrite, true);
  assert.equal(editPrep.params.arguments.isResubmit, true);
  const editMsg = lastHost('ui/message');
  assert.ok(editMsg.params.content[0].text.startsWith('【修改回答 · 重填链路】（请以本次更新为准）\n'));
  assert.equal(editMsg.params.content[0].text.includes('1. 选择方案 (已修改)'), false);
  assert.ok(editMsg.params.content[0].text.includes('2. 补充说明 (已修改)\n'));

  // 4) Edit-resubmit degrades to clipboard (not 'failed') -> clicking retry must preserve isResubmit & changedIds.
  respond(editMsg, { isError: true });
  await flush();
  respond(lastTool('copy_text_to_clipboard'), { structuredContent: { ok: true } });
  await flush();
  await runAnswerCall(); // commit clipboard

  env.elements.get('btn-retry-delivery').click();
  const retryEditPrep = await runAnswerCall();
  assert.equal(retryEditPrep.params.arguments.allowOverwrite, true);
  assert.equal(retryEditPrep.params.arguments.isResubmit, false);
  const retryEditMsg = lastHost('ui/message');
  assert.ok(
    retryEditMsg.params.content[0].text.startsWith('【修改回答 · 重填链路】（请以本次更新为准）\n'),
    'retrying a clipboard-delivered resubmit must preserve the resubmit header'
  );
  assert.equal(retryEditMsg.params.content[0].text.includes('1. 选择方案 (已修改)'), false);
  assert.ok(retryEditMsg.params.content[0].text.includes('2. 补充说明 (已修改)\n'));
});

test('H2: intentional attach renders neutral receipt-attached state and direct-send upgrades to settled, while degraded send stays receipt-warning', async () => {
  const questionStore = createQuestionStore();
  const { card } = await normalizeQuestionCardInput({
    title: '引用与降级区分',
    questions: [{ id: 'q1', prompt: '确认方案', options: ['方案 A', '方案 B'], recommended: '方案 A' }],
  });
  questionStore.saveCard(card);
  const env = createPageSandbox(TARGETS.find((t) => t.name === 'question'));
  const el = (id) => env.elements.get(id);
  const respond = (request, result) => reply(env, request.id, result);
  const lastTool = (name) => env.posted.filter((m) => m.params?.name === name).at(-1);
  const lastHost = (method) => env.posted.filter((m) => m.method === method).at(-1);
  const runAnswerCall = async () => {
    const req = lastTool('submit_question_answer');
    respond(req, await handleSubmitQuestionAnswer(req.params.arguments, { questionStore }));
    await flush();
    return req;
  };

  respond(env.posted[0], { hostCapabilities: { message: {}, updateModelContext: {} } });
  env.emitWindowMessage({ method: 'ui/notifications/tool-result', params: { structuredContent: { card } } });
  respond(lastTool('get_question_state'), { structuredContent: { submission: null } });
  await flush();

  // 1) Intentional attach ("引用到对话") passes deliveryIntent:'attach' in prepare & commit -> neutral receipt-attached state.
  el('btn-attach').click();
  const prepAttach = await runAnswerCall();
  assert.equal(prepAttach.params.arguments.phase, 'prepare');
  assert.equal(prepAttach.params.arguments.deliveryIntent, 'attach');
  const ctxReq = lastHost('ui/update-model-context');
  assert.ok(ctxReq);
  respond(ctxReq, {});
  await flush();
  const commitAttach = await runAnswerCall();
  assert.equal(commitAttach.params.arguments.phase, 'commit');
  assert.equal(commitAttach.params.arguments.deliveryIntent, 'attach');
  assert.equal(commitAttach.params.arguments.deliveredVia, 'context');

  assert.equal(el('qcard').className, 'qcard receipt-attached');
  assert.equal(el('q-kind-badge').textContent, '已引用到对话');
  assert.equal(el('btn-retry-delivery').style.display, 'inline-flex');
  assert.equal(el('btn-retry-delivery').textContent, '直接发送');
  assert.equal(el('btn-retry-delivery').classList.contains('subtle-fill'), false);
  const infoNotice = el('q-questions').querySelector('.q-notice.info');
  assert.ok(infoNotice);
  assert.equal(infoNotice.textContent, '已引用到下一条消息，可在下方输入框补充说明后发送');
  assert.equal(questionStore.getRecord(card.cardId).submission.deliveryIntent, 'attach');

  // 2) Clicking "直接发送" sends deliveryIntent:'send'; if ui/message rejects and degrades to context -> warning receipt-warning + 重试发送.
  el('btn-retry-delivery').click();
  const prepSendDegrade = await runAnswerCall();
  assert.equal(prepSendDegrade.params.arguments.deliveryIntent, 'send');
  respond(lastHost('ui/message'), { isError: true });
  await flush();
  respond(lastHost('ui/update-model-context'), {});
  await flush();
  const commitDegrade = await runAnswerCall();
  assert.equal(commitDegrade.params.arguments.deliveryIntent, 'send');
  assert.equal(commitDegrade.params.arguments.deliveredVia, 'context');

  assert.equal(el('qcard').className, 'qcard receipt-warning');
  assert.equal(el('q-kind-badge').textContent, '已引用到对话 · 待发送');
  assert.equal(el('btn-retry-delivery').textContent, '重试发送');
  assert.equal(el('btn-retry-delivery').classList.contains('subtle-fill'), true);

  // 3) Retrying degraded send succeeds -> settled green state.
  el('btn-retry-delivery').click();
  await runAnswerCall();
  respond(lastHost('ui/message'), {});
  await flush();
  await runAnswerCall();
  assert.equal(el('qcard').className, 'qcard settled');
  assert.equal(el('q-kind-badge').textContent, '已发送');
});
