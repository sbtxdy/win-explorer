import test from 'node:test';
import assert from 'node:assert/strict';
import { answerInitialize, createPageSandbox, emitToolResult, flush, getTarget, installManualTimers, reply } from './helpers/ui-question-harness.mjs';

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
  assert.equal(
    env.sandbox.document.activeElement === q1OptBtns[0],
    true,
    'Ctrl+Enter routes focus to first invalid question control'
  );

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
  assert.equal(q1PasteBtn.textContent, '粘贴附件');
  assert.equal(q1PasteBtn.getAttribute('aria-label'), '粘贴附件到「部署策略」');
  assert.equal(q1PickBtn.textContent, '选择文件');
  assert.equal(q1PickBtn.getAttribute('aria-label'), '选择文件到「部署策略」');
  assert.equal(q2PasteBtn.getAttribute('aria-label'), '粘贴附件到「补充备注」');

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

test('question reference image lightbox exposes 复制图片 calling copy_image_to_clipboard with active path and clear status feedback', async () => {
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  const el = (id) => env.elements.get(id);
  const img1 = { name: 'before.png', path: 'D:\\imgs\\before.png', exists: true, size: 1024, ext: '.png', thumbDataUrl: 'data:image/png;base64,AA==' };
  const img2 = { name: 'after.png', path: 'D:\\imgs\\after.png', exists: true, size: 2048, ext: '.png', thumbDataUrl: 'data:image/png;base64,BB==' };

  emitToolResult(env, {
    card: {
      cardId: 'qcard_lb_copy_img_01',
      title: '灯箱复制图片测试',
      files: [img1, img2],
      questions: [{ id: 'q1', prompt: '确认截图', type: 'text' }],
    },
    submission: null,
  });
  const initReq = env.posted.findLast((m) => m.params?.name === 'get_question_state');
  if (initReq) {
    reply(env, initReq.id, { structuredContent: { submission: null } });
    await flush();
  }

  // Open lightbox on before.png -> click 复制图片 -> calls copy_image_to_clipboard with img1.path.
  el('ref-files-list').querySelector('.file-chip-thumb-btn').click();
  assert.equal(el('img-lightbox').open, true);

  const copyImgBtn = el('img-lightbox').querySelector('.img-lightbox-copy-img-btn');
  assert.ok(copyImgBtn, 'question lightbox must render 复制图片 button');
  assert.equal(copyImgBtn.textContent, '复制图片');
  assert.equal(copyImgBtn.title, '复制图片像素到剪贴板');

  copyImgBtn.click();
  const req1 = env.posted.filter((m) => m.params?.name === 'copy_image_to_clipboard').at(-1);
  assert.ok(req1, 'clicking 复制图片 must call copy_image_to_clipboard');
  assert.equal(req1.params.arguments.path, img1.path);

  reply(env, req1.id, {
    structuredContent: { ok: true, path: img1.path, width: 1024, height: 768, formats: ['PNG', 'DIB'] },
  });
  await flush();
  assert.equal(copyImgBtn.classList.contains('is-copied'), true);
  assert.ok(el('img-lightbox-status').textContent.length > 0);
  assert.equal(el('img-lightbox-status').classList.contains('error'), false);

  // Switch to after.png and enter 2-up compare mode -> copies active primary image (after.png) and handles errors gracefully.
  el('btn-lightbox-next').click();
  el('btn-lightbox-compare').click();
  assert.equal(copyImgBtn.title, '复制左侧当前图片像素到剪贴板');

  copyImgBtn.click();
  const req2 = env.posted.filter((m) => m.params?.name === 'copy_image_to_clipboard').at(-1);
  assert.ok(req2 && req2.id !== req1.id);
  assert.equal(req2.params.arguments.path, img2.path);

  reply(env, req2.id, { isError: true, content: [{ type: 'text', text: '无法解码图片' }] });
  await flush();
  assert.equal(el('img-lightbox-status').classList.contains('error'), true);
  assert.match(el('img-lightbox-status').textContent, /无法解码图片/);

  // Closing lightbox resets button title back to single-image mode.
  el('btn-lightbox-close').click();
  assert.equal(el('img-lightbox').open, false);
  assert.equal(copyImgBtn.title, '复制图片像素到剪贴板');
});

test('Batch 4C question card: 框选截图 (capture_screen_clip), 剪贴板历史 (get_clipboard_history), and lightbox OCR (ocr_image)', async () => {
  const env = createPageSandbox(getTarget('question'));
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  const el = (id) => env.elements.get(id);
  const refImg = {
    name: 'error-screen.png',
    path: 'D:\\imgs\\error-screen.png',
    exists: true,
    size: 2048,
    ext: '.png',
    thumbDataUrl: 'data:image/png;base64,AA==',
  };

  emitToolResult(env, {
    card: {
      cardId: 'qcard_batch4c_01',
      title: '截图、剪贴板历史与 OCR 测试',
      files: [refImg],
      questions: [{ id: 'q1', prompt: '补充信息', type: 'text' }],
    },
    submission: null,
  });
  const initReq = env.posted.findLast((m) => m.params?.name === 'get_question_state');
  if (initReq) {
    reply(env, initReq.id, { structuredContent: { submission: null } });
    await flush();
  }

  const qBody = el('q-body');
  const statusBar = el('status-bar');
  const ta = qBody.querySelector('.q-textarea');
  const snipBtn = qBody.querySelector('.q-snip-btn');
  const clipHistBtn = qBody.querySelector('.q-cliphist-btn');
  assert.ok(snipBtn && clipHistBtn, 'question toolbar must expose 框选截图 and 剪贴板历史 buttons');
  assert.equal(snipBtn.textContent, '框选截图');
  assert.equal(clipHistBtn.textContent, '剪贴板历史');

  // 1) 框选截图 attaches returned image item and respects busy lock.
  snipBtn.click();
  assert.equal(snipBtn.disabled, true, 'busy lock disables toolbar buttons during screen snip');
  const snipReq1 = env.posted.findLast((m) => m.params?.name === 'capture_screen_clip');
  assert.ok(snipReq1);
  assert.deepEqual({ ...snipReq1.params.arguments }, {});

  reply(env, snipReq1.id, {
    structuredContent: {
      ok: true,
      kind: 'image',
      path: 'C:\\temp\\snip-01.png',
      paths: ['C:\\temp\\snip-01.png'],
      items: [
        {
          path: 'C:\\temp\\snip-01.png',
          name: 'snip-01.png',
          isImage: true,
          thumbDataUrl: 'data:image/png;base64,SNIP01==',
        },
      ],
    },
  });
  await flush();
  assert.equal(snipBtn.disabled, false);
  const q1ChipsAfterSnip = el('q-questions').querySelectorAll('.file-chip');
  assert.equal(q1ChipsAfterSnip.length, 1);
  assert.ok(q1ChipsAfterSnip[0].textContent.includes('snip-01.png'));

  // 1b) Cancelled screen snip shows non-error subtle notice.
  snipBtn.click();
  const snipReq2 = env.posted.findLast((m) => m.params?.name === 'capture_screen_clip');
  assert.ok(snipReq2 && snipReq2.id !== snipReq1.id);
  reply(env, snipReq2.id, { structuredContent: { ok: false, cancelled: true } });
  await flush();
  assert.equal(statusBar.textContent, '已取消截图');
  assert.equal(statusBar.classList.contains('error'), false);

  // 2) 剪贴板历史 with enabled: false shows system-setting hint.
  clipHistBtn.click();
  const histReq1 = env.posted.findLast((m) => m.params?.name === 'get_clipboard_history');
  assert.equal(histReq1?.params?.arguments?.limit, 10);
  reply(env, histReq1.id, { structuredContent: { ok: true, enabled: false, items: [], materialized: null } });
  await flush();
  assert.match(qBody.querySelector('.q-cliphist-panel')?.textContent || '', /Windows 剪贴板历史未开启/);

  // Close and reopen 剪贴板历史 with enabled: true (text + image items).
  clipHistBtn.click();
  assert.equal(qBody.querySelector('.q-cliphist-panel'), null);

  clipHistBtn.click();
  const histReq2 = env.posted.findLast((m) => m.params?.name === 'get_clipboard_history');
  const now = Date.now();
  reply(env, histReq2.id, {
    structuredContent: {
      ok: true,
      enabled: true,
      items: [
        { id: 'clip-txt-1', timestampMs: now - 30000, kind: 'text', preview: 'Error: ECONNREFUSED' },
        { id: 'clip-img-2', timestampMs: now - 180000, kind: 'image', preview: '截图 800×600' },
      ],
      materialized: null,
    },
  });
  await flush();

  const histItems = qBody.querySelectorAll('.q-cliphist-item');
  assert.equal(histItems.length, 2);
  assert.ok(histItems[0].textContent.includes('Error: ECONNREFUSED'));
  assert.ok(histItems[1].textContent.includes('[图片]'));

  // Clicking text item materializes and inserts into textarea.
  histItems[0].click();
  const matTxtReq = env.posted.findLast((m) => m.params?.name === 'get_clipboard_history');
  assert.equal(matTxtReq?.params?.arguments?.materializeId, 'clip-txt-1');
  reply(env, matTxtReq.id, {
    structuredContent: {
      ok: true,
      enabled: true,
      items: [],
      materialized: { kind: 'text', text: 'Error: ECONNREFUSED 127.0.0.1:8080' },
    },
  });
  await flush();
  assert.equal(ta.value, 'Error: ECONNREFUSED 127.0.0.1:8080');
  assert.equal(qBody.querySelector('.q-cliphist-panel'), null);

  // Reopen and click image item to materialize and attach PNG.
  clipHistBtn.click();
  const histReq3 = env.posted.findLast((m) => m.params?.name === 'get_clipboard_history');
  reply(env, histReq3.id, {
    structuredContent: {
      ok: true,
      enabled: true,
      items: [{ id: 'clip-img-2', timestampMs: now - 180000, kind: 'image', preview: '截图 800×600' }],
      materialized: null,
    },
  });
  await flush();
  qBody.querySelector('.q-cliphist-item').click();
  const matImgReq = env.posted.findLast((m) => m.params?.name === 'get_clipboard_history');
  assert.equal(matImgReq?.params?.arguments?.materializeId, 'clip-img-2');
  reply(env, matImgReq.id, {
    structuredContent: {
      ok: true,
      enabled: true,
      items: [],
      materialized: {
        kind: 'image',
        path: 'C:\\temp\\clip-hist-2.png',
        name: 'clip-hist-2.png',
        isImage: true,
        thumbDataUrl: 'data:image/png;base64,HIST02==',
      },
    },
  });
  await flush();
  const q1ChipsAfterHist = el('q-questions').querySelectorAll('.file-chip');
  assert.equal(q1ChipsAfterHist.length, 2);
  assert.ok(q1ChipsAfterHist[1].textContent.includes('clip-hist-2.png'));

  // 3) Reference image lightbox 识别文字 calls ocr_image, renders OCR panel, and copies text.
  el('ref-files-list').querySelector('.file-chip-thumb-btn').click();
  assert.equal(el('img-lightbox').open, true);
  const ocrBtn = el('img-lightbox').querySelector('.img-lightbox-ocr-btn');
  assert.ok(ocrBtn, 'question lightbox must expose 识别文字 button');
  assert.equal(ocrBtn.textContent, '识别文字');

  ocrBtn.click();
  const ocrReq = env.posted.findLast((m) => m.params?.name === 'ocr_image');
  assert.equal(ocrReq?.params?.arguments?.path, refImg.path);
  reply(env, ocrReq.id, {
    structuredContent: {
      ok: true,
      path: refImg.path,
      text: 'NullReferenceException at line 42',
      language: 'en-US',
      lineCount: 1,
    },
  });
  await flush();

  const lbOcrPanel = el('img-lightbox').querySelector('.img-lightbox-ocr-panel');
  assert.ok(lbOcrPanel, 'lightbox OCR must display recognized text panel');
  assert.equal(lbOcrPanel.querySelector('.img-lightbox-ocr-text')?.textContent, 'NullReferenceException at line 42');
  const copyOcrReq = env.posted.findLast((m) => m.params?.name === 'copy_text_to_clipboard');
  assert.equal(copyOcrReq?.params?.arguments?.text, 'NullReferenceException at line 42');
  reply(env, copyOcrReq.id, { structuredContent: { ok: true } });
  await flush();

  el('btn-lightbox-close').click();
  assert.equal(el('img-lightbox').open, false);
  assert.equal(el('img-lightbox').querySelector('.img-lightbox-ocr-panel'), null);
});

test('question #file-quicklook blocks digit/Ctrl+Enter/paste shortcuts and lightbox hides copy-image on .svg/.webp (#12-P1-2, #10-3)', async () => {
  const target = getTarget('question');
  const env = createPageSandbox(target, { loadScripts: false });
  const clock = installManualTimers(env);
  for (const rel of target.sharedScripts) env.loadScript(rel);
  env.loadScriptsTogether(target.pageScripts);

  const el = (id) => env.elements.get(id);
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  const mdRef = {
    name: 'notes.md',
    path: 'D:\\repo\\notes.md',
    relativePath: 'notes.md',
    exists: true,
    isDirectory: false,
    size: 120,
    ext: '.md',
  };
  const svgRef = {
    name: 'vec.svg',
    path: 'D:\\repo\\vec.svg',
    relativePath: 'vec.svg',
    exists: true,
    isDirectory: false,
    size: 320,
    ext: '.svg',
    thumbDataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
  };
  const webpRef = {
    name: 'pic.webp',
    path: 'D:\\repo\\pic.webp',
    relativePath: 'pic.webp',
    exists: true,
    isDirectory: false,
    size: 640,
    ext: '.webp',
    thumbDataUrl: 'data:image/webp;base64,AA==',
  };
  const pngRef = {
    name: 'ok.png',
    path: 'D:\\repo\\ok.png',
    relativePath: 'ok.png',
    exists: true,
    isDirectory: false,
    size: 1024,
    ext: '.png',
    thumbDataUrl: 'data:image/png;base64,BB==',
  };

  emitToolResult(env, {
    card: {
      cardId: 'qcard_fql_guard_01',
      title: '快速预览模态拦截与格式校验',
      files: [mdRef, svgRef, webpRef, pngRef],
      questions: [
        {
          id: 'q1',
          prompt: '确认方案',
          type: 'single',
          options: [
            { value: 'opt1', label: '方案一' },
            { value: 'opt2', label: '方案二' },
          ],
        },
      ],
    },
    submission: null,
  });
  const initReq = env.posted.findLast((m) => m.params?.name === 'get_question_state');
  if (initReq) {
    reply(env, initReq.id, { structuredContent: { submission: null } });
    await flush();
  }

  // 1) Open #file-quicklook on notes.md -> must block 1-9, Ctrl+Enter, document paste, and Ctrl+V fallback (#12-P1-2).
  const qlBtn = el('ref-files-list').querySelector('.file-chip-btn.quicklook');
  assert.ok(qlBtn);
  qlBtn.click();
  await flush();
  const fql = el('file-quicklook');
  assert.equal(fql.open, true);

  const countTool = (name) => env.posted.filter((m) => m.params?.name === name).length;
  const submitBefore = countTool('submit_question_answer');
  const pasteBefore = countTool('read_clipboard_files');

  // Press '1' -> must NOT select option 1.
  let digitPrevented = false;
  env.emitWindowEvent('keydown', {
    key: '1',
    target: fql,
    preventDefault() {
      digitPrevented = true;
    },
  });
  assert.equal(digitPrevented, false);
  const optBtns = el('q-questions').querySelectorAll('.q-opt');
  assert.equal(optBtns[0].classList.contains('selected'), false, 'digit 1 must not toggle option behind #file-quicklook');

  // Press Ctrl+Enter -> must NOT submit.
  let submitPrevented = false;
  env.emitWindowEvent('keydown', {
    key: 'Enter',
    ctrlKey: true,
    target: fql,
    preventDefault() {
      submitPrevented = true;
    },
  });
  assert.equal(submitPrevented, false);
  assert.equal(countTool('submit_question_answer'), submitBefore, 'Ctrl+Enter must not submit behind #file-quicklook');

  // Document paste -> must NOT intercept or attach.
  let pastePrevented = false;
  env.emitDocumentEvent('paste', {
    target: fql,
    clipboardData: { files: [{}], types: ['Files'], getData: () => '' },
    preventDefault() {
      pastePrevented = true;
    },
  });
  assert.equal(pastePrevented, false);
  assert.equal(countTool('read_clipboard_files'), pasteBefore, 'paste must not penetrate #file-quicklook');

  // Ctrl+V fallback timer -> must NOT fire while #file-quicklook is open.
  env.emitWindowEvent('keydown', { key: 'v', code: 'KeyV', ctrlKey: true, target: fql });
  clock.flushAll();
  assert.equal(countTool('read_clipboard_files'), pasteBefore, 'Ctrl+V fallback must not fire behind #file-quicklook');

  el('btn-file-ql-close').click();
  assert.equal(fql.open, false);

  // 2) Lightbox hides 复制图片 on .svg and .webp and restores it on .png (#10-3).
  const thumbBtns = el('ref-files-list').querySelectorAll('.file-chip-thumb-btn');
  thumbBtns[0].click(); // vec.svg
  assert.equal(el('img-lightbox').open, true);
  const copyImgBtn = el('img-lightbox').querySelector('.img-lightbox-copy-img-btn');
  assert.ok(copyImgBtn);
  assert.equal(copyImgBtn.style.display, 'none', '.svg must hide copy-image button in question lightbox');
  const copyBefore = countTool('copy_image_to_clipboard');
  copyImgBtn.click();
  assert.equal(countTool('copy_image_to_clipboard'), copyBefore);

  el('btn-lightbox-next').click(); // pic.webp
  assert.equal(copyImgBtn.style.display, 'none', '.webp must hide copy-image button in question lightbox');
  copyImgBtn.click();
  assert.equal(countTool('copy_image_to_clipboard'), copyBefore);

  el('btn-lightbox-next').click(); // ok.png
  assert.equal(copyImgBtn.style.display, '', '.png must show copy-image button in question lightbox');
  copyImgBtn.click();
  assert.equal(countTool('copy_image_to_clipboard'), copyBefore + 1);
  const copyReq = env.posted.findLast((m) => m.params?.name === 'copy_image_to_clipboard');
  assert.equal(copyReq.params.arguments.path, pngRef.path);
  reply(env, copyReq.id, { structuredContent: { ok: true, path: pngRef.path, width: 100, height: 100 } });
  await flush();

  el('btn-lightbox-close').click();
});

test('question clipboard history image insert preserves singular materialized.item metadata such as fileUri and size (P2-17)', async () => {
  const env = createPageSandbox(getTarget('question'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { message: {}, updateModelContext: {}, openFile: {} });
  await flush();

  emitToolResult(env, {
    card: {
      cardId: 'qcard_cliphist_item_meta_01',
      title: '剪贴板历史单数 item 元数据回归',
      files: [],
      questions: [{ id: 'q1', prompt: '补充截图', type: 'text' }],
    },
    submission: null,
  });
  const initReq = env.posted.findLast((m) => m.params?.name === 'get_question_state');
  if (initReq) {
    reply(env, initReq.id, { structuredContent: { submission: null } });
    await flush();
  }

  const qBody = el('q-body');
  const clipHistBtn = qBody.querySelector('.q-cliphist-btn');
  clipHistBtn.click();
  const listReq = env.posted.findLast((m) => m.params?.name === 'get_clipboard_history');
  reply(env, listReq.id, {
    structuredContent: {
      ok: true,
      enabled: true,
      items: [{ id: 'clip-img-singular', timestampMs: Date.now() - 5000, kind: 'image', preview: '截图 1024×768' }],
      materialized: null,
    },
  });
  await flush();

  qBody.querySelector('.q-cliphist-item').click();
  const matReq = env.posted.findLast((m) => m.params?.name === 'get_clipboard_history');
  assert.equal(matReq?.params?.arguments?.materializeId, 'clip-img-singular');
  const expectedUri = 'file:///C:/Users/demo/AppData/Local/Temp/pasted-20260416.png';
  reply(env, matReq.id, {
    structuredContent: {
      ok: true,
      enabled: true,
      items: [],
      materialized: {
        kind: 'image',
        path: 'C:\\Users\\demo\\AppData\\Local\\Temp\\pasted-20260416.png',
        thumbDataUrl: 'data:image/png;base64,OUTER_THUMB==',
        item: {
          name: 'pasted-20260416.png',
          path: 'C:\\Users\\demo\\AppData\\Local\\Temp\\pasted-20260416.png',
          parentDir: 'C:\\Users\\demo\\AppData\\Local\\Temp',
          parentExists: true,
          ext: '.png',
          size: 12390,
          mtimeMs: 1713250000000,
          exists: true,
          isDirectory: false,
          fileUri: expectedUri,
        },
      },
    },
  });
  await flush();

  const chips = el('q-questions').querySelectorAll('.file-chip');
  assert.equal(chips.length, 1);
  assert.ok(chips[0].textContent.includes('pasted-20260416.png'));

  // Opening lightbox on the inserted image must expose 侧栏预览 (requires fileUri) and show file size (12.1 KB) immediately.
  chips[0].querySelector('.file-chip-thumb-btn').click();
  assert.equal(el('img-lightbox').open, true);
  assert.equal(el('btn-lightbox-preview').style.display, 'inline-flex', 'singular materialized.item.fileUri must enable 侧栏预览');
  assert.equal(el('img-lightbox-meta').textContent, '12.1 KB', 'singular materialized.item.size must be preserved');
  assert.equal(el('img-lightbox-img').src, 'data:image/png;base64,OUTER_THUMB==', 'outer thumbDataUrl must still seed preview when item omits thumbDataUrl');

  el('btn-lightbox-preview').click();
  const auxPreviewReq = env.posted.findLast((m) => m.method === 'com.google.antigravity/toggle-aux-pane');
  assert.ok(auxPreviewReq, 'clicking 侧栏预览 must send com.google.antigravity/toggle-aux-pane');
  assert.equal(auxPreviewReq.params.tabType, 'fileView');
  assert.equal(auxPreviewReq.params.uri, expectedUri);
  reply(env, auxPreviewReq.id, {});
  await flush();

  el('btn-lightbox-close').click();

  // Plural materialized.items shape must also preserve fileUri and size metadata.
  clipHistBtn.click();
  const listReq2 = env.posted.findLast((m) => m.params?.name === 'get_clipboard_history');
  reply(env, listReq2.id, {
    structuredContent: {
      ok: true,
      enabled: true,
      items: [{ id: 'clip-img-plural', timestampMs: Date.now() - 2000, kind: 'image', preview: '截图 640×480' }],
      materialized: null,
    },
  });
  await flush();

  qBody.querySelector('.q-cliphist-item').click();
  const matReq2 = env.posted.findLast((m) => m.params?.name === 'get_clipboard_history');
  const pluralUri = 'file:///C:/Users/demo/AppData/Local/Temp/pasted-plural.png';
  reply(env, matReq2.id, {
    structuredContent: {
      ok: true,
      enabled: true,
      items: [],
      materialized: {
        kind: 'image',
        items: [
          {
            name: 'pasted-plural.png',
            path: 'C:\\Users\\demo\\AppData\\Local\\Temp\\pasted-plural.png',
            ext: '.png',
            size: 2048,
            exists: true,
            isDirectory: false,
            fileUri: pluralUri,
            thumbDataUrl: 'data:image/png;base64,PLURAL_THUMB==',
          },
        ],
      },
    },
  });
  await flush();

  const chips2 = el('q-questions').querySelectorAll('.file-chip');
  assert.equal(chips2.length, 2);
  chips2[1].querySelector('.file-chip-thumb-btn').click();
  assert.equal(el('img-lightbox').open, true);
  assert.equal(el('btn-lightbox-preview').style.display, 'inline-flex');
  assert.equal(el('img-lightbox-meta').textContent, '2.0 KB');
  el('btn-lightbox-close').click();
});

test('question paste path detection recognizes WSL2 paths without false-positiving prose or non-WSL UNC (P2-18)', async () => {
  const env = createPageSandbox(getTarget('question'));
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    card: {
      cardId: 'qcard_wsl2_paste_01',
      title: 'WSL2 粘贴路径识别',
      files: [],
      questions: [{ id: 'q1', prompt: '补充路径', type: 'text' }],
    },
    submission: null,
  });
  const initReq = env.posted.findLast((m) => m.params?.name === 'get_question_state');
  if (initReq) {
    reply(env, initReq.id, { structuredContent: { submission: null } });
    await flush();
  }

  const ta = el('q-body').querySelector('.q-textarea');
  const countClipCalls = () => env.posted.filter((m) => m.params?.name === 'read_clipboard_files').length;

  const wslPositiveCases = [
    { label: '/mnt/c file', target: 'textarea', text: '/mnt/c/Users/demo/notes.md' },
    { label: 'quoted /mnt/d file', target: 'textarea', text: '"/mnt/d/my dir/spec.md"' },
    { label: 'bare /mnt/d', target: 'document', text: '/mnt/d' },
    { label: '\\\\wsl.localhost UNC', target: 'document', text: '\\\\wsl.localhost\\Ubuntu\\home\\user\\app.js' },
    { label: 'quoted \\\\wsl$ UNC', target: 'textarea', text: '"\\\\wsl$\\Ubuntu-22.04\\home\\user\\my log.txt"' },
    { label: '//wsl.localhost forward UNC', target: 'textarea', text: '//wsl.localhost/Ubuntu/home/user/index.ts' },
    { label: '//wsl$ forward UNC', target: 'document', text: '//wsl$/Debian/etc/hosts' },
    {
      label: 'multiline mixed Windows + WSL2',
      target: 'document',
      text: 'D:\\repo\\a.ts\n/mnt/c/Users/demo/b.ts\n\\\\wsl.localhost\\Ubuntu\\home\\user\\c.ts',
    },
  ];

  for (const tc of wslPositiveCases) {
    const before = countClipCalls();
    let prevented = false;
    const payload = {
      target: tc.target === 'textarea' ? ta : env.sandbox.document.body,
      clipboardData: {
        files: [],
        types: ['text/plain'],
        getData: (t) => (t === 'text/plain' ? tc.text : ''),
      },
      preventDefault() {
        prevented = true;
      },
    };
    if (tc.target === 'textarea') {
      ta.dispatch('paste', payload);
    } else {
      env.emitDocumentEvent('paste', payload);
    }
    assert.equal(prevented, true, `${tc.label} must be intercepted for path resolution`);
    assert.equal(countClipCalls(), before + 1, `${tc.label} must dispatch read_clipboard_files`);
    const req = env.posted.findLast((m) => m.params?.name === 'read_clipboard_files');
    assert.equal(req.params.arguments.parseTextPaths, true);
    reply(env, req.id, { structuredContent: { kind: 'empty', items: [] } });
    await flush();
  }

  // Negative cases: normal prose, /mnt/cdrom, /usr/..., non-WSL SMB UNC, and mixed prose+path must NOT be intercepted.
  const negativeCases = [
    '请查看 /mnt/c/Users/demo/notes.md 的变更',
    '/mnt/cdrom/image.iso',
    '/mnt/data/file.txt',
    '/usr/local/bin/node',
    '\\\\fileserver\\share\\doc.pdf',
    '//fileserver/share/doc.pdf',
    '\\\\wsl.localhost',
    'wsl.localhost\\Ubuntu\\home\\user\\app.js',
    '/mnt/c/Users/demo/notes.md\n这是一段普通说明文字',
  ];

  const beforeNeg = countClipCalls();
  for (const text of negativeCases) {
    let preventedTa = false;
    ta.dispatch('paste', {
      target: ta,
      clipboardData: { files: [], types: ['text/plain'], getData: (t) => (t === 'text/plain' ? text : '') },
      preventDefault() {
        preventedTa = true;
      },
    });
    assert.equal(preventedTa, false, `textarea must not intercept non-WSL/prose text: ${text}`);

    let preventedDoc = false;
    env.emitDocumentEvent('paste', {
      target: env.sandbox.document.body,
      clipboardData: { files: [], types: ['text/plain'], getData: (t) => (t === 'text/plain' ? text : '') },
      preventDefault() {
        preventedDoc = true;
      },
    });
    assert.equal(preventedDoc, false, `document must not intercept non-WSL/prose text: ${text}`);
  }
  assert.equal(countClipCalls(), beforeNeg, 'negative paste cases must not trigger read_clipboard_files');
});

test('question #file-quicklook routes footer feedback to #file-ql-status with error styling without clobbering #file-ql-meta (P2-21)', async () => {
  const target = getTarget('question');
  const env = createPageSandbox(target, { loadScripts: false });
  const { timers } = installManualTimers(env);
  for (const rel of target.sharedScripts) env.loadScript(rel);
  env.loadScriptsTogether(target.pageScripts);

  const el = (id) => env.elements.get(id);
  const ariaNotes = [];
  env.sandbox.document.ariaNotify = (text, opts) => ariaNotes.push({ text, priority: opts?.priority });

  answerInitialize(env, { message: {}, updateModelContext: {}, openFile: {} });
  await flush();

  const refFile = {
    name: 'server.mjs',
    path: 'D:\\repo\\server\\server.mjs',
    relativePath: 'server/server.mjs',
    exists: true,
    isDirectory: false,
    ext: '.mjs',
    size: 2048,
    location: 'L10-L20',
    gitBase: 'HEAD~1',
    fileUri: 'file:///D:/repo/server/server.mjs',
  };
  emitToolResult(env, {
    card: {
      cardId: 'qcard_fql_status_01',
      title: '文件快览状态栏隔离测试',
      files: [refFile],
      questions: [{ id: 'q1', prompt: '确认代码', type: 'text' }],
    },
    submission: null,
  });
  const initReq = env.posted.findLast((m) => m.params?.name === 'get_question_state');
  if (initReq) {
    reply(env, initReq.id, { structuredContent: { submission: null } });
    await flush();
  }

  const fql = el('file-quicklook');
  const metaEl = el('file-ql-meta');
  const fqlStatus = el('file-ql-status');
  const statusBar = el('status-bar');
  assert.ok(fqlStatus, '#file-quicklook must expose dedicated #file-ql-status slot');
  assert.equal(fqlStatus.getAttribute('role'), 'status');

  el('ref-files-list').querySelector('.file-chip-btn.quicklook').click();
  await flush();
  assert.equal(fql.open, true);
  const expectedMeta = '#L10-L20 · 对比 HEAD~1 · 2.0 KB';
  assert.equal(metaEl.textContent, expectedMeta);
  assert.equal(metaEl.title, expectedMeta);
  assert.equal(fqlStatus.textContent, '');

  // 1) Removed browser-target button stays absent; reveal confirmation routes to #file-ql-status (3200ms).
  assert.equal(el('btn-file-ql-browser'), undefined, '#file-quicklook must not include removed browser target button');
  el('btn-file-ql-reveal').click();
  const revealReq = env.posted.findLast((m) => m.params?.name === 'reveal_in_explorer');
  assert.ok(revealReq);
  reply(env, revealReq.id, { structuredContent: { ok: true } });
  await flush();

  assert.equal(metaEl.textContent, expectedMeta, 'footer action feedback must NOT overwrite #file-ql-meta');
  assert.match(fqlStatus.textContent, /已在资源管理器中定位：server\.mjs/);
  assert.equal(fqlStatus.classList.contains('is-error'), false);
  assert.equal(fqlStatus.getAttribute('aria-live'), 'off');
  assert.equal(ariaNotes.at(-1)?.priority, 'normal');
  assert.equal(statusBar.classList.contains('show'), false);

  const okTimer = timers.findLast((t) => t.ms === 3200 && !t.cleared);
  assert.ok(okTimer, 'normal #file-ql-status must auto-clear after 3200ms');
  okTimer.fn();
  assert.equal(fqlStatus.textContent, '');
  assert.equal(metaEl.textContent, expectedMeta);

  // 2) Error feedback applies .is-error styling without clobbering #file-ql-meta, and auto-clears after 4500ms.
  el('btn-file-ql-open').click();
  const openReq = env.posted.findLast((m) => m.params?.name === 'open_in_system');
  assert.ok(openReq);
  reply(env, openReq.id, { isError: true, content: [{ type: 'text', text: '文件被其他进程独占锁定无法打开' }] });
  await flush();

  assert.equal(metaEl.textContent, expectedMeta, 'error feedback must NOT overwrite #file-ql-meta');
  assert.match(fqlStatus.textContent, /文件被其他进程独占锁定无法打开/);
  assert.equal(fqlStatus.classList.contains('is-error'), true);
  assert.equal(ariaNotes.at(-1)?.priority, 'high');
  assert.equal(statusBar.classList.contains('show'), false);

  const errTimer = timers.findLast((t) => t.ms === 4500 && !t.cleared);
  assert.ok(errTimer, 'error #file-ql-status must auto-clear after 4500ms');
  errTimer.fn();
  assert.equal(fqlStatus.textContent, '');
  assert.equal(fqlStatus.classList.contains('is-error'), false);

  // 3) Closing #file-quicklook clears any active footer status immediately, and reopening starts clean.
  el('btn-file-ql-copy').click();
  const copyReq = env.posted.findLast((m) => m.params?.name === 'copy_text_to_clipboard');
  if (copyReq) {
    reply(env, copyReq.id, { structuredContent: { ok: true } });
  }
  await flush();
  assert.match(fqlStatus.textContent, /已复制完整路径/);

  el('btn-file-ql-close').click();
  assert.equal(fql.open, false);
  assert.equal(fqlStatus.textContent, '', 'closing #file-quicklook must clear #file-ql-status');
  assert.equal(fqlStatus.classList.contains('is-error'), false);

  el('ref-files-list').querySelector('.file-chip-btn.quicklook').click();
  await flush();
  assert.equal(fql.open, true);
  assert.equal(fqlStatus.textContent, '');
  assert.equal(metaEl.textContent, expectedMeta);

  // 4) Switching to a new card via applyPayload clears any active #file-ql-status.
  el('btn-file-ql-copy').click();
  const copyReq2 = env.posted.findLast((m) => m.params?.name === 'copy_text_to_clipboard');
  if (copyReq2) {
    reply(env, copyReq2.id, { structuredContent: { ok: true } });
  }
  await flush();
  assert.match(fqlStatus.textContent, /已复制完整路径/);

  emitToolResult(env, {
    card: {
      cardId: 'qcard_fql_status_02',
      title: '切换卡片清空状态',
      files: [],
      questions: [{ id: 'q1', prompt: '新问题', type: 'text' }],
    },
    submission: null,
  });
  assert.equal(fqlStatus.textContent, '', 'switching cards via applyPayload must clear #file-ql-status');
  assert.equal(fqlStatus.classList.contains('is-error'), false);

  el('btn-file-ql-close').click();
});

test('H11, H12, M8 & M9: lightbox hi-res failure banner with cached thumb, cliphist Esc, text_paths revert-to-text, and busy status restoration', async () => {
  const target = getTarget('question');
  const env = createPageSandbox(target, { loadScripts: false });
  const { timers } = installManualTimers(env);
  for (const rel of target.sharedScripts) env.loadScript(rel);
  env.loadScriptsTogether(target.pageScripts);
  const el = (id) => env.elements.get(id);
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    card: {
      cardId: 'qcard_h11_m8_m9',
      title: '灯箱降级、路径容错与忙碌恢复',
      files: [
        { name: 'a.png', path: 'D:\\imgs\\a.png', exists: true, isDirectory: false, ext: '.png' },
        { name: 'b.png', path: 'D:\\imgs\\b.png', exists: true, isDirectory: false, ext: '.png' },
      ],
      questions: [{ id: 'q1', prompt: '补充说明', type: 'text' }],
    },
    submission: null,
  });
  const initReq = env.posted.findLast((m) => m.params?.name === 'get_question_state');
  reply(env, initReq.id, { structuredContent: { submission: null } });
  await flush();

  // Seed thumb cache for both images.
  const thumbReqs = env.posted.filter((m) => m.params?.name === 'get_image_preview');
  for (const req of thumbReqs) {
    reply(env, req.id, { structuredContent: { dataUrl: `data:image/png;base64,THUMB_${req.id}`, width: 120, height: 80 } });
  }
  await flush();

  // 1) H11: single lightbox with cached thumb shows non-blocking error banner + Retry on high-res failure.
  el('ref-files-list').querySelector('.file-chip-btn').click();
  const hiRes1 = env.posted.findLast((m) => m.params?.name === 'get_image_preview');
  reply(env, hiRes1.id, { isError: true, content: [{ type: 'text', text: 'ENOENT: no such file' }] });
  await flush();
  assert.equal(el('img-lightbox-img').style.display, 'block', 'cached thumb remains visible');
  assert.equal(el('img-lightbox-loading').style.display, 'flex');
  assert.equal(el('img-lightbox-loading').classList.contains('is-banner'), true);
  assert.match(el('img-lightbox-loading').textContent, /高清加载失败，当前为缩略图预览/);
  assert.match(el('img-lightbox-loading').textContent, /文件或目录不存在/);
  const lbRetry = el('img-lightbox-loading').querySelector('button');
  assert.equal(lbRetry?.textContent, '重试');
  lbRetry.click();
  const hiResRetry = env.posted.findLast((m) => m.params?.name === 'get_image_preview');
  assert.notEqual(hiResRetry.id, hiRes1.id);
  reply(env, hiResRetry.id, { structuredContent: { dataUrl: 'data:image/png;base64,HIRES_A', width: 1000, height: 800 } });
  await flush();
  assert.equal(el('img-lightbox-loading').style.display, 'none');

  // Compare mode: right side fails high-res while its thumb is cached -> non-blocking banner with Retry.
  el('btn-lightbox-compare').click();
  const cmpReqs = env.posted.filter((m) => m.params?.name === 'get_image_preview').slice(-2);
  reply(env, cmpReqs[0].id, { structuredContent: { dataUrl: 'data:image/png;base64,HIRES_A2', width: 1000, height: 800 } });
  reply(env, cmpReqs[1].id, { isError: true, content: [{ type: 'text', text: '预览超时' }] });
  await flush();
  assert.equal(el('img-lightbox-loading').style.display, 'flex');
  assert.equal(el('img-lightbox-loading').classList.contains('is-banner'), true);
  assert.match(el('img-lightbox-loading').textContent, /右侧高清加载失败，当前为缩略图预览/);
  el('btn-lightbox-close').click();

  // 2) H12: .q-cliphist-panel Esc closes panel and focuses trigger button.
  const clipHistBtn = el('q-body').querySelector('.q-cliphist-btn');
  clipHistBtn.click();
  const histReq = env.posted.findLast((m) => m.params?.name === 'get_clipboard_history');
  reply(env, histReq.id, { structuredContent: { ok: true, items: [{ id: 'h1', kind: 'text', preview: '历史条目' }] } });
  await flush();
  const panel = el('q-body').querySelector('.q-cliphist-panel');
  assert.ok(panel);
  panel.dispatch('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(el('q-body').querySelector('.q-cliphist-panel'), null);
  assert.equal(env.sandbox.document.activeElement === clipHistBtn, true);

  // 3) M8: pasting local path text inside textarea attaches chip AND offers 改为粘贴文本 action that reverts chip to text at cursor.
  const ta = el('q-body').querySelector('.q-textarea');
  ta.value = '前缀 ';
  ta.dispatch('input');
  ta.setSelectionRange(3, 3);
  ta.focus();
  ta.dispatch('paste', {
    target: ta,
    clipboardData: {
      files: [],
      types: ['text/plain'],
      getData: (t) => (t === 'text/plain' ? 'D:\\repo\\notes.md' : ''),
    },
    preventDefault() {},
  });
  const clipReq = env.posted.findLast((m) => m.params?.name === 'read_clipboard_files');
  reply(env, clipReq.id, {
    structuredContent: {
      kind: 'text_paths',
      text: 'D:\\repo\\notes.md',
      items: [{ name: 'notes.md', path: 'D:\\repo\\notes.md', exists: true, isDirectory: false, ext: '.md' }],
    },
  });
  await flush();
  assert.equal(el('q-questions').querySelectorAll('.file-chip').length, 1);
  const revertBtn = el('status-bar').querySelector('.status-bar-action');
  assert.equal(revertBtn?.textContent, '改为粘贴文本');
  revertBtn.click();
  assert.equal(el('q-questions').querySelectorAll('.file-chip').length, 0);
  assert.equal(el('q-body').querySelector('.q-textarea').value, '前缀 D:\\repo\\notes.md');
  assert.equal(env.sandbox.document.activeElement === el('q-body').querySelector('.q-textarea'), true);

  // 4) M9: persistent busy status during picking recovers after a transient notice expires.
  el('btn-pick-global').click();
  const pickReq = env.posted.findLast((m) => m.params?.name === 'pick_local_files');
  assert.ok(pickReq);
  assert.equal(el('status-bar').textContent, '正在等待系统文件选择窗口…');
  // Trigger a transient status while picking is still in progress.
  env.emitDocumentEvent('paste', {
    target: env.elements.get('qcard'),
    clipboardData: { files: [{ name: 'x.png', type: 'image/png' }], types: ['Files'], getData: () => '' },
    preventDefault() {},
  });
  assert.match(el('status-bar').textContent, /完成后可继续粘贴文件/);
  const transientTimer = timers.findLast((t) => !t.cleared && t.ms === 2800);
  assert.ok(transientTimer);
  transientTimer.fn();
  assert.equal(el('status-bar').classList.contains('show'), true);
  assert.equal(el('status-bar').textContent, '正在等待系统文件选择窗口…', 'persistent busy status must recover after transient notice hides');
  // Completing pick_local_files (cancelled) clears busy status cleanly.
  reply(env, pickReq.id, { structuredContent: { cancelled: true, items: [] } });
  await flush();
  assert.equal(el('status-bar').classList.contains('show'), false);
});
