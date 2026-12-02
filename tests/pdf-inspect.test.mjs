import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  inspectPdfFile,
  extractInfoDict,
  parseToUnicodeCMap,
  looksLikeMojibake,
  MAX_PDF_RENDER_BYTES,
} from '../server/pdf-inspect.mjs';
import { resetRemoteProbeState } from '../server/paths.mjs';
import { TOOLS } from '../server/tools/index.mjs';
import { createToolHarness, SAMPLE_DRIVES } from './helpers/tool-harness.mjs';
import { createPageSandbox } from './helpers/dom-sandbox.mjs';
import { answerInitialize, emitToolResult, flush, getTarget, reply } from './helpers/ui-host.mjs';
import { makeTempDir } from './helpers/fixtures.mjs';

// ---------- helpers: build a real in-memory PDF 1.7 ----------

function utf16beHex(str) {
  let hex = 'FEFF';
  for (const ch of str) {
    const code = ch.codePointAt(0);
    if (code > 0xffff) {
      const v = code - 0x10000;
      hex += (0xd800 + (v >> 10)).toString(16).toUpperCase().padStart(4, '0');
      hex += (0xdc00 + (v & 0x3ff)).toString(16).toUpperCase().padStart(4, '0');
    } else {
      hex += code.toString(16).toUpperCase().padStart(4, '0');
    }
  }
  return hex;
}

function pad10(n) {
  return String(n).padStart(10, '0');
}

/**
 * Assemble a valid PDF from array of object bodies (strings, object number ascending 1..N).
 * Produces accurate xref table + trailer so Windows WinRT/Adobe can parse it.
 */
function assemblePdf(objects, { rootNum = 1, infoNum = 0, version = '1.7', extraTrailer = '' } = {}) {
  let out = `%PDF-${version}\n%\xE2\xE3\xCF\xD3\n`;
  const offsets = [0];
  for (let i = 0; i < objects.length; i += 1) {
    const num = i + 1;
    offsets[num] = Buffer.byteLength(out, 'latin1');
    out += `${num} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefStart = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n`;
  out += `0000000000 65535 f \n`;
  for (let num = 1; num <= objects.length; num += 1) {
    out += `${pad10(offsets[num])} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${rootNum} 0 R`;
  if (infoNum > 0) out += ` /Info ${infoNum} 0 R`;
  out += ` ${extraTrailer}>>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/** Build a rich PDF: UTF-16BE Info, 2 pages, Flate content stream, ToUnicode CMap for 中文. */
function buildRichPdf() {
  const content = [
    'BT',
    '/F1 12 Tf',
    '72 720 Td',
    '(Hello PDF World) Tj',
    '0 -20 Td',
    '[(Ke) -300 (rning)] TJ',
    '0 -20 Td',
    '<0001> Tj',
    '<0002> Tj',
    'ET',
  ].join('\n');
  const deflated = zlib.deflateSync(Buffer.from(content, 'latin1'));

  const cmap =
    '/CIDInit /ProcSet findresource begin\n' +
    '12 dict begin\nbegincmap\n' +
    '/CMapName /Adobe-Identity-UCS def\n' +
    '1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n' +
    '1 beginbfchar\n<0001> <4E2D>\nendbfchar\n' +
    '1 beginbfrange\n<0002> <0002> <6587>\nendbfrange\n' +
    'endcmap\nCMapName currentdict /CMap defineresource pop\n' +
    'end\nend';

  // Object layout:
  // 1 Catalog, 2 Pages, 3 Page(1), 4 Page(2), 5 Font, 6 ToUnicode, 7 Content, 8 Info
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>',
    '<< /Type /Font /Subtype /Type0 /BaseFont /TestCJK /Encoding /Identity-H /ToUnicode 6 0 R >>',
    `<< /Length ${Buffer.byteLength(cmap, 'latin1')} >>\nstream\n${cmap}\nendstream`,
    `<< /Length ${deflated.length} /Filter /FlateDecode >>\nstream\n${deflated.toString('latin1')}\nendstream`,
    `<< /Title <${utf16beHex('文档标题')}> /Author (Tester) /Producer (pdf-inspect-test) >>`,
  ];
  return assemblePdf(objects, { rootNum: 1, infoNum: 8, version: '1.7' });
}

/** Build a minimal valid 1-page PDF for live WinRT rendering. */
function buildMinimalOnePagePdf() {
  const content = 'BT /F1 24 Tf 72 700 Td (Hello WinRT PDF) Tj ET\n';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`,
  ];
  return assemblePdf(objects, { rootNum: 1, infoNum: 0, version: '1.4' });
}

function writePdf(dir, name, buf) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, buf);
  return p;
}

// ---------- 1. Pure-JS PDF parsing ----------

test('parseToUnicodeCMap decodes beginbfchar and beginbfrange entries', () => {
  const cmap = parseToUnicodeCMap(
    'beginbfchar\n<0001> <4E2D>\nendbfchar\nbeginbfrange\n<0002> <0002> [<6587>]\nendbfrange\n'
  );
  assert.equal(cmap.get('0001'), '中');
  assert.equal(cmap.get('0002'), '文');
});

test('looksLikeMojibake flags FFFD/high-latin1 mojibake but accepts Chinese and English', () => {
  assert.equal(looksLikeMojibake('中文内容 ABC 123'), false);
  assert.equal(looksLikeMojibake(''), false);
  assert.equal(looksLikeMojibake('Hello World'), false);
  assert.equal(looksLikeMojibake('\uFFFD\uFFFD\uFFFD'), true);
  assert.equal(looksLikeMojibake('\x80\x81\x82\x83\x84\x85\x86\x87\x88'), true);
});

test('inspectPdfFile parses Info, pages, Flate content and ToUnicode-decoded Chinese text', async () => {
  const dir = makeTempDir();
  try {
    const pdfPath = writePdf(dir, 'rich.pdf', buildRichPdf());
    const res = await inspectPdfFile(pdfPath);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.pdf.version, '1.7');
    assert.equal(res.pdf.pageCount, 2);
    assert.equal(res.pdf.encrypted, false);
    assert.equal(res.pdf.info.Title, '文档标题');
    assert.equal(res.pdf.info.Author, 'Tester');
    assert.equal(res.pdf.hasText, true);
    const text = res.pdf.text;
    assert.ok(text.includes('Hello PDF World'), `expected English text, got: ${JSON.stringify(text)}`);
    assert.ok(text.includes('Ke rning'), `expected TJ kerning spacing, got: ${JSON.stringify(text)}`);
    assert.ok(text.includes('中文'), `expected CMap-decoded Chinese, got: ${JSON.stringify(text)}`);
    assert.equal(res.pdf.textUnreadable, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('inspectPdfFile reports encrypted PDFs without attempting stream decoding', async () => {
  const dir = makeTempDir();
  try {
    const pdf = Buffer.from(
      '%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R /Encrypt 9 0 R >>\n%%EOF\n',
      'latin1'
    );
    const p = writePdf(dir, 'locked.pdf', pdf);
    const res = await inspectPdfFile(p);
    assert.equal(res.ok, true);
    assert.equal(res.pdf.encrypted, true);
    assert.equal(res.pdf.canRenderPages, false);
    assert.equal(res.pdf.hasText, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('inspectPdfFile marks undecodable mojibake text as textUnreadable', async () => {
  const dir = makeTempDir();
  try {
    const content = 'BT /F1 12 Tf 72 720 Td (\x80\x81\x82\x83\x84\x85\x86\x87\x88\x89\x8a\x8b) Tj ET\n';
    const deflated = zlib.deflateSync(Buffer.from(content, 'latin1'));
    const objects = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>',
      `<< /Length ${deflated.length} /Filter /FlateDecode >>\nstream\n${deflated.toString('latin1')}\nendstream`,
    ];
    const p = writePdf(dir, 'mojibake.pdf', assemblePdf(objects));
    const res = await inspectPdfFile(p);
    assert.equal(res.ok, true);
    assert.equal(res.pdf.textUnreadable, true);
    assert.equal(res.pdf.hasText, false);
    assert.equal(res.pdf.text, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('inspectPdfFile rejects invalid header, tiny/empty files, missing paths and directories', async () => {
  const dir = makeTempDir();
  try {
    const badHeader = writePdf(dir, 'not-a-pdf.pdf', Buffer.from('hello world not a pdf', 'latin1'));
    assert.equal((await inspectPdfFile(badHeader)).ok, false);

    const empty = writePdf(dir, 'empty.pdf', Buffer.alloc(0));
    assert.equal((await inspectPdfFile(empty)).ok, false);

    const tiny = writePdf(dir, 'tiny.pdf', Buffer.from('%PD', 'latin1'));
    assert.equal((await inspectPdfFile(tiny)).ok, false);

    const missing = await inspectPdfFile(path.join(dir, 'does-not-exist.pdf'));
    assert.equal(missing.ok, false);

    const dirRes = await inspectPdfFile(dir);
    assert.equal(dirRes.ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 2. runRemoteIo remote timeout protection ----------

test('inspectPdfFile times out on hanging remote (Z:) IO without leaking fs handles', async () => {
  const realOpen = fs.promises.open;
  try {
    fs.promises.open = async (target) => {
      if (String(target).startsWith('Z:')) {
        return new Promise(() => {}); // never resolves -> hangs like a dead network drive
      }
      return realOpen(target);
    };
    const res = await inspectPdfFile('Z:\\slow.pdf', {
      knownDrives: SAMPLE_DRIVES,
      remoteTimeoutMs: 50,
      prefetchedMeta: { exists: true, isDirectory: false, isBrokenLink: false, size: 2048 },
    });
    assert.equal(res.ok, false);
    assert.equal(res.timedOut, true);
  } finally {
    fs.promises.open = realOpen;
    resetRemoteProbeState();
  }
});

// ---------- 3. MCP tool wiring, visibility, STA remote/size guards ----------

test('TOOLS expose inspect_pdf_file and render_pdf_page as app-visible only', () => {
  const byName = new Map(TOOLS.map((t) => [t.name, t]));
  for (const name of ['inspect_pdf_file', 'render_pdf_page']) {
    const tool = byName.get(name);
    assert.ok(tool, `${name} must be registered`);
    assert.deepEqual(tool._meta.ui.visibility, ['app'], `${name} must be app-only`);
  }
});

test('inspect_pdf_file and render_pdf_page round-trip through the tool handler on a local PDF', async () => {
  const dir = makeTempDir();
  try {
    const pdfPath = writePdf(dir, 'local.pdf', buildRichPdf());
    const harness = createToolHarness(dir, { drives: SAMPLE_DRIVES });

    const inspected = await harness.handle('inspect_pdf_file', { path: pdfPath });
    assert.equal(inspected.isError, undefined);
    const pdf = inspected.structuredContent?.pdf;
    assert.ok(pdf, 'inspect_pdf_file must return structuredContent.pdf');
    assert.equal(pdf.version, '1.7');
    assert.equal(pdf.pageCount, 2);
    assert.equal(pdf.encrypted, false);
    assert.ok(pdf.text.includes('中文'));

    // Attach mock renderPdfPage to shell and verify happy path + guards.
    harness.shell.renderPdfPage = async (p, opts) => {
      harness.calls.push(['renderPdfPage', p, opts]);
      return { dataUrl: 'data:image/png;base64,AAAA', width: 640, height: 800, pageCount: 2, pageIndex: opts.pageIndex || 0 };
    };

    const okPage = await harness.handle('render_pdf_page', { path: pdfPath, pageIndex: 1, maxDim: 900 });
    assert.equal(okPage.isError, undefined);
    assert.equal(okPage.structuredContent?.page?.pageIndex, 1);
    assert.equal(okPage.structuredContent?.page?.dataUrl, 'data:image/png;base64,AAAA');
    harness.calls.length = 0;

    const txtPath = path.join(dir, 'notes.txt');
    fs.writeFileSync(txtPath, 'plain text');
    const txtRes = await harness.handle('render_pdf_page', { path: txtPath });
    assert.equal(txtRes.isError, true, 'render_pdf_page must reject non-.pdf files');

    const remoteRes = await harness.handle('render_pdf_page', { path: 'Z:\\remote.pdf' });
    assert.equal(remoteRes.isError, true, 'render_pdf_page must reject remote paths');
    assert.equal(harness.calls.some((c) => c[0] === 'renderPdfPage'), false, 'renderPdfPage must never be called for remote paths');

    // Oversized PDF: sparse file larger than MAX_PDF_RENDER_BYTES.
    const bigPath = path.join(dir, 'huge.pdf');
    fs.writeFileSync(bigPath, buildMinimalOnePagePdf());
    fs.truncateSync(bigPath, MAX_PDF_RENDER_BYTES + 1);
    const bigRes = await harness.handle('render_pdf_page', { path: bigPath });
    assert.equal(bigRes.isError, true, 'render_pdf_page must reject PDFs larger than MAX_PDF_RENDER_BYTES');
    assert.equal(harness.calls.some((c) => c[0] === 'renderPdfPage'), false, 'renderPdfPage must not run for oversized PDFs');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 4. Live Windows WinRT renderPdfPage smoke test ----------

test(
  'renderPdfPage renders a local 1-page PDF via WinRT',
  { skip: process.platform !== 'win32' || Boolean(process.env.WIN_EXPLORER_FAST) },
  async () => {
    const dir = makeTempDir();
    let shell = null;
    try {
      const pdfPath = writePdf(dir, 'one-page.pdf', buildMinimalOnePagePdf());
      const mod = await import('../server/shell.mjs');
      const { renderPdfPage } = mod;
      shell = mod.winShell || (typeof mod.createWinShell === 'function' ? mod.createWinShell() : null);

      const rendered = await renderPdfPage(pdfPath, { pageIndex: 0, maxDim: 640 });
      assert.equal(rendered.pageCount, 1);
      assert.equal(rendered.pageIndex, 0);
      assert.ok(String(rendered.dataUrl).startsWith('data:image/'), 'dataUrl must be an image data URL');
      assert.ok(rendered.width > 0);
      assert.ok(rendered.height > 0);

      // Verify COM handles were released immediately so rename/delete is not blocked.
      const renamedPath = path.join(dir, 'one-page-renamed.pdf');
      fs.renameSync(pdfPath, renamedPath);
      assert.equal(fs.existsSync(renamedPath), true, 'PDF file must be renameable immediately after render');
    } finally {
      try {
        if (shell && typeof shell.dispose === 'function') shell.dispose();
      } catch {
        // ignore dispose failures
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
);

// ---------- 5. Bundle isolation & paginated PDF Quick Look UI ----------

test('dist bundles keep PDF preview code out of inline/question artifacts', () => {
  const root = process.cwd();
  for (const rel of ['dist/inline.html', 'dist/question.html']) {
    const p = path.join(root, rel);
    if (!fs.existsSync(p)) continue; // bundle may be unbuilt in some checkouts
    const html = fs.readFileSync(p, 'utf8');
    assert.equal(html.includes('inspect_pdf_file'), false, `${rel} must not bundle inspect_pdf_file`);
    assert.equal(html.includes('render_pdf_page'), false, `${rel} must not bundle render_pdf_page`);
    assert.equal(html.includes('ql-pdf-view'), false, `${rel} must not bundle ql-pdf-view`);
  }
});

test('dist app.html Quick Look paginates PDF pages, caches pages, shows text tab, and ignores stale replies', async () => {
  const env = createPageSandbox(getTarget('browser'));
  answerInitialize(env, { message: {}, updateModelContext: {} });
  await flush();

  emitToolResult(env, {
    mode: 'directory',
    listing: {
      currentPath: 'D:\\docs',
      parentPath: 'D:\\',
      breadcrumbs: [{ name: 'D:', path: 'D:\\' }],
      entries: [{ name: 'report.pdf', path: 'D:\\docs\\report.pdf', isDirectory: false, ext: '.pdf', size: 123456, mtimeMs: 1700000000000 }],
      totalCount: 1,
      truncated: false,
    },
    roots: [{ label: 'D:', path: 'D:\\', category: 'drive', badge: '磁盘' }],
    prefs: { showHidden: false, folderDoubleClick: 'enter', pinnedPaths: [] },
  });
  await flush();

  const row = env.elements.get('list-container').querySelector('.file-row');
  row.dispatch('click');
  env.emitWindowEvent('keydown', { key: ' ', target: env.elements.get('list-container') });

  const inspectCalls = env.posted.filter((m) => m.params?.name === 'inspect_pdf_file');
  assert.equal(inspectCalls.length, 1, 'PDF Quick Look must call inspect_pdf_file');
  assert.equal(env.posted.some((m) => m.params?.name === 'preview_file_content'), false, 'PDF must NOT use preview_file_content');

  reply(env, inspectCalls[0].id, {
    structuredContent: {
      meta: { name: 'report.pdf', path: 'D:\\docs\\report.pdf' },
      pdf: {
        path: 'D:\\docs\\report.pdf',
        version: '1.7',
        pageCount: 3,
        encrypted: false,
        canRenderPages: true,
        hasText: true,
        text: 'Extracted PDF text',
        info: { Title: '季度报告', Author: 'Tester' },
      },
    },
  });
  await flush();

  const qlBody = env.elements.get('ql-body');
  assert.ok(qlBody.querySelector('.ql-pdf-view'), '.ql-pdf-view must render');
  assert.ok(qlBody.querySelector('.ql-pdf-info'), '.ql-pdf-info must render');

  const pageReq = () => env.posted.filter((m) => m.params?.name === 'render_pdf_page');
  assert.equal(pageReq().length, 1, 'first page must be requested immediately');
  assert.equal(pageReq()[0].params.arguments.pageIndex, 0);

  reply(env, pageReq()[0].id, {
    structuredContent: { page: { dataUrl: 'data:image/png;base64,AAAA', width: 10, height: 10, pageCount: 3, pageIndex: 0 } },
  });
  await flush();
  assert.ok(qlBody.querySelector('img.ql-pdf-page-img'), 'page 0 image must render');

  // Next page -> pageIndex 1
  const btnNext = [...qlBody.querySelectorAll('button')].find((b) => b.textContent === '下一页');
  btnNext.click();
  assert.equal(pageReq().length, 2);
  assert.equal(pageReq()[1].params.arguments.pageIndex, 1);
  reply(env, pageReq()[1].id, {
    structuredContent: { page: { dataUrl: 'data:image/png;base64,BBBB', width: 10, height: 10, pageCount: 3, pageIndex: 1 } },
  });
  await flush();

  // Prev page -> cached page 0, no third render_pdf_page call
  const btnPrev = [...qlBody.querySelectorAll('button')].find((b) => b.textContent === '上一页');
  btnPrev.click();
  await flush();
  assert.equal(pageReq().length, 2, 'returning to a cached page must not issue another render_pdf_page call');
  assert.ok(qlBody.querySelector('img.ql-pdf-page-img'), 'cached page 0 image must re-render');
  assert.equal(qlBody.querySelector('img.ql-pdf-page-img').getAttribute('src'), 'data:image/png;base64,AAAA');

  // Text tab
  const tabText = [...qlBody.querySelectorAll('button')].find((b) => b.textContent === '提取文本');
  tabText.click();
  await flush();
  const code = qlBody.querySelector('.ql-code');
  assert.ok(code, '.ql-code must render in text mode');
  assert.match(code.textContent, /Extracted PDF text/);
  const copyBtn = qlBody.querySelector('.ql-pdf-copy');
  assert.ok(copyBtn, '.ql-pdf-copy must exist');
  assert.notEqual(copyBtn.style.display, 'none', '.ql-pdf-copy must be visible in text mode');

  // Back to page mode, trigger uncached page 2, close dialog before reply, and confirm stale reply is ignored.
  const tabPage = [...qlBody.querySelectorAll('button')].find((b) => b.textContent === '页面视图');
  tabPage.click();
  await flush();
  btnNext.click();
  btnNext.click();
  await flush();
  const stalePageReq = pageReq()[pageReq().length - 1];
  assert.equal(stalePageReq.params.arguments.pageIndex, 2);

  const qlDialog = env.elements.get('quick-look-dialog');
  qlDialog.dispatch('keydown', { key: ' ', target: qlDialog });
  qlDialog.dispatch('close');
  await flush();
  assert.equal(qlDialog.open, false, 'Space on dialog must close Quick Look');

  reply(env, stalePageReq.id, {
    structuredContent: { page: { dataUrl: 'data:image/png;base64,STALE', width: 10, height: 10, pageCount: 3, pageIndex: 2 } },
  });
  await flush();
  const afterImg = qlBody.querySelector('img.ql-pdf-page-img');
  assert.notEqual(afterImg && afterImg.getAttribute('src'), 'data:image/png;base64,STALE', 'stale page replies must be ignored');
});

// ---------- 6. Regression guards for PR #4 review items ----------

test('extractInfoDict avoids quadratic backtracking on 80 KB unclosed << and enforces key delimiters', () => {
  const unclosed = '<<'.repeat(40000);
  const t0 = performance.now();
  assert.deepEqual(extractInfoDict(unclosed), {});
  assert.deepEqual(extractInfoDict(`${unclosed}>>`), {});
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 200, `extractInfoDict took ${elapsedMs.toFixed(1)}ms on adversarial input`);

  const infoOnlyPrefix = extractInfoDict('<< /TitleFoo (Wrong) /AuthorBar (Nope) >>');
  assert.equal(infoOnlyPrefix.Title, undefined, '/TitleFoo must not match /Title');
  assert.equal(infoOnlyPrefix.Author, undefined, '/AuthorBar must not match /Author');

  const infoMixed = extractInfoDict('<< /TitleFoo (Wrong) /Title (Real Title) /Author(Alice) >>');
  assert.equal(infoMixed.Title, 'Real Title');
  assert.equal(infoMixed.Author, 'Alice');
});

test('parseToUnicodeCMap honors maxEntries cap', () => {
  const cmap = parseToUnicodeCMap(
    'beginbfrange\n<0000> <00FF> <0041>\nendbfrange\n',
    new Map(),
    10
  );
  assert.equal(cmap.size, 10);
});

test('inspectPdfFile probes file tail for /Encrypt, /Info and /Count when file exceeds maxReadBytes', async () => {
  const dir = makeTempDir();
  try {
    const head = '%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n';
    const padding = ' '.repeat(8192);
    const tail =
      '\n2 0 obj\n<< /Type /Pages /Count 42 >>\nendobj\n' +
      '3 0 obj\n<< /Title (Tail Title) /Author (Tail Author) >>\nendobj\n' +
      'trailer\n<< /Root 1 0 R /Info 3 0 R /Encrypt 9 0 R >>\n%%EOF\n';
    const p = writePdf(dir, 'large-tail-encrypted.pdf', Buffer.from(head + padding + tail, 'latin1'));
    const res = await inspectPdfFile(p, { maxReadBytes: 1024 });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.pdf.partialRead, true);
    assert.equal(res.pdf.encrypted, true, 'tail /Encrypt must be detected');
    assert.equal(res.pdf.canRenderPages, false);
    assert.equal(res.pdf.info.Title, 'Tail Title');
    assert.equal(res.pdf.info.Author, 'Tail Author');
    assert.equal(res.pdf.pageCount, 42);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('inspectPdfFile skips image/xref/font FlateDecode streams, enforces total inflate budget, and ignores quote-only binary streams', async () => {
  const dir = makeTempDir();
  try {
    const fakeImage = zlib.deflateSync(Buffer.from('BT (IMAGE_LEAK) Tj ET', 'latin1'));
    const fakeFont = zlib.deflateSync(Buffer.from('BT (FONT_LEAK) Tj ET', 'latin1'));
    const fakeXref = zlib.deflateSync(Buffer.from('BT (XREF_LEAK) Tj ET', 'latin1'));
    const noisyBinary = zlib.deflateSync(Buffer.from("\x80\x81\x82\x83'\x84\x85\x86\x87\"\x88\x89", 'latin1'));
    const realContent = zlib.deflateSync(Buffer.from('BT /F1 12 Tf 72 720 Td (Clean Body Text) Tj ET\n', 'latin1'));
    const secondContent = zlib.deflateSync(Buffer.from('BT /F1 12 Tf (' + 'Z'.repeat(500) + ') Tj ET\n', 'latin1'));

    const objects = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 8 0 R >>',
      `<< /Subtype /Image /Filter /FlateDecode /Length ${fakeImage.length} >>\nstream\n${fakeImage.toString('latin1')}\nendstream`,
      `<< /FontFile2 1 0 R /Filter /FlateDecode /Length ${fakeFont.length} >>\nstream\n${fakeFont.toString('latin1')}\nendstream`,
      `<< /Type /XRef /Filter /FlateDecode /Length ${fakeXref.length} >>\nstream\n${fakeXref.toString('latin1')}\nendstream`,
      `<< /Filter /FlateDecode /Length ${noisyBinary.length} >>\nstream\n${noisyBinary.toString('latin1')}\nendstream`,
      `<< /Filter /FlateDecode /Length ${realContent.length} >>\nstream\n${realContent.toString('latin1')}\nendstream`,
      `<< /Filter /FlateDecode /Length ${secondContent.length} >>\nstream\n${secondContent.toString('latin1')}\nendstream`,
    ];
    const p = writePdf(dir, 'filtered-streams.pdf', assemblePdf(objects));

    // With a tight total inflate budget, realContent fits while secondContent is capped out.
    const res = await inspectPdfFile(p, { maxTotalInflatedBytes: 128 });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.pdf.textUnreadable, false, 'quote-only binary stream must not poison text as mojibake');
    assert.ok(res.pdf.text.includes('Clean Body Text'), `expected clean text, got: ${res.pdf.text}`);
    assert.equal(res.pdf.text.includes('IMAGE_LEAK'), false);
    assert.equal(res.pdf.text.includes('FONT_LEAK'), false);
    assert.equal(res.pdf.text.includes('XREF_LEAK'), false);
    assert.equal(res.pdf.text.includes('ZZZZZZ'), false, 'total inflate budget must stop decoding excess streams');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
