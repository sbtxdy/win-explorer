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
import { makeTempDir, useTempDir } from './helpers/fixtures.mjs';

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

test('inspectPdfFile parses Info, pages, Flate content and ToUnicode-decoded Chinese text', async (t) => {
  const dir = useTempDir(t);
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
});

test('inspectPdfFile reports encrypted PDFs without attempting stream decoding', async (t) => {
  const dir = useTempDir(t);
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
});

test('inspectPdfFile marks undecodable mojibake text as textUnreadable', async (t) => {
  const dir = useTempDir(t);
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
});

test('inspectPdfFile rejects invalid header, tiny/empty files, missing paths and directories', async (t) => {
  const dir = useTempDir(t);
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

test('inspect_pdf_file and render_pdf_page round-trip through the tool handler on a local PDF', async (t) => {
  const dir = useTempDir(t);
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

// ---------- 5. Paginated PDF Quick Look UI ----------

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

test('inspectPdfFile probes file tail for /Encrypt, /Info and /Count when file exceeds maxReadBytes', async (t) => {
  const dir = useTempDir(t);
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
});

test('inspectPdfFile skips image/xref/font FlateDecode streams, enforces total inflate budget, and ignores quote-only binary streams', async (t) => {
  const dir = useTempDir(t);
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
});

function utf16beLiteral(str) {
  const bytes = [0xfe, 0xff];
  for (const ch of str) {
    const code = ch.codePointAt(0);
    if (code > 0xffff) {
      const v = code - 0x10000;
      const hi = 0xd800 + (v >> 10);
      const lo = 0xdc00 + (v & 0x3ff);
      bytes.push((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
    } else {
      bytes.push((code >> 8) & 0xff, code & 0xff);
    }
  }
  let out = '';
  for (const b of bytes) {
    if (b === 0x5c || b === 0x28 || b === 0x29) out += `\\${String.fromCharCode(b)}`;
    else if (b === 0x0a) out += '\\n';
    else if (b === 0x0d) out += '\\r';
    else out += String.fromCharCode(b);
  }
  return `(${out})`;
}

test('looksLikeMojibake and inspectPdfFile handle whitespace-heavy tables, Japanese/Korean text, and low vs high FFFD ratios', async (t) => {
  const dir = useTempDir(t, 'win-explorer-pdf-mojibake-');

  // 1. Whitespace-heavy (> 50% spaces/newlines) CJK + English table text must NOT be misclassified.
  const tableText = '项目            数值\n\n\nAlpha           100\n\n\nBeta            200\n';
  const spaceCount = [...tableText].filter((ch) => /\s/.test(ch)).length;
  assert.ok(spaceCount / tableText.length > 0.5, 'fixture must have > 50% whitespace');
  assert.equal(looksLikeMojibake(tableText), false);

  // 2. Japanese Kana and Korean Hangul must NOT be misclassified.
  const jpText = 'こんにちは世界 カタカナテスト';
  const krText = '안녕하세요 한국어 문서 테스트';
  assert.equal(looksLikeMojibake(jpText), false);
  assert.equal(looksLikeMojibake(krText), false);

  // 3. Long normal text (>= 20 non-space) with 1 U+FFFD (< 5%) stays readable; high-ratio U+FFFD is flagged.
  const oneFffdLong = 'Normal readable document body text with one \uFFFD glitch inside';
  assert.equal(looksLikeMojibake(oneFffdLong), false);
  assert.equal(looksLikeMojibake('short \uFFFD text'), true);
  assert.equal(looksLikeMojibake('abcde\uFFFDfghij\uFFFDklmno\uFFFDpqrst\uFFFD'), true);

  // End-to-end real PDF: whitespace-heavy ASCII table + Japanese/Korean via ToUnicode CMap + 1 isolated FFFD (< 5%).
  const cmapPairs = [
    ['0001', '3053'], // こ
    ['0002', '3093'], // ん
    ['0003', '30AB'], // カ
    ['0004', '30BF'], // タ
    ['0005', 'C548'], // 안
    ['0006', 'B155'], // 녕
    ['0007', 'FFFD'], // single isolated replacement char
  ];
  const cmapBody =
    'begincmap\n' +
    `${cmapPairs.length} beginbfchar\n` +
    cmapPairs.map(([k, v]) => `<${k}> <${v}>`).join('\n') +
    '\nendbfchar\nendcmap\n';
  const content = [
    'BT /F1 12 Tf 72 720 Td',
    '(ColA                    100) Tj',
    '0 -20 Td',
    '(ColB                    200) Tj',
    '0 -20 Td',
    '<0001000200030004000500060007> Tj',
    'ET',
  ].join('\n');
  const pdfPath = writePdf(
    dir,
    'cjk-jk-table.pdf',
    assemblePdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R >>',
      `<< /Length ${cmapBody.length} >>\nstream\n${cmapBody}\nendstream`,
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    ])
  );
  const okRes = await inspectPdfFile(pdfPath);
  assert.equal(okRes.ok, true, JSON.stringify(okRes));
  assert.equal(okRes.pdf.textUnreadable, false);
  assert.equal(okRes.pdf.hasText, true);
  assert.ok(okRes.pdf.text.includes('ColA'));
  assert.ok(okRes.pdf.text.includes('こんカタ안녕\uFFFD'));

  // End-to-end real PDF with high ratio of U+FFFD must be flagged textUnreadable: true.
  const badCmap = 'begincmap\n1 beginbfchar\n<0001> <FFFD>\nendbfchar\nendcmap\n';
  const badContent = 'BT /F1 12 Tf 72 720 Td <00010001000100010001> Tj ET\n';
  const badPdfPath = writePdf(
    dir,
    'high-fffd.pdf',
    assemblePdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R >>',
      `<< /Length ${badCmap.length} >>\nstream\n${badCmap}\nendstream`,
      `<< /Length ${badContent.length} >>\nstream\n${badContent}\nendstream`,
    ])
  );
  const badRes = await inspectPdfFile(badPdfPath);
  assert.equal(badRes.ok, true);
  assert.equal(badRes.pdf.textUnreadable, true);
  assert.equal(badRes.pdf.hasText, false);
  assert.equal(badRes.pdf.text, '');
});

test('extractInfoDict and inspectPdfFile decode literal UTF-16BE BOM and lowercase hex BOM metadata', async (t) => {
  const dir = useTempDir(t, 'win-explorer-pdf-info-');
  const literalTitle = utf16beLiteral('季度中文标题');
  const lowerHexAuthor = `<${utf16beHex('测试作者').toLowerCase()}>`;
  const dict = `<< /Title ${literalTitle} /Author ${lowerHexAuthor} >>`;

  const parsed = extractInfoDict(dict);
  assert.equal(parsed.Title, '季度中文标题');
  assert.equal(parsed.Author, '测试作者');

  const content = 'BT /F1 12 Tf 72 720 Td (Metadata OK) Tj ET\n';
  const pdfPath = writePdf(
    dir,
    'info-bom.pdf',
    assemblePdf(
      [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>',
        `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
        dict,
      ],
      { rootNum: 1, infoNum: 5 }
    )
  );
  const res = await inspectPdfFile(pdfPath);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.pdf.info.Title, '季度中文标题');
  assert.equal(res.pdf.info.Author, '测试作者');
});

test('inspectPdfFile ignores /URI /Encrypt false positives and reaches body text past >16 font streams, >400 DCTDecode streams, and nested /DecodeParms', async (t) => {
  const dir = useTempDir(t, 'win-explorer-pdf-streams-');

  // 1. /URI (https://example.com/Encrypt) must NOT trigger encrypted: true.
  const uriContent = 'BT /F1 12 Tf 72 720 Td (Public Link Document) Tj ET\n';
  const uriPdf = writePdf(
    dir,
    'uri-encrypt.pdf',
    assemblePdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Annots [4 0 R] /Contents 5 0 R >>',
      '<< /Type /Annot /Subtype /Link /A << /S /URI /URI (https://example.com/Encrypt) >> >>',
      `<< /Length ${uriContent.length} >>\nstream\n${uriContent}\nendstream`,
    ])
  );
  const uriRes = await inspectPdfFile(uriPdf);
  assert.equal(uriRes.ok, true, JSON.stringify(uriRes));
  assert.equal(uriRes.pdf.encrypted, false, '/URI containing /Encrypt must not be flagged as encrypted');
  assert.equal(uriRes.pdf.hasText, true);
  assert.ok(uriRes.pdf.text.includes('Public Link Document'));

  // 1b. Compact inline /Encrypt<<...>> without intervening whitespace MUST be detected as encrypted.
  const compactEncPdf = writePdf(
    dir,
    'compact-inline-encrypt.pdf',
    Buffer.from(
      '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Size 4/Root 1 0 R/Encrypt<</Filter/Standard/V 2/R 3/Length 128/P -4>>>>\n%%EOF\n',
      'latin1'
    )
  );
  const compactEncRes = await inspectPdfFile(compactEncPdf);
  assert.equal(compactEncRes.ok, true, JSON.stringify(compactEncRes));
  assert.equal(compactEncRes.pdf.encrypted, true, 'compact inline /Encrypt<<...>> must be detected as encrypted');
  assert.equal(compactEncRes.pdf.canRenderPages, false);

  // 2. >16 font streams (/Length1 + /Subtype /Type1C) + >400 /DCTDecode image streams + nested /DecodeParms Flate stream.
  const fakeFont = zlib.deflateSync(Buffer.from('BT (SKIPPED_FONT) Tj ET', 'latin1'));
  const realBody = zlib.deflateSync(Buffer.from('BT /F1 12 Tf 72 720 Td (Body After 430 Skipped Streams) Tj ET\n', 'latin1'));
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '', // placeholder for Page object filled once we know final content obj num
  ];
  for (let i = 0; i < 10; i += 1) {
    objects.push(`<< /Length1 256 /Filter /FlateDecode /Length ${fakeFont.length} >>\nstream\n${fakeFont.toString('latin1')}\nendstream`);
  }
  for (let i = 0; i < 10; i += 1) {
    objects.push(`<< /Subtype /Type1C /Filter /FlateDecode /Length ${fakeFont.length} >>\nstream\n${fakeFont.toString('latin1')}\nendstream`);
  }
  for (let i = 0; i < 410; i += 1) {
    objects.push('<< /Subtype /Image /Filter /DCTDecode /Length 8 >>\nstream\nFAKEJPEG\nendstream');
  }
  // Place /DecodeParms << /Predictor 12 >> AFTER /Filter /FlateDecode to exercise balanced outer-dict parsing.
  objects.push(
    `<< /Filter /FlateDecode /Length ${realBody.length} /DecodeParms << /Predictor 12 >> >>\nstream\n${realBody.toString('latin1')}\nendstream`
  );
  const contentObjNum = objects.length;
  objects[2] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentObjNum} 0 R >>`;

  const heavyPdf = writePdf(dir, 'heavy-skipped.pdf', assemblePdf(objects));
  const heavyRes = await inspectPdfFile(heavyPdf);
  assert.equal(heavyRes.ok, true, JSON.stringify(heavyRes));
  assert.equal(heavyRes.pdf.hasText, true);
  assert.ok(heavyRes.pdf.text.includes('Body After 430 Skipped Streams'), `got: ${JSON.stringify(heavyRes.pdf.text)}`);
  assert.equal(heavyRes.pdf.text.includes('SKIPPED_FONT'), false);
});

test('inspectPdfFile handles 1-byte CMap, odd-length literal with 2-byte CMap, TJ strings with ], and TD/quote/Tm line breaks', async (t) => {
  const dir = useTempDir(t, 'win-explorer-pdf-ops-');

  // 1. 1-byte CMap (<01> -> '中', <02> -> '文').
  const oneByteCmap = 'begincmap\n2 beginbfchar\n<01> <4E2D>\n<02> <6587>\nendbfchar\nendcmap\n';
  const oneByteContent = 'BT /F1 12 Tf 72 720 Td <0102> Tj ET\n';
  const oneBytePdf = writePdf(
    dir,
    'cmap-1byte.pdf',
    assemblePdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R >>',
      `<< /Length ${oneByteCmap.length} >>\nstream\n${oneByteCmap}\nendstream`,
      `<< /Length ${oneByteContent.length} >>\nstream\n${oneByteContent}\nendstream`,
    ])
  );
  const oneByteRes = await inspectPdfFile(oneBytePdf);
  assert.equal(oneByteRes.ok, true, JSON.stringify(oneByteRes));
  assert.equal(oneByteRes.pdf.text, '中文');

  // 2. Odd-length literal (ABC) alongside 2-byte CMap + TJ containing literal ']' + TD / ' / " / Tm newlines.
  const twoByteCmap = 'begincmap\n1 beginbfchar\n<0001> <4E2D>\nendbfchar\nendcmap\n';
  const opsContent = [
    'BT',
    '/F1 12 Tf',
    '1 0 0 1 72 720 Tm',
    '(ABC) Tj',
    '0 -16 TD',
    '[(a]b) -10 (c)] TJ',
    "(LineQuote) '",
    '1 2 (LineDblQuote) "',
    '1 0 0 1 72 640 Tm',
    '(LineTm) Tj',
    'ET',
  ].join('\n');
  const opsPdf = writePdf(
    dir,
    'ops-edge.pdf',
    assemblePdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R >>',
      `<< /Length ${twoByteCmap.length} >>\nstream\n${twoByteCmap}\nendstream`,
      `<< /Length ${opsContent.length} >>\nstream\n${opsContent}\nendstream`,
    ])
  );
  const opsRes = await inspectPdfFile(opsPdf);
  assert.equal(opsRes.ok, true, JSON.stringify(opsRes));
  assert.deepEqual(opsRes.pdf.text.split('\n'), [
    'ABC',
    'a]bc',
    'LineQuote',
    'LineDblQuote',
    'LineTm',
  ]);
});

test('inspectPdfFile disables WinRT rendering for local symlink resolving to remote UNC and reports realpath timeout', async (t) => {
  const dir = useTempDir(t, 'win-explorer-pdf-remote-sym-');
  t.after(() => resetRemoteProbeState());
  resetRemoteProbeState();

  const pdfBuf = buildMinimalOnePagePdf();
  const localLinkPdf = writePdf(dir, 'link-to-remote.pdf', pdfBuf);
  const remoteUncPdf = '\\\\nas\\share\\doc.pdf';

  const origRealpath = fs.promises.realpath;
  const origOpen = fs.promises.open;
  const origLstat = fs.promises.lstat;
  const origReadlink = fs.promises.readlink;

  // 1. Local path resolving via realpath to remote UNC -> canRenderPages === false, remote === true.
  const rpMock1 = t.mock.method(fs.promises, 'realpath', async (p, ...rest) => {
    if (p === localLinkPdf) return remoteUncPdf;
    return origRealpath.call(fs.promises, p, ...rest);
  });
  const openMock1 = t.mock.method(fs.promises, 'open', async (p, ...rest) => {
    if (p === remoteUncPdf) return origOpen.call(fs.promises, localLinkPdf, ...rest);
    return origOpen.call(fs.promises, p, ...rest);
  });

  const remoteSymRes = await inspectPdfFile(localLinkPdf, {
    knownDrives: SAMPLE_DRIVES,
    prefetchedMeta: {
      exists: true,
      isDirectory: false,
      isBrokenLink: false,
      size: pdfBuf.length,
    },
  });
  assert.equal(remoteSymRes.ok, true, JSON.stringify(remoteSymRes));
  assert.equal(remoteSymRes.pdf.remote, true);
  assert.equal(remoteSymRes.pdf.canRenderPages, false);
  assert.ok(remoteSymRes.pdf.text.includes('Hello WinRT PDF'));
  rpMock1.mock.restore();
  openMock1.mock.restore();

  // 2. Local symlink pointing to remote UNC with hanging realpath -> { ok: false, timedOut: true }.
  resetRemoteProbeState();
  const lstatMock = t.mock.method(fs.promises, 'lstat', async (p, ...rest) => {
    if (p === localLinkPdf) return { isSymbolicLink: () => true };
    return origLstat.call(fs.promises, p, ...rest);
  });
  const readlinkMock = t.mock.method(fs.promises, 'readlink', async (p, ...rest) => {
    if (p === localLinkPdf) return remoteUncPdf;
    return origReadlink.call(fs.promises, p, ...rest);
  });
  const slowRpMock = t.mock.method(fs.promises, 'realpath', async (p, ...rest) => {
    if (p === localLinkPdf) {
      await new Promise((r) => setTimeout(r, 200));
      return remoteUncPdf;
    }
    return origRealpath.call(fs.promises, p, ...rest);
  });

  const timedRes = await inspectPdfFile(localLinkPdf, {
    knownDrives: SAMPLE_DRIVES,
    remoteTimeoutMs: 40,
  });
  assert.equal(timedRes.ok, false);
  assert.equal(timedRes.timedOut, true);
  assert.match(timedRes.error, /超时/);

  slowRpMock.mock.restore();
  readlinkMock.mock.restore();
  lstatMock.mock.restore();
});
