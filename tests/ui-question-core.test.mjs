import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_ROOT } from '../server/paths.mjs';
import { answerInitialize, createPageSandbox, emitHostContext, emitToolResult, emitToolResultParams, flush, getTarget, reply } from './helpers/ui-question-harness.mjs';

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

  // 2) Pressing Ctrl+Enter from q2 textarea while q1 is STILL unanswered scrolls q1 into view and routes focus to q1's first option (H10).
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
  assert.equal(
    env.sandbox.document.activeElement === q1Block.querySelector('.q-opt'),
    true,
    'Ctrl+Enter invalid submit must route focus to first invalid question control'
  );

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

  assert.equal(refLabel.textContent, '参考文件（已省略 3 项）');
  assert.match(refLabel.title, /另省略 3 项/);
  const lastSizeUnconstrained = env.posted.filter((m) => m.method === 'ui/notifications/size-changed').at(-1);
  assert.equal(lastSizeUnconstrained.params.height, 798, 'should include 88px narrow ref-files-bar overflow up to 180px cap');
  assert.equal(cardEl.getAttribute('data-height-constrained'), null);

  // When host caps maxHeight below total desired height, data-height-constrained activates and height clamps cleanly.
  emitHostContext(env, { containerDimensions: { maxHeight: 260 } });
  const lastSizeConstrained = env.posted.filter((m) => m.method === 'ui/notifications/size-changed').at(-1);
  assert.equal(lastSizeConstrained.params.height, 260);
  assert.equal(cardEl.getAttribute('data-height-constrained'), '');

  // Legacy payload without filesTruncated / filesOmittedCount keeps unified label.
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
  assert.equal(refLabel.textContent, '参考文件');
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

  // Restored draft status offers "恢复推荐" restoring recommended option 'a'.
  const restoreDefaultBtn = el('status-bar').querySelector('.status-bar-action');
  assert.equal(restoreDefaultBtn?.textContent, '恢复推荐');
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
  const inlineCssText = fs.readFileSync(path.join(PLUGIN_ROOT, 'ui', 'inline', 'inline.css'), 'utf8');
  assert.doesNotMatch(cssText, /\.q-subtitle\s*\{[^}]*overflow-y:\s*auto/s);
  assert.doesNotMatch(cssText, /\.qcard\[data-height-constrained\]\s*\.q-subtitle\s*\{/);
  assert.doesNotMatch(cssText, /\.qcard\[data-height-constrained\]\s*\.ref-files-bar/);
  // P2-19: .file-ql-code must use defined --font-mono-ui and neither card CSS may reference bare var(--font-mono).
  assert.match(cssText, /\.file-ql-code\s*\{[^}]*font-family:\s*var\(--font-mono-ui\)/s);
  assert.doesNotMatch(cssText, /var\(--font-mono\)/);
  assert.doesNotMatch(inlineCssText, /var\(--font-mono\)/);
  // P2-20 / P2-21: modal status slots wrap safely and style error state via theme tokens; .file-ql-meta truncates cleanly; footer action clusters cap width to wrap on narrow viewports.
  assert.match(cssText, /\.file-ql-meta\s*\{[^}]*text-overflow:\s*ellipsis/s);
  assert.match(cssText, /\.file-ql-status\s*\{[^}]*overflow-wrap:\s*anywhere/s);
  assert.match(cssText, /\.file-ql-status\.is-error\s*\{[^}]*color:\s*var\(--text-danger\)/s);
  assert.match(cssText, /\.file-ql-actions\s*\{[^}]*max-width:\s*100%/s);
  assert.match(inlineCssText, /\.inline-lb-status\s*\{[^}]*overflow-wrap:\s*anywhere/s);
  assert.match(inlineCssText, /\.inline-lb-status\.is-error\s*\{[^}]*color:\s*var\(--text-danger\)/s);
  assert.match(inlineCssText, /\.inline-lb-actions\s*\{[^}]*max-width:\s*100%/s);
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

  // 3) Modifying non-recommended optional q3 switches submit label to "提交并发送", keeps #btn-reset-recommended hidden (recommended Qs still intact), and nav pill 3 marks answered.
  const q3Ta = blocks[2].querySelector('.q-textarea');
  q3Ta.value = '我的补充';
  q3Ta.dispatch('input');
  assert.equal(el('btn-submit').textContent, '提交并发送');
  assert.equal(el('btn-reset-recommended').style.display, 'none');
  assert.equal(navBar.querySelectorAll('.q-nav-pill')[2].classList.contains('is-answered'), true);

  // 4) Deviating a recommended question (q1 -> 'b') shows #btn-reset-recommended; clicking it restores only recommended Qs while preserving non-recommended q3 text, moves focus to Undo, and supports undo.
  blocks[0].querySelectorAll('.q-opt')[1].click();
  assert.equal(el('btn-reset-recommended').style.display, 'inline-flex');
  el('btn-reset-recommended').focus();
  el('btn-reset-recommended').click();
  assert.equal(el('btn-submit').textContent, '提交并发送');
  assert.equal(el('btn-reset-recommended').style.display, 'none');
  assert.equal(el('q-questions').querySelectorAll('.q-item')[0].querySelectorAll('.q-opt')[0].classList.contains('selected'), true);
  assert.equal(el('q-questions').querySelectorAll('.q-item')[2].querySelector('.q-textarea').value, '我的补充');
  assert.match(el('status-bar').textContent, /已恢复推荐选项/);
  const undoBtn = el('status-bar').querySelector('.status-bar-action');
  assert.equal(undoBtn?.textContent, '撤销');
  assert.strictEqual(
    env.sandbox.document.activeElement,
    undoBtn,
    'hiding focused #btn-reset-recommended must move focus to .status-bar-action Undo button'
  );
  undoBtn.click();
  const blocksAfterUndo = el('q-questions').querySelectorAll('.q-item');
  assert.equal(blocksAfterUndo[0].querySelectorAll('.q-opt')[1].classList.contains('selected'), true);
  assert.equal(blocksAfterUndo[2].querySelector('.q-textarea').value, '我的补充');
  assert.equal(el('btn-submit').textContent, '提交并发送');
  assert.equal(el('btn-reset-recommended').style.display, 'inline-flex');
  // Re-select q1 recommended option so step 5 starts with q1='a' as before.
  blocksAfterUndo[0].querySelectorAll('.q-opt')[0].click();

  // 5) Number keys 1-9 quick-select + guards.
  // Focused inside textarea -> digit ignored.
  const freshBlocks = el('q-questions').querySelectorAll('.q-item');
  const freshQ3Ta = freshBlocks[2].querySelector('.q-textarea');
  freshQ3Ta.focus();
  let preventedInTa = false;
  env.emitWindowEvent('keydown', { key: '2', target: freshQ3Ta, preventDefault() { preventedInTa = true; } });
  assert.equal(preventedInTa, false);
  assert.equal(freshBlocks[0].querySelectorAll('.q-opt')[1].classList.contains('selected'), false);

  // Focused on Q2 option -> pressing '2' toggles Q2's 2nd preset option (y), NOT Q1.
  const q2Opts = freshBlocks[1].querySelectorAll('.q-opt');
  q2Opts[0].focus();
  let preventedQ2 = false;
  env.emitWindowEvent('keydown', { key: '2', target: q2Opts[0], preventDefault() { preventedQ2 = true; } });
  assert.equal(preventedQ2, true);
  assert.equal(q2Opts[1].classList.contains('selected'), true);
  assert.equal(freshBlocks[0].querySelectorAll('.q-opt')[1].classList.contains('selected'), false);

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

  // Body focused with all choice Qs answered -> picks first choice Q (q1), selects preset 2, and moves focus onto it (M8).
  env.sandbox.document.activeElement = env.sandbox.document.body;
  let preventedBody = false;
  env.emitWindowEvent('keydown', { key: '2', target: env.sandbox.document.body, preventDefault() { preventedBody = true; } });
  assert.equal(preventedBody, true);
  const q1Opt2 = freshBlocks[0].querySelectorAll('.q-opt')[1];
  assert.equal(q1Opt2.classList.contains('selected'), true);
  assert.equal(env.sandbox.document.activeElement === q1Opt2, true);
});

test('H3: reset-recommended preserves non-recommended answers, per-question files, extraFiles, hides in edit-resubmit, and restores focus on undo', async () => {
  const env = createPageSandbox(getTarget('question'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  const card = {
    cardId: 'qcard_h3_selective_reset',
    title: '选择性恢复推荐',
    questions: [
      { id: 'q1', prompt: '部署方式', type: 'single', recommended: 'a', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
      { id: 'q2', prompt: '带推荐文本', type: 'text', recommended: '默认文本' },
      { id: 'q3', prompt: '无推荐文本', type: 'text', optional: true },
    ],
  };
  emitToolResult(env, { card, submission: null });
  const initReq = env.posted.findLast((m) => m.params?.name === 'get_question_state');
  reply(env, initReq.id, {
    structuredContent: {
      submission: null,
      draft: {
        answers: {
          q1: { selected: ['b'], custom: '', files: [] },
          q2: { text: '改动后的文本', files: [{ name: 'q2.log', path: 'D:\\tmp\\q2.log', exists: true, size: 12, ext: '.log' }] },
          q3: { text: '手填保留内容', files: [] },
        },
        extraFiles: [{ name: 'extra.md', path: 'D:\\tmp\\extra.md', exists: true, size: 20, ext: '.md' }],
      },
    },
  });
  await flush();

  // Draft restore notice shows 恢复推荐 and #btn-reset-recommended is visible.
  assert.equal(el('status-bar').querySelector('.status-bar-action')?.textContent, '恢复推荐');
  assert.equal(el('btn-reset-recommended').style.display, 'inline-flex');

  // Click #btn-reset-recommended -> resets ONLY q1 & q2 text, preserves q2 file, q3 text, and extraFiles, then hides button (no loop).
  el('btn-reset-recommended').click();
  const blocksAfterReset = el('q-questions').querySelectorAll('.q-item');
  assert.equal(blocksAfterReset[0].querySelectorAll('.q-opt')[0].classList.contains('selected'), true);
  assert.equal(blocksAfterReset[1].querySelector('.q-textarea').value, '默认文本');
  assert.equal(blocksAfterReset[1].querySelectorAll('.file-chip').length, 1, 'q2 attached file must be preserved');
  assert.equal(blocksAfterReset[2].querySelector('.q-textarea').value, '手填保留内容', 'non-recommended q3 text must be preserved');
  assert.equal(el('extra-files-list').querySelectorAll('.file-chip').length, 1, 'extraFiles must be preserved');
  assert.equal(el('btn-reset-recommended').style.display, 'none', 'reset button must hide once all recommended Qs match recommended');

  // Clicking Undo with lost focus restores snapshot AND recovers focus off document.body (H12).
  const undoBtn = el('status-bar').querySelector('.status-bar-action');
  assert.equal(undoBtn?.textContent, '撤销');
  env.sandbox.document.activeElement = env.sandbox.document.body;
  undoBtn.click();
  const blocksAfterUndo = el('q-questions').querySelectorAll('.q-item');
  assert.equal(blocksAfterUndo[0].querySelectorAll('.q-opt')[1].classList.contains('selected'), true);
  assert.equal(blocksAfterUndo[1].querySelector('.q-textarea').value, '改动后的文本');
  assert.equal(blocksAfterUndo[1].querySelectorAll('.file-chip').length, 1);
  assert.equal(blocksAfterUndo[2].querySelector('.q-textarea').value, '手填保留内容');
  assert.equal(el('extra-files-list').querySelectorAll('.file-chip').length, 1);
  assert.equal(env.sandbox.document.activeElement !== env.sandbox.document.body, true, 'undo must restore focus when focus is lost');

  // In edit-resubmit mode, #btn-reset-recommended stays hidden even when deviating from recommended.
  emitToolResult(env, {
    card: { ...card, cardId: 'qcard_h3_edit_resubmit' },
    submission: {
      deliveryId: 'd-h3-edit',
      deliveredVia: 'message',
      answers: { q1: { selected: ['b'], files: [] }, q2: { text: '已提交文本', files: [] }, q3: { text: '备注', files: [] } },
      extraFiles: [],
      formattedText: '已提交',
    },
  });
  el('btn-edit-answer').click();
  assert.equal(el('btn-reset-recommended').style.display, 'none', 'reset button must stay hidden in edit-resubmit mode');
  el('q-questions').querySelectorAll('.q-item')[0].querySelectorAll('.q-opt')[0].click();
  el('q-questions').querySelectorAll('.q-item')[0].querySelectorAll('.q-opt')[1].click();
  assert.equal(el('btn-reset-recommended').style.display, 'none');
});

test('H10: overlength text immediately flags invalid block + nav pill + truncation counter and Ctrl+Enter routes focus to overlength textarea', async () => {
  const env = createPageSandbox(getTarget('question'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { message: {} });
  await flush();

  emitToolResult(env, {
    card: {
      cardId: 'qcard_h10_overlength',
      title: '超字数内联警示',
      limits: { maxAnswerLen: 10 },
      questions: [
        { id: 'q1', prompt: '单选题', type: 'single', recommended: 'a', options: [{ value: 'a', label: 'A' }] },
        { id: 'q2', prompt: '简短说明', type: 'text' },
      ],
    },
    submission: null,
  });
  const initReq = env.posted.findLast((m) => m.params?.name === 'get_question_state');
  reply(env, initReq.id, { structuredContent: { submission: null } });
  await flush();

  const blocks = el('q-questions').querySelectorAll('.q-item');
  const q1Opt = blocks[0].querySelector('.q-opt');
  const q2Ta = blocks[1].querySelector('.q-textarea');
  q2Ta.value = '123456789012';
  q2Ta.dispatch('input');

  assert.equal(blocks[1].classList.contains('invalid'), true);
  assert.match(blocks[1].querySelector('.q-error-msg')?.textContent || '', /超出 10 字上限（草稿仅保存前 10 字）/);
  const counter = blocks[1].querySelector('.q-char-count');
  assert.equal(counter.classList.contains('is-over'), true);
  assert.match(counter.textContent, /12 \/ 10 · 超出 10 字上限（草稿仅保存前 10 字），请精简或改用附件/);
  assert.equal(el('q-nav-bar').querySelectorAll('.q-nav-pill')[1].classList.contains('is-invalid'), true);

  // Ctrl+Enter while focused on q1 blocks submit and moves focus to q2 overlength textarea.
  q1Opt.focus();
  env.emitWindowEvent('keydown', { key: 'Enter', ctrlKey: true, target: q1Opt });
  await flush();
  assert.equal(env.posted.filter((m) => m.params?.name === 'submit_question_answer').length, 0);
  assert.equal(env.sandbox.document.activeElement === q2Ta, true);

  // Trimming back within limit clears invalid state, inline error, and nav pill immediately.
  q2Ta.value = '1234567890';
  q2Ta.dispatch('input');
  assert.equal(blocks[1].classList.contains('invalid'), false);
  assert.equal(blocks[1].querySelector('.q-error-msg'), null);
  assert.equal(el('q-nav-bar').querySelectorAll('.q-nav-pill')[1].classList.contains('is-invalid'), false);
});

test('H11, H12 & M1: file-quicklook TabList keyboard/retry/truncated/shortcut, chip symmetry, modal reset guard, and unified terminology', async () => {
  const env = createPageSandbox(getTarget('question'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { message: {}, preview: {} });
  await flush();

  // M1 static template checks: no footer hint, unified button labels & shortcut titles.
  assert.equal(el('q-footer').querySelector('.q-footer-hint'), null);
  assert.equal(el('btn-paste-global').textContent, '粘贴附件');
  assert.match(el('btn-paste-global').title, /Ctrl\+V/);
  assert.equal(el('btn-pick-global').textContent, '选择文件');
  assert.match(el('btn-submit').title, /Ctrl\+Enter/);
  assert.equal(el('btn-lightbox-preview').textContent, '侧栏打开');
  assert.equal(el('btn-file-ql-preview').textContent, '侧栏打开');
  assert.equal(el('extra-files-bar').querySelector('.extra-files-label')?.textContent, '已添附件');

  emitToolResult(env, {
    card: {
      cardId: 'qcard_h11_h12_ql',
      title: '快览与键盘对称',
      files: [
        { name: 'shot.png', path: 'D:\\repo\\shot.png', exists: true, size: 512, ext: '.png', fileUri: 'file:///D:/repo/shot.png' },
        { name: 'big.js', path: 'D:\\repo\\big.js', exists: true, size: 9000, ext: '.js', location: 'L50-L60', gitBase: 'HEAD', fileUri: 'file:///D:/repo/big.js' },
        { name: 'tool.lnk', path: 'D:\\repo\\tool.lnk', exists: true, size: 400, ext: '.lnk' },
        { name: 'gone.txt', path: 'D:\\repo\\gone.txt', exists: false, isDirectory: false, ext: '.txt' },
      ],
      questions: [{ id: 'q1', prompt: '说明', type: 'text' }],
    },
    submission: null,
  });
  const initReq = env.posted.findLast((m) => m.params?.name === 'get_question_state');
  reply(env, initReq.id, { structuredContent: { submission: null } });
  await flush();

  const chips = el('ref-files-list').querySelectorAll('.file-chip');
  // H12: image chip removes duplicate Tab stop on thumbBtn while keeping 预览 button tabbable.
  assert.equal(chips[0].querySelector('.file-chip-thumb-btn')?.getAttribute('tabindex'), '-1');
  assert.equal(chips[0].querySelector('.file-chip-btn')?.textContent, '预览');

  // H12: Shift+F10 on non-image chip includes 快览 (onQuickLook) symmetrically with right-click.
  const nonImgChip = chips[1];
  const nonImgBtn = nonImgChip.querySelector('.file-chip-btn');
  nonImgBtn.focus();
  env.emitWindowEvent('keydown', { key: 'F10', shiftKey: true, target: nonImgBtn });
  const ctxTexts = el('ctx-menu').querySelectorAll('.ctx-item').map((b) => b.textContent);
  assert.ok(ctxTexts.some((t) => t.includes('快速预览')), 'Shift+F10 on non-image chip must include 快速预览');
  el('ctx-menu').dispatch('keydown', { key: 'Escape' });

  // H12: buttonless missing chip carries role="button" and responds to Enter.
  const missingChip = chips[3];
  assert.equal(missingChip.tabIndex, 0);
  assert.equal(missingChip.getAttribute('role'), 'button');
  missingChip.dispatch('keydown', { key: 'Enter', target: missingChip, preventDefault() {}, stopPropagation() {} });
  assert.equal(el('ctx-menu').classList.contains('open'), true);
  env.emitWindowEvent('keydown', { key: 'Escape' });

  // H11: open #file-quicklook on big.js -> verify TabList ARIA, roving tabindex, ArrowRight/Home/End, retry on failure, active-tab re-click, and truncated + out-of-range banners.
  nonImgChip.querySelector('.file-chip-btn.quicklook').click();
  await flush();
  assert.equal(el('file-quicklook').open, true);
  const tabContent = el('btn-file-ql-tab-content');
  const tabDiff = el('btn-file-ql-tab-diff');
  const qlBody = el('file-ql-body');
  assert.equal(qlBody.getAttribute('role'), 'tabpanel');
  assert.equal(qlBody.getAttribute('aria-labelledby'), 'btn-file-ql-tab-diff');
  assert.equal(tabDiff.getAttribute('tabindex'), '0');
  assert.equal(tabContent.getAttribute('tabindex'), '-1');

  // Fail initial diff request with raw ENOENT -> humanized error + 重试 button; re-clicking active diff tab retries too.
  const diffReq1 = env.posted.findLast((m) => m.params?.name === 'get_git_diff');
  reply(env, diffReq1.id, { isError: true, content: [{ type: 'text', text: 'ENOENT: no such file' }] });
  await flush();
  assert.match(qlBody.textContent, /文件或目录不存在/);
  const retryBtn = qlBody.querySelector('.file-ql-retry-btn');
  assert.equal(retryBtn?.textContent, '重试');
  tabDiff.click();
  const diffReq2 = env.posted.findLast((m) => m.params?.name === 'get_git_diff');
  assert.notEqual(diffReq2.id, diffReq1.id, 'clicking active failed tab must retry loading');
  reply(env, diffReq2.id, { isError: true, content: [{ type: 'text', text: 'git diff 超时' }] });
  await flush();
  qlBody.querySelector('.file-ql-retry-btn').click();
  const diffReq3 = env.posted.findLast((m) => m.params?.name === 'get_git_diff');
  assert.notEqual(diffReq3.id, diffReq2.id, 'clicking retry button must re-issue request');
  reply(env, diffReq3.id, { structuredContent: { sections: [] } });
  await flush();

  // Keyboard ArrowLeft / Home on tabDiff switches to content tab and updates roving tabindex & aria-labelledby.
  tabDiff.focus();
  el('file-ql-tabs').dispatch('keydown', { key: 'ArrowLeft', target: tabDiff, preventDefault() {}, stopPropagation() {} });
  assert.equal(tabContent.getAttribute('tabindex'), '0');
  assert.equal(tabDiff.getAttribute('tabindex'), '-1');
  assert.equal(qlBody.getAttribute('aria-labelledby'), 'btn-file-ql-tab-content');
  const prevReq = env.posted.findLast((m) => m.params?.name === 'preview_file_content');
  reply(env, prevReq.id, {
    structuredContent: { ok: true, preview: { kind: 'text', text: 'line1\nline2', truncated: true } },
  });
  await flush();
  const banners = qlBody.querySelectorAll('.file-ql-banner');
  assert.equal(banners.length, 2, 'must render both out-of-range location banner and truncated banner');
  assert.match(banners[0].textContent, /#L50-L60/);
  assert.match(banners[1].textContent, /已截断/);

  // H12: closing #file-quicklook waits for running exit animation before resetting height.
  let resolveExitAnim;
  const fakeExitAnim = { playState: 'running', finished: new Promise((r) => { resolveExitAnim = r; }) };
  el('file-quicklook').getAnimations = () => [fakeExitAnim];
  const sizeCountBeforeClose = env.posted.filter((m) => m.method === 'ui/notifications/size-changed').length;
  el('btn-file-ql-close').click();
  await flush();
  assert.equal(
    env.posted.filter((m) => m.method === 'ui/notifications/size-changed').length,
    sizeCountBeforeClose,
    'closing #file-quicklook with running exit animation must defer resetMenuHeight'
  );
  resolveExitAnim();
  await flush();
  assert.ok(
    env.posted.filter((m) => m.method === 'ui/notifications/size-changed').length > sizeCountBeforeClose,
    'resetMenuHeight must run after exit animation finishes'
  );
  el('file-quicklook').getAnimations = () => [];

  // H11: .lnk shortcut preview renders target details & actions.
  chips[2].querySelector('.file-chip-btn.quicklook').click();
  const lnkReq = env.posted.findLast((m) => m.params?.name === 'preview_file_content');
  reply(env, lnkReq.id, {
    structuredContent: {
      ok: true,
      preview: {
        kind: 'shortcut',
        name: 'tool.lnk',
        targetPath: 'D:\\bin\\tool.exe',
        targetExists: true,
        targetIsDirectory: false,
        arguments: '--serve',
        workingDirectory: 'D:\\bin',
        description: '本地服务快捷方式',
      },
    },
  });
  await flush();
  assert.ok(qlBody.querySelector('.file-ql-shortcut'));
  assert.match(qlBody.textContent, /Windows 快捷方式：tool\.lnk/);
  assert.match(qlBody.textContent, /目标存在/);
  assert.match(qlBody.textContent, /D:\\bin\\tool\.exe/);
  assert.match(qlBody.textContent, /--serve/);

  // H12: closing lightbox while #file-quicklook is still open must NOT call resetMenuHeight.
  el('img-lightbox').open = true;
  const sizeBeforeLbClose = env.posted.filter((m) => m.method === 'ui/notifications/size-changed').length;
  el('img-lightbox').close();
  await flush();
  assert.equal(
    env.posted.filter((m) => m.method === 'ui/notifications/size-changed').length,
    sizeBeforeLbClose,
    'closing lightbox while #file-quicklook is open must not reset iframe height'
  );
  el('btn-file-ql-close').click();
});
