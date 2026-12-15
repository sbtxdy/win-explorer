import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  MAX_ANSWER_LEN,
  MAX_CARD_ATTACHMENTS,
  createQuestionStore,
  formatAnswerMessage,
  normalizeQuestionCardInput,
  prunePastedImages,
  resolveFileList,
  resolveFileListWithMeta,
  validateAndNormalizeAnswers,
} from '../server/questions.mjs';
import { QUESTION_TOOLS } from '../server/tools/question-tools.mjs';
import { samePath } from '../server/paths.mjs';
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
