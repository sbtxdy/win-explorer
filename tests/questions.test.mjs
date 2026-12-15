import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  MAX_ANSWER_LEN,
  MAX_CARD_ATTACHMENTS,
  MAX_SESSION_PASTED_IMAGES,
  clearSessionPastedImages,
  createQuestionStore,
  createSessionPastedImagesTracker,
  formatAnswerMessage,
  getSessionPastedImages,
  inspectPastedImagesCache,
  normalizeQuestionCardInput,
  prunePastedImages,
  resolveFileList,
  resolveFileListWithMeta,
  trackSessionPastedImage,
  validateAndNormalizeAnswers,
} from '../server/questions.mjs';
import { QUESTION_TOOLS, handleSubmitQuestionAnswer } from '../server/tools/question-tools.mjs';
import { resetRemoteProbeState, samePath } from '../server/paths.mjs';
import { useTempDir } from './helpers/fixtures.mjs';

test('normalizeQuestionCardInput infers types, tolerates LLM quirks, and avoids auto-id/value collisions', async (t) => {
  const dir = useTempDir(t);
  const sub = path.join(dir, 'docs');
  fs.mkdirSync(sub);
  const specFile = path.join(sub, 'spec.md');
  fs.writeFileSync(specFile, '# spec', 'utf8');

  const res = await normalizeQuestionCardInput({
    title: '确认实现方向',
    subtitle: '请先看 spec.md 再决定',
    baseDir: dir,
    files: [{ path: 'docs/spec.md', note: '设计说明' }],
    questions: [
      {
        id: '1', // invalid leading digit -> must avoid colliding with explicit q1 below
        prompt: '采用哪个方案？',
        options: [
          { value: 'o2', label: '方案 A', hint: '改动小' },
          '方案 B', // auto value must not collide with explicit o2
        ],
        recommended: '方案 A',
      },
      {
        id: 'q1',
        prompt: '需要哪些附加能力？',
        type: 'multi',
        options: ['批量复制', '剪贴板粘贴', '快捷键'],
        recommended: ['o1', '剪贴板粘贴'],
      },
      {
        prompt: '还有什么补充想法？',
        type: 'text',
        recommended: '默认回答',
        options: [], // empty array emitted by LLMs must be tolerated cleanly
        optional: true,
      },
    ],
  });

  assert.equal(res.ok, true);
  assert.equal(res.card.limits.maxAnswerLen, MAX_ANSWER_LEN);
  assert.equal(res.card.questions.length, 3);
  assert.notEqual(res.card.questions[0].id, res.card.questions[1].id);
  assert.equal(res.card.questions[0].type, 'single');
  assert.equal(res.card.questions[0].recommended, 'o2');
  assert.notEqual(res.card.questions[0].options[0].value, res.card.questions[0].options[1].value);
  assert.deepEqual(res.card.questions[1].recommended, ['o1', 'o2']);
  assert.equal(res.card.questions[2].type, 'text');
  assert.equal(res.card.questions[2].recommended, '默认回答');
  assert.equal(res.card.files.length, 1);
  assert.equal(samePath(res.card.files[0].path, specFile), true);
  assert.equal(res.card.files[0].relativePath.replace(/\\/g, '/'), 'docs/spec.md');
  assert.equal(res.card.files[0].note, '设计说明');

  const bad = await normalizeQuestionCardInput({ title: '空问题', questions: [] });
  assert.equal(bad.ok, false);
  assert.ok(bad.issues.length > 0);
});

test('validateAndNormalizeAnswers and formatAnswerMessage handle custom text, pasted files, and required guards', async (t) => {
  const dir = useTempDir(t);
  const refA = path.join(dir, 'ref-a.png');
  const refB = path.join(dir, 'ref-b.md');
  fs.writeFileSync(refA, 'png', 'utf8');
  fs.writeFileSync(refB, '# md', 'utf8');

  const { card } = await normalizeQuestionCardInput({
    title: '需求澄清',
    questions: [
      {
        id: 'plan',
        prompt: '选哪个方案？',
        options: [
          { value: 'fast', label: '快速版' },
          { value: 'full', label: '完整版' },
        ],
      },
      {
        id: 'notes',
        prompt: '补充说明',
        type: 'text',
        optional: true,
      },
    ],
  });

  const missing = await validateAndNormalizeAnswers(card, {});
  assert.equal(missing.ok, false);
  assert.ok(missing.error.includes('必填问题'));

  const valid = await validateAndNormalizeAnswers(
    card,
    {
      plan: { selected: ['fast'], custom: '按我附的设计稿来', files: [refA] },
      notes: { text: '', files: [] },
    },
    [refB]
  );
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.answers.plan.selected, []);
  assert.equal(valid.answers.plan.custom, '按我附的设计稿来');
  assert.equal(valid.answers.plan.files.length, 1);
  assert.equal(valid.extraFiles.length, 1);

  // Single choice with preset selection and attached file (no custom text) preserves both.
  const withPresetAndFile = await validateAndNormalizeAnswers(card, {
    plan: { selected: ['fast'], custom: '', files: [refA] },
  });
  assert.equal(withPresetAndFile.ok, true);
  assert.deepEqual(withPresetAndFile.answers.plan.selected, ['fast']);
  assert.equal(withPresetAndFile.answers.plan.files.length, 1);

  const multiLine = formatAnswerMessage(card, { notes: { text: '第一行\r\n2. 第二行' } });
  assert.match(multiLine, /第一行\n     2\. 第二行/);

  const msg = formatAnswerMessage(card, valid.answers, valid.extraFiles);
  assert.ok(msg.includes('【回答 · 需求澄清】'));
  assert.ok(msg.includes('其他：按我附的设计稿来'));
  assert.ok(msg.includes(refA));
  assert.ok(msg.includes('📎 附带参考文件：'));
  assert.ok(msg.includes(refB));
  assert.ok(msg.includes('（跳过）'));

  // Long text (>1500 chars up to MAX_ANSWER_LEN) must stay intact; exceeding MAX_ANSWER_LEN must error rather than silently clip.
  assert.equal(MAX_CARD_ATTACHMENTS, 15);
  const longOkText = 'a'.repeat(2500);
  const maxOkText = 'b'.repeat(MAX_ANSWER_LEN);
  const tooLongText = 'c'.repeat(MAX_ANSWER_LEN + 1);

  const longValid = await validateAndNormalizeAnswers(card, {
    plan: { selected: [], custom: longOkText, files: [] },
    notes: { text: maxOkText, files: [] },
  });
  assert.equal(longValid.ok, true);
  assert.equal(longValid.answers.plan.custom.length, 2500);
  assert.equal(longValid.answers.notes.text.length, MAX_ANSWER_LEN);

  const textTooLong = await validateAndNormalizeAnswers(card, {
    plan: { selected: ['fast'] },
    notes: { text: tooLongText },
  });
  assert.equal(textTooLong.ok, false);
  assert.match(textTooLong.error, /过长/);
  assert.ok(textTooLong.error.includes(`${MAX_ANSWER_LEN + 1}/${MAX_ANSWER_LEN}`));

  const customTooLong = await validateAndNormalizeAnswers(card, {
    plan: { selected: [], custom: tooLongText },
  });
  assert.equal(customTooLong.ok, false);
  assert.match(customTooLong.error, /自定义输入过长/);
});

test('createQuestionStore persists submissions and prunePastedImages protects referenced screenshots', async (t) => {
  const dir = useTempDir(t);
  const imgDir = path.join(dir, 'pasted-images');
  fs.mkdirSync(imgDir);
  const keptImg = path.join(imgDir, 'clipboard-20260101-000001-keep01.png');
  const staleImg = path.join(imgDir, 'clipboard-20260101-000002-old002.png');
  const freshImg = path.join(imgDir, 'clipboard-20261125-120000-new003.png');
  const unrelatedFile = path.join(imgDir, 'notes.txt');
  for (const p of [keptImg, staleImg, freshImg, unrelatedFile]) {
    fs.writeFileSync(p, 'data', 'utf8');
  }
  const oldTime = new Date(Date.now() - 30 * 24 * 3600 * 1000);
  fs.utimesSync(keptImg, oldTime, oldTime);
  fs.utimesSync(staleImg, oldTime, oldTime);

  const storeFile = path.join(dir, 'question-answers.json');
  const store1 = createQuestionStore(storeFile);
  const { card } = await normalizeQuestionCardInput({
    cardId: 'qcard_test_01',
    title: '测试卡',
    questions: [{ prompt: '输入内容' }],
  });

  store1.saveCard(card);
  assert.equal(store1.getRecord('qcard_test_01').submission, null);
  assert.equal('clearDraft' in store1, false);

  store1.saveSubmission('qcard_test_01', card, {
    answers: { q1: { text: '好的', files: [{ path: keptImg, name: path.basename(keptImg) }] } },
    extraFiles: [],
    formattedText: '【回答 · 测试卡】\n1. 输入内容\n   → 好的',
    deliveredVia: 'send',
    submittedAt: Date.now(),
  });

  const store2 = createQuestionStore(storeFile);
  const reloaded = store2.getRecord('qcard_test_01');
  assert.ok(reloaded);
  assert.equal(reloaded.submission.answers.q1.text, '好的');

  const pruneRes = prunePastedImages(imgDir, {
    maxFiles: 2,
    maxAgeMs: 14 * 24 * 3600 * 1000,
    keepPaths: store2.getReferencedFilePaths(),
  });
  assert.equal(pruneRes.removed, 1);
  assert.equal(fs.existsSync(keptImg), true, 'Referenced screenshot must never be pruned');
  assert.equal(fs.existsSync(staleImg), false, 'Unreferenced expired screenshot must be pruned');
  assert.equal(fs.existsSync(freshImg), true, 'Recent screenshot within cap must remain');
  assert.equal(fs.existsSync(unrelatedFile), true, 'Non-clipboard files must not be touched');
});

test('normalizeQuestionCardInput strips line suffixes on missing/offline files and avoids double remote timeout', async (t) => {
  const dir = useTempDir(t);
  const drives = [
    { letter: 'C', path: 'C:\\', driveType: 'fixed' },
    { letter: 'Z', path: 'Z:\\', driveType: 'network' },
  ];
  const remoteProbes = [];
  const origAsyncLstat = fs.promises.lstat;
  t.mock.method(fs.promises, 'lstat', (target, ...rest) => {
    const s = String(target);
    if (s.toUpperCase().startsWith('Z:')) {
      remoteProbes.push(s);
      return new Promise(() => {});
    }
    return origAsyncLstat(target, ...rest);
  });

  const missingSpec = path.join(dir, 'nonexistent', 'spec.md#L10-L20');
  const missingTs = path.join(dir, 'nonexistent', 'app.ts:15');
  const started = Date.now();
  const res = await normalizeQuestionCardInput(
    {
      title: '行号后缀与离线远端测试',
      files: [
        { path: missingSpec, note: '缺失说明' },
        { path: missingTs },
        { path: 'Z:\\offline\\ref.md#L5', note: '离线文档' },
      ],
      questions: [{ prompt: '确认？', type: 'text' }],
    },
    { knownDrives: drives, remoteTimeoutMs: 40 }
  );

  assert.equal(res.ok, true);
  assert.equal(res.card.files.length, 3);
  assert.equal(res.card.files[0].name, 'spec.md');
  assert.equal(res.card.files[0].ext, '.md');
  assert.equal(res.card.files[0].location, 'L10-L20');
  assert.equal(res.card.files[0].exists, false);
  assert.equal(res.card.files[1].name, 'app.ts');
  assert.equal(res.card.files[1].ext, '.ts');
  assert.equal(res.card.files[1].location, 'L15');
  assert.equal(res.card.files[1].exists, false);
  assert.equal(res.card.files[2].name, 'ref.md');
  assert.equal(res.card.files[2].ext, '.md');
  assert.equal(res.card.files[2].location, 'L5');
  assert.equal(res.card.files[2].path, 'Z:\\offline\\ref.md');
  assert.equal(res.card.files[2].exists, false);
  assert.equal(res.card.files[2].parentExists, false);
  assert.equal(
    remoteProbes.length,
    1,
    'timed-out remote path with #L suffix must not trigger a second inspectFilePathAsync probe'
  );
  assert.ok(Date.now() - started < 1000);
});

test('resolveFileList lexically deduplicates and stops probing once maxLen unique items are reached', async (t) => {
  const dir = useTempDir(t);
  const localPaths = [];
  for (let i = 0; i < 4; i += 1) {
    const p = path.join(dir, `f${i}.txt`);
    fs.writeFileSync(p, `file-${i}`, 'utf8');
    localPaths.push(p);
  }

  const probedPaths = [];
  const origAsyncLstat = fs.promises.lstat;
  t.mock.method(fs.promises, 'lstat', (target, ...rest) => {
    const s = String(target);
    probedPaths.push(s);
    if (s.toUpperCase().startsWith('Z:')) {
      return new Promise(() => {});
    }
    return origAsyncLstat(target, ...rest);
  });

  // Include duplicate casing before cap + unreachable Z: network paths after cap.
  const rawList = [
    localPaths[0],
    localPaths[0].toUpperCase(),
    localPaths[1],
    localPaths[2],
    'Z:\\unreachable\\overflow-1.txt',
    'Z:\\unreachable\\overflow-2.txt',
    localPaths[3],
  ];
  const drives = [
    { letter: 'C', path: 'C:\\', driveType: 'fixed' },
    { letter: 'Z', path: 'Z:\\', driveType: 'network' },
  ];

  const out = await resolveFileList(rawList, {
    maxLen: 3,
    knownDrives: drives,
    remoteTimeoutMs: 1000,
    literalOnly: true,
  });
  assert.equal(out.length, 3);
  assert.deepEqual(
    out.map((it) => it.name),
    ['f0.txt', 'f1.txt', 'f2.txt']
  );
  assert.equal(
    probedPaths.some((p) => p.toUpperCase().startsWith('Z:')),
    false,
    'paths beyond maxLen must never be probed'
  );
  assert.equal(probedPaths.length, 3, 'duplicate paths must not be probed twice');

  probedPaths.length = 0;
  const withMeta = await resolveFileListWithMeta(
    [...rawList, 'Z:\\unreachable\\overflow-1.txt'],
    {
      maxLen: 3,
      knownDrives: drives,
      remoteTimeoutMs: 1000,
      literalOnly: true,
    }
  );
  assert.equal(withMeta.items.length, 3);
  assert.equal(withMeta.truncated, true);
  assert.equal(withMeta.omittedCount, 3, 'duplicate overflow paths should be lexically deduplicated');
  assert.equal(
    probedPaths.some((p) => p.toUpperCase().startsWith('Z:')),
    false,
    'overflow count must stay strictly lexical without probing remote paths'
  );

  const exactFit = await resolveFileListWithMeta(
    [localPaths[0], localPaths[0].toUpperCase(), localPaths[1], localPaths[2]],
    { maxLen: 3, literalOnly: true }
  );
  assert.equal(exactFit.items.length, 3);
  assert.equal(exactFit.truncated, false);
  assert.equal(exactFit.omittedCount, 0);
});

test('createQuestionStore guards prototype keys via Object.hasOwn and deduplicates corrupted order arrays', (t) => {
  const dir = useTempDir(t);
  const storeFile = path.join(dir, 'question-answers.json');
  fs.writeFileSync(
    storeFile,
    JSON.stringify({
      order: ['toString', 'constructor', 'card-a', 'card-b', 'card-a', 'missing-card'],
      cards: {
        'card-a': { card: { cardId: 'card-a', title: 'A', questions: [] }, submission: null, updatedAt: 1 },
        'card-b': { card: { cardId: 'card-b', title: 'B', questions: [] }, submission: null, updatedAt: 2 },
      },
    }),
    'utf8'
  );
  const store = createQuestionStore(storeFile);
  assert.equal(store.getRecord('toString'), null);
  assert.equal(store.getRecord('constructor'), null);
  assert.equal(store.getRecord('__proto__'), null);
  assert.equal(store.getRecord('card-a')?.card.title, 'A');
  assert.equal(store.getRecord('card-b')?.card.title, 'B');

  // Trigger write-back and verify persisted order is deduplicated (keeping last occurrence order: card-b then card-a).
  store.saveCard({ cardId: 'card-c', title: 'C', questions: [] }, { filesTruncated: true, filesOmittedCount: 2 });
  const raw = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
  assert.deepEqual(raw.order, ['card-b', 'card-a', 'card-c']);
  assert.equal(raw.cards['card-c'].filesTruncated, true);
  assert.equal(raw.cards['card-c'].filesOmittedCount, 2);
});

test('normalizeQuestionCardInput merges option-level recommended flags, passes file line locations, and exposes maxAnswerLen', async (t) => {
  const dir = useTempDir(t);
  const aFile = path.join(dir, 'a.js');
  const bFile = path.join(dir, 'b.js');
  fs.writeFileSync(aFile, 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(bFile, 'export const b = 2;\n', 'utf8');

  const res = await normalizeQuestionCardInput({
    title: '多推荐项与行号透传',
    baseDir: dir,
    files: [
      { path: 'a.js', line: 12, note: '入口' },
      { path: 'b.js#L20-L35', line: 99, note: '范围优先' },
      { path: 'a.js', line: 0 }, // duplicate path, invalid line
    ],
    questions: [
      {
        id: 'multiOptOnly',
        prompt: '多选仅选项级推荐',
        type: 'multi',
        options: [
          { value: 'm1', label: 'M1', recommended: true },
          { value: 'm2', label: 'M2', recommended: false },
          { value: 'm3', label: 'M3', recommended: true },
          { value: 'm4', label: 'M4', recommended: 'true' },
        ],
      },
      {
        id: 'multiMerged',
        prompt: '多选题级与选项级合并去重',
        type: 'multi',
        recommended: 'x1',
        options: [
          { value: 'x1', label: 'X1', recommended: true },
          { value: 'x2', label: 'X2' },
          { value: 'x3', label: 'X3', recommended: true },
        ],
      },
      {
        id: 'singleOptOnly',
        prompt: '单选选项级推荐',
        type: 'single',
        options: [
          { value: 's1', label: 'S1' },
          { value: 's2', label: 'S2', recommended: true },
          { value: 's3', label: 'S3', recommended: true },
        ],
      },
      {
        id: 'singleCompat',
        prompt: '单选题级优先兼容',
        type: 'single',
        recommended: 'S1',
        options: [
          { value: 's1', label: 'S1' },
          { value: 's2', label: 'S2', recommended: true },
        ],
      },
    ],
  });

  assert.equal(res.ok, true);
  assert.equal(res.card.limits.maxAnswerLen, MAX_ANSWER_LEN);
  assert.deepEqual(res.card.questions[0].recommended, ['m1', 'm3']);
  assert.deepEqual(res.card.questions[1].recommended, ['x1', 'x3']);
  assert.equal(res.card.questions[2].recommended, 's2');
  assert.equal(res.card.questions[3].recommended, 's1');
  assert.equal('recommended' in res.card.questions[0].options[0], false);

  assert.equal(res.card.files.length, 2);
  assert.equal(res.card.files[0].location, 'L12');
  assert.equal(res.card.files[0].note, '入口');
  assert.equal(res.card.files[1].location, 'L20-L35');
  assert.equal(res.card.files[1].note, '范围优先');
});

test('validateAndNormalizeAnswers clears files when allowCustom is false while preserving preset+files when allowed', async (t) => {
  const dir = useTempDir(t);
  const attach = path.join(dir, 'shot.png');
  fs.writeFileSync(attach, 'png', 'utf8');

  const { card } = await normalizeQuestionCardInput({
    title: '禁用自定义边界测试',
    questions: [
      {
        id: 'strict',
        prompt: '必选且禁止自定义',
        type: 'single',
        allowCustom: false,
        options: [
          { value: 'a', label: '方案 A' },
          { value: 'b', label: '方案 B' },
        ],
      },
      {
        id: 'strictOpt',
        prompt: '选填且禁止自定义',
        type: 'multi',
        optional: true,
        allowCustom: false,
        options: [
          { value: 'x', label: 'X' },
          { value: 'y', label: 'Y' },
        ],
      },
    ],
  });

  const onlyFile = await validateAndNormalizeAnswers(card, {
    strict: { selected: [], custom: '试图绕过', files: [attach] },
  });
  assert.equal(onlyFile.ok, false);
  assert.match(onlyFile.error, /必填问题/);

  const withSelectedAndFile = await validateAndNormalizeAnswers(card, {
    strict: { selected: ['a'], custom: '试图绕过', files: [attach] },
    strictOpt: { selected: [], custom: '试图绕过', files: [attach] },
  });
  assert.equal(withSelectedAndFile.ok, true);
  assert.deepEqual(withSelectedAndFile.answers.strict, { selected: ['a'], custom: '', files: [] });
  assert.equal(withSelectedAndFile.answers.strictOpt, undefined);
});

test('ask_card schema exposes option recommended & file line, and pick_local_files forwards AbortSignal', async () => {
  const askCardTool = QUESTION_TOOLS.find((t) => t.schema.name === 'ask_card');
  assert.ok(askCardTool);
  const optProps = askCardTool.schema.inputSchema.properties.questions.items.properties.options.items.properties;
  assert.equal(optProps.recommended?.type, 'boolean');
  const fileProps = askCardTool.schema.inputSchema.properties.files.items.properties;
  assert.equal(fileProps.line?.type, 'integer');

  const pickTool = QUESTION_TOOLS.find((t) => t.schema.name === 'pick_local_files');
  assert.ok(pickTool);
  const ac = new AbortController();
  let receivedOpts = null;
  const res = await pickTool.handler(
    { multiple: false },
    {
      signal: ac.signal,
      shell: {
        pickLocalFiles: async (opts) => {
          receivedOpts = opts;
          return { cancelled: true, paths: [] };
        },
      },
    }
  );
  assert.equal(receivedOpts.multiple, false);
  assert.strictEqual(receivedOpts.signal, ac.signal);
  assert.equal(res.structuredContent.cancelled, true);

  // If aborted while pickLocalFiles resolves with paths, treat as cancelled cleanly.
  const ac2 = new AbortController();
  const abortedRes = await pickTool.handler(
    { multiple: true },
    {
      signal: ac2.signal,
      shell: {
        pickLocalFiles: async (opts) => {
          assert.strictEqual(opts.signal, ac2.signal);
          ac2.abort();
          return { cancelled: false, paths: ['C:\\fake\\file.txt'] };
        },
      },
    }
  );
  assert.equal(abortedRes.structuredContent.cancelled, true);
  assert.deepEqual(abortedRes.structuredContent.items, []);
});

test('normalizeQuestionCardInput normalizes omitted title, type/prompt/option aliases, and mixed file object forms', async (t) => {
  t.after(() => resetRemoteProbeState());
  const dir = useTempDir(t);
  const fileA = path.join(dir, 'a.md');
  const fileB = path.join(dir, 'b.ts');
  const fileC = path.join(dir, 'c.js');
  const fileD = path.join(dir, 'd.txt');
  fs.writeFileSync(fileA, '# a\n', 'utf8');
  fs.writeFileSync(fileB, 'export const b = 1;\n', 'utf8');
  fs.writeFileSync(fileC, 'export const c = 2;\n', 'utf8');
  fs.writeFileSync(fileD, 'hello\n', 'utf8');

  // 1) Omitted or blank title falls back to '方案确认'.
  const noTitleRes = await normalizeQuestionCardInput({
    questions: [{ prompt: '确认继续？', type: 'text' }],
  });
  assert.equal(noTitleRes.ok, true);
  assert.equal(noTitleRes.card.title, '方案确认');

  const blankTitleRes = await normalizeQuestionCardInput({
    title: '   ',
    questions: [{ prompt: '确认继续？', type: 'text' }],
  });
  assert.equal(blankTitleRes.ok, true);
  assert.equal(blankTitleRes.card.title, '方案确认');

  // 2) Full type alias matrix (single / multi / text) + case/whitespace tolerance + unknown type guard.
  const typeAliases = [
    ['radio', 'single'],
    ['select', 'single'],
    ['single_select', 'single'],
    ['single-select', 'single'],
    ['choice', 'single'],
    ['  Single-Select  ', 'single'],
    ['checkbox', 'multi'],
    ['multiple', 'multi'],
    ['multi_select', 'multi'],
    ['multi-select', 'multi'],
    ['multiselect', 'multi'],
    ['textarea', 'text'],
    ['input', 'text'],
    ['string', 'text'],
    ['free_text', 'text'],
    ['free-text', 'text'],
  ];
  for (const [rawType, expectedType] of typeAliases) {
    const q = {
      prompt: `题型测试 ${rawType}`,
      type: rawType,
      ...(expectedType === 'text' ? {} : { options: ['选项一', '选项二'] }),
    };
    const res = await normalizeQuestionCardInput({ questions: [q] });
    assert.equal(res.ok, true, `type alias "${rawType}" should normalize to "${expectedType}"`);
    assert.equal(res.card.title, '方案确认');
    assert.equal(res.card.questions[0].type, expectedType);
  }

  const badType = await normalizeQuestionCardInput({
    questions: [{ prompt: '未知类型', type: 'boolean' }],
  });
  assert.equal(badType.ok, false);

  // 3) Question prompt aliases (question/title/text), option label/hint aliases (text/title/name, description/desc), and mixed files.
  const aliasRes = await normalizeQuestionCardInput({
    baseDir: dir,
    files: [
      'a.md',
      { file: 'b.ts', line: 12, note: '来自 file 字段' },
      { filePath: 'c.js', line: 34, note: '来自 filePath 字段' },
      { file: 'd.txt#L5-L9', line: 99, note: '行号后缀优先' },
    ],
    questions: [
      {
        question: '来自 question 题干',
        type: 'radio',
        recommended: '文本选项',
        options: [
          { text: '文本选项', description: '来自 description' },
          { title: '标题选项', desc: '来自 desc' },
          { name: '名称选项', hint: '来自 hint' },
          { label: '标准标签', text: '低优先级文本', hint: '标准提示', description: '低优先级说明' },
        ],
      },
      {
        title: '来自 title 题干',
        type: 'multi_select',
        options: [
          { name: '能力一', desc: '说明一' },
          { text: '能力二', description: '说明二' },
        ],
      },
      {
        text: '来自 text 题干',
        type: 'free_text',
      },
      {
        prompt: '标准 prompt 题干',
        title: '不应覆盖 prompt',
        type: 'textarea',
      },
    ],
  });

  assert.equal(aliasRes.ok, true);
  assert.equal(aliasRes.card.title, '方案确认');
  assert.equal(aliasRes.card.questions.length, 4);

  const [q1, q2, q3, q4] = aliasRes.card.questions;
  assert.equal(q1.prompt, '来自 question 题干');
  assert.equal(q1.type, 'single');
  assert.equal(q1.recommended, 'o1');
  assert.deepEqual(
    q1.options.map((o) => [o.label, o.hint]),
    [
      ['文本选项', '来自 description'],
      ['标题选项', '来自 desc'],
      ['名称选项', '来自 hint'],
      ['标准标签', '标准提示'],
    ]
  );

  assert.equal(q2.prompt, '来自 title 题干');
  assert.equal(q2.type, 'multi');
  assert.deepEqual(
    q2.options.map((o) => [o.label, o.hint]),
    [
      ['能力一', '说明一'],
      ['能力二', '说明二'],
    ]
  );

  assert.equal(q3.prompt, '来自 text 题干');
  assert.equal(q3.type, 'text');
  assert.equal(q4.prompt, '标准 prompt 题干');
  assert.equal(q4.type, 'text');

  assert.equal(aliasRes.card.files.length, 4);
  assert.equal(samePath(aliasRes.card.files[0].path, fileA), true);
  assert.equal(aliasRes.card.files[0].location, null);
  assert.equal(aliasRes.card.files[0].note, null);
  assert.equal(samePath(aliasRes.card.files[1].path, fileB), true);
  assert.equal(aliasRes.card.files[1].location, 'L12');
  assert.equal(aliasRes.card.files[1].note, '来自 file 字段');
  assert.equal(samePath(aliasRes.card.files[2].path, fileC), true);
  assert.equal(aliasRes.card.files[2].location, 'L34');
  assert.equal(aliasRes.card.files[2].note, '来自 filePath 字段');
  assert.equal(samePath(aliasRes.card.files[3].path, fileD), true);
  assert.equal(aliasRes.card.files[3].location, 'L5-L9');
  assert.equal(aliasRes.card.files[3].note, '行号后缀优先');

  // 4) Remote mapped drive paths passed via { file } and { filePath } respect remoteTimeoutMs.
  resetRemoteProbeState();
  const drives = [
    { letter: 'C', path: 'C:\\', driveType: 'fixed' },
    { letter: 'Z', path: 'Z:\\', driveType: 'network' },
  ];
  const remoteProbes = [];
  const origAsyncLstat = fs.promises.lstat;
  t.mock.method(fs.promises, 'lstat', (target, ...rest) => {
    const s = String(target);
    if (s.toUpperCase().startsWith('Z:')) {
      remoteProbes.push(s);
      return new Promise(() => {});
    }
    return origAsyncLstat(target, ...rest);
  });

  const started = Date.now();
  const remoteRes = await normalizeQuestionCardInput(
    {
      files: [
        { file: 'Z:\\offline\\a.md#L3', note: '远端 file' },
        { filePath: 'Z:\\offline\\b.md', line: 8, note: '远端 filePath' },
      ],
      questions: [{ prompt: '远端文件确认', type: 'text' }],
    },
    { knownDrives: drives, remoteTimeoutMs: 40 }
  );
  assert.equal(remoteRes.ok, true);
  assert.equal(remoteRes.card.files.length, 2);
  assert.equal(remoteRes.card.files[0].path, 'Z:\\offline\\a.md');
  assert.equal(remoteRes.card.files[0].location, 'L3');
  assert.equal(remoteRes.card.files[0].note, '远端 file');
  assert.equal(remoteRes.card.files[0].exists, false);
  assert.equal(remoteRes.card.files[1].path, 'Z:\\offline\\b.md');
  assert.equal(remoteRes.card.files[1].location, 'L8');
  assert.equal(remoteRes.card.files[1].note, '远端 filePath');
  assert.equal(remoteRes.card.files[1].exists, false);
  assert.ok(remoteProbes.length >= 1);
  assert.ok(Date.now() - started < 1000);

  // Prototype-key question IDs must fall back to safe generated IDs, and answer/format lookups must ignore Object.prototype.
  const protoCard = await normalizeQuestionCardInput({
    questions: [
      { id: 'toString', prompt: '题1', type: 'text', optional: true },
      { id: 'constructor', prompt: '题2', type: 'text', optional: true },
      { id: '__proto__', prompt: '题3', type: 'text', optional: true },
    ],
  });
  assert.equal(protoCard.ok, true);
  assert.deepEqual(protoCard.card.questions.map((q) => q.id), ['q1', 'q2', 'q3']);

  const craftedCard = {
    cardId: 'qcard_proto_crafted',
    title: '原型守卫',
    questions: [
      { id: 'toString', prompt: '跳过题', type: 'text', optional: true },
      { id: '__proto__', prompt: '原型题', type: 'text', optional: true },
    ],
  };
  const craftedValidated = await validateAndNormalizeAnswers(craftedCard, {}, []);
  assert.equal(craftedValidated.ok, true);
  assert.equal(Object.hasOwn(craftedValidated.answers, 'toString'), false);
  assert.equal(Object.hasOwn(craftedValidated.answers, '__proto__'), false);
  const craftedFormatted = formatAnswerMessage(craftedCard, craftedValidated.answers, craftedValidated.extraFiles);
  assert.match(craftedFormatted, /1\. 跳过题\n\s+→ （跳过）/);
  assert.equal(craftedFormatted.includes('仅附带文件'), false);

  // Array inputs passed as top-level args or question entries report clear object errors.
  const topArray = await normalizeQuestionCardInput([]);
  assert.equal(topArray.ok, false);
  assert.match(topArray.issues[0], /参数必须是对象/);
  const itemArray = await normalizeQuestionCardInput({ questions: [['not-an-object']] });
  assert.equal(itemArray.ok, false);
  assert.match(itemArray.issues[0], /问题条目必须是对象/);
});

test('normalizeQuestionCardInput allows up to 8 questions and 12 options, rejects 9/13, and clips display text with ellipsis', async () => {
  const makeOptions = (n) => Array.from({ length: n }, (_, i) => ({ value: `opt_${i + 1}`, label: `选项 ${i + 1}` }));
  const makeQuestions = (n, optCount = 2) =>
    Array.from({ length: n }, (_, i) => ({
      prompt: `问题 ${i + 1}`,
      type: i === 0 ? 'single' : 'text',
      ...(i === 0 ? { options: makeOptions(optCount) } : {}),
    }));

  // 8 questions & 12 options pass.
  const okMax = await normalizeQuestionCardInput({
    title: '上限边界测试',
    questions: makeQuestions(8, 12),
  });
  assert.equal(okMax.ok, true);
  assert.equal(okMax.card.questions.length, 8);
  assert.deepEqual(okMax.card.questions.map((q) => q.id), ['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7', 'q8']);
  assert.equal(okMax.card.questions[0].options.length, 12);

  // 9 questions rejected.
  const tooManyQuestions = await normalizeQuestionCardInput({
    questions: makeQuestions(9, 2),
  });
  assert.equal(tooManyQuestions.ok, false);
  assert.match(tooManyQuestions.issues[0], /1-8/);

  // 13 options rejected.
  const tooManyOptions = await normalizeQuestionCardInput({
    questions: makeQuestions(1, 13),
  });
  assert.equal(tooManyOptions.ok, false);
  assert.match(tooManyOptions.issues[0], /2-12/);

  // Exact boundary (subtitle 600, hint 320) stays intact without ellipsis.
  const exactSub = 's'.repeat(600);
  const exactHint = 'h'.repeat(320);
  const exactRes = await normalizeQuestionCardInput({
    subtitle: exactSub,
    questions: [
      {
        prompt: '边界校验',
        options: [
          { value: 'a', label: 'A', hint: exactHint },
          { value: 'b', label: 'B' },
        ],
      },
    ],
  });
  assert.equal(exactRes.ok, true);
  assert.equal(exactRes.card.subtitle, exactSub);
  assert.equal(exactRes.card.subtitle.length, 600);
  assert.equal(exactRes.card.questions[0].options[0].hint, exactHint);
  assert.equal(exactRes.card.questions[0].options[0].hint.length, 320);

  // Exceeding limits clips display text to maxLen - 1 + '…', while identifiers (value/cardId) never get '…'.
  const longLabel = 'L'.repeat(110);
  const clippedRes = await normalizeQuestionCardInput({
    cardId: 'c'.repeat(70),
    title: 'T'.repeat(130),
    subtitle: 'S'.repeat(650),
    questions: [
      {
        prompt: 'P'.repeat(310),
        recommended: longLabel,
        options: [
          { value: 'v'.repeat(70), label: longLabel, hint: 'H'.repeat(350) },
          { value: 'b', label: '备选' },
        ],
      },
    ],
  });
  assert.equal(clippedRes.ok, true);
  assert.equal(clippedRes.card.cardId, 'c'.repeat(64));
  assert.equal(clippedRes.card.cardId.includes('…'), false);
  assert.equal(clippedRes.card.title, `${'T'.repeat(119)}…`);
  assert.equal(clippedRes.card.title.length, 120);
  assert.equal(clippedRes.card.subtitle, `${'S'.repeat(599)}…`);
  assert.equal(clippedRes.card.subtitle.length, 600);
  assert.equal(clippedRes.card.questions[0].prompt, `${'P'.repeat(299)}…`);
  assert.equal(clippedRes.card.questions[0].prompt.length, 300);
  assert.equal(clippedRes.card.questions[0].options[0].value, 'v'.repeat(60));
  assert.equal(clippedRes.card.questions[0].options[0].value.includes('…'), false);
  assert.equal(clippedRes.card.questions[0].options[0].label, `${'L'.repeat(99)}…`);
  assert.equal(clippedRes.card.questions[0].options[0].hint, `${'H'.repeat(319)}…`);
  assert.equal(clippedRes.card.questions[0].options[0].hint.length, 320);
  assert.equal(clippedRes.card.questions[0].recommended, 'v'.repeat(60));
});

test('createQuestionStore preserves <=500 old records and prioritizes evicting >7d unanswered orphans above 500', (t) => {
  const dir = useTempDir(t);
  const now = Date.now();
  const tenDaysAgo = now - 10 * 24 * 60 * 60 * 1000;
  const oneHourAgo = now - 60 * 60 * 1000;

  // 1) <= 500 cards (including old unanswered orphans) must NEVER be evicted early.
  const exactCapFile = path.join(dir, 'exact-500.json');
  const exactOrder = [];
  const exactCards = {};
  for (let i = 0; i < 500; i += 1) {
    const id = `c_${i}`;
    exactOrder.push(id);
    exactCards[id] = {
      card: { cardId: id, title: `Card ${i}`, questions: [] },
      submission: null,
      updatedAt: i < 100 ? tenDaysAgo : oneHourAgo,
    };
  }
  fs.writeFileSync(exactCapFile, JSON.stringify({ order: exactOrder, cards: exactCards }), 'utf8');
  const exactStore = createQuestionStore(exactCapFile);
  assert.ok(exactStore.getRecord('c_0'), 'old unanswered card must remain when total <= 500');
  assert.ok(exactStore.getRecord('c_499'));

  // 2) > 500 cards (503 total): prioritize evicting >7d unanswered orphans (without draft), keeping answered & drafted cards.
  const overCapFile = path.join(dir, 'over-500.json');
  const overOrder = [];
  const overCards = {};
  const addRec = (id, rec) => {
    overOrder.push(id);
    overCards[id] = { card: { cardId: id, title: id, questions: [] }, ...rec };
  };
  addRec('answered-old', { submission: { formattedText: 'ok', deliveredVia: 'message', submittedAt: tenDaysAgo }, updatedAt: tenDaysAgo });
  addRec('draft-old', { submission: null, draft: { answers: {}, extraFiles: [], updatedAt: tenDaysAgo }, updatedAt: tenDaysAgo });
  for (let i = 0; i < 4; i += 1) {
    addRec(`orphan-old-${i}`, { submission: null, updatedAt: tenDaysAgo + i });
  }
  for (let i = 0; i < 497; i += 1) {
    addRec(`recent-${i}`, { submission: null, updatedAt: oneHourAgo + i });
  }
  assert.equal(overOrder.length, 503);
  fs.writeFileSync(overCapFile, JSON.stringify({ order: overOrder, cards: overCards }), 'utf8');
  const overStore = createQuestionStore(overCapFile);

  assert.ok(overStore.getRecord('answered-old'), 'old answered card must be preserved over >7d orphans');
  assert.ok(overStore.getRecord('draft-old'), 'old drafted card must be preserved over >7d orphans');
  assert.equal(overStore.getRecord('orphan-old-0'), null, 'oldest >7d orphan must be evicted first');
  assert.equal(overStore.getRecord('orphan-old-1'), null, 'second oldest >7d orphan must be evicted');
  assert.equal(overStore.getRecord('orphan-old-2'), null, 'third oldest >7d orphan must be evicted');
  assert.ok(overStore.getRecord('orphan-old-3'), 'fourth orphan must stay once count drops back to 500');
  assert.ok(overStore.getRecord('recent-0'));
  assert.ok(overStore.getRecord('recent-496'));

  // 3) > 500 cards with fewer orphans than overflow falls back to dropping oldest remaining records.
  const fallbackFile = path.join(dir, 'fallback-500.json');
  const fbOrder = [];
  const fbCards = {};
  for (let i = 0; i < 503; i += 1) {
    const id = i === 5 ? 'only-orphan' : `kept-${i}`;
    fbOrder.push(id);
    fbCards[id] = {
      card: { cardId: id, title: id, questions: [] },
      submission: i === 5 ? null : { formattedText: 'ok', deliveredVia: 'message', submittedAt: oneHourAgo },
      updatedAt: i === 5 ? tenDaysAgo : oneHourAgo + i,
    };
  }
  fs.writeFileSync(fallbackFile, JSON.stringify({ order: fbOrder, cards: fbCards }), 'utf8');
  const fbStore = createQuestionStore(fallbackFile);
  assert.equal(fbStore.getRecord('only-orphan'), null, 'single >7d orphan is evicted first');
  assert.equal(fbStore.getRecord('kept-0'), null, 'oldest remaining card trimmed when still > 500');
  assert.equal(fbStore.getRecord('kept-1'), null, 'second oldest remaining card trimmed to reach 500');
  assert.ok(fbStore.getRecord('kept-2'), '500th newest card remains');
  assert.ok(fbStore.getRecord('kept-502'));
});

test('formatAnswerMessage handles isResubmit header, changedIds tags, and fenced code blocks without breaking plain multiline indent', async () => {
  const { card } = await normalizeQuestionCardInput({
    title: '架构评审',
    questions: [
      {
        id: 'q1',
        prompt: '采用哪种存储？',
        type: 'single',
        options: [
          { value: 'a', label: 'SQLite' },
          { value: 'b', label: 'JSON' },
        ],
      },
      {
        id: 'q2',
        prompt: '贴出示例配置',
        type: 'text',
      },
      {
        id: 'q3',
        prompt: '补充说明',
        type: 'text',
        optional: true,
      },
    ],
  });

  // 1) Fenced code blocks (``` and ~~~) emit `   →\n` followed verbatim without 5-space leading indent.
  const fencedText = '请参考这段代码：\r\n```js\r\nconst x = 1;\r\nconsole.log(x);\r\n```';
  const tildeCustom = '示例：\n~~~\nkey: val\n~~~';
  const fencedMsg = formatAnswerMessage(card, {
    q1: { selected: [], custom: tildeCustom, files: [] },
    q2: { text: fencedText, files: [] },
    q3: { text: '普通第一行\r\n2. 普通第二行', files: [] },
  });
  assert.ok(fencedMsg.startsWith('【回答 · 架构评审】\n'));
  assert.ok(fencedMsg.includes('1. 采用哪种存储？\n   →\n其他：示例：\n~~~\nkey: val\n~~~'));
  assert.ok(fencedMsg.includes('2. 贴出示例配置\n   →\n请参考这段代码：\n```js\nconst x = 1;\nconsole.log(x);\n```'));
  assert.equal(fencedMsg.includes('     ```js'), false, 'fenced code block must NOT receive 5-space CommonMark indent');
  assert.match(fencedMsg, /3\. 补充说明\n   → 普通第一行\n     2\. 普通第二行/, 'plain multiline text must preserve 5-space indent');

  // 2) isResubmit header & selective (已修改) markers.
  const resubmitMsg = formatAnswerMessage(
    card,
    {
      q1: { selected: ['a'], custom: '', files: [] },
      q2: { text: '已更新配置', files: [] },
    },
    [],
    { isResubmit: true, changedIds: new Set(['q2']) }
  );
  assert.ok(resubmitMsg.startsWith('【修改回答 · 架构评审】（请以本次更新为准）\n'));
  assert.ok(resubmitMsg.includes('1. 采用哪种存储？\n'), 'unchanged question must NOT have (已修改)');
  assert.equal(resubmitMsg.includes('1. 采用哪种存储？ (已修改)'), false);
  assert.ok(resubmitMsg.includes('2. 贴出示例配置 (已修改)\n'), 'changed question must include (已修改)');
  assert.ok(resubmitMsg.includes('3. 补充说明\n   → （跳过）'));
});

test('handleSubmitQuestionAnswer distinguishes failed-send retry from explicit isResubmit and diffs changed questions accurately', async (t) => {
  const dir = useTempDir(t);
  const fileA = path.join(dir, 'a.png');
  const fileB = path.join(dir, 'b.png');
  fs.writeFileSync(fileA, 'png-a', 'utf8');
  fs.writeFileSync(fileB, 'png-b', 'utf8');

  const submitTool = QUESTION_TOOLS.find((tool) => tool.schema.name === 'submit_question_answer');
  assert.ok(submitTool);
  assert.equal(submitTool.schema.inputSchema.properties.isResubmit?.type, 'boolean');

  const questionStore = createQuestionStore();
  const { card } = await normalizeQuestionCardInput({
    title: '重填判定测试',
    questions: [
      {
        id: 'q1',
        prompt: '第一题',
        type: 'single',
        options: [
          { value: 'a', label: '方案 A' },
          { value: 'b', label: '方案 B' },
        ],
      },
      {
        id: 'q2',
        prompt: '第二题',
        type: 'text',
      },
      {
        id: 'q3',
        prompt: '第三题',
        type: 'text',
        optional: true,
      },
    ],
  });
  questionStore.saveCard(card);

  // Even if caller passes isResubmit: true with no previous submission, treat as initial submit.
  const firstPrep = await handleSubmitQuestionAnswer(
    {
      cardId: card.cardId,
      phase: 'prepare',
      isResubmit: true,
      answers: {
        q1: { selected: ['a'], custom: '', files: [] },
        q2: { text: '初版文本', files: [fileA] },
      },
    },
    { questionStore }
  );
  assert.equal(firstPrep.isError, undefined);
  assert.ok(firstPrep.structuredContent.formattedText.startsWith('【回答 · 重填判定测试】\n'));
  assert.equal(firstPrep.structuredContent.formattedText.includes('(已修改)'), false);

  const firstId = firstPrep.structuredContent.submission.deliveryId;
  await handleSubmitQuestionAnswer(
    { cardId: card.cardId, phase: 'commit', deliveryId: firstId, deliveredVia: 'failed' },
    { questionStore }
  );

  // Failed-send retry: allowOverwrite: true, isResubmit: false -> MUST NOT produce resubmit header!
  const retryPrep = await handleSubmitQuestionAnswer(
    {
      cardId: card.cardId,
      phase: 'prepare',
      allowOverwrite: true,
      isResubmit: false,
      previousDeliveryId: firstId,
      answers: {
        q1: { selected: ['a'], custom: '', files: [] },
        q2: { text: '初版文本', files: [fileA] },
      },
    },
    { questionStore }
  );
  assert.equal(retryPrep.isError, undefined);
  assert.ok(retryPrep.structuredContent.formattedText.startsWith('【回答 · 重填判定测试】\n'));
  assert.equal(retryPrep.structuredContent.formattedText.includes('【修改回答'), false);
  assert.equal(retryPrep.structuredContent.formattedText.includes('(已修改)'), false);

  const retryId = retryPrep.structuredContent.submission.deliveryId;
  await handleSubmitQuestionAnswer(
    { cardId: card.cardId, phase: 'commit', deliveryId: retryId, deliveredVia: 'message' },
    { questionStore }
  );

  // True edit-resubmit: change q1 option and q2 attachment list; keep q3 skipped.
  const editPrep = await handleSubmitQuestionAnswer(
    {
      cardId: card.cardId,
      phase: 'prepare',
      allowOverwrite: true,
      isResubmit: true,
      previousDeliveryId: retryId,
      answers: {
        q1: { selected: ['b'], custom: '', files: [] },
        q2: { text: '初版文本', files: [fileA, fileB] },
      },
    },
    { questionStore }
  );
  assert.equal(editPrep.isError, undefined);
  const editText = editPrep.structuredContent.formattedText;
  assert.ok(editText.startsWith('【修改回答 · 重填判定测试】（请以本次更新为准）\n'));
  assert.ok(editText.includes('1. 第一题 (已修改)\n'));
  assert.ok(editText.includes('2. 第二题 (已修改)\n'));
  assert.ok(editText.includes('3. 第三题\n   → （跳过）'));
  assert.equal(editText.includes('3. 第三题 (已修改)'), false);

  const editId = editPrep.structuredContent.submission.deliveryId;
  await handleSubmitQuestionAnswer(
    { cardId: card.cardId, phase: 'commit', deliveryId: editId, deliveredVia: 'message' },
    { questionStore }
  );

  // Second edit-resubmit: only fill q3, leave q1 & q2 (same files with different casing) unchanged.
  const editPrep2 = await handleSubmitQuestionAnswer(
    {
      cardId: card.cardId,
      phase: 'prepare',
      allowOverwrite: true,
      isResubmit: true,
      previousDeliveryId: editId,
      answers: {
        q1: { selected: ['b'], custom: '', files: [] },
        q2: { text: '初版文本', files: [fileA.toUpperCase(), fileB] },
        q3: { text: '新增补充', files: [] },
      },
    },
    { questionStore }
  );
  const editText2 = editPrep2.structuredContent.formattedText;
  assert.ok(editText2.startsWith('【修改回答 · 重填判定测试】（请以本次更新为准）\n'));
  assert.equal(editText2.includes('1. 第一题 (已修改)'), false);
  assert.equal(editText2.includes('2. 第二题 (已修改)'), false);
  assert.ok(editText2.includes('3. 第三题 (已修改)\n'));

  // 3) Reordering files [fileB, fileA] or multi-select options must NOT falsely flag (已修改).
  const edit2Id = editPrep2.structuredContent.submission.deliveryId;
  await handleSubmitQuestionAnswer(
    { cardId: card.cardId, phase: 'commit', deliveryId: edit2Id, deliveredVia: 'failed' },
    { questionStore }
  );

  // 4) Retrying a FAILED resubmit (isResubmit: false) MUST preserve 【修改回答】 & (已修改) on q3.
  const retryFailedResubmit = await handleSubmitQuestionAnswer(
    {
      cardId: card.cardId,
      phase: 'prepare',
      allowOverwrite: true,
      isResubmit: false,
      previousDeliveryId: edit2Id,
      answers: {
        q1: { selected: ['b'], custom: '', files: [] },
        q2: { text: '初版文本', files: [fileB, fileA] },
        q3: { text: '新增补充', files: [] },
      },
    },
    { questionStore }
  );
  assert.equal(retryFailedResubmit.isError, undefined);
  const retryResubmitText = retryFailedResubmit.structuredContent.formattedText;
  assert.ok(retryResubmitText.startsWith('【修改回答 · 重填判定测试】（请以本次更新为准）\n'));
  assert.equal(retryResubmitText.includes('1. 第一题 (已修改)'), false);
  assert.equal(retryResubmitText.includes('2. 第二题 (已修改)'), false);
  assert.ok(retryResubmitText.includes('3. 第三题 (已修改)\n'));

  const retryResubmitId = retryFailedResubmit.structuredContent.submission.deliveryId;
  await handleSubmitQuestionAnswer(
    { cardId: card.cardId, phase: 'commit', deliveryId: retryResubmitId, deliveredVia: 'message' },
    { questionStore }
  );

  // 5) Reordering attachments alone on a fresh edit-resubmit must NOT flag q2 as modified.
  const reorderEdit = await handleSubmitQuestionAnswer(
    {
      cardId: card.cardId,
      phase: 'prepare',
      allowOverwrite: true,
      isResubmit: true,
      previousDeliveryId: retryResubmitId,
      answers: {
        q1: { selected: ['b'], custom: '', files: [] },
        q2: { text: '初版文本', files: [fileA, fileB] },
        q3: { text: '新增补充', files: [] },
      },
    },
    { questionStore }
  );
  assert.equal(reorderEdit.structuredContent.formattedText.includes('(已修改)'), false);
});

test('createSessionPastedImagesTracker enforces bounded FIFO eviction and normalized deduplication', (t) => {
  t.after(() => clearSessionPastedImages());

  assert.equal(MAX_SESSION_PASTED_IMAGES, 200);

  // Small tracker verifies exact FIFO eviction and case/slash normalization dedup.
  const small = createSessionPastedImagesTracker(3);
  assert.equal(small.track(''), false);
  assert.equal(small.track('   '), false);
  assert.equal(small.track(null), false);
  assert.equal(small.size, 0);

  assert.equal(small.track('C:/pasted/shot-1.png'), true);
  assert.equal(small.track('c:\\pasted\\SHOT-1.PNG'), true);
  assert.equal(small.size, 1, 'case/slash variants must deduplicate into one slot');
  assert.equal(small.has('C:\\PASTED\\shot-1.png'), true);

  small.track('C:\\pasted\\shot-2.png');
  small.track('C:\\pasted\\shot-3.png');
  assert.equal(small.size, 3);

  // Adding a 4th distinct path evicts shot-1 (FIFO oldest).
  small.track('C:\\pasted\\shot-4.png');
  assert.equal(small.size, 3);
  assert.equal(small.has('C:\\pasted\\shot-1.png'), false);
  assert.equal(small.has('C:\\pasted\\shot-2.png'), true);
  assert.equal(small.has('C:\\pasted\\shot-3.png'), true);
  assert.equal(small.has('C:\\pasted\\shot-4.png'), true);

  small.clear();
  assert.equal(small.size, 0);
  assert.deepEqual(small.getAll(), []);

  // Process-level default tracker caps strictly at 200 entries via FIFO eviction.
  clearSessionPastedImages();
  for (let i = 0; i < 205; i += 1) {
    trackSessionPastedImage(`C:\\pasted\\clipboard-${i}.png`);
  }
  const tracked = getSessionPastedImages();
  assert.equal(tracked.length, 200);
  assert.equal(tracked.includes('c:\\pasted\\clipboard-0.png'), false);
  assert.equal(tracked.includes('c:\\pasted\\clipboard-4.png'), false);
  assert.equal(tracked.includes('c:\\pasted\\clipboard-5.png'), true);
  assert.equal(tracked.includes('c:\\pasted\\clipboard-204.png'), true);
});

test('createQuestionStore loads legacy question-answers.json with editReferencePaths cleanly and save_question_draft omits editOnly', (t) => {
  const dir = useTempDir(t);
  const storeFile = path.join(dir, 'question-answers.json');
  fs.writeFileSync(
    storeFile,
    JSON.stringify({
      order: ['qcard_legacy_edit_refs'],
      editReferencePaths: { qcard_legacy_edit_refs: ['C:\\pasted\\clipboard-legacy-top.png'] },
      cards: {
        qcard_legacy_edit_refs: {
          card: {
            cardId: 'qcard_legacy_edit_refs',
            title: '历史兼容卡片',
            questions: [{ id: 'q1', prompt: '说明', type: 'text' }],
          },
          submission: {
            answers: { q1: { text: '历史已答', files: [] } },
            extraFiles: [],
            formattedText: '历史已答',
            deliveredVia: 'message',
            submittedAt: 1700000000000,
          },
          editReferencePaths: ['C:\\pasted\\clipboard-legacy-rec.png'],
          updatedAt: 1700000000000,
        },
      },
    }),
    'utf8'
  );

  const store = createQuestionStore(storeFile);
  assert.equal('setEditReferencePaths' in store, false);
  const rec = store.getRecord('qcard_legacy_edit_refs');
  assert.ok(rec);
  assert.equal(rec.card.title, '历史兼容卡片');
  assert.equal(rec.submission.answers.q1.text, '历史已答');
  assert.equal('editReferencePaths' in rec, false, 'legacy per-record editReferencePaths should be stripped cleanly');

  // Persist a new card and verify legacy editReferencePaths fields are omitted on disk.
  store.saveCard({ cardId: 'qcard_fresh_01', title: '新卡', questions: [] });
  const persisted = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
  assert.equal('editReferencePaths' in persisted, false);
  assert.equal('editReferencePaths' in persisted.cards.qcard_legacy_edit_refs, false);

  // save_question_draft schema no longer exposes redundant editOnly parameter.
  const draftTool = QUESTION_TOOLS.find((tool) => tool.schema.name === 'save_question_draft');
  assert.ok(draftTool);
  assert.equal('editOnly' in draftTool.schema.inputSchema.properties, false);
});

test('inspectPastedImagesCache and prunePastedImages include pasted-*.png alongside clipboard-*.png while protecting referenced/recent files (P2-2)', (t) => {
  const dir = useTempDir(t, 'win-explorer-pasted-cache-');
  const imgDir = path.join(dir, 'pasted-images');
  fs.mkdirSync(imgDir);

  const nowMs = Date.now();
  const oldTime = new Date(nowMs - 30 * 24 * 3600 * 1000);
  const recentTime = new Date(nowMs - 2 * 60 * 1000); // within 10m grace

  const clipKept = path.join(imgDir, 'clipboard-abcdef012345.png');
  const clipExpired = path.join(imgDir, 'clipboard-111111222222.png');
  const pastedKept = path.join(imgDir, 'pasted-20260101-120000.png');
  const pastedExpired = path.join(imgDir, 'pasted-20260101-120001-2.png');
  const pastedUpperExpired = path.join(imgDir, 'PASTED-20260101-120002.PNG');
  const pastedRecent = path.join(imgDir, 'pasted-20261215-160000.png');

  // Unrelated files & temp files must never be counted or deleted.
  const unrelatedTxt = path.join(imgDir, 'notes.txt');
  const unrelatedPng = path.join(imgDir, 'other.png');
  const noHyphenPng = path.join(imgDir, 'pasted.png');
  const tempFile = path.join(imgDir, '.win-explorer-12345678.png.tmp');

  fs.writeFileSync(clipKept, 'a'.repeat(100), 'utf8');
  fs.writeFileSync(clipExpired, 'b'.repeat(200), 'utf8');
  fs.writeFileSync(pastedKept, 'c'.repeat(300), 'utf8');
  fs.writeFileSync(pastedExpired, 'd'.repeat(400), 'utf8');
  fs.writeFileSync(pastedUpperExpired, 'e'.repeat(500), 'utf8');
  fs.writeFileSync(pastedRecent, 'f'.repeat(600), 'utf8');
  fs.writeFileSync(unrelatedTxt, 'txt', 'utf8');
  fs.writeFileSync(unrelatedPng, 'png', 'utf8');
  fs.writeFileSync(noHyphenPng, 'no-hyphen', 'utf8');
  fs.writeFileSync(tempFile, 'tmp', 'utf8');

  for (const p of [clipKept, clipExpired, pastedKept, pastedExpired, pastedUpperExpired]) {
    fs.utimesSync(p, oldTime, oldTime);
  }
  fs.utimesSync(pastedRecent, recentTime, recentTime);

  const keepPaths = [clipKept, pastedKept];
  const minAgeMs = 10 * 60 * 1000;

  // 1) inspectPastedImagesCache counts both clipboard-*.png and pasted-*.png accurately.
  const statsBefore = inspectPastedImagesCache(imgDir, { keepPaths, minAgeMs, nowMs });
  assert.equal(statsBefore.totalCount, 6);
  assert.equal(statsBefore.totalBytes, 100 + 200 + 300 + 400 + 500 + 600);
  assert.equal(statsBefore.unreferencedCount, 3);
  assert.equal(statsBefore.unreferencedBytes, 200 + 400 + 500);

  // 2) prunePastedImages deletes unreferenced expired clipboard-*.png & pasted-*.png, keeps referenced, recent, and unrelated files.
  const pruneRes = prunePastedImages(imgDir, {
    maxFiles: 10,
    maxAgeMs: 14 * 24 * 3600 * 1000,
    minAgeMs,
    keepPaths,
    nowMs,
  });
  assert.equal(pruneRes.removed, 3);
  assert.equal(pruneRes.kept, 3);
  assert.equal(pruneRes.freedBytes, 200 + 400 + 500);

  assert.equal(fs.existsSync(clipKept), true);
  assert.equal(fs.existsSync(pastedKept), true);
  assert.equal(fs.existsSync(pastedRecent), true);
  assert.equal(fs.existsSync(clipExpired), false);
  assert.equal(fs.existsSync(pastedExpired), false);
  assert.equal(fs.existsSync(pastedUpperExpired), false);

  assert.equal(fs.existsSync(unrelatedTxt), true);
  assert.equal(fs.existsSync(unrelatedPng), true);
  assert.equal(fs.existsSync(noHyphenPng), true);
  assert.equal(fs.existsSync(tempFile), true);

  // 3) Over-cap eviction (maxFiles: 1, maxAgeMs: 0) prunes unreferenced pasted-*.png even when not expired by age.
  const extraPasted1 = path.join(imgDir, 'pasted-20261215-150000.png');
  const extraPasted2 = path.join(imgDir, 'pasted-20261215-150001.png');
  fs.writeFileSync(extraPasted1, 'x'.repeat(50), 'utf8');
  fs.writeFileSync(extraPasted2, 'y'.repeat(60), 'utf8');
  const olderOk = new Date(nowMs - 20 * 60 * 1000);
  const newerOk = new Date(nowMs - 15 * 60 * 1000);
  fs.utimesSync(extraPasted1, olderOk, olderOk);
  fs.utimesSync(extraPasted2, newerOk, newerOk);

  const capRes = prunePastedImages(imgDir, {
    maxFiles: 0,
    maxAgeMs: 0,
    minAgeMs,
    keepPaths,
    nowMs,
  });
  assert.equal(capRes.removed, 2);
  assert.equal(capRes.freedBytes, 110);
  assert.equal(fs.existsSync(extraPasted1), false);
  assert.equal(fs.existsSync(extraPasted2), false);
  assert.equal(fs.existsSync(pastedKept), true);
  assert.equal(fs.existsSync(pastedRecent), true);

  const statsAfter = inspectPastedImagesCache(imgDir, { keepPaths, minAgeMs, nowMs });
  assert.equal(statsAfter.totalCount, 3);
  assert.equal(statsAfter.unreferencedCount, 0);
  assert.equal(statsAfter.unreferencedBytes, 0);
});
