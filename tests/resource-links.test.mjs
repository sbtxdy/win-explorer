import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  attachFileResourceLinks,
  createResourceLinkStore,
  parseLocationLineRange,
} from '../server/resource-links.mjs';
import { useTempDir } from './helpers/fixtures.mjs';

test('parseLocationLineRange supports L/C/colon/bare line+col formats and rejects invalid anchors (P2-3)', () => {
  const validCases = [
    ['L10', { start: 10, end: 10 }],
    ['#L10', { start: 10, end: 10 }],
    ['  l10  ', { start: 10, end: 10 }],
    ['L10:5', { start: 10, end: 10 }],
    ['#L10:5', { start: 10, end: 10 }],
    ['L10C5', { start: 10, end: 10 }],
    ['#L10C5', { start: 10, end: 10 }],
    ['l10c5', { start: 10, end: 10 }],
    ['L10:0', { start: 10, end: 10 }],
    ['L10-L20', { start: 10, end: 20 }],
    ['L10-20', { start: 10, end: 20 }],
    ['L10:5-L20:8', { start: 10, end: 20 }],
    ['#L10:5-L20:8', { start: 10, end: 20 }],
    ['L10C5-L20C8', { start: 10, end: 20 }],
    ['L10C5-20C8', { start: 10, end: 20 }],
    ['L10:5-L20', { start: 10, end: 20 }],
    ['L10-L20:8', { start: 10, end: 20 }],
    ['L10:5-20:8', { start: 10, end: 20 }],
    ['10', { start: 10, end: 10 }],
    ['10:5', { start: 10, end: 10 }],
    ['10-20', { start: 10, end: 20 }],
    ['10:5-20:8', { start: 10, end: 20 }],
    ['10:5-L20:8', { start: 10, end: 20 }],
    ['L20-L10', { start: 20, end: 20 }],
  ];
  for (const [input, expected] of validCases) {
    assert.deepEqual(parseLocationLineRange(input), expected, `expected ${input} -> ${JSON.stringify(expected)}`);
  }

  const invalidCases = [
    null,
    undefined,
    123,
    '',
    '   ',
    'L0',
    '0',
    '0:5',
    'L0:5',
    'L10-L0',
    'L10:',
    'L10C',
    '10:',
    'L10-',
    'L-10',
    'L10:5:6',
    'L10-L20-L30',
    '10C5',
    '#10',
    '#heading-1',
    'foo',
    'C10',
    'L999999999999999999999999',
    'L10:999999999999999999999999',
    'L10-L999999999999999999999999',
  ];
  for (const bad of invalidCases) {
    assert.equal(parseLocationLineRange(bad), null, `expected invalid location ${JSON.stringify(bad)} -> null`);
  }
});

test('readDynamicResource slices column-suffixed locations (L10:5, L10C5, L10:5-L12:8, 10:5) without dumping whole file (P2-3)', async (t) => {
  const dir = useTempDir(t, 'win-explorer-rl-col-');
  const file = path.join(dir, 'sample.ts');
  const lines = Array.from({ length: 40 }, (_, i) => `export const v${i + 1} = ${i + 1};`);
  fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');

  const store = createResourceLinkStore();
  for (const [loc, expectedMarked] of [
    ['L10:5', ['> 10: export const v10 = 10;']],
    ['#L10C5', ['> 10: export const v10 = 10;']],
    ['10:5', ['> 10: export const v10 = 10;']],
    ['L10:5-L12:8', ['> 10: export const v10 = 10;', '> 11: export const v11 = 11;', '> 12: export const v12 = 12;']],
    ['L10C5-L12C8', ['> 10: export const v10 = 10;', '> 12: export const v12 = 12;']],
  ]) {
    const link = store.registerFile({ path: file, location: loc });
    assert.ok(link);
    const res = await store.readDynamicResource(link.uri);
    assert.equal(res.ok, true);
    const text = res.contents[0].text;
    assert.match(text, /--- 定位片段 /, `location ${loc} must return sliced snippet`);
    for (const marker of expectedMarked) {
      assert.ok(text.includes(marker), `location ${loc} must include ${marker}`);
    }
    assert.equal(text.includes('export const v1 = 1;'), false, `location ${loc} must not dump line 1`);
    assert.equal(text.includes('export const v40 = 40;'), false, `location ${loc} must not dump line 40`);
  }

  // Non-truncated out-of-range line (beyond 40 lines, not phantom 41 from trailing newline) reports total line count.
  const oobLink = store.registerFile({ path: file, location: 'L41' });
  const oobRes = await store.readDynamicResource(oobLink.uri);
  assert.equal(oobRes.ok, true);
  assert.match(oobRes.contents[0].text, /超出文件总行数（共 40 行）/);
  assert.ok(oobRes.contents[0].text.includes('export const v40 = 40;'));
});

test('readDynamicResource flags truncation on boundary lines N+1..N+5, straddling ranges, exact newline cutoffs, and full truncated files (P2-3)', async (t) => {
  const dir = useTempDir(t, 'win-explorer-rl-trunc-');

  // 1) Exact newline boundary cutoff: each line is 64 ASCII bytes (63 chars + '\n'), so 128 KiB = exactly 2048 lines.
  const exactCutFile = path.join(dir, 'exact-cut.log');
  const exactLines = Array.from({ length: 2200 }, (_, i) =>
    `LINE-${String(i + 1).padStart(4, '0')}:${'x'.repeat(53)}`
  );
  assert.equal(Buffer.byteLength(`${exactLines[0]}\n`, 'utf8'), 64);
  fs.writeFileSync(exactCutFile, `${exactLines.join('\n')}\n`, 'utf8');

  const store = createResourceLinkStore();

  // Early line inside 128 KiB window -> clean snippet, no truncation notice.
  const earlyLink = store.registerFile({ path: exactCutFile, location: 'L10:4' });
  const earlyRes = await store.readDynamicResource(earlyLink.uri);
  assert.equal(earlyRes.ok, true);
  assert.ok(earlyRes.contents[0].text.includes('> 10: LINE-0010:'));
  assert.equal(earlyRes.contents[0].text.includes('截断'), false);

  // Boundary lines N+1..N+5 (2049..2053) MUST flag truncation (never silently return 2044..2048 with no notice).
  for (const boundaryLoc of ['L2049', 'L2049:3', 'L2051', 'L2053:10', 'L2049-L2052']) {
    const link = store.registerFile({ path: exactCutFile, location: boundaryLoc });
    const res = await store.readDynamicResource(link.uri);
    assert.equal(res.ok, true);
    const text = res.contents[0].text;
    assert.match(text, /超出前 128 KiB 预览范围.*已读 2048 行.*已截断/, `${boundaryLoc} must flag truncation`);
    assert.equal(text.includes('> 2049:'), false, 'must not fabricate phantom empty line 2049');
  }

  // Far beyond N+5 (e.g. L2150) also flags truncation.
  const farLink = store.registerFile({ path: exactCutFile, location: 'L2150' });
  const farRes = await store.readDynamicResource(farLink.uri);
  assert.equal(farRes.ok, true);
  assert.match(farRes.contents[0].text, /超出前 128 KiB 预览范围.*已读 2048 行.*已截断/);

  // Straddling range (starts at N-2 = 2046, extends past N to 2055) shows available lines AND flags truncated tail.
  const straddleLink = store.registerFile({ path: exactCutFile, location: 'L2046:1-L2055:4' });
  const straddleRes = await store.readDynamicResource(straddleLink.uri);
  assert.equal(straddleRes.ok, true);
  assert.ok(straddleRes.contents[0].text.includes('> 2046: LINE-2046:'));
  assert.ok(straddleRes.contents[0].text.includes('> 2048: LINE-2048:'));
  assert.match(straddleRes.contents[0].text, /L2049-L2055.*已截断/);

  // Range ending at N (2048) shows line 2048 AND flags that trailing context/last line hits truncation cutoff.
  const tailEdgeLink = store.registerFile({ path: exactCutFile, location: 'L2048' });
  const tailEdgeRes = await store.readDynamicResource(tailEdgeLink.uri);
  assert.equal(tailEdgeRes.ok, true);
  assert.ok(tailEdgeRes.contents[0].text.includes('> 2048: LINE-2048:'));
  assert.match(tailEdgeRes.contents[0].text, /超出前 128 KiB 预览范围.*截断/);

  // No location on truncated file appends truncation marker.
  const fullTruncLink = store.registerFile({ path: exactCutFile });
  const fullTruncRes = await store.readDynamicResource(fullTruncLink.uri);
  assert.equal(fullTruncRes.ok, true);
  assert.match(fullTruncRes.contents[0].text, /超出前 128 KiB 预览范围，已截断/);

  // 2) Mid-line cutoff: 70 bytes per line -> 131072 / 70 = 1872 full lines + partial line 1873 (N = 1873).
  const midCutFile = path.join(dir, 'mid-cut.log');
  const midLines = Array.from({ length: 2000 }, (_, i) =>
    `MID-${String(i + 1).padStart(4, '0')}:${'y'.repeat(60)}`
  );
  assert.equal(Buffer.byteLength(`${midLines[0]}\n`, 'utf8'), 70);
  fs.writeFileSync(midCutFile, `${midLines.join('\n')}\n`, 'utf8');

  const midBoundaryLink = store.registerFile({ path: midCutFile, location: 'L1875:2' }); // N+2
  const midBoundaryRes = await store.readDynamicResource(midBoundaryLink.uri);
  assert.equal(midBoundaryRes.ok, true);
  assert.match(midBoundaryRes.contents[0].text, /超出前 128 KiB 预览范围.*已读 1873 行.*已截断/);
});

test('createResourceLinkStore covers TTL expiry, LRU eviction, dedupe, images/binaries/dirs/missing, diffs, and attachFileResourceLinks', async (t) => {
  const dir = useTempDir(t, 'win-explorer-rl-store-');
  const txtA = path.join(dir, 'a.txt');
  const txtB = path.join(dir, 'b.txt');
  const txtC = path.join(dir, 'c.txt');
  const binFile = path.join(dir, 'app.exe');
  const imgFile = path.join(dir, 'pixel.png');
  const subDir = path.join(dir, 'folder');

  fs.writeFileSync(txtA, 'alpha\n', 'utf8');
  fs.writeFileSync(txtB, 'beta\n', 'utf8');
  fs.writeFileSync(txtC, 'gamma\n', 'utf8');
  fs.writeFileSync(binFile, Buffer.from([0x4d, 0x5a, 0x00, 0x01]));
  // Minimal valid 1x1 PNG header bytes
  fs.writeFileSync(imgFile, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  fs.mkdirSync(subDir);

  let fakeNow = 1_000_000;
  const store = createResourceLinkStore({
    maxEntries: 2,
    maxPinnedEntries: 2,
    ttlMs: 1000,
    now: () => fakeNow,
  });

  // 1) Deduplication normalizes case and location casing.
  const linkA1 = store.registerFile({ path: `  ${txtA}  `, location: '#l1:2' });
  const linkA2 = store.registerFile({ path: txtA.toUpperCase(), location: 'L1:2' });
  assert.equal(linkA1.uri, linkA2.uri);
  assert.equal(store.isDynamicUri(linkA1.uri), true);
  assert.equal(store.isDynamicUri('win-explorer://other/abc123456789'), false);

  // 2) LRU eviction on pinned bucket (cap=2): registering B then C evicts A.
  const linkB = store.registerFile({ path: txtB });
  const linkC = store.registerFile({ path: txtC });
  assert.equal(store.resolveEntry(linkA1.uri), null, 'oldest pinned entry must be evicted when exceeding maxPinnedEntries');
  assert.ok(store.resolveEntry(linkB.uri));
  assert.ok(store.resolveEntry(linkC.uri));

  // 3) TTL expiration rejects reads with -32602.
  fakeNow += 1500;
  const expiredRes = await store.readDynamicResource(linkB.uri);
  assert.equal(expiredRes.ok, false);
  assert.equal(expiredRes.code, -32602);
  assert.equal(store.resolveEntry(linkB.uri), null);

  // 4) Directory, binary, image (blob), and deleted file behaviors.
  const dirLink = store.registerFile({ path: subDir, ephemeral: true });
  const dirRes = await store.readDynamicResource(dirLink.uri);
  assert.equal(dirRes.ok, true);
  assert.match(dirRes.contents[0].text, /目录路径：/);

  const binLink = store.registerFile({ path: binFile, ephemeral: true });
  const binRes = await store.readDynamicResource(binLink.uri);
  assert.equal(binRes.ok, true);
  assert.match(binRes.contents[0].text, /状态：/);

  const imgLink = store.registerFile({ path: imgFile });
  const imgRes = await store.readDynamicResource(imgLink.uri);
  assert.equal(imgRes.ok, true);
  assert.equal(imgRes.contents[0].mimeType, 'image/png');
  assert.equal(typeof imgRes.contents[0].blob, 'string');
  assert.ok(imgRes.contents[0].blob.length > 0);

  const goneFile = path.join(dir, 'deleted.txt');
  fs.writeFileSync(goneFile, 'bye', 'utf8');
  const goneLink = store.registerFile({ path: goneFile });
  fs.unlinkSync(goneFile);
  const goneRes = await store.readDynamicResource(goneLink.uri);
  assert.equal(goneRes.ok, false);
  assert.equal(goneRes.code, -32602);

  // 5) attachFileResourceLinks skips dirs/missing/broken links, respects limit, preserves pre-existing links.
  const bigStore = createResourceLinkStore();
  const attached = attachFileResourceLinks(
    bigStore,
    [
      { path: subDir, isDirectory: true },
      { path: goneFile, exists: false },
      { path: txtA, isBrokenLink: true },
      { path: txtA, name: 'a.txt', location: 'L1' },
      { path: txtB, name: 'b.txt' },
      { path: txtC, name: 'c.txt' },
    ],
    { limit: 2 }
  );
  assert.equal(attached[0].resourceLink, undefined);
  assert.equal(attached[1].resourceLink, undefined);
  assert.equal(attached[2].resourceLink, undefined);
  assert.ok(attached[3].resourceLink?.uri.startsWith('win-explorer://file/'));
  assert.ok(attached[4].resourceLink?.uri.startsWith('win-explorer://file/'));
  assert.equal(attached[5].resourceLink, undefined, 'must enforce limit');

  // 6) Diff resource link round-trip against a real temp git repo.
  const repoDir = useTempDir(t, 'win-explorer-rl-diff-');
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  execFileSync('git', ['init'], { cwd: repoDir, env: gitEnv, stdio: 'ignore' });
  const repoFile = path.join(repoDir, 'demo.txt');
  fs.writeFileSync(repoFile, 'line1\nline2\n', 'utf8');
  execFileSync('git', ['add', 'demo.txt'], { cwd: repoDir, env: gitEnv, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, env: gitEnv, stdio: 'ignore' });
  fs.writeFileSync(repoFile, 'line1\nline2-edited\nline3-added\n', 'utf8');

  const diffLink = bigStore.registerDiff({ path: repoFile });
  assert.ok(diffLink && diffLink.uri.startsWith('win-explorer://diff/'));
  const diffRes = await bigStore.readDynamicResource(diffLink.uri);
  assert.equal(diffRes.ok, true);
  assert.equal(diffRes.contents[0].mimeType, 'text/x-diff');
  assert.ok(diffRes.contents[0].text.includes('# Git Diff:'));
  assert.ok(diffRes.contents[0].text.includes('+line2-edited'));
  assert.ok(diffRes.contents[0].text.includes('+line3-added'));
});
