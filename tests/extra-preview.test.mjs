import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { TARGETS } from '../scripts/build-ui.mjs';
import { buildExtraEnginesScript } from '../scripts/bundle-extra-preview.mjs';
import { detectBinaryFormat, formatHexDumpLines } from '../server/binary-inspect.mjs';
import { listArchiveFile, readArchiveEntryFile } from '../server/archive-inspect.mjs';
import { readFileChunk, readQuickLookPreview } from '../server/file-preview.mjs';
import { createMediaServer } from '../server/media-server.mjs';
import { inspectPdfFile, looksLikeMojibake, parseToUnicodeCMap } from '../server/pdf-inspect.mjs';
import { WinShellWorker } from '../server/shell.mjs';
import { inspectSqliteFile } from '../server/sqlite-inspect.mjs';
import { createStateStore } from '../server/state.mjs';
import { createQuestionStore } from '../server/questions.mjs';
import { createBrowserService } from '../server/fs-browse.mjs';
import { createToolHandler } from '../server/tools/index.mjs';
import { createPageSandbox } from './helpers/dom-sandbox.mjs';

const flush = () => new Promise((resolve) => setImmediate(resolve));

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'win-exp-extra-'));
}

function makeHarness(tmpDir, { mediaServer = null } = {}) {
  const stateStore = createStateStore(path.join(tmpDir, 'state.json'));
  const questionStore = createQuestionStore(path.join(tmpDir, 'questions.json'));
  const shell = {
    warmUp() {},
    getDrives: async () => [{ path: `${path.parse(tmpDir).root}`, label: 'Temp', isNetwork: false }],
    getCachedDrives: () => [{ path: `${path.parse(tmpDir).root}`, label: 'Temp', isNetwork: false }],
  };
  const browserService = createBrowserService({
    stateStore,
    getDrives: shell.getDrives,
    getCachedDrives: shell.getCachedDrives,
  });
  return createToolHandler({
    stateStore,
    questionStore,
    pastedImagesDir: path.join(tmpDir, 'pasted'),
    mediaServer,
    shell,
    browserService,
  });
}

function crc32Buf(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let b = 0; b < 8; b += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildTestZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const comp = zlib.deflateRawSync(raw);
    const crc = crc32Buf(raw);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6); // UTF-8
    lfh.writeUInt16LE(8, 8); // deflate
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(comp.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);

    localParts.push(lfh, nameBuf, comp);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(8, 10);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(comp.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(offset, 42);

    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + comp.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function makeSimpleXmlDomParser() {
  function parseAttributes(attrStr) {
    const attrs = [];
    for (const m of attrStr.matchAll(/([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      const name = m[1];
      const localName = name.includes(':') ? name.split(':').pop() : name;
      const value = (m[2] ?? m[3] ?? '')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"');
      attrs.push({ name, localName, value });
    }
    return attrs;
  }

  function createEl(tagName) {
    const localName = tagName.includes(':') ? tagName.split(':').pop() : tagName;
    const node = {
      nodeType: 1,
      nodeName: tagName,
      localName,
      attributes: [],
      childNodes: [],
      get textContent() {
        return this.childNodes
          .map((c) => (c.nodeType === 3 ? c.textContent : c.textContent))
          .join('');
      },
      getElementsByTagName(name) {
        const out = [];
        const walk = (cur) => {
          for (const ch of cur.childNodes) {
            if (ch.nodeType === 1) {
              if (name === '*' || ch.nodeName === name || ch.localName === name) out.push(ch);
              walk(ch);
            }
          }
        };
        walk(this);
        return out;
      },
      getElementsByTagNameNS(_ns, name) {
        return this.getElementsByTagName(name);
      },
    };
    return node;
  }

  return class SimpleDOMParser {
    parseFromString(xml) {
      const root = createEl('#document');
      const stack = [root];
      const tokenRe = /<(\/?)([A-Za-z_?][\w:.-]*)([^>]*?)(\/?)>|([^<]+)/g;
      let m;
      while ((m = tokenRe.exec(xml)) !== null) {
        if (m[5] !== undefined) {
          const text = m[5].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
          stack[stack.length - 1].childNodes.push({ nodeType: 3, textContent: text });
          continue;
        }
        const isClose = m[1] === '/';
        const tag = m[2];
        const attrRaw = m[3] || '';
        const selfClose = m[4] === '/' || tag.startsWith('?');
        if (tag.startsWith('?')) continue;
        if (isClose) {
          if (stack.length > 1) stack.pop();
          continue;
        }
        const el = createEl(tag);
        el.attributes = parseAttributes(attrRaw);
        stack[stack.length - 1].childNodes.push(el);
        if (!selfClose) stack.push(el);
      }
      return root;
    }
  };
}

test('server binary-inspect identifies PE, WASM, PSD, MOC3, 7z and formats hex dump', () => {
  const pe = Buffer.alloc(128);
  pe.write('MZ', 0, 'ascii');
  pe.writeUInt32LE(0x40, 0x3c);
  pe.write('PE\0\0', 0x40, 'ascii');
  pe.writeUInt16LE(0x8664, 0x44);
  pe.writeUInt16LE(5, 0x46);
  const peInfo = detectBinaryFormat(pe, '.exe');
  assert.ok(peInfo);
  assert.match(peInfo.label, /PE/);
  assert.ok(peInfo.details.some((d) => d.value.includes('x64')));

  const wasm = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  assert.match(detectBinaryFormat(wasm, '.wasm').label, /WebAssembly/);

  const psd = Buffer.alloc(32);
  psd.write('8BPS', 0, 'ascii');
  psd.writeUInt16BE(1, 4);
  psd.writeUInt16BE(4, 12);
  psd.writeUInt32BE(1080, 14);
  psd.writeUInt32BE(1920, 18);
  psd.writeUInt16BE(8, 22);
  const psdInfo = detectBinaryFormat(psd, '.psd');
  assert.ok(psdInfo.details.some((d) => d.value.includes('1920 × 1080')));

  const moc3 = Buffer.from([0x4d, 0x4f, 0x43, 0x33, 0x04, 0x00]);
  assert.match(detectBinaryFormat(moc3, '.moc3').label, /Live2D/);

  const sevenZip = Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04]);
  assert.match(detectBinaryFormat(sevenZip, '.7z').label, /7-Zip/);

  const dump = formatHexDumpLines(Buffer.from('HelloWorld12345678', 'ascii'), 32);
  assert.equal(dump.lines.length, 2);
  assert.match(dump.lines[0], /^00000000\s+48 65 6c 6c/);
  assert.ok(dump.lines[0].includes('|HelloWorld123456|'));
});

test('server inspectPdfFile and readQuickLookPreview extract PDF metadata and FlateDecode text', async () => {
  const tmpDir = makeTempDir();
  try {
    const pdfPath = path.join(tmpDir, 'sample.pdf');
    const contentStream = zlib.deflateSync(Buffer.from('BT /F1 12 Tf (Hello Antigravity PDF) Tj ET', 'latin1'));
    const rawPdf = Buffer.concat([
      Buffer.from(
        '%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
          '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n' +
          '3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n' +
          `4 0 obj << /Length ${contentStream.length} /Filter /FlateDecode >>\nstream\n`,
        'latin1'
      ),
      contentStream,
      Buffer.from(
        '\nendstream\nendobj\n5 0 obj << /Title (Test Spec) /Author (Jiminai) >> endobj\n%%EOF\n',
        'latin1'
      ),
    ]);
    fs.writeFileSync(pdfPath, rawPdf);

    const direct = await inspectPdfFile(pdfPath, rawPdf.length);
    assert.equal(direct.ok, true);
    assert.equal(direct.pdf.version, '1.7');
    assert.equal(direct.pdf.pageCount, 1);
    assert.equal(direct.pdf.info.Title, 'Test Spec');
    assert.equal(direct.pdf.info.Author, 'Jiminai');
    assert.match(direct.pdf.text, /Hello Antigravity PDF/);

    const ql = await readQuickLookPreview(pdfPath);
    assert.equal(ql.ok, true);
    assert.equal(ql.preview.kind, 'pdf');
    assert.match(ql.preview.pdf.text, /Hello Antigravity PDF/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('server inspectSqliteFile, read_file_chunk, and query_sqlite_preview work cleanly', async () => {
  const tmpDir = makeTempDir();
  try {
    const dbPath = path.join(tmpDir, 'test.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, payload BLOB);');
    db.exec("INSERT INTO items (name, payload) VALUES ('alpha', X'010203'), ('beta', NULL);");
    db.exec('CREATE TABLE logs (id INTEGER PRIMARY KEY, msg TEXT);');
    db.exec("INSERT INTO logs (msg) VALUES ('boot ok');");
    db.close();

    const ql = await readQuickLookPreview(dbPath);
    assert.equal(ql.ok, true);
    assert.equal(ql.preview.kind, 'sqlite');
    assert.equal(ql.preview.sqlite.tables.length, 2);
    assert.equal(ql.preview.sqlite.activeTable, 'items');
    assert.equal(ql.preview.sqlite.rows.length, 2);
    assert.equal(ql.preview.sqlite.rows[0][2], '[BLOB 3 B]');
    assert.equal(ql.preview.sqlite.rows[1][2], null);

    const handle = makeHarness(tmpDir);
    const page2 = await handle('query_sqlite_preview', { path: dbPath, table: 'logs', offset: 0, limit: 10 });
    assert.equal(page2.isError, undefined);
    assert.equal(page2.structuredContent.sqlite.activeTable, 'logs');
    assert.equal(page2.structuredContent.sqlite.rows[0][1], 'boot ok');

    // Non-SQLite .db falls back gracefully without crashing.
    const fakeDb = path.join(tmpDir, 'Thumbs.db');
    fs.writeFileSync(fakeDb, Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]));
    const fakeRes = await inspectSqliteFile(fakeDb);
    assert.equal(fakeRes.ok, false);
    assert.equal(fakeRes.notSqlite, true);
    const fakeQl = await readQuickLookPreview(fakeDb);
    assert.equal(fakeQl.preview.kind, 'binary');
    assert.match(fakeQl.preview.magic.label, /OLE2/);

    // Chunked binary read
    const binPath = path.join(tmpDir, 'chunk.bin');
    const payload = Buffer.from('ABCDEFGHIJ0123456789', 'ascii');
    fs.writeFileSync(binPath, payload);
    const c1 = await readFileChunk(binPath, { offset: 0, length: 10 });
    assert.equal(c1.ok, true);
    assert.equal(c1.eof, false);
    assert.equal(Buffer.from(c1.base64, 'base64').toString('ascii'), 'ABCDEFGHIJ');
    const c2 = await handle('read_file_chunk', { path: binPath, offset: 10, length: 10 });
    assert.equal(c2.isError, undefined);
    assert.equal(c2.structuredContent.eof, true);
    assert.equal(Buffer.from(c2.structuredContent.base64, 'base64').toString('ascii'), '0123456789');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('client WinExplorerExtraEngines and WinExplorerExtraPreview parse OOXML, CSV, subtitles, 3D, TOML, HEX, VCD, DFU, ZIP', async () => {
  const ctx = vm.createContext({
    window: {},
    TextDecoder,
    TextEncoder,
    Uint8Array,
    Float32Array,
    Int32Array,
    DataView,
    ArrayBuffer,
    DOMParser: makeSimpleXmlDomParser(),
    DecompressionStream: globalThis.DecompressionStream,
    Blob: globalThis.Blob,
    URL: { createObjectURL: () => 'blob:mock-1', revokeObjectURL: () => {} },
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
  });
  vm.runInContext(`(function(){\n${buildExtraEnginesScript()}\n})();`, ctx);
  vm.runInContext(
    `(function(){\nwindow.WinExplorerUtils = { formatSize: (n)=>String(n), formatFullTime: (n)=>String(n), openModalDialog: ()=>{}, closeModalDialog: ()=>{} };\n})();`,
    ctx
  );
  const extraJs = fs.readFileSync(
    path.join(process.cwd(), 'ui', 'shared', 'extra-preview.js'),
    'utf8'
  );
  vm.runInContext(`(function(){\n${extraJs}\n})();`, ctx);

  const api = ctx.window.WinExplorerExtraPreview;
  const eng = ctx.window.WinExplorerExtraEngines;
  assert.equal(api.isExtraPreviewFile({ name: 'mesh.glb', ext: '.glb' }), true);
  assert.equal(api.isExtraPreviewFile({ name: 'bundle.tar.gz', ext: '.gz' }), true);
  assert.equal(api.isExtraPreviewFile({ name: 'notes.md', ext: '.md' }), false);

  // CSV
  const csv = api.parseCsvTsv('name,note\n"Alice","line1\nline2"\nBob,"hi ""world"""', '.csv');
  assert.equal(csv.rows.length, 3);
  assert.equal(csv.rows[1][1], 'line1\nline2');
  assert.equal(csv.rows[2][1], 'hi "world"');

  // Subtitles
  const srt = api.parseSubtitle('1\n00:00:01,000 --> 00:00:03,500\n<b>Hello</b>\n\n2\n00:00:04,000 --> 00:00:06,000\nWorld', '.srt');
  assert.equal(srt.format, 'SRT');
  assert.equal(srt.cues.length, 2);
  assert.equal(srt.cues[0].text, 'Hello');

  // Vendored 3D STL
  const stl = eng.parseModel(
    'tri.stl',
    Buffer.from('solid tri\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid tri\n')
  );
  assert.equal(stl.counts.triangles, 1);

  // Vendored TOML
  const toml = eng.parseToml('[server]\nport = 8080\nhost = "localhost"');
  assert.equal(toml.ok, true);
  assert.equal(toml.counts.keys, 2);

  // Vendored Intel HEX
  const hex = eng.parseIntelHex(':020000040000FA\n:0400000001020304F2\n:00000001FF\n');
  assert.equal(hex.ok, true);
  assert.equal(hex.dataBytes, 4);

  // Vendored VCD
  const vcd = eng.parseVcd('$timescale 1ns $end\n$var wire 1 ! clk $end\n$enddefinitions $end\n#0\n0!\n#10\n1!\n');
  assert.equal(vcd.ok, true);
  assert.equal(vcd.signals.length, 1);

  // Synthetic DOCX
  const docxBuf = buildTestZip([
    {
      name: 'word/document.xml',
      data: '<w:document><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Hello Docx</w:t></w:r></w:p></w:body></w:document>',
    },
  ]);
  const docxParsed = await api.parseOfficeDocx(new Uint8Array(docxBuf), []);
  assert.equal(docxParsed.blocks[0].heading, 1);
  assert.equal(docxParsed.blocks[0].runs[0].text, 'Hello Docx');

  // Synthetic XLSX
  const xlsxBuf = buildTestZip([
    {
      name: 'xl/workbook.xml',
      data: '<workbook><sheets><sheet name="Sales" sheetId="1" r:id="rId1"/></sheets></workbook>',
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    },
    {
      name: 'xl/sharedStrings.xml',
      data: '<sst><si><t>Product</t></si><si><t>Qty</t></si></sst>',
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      data: '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Apple</t></is></c><c r="B2"><v>42</v></c></row></sheetData></worksheet>',
    },
  ]);
  const xlsxParsed = await api.parseOfficeXlsx(new Uint8Array(xlsxBuf));
  assert.equal(xlsxParsed.sheets[0].name, 'Sales');
  assert.deepEqual([...xlsxParsed.sheets[0].rows[0]], ['Product', 'Qty']);
  assert.deepEqual([...xlsxParsed.sheets[0].rows[1]], ['Apple', '42']);

  // Synthetic PPTX
  const pptxBuf = buildTestZip([
    {
      name: 'ppt/presentation.xml',
      data: '<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>',
    },
    {
      name: 'ppt/_rels/presentation.xml.rels',
      data: '<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>',
    },
    {
      name: 'ppt/slides/slide1.xml',
      data: '<p:sld><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Deck Title</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:txBody><a:p><a:r><a:t>Bullet One</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
    },
  ]);
  const pptxParsed = await api.parseOfficePptx(new Uint8Array(pptxBuf), []);
  assert.equal(pptxParsed.slides.length, 1);
  assert.equal(pptxParsed.slides[0].title, 'Deck Title');
  assert.equal(pptxParsed.slides[0].blocks[0], 'Bullet One');
});

test('built inline and browser surfaces smart-route extra formats to Quick Look while keeping native formats on toggle-aux-pane', async () => {
  const inlineTarget = TARGETS.find((t) => t.name === 'inline');
  const env = createPageSandbox(inlineTarget, { loadScripts: false, strictIds: true });
  env.sandbox.atob = (s) => Buffer.from(s, 'base64').toString('binary');
  env.loadBuiltHtml(inlineTarget.outPath);

  const initMsg = env.posted.find((m) => m.method === 'ui/initialize');
  env.emitWindowMessage({
    jsonrpc: '2.0',
    id: initMsg.id,
    result: { hostCapabilities: { updateModelContext: {}, message: {} }, hostContext: { theme: 'light' } },
  });
  await flush();

  env.emitWindowMessage({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-result',
    params: {
      structuredContent: {
        title: '混合格式',
        sourceDir: 'D:\\repo',
        maxVisible: 5,
        items: [
          { name: 'code.ts', path: 'D:\\repo\\code.ts', exists: true, isDirectory: false, size: 120, ext: '.ts', fileUri: 'file:///D:/repo/code.ts' },
          { name: 'model.stl', path: 'D:\\repo\\model.stl', exists: true, isDirectory: false, size: 200, ext: '.stl', fileUri: 'file:///D:/repo/model.stl' },
          { name: 'spec.pdf', path: 'D:\\repo\\spec.pdf', exists: true, isDirectory: false, size: 400, ext: '.pdf', fileUri: 'file:///D:/repo/spec.pdf' },
        ],
      },
    },
  });

  const rows = env.elements.get('list').querySelectorAll('.row');
  assert.equal(rows.length, 3);

  // 1) Native .ts routes to toggle-aux-pane
  rows[0].querySelector('.mini-btn.preview').dispatch('click');
  const auxCall = env.posted.filter((m) => m.method === 'com.google.antigravity/toggle-aux-pane').at(-1);
  assert.ok(auxCall);
  assert.equal(auxCall.params.uri, 'file:///D:/repo/code.ts');

  // 2) .stl smart-routes to enhanced Quick Look (read_file_chunk), NOT toggle-aux-pane
  const auxCountBefore = env.posted.filter((m) => m.method === 'com.google.antigravity/toggle-aux-pane').length;
  rows[1].querySelector('.mini-btn.preview').dispatch('click');
  assert.equal(env.elements.get('quick-look-dialog').open, true);
  assert.equal(env.posted.filter((m) => m.method === 'com.google.antigravity/toggle-aux-pane').length, auxCountBefore);
  const chunkReq = env.posted.filter((m) => m.method === 'tools/call' && m.params.name === 'read_file_chunk').at(-1);
  assert.ok(chunkReq);
  assert.equal(chunkReq.params.arguments.path, 'D:\\repo\\model.stl');

  // Reply chunk with valid ASCII STL and verify rendered stats
  const stlBytes = Buffer.from('solid s\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid s\n');
  env.emitWindowMessage({
    jsonrpc: '2.0',
    id: chunkReq.id,
    result: {
      structuredContent: {
        ok: true,
        name: 'model.stl',
        ext: '.stl',
        totalSize: stlBytes.length,
        offset: 0,
        bytesRead: stlBytes.length,
        eof: true,
        base64: stlBytes.toString('base64'),
      },
    },
  });
  await flush();
  assert.match(env.elements.get('ql-body').textContent, /STL · 1 三角形/);

  // 3) .pdf smart-routes to preview_file_content inside Quick Look
  rows[2].querySelector('.mini-btn.preview').dispatch('click');
  const pdfReq = env.posted.filter((m) => m.method === 'tools/call' && m.params.name === 'preview_file_content').at(-1);
  assert.ok(pdfReq);
  assert.equal(pdfReq.params.arguments.path, 'D:\\repo\\spec.pdf');
});

function buildSimpleTarGz(entries) {
  const blocks = [];
  for (const { name, data } of entries) {
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const hdr = Buffer.alloc(512, 0);
    Buffer.from(name, 'utf8').copy(hdr, 0, 0, 100);
    Buffer.from('0000644\0', 'ascii').copy(hdr, 100);
    Buffer.from('0000000\0', 'ascii').copy(hdr, 108);
    Buffer.from('0000000\0', 'ascii').copy(hdr, 116);
    Buffer.from(`${payload.length.toString(8).padStart(11, '0')}\0`, 'ascii').copy(hdr, 124);
    Buffer.from('00000000000\0', 'ascii').copy(hdr, 136);
    Buffer.from('        ', 'ascii').copy(hdr, 148);
    hdr[156] = '0'.charCodeAt(0);
    Buffer.from('ustar\0', 'ascii').copy(hdr, 257);
    Buffer.from('00', 'ascii').copy(hdr, 263);
    let csum = 0;
    for (let i = 0; i < 512; i += 1) csum += hdr[i];
    Buffer.from(`${csum.toString(8).padStart(6, '0')}\0 `, 'ascii').copy(hdr, 148);

    blocks.push(hdr, payload);
    const rem = payload.length % 512;
    if (rem > 0) blocks.push(Buffer.alloc(512 - rem, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

function buildValidOnePagePdf(textBody) {
  const objs = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj\n',
    '4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n',
    `5 0 obj << /Length ${Buffer.byteLength(textBody, 'latin1')} >>\nstream\n${textBody}\nendstream\nendobj\n`,
  ];
  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += obj;
  }
  const xrefPos = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

test('media-server streams 200 OK, 206 Partial Content Ranges, and 416/404 responses', async () => {
  const tmpDir = makeTempDir();
  const mediaServer = createMediaServer();
  try {
    const videoPath = path.join(tmpDir, 'sample.mp4');
    const bytes = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz', 'ascii');
    fs.writeFileSync(videoPath, bytes);

    const handle = makeHarness(tmpDir, { mediaServer });
    const toolRes = await handle('create_media_stream_url', { path: videoPath });
    assert.equal(toolRes.isError, undefined);
    const sc = toolRes.structuredContent;
    assert.equal(sc.ok, true);
    assert.equal(sc.mime, 'video/mp4');
    assert.equal(sc.totalSize, bytes.length);
    assert.match(sc.url, /^http:\/\/127\.0\.0\.1:\d+\/media\/[0-9a-f]+\/sample\.mp4$/);

    // 200 full fetch
    const r200 = await fetch(sc.url);
    assert.equal(r200.status, 200);
    assert.equal(r200.headers.get('accept-ranges'), 'bytes');
    assert.equal(r200.headers.get('cross-origin-resource-policy'), 'cross-origin');
    assert.equal(await r200.text(), bytes.toString('ascii'));

    // 206 partial Range fetch
    const r206 = await fetch(sc.url, { headers: { Range: 'bytes=10-19' } });
    assert.equal(r206.status, 206);
    assert.equal(r206.headers.get('content-range'), `bytes 10-19/${bytes.length}`);
    assert.equal(await r206.text(), 'ABCDEFGHIJ');

    // 416 out-of-range
    const r416 = await fetch(sc.url, { headers: { Range: 'bytes=9999-10000' } });
    assert.equal(r416.status, 416);

    // 404 bogus token
    const origin = mediaServer.getOrigin();
    const r404 = await fetch(`${origin}/media/${'0'.repeat(48)}/missing.mp4`);
    assert.equal(r404.status, 404);
  } finally {
    mediaServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('archive-inspect lists and extracts single entries from ZIP and TAR.GZ without full load', async () => {
  const tmpDir = makeTempDir();
  try {
    const zipPath = path.join(tmpDir, 'bundle.zip');
    const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    const zipBuf = buildTestZip([
      { name: 'docs/readme.txt', data: 'Hello Server Archive' },
      { name: 'img/dot.png', data: tinyPng },
    ]);
    fs.writeFileSync(zipPath, zipBuf);

    const handle = makeHarness(tmpDir);
    const listed = await handle('list_archive_entries', { path: zipPath });
    assert.equal(listed.isError, undefined);
    assert.equal(listed.structuredContent.format, 'zip');
    assert.equal(listed.structuredContent.entries.length, 2);

    const txtEntry = await handle('read_archive_entry', { path: zipPath, entryPath: 'docs/readme.txt' });
    assert.equal(txtEntry.structuredContent.kind, 'text');
    assert.equal(txtEntry.structuredContent.text, 'Hello Server Archive');

    const imgEntry = await handle('read_archive_entry', { path: zipPath, entryPath: 'img/dot.png' });
    assert.equal(imgEntry.structuredContent.kind, 'image');
    assert.match(imgEntry.structuredContent.dataUrl, /^data:image\/png;base64,/);

    const tgzPath = path.join(tmpDir, 'bundle.tar.gz');
    fs.writeFileSync(tgzPath, buildSimpleTarGz([
      { name: 'src/app.js', data: 'console.log("tgz ok");\n' },
      { name: 'notes.md', data: '# Title\n' },
    ]));
    const tgzListed = await listArchiveFile(tgzPath);
    assert.equal(tgzListed.ok, true);
    assert.equal(tgzListed.format, 'tar.gz');
    assert.equal(tgzListed.entries.length, 2);

    const tgzEntry = await readArchiveEntryFile(tgzPath, 'src/app.js');
    assert.equal(tgzEntry.ok, true);
    assert.equal(tgzEntry.kind, 'text');
    assert.match(tgzEntry.text, /tgz ok/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('pdf-inspect decodes /ToUnicode CMap text and suppresses CID mojibake', async () => {
  const tmpDir = makeTempDir();
  try {
    const sampleMojibake = 'ÂG®]\r…!±µ\r\r6Í\r4ö7\r"d6ï\r\r"dg\rWÄ0h?ñÅ\rÖ6Í4ö7\x830ÎWÃ\r7CX\r\r#v+¿®\tF\rÃ\r"D*3g\r\r$æ@W\r!«\rÄ\r#â\tFW\r!«\rÅ\r$/!±¼';
    assert.equal(looksLikeMojibake(sampleMojibake), true);
    assert.equal(looksLikeMojibake('Hello Antigravity PDF 1.7 specification.'), false);
    assert.equal(looksLikeMojibake('测试中文 PDF 文档正常提取'), false);

    // Build a PDF with a /ToUnicode CMap stream mapping <0001><0002> -> "测试"
    const cmapStream = zlib.deflateSync(
      Buffer.from(
        '/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n2 beginbfchar\n<0001> <6D4B>\n<0002> <8BD5>\nendbfchar\nendcmap\n',
        'latin1'
      )
    );
    const textStream = zlib.deflateSync(Buffer.from('BT /F1 12 Tf <00010002> Tj ET', 'latin1'));
    const cmapPdf = Buffer.concat([
      Buffer.from(`%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R >> endobj\n4 0 obj << /Length ${cmapStream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      cmapStream,
      Buffer.from(`\nendstream\nendobj\n5 0 obj << /Length ${textStream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      textStream,
      Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const cmapPdfPath = path.join(tmpDir, 'cmap.pdf');
    fs.writeFileSync(cmapPdfPath, cmapPdf);
    const cmapParsed = await inspectPdfFile(cmapPdfPath, cmapPdf.length);
    assert.equal(cmapParsed.ok, true);
    assert.equal(cmapParsed.pdf.hasText, true);
    assert.equal(cmapParsed.pdf.text, '测试');

    const badPdfPath = path.join(tmpDir, 'bad-cid.pdf');
    const badStream = zlib.deflateSync(Buffer.from(`BT /F1 12 Tf (${sampleMojibake.replace(/[()\\]/g, '')}) Tj ET`, 'latin1'));
    const badPdf = Buffer.concat([
      Buffer.from(`%PDF-1.6\n1 0 obj << /Type /Page >> endobj\n2 0 obj << /Length ${badStream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      badStream,
      Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    fs.writeFileSync(badPdfPath, badPdf);
    const badParsed = await inspectPdfFile(badPdfPath, badPdf.length);
    assert.equal(badParsed.ok, true);
    assert.equal(badParsed.pdf.hasText, false);
    assert.equal(badParsed.pdf.textUnreadable, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

if (process.platform === 'win32') {
  test('win-shell-helper.ps1 renders real PDF page via WinRT PdfDocument', async () => {
    const tmpDir = makeTempDir();
    const worker = new WinShellWorker();
    try {
      const pdfPath = path.join(tmpDir, 'visual.pdf');
      fs.writeFileSync(pdfPath, buildValidOnePagePdf('BT /F1 24 Tf 40 100 Td (Hello WinRT PDF) Tj ET'));
      const res = await worker.send('render_pdf_page', { path: pdfPath, pageIndex: 0, maxDim: 640 }, 25000);
      assert.equal(res.ok, true);
      assert.equal(res.pageCount, 1);
      assert.equal(res.pageIndex, 0);
      assert.ok(res.width > 0 && res.height > 0);
      assert.match(res.dataUrl, /^data:image\/(?:png|jpeg);base64,/);
    } finally {
      worker.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
}

test('parseOfficeXlsx extracts standard drawing images, WPS DISPIMG, Excel 365 vm images, and xl/media fallback', async () => {
  const ctx = vm.createContext({
    window: {},
    TextDecoder,
    TextEncoder,
    Uint8Array,
    Float32Array,
    Int32Array,
    DataView,
    ArrayBuffer,
    DOMParser: makeSimpleXmlDomParser(),
    DecompressionStream: globalThis.DecompressionStream,
    Blob: globalThis.Blob,
    URL: { createObjectURL: (() => { let n = 0; return () => `blob:img-${++n}`; })(), revokeObjectURL: () => {} },
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
  });
  vm.runInContext(`(function(){\n${buildExtraEnginesScript()}\n})();`, ctx);
  vm.runInContext(
    `(function(){\nwindow.WinExplorerUtils = { formatSize: (n)=>String(n), formatFullTime: (n)=>String(n), openModalDialog: ()=>{}, closeModalDialog: ()=>{} };\n})();`,
    ctx
  );
  const extraJs = fs.readFileSync(path.join(process.cwd(), 'ui', 'shared', 'extra-preview.js'), 'utf8');
  vm.runInContext(`(function(){\n${extraJs}\n})();`, ctx);

  const api = ctx.window.WinExplorerExtraPreview;
  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

  const xlsxBuf = buildTestZip([
    { name: 'xl/workbook.xml', data: '<workbook><sheets><sheet name="Imgs" sheetId="1" r:id="rId1"/></sheets></workbook>' },
    { name: 'xl/_rels/workbook.xml.rels', data: '<Relationships><Relationship Id="rId1" Target="/xl/worksheets/sheet1.xml"/></Relationships>' },
    {
      name: 'xl/worksheets/sheet1.xml',
      data: '<worksheet><sheetData>'
        + '<row r="1"><c r="A1" t="str"><f>DISPIMG("ID_WPS_1",1)</f><v>#NAME?</v></c><c r="B1" vm="1" t="e"><v>#VALUE!</v></c></row>'
        + '</sheetData><drawing r:id="rDrw1"/></worksheet>',
    },
    { name: 'xl/worksheets/_rels/sheet1.xml.rels', data: '<Relationships><Relationship Id="rDrw1" Target="../drawings/drawing1.xml"/></Relationships>' },
    {
      name: 'xl/drawings/drawing1.xml',
      data: '<xdr:wsDr><xdr:twoCellAnchor><xdr:from><xdr:col>2</xdr:col><xdr:row>1</xdr:row></xdr:from><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="1" name="AnchorPic"/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rImg1"/></xdr:blipFill></xdr:pic></xdr:twoCellAnchor></xdr:wsDr>',
    },
    { name: 'xl/drawings/_rels/drawing1.xml.rels', data: '<Relationships><Relationship Id="rImg1" Target="../media/image1.png"/></Relationships>' },
    {
      name: 'xl/cellimages.xml',
      data: '<etc:cellImages><etc:cellImage><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="2" name="ID_WPS_1"/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rWps1"/></xdr:blipFill></xdr:pic></etc:cellImage></etc:cellImages>',
    },
    { name: 'xl/_rels/cellimages.xml.rels', data: '<Relationships><Relationship Id="rWps1" Target="media/image2.png"/></Relationships>' },
    { name: 'xl/metadata.xml', data: '<metadata><valueMetadata count="1"><bk><rc t="1" v="0"/></bk></valueMetadata></metadata>' },
    { name: 'xl/richData/rdrichvalue.xml', data: '<rvData><rv s="0"><v>0</v></rv></rvData>' },
    { name: 'xl/richData/richValueRel.xml', data: '<richValueRels><rel r:id="rVm1"/></richValueRels>' },
    { name: 'xl/richData/_rels/richValueRel.xml.rels', data: '<Relationships><Relationship Id="rVm1" Target="../media/image3.png"/></Relationships>' },
    { name: 'xl/media/image1.png', data: pngBytes },
    { name: 'xl/media/image2.png', data: pngBytes },
    { name: 'xl/media/image3.png', data: pngBytes },
    { name: 'xl/media/unlinked.png', data: pngBytes },
  ]);

  const parsed = await api.parseOfficeXlsx(new Uint8Array(xlsxBuf), []);
  assert.equal(parsed.sheets.length, 1);
  const sh = parsed.sheets[0];
  // All 3 embedded sheet images (drawing anchor + WPS DISPIMG + Excel 365 vm) resolved!
  assert.equal(sh.images.length, 3);
  assert.ok(sh.cellImages.get('0:0')); // A1 DISPIMG
  assert.ok(sh.cellImages.get('0:1')); // B1 Excel 365 vm
  assert.ok(sh.cellImages.get('1:2')); // C2 drawing anchor
  // #NAME? / #VALUE! formula errors suppressed when image is shown
  assert.equal(sh.rows[0][0], '');
  assert.equal(sh.rows[0][1], '');
  // Unlinked xl/media/unlinked.png picked up in workbookImages fallback
  assert.equal(parsed.workbookImages.length, 1);
  assert.equal(parsed.workbookImages[0].caption, 'unlinked.png');
});
