const { formatSize, formatFullTime, openModalDialog, closeModalDialog, flashButtonCopied } = window.WinExplorerUtils;

const MAX_CHUNK_LEN = 1536 * 1024;
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;

const MODEL_EXTS = new Set(['.stl', '.obj', '.ply', '.gltf', '.glb']);
const ARCHIVE_EXTS = new Set([
  '.zip', '.jar', '.war', '.apk', '.tar', '.gz', '.tgz', '.tar.gz',
  '.7z', '.rar', '.xz', '.bz2', '.zst',
]);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.ogg', '.oga', '.m4a', '.aac', '.flac', '.opus']);
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.m4v', '.mov', '.mkv']);
const FONT_EXTS = new Set(['.ttf', '.otf', '.woff', '.woff2']);
const SUBTITLE_EXTS = new Set(['.srt', '.vtt', '.ass', '.ssa']);
const KICAD_EXTS = new Set(['.kicad_sch', '.kicad_pcb']);
const SQLITE_EXTS = new Set(['.sqlite', '.sqlite3', '.db', '.db3']);
const LEGACY_OFFICE_EXTS = new Set(['.doc', '.xls', '.ppt']);
const BINARY_INSPECT_EXTS = new Set([
  '.exe', '.dll', '.msi', '.sys', '.so', '.dylib', '.wasm', '.pyc', '.class',
  '.psd', '.psb', '.ai', '.fig', '.sketch', '.blend', '.fbx', '.dwg', '.dxf',
  '.moc3', '.heic', '.heif', '.raw', '.cr2', '.nef', '.tiff', '.tif',
  '.parquet', '.bin', '.dat', '.iso', '.img',
]);

const AUDIO_MIME = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.opus': 'audio/ogg',
};

const VIDEO_MIME = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
};

const IMAGE_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
};

function getEffectiveExt(item) {
  const name = String((item && (item.name || item.path)) || '').toLowerCase();
  if (name.endsWith('.tar.gz')) return '.tar.gz';
  const raw = String((item && item.ext) || '').toLowerCase();
  if (raw) return raw.startsWith('.') ? raw : `.${raw}`;
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot) : '';
}

function getExtraPreviewKind(item) {
  if (!item || item.isDirectory) return null;
  const ext = getEffectiveExt(item);
  if (!ext) return null;
  if (MODEL_EXTS.has(ext)) return 'model';
  if (ARCHIVE_EXTS.has(ext)) return 'archive';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (FONT_EXTS.has(ext)) return 'font';
  if (SUBTITLE_EXTS.has(ext)) return 'subtitle';
  if (ext === '.toml') return 'toml';
  if (ext === '.hex') return 'ihex';
  if (ext === '.jdx' || ext === '.dx') return 'jcamp';
  if (ext === '.vcd') return 'vcd';
  if (KICAD_EXTS.has(ext)) return 'kicad';
  if (ext === '.dfu') return 'dfu';
  if (ext === '.docx') return 'docx';
  if (ext === '.xlsx') return 'xlsx';
  if (ext === '.pptx') return 'pptx';
  if (LEGACY_OFFICE_EXTS.has(ext)) return 'legacy-office';
  if (ext === '.pdf') return 'pdf';
  if (SQLITE_EXTS.has(ext)) return 'sqlite';
  if (ext === '.csv' || ext === '.tsv') return 'csv';
  if (BINARY_INSPECT_EXTS.has(ext)) return 'binary-inspect';
  return null;
}

function isExtraPreviewFile(item) {
  return Boolean(getExtraPreviewKind(item));
}

function getEngines() {
  return typeof window !== 'undefined' ? window.WinExplorerExtraEngines || null : null;
}

function base64ToUint8Array(b64) {
  if (!b64) return new Uint8Array(0);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function decodeUtf8Bytes(bytes) {
  if (typeof TextDecoder !== 'undefined') {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) out += String.fromCharCode(bytes[i]);
  return out;
}

async function fetchFileBytes(rpc, filePath, { onProgress = null, isStale = () => false } = {}) {
  const chunks = [];
  let totalRead = 0;
  let totalSize = 0;
  let offset = 0;

  while (true) {
    if (isStale()) return null;
    const res = await rpc.callServerTool(
      'read_file_chunk',
      { path: filePath, offset, length: MAX_CHUNK_LEN },
      { timeoutMs: 30000 }
    );
    if (isStale()) return null;
    const sc = res && res.structuredContent;
    if (!sc || !sc.ok) {
      throw new Error((sc && sc.error) || '读取文件分片失败');
    }
    totalSize = sc.totalSize || totalSize;
    const chunkBytes = base64ToUint8Array(sc.base64 || '');
    chunks.push(chunkBytes);
    totalRead += chunkBytes.byteLength;
    offset = sc.offset + sc.bytesRead;
    if (typeof onProgress === 'function') {
      onProgress(totalRead, totalSize);
    }
    if (sc.eof || sc.bytesRead === 0 || totalRead >= DEFAULT_MAX_BYTES) {
      break;
    }
  }

  const combined = new Uint8Array(totalRead);
  let cursor = 0;
  for (const c of chunks) {
    combined.set(c, cursor);
    cursor += c.byteLength;
  }
  return { bytes: combined, totalSize };
}

function elNode(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function renderStateBox(container, title, detail, tone = 'info') {
  const box = elNode('div', `ql-extra-state ${tone}`);
  box.appendChild(elNode('div', 'ql-extra-state-title', title));
  if (detail) box.appendChild(elNode('div', 'ql-extra-state-detail', detail));
  container.replaceChildren(box);
}

// ---------------------------------------------------------------------------
// Client Parsers: CSV/TSV, Subtitles, Office OpenXML (DOCX / XLSX / PPTX)
// ---------------------------------------------------------------------------

function parseCsvTsv(text, ext) {
  const delimiter = ext === '.tsv' ? '\t' : ',';
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const clean = String(text || '').replace(/^\uFEFF/, '');
  const maxRows = 1001;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && clean[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      if (rows.length >= maxRows) break;
    } else {
      field += ch;
    }
  }
  if (rows.length < maxRows && (field.length > 0 || row.length > 0)) {
    row.push(field);
    rows.push(row);
  }
  const truncated = rows.length >= maxRows;
  const displayRows = truncated ? rows.slice(0, 1000) : rows;
  const colCount = displayRows.reduce((m, r) => Math.max(m, r.length), 0);
  return { delimiter, rows: displayRows, colCount, truncated };
}

function parseSrtTimeToSec(ts) {
  const m = /(\d+):(\d{2}):(\d{2})[,.](\d{1,3})/.exec(String(ts || ''));
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4].padEnd(3, '0')) / 1000;
}

function parseSubtitle(text, ext) {
  const clean = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const cues = [];
  let warnings = 0;
  const isAss = ext === '.ass' || ext === '.ssa' || /^\s*\[Script Info\]/im.test(clean);
  const format = isAss ? (ext === '.ssa' ? 'SSA' : 'ASS') : (ext === '.vtt' || /^WEBVTT/m.test(clean) ? 'WebVTT' : 'SRT');

  if (isAss) {
    const lines = clean.split('\n');
    let inEvents = false;
    let fields = ['Layer', 'Start', 'End', 'Style', 'Name', 'MarginL', 'MarginR', 'MarginV', 'Effect', 'Text'];
    for (const line of lines) {
      const trimmed = line.trim();
      if (/^\[Events\]/i.test(trimmed)) {
        inEvents = true;
        continue;
      }
      if (/^\[/.test(trimmed)) {
        inEvents = false;
        continue;
      }
      if (!inEvents || !trimmed) continue;
      if (/^Format:/i.test(trimmed)) {
        fields = trimmed.slice(7).split(',').map((s) => s.trim());
        continue;
      }
      if (/^Dialogue:/i.test(trimmed)) {
        const body = trimmed.slice(9).trimStart();
        const parts = [];
        let startIdx = 0;
        for (let k = 0; k < fields.length - 1; k += 1) {
          const comma = body.indexOf(',', startIdx);
          if (comma < 0) break;
          parts.push(body.slice(startIdx, comma).trim());
          startIdx = comma + 1;
        }
        parts.push(body.slice(startIdx));
        const startPos = fields.indexOf('Start');
        const endPos = fields.indexOf('End');
        const textPos = fields.indexOf('Text');
        const rawText = parts[textPos >= 0 ? textPos : parts.length - 1] || '';
        const txt = rawText.replace(/\{[^}]*\}/g, '').replace(/\\N/gi, '\n').replace(/\\n/g, '\n').trim();
        const start = parts[startPos >= 0 ? startPos : 1] || '';
        const end = parts[endPos >= 0 ? endPos : 2] || '';
        cues.push({ index: cues.length + 1, start, end, text: txt, endSec: parseSrtTimeToSec(end) });
        if (cues.length >= 3000) break;
      }
    }
  } else {
    const blocks = clean.split(/\n{2,}/);
    for (const blk of blocks) {
      const lines = blk.split('\n').map((l) => l.trimEnd()).filter(Boolean);
      if (!lines.length) continue;
      if (/^(WEBVTT|NOTE|STYLE|REGION)\b/i.test(lines[0])) continue;
      const arrowIdx = lines.findIndex((l) => l.includes('-->'));
      if (arrowIdx < 0) {
        if (lines.some((l) => /\d/.test(l))) warnings += 1;
        continue;
      }
      const timeLine = lines[arrowIdx];
      const [rawStart, rawEnd] = timeLine.split('-->').map((s) => s.trim().split(/\s+/)[0]);
      const txt = lines.slice(arrowIdx + 1).join('\n').replace(/<[^>]+>/g, '').trim();
      cues.push({
        index: cues.length + 1,
        start: rawStart || '',
        end: rawEnd || '',
        text: txt,
        endSec: parseSrtTimeToSec(rawEnd),
      });
      if (cues.length >= 3000) break;
    }
  }

  const maxSec = cues.reduce((m, c) => Math.max(m, c.endSec || 0), 0);
  return { format, cues, warnings, maxSec };
}

function parseXmlDoc(bytes) {
  if (typeof DOMParser === 'undefined') {
    throw new Error('当前环境缺少 DOMParser，无法解析 XML 文档');
  }
  const xmlStr = decodeUtf8Bytes(bytes).replace(/^\uFEFF/, '');
  const doc = new DOMParser().parseFromString(xmlStr, 'application/xml');
  if (!doc || doc.getElementsByTagName('parsererror').length > 0) {
    throw new Error('XML 解析失败');
  }
  return doc;
}

function xmlKidsByLocal(parent, localName) {
  const out = [];
  if (!parent || !parent.childNodes) return out;
  for (let i = 0; i < parent.childNodes.length; i += 1) {
    const child = parent.childNodes[i];
    if (child && child.nodeType === 1 && (child.localName || child.nodeName.split(':').pop()) === localName) {
      out.push(child);
    }
  }
  return out;
}

function xmlAllByLocal(root, localName) {
  const out = [];
  if (!root || typeof root.getElementsByTagNameNS !== 'function') return out;
  const nodes = root.getElementsByTagName('*');
  for (let i = 0; i < nodes.length; i += 1) {
    const n = nodes[i];
    if ((n.localName || n.nodeName.split(':').pop()) === localName) {
      out.push(n);
    }
  }
  return out;
}

function xmlAttr(node, localName) {
  if (!node || !node.attributes) return '';
  for (let i = 0; i < node.attributes.length; i += 1) {
    const attr = node.attributes[i];
    const name = attr.localName || attr.name.split(':').pop();
    if (name === localName || attr.name === localName) return attr.value || '';
  }
  return '';
}

function normalizeZipPath(baseDir, target) {
  const raw = String(target || '').replace(/\\/g, '/');
  if (raw.startsWith('/')) return raw.replace(/^\/+/, '');
  const parts = (baseDir ? baseDir.split('/').filter(Boolean) : []).concat(raw.split('/'));
  const stack = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') stack.pop();
    else stack.push(part);
  }
  return stack.join('/');
}

function getZipEntry(byPath, targetPath) {
  const norm = String(targetPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm || !byPath) return null;
  if (byPath.has(norm)) return byPath.get(norm);
  if (byPath._lower) return byPath._lower.get(norm.toLowerCase()) || null;
  return null;
}

function resolveZipTargetPath(byPath, baseDir, target) {
  const primary = normalizeZipPath(baseDir, target);
  if (getZipEntry(byPath, primary)) return primary;
  const direct = String(target || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (direct && getZipEntry(byPath, direct)) return direct;
  return primary;
}

function relsPathForEntry(entryPath) {
  const norm = String(entryPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const slash = norm.lastIndexOf('/');
  const dir = slash >= 0 ? norm.slice(0, slash) : '';
  const base = slash >= 0 ? norm.slice(slash + 1) : norm;
  return dir ? `${dir}/_rels/${base}.rels` : `_rels/${base}.rels`;
}

async function readZipEntryMap(bytes) {
  const eng = getEngines();
  if (!eng || !eng.archive) throw new Error('压缩包引擎未加载');
  eng.archive.resetBudget(bytes);
  const listed = await eng.archive.listArchive(bytes);
  const byPath = new Map();
  const byPathLower = new Map();
  for (const entry of listed.entries) {
    if (!entry.dir) {
      const norm = entry.path.replace(/\\/g, '/').replace(/^\/+/, '');
      byPath.set(norm, entry);
      byPathLower.set(norm.toLowerCase(), entry);
    }
  }
  byPath._lower = byPathLower;
  return { archive: eng.archive, byPath };
}

async function parseRelsXml(archive, byPath, bytes, relsPath) {
  const entry = getZipEntry(byPath, relsPath);
  const map = new Map();
  if (!entry) return map;
  const res = await archive.readEntry(bytes, entry);
  const doc = parseXmlDoc(res.bytes);
  for (const rel of xmlAllByLocal(doc, 'Relationship')) {
    const id = xmlAttr(rel, 'Id');
    const target = xmlAttr(rel, 'Target');
    const type = xmlAttr(rel, 'Type');
    const mode = xmlAttr(rel, 'TargetMode');
    if (id && target) map.set(id, { target, type, external: mode === 'External' });
  }
  return map;
}

async function entryBytesToBlobUrl(archive, byPath, bytes, zipPath, cleanups) {
  const entry = getZipEntry(byPath, zipPath);
  if (!entry || typeof URL === 'undefined' || typeof Blob === 'undefined') return null;
  const ext = (entry.path || zipPath).split('.').pop().toLowerCase();
  const mime = IMAGE_MIME[ext];
  if (!mime) return null;
  const res = await archive.readEntry(bytes, entry);
  const url = URL.createObjectURL(new Blob([res.bytes], { type: mime }));
  if (Array.isArray(cleanups)) cleanups.push(() => URL.revokeObjectURL(url));
  return url;
}

function extractWordRunProps(rNode) {
  const rPr = xmlKidsByLocal(rNode, 'rPr')[0];
  if (!rPr) return {};
  return {
    bold: xmlKidsByLocal(rPr, 'b').some((n) => xmlAttr(n, 'val') !== '0' && xmlAttr(n, 'val') !== 'false'),
    italic: xmlKidsByLocal(rPr, 'i').some((n) => xmlAttr(n, 'val') !== '0' && xmlAttr(n, 'val') !== 'false'),
    underline: xmlKidsByLocal(rPr, 'u').some((n) => xmlAttr(n, 'val') !== 'none'),
    strike: xmlKidsByLocal(rPr, 'strike').some((n) => xmlAttr(n, 'val') !== '0' && xmlAttr(n, 'val') !== 'false'),
  };
}

async function parseOfficeDocx(bytes, cleanups) {
  const { archive, byPath } = await readZipEntryMap(bytes);
  const docEntry = byPath.get('word/document.xml');
  if (!docEntry) throw new Error('不是有效的 DOCX 文档（缺少 word/document.xml）');

  const meta = {};
  const coreEntry = byPath.get('docProps/core.xml');
  if (coreEntry) {
    try {
      const coreDoc = parseXmlDoc((await archive.readEntry(bytes, coreEntry)).bytes);
      const titleNode = xmlAllByLocal(coreDoc, 'title')[0];
      const creatorNode = xmlAllByLocal(coreDoc, 'creator')[0];
      if (titleNode && titleNode.textContent.trim()) meta.title = titleNode.textContent.trim();
      if (creatorNode && creatorNode.textContent.trim()) meta.author = creatorNode.textContent.trim();
    } catch {
      // Optional metadata.
    }
  }

  const rels = await parseRelsXml(archive, byPath, bytes, 'word/_rels/document.xml.rels');
  const docXml = parseXmlDoc((await archive.readEntry(bytes, docEntry)).bytes);
  const body = xmlAllByLocal(docXml, 'body')[0];
  if (!body) throw new Error('DOCX 文档正文为空');

  const imageCache = new Map();
  async function resolveImageUrl(rId) {
    if (!rId) return null;
    if (imageCache.has(rId)) return imageCache.get(rId);
    const rel = rels.get(rId);
    if (!rel || rel.external) return null;
    const full = normalizeZipPath('word', rel.target);
    const url = await entryBytesToBlobUrl(archive, byPath, bytes, full, cleanups);
    imageCache.set(rId, url);
    return url;
  }

  async function parseParagraph(pNode) {
    const pPr = xmlKidsByLocal(pNode, 'pPr')[0];
    let styleId = '';
    let isList = false;
    if (pPr) {
      const pStyle = xmlKidsByLocal(pPr, 'pStyle')[0];
      if (pStyle) styleId = xmlAttr(pStyle, 'val');
      if (xmlKidsByLocal(pPr, 'numPr').length > 0) isList = true;
    }
    const runs = [];
    const images = [];

    async function walkInline(container, href = '') {
      for (let i = 0; i < container.childNodes.length; i += 1) {
        const child = container.childNodes[i];
        if (!child || child.nodeType !== 1) continue;
        const local = child.localName || child.nodeName.split(':').pop();
        if (local === 'hyperlink') {
          const rid = xmlAttr(child, 'id');
          const rel = rid ? rels.get(rid) : null;
          await walkInline(child, rel && rel.external ? rel.target : href);
        } else if (local === 'r') {
          const props = extractWordRunProps(child);
          const blips = xmlAllByLocal(child, 'blip');
          for (const blip of blips) {
            const embedId = xmlAttr(blip, 'embed');
            const url = await resolveImageUrl(embedId);
            if (url) images.push(url);
          }
          let txt = '';
          for (let j = 0; j < child.childNodes.length; j += 1) {
            const rc = child.childNodes[j];
            if (!rc || rc.nodeType !== 1) continue;
            const rLocal = rc.localName || rc.nodeName.split(':').pop();
            if (rLocal === 't' || rLocal === 'delText') txt += rc.textContent || '';
            else if (rLocal === 'tab') txt += '\t';
            else if (rLocal === 'br' || rLocal === 'cr') txt += '\n';
          }
          if (txt) runs.push({ text: txt, ...props, href });
        }
      }
    }

    await walkInline(pNode);
    const headingMatch = /^(?:Heading|标题)\s*([1-6])$/i.exec(styleId);
    const heading = headingMatch ? Number(headingMatch[1]) : (styleId === 'Title' ? 1 : 0);
    return { kind: 'p', heading, isList, runs, images };
  }

  const blocks = [];
  for (let i = 0; i < body.childNodes.length; i += 1) {
    const child = body.childNodes[i];
    if (!child || child.nodeType !== 1) continue;
    const local = child.localName || child.nodeName.split(':').pop();
    if (local === 'p') {
      const p = await parseParagraph(child);
      if (p.runs.length > 0 || p.images.length > 0) blocks.push(p);
    } else if (local === 'tbl') {
      const rows = [];
      for (const tr of xmlKidsByLocal(child, 'tr')) {
        const cells = [];
        for (const tc of xmlKidsByLocal(tr, 'tc')) {
          const paras = [];
          for (const p of xmlKidsByLocal(tc, 'p')) {
            const parsedP = await parseParagraph(p);
            const t = parsedP.runs.map((r) => r.text).join('');
            if (t) paras.push(t);
          }
          cells.push(paras.join('\n'));
        }
        if (cells.length > 0) rows.push(cells);
      }
      if (rows.length > 0) blocks.push({ kind: 'table', rows });
    }
    if (blocks.length >= 2500) break;
  }

  return { meta, blocks };
}

function colRefToIndex(ref) {
  const letters = String(ref || '').replace(/[^A-Za-z]/g, '').toUpperCase();
  if (!letters) return -1;
  let n = 0;
  for (let i = 0; i < letters.length; i += 1) {
    n = n * 26 + (letters.charCodeAt(i) - 64);
  }
  return n - 1;
}

function indexToColLetter(idx) {
  let n = idx + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

async function parseOfficeXlsx(bytes, cleanups = []) {
  const { archive, byPath } = await readZipEntryMap(bytes);
  const wbEntry = getZipEntry(byPath, 'xl/workbook.xml');
  if (!wbEntry) throw new Error('不是有效的 XLSX 表格（缺少 xl/workbook.xml）');

  const usedMediaPaths = new Set();
  const mediaUrlCache = new Map();
  async function loadMediaUrl(mediaPath) {
    const resolved = getZipEntry(byPath, mediaPath);
    if (!resolved) return null;
    const key = resolved.path.replace(/\\/g, '/').toLowerCase();
    usedMediaPaths.add(key);
    if (mediaUrlCache.has(key)) return mediaUrlCache.get(key);
    const url = await entryBytesToBlobUrl(archive, byPath, bytes, resolved.path, cleanups);
    mediaUrlCache.set(key, url);
    return url;
  }

  const sharedStrings = [];
  const sstEntry = getZipEntry(byPath, 'xl/sharedStrings.xml');
  if (sstEntry) {
    const sstDoc = parseXmlDoc((await archive.readEntry(bytes, sstEntry)).bytes);
    for (const si of xmlAllByLocal(sstDoc, 'si')) {
      const ts = xmlAllByLocal(si, 't');
      sharedStrings.push(ts.map((t) => t.textContent || '').join(''));
    }
  }

  // Format B: WPS DISPIMG (xl/cellimages.xml + xl/_rels/cellimages.xml.rels)
  const dispImgMap = new Map();
  const cellImgsEntry = getZipEntry(byPath, 'xl/cellimages.xml');
  if (cellImgsEntry) {
    try {
      const ciRels = await parseRelsXml(archive, byPath, bytes, 'xl/_rels/cellimages.xml.rels');
      const ciDoc = parseXmlDoc((await archive.readEntry(bytes, cellImgsEntry)).bytes);
      for (const ci of xmlAllByLocal(ciDoc, 'cellImage')) {
        const cNvPr = xmlAllByLocal(ci, 'cNvPr')[0];
        const blip = xmlAllByLocal(ci, 'blip')[0];
        const imgId = cNvPr ? xmlAttr(cNvPr, 'name') : '';
        const embedId = blip ? xmlAttr(blip, 'embed') : '';
        const rel = embedId ? ciRels.get(embedId) : null;
        if (imgId && rel && !rel.external) {
          const mediaPath = resolveZipTargetPath(byPath, 'xl', rel.target);
          const url = await loadMediaUrl(mediaPath);
          if (url) dispImgMap.set(imgId, url);
        }
      }
    } catch {
      // Ignore optional WPS cellimages metadata.
    }
  }

  // Format C: Excel 365 RichData in-cell images (xl/metadata.xml + xl/richData/*)
  const vmImageMap = new Map();
  const metaEntry = getZipEntry(byPath, 'xl/metadata.xml');
  const rvRelEntry = getZipEntry(byPath, 'xl/richData/richValueRel.xml');
  if (metaEntry && rvRelEntry) {
    try {
      const rvRels = await parseRelsXml(archive, byPath, bytes, 'xl/richData/_rels/richValueRel.xml.rels');
      const rvRelDoc = parseXmlDoc((await archive.readEntry(bytes, rvRelEntry)).bytes);
      const relTargets = [];
      for (const relNode of xmlAllByLocal(rvRelDoc, 'rel')) {
        const rid = xmlAttr(relNode, 'id');
        const rel = rid ? rvRels.get(rid) : null;
        if (rel && !rel.external) {
          relTargets.push(resolveZipTargetPath(byPath, 'xl/richData', rel.target));
        } else {
          relTargets.push(null);
        }
      }

      const rvUrls = [];
      const rdrvEntry = getZipEntry(byPath, 'xl/richData/rdrichvalue.xml');
      if (rdrvEntry) {
        const rdrvDoc = parseXmlDoc((await archive.readEntry(bytes, rdrvEntry)).bytes);
        for (const rv of xmlAllByLocal(rdrvDoc, 'rv')) {
          const vNodes = xmlKidsByLocal(rv, 'v');
          let matchedUrl = null;
          if (vNodes.length > 0) {
            const relIdx = Number.parseInt(vNodes[0].textContent || '', 10);
            if (Number.isFinite(relIdx) && relTargets[relIdx]) {
              matchedUrl = await loadMediaUrl(relTargets[relIdx]);
            }
          }
          rvUrls.push(matchedUrl);
        }
      }

      const metaDoc = parseXmlDoc((await archive.readEntry(bytes, metaEntry)).bytes);
      const valMeta = xmlAllByLocal(metaDoc, 'valueMetadata')[0];
      if (valMeta) {
        const bks = xmlKidsByLocal(valMeta, 'bk');
        for (let i = 0; i < bks.length; i += 1) {
          const rc = xmlKidsByLocal(bks[i], 'rc')[0];
          const vIdx = rc ? Number.parseInt(xmlAttr(rc, 'v'), 10) : -1;
          if (Number.isFinite(vIdx) && rvUrls[vIdx]) {
            vmImageMap.set(String(i + 1), rvUrls[vIdx]);
          }
        }
      }
    } catch {
      // Ignore optional RichData metadata.
    }
  }

  const wbRels = await parseRelsXml(archive, byPath, bytes, 'xl/_rels/workbook.xml.rels');
  const wbDoc = parseXmlDoc((await archive.readEntry(bytes, wbEntry)).bytes);
  const sheetNodes = xmlAllByLocal(wbDoc, 'sheet');
  const sheets = [];

  for (let sIdx = 0; sIdx < sheetNodes.length && sIdx < 30; sIdx += 1) {
    const sn = sheetNodes[sIdx];
    const name = xmlAttr(sn, 'name') || `Sheet${sIdx + 1}`;
    const rid = xmlAttr(sn, 'id');
    const rel = rid ? wbRels.get(rid) : null;
    const sheetPath = rel ? resolveZipTargetPath(byPath, 'xl', rel.target) : `xl/worksheets/sheet${sIdx + 1}.xml`;
    const sheetEntry = getZipEntry(byPath, sheetPath);
    if (!sheetEntry) continue;

    const sDoc = parseXmlDoc((await archive.readEntry(bytes, sheetEntry)).bytes);
    const cellImages = new Map();
    const sheetImages = [];

    // Format A: Standard OOXML drawings (xl/drawings/drawing*.xml)
    const sheetSlash = sheetEntry.path.lastIndexOf('/');
    const sheetDir = sheetSlash >= 0 ? sheetEntry.path.slice(0, sheetSlash) : '';
    const sheetRels = await parseRelsXml(archive, byPath, bytes, relsPathForEntry(sheetEntry.path));
    for (const drw of xmlAllByLocal(sDoc, 'drawing')) {
      const drwRid = xmlAttr(drw, 'id');
      const drwRel = drwRid ? sheetRels.get(drwRid) : null;
      if (!drwRel || drwRel.external) continue;
      const drwPath = resolveZipTargetPath(byPath, sheetDir, drwRel.target);
      const drwEntry = getZipEntry(byPath, drwPath);
      if (!drwEntry) continue;
      try {
        const drwDir = drwEntry.path.includes('/') ? drwEntry.path.slice(0, drwEntry.path.lastIndexOf('/')) : '';
        const drwRels = await parseRelsXml(archive, byPath, bytes, relsPathForEntry(drwEntry.path));
        const drwDoc = parseXmlDoc((await archive.readEntry(bytes, drwEntry)).bytes);
        const anchors = [
          ...xmlAllByLocal(drwDoc, 'twoCellAnchor'),
          ...xmlAllByLocal(drwDoc, 'oneCellAnchor'),
          ...xmlAllByLocal(drwDoc, 'absoluteAnchor'),
        ];
        for (const anchor of anchors) {
          const fromNode = xmlKidsByLocal(anchor, 'from')[0];
          const colNode = fromNode ? xmlKidsByLocal(fromNode, 'col')[0] : null;
          const rowNode = fromNode ? xmlKidsByLocal(fromNode, 'row')[0] : null;
          const anchorCol = colNode ? Number.parseInt(colNode.textContent || '', 10) : -1;
          const anchorRow = rowNode ? Number.parseInt(rowNode.textContent || '', 10) : -1;
          const cNvPr = xmlAllByLocal(anchor, 'cNvPr')[0];
          const caption = cNvPr ? (xmlAttr(cNvPr, 'descr') || xmlAttr(cNvPr, 'name') || '') : '';
          for (const blip of xmlAllByLocal(anchor, 'blip')) {
            const embedId = xmlAttr(blip, 'embed');
            const imgRel = embedId ? drwRels.get(embedId) : null;
            if (!imgRel || imgRel.external) continue;
            const mediaPath = resolveZipTargetPath(byPath, drwDir, imgRel.target);
            const url = await loadMediaUrl(mediaPath);
            if (!url) continue;
            const cellRef = anchorCol >= 0 && anchorRow >= 0 && anchorCol < 50
              ? `${indexToColLetter(anchorCol)}${anchorRow + 1}`
              : '';
            sheetImages.push({
              url,
              caption: caption || cellRef || mediaPath.split('/').pop(),
              cellRef,
              col: anchorCol,
              row: anchorRow,
            });
            if (anchorRow >= 0 && anchorRow < 500 && anchorCol >= 0 && anchorCol < 50) {
              const key = `${anchorRow}:${anchorCol}`;
              if (!cellImages.has(key)) cellImages.set(key, url);
            }
          }
        }
      } catch {
        // Skip malformed optional drawing XML.
      }
    }

    const rowNodes = xmlAllByLocal(sDoc, 'row');
    const totalRows = rowNodes.length;
    const truncated = totalRows > 500;
    const rows = [];
    let maxCol = 0;

    for (let rIdx = 0; rIdx < Math.min(totalRows, 500); rIdx += 1) {
      const rNode = rowNodes[rIdx];
      const rowNumAttr = Number.parseInt(xmlAttr(rNode, 'r'), 10);
      const actualRowIdx = Number.isFinite(rowNumAttr) && rowNumAttr > 0 && rowNumAttr <= 500 ? rowNumAttr - 1 : rIdx;
      while (rows.length <= actualRowIdx) rows.push([]);
      const rowValues = rows[actualRowIdx];
      let fallbackCol = 0;
      for (const cNode of xmlKidsByLocal(rNode, 'c')) {
        const ref = xmlAttr(cNode, 'r');
        const colIdx = ref ? colRefToIndex(ref) : fallbackCol;
        fallbackCol = colIdx + 1;
        if (colIdx < 0 || colIdx >= 50) continue;
        maxCol = Math.max(maxCol, colIdx + 1);

        const cellType = xmlAttr(cNode, 't');
        const fNode = xmlKidsByLocal(cNode, 'f')[0];
        const formula = fNode ? (fNode.textContent || '') : '';
        const vmAttr = xmlAttr(cNode, 'vm');

        let val = '';
        if (cellType === 'inlineStr') {
          val = xmlAllByLocal(cNode, 't').map((t) => t.textContent || '').join('');
        } else {
          const vNode = xmlKidsByLocal(cNode, 'v')[0];
          const rawVal = vNode ? vNode.textContent : '';
          if (cellType === 's') {
            const idx = Number.parseInt(rawVal, 10);
            val = Number.isFinite(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx] : rawVal;
          } else if (cellType === 'b') {
            val = rawVal === '1' ? 'TRUE' : 'FALSE';
          } else {
            val = rawVal;
          }
        }

        const dispMatch = /DISPIMG\s*\(\s*"([^"]+)"/i.exec(formula) || /DISPIMG\s*\(\s*"([^"]+)"/i.exec(val);
        if (dispMatch && dispImgMap.has(dispMatch[1])) {
          const url = dispImgMap.get(dispMatch[1]);
          cellImages.set(`${actualRowIdx}:${colIdx}`, url);
          sheetImages.push({
            url,
            caption: ref || dispMatch[1],
            cellRef: ref || `${indexToColLetter(colIdx)}${actualRowIdx + 1}`,
            col: colIdx,
            row: actualRowIdx,
          });
          if (/^(?:#NAME\?|#VALUE!|0)$/i.test(val.trim()) || /DISPIMG/i.test(val)) {
            val = '';
          }
        } else if (vmAttr && vmImageMap.has(vmAttr)) {
          const url = vmImageMap.get(vmAttr);
          cellImages.set(`${actualRowIdx}:${colIdx}`, url);
          sheetImages.push({
            url,
            caption: ref || `图片`,
            cellRef: ref || `${indexToColLetter(colIdx)}${actualRowIdx + 1}`,
            col: colIdx,
            row: actualRowIdx,
          });
          if (/^(?:#VALUE!|#UNKNOWN!|#NAME\?|0)$/i.test(val.trim())) {
            val = '';
          }
        }

        while (rowValues.length <= colIdx) rowValues.push('');
        rowValues[colIdx] = val;
      }
    }

    for (const imgKey of cellImages.keys()) {
      const [rStr, cStr] = imgKey.split(':');
      const r = Number.parseInt(rStr, 10);
      const c = Number.parseInt(cStr, 10);
      if (r >= 0 && r < 500) {
        while (rows.length <= r) rows.push([]);
      }
      if (c >= 0 && c < 50) {
        maxCol = Math.max(maxCol, c + 1);
      }
    }

    sheets.push({
      name,
      rows,
      maxCol: Math.max(1, maxCol),
      totalRows: Math.max(totalRows, rows.length),
      truncated,
      images: sheetImages,
      cellImages,
    });
  }

  // Format D: Fallback for any unreferenced image files under xl/media/*
  const workbookImages = [];
  for (const [zipPath] of byPath.entries()) {
    if (!/^xl\/media\//i.test(zipPath)) continue;
    const ext = zipPath.split('.').pop().toLowerCase();
    if (!IMAGE_MIME[ext]) continue;
    if (usedMediaPaths.has(zipPath.toLowerCase())) continue;
    const url = await loadMediaUrl(zipPath);
    if (url) {
      workbookImages.push({ url, caption: zipPath.split('/').pop(), cellRef: '媒体资源' });
    }
  }

  return { sheets, workbookImages };
}

async function parseOfficePptx(bytes, cleanups) {
  const { archive, byPath } = await readZipEntryMap(bytes);
  const presEntry = byPath.get('ppt/presentation.xml');
  if (!presEntry) throw new Error('不是有效的 PPTX 演示文稿（缺少 ppt/presentation.xml）');

  const presRels = await parseRelsXml(archive, byPath, bytes, 'ppt/_rels/presentation.xml.rels');
  const presDoc = parseXmlDoc((await archive.readEntry(bytes, presEntry)).bytes);
  const sldIds = xmlAllByLocal(presDoc, 'sldId');

  const slidePaths = [];
  for (const sld of sldIds) {
    const rid = xmlAttr(sld, 'id');
    const rel = rid ? presRels.get(rid) : null;
    if (rel && !rel.external) {
      slidePaths.push(normalizeZipPath('ppt', rel.target));
    }
  }
  if (slidePaths.length === 0) {
    for (const p of [...byPath.keys()].sort()) {
      if (/^ppt\/slides\/slide\d+\.xml$/i.test(p)) slidePaths.push(p);
    }
  }

  const slides = [];
  for (let i = 0; i < slidePaths.length && i < 120; i += 1) {
    const sPath = slidePaths[i];
    const sEntry = byPath.get(sPath);
    if (!sEntry) continue;
    const sFile = sPath.split('/').pop();
    const sRelsPath = sPath.replace(sFile, `_rels/${sFile}.rels`);
    const sRels = await parseRelsXml(archive, byPath, bytes, sRelsPath);
    const sDoc = parseXmlDoc((await archive.readEntry(bytes, sEntry)).bytes);

    let title = '';
    const blocks = [];
    for (const sp of xmlAllByLocal(sDoc, 'sp')) {
      const ph = xmlAllByLocal(sp, 'ph')[0];
      const phType = ph ? xmlAttr(ph, 'type') : '';
      const paras = [];
      for (const p of xmlAllByLocal(sp, 'p')) {
        const t = xmlAllByLocal(p, 't').map((n) => n.textContent || '').join('').trim();
        if (t) paras.push(t);
      }
      if (paras.length === 0) continue;
      if (!title && (phType === 'title' || phType === 'ctrTitle')) {
        title = paras.join(' ');
      } else {
        blocks.push(...paras);
      }
    }

    const tables = [];
    for (const tbl of xmlAllByLocal(sDoc, 'tbl')) {
      const rows = [];
      for (const tr of xmlKidsByLocal(tbl, 'tr')) {
        const cells = [];
        for (const tc of xmlKidsByLocal(tr, 'tc')) {
          const t = xmlAllByLocal(tc, 't').map((n) => n.textContent || '').join(' ').trim();
          cells.push(t);
        }
        if (cells.length > 0) rows.push(cells);
      }
      if (rows.length > 0) tables.push(rows);
    }

    const images = [];
    for (const blip of xmlAllByLocal(sDoc, 'blip')) {
      const embedId = xmlAttr(blip, 'embed');
      const rel = embedId ? sRels.get(embedId) : null;
      if (rel && !rel.external) {
        const imgPath = normalizeZipPath('ppt/slides', rel.target);
        const url = await entryBytesToBlobUrl(archive, byPath, bytes, imgPath, cleanups);
        if (url) images.push(url);
      }
    }

    let notes = '';
    for (const rel of sRels.values()) {
      if (!rel.external && /notesSlide/i.test(rel.target)) {
        const nPath = normalizeZipPath('ppt/slides', rel.target);
        const nEntry = byPath.get(nPath);
        if (nEntry) {
          try {
            const nDoc = parseXmlDoc((await archive.readEntry(bytes, nEntry)).bytes);
            notes = xmlAllByLocal(nDoc, 't').map((n) => n.textContent || '').join(' ').trim();
          } catch {
            // Optional speaker notes.
          }
        }
      }
    }

    slides.push({ index: i + 1, title: title || `幻灯片 ${i + 1}`, blocks, tables, images, notes });
  }

  return { slides };
}

// ---------------------------------------------------------------------------
// Visual Renderers inside #ql-body
// ---------------------------------------------------------------------------

function renderRawToggleShell(container, rawText, buildVisualFn) {
  const bar = elNode('div', 'ql-extra-toolbar');
  const btnVisual = elNode('button', 'pill-btn active', '结构视图');
  const btnRaw = elNode('button', 'pill-btn', '原始文本');
  btnVisual.type = 'button';
  btnRaw.type = 'button';
  bar.appendChild(btnVisual);
  bar.appendChild(btnRaw);

  const stage = elNode('div', 'ql-extra-stage');
  container.replaceChildren(bar, stage);

  function showVisual() {
    btnVisual.classList.add('active');
    btnRaw.classList.remove('active');
    stage.replaceChildren();
    buildVisualFn(stage);
  }
  function showRaw() {
    btnRaw.classList.add('active');
    btnVisual.classList.remove('active');
    const pre = elNode('pre', 'ql-code');
    pre.appendChild(elNode('code', '', rawText || '（空文件）'));
    stage.replaceChildren(pre);
  }

  btnVisual.addEventListener('click', showVisual);
  btnRaw.addEventListener('click', showRaw);
  showVisual();
}

function renderCsvView(container, text, ext) {
  const parsed = parseCsvTsv(text, ext);
  renderRawToggleShell(container, text, (stage) => {
    const filterRow = elNode('div', 'ql-extra-subbar');
    const search = elNode('input', 'ql-extra-input');
    search.type = 'text';
    search.placeholder = '筛选表格行...';
    const info = elNode('span', 'ql-extra-chip', `${parsed.rows.length} 行 · ${parsed.colCount} 列${parsed.truncated ? ' (已截断)' : ''}`);
    filterRow.appendChild(search);
    filterRow.appendChild(info);

    const wrap = elNode('div', 'ql-extra-table-wrap');
    stage.replaceChildren(filterRow, wrap);

    function drawTable(q) {
      const query = q.trim().toLowerCase();
      const table = elNode('table', 'ql-extra-table');
      const headerRow = parsed.rows[0] || [];
      const thead = elNode('thead');
      const htr = elNode('tr');
      htr.appendChild(elNode('th', 'ql-row-num', '#'));
      for (let c = 0; c < parsed.colCount; c += 1) {
        htr.appendChild(elNode('th', '', headerRow[c] !== undefined ? headerRow[c] : indexToColLetter(c)));
      }
      thead.appendChild(htr);
      table.appendChild(thead);

      const tbody = elNode('tbody');
      let shown = 0;
      for (let r = 1; r < parsed.rows.length; r += 1) {
        const row = parsed.rows[r];
        if (query && !row.some((cell) => String(cell).toLowerCase().includes(query))) continue;
        const tr = elNode('tr');
        tr.appendChild(elNode('td', 'ql-row-num', String(r)));
        for (let c = 0; c < parsed.colCount; c += 1) {
          tr.appendChild(elNode('td', '', row[c] !== undefined ? row[c] : ''));
        }
        tbody.appendChild(tr);
        shown += 1;
        if (shown >= 500) break;
      }
      table.appendChild(tbody);
      wrap.replaceChildren(table);
    }

    search.addEventListener('input', () => drawTable(search.value));
    drawTable('');
  });
}

function renderSubtitleView(container, text, ext) {
  const parsed = parseSubtitle(text, ext);
  renderRawToggleShell(container, text, (stage) => {
    const head = elNode('div', 'ql-extra-subbar');
    head.appendChild(elNode('span', 'ql-extra-chip', parsed.format));
    head.appendChild(elNode('span', 'ql-extra-chip', `${parsed.cues.length} 条字幕`));
    if (parsed.maxSec > 0) {
      const m = Math.floor(parsed.maxSec / 60);
      const s = Math.floor(parsed.maxSec % 60);
      head.appendChild(elNode('span', 'ql-extra-chip', `总时长 ${m}:${String(s).padStart(2, '0')}`));
    }
    if (parsed.warnings > 0) {
      head.appendChild(elNode('span', 'ql-extra-chip warn', `跳过 ${parsed.warnings} 块`));
    }

    const list = elNode('div', 'ql-extra-list');
    if (parsed.cues.length === 0) {
      list.appendChild(elNode('div', 'ql-placeholder', '未解析到字幕时间轴条目'));
    } else {
      for (const cue of parsed.cues) {
        const row = elNode('div', 'ql-sub-row');
        row.appendChild(elNode('span', 'ql-sub-idx', `#${cue.index}`));
        row.appendChild(elNode('span', 'ql-sub-time', `${cue.start} → ${cue.end}`));
        row.appendChild(elNode('div', 'ql-sub-text', cue.text));
        list.appendChild(row);
      }
    }
    stage.replaceChildren(head, list);
  });
}

function renderTomlView(container, text) {
  const eng = getEngines();
  if (!eng || typeof eng.parseToml !== 'function') {
    const pre = elNode('pre', 'ql-code');
    pre.appendChild(elNode('code', '', text));
    container.replaceChildren(pre);
    return;
  }
  const parsed = eng.parseToml(text);
  if (!parsed || !parsed.ok) {
    const lineMsg = parsed && parsed.line ? `（第 ${parsed.line} 行）` : '';
    renderStateBox(container, `TOML 解析失败${lineMsg}`, (parsed && parsed.error) || '格式错误', 'error');
    return;
  }
  renderRawToggleShell(container, text, (stage) => {
    const counts = parsed.counts || { keys: 0, tables: 0, arrays: 0 };
    const subbar = elNode('div', 'ql-extra-subbar');
    subbar.appendChild(elNode('span', 'ql-extra-chip', `${counts.keys} 个键`));
    subbar.appendChild(elNode('span', 'ql-extra-chip', `${counts.tables} 个表`));
    if (counts.arrays > 0) subbar.appendChild(elNode('span', 'ql-extra-chip', `${counts.arrays} 个表数组`));

    const wrap = elNode('div', 'ql-extra-list');
    for (const sec of parsed.sections || []) {
      const secEl = elNode('div', 'ql-toml-sec');
      secEl.appendChild(elNode('div', 'ql-toml-head', sec.header ? `[${sec.header}]` : '[root]'));
      for (const r of sec.rows || []) {
        const row = elNode('div', 'ql-kv-row');
        row.appendChild(elNode('span', 'ql-kv-key', r.key));
        row.appendChild(elNode('span', 'ql-kv-val', `${r.text} (${r.type})`));
        secEl.appendChild(row);
      }
      wrap.appendChild(secEl);
    }
    if (!wrap.children.length) {
      wrap.appendChild(elNode('div', 'ql-placeholder', '空 TOML 文件'));
    }
    stage.replaceChildren(subbar, wrap);
  });
}

function renderModelPreview(container, item, bytes, cleanups) {
  const eng = getEngines();
  if (!eng || typeof eng.parseModel !== 'function') {
    renderStateBox(container, '3D 预览引擎未就绪', '请重新构建插件后重试', 'error');
    return;
  }
  const parsed = eng.parseModel(item.name || item.path, bytes);
  if (parsed.error) {
    renderStateBox(container, '3D 模型解析失败', parsed.error, 'error');
    return;
  }

  const bar = elNode('div', 'ql-extra-toolbar');
  const stats = elNode(
    'span',
    'ql-extra-chip',
    `${String(parsed.format || '').toUpperCase()} · ${parsed.counts.triangles.toLocaleString()} 三角形 · ${parsed.counts.vertices.toLocaleString()} 顶点`
  );
  const btnWire = elNode('button', 'pill-btn', '线框');
  const btnReset = elNode('button', 'pill-btn', '复位视角');
  btnWire.type = 'button';
  btnReset.type = 'button';
  bar.appendChild(stats);
  bar.appendChild(btnWire);
  bar.appendChild(btnReset);

  const stage = elNode('div', 'ql-3d-stage');
  const canvas = elNode('canvas', 'ql-3d-canvas');
  canvas.width = 620;
  canvas.height = 360;
  stage.appendChild(canvas);

  const hint = elNode('div', 'ql-extra-hint', '左键拖拽旋转 · 滚轮缩放 · Shift/右键拖拽平移 · 双击复位');
  container.replaceChildren(bar, stage, hint);

  if (typeof canvas.getContext === 'function' && typeof eng.createModelView === 'function') {
    try {
      const view = eng.createModelView({ canvas, model: parsed });
      let wire = false;
      btnWire.addEventListener('click', () => {
        wire = !wire;
        btnWire.classList.toggle('active', wire);
        if (typeof view.setWireframe === 'function') view.setWireframe(wire);
      });
      btnReset.addEventListener('click', () => {
        if (typeof view.resetView === 'function') view.resetView();
      });
      if (typeof view.destroy === 'function') {
        cleanups.push(() => view.destroy());
      }
    } catch (err) {
      renderStateBox(stage, '3D 画布渲染失败', err.message, 'error');
    }
  }
}

async function renderArchiveServerPreview(container, item, rpc, isStale) {
  const res = await rpc.callServerTool('list_archive_entries', { path: item.path }, { timeoutMs: 25000 });
  if (isStale()) return;
  const listed = res && res.structuredContent;
  if (!listed || !listed.ok) {
    renderStateBox(
      container,
      '压缩包目录解析失败',
      (listed && listed.error) || '请使用下方「默认打开」查看此压缩包。',
      'error'
    );
    return;
  }
  if (listed.unsupported) {
    renderStateBox(
      container,
      `${(listed.format || '未知').toUpperCase()} 压缩包暂不支持内置浏览`,
      listed.hint || '请点击下方「默认打开」使用本地解压工具查看。',
      'warn'
    );
    return;
  }

  const topBar = elNode('div', 'ql-extra-subbar');
  const statLabel = `${(listed.format || 'archive').toUpperCase()} · ${listed.totalEntries} 条目${listed.truncated ? ' (展示前 5000 项)' : ''}`;
  topBar.appendChild(elNode('span', 'ql-extra-chip', statLabel));
  const search = elNode('input', 'ql-extra-input');
  search.type = 'text';
  search.placeholder = '过滤压缩包内路径...';
  topBar.appendChild(search);

  const split = elNode('div', 'ql-archive-split');
  const treePane = elNode('div', 'ql-archive-list');
  const detailPane = elNode('div', 'ql-archive-detail');
  detailPane.appendChild(elNode('div', 'ql-placeholder', '点击左侧条目按需解压预览'));
  split.appendChild(treePane);
  split.appendChild(detailPane);
  container.replaceChildren(topBar, split);

  let entrySeq = 0;
  async function openEntry(entry) {
    const seq = ++entrySeq;
    detailPane.replaceChildren(elNode('div', 'ql-placeholder', `正在提取 ${entry.path}...`));
    try {
      const r = await rpc.callServerTool(
        'read_archive_entry',
        { path: item.path, entryPath: entry.path },
        { timeoutMs: 25000 }
      );
      if (isStale() || seq !== entrySeq) return;
      const sc = r && r.structuredContent;
      if (!sc || !sc.ok) {
        renderStateBox(detailPane, '读取条目失败', (sc && sc.error) || '无法提取该条目', 'error');
        return;
      }
      if (sc.kind === 'image' && sc.dataUrl) {
        const wrap = elNode('div', 'ql-img-wrap');
        const img = elNode('img', 'ql-img');
        img.src = sc.dataUrl;
        img.alt = sc.name || entry.name;
        wrap.appendChild(img);
        detailPane.replaceChildren(wrap);
      } else if (sc.kind === 'text') {
        detailPane.replaceChildren();
        if (sc.truncated) {
          detailPane.appendChild(elNode('div', 'ql-trunc-note', `条目较大（${formatSize(sc.size || 0)}），已截取前 200 KB`));
        }
        const pre = elNode('pre', 'ql-code');
        pre.appendChild(elNode('code', '', sc.text || '（空文件）'));
        detailPane.appendChild(pre);
      } else {
        renderBinaryInspector(detailPane, sc);
      }
    } catch (err) {
      if (!isStale() && seq === entrySeq) {
        renderStateBox(detailPane, '读取条目失败', err && err.message ? err.message : String(err), 'error');
      }
    }
  }

  function renderEntries(q) {
    const query = q.trim().toLowerCase();
    treePane.replaceChildren();
    let count = 0;
    for (const entry of listed.entries || []) {
      if (query && !entry.path.toLowerCase().includes(query)) continue;
      const row = elNode('button', `ql-archive-row${entry.dir ? ' is-dir' : ''}`);
      row.type = 'button';
      row.appendChild(elNode('span', 'ql-archive-name', `${entry.dir ? '📁 ' : '📄 '}${entry.path}`));
      if (!entry.dir && typeof entry.size === 'number') {
        row.appendChild(elNode('span', 'ql-archive-size', formatSize(entry.size)));
      }
      if (!entry.dir) row.addEventListener('click', () => openEntry(entry));
      treePane.appendChild(row);
      count += 1;
      if (count >= 1000) break;
    }
    if (count === 0) {
      treePane.appendChild(elNode('div', 'ql-placeholder', '没有匹配的条目'));
    }
  }

  search.addEventListener('input', () => renderEntries(search.value));
  renderEntries('');
}

function renderMediaPreview(container, kind, ext, srcUrl, totalSize, cleanups) {
  const mime = (kind === 'audio' ? AUDIO_MIME[ext] : VIDEO_MIME[ext]) || (kind === 'audio' ? 'audio/mpeg' : 'video/mp4');
  const wrap = elNode('div', 'ql-media-wrap');
  const media = elNode(kind === 'audio' ? 'audio' : 'video', kind === 'audio' ? 'ql-audio' : 'ql-video');
  media.controls = true;
  media.preload = 'metadata';
  if (kind === 'video') media.playsInline = true;
  media.src = srcUrl;

  cleanups.push(() => {
    try {
      media.pause();
      media.removeAttribute('src');
      media.load();
    } catch {
      // Ignore media teardown error.
    }
  });

  const sizePart = typeof totalSize === 'number' && totalSize > 0 ? ` · ${formatSize(totalSize)}` : '';
  const status = elNode('div', 'ql-extra-hint', `${mime}${sizePart}`);
  media.addEventListener('error', () => {
    status.textContent = `浏览器无法解码此 ${ext} 媒体编码流，请点击下方「默认打开」`;
    status.classList.add('error');
  });

  wrap.appendChild(media);
  wrap.appendChild(status);
  container.replaceChildren(wrap);
}

async function renderMediaStreamPreview(container, item, kind, ext, rpc, cleanups, isStale) {
  try {
    const res = await rpc.callServerTool('create_media_stream_url', { path: item.path }, { timeoutMs: 15000 });
    if (isStale()) return null;
    const sc = res && res.structuredContent;
    if (sc && sc.ok && sc.url) {
      renderMediaPreview(container, kind, ext, sc.url, sc.totalSize || item.size, cleanups);
      return sc.totalSize || item.size;
    }
  } catch {
    // Fall through to bounded Blob fallback for small files when stream server is mocked/unavailable.
  }

  if (typeof URL === 'undefined' || typeof Blob === 'undefined') {
    renderStateBox(container, '当前环境不支持媒体预览', '请使用系统默认程序打开', 'warn');
    return item.size;
  }
  const fetched = await fetchFileBytes(rpc, item.path, { isStale });
  if (isStale() || !fetched) return null;
  const mime = (kind === 'audio' ? AUDIO_MIME[ext] : VIDEO_MIME[ext]) || (kind === 'audio' ? 'audio/mpeg' : 'video/mp4');
  const blobUrl = URL.createObjectURL(new Blob([fetched.bytes], { type: mime }));
  cleanups.push(() => URL.revokeObjectURL(blobUrl));
  renderMediaPreview(container, kind, ext, blobUrl, fetched.totalSize || fetched.bytes.byteLength, cleanups);
  return fetched.totalSize;
}

async function renderFontPreview(container, item, bytes, cleanups, isStale) {
  if (typeof FontFace === 'undefined' || !document.fonts) {
    renderStateBox(container, '当前环境不支持字体渲染', '请使用默认程序安装或查看', 'warn');
    return;
  }
  const familyName = `WinExpPreviewFont_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const face = new FontFace(familyName, bytes);
  await face.load();
  if (isStale()) return;
  document.fonts.add(face);
  cleanups.push(() => {
    try {
      document.fonts.delete(face);
    } catch {
      // Ignore FontFace removal error.
    }
  });

  const input = elNode('input', 'ql-extra-input');
  input.type = 'text';
  input.value = '永和九年，岁在癸丑 · The quick brown fox jumps 0123456789';

  const wrap = elNode('div', 'ql-font-wrap');
  const sizes = [14, 20, 28, 40];
  const samples = sizes.map((sz) => {
    const row = elNode('div', 'ql-font-row');
    row.appendChild(elNode('span', 'ql-font-size', `${sz}px`));
    const txt = elNode('div', 'ql-font-sample', input.value);
    txt.style.fontFamily = `"${familyName}", sans-serif`;
    txt.style.fontSize = `${sz}px`;
    row.appendChild(txt);
    wrap.appendChild(row);
    return txt;
  });

  const charset = elNode(
    'div',
    'ql-font-charset',
    'ABCDEFGHIJKLMNOPQRSTUVWXYZ  abcdefghijklmnopqrstuvwxyz  0123456789  !@#$%^&*()_+-=[]{}|;:\'",.<>?/'
  );
  charset.style.fontFamily = `"${familyName}", sans-serif`;
  wrap.appendChild(charset);

  input.addEventListener('input', () => {
    for (const s of samples) s.textContent = input.value || ' ';
  });

  const subbar = elNode('div', 'ql-extra-subbar');
  subbar.appendChild(elNode('span', 'ql-extra-chip', item.name || '字体'));
  subbar.appendChild(input);
  container.replaceChildren(subbar, wrap);
}

function renderIhexPreview(container, bytes) {
  const eng = getEngines();
  const parsed = eng.parseIntelHex(bytes);
  if (!parsed || (!parsed.ok && (!parsed.ranges || parsed.ranges.length === 0))) {
    const errMsg = (parsed && parsed.error) || (parsed && parsed.errors && parsed.errors[0]?.message) || '格式错误';
    renderStateBox(container, 'Intel HEX 解析失败', errMsg, 'error');
    return;
  }
  const bar = elNode('div', 'ql-extra-subbar');
  bar.appendChild(elNode('span', 'ql-extra-chip', `${parsed.records} 条记录`));
  bar.appendChild(elNode('span', 'ql-extra-chip', `${parsed.ranges.length} 个地址段`));
  bar.appendChild(elNode('span', 'ql-extra-chip', `有效字节 ${parsed.dataBytes} B`));
  if (parsed.entry && typeof parsed.entry.address === 'number') {
    bar.appendChild(elNode('span', 'ql-extra-chip', `入口 0x${parsed.entry.address.toString(16).toUpperCase()}`));
  }

  const list = elNode('div', 'ql-extra-list');
  for (const seg of parsed.ranges.slice(0, 12)) {
    const block = elNode('div', 'ql-toml-sec');
    block.appendChild(
      elNode(
        'div',
        'ql-toml-head',
        `段 0x${seg.address.toString(16).toUpperCase().padStart(8, '0')} (${seg.length} B)`
      )
    );
    const dumpLines = eng.formatHexDump(seg.data, seg.address, 2048);
    const pre = elNode('pre', 'ql-code ql-hex-code');
    pre.appendChild(elNode('code', '', dumpLines.join('\n')));
    block.appendChild(pre);
    list.appendChild(block);
  }
  container.replaceChildren(bar, list);
}

function renderJcampPreview(container, bytes) {
  const eng = getEngines();
  const parsed = eng.parseJcamp(bytes);
  if (!parsed || !parsed.ok) {
    renderStateBox(container, 'JCAMP-DX 解析失败', (parsed && parsed.error) || '格式错误', 'error');
    return;
  }
  const bar = elNode('div', 'ql-extra-subbar');
  bar.appendChild(elNode('span', 'ql-extra-chip', parsed.title || 'JCAMP-DX 谱图'));
  bar.appendChild(elNode('span', 'ql-extra-chip', `${parsed.total || 0} 数据点`));
  if (parsed.xUnits || parsed.yUnits) {
    bar.appendChild(elNode('span', 'ql-extra-chip', `${parsed.xUnits || 'X'} / ${parsed.yUnits || 'Y'}`));
  }

  const canvas = elNode('canvas', 'ql-3d-canvas');
  canvas.width = 620;
  canvas.height = 240;
  const stage = elNode('div', 'ql-3d-stage');
  stage.appendChild(canvas);

  if (typeof canvas.getContext === 'function' && parsed.x && parsed.x.length > 1) {
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.fillStyle = '#11161f';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      const spanX = (parsed.xMax - parsed.xMin) || 1;
      const spanY = (parsed.yMax - parsed.yMin) || 1;
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      for (let i = 0; i < parsed.x.length; i += 1) {
        const px = 20 + ((parsed.x[i] - parsed.xMin) / spanX) * (canvas.width - 40);
        const py = canvas.height - 20 - ((parsed.y[i] - parsed.yMin) / spanY) * (canvas.height - 40);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.stroke();
    }
  }

  const hdrs = elNode('div', 'ql-extra-list');
  for (const h of (parsed.headers || []).slice(0, 30)) {
    const row = elNode('div', 'ql-kv-row');
    row.appendChild(elNode('span', 'ql-kv-key', h.key));
    row.appendChild(elNode('span', 'ql-kv-val', h.value));
    hdrs.appendChild(row);
  }
  container.replaceChildren(bar, stage, hdrs);
}

function renderVcdPreview(container, bytes) {
  const eng = getEngines();
  const parsed = eng.parseVcd(bytes);
  if (!parsed || !parsed.ok) {
    renderStateBox(container, 'VCD 波形解析失败', (parsed && parsed.error) || '格式错误', 'error');
    return;
  }
  const signals = (parsed.signals || []).slice(0, 40);
  const bar = elNode('div', 'ql-extra-subbar');
  bar.appendChild(elNode('span', 'ql-extra-chip', `时间刻度 ${(parsed.timescale && parsed.timescale.text) || '默认'}`));
  bar.appendChild(elNode('span', 'ql-extra-chip', `${signals.length} 条信号`));
  bar.appendChild(elNode('span', 'ql-extra-chip', `总时间 ${parsed.endTime || 0}`));

  const canvas = elNode('canvas', 'ql-3d-canvas');
  canvas.width = 620;
  canvas.height = Math.max(160, Math.min(480, signals.length * 26 + 32));
  const stage = elNode('div', 'ql-3d-stage');
  stage.appendChild(canvas);

  if (typeof canvas.getContext === 'function' && signals.length > 0) {
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.fillStyle = '#0f141c';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      const labelW = 150;
      const plotW = canvas.width - labelW - 16;
      const endT = Math.max(1, parsed.endTime || 1);
      ctx.font = '11px monospace';
      signals.forEach((sig, idx) => {
        const yTop = 16 + idx * 26;
        const yBot = yTop + 16;
        const yMid = yTop + 8;
        ctx.fillStyle = '#cbd5e1';
        ctx.fillText(String(sig.name || sig.id).slice(0, 20), 8, yTop + 12);
        ctx.strokeStyle = sig.width > 1 ? '#60a5fa' : '#34d399';
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        const events = sig.changes || [];
        let lastVal = '0';
        for (let i = 0; i < events.length; i += 1) {
          const ev = events[i];
          const x = labelW + (ev.t / endT) * plotW;
          const prevY = lastVal === '1' ? yTop : (lastVal === '0' ? yBot : yMid);
          const nextY = ev.v === '1' ? yTop : (ev.v === '0' ? yBot : yMid);
          if (i === 0) ctx.moveTo(x, nextY);
          else {
            ctx.lineTo(x, prevY);
            ctx.lineTo(x, nextY);
          }
          lastVal = ev.v;
        }
        const finalY = lastVal === '1' ? yTop : (lastVal === '0' ? yBot : yMid);
        ctx.lineTo(labelW + plotW, finalY);
        ctx.stroke();
      });
    }
  }
  container.replaceChildren(bar, stage);
}

function renderKicadPreview(container, bytes) {
  const eng = getEngines();
  const parsed = eng.parseKicad(bytes);
  if (parsed && parsed.ok === false) {
    renderStateBox(container, 'KiCad 解析失败', parsed.error || '格式错误', 'error');
    return;
  }
  const bar = elNode('div', 'ql-extra-subbar');
  bar.appendChild(elNode('span', 'ql-extra-chip', parsed.kind === 'board' ? 'KiCad 电路板' : 'KiCad 原理图'));
  if (parsed.title) bar.appendChild(elNode('span', 'ql-extra-chip', parsed.title));
  const prims = parsed.primitives || [];
  bar.appendChild(elNode('span', 'ql-extra-chip', `${prims.length} 图元`));

  const canvas = elNode('canvas', 'ql-3d-canvas');
  canvas.width = 620;
  canvas.height = 360;
  const stage = elNode('div', 'ql-3d-stage');
  stage.appendChild(canvas);
  container.replaceChildren(bar, stage);

  if (typeof canvas.getContext === 'function') {
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.fillStyle = '#111827';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      const b = parsed.bounds || { minX: 0, minY: 0, maxX: 100, maxY: 100 };
      const spanX = (b.maxX - b.minX) || 1;
      const spanY = (b.maxY - b.minY) || 1;
      const scale = Math.min((canvas.width - 40) / spanX, (canvas.height - 40) / spanY);
      const ox = (canvas.width - spanX * scale) / 2 - b.minX * scale;
      const oy = (canvas.height - spanY * scale) / 2 - b.minY * scale;
      const mapY = (y) => (parsed.yDown === false ? canvas.height - (oy + y * scale) : oy + y * scale);

      for (const p of prims.slice(0, 18000)) {
        const col = !p.color || p.color === 'theme' ? '#38bdf8' : p.color;
        if (p.type === 'line') {
          ctx.strokeStyle = col;
          ctx.lineWidth = Math.max(0.8, (p.width || 0.2) * scale);
          ctx.beginPath();
          ctx.moveTo(ox + p.x1 * scale, mapY(p.y1));
          ctx.lineTo(ox + p.x2 * scale, mapY(p.y2));
          ctx.stroke();
        } else if (p.type === 'circle') {
          ctx.beginPath();
          ctx.arc(ox + p.x * scale, mapY(p.y), Math.max(1.2, (p.r || 0.5) * scale), 0, Math.PI * 2);
          if (p.fill) {
            ctx.fillStyle = col;
            ctx.fill();
          } else {
            ctx.strokeStyle = col;
            ctx.lineWidth = Math.max(0.8, (p.width || 0.2) * scale);
            ctx.stroke();
          }
        } else if (p.type === 'poly' && Array.isArray(p.points) && p.points.length >= 4) {
          ctx.beginPath();
          ctx.moveTo(ox + p.points[0] * scale, mapY(p.points[1]));
          for (let k = 2; k < p.points.length; k += 2) {
            ctx.lineTo(ox + p.points[k] * scale, mapY(p.points[k + 1]));
          }
          ctx.closePath();
          if (p.fill) {
            ctx.fillStyle = col;
            ctx.fill();
          } else {
            ctx.strokeStyle = col;
            ctx.lineWidth = Math.max(0.8, (p.width || 0.2) * scale);
            ctx.stroke();
          }
        }
      }
    }
  }
}

function renderDfuPreview(container, bytes) {
  const eng = getEngines();
  const parsed = eng.parseDfu(bytes);
  if (!parsed || !parsed.ok) {
    renderStateBox(container, 'DFU 解析失败', (parsed && parsed.error) || '格式错误', 'error');
    return;
  }
  const wrap = elNode('div', 'ql-extra-list');
  const summary = elNode('div', 'ql-toml-sec');
  summary.appendChild(elNode('div', 'ql-toml-head', 'USB DFU / DfuSe 固件信息'));
  const fields = [
    ['格式', parsed.dfuse ? `DfuSe v${parsed.dfuseVersion} 多镜像固件` : '标准 DFU 固件'],
    ['Vendor ID', parsed.vendor ? `0x${parsed.vendor}` : '-'],
    ['Product ID', parsed.product ? `0x${parsed.product}` : '-'],
    ['设备版本', parsed.bcdDevice || '-'],
    ['载荷总大小', `${parsed.payloadBytes} B`],
    ['CRC-32 校验', parsed.crcOk ? '通过' : '不匹配'],
  ];
  for (const [k, v] of fields) {
    const row = elNode('div', 'ql-kv-row');
    row.appendChild(elNode('span', 'ql-kv-key', k));
    row.appendChild(elNode('span', 'ql-kv-val', v));
    summary.appendChild(row);
  }
  wrap.appendChild(summary);
  if (parsed.targets && parsed.targets.length > 0) {
    for (const tgt of parsed.targets) {
      const sec = elNode('div', 'ql-toml-sec');
      sec.appendChild(elNode('div', 'ql-toml-head', `Target #${tgt.alt}: ${tgt.name || 'Image'}`));
      for (const elem of tgt.elements || []) {
        const row = elNode('div', 'ql-kv-row');
        row.appendChild(elNode('span', 'ql-kv-key', `0x${elem.address.toString(16).toUpperCase().padStart(8, '0')}`));
        row.appendChild(elNode('span', 'ql-kv-val', `${elem.size} B`));
        sec.appendChild(row);
      }
      wrap.appendChild(sec);
    }
  }
  container.replaceChildren(wrap);
}

function renderDocxView(container, parsed) {
  const wrap = elNode('div', 'ql-docx-wrap');
  if (parsed.meta && (parsed.meta.title || parsed.meta.author)) {
    const bar = elNode('div', 'ql-extra-subbar');
    if (parsed.meta.title) bar.appendChild(elNode('span', 'ql-extra-chip', parsed.meta.title));
    if (parsed.meta.author) bar.appendChild(elNode('span', 'ql-extra-chip', `作者：${parsed.meta.author}`));
    wrap.appendChild(bar);
  }
  const page = elNode('div', 'ql-docx-page');
  for (const blk of parsed.blocks) {
    if (blk.kind === 'p') {
      const tag = blk.heading ? `h${Math.min(4, blk.heading)}` : 'p';
      const pEl = elNode(tag, blk.isList ? 'ql-docx-li' : 'ql-docx-p');
      if (blk.isList) pEl.appendChild(elNode('span', 'ql-docx-bullet', '• '));
      for (const r of blk.runs) {
        let span = elNode(r.href ? 'a' : 'span', '', r.text);
        if (r.href) {
          span.href = '#';
          span.title = r.href;
        }
        if (r.bold) span.style.fontWeight = '700';
        if (r.italic) span.style.fontStyle = 'italic';
        if (r.underline) span.style.textDecoration = 'underline';
        if (r.strike) span.style.textDecoration = 'line-through';
        pEl.appendChild(span);
      }
      for (const imgUrl of blk.images) {
        const img = elNode('img', 'ql-docx-img');
        img.src = imgUrl;
        img.alt = '文档内嵌图片';
        pEl.appendChild(img);
      }
      page.appendChild(pEl);
    } else if (blk.kind === 'table') {
      const tblWrap = elNode('div', 'ql-extra-table-wrap');
      const tbl = elNode('table', 'ql-extra-table');
      const tbody = elNode('tbody');
      for (const row of blk.rows) {
        const tr = elNode('tr');
        for (const cell of row) tr.appendChild(elNode('td', '', cell));
        tbody.appendChild(tr);
      }
      tbl.appendChild(tbody);
      tblWrap.appendChild(tbl);
      page.appendChild(tblWrap);
    }
  }
  if (!page.children.length) page.appendChild(elNode('div', 'ql-placeholder', 'DOCX 正文无可见段落'));
  wrap.appendChild(page);
  container.replaceChildren(wrap);
}

function renderXlsxView(container, parsed) {
  const workbookImages = Array.isArray(parsed.workbookImages) ? parsed.workbookImages : [];
  if (!parsed.sheets.length && workbookImages.length === 0) {
    renderStateBox(container, '空工作簿', '未找到工作表', 'info');
    return;
  }
  let activeIdx = 0;
  let query = '';
  const tabBar = elNode('div', 'ql-extra-toolbar');
  const searchBar = elNode('div', 'ql-extra-subbar');
  const input = elNode('input', 'ql-extra-input');
  input.type = 'text';
  input.placeholder = '搜索当前工作表行...';
  const stats = elNode('span', 'ql-extra-chip', '');
  searchBar.appendChild(input);
  searchBar.appendChild(stats);

  const lightbox = elNode('div', 'ql-xlsx-lightbox');
  lightbox.style.display = 'none';
  const imgStrip = elNode('div', 'ql-xlsx-img-strip');
  imgStrip.style.display = 'none';
  const tableWrap = elNode('div', 'ql-extra-table-wrap');
  container.replaceChildren(tabBar, searchBar, lightbox, imgStrip, tableWrap);

  function showLightbox(imgInfo) {
    if (!imgInfo || !imgInfo.url) {
      lightbox.style.display = 'none';
      lightbox.replaceChildren();
      return;
    }
    const img = elNode('img', '', '');
    img.src = imgInfo.url;
    img.alt = imgInfo.caption || '表格图片';
    const cap = elNode('div', 'ql-extra-hint', imgInfo.caption || '表格嵌入图片');
    const closeBtn = elNode('button', 'pill-btn', '收起大图');
    closeBtn.type = 'button';
    closeBtn.addEventListener('click', () => showLightbox(null));
    lightbox.replaceChildren(img, cap, closeBtn);
    lightbox.style.display = 'flex';
  }

  function renderTabs() {
    tabBar.replaceChildren();
    parsed.sheets.forEach((sh, idx) => {
      const imgBadge = sh.images && sh.images.length > 0 ? ` (${sh.images.length}图)` : '';
      const btn = elNode('button', `pill-btn${idx === activeIdx ? ' active' : ''}`, `${sh.name}${imgBadge}`);
      btn.type = 'button';
      btn.addEventListener('click', () => {
        activeIdx = idx;
        showLightbox(null);
        renderTabs();
        renderImagesStrip();
        renderGrid();
      });
      tabBar.appendChild(btn);
    });
  }

  function renderImagesStrip() {
    const sh = parsed.sheets[activeIdx];
    const imgs = (sh && Array.isArray(sh.images) && sh.images.length > 0) ? sh.images : workbookImages;
    if (!imgs || imgs.length === 0) {
      imgStrip.style.display = 'none';
      imgStrip.replaceChildren();
      return;
    }
    imgStrip.style.display = 'flex';
    imgStrip.replaceChildren();
    for (const item of imgs) {
      const card = elNode('button', 'ql-xlsx-thumb-card');
      card.type = 'button';
      const img = elNode('img', 'ql-xlsx-thumb-img');
      img.src = item.url;
      img.alt = item.caption || '图片';
      card.appendChild(img);
      if (item.cellRef || item.caption) {
        card.appendChild(elNode('span', 'ql-xlsx-thumb-cap', item.cellRef || item.caption));
      }
      card.addEventListener('click', () => showLightbox(item));
      imgStrip.appendChild(card);
    }
  }

  function renderGrid() {
    const sh = parsed.sheets[activeIdx];
    if (!sh) {
      tableWrap.replaceChildren();
      return;
    }
    const imgCount = sh.images ? sh.images.length : 0;
    const imgLabel = imgCount > 0 ? ` · ${imgCount} 张图片` : '';
    stats.textContent = `${sh.totalRows} 行${sh.truncated ? ' (展示前500行)' : ''}${imgLabel}`;
    const q = query.trim().toLowerCase();
    const table = elNode('table', 'ql-extra-table');
    const thead = elNode('thead');
    const htr = elNode('tr');
    htr.appendChild(elNode('th', 'ql-row-num', '#'));
    for (let c = 0; c < sh.maxCol; c += 1) {
      htr.appendChild(elNode('th', '', indexToColLetter(c)));
    }
    thead.appendChild(htr);
    table.appendChild(thead);

    const tbody = elNode('tbody');
    const cellImgs = sh.cellImages instanceof Map ? sh.cellImages : null;
    for (let r = 0; r < sh.rows.length; r += 1) {
      const row = sh.rows[r];
      if (q && !row.some((v) => String(v).toLowerCase().includes(q))) continue;
      const tr = elNode('tr');
      tr.appendChild(elNode('td', 'ql-row-num', String(r + 1)));
      for (let c = 0; c < sh.maxCol; c += 1) {
        const val = row[c] !== undefined ? row[c] : '';
        const imgUrl = cellImgs ? cellImgs.get(`${r}:${c}`) : null;
        if (imgUrl) {
          const td = elNode('td', '');
          const cellImg = elNode('img', 'ql-xlsx-cell-img');
          cellImg.src = imgUrl;
          cellImg.alt = `${indexToColLetter(c)}${r + 1}`;
          cellImg.addEventListener('click', () => showLightbox({ url: imgUrl, caption: `${indexToColLetter(c)}${r + 1}` }));
          td.appendChild(cellImg);
          if (val) td.appendChild(elNode('span', '', val));
          tr.appendChild(td);
        } else {
          tr.appendChild(elNode('td', '', val));
        }
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    tableWrap.replaceChildren(table);
  }

  input.addEventListener('input', () => {
    query = input.value;
    renderGrid();
  });
  renderTabs();
  renderImagesStrip();
  renderGrid();
}

function renderPptxView(container, parsed) {
  if (!parsed.slides.length) {
    renderStateBox(container, '空演示文稿', '未找到幻灯片', 'info');
    return;
  }
  let idx = 0;
  const bar = elNode('div', 'ql-extra-toolbar');
  const btnPrev = elNode('button', 'pill-btn', '上一页');
  const label = elNode('span', 'ql-extra-chip', '');
  const btnNext = elNode('button', 'pill-btn', '下一页');
  btnPrev.type = 'button';
  btnNext.type = 'button';
  bar.appendChild(btnPrev);
  bar.appendChild(label);
  bar.appendChild(btnNext);

  const stage = elNode('div', 'ql-pptx-stage');
  container.replaceChildren(bar, stage);

  function drawSlide() {
    const s = parsed.slides[idx];
    btnPrev.disabled = idx <= 0;
    btnNext.disabled = idx >= parsed.slides.length - 1;
    label.textContent = `${idx + 1} / ${parsed.slides.length}`;

    const card = elNode('div', 'ql-pptx-card');
    card.appendChild(elNode('h3', 'ql-pptx-title', s.title));
    for (const blk of s.blocks) {
      card.appendChild(elNode('p', 'ql-pptx-p', blk));
    }
    for (const tblRows of s.tables) {
      const tw = elNode('div', 'ql-extra-table-wrap');
      const tbl = elNode('table', 'ql-extra-table');
      const tbody = elNode('tbody');
      for (const row of tblRows) {
        const tr = elNode('tr');
        for (const cell of row) tr.appendChild(elNode('td', '', cell));
        tbody.appendChild(tr);
      }
      tbl.appendChild(tbody);
      tw.appendChild(tbl);
      card.appendChild(tw);
    }
    for (const url of s.images) {
      const img = elNode('img', 'ql-docx-img');
      img.src = url;
      img.alt = `幻灯片 ${s.index} 图片`;
      card.appendChild(img);
    }
    if (s.notes) {
      const notes = elNode('div', 'ql-pptx-notes');
      notes.appendChild(elNode('div', 'ql-toml-head', '演讲者备注'));
      notes.appendChild(elNode('div', 'ql-pptx-p', s.notes));
      card.appendChild(notes);
    }
    stage.replaceChildren(card);
  }

  btnPrev.addEventListener('click', () => {
    if (idx > 0) {
      idx -= 1;
      drawSlide();
    }
  });
  btnNext.addEventListener('click', () => {
    if (idx < parsed.slides.length - 1) {
      idx += 1;
      drawSlide();
    }
  });
  drawSlide();
}

function renderPdfPreview(container, preview, rpc, filePath, isStale) {
  const pdf = preview.pdf || {};
  const canRender = Boolean(pdf.canRenderPages && !pdf.encrypted && rpc && typeof rpc.callServerTool === 'function' && filePath);
  const infoEntries = Object.entries(pdf.info || {});
  let totalPages = pdf.pageCount || 1;
  let currentPage = 0;
  let zoomPct = 100;
  let pageSeq = 0;
  let activeTab = canRender ? 'pages' : (pdf.hasText ? 'text' : (infoEntries.length > 0 ? 'info' : 'pages'));

  const toolbar = elNode('div', 'ql-extra-toolbar');
  const btnTabPages = canRender ? elNode('button', 'pill-btn', '页面视图') : null;
  const btnTabText = pdf.hasText ? elNode('button', 'pill-btn', '提取文本') : null;
  const btnTabInfo = infoEntries.length > 0 ? elNode('button', 'pill-btn', '文档属性') : null;

  if (btnTabPages) toolbar.appendChild(btnTabPages);
  if (btnTabText) toolbar.appendChild(btnTabText);
  if (btnTabInfo) toolbar.appendChild(btnTabInfo);
  if (pdf.version) toolbar.appendChild(elNode('span', 'ql-extra-chip', `PDF ${pdf.version}`));
  const chipPages = elNode('span', 'ql-extra-chip', pdf.pageCount ? `${pdf.pageCount} 页` : 'PDF');
  toolbar.appendChild(chipPages);
  if (pdf.encrypted) toolbar.appendChild(elNode('span', 'ql-extra-chip warn', '已加密'));

  const navBar = elNode('div', 'ql-extra-subbar');
  const btnPrev = elNode('button', 'pill-btn', '上一页');
  const pageLabel = elNode('span', 'ql-extra-chip', `1 / ${totalPages}`);
  const btnNext = elNode('button', 'pill-btn', '下一页');
  const btnZoomOut = elNode('button', 'pill-btn', '-');
  const zoomLabel = elNode('span', 'ql-extra-chip', '适应');
  const btnZoomIn = elNode('button', 'pill-btn', '+');
  [btnPrev, btnNext, btnZoomOut, btnZoomIn].forEach((b) => { b.type = 'button'; });
  navBar.appendChild(btnPrev);
  navBar.appendChild(pageLabel);
  navBar.appendChild(btnNext);
  navBar.appendChild(btnZoomOut);
  navBar.appendChild(zoomLabel);
  navBar.appendChild(btnZoomIn);

  const stage = elNode('div', 'ql-extra-stage');
  container.replaceChildren(toolbar, navBar, stage);

  function syncToolbarState() {
    if (btnTabPages) btnTabPages.classList.toggle('active', activeTab === 'pages');
    if (btnTabText) btnTabText.classList.toggle('active', activeTab === 'text');
    if (btnTabInfo) btnTabInfo.classList.toggle('active', activeTab === 'info');
    navBar.style.display = activeTab === 'pages' && canRender ? 'flex' : 'none';
    btnPrev.disabled = currentPage <= 0;
    btnNext.disabled = currentPage >= totalPages - 1;
    pageLabel.textContent = `${currentPage + 1} / ${totalPages}`;
    chipPages.textContent = `${totalPages} 页`;
    zoomLabel.textContent = zoomPct === 100 ? '适应' : `${zoomPct}%`;
  }

  function applyImageZoom(img) {
    if (!img) return;
    if (zoomPct === 100) {
      img.style.maxWidth = '100%';
      img.style.width = '';
    } else {
      img.style.maxWidth = 'none';
      img.style.width = `${zoomPct}%`;
    }
  }

  async function loadPdfPage(targetIdx) {
    const seq = ++pageSeq;
    currentPage = Math.max(0, targetIdx);
    syncToolbarState();
    const viewer = elNode('div', 'ql-pdf-stage');
    viewer.appendChild(elNode('div', 'ql-placeholder', `正在渲染第 ${currentPage + 1} 页...`));
    stage.replaceChildren(viewer);

    try {
      const res = await rpc.callServerTool(
        'render_pdf_page',
        { path: filePath, pageIndex: currentPage, maxDim: 1500 },
        { timeoutMs: 25000 }
      );
      if (isStale() || seq !== pageSeq || activeTab !== 'pages') return;
      const sc = res && res.structuredContent;
      if (!sc || !sc.ok || !sc.dataUrl) {
        renderStateBox(
          stage,
          'PDF 页面渲染失败',
          (sc && sc.error) || '请点击下方「默认打开」查看完整文档。',
          'warn'
        );
        return;
      }
      totalPages = Math.max(1, sc.pageCount || totalPages);
      currentPage = Math.max(0, Math.min(sc.pageIndex || 0, totalPages - 1));
      syncToolbarState();

      const img = elNode('img', 'ql-pdf-page-img');
      img.src = sc.dataUrl;
      img.alt = `第 ${currentPage + 1} 页`;
      applyImageZoom(img);
      viewer.replaceChildren(img);
    } catch (err) {
      if (!isStale() && seq === pageSeq && activeTab === 'pages') {
        renderStateBox(
          stage,
          'PDF 页面渲染失败',
          (err && err.message) || '请点击下方「默认打开」查看完整文档。',
          'warn'
        );
      }
    }
  }

  function showInfoTab() {
    activeTab = 'info';
    syncToolbarState();
    const infoBox = elNode('div', 'ql-toml-sec');
    infoBox.appendChild(elNode('div', 'ql-toml-head', '文档属性'));
    for (const [k, v] of infoEntries) {
      const row = elNode('div', 'ql-kv-row');
      row.appendChild(elNode('span', 'ql-kv-key', k));
      row.appendChild(elNode('span', 'ql-kv-val', v));
      infoBox.appendChild(row);
    }
    const listWrap = elNode('div', 'ql-extra-list');
    listWrap.appendChild(infoBox);
    stage.replaceChildren(listWrap);
  }

  function showTextTab() {
    activeTab = 'text';
    syncToolbarState();
    stage.replaceChildren();
    if (pdf.textTruncated) {
      stage.appendChild(elNode('div', 'ql-trunc-note', '文本较长，已截取前 128 KB'));
    }
    const pre = elNode('pre', 'ql-code');
    pre.appendChild(elNode('code', '', pdf.text || ''));
    stage.appendChild(pre);
  }

  if (btnTabPages) {
    btnTabPages.type = 'button';
    btnTabPages.addEventListener('click', () => {
      activeTab = 'pages';
      loadPdfPage(currentPage);
    });
  }
  if (btnTabText) {
    btnTabText.type = 'button';
    btnTabText.addEventListener('click', showTextTab);
  }
  if (btnTabInfo) {
    btnTabInfo.type = 'button';
    btnTabInfo.addEventListener('click', showInfoTab);
  }

  btnPrev.addEventListener('click', () => {
    if (currentPage > 0) loadPdfPage(currentPage - 1);
  });
  btnNext.addEventListener('click', () => {
    if (currentPage < totalPages - 1) loadPdfPage(currentPage + 1);
  });
  btnZoomOut.addEventListener('click', () => {
    zoomPct = Math.max(50, zoomPct - 25);
    syncToolbarState();
    applyImageZoom(stage.querySelector('.ql-pdf-page-img'));
  });
  btnZoomIn.addEventListener('click', () => {
    zoomPct = Math.min(200, zoomPct + 25);
    syncToolbarState();
    applyImageZoom(stage.querySelector('.ql-pdf-page-img'));
  });

  if (pdf.encrypted) {
    syncToolbarState();
    renderStateBox(stage, '受密码保护的 PDF', '无法直接预览内容，请使用下方「原生侧栏」或「默认打开」输入密码查看。', 'warn');
  } else if (canRender && activeTab === 'pages') {
    loadPdfPage(0);
  } else if (pdf.hasText) {
    showTextTab();
  } else if (infoEntries.length > 0) {
    showInfoTab();
  } else {
    syncToolbarState();
    renderStateBox(
      stage,
      pdf.textUnreadable ? '该 PDF 使用嵌入式字体编码，纯文本无法直接解析' : '未提取到纯文本（可能是扫描件或嵌入式字体 PDF）',
      '请尝试点击下方「侧栏预览」或「默认打开」查看完整排版。',
      'info'
    );
  }
}

function renderSqlitePreview(container, preview, rpc, filePath, isStale) {
  let sq = preview.sqlite || {};
  if (!sq.tables || sq.tables.length === 0) {
    renderStateBox(container, '空 SQLite 数据库', '当前数据库中没有用户表或视图', 'info');
    return;
  }

  let showSchema = false;
  const tabBar = elNode('div', 'ql-extra-toolbar');
  const navBar = elNode('div', 'ql-extra-subbar');
  const btnPrev = elNode('button', 'pill-btn', '上一页');
  const btnNext = elNode('button', 'pill-btn', '下一页');
  const btnSchema = elNode('button', 'pill-btn', '建表 SQL');
  const pageInfo = elNode('span', 'ql-extra-chip', '');
  btnPrev.type = 'button';
  btnNext.type = 'button';
  btnSchema.type = 'button';
  navBar.appendChild(btnPrev);
  navBar.appendChild(pageInfo);
  navBar.appendChild(btnNext);
  navBar.appendChild(btnSchema);

  const stage = elNode('div', 'ql-extra-table-wrap');
  container.replaceChildren(tabBar, navBar, stage);

  async function queryPage(tableName, offset) {
    try {
      const res = await rpc.callServerTool('query_sqlite_preview', {
        path: filePath,
        table: tableName,
        offset,
        limit: 100,
      });
      if (isStale()) return;
      if (res && res.structuredContent && res.structuredContent.sqlite) {
        sq = res.structuredContent.sqlite;
        draw();
      }
    } catch (err) {
      if (!isStale()) renderStateBox(stage, '查询失败', err.message, 'error');
    }
  }

  function draw() {
    tabBar.replaceChildren();
    for (const t of sq.tables) {
      const countTxt = typeof t.rowCount === 'number' ? ` (${t.rowCount})` : '';
      const btn = elNode('button', `pill-btn${t.name === sq.activeTable ? ' active' : ''}`, `${t.name}${countTxt}`);
      btn.type = 'button';
      btn.addEventListener('click', () => queryPage(t.name, 0));
      tabBar.appendChild(btn);
    }

    const startRow = sq.rows.length > 0 ? sq.offset + 1 : 0;
    const endRow = sq.offset + sq.rows.length;
    const total = typeof sq.totalRows === 'number' ? sq.totalRows : '?';
    pageInfo.textContent = `${startRow}-${endRow} / ${total}`;
    btnPrev.disabled = sq.offset <= 0;
    btnNext.disabled = typeof sq.totalRows === 'number'
      ? sq.offset + sq.rows.length >= sq.totalRows
      : sq.rows.length < sq.limit;
    btnSchema.classList.toggle('active', showSchema);

    if (showSchema) {
      const pre = elNode('pre', 'ql-code');
      pre.appendChild(elNode('code', '', sq.schemaSql || '（无建表 SQL）'));
      stage.replaceChildren(pre);
      return;
    }

    const table = elNode('table', 'ql-extra-table');
    const thead = elNode('thead');
    const htr = elNode('tr');
    for (const col of sq.columns) {
      htr.appendChild(elNode('th', '', col.type ? `${col.name} (${col.type})` : col.name));
    }
    thead.appendChild(htr);
    table.appendChild(thead);

    const tbody = elNode('tbody');
    for (const row of sq.rows) {
      const tr = elNode('tr');
      for (const cell of row) {
        const td = elNode('td', cell === null ? 'ql-null-cell' : '', cell === null ? 'NULL' : String(cell));
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    stage.replaceChildren(table);
  }

  btnPrev.addEventListener('click', () => queryPage(sq.activeTable, Math.max(0, sq.offset - sq.limit)));
  btnNext.addEventListener('click', () => queryPage(sq.activeTable, sq.offset + sq.limit));
  btnSchema.addEventListener('click', () => {
    showSchema = !showSchema;
    draw();
  });
  draw();
}

function renderBinaryInspector(container, preview) {
  const wrap = elNode('div', 'ql-extra-list');
  const magic = preview.magic;
  const info = elNode('div', 'ql-toml-sec');
  info.appendChild(elNode('div', 'ql-toml-head', (magic && magic.label) || '二进制文件'));
  if (magic && Array.isArray(magic.details) && magic.details.length > 0) {
    for (const d of magic.details) {
      const row = elNode('div', 'ql-kv-row');
      row.appendChild(elNode('span', 'ql-kv-key', d.label));
      row.appendChild(elNode('span', 'ql-kv-val', d.value));
      info.appendChild(row);
    }
  } else {
    info.appendChild(elNode('div', 'ql-placeholder', preview.reason || '二进制文件，请用系统默认程序打开'));
  }
  wrap.appendChild(info);

  if (preview.hexDump && Array.isArray(preview.hexDump.lines) && preview.hexDump.lines.length > 0) {
    const hexSec = elNode('div', 'ql-toml-sec');
    hexSec.appendChild(
      elNode(
        'div',
        'ql-toml-head',
        `十六进制头视图（前 ${preview.hexDump.shownBytes} B${preview.hexDump.truncated ? '，已截断' : ''}）`
      )
    );
    const pre = elNode('pre', 'ql-code ql-hex-code');
    pre.appendChild(elNode('code', '', preview.hexDump.lines.join('\n')));
    hexSec.appendChild(pre);
    wrap.appendChild(hexSec);
  }
  container.replaceChildren(wrap);
}

// ---------------------------------------------------------------------------
// Unified Quick Look Controller (Browser, Inline, and Question surfaces)
// ---------------------------------------------------------------------------

function createQuickLookController({
  dialogEl,
  els,
  rpc,
  actions,
  onOpen = null,
  onClose = null,
}) {
  let activeItem = null;
  let reqSeq = 0;
  let cleanups = [];

  function runCleanups() {
    for (const fn of cleanups) {
      try {
        fn();
      } catch {
        // Ignore cleanup failure.
      }
    }
    cleanups = [];
  }

  function updateMetaLine(meta, extraParts = []) {
    const segs = [...extraParts];
    if (!meta.isDirectory && typeof meta.size === 'number') {
      segs.push(`${formatSize(meta.size)} (${meta.size.toLocaleString()} B)`);
    }
    if (meta.mtimeMs) segs.push(`修改于 ${formatFullTime(meta.mtimeMs)}`);
    if (meta.isSymlink) segs.push(meta.isBrokenLink ? '失效符号链接' : '符号链接');

    const nodes = [];
    if (meta.path) {
      nodes.push(elNode('span', 'ql-meta-path', meta.path));
    }
    for (const part of segs.filter(Boolean)) {
      nodes.push(elNode('span', 'ql-meta-seg', nodes.length > 0 ? `· ${part}` : part));
    }
    els.meta.replaceChildren(...nodes);
  }

  function renderServerPreview(preview, item, isStale) {
    const meta = preview.meta || {};
    els.title.textContent = meta.name || meta.path || '快速预览';
    els.badge.textContent = preview.kind === 'directory' ? '文件夹' : (meta.ext || getEffectiveExt(item) || '文件');
    els.badge.style.display = 'inline-block';

    if (preview.kind === 'image' && preview.dataUrl) {
      const wrap = elNode('div', 'ql-img-wrap ql-content-enter');
      const img = elNode('img', 'ql-img');
      img.src = preview.dataUrl;
      img.alt = meta.name || '图片预览';
      wrap.appendChild(img);
      els.body.replaceChildren(wrap);
      const dims = preview.width && preview.height ? [`${preview.width}×${preview.height}`] : [];
      updateMetaLine(meta, dims);
      return;
    }

    if (preview.kind === 'text') {
      const ext = getEffectiveExt(item || meta);
      if (ext === '.csv' || ext === '.tsv') {
        renderCsvView(els.body, preview.text || '', ext);
      } else if (SUBTITLE_EXTS.has(ext)) {
        renderSubtitleView(els.body, preview.text || '', ext);
      } else if (ext === '.toml') {
        renderTomlView(els.body, preview.text || '');
      } else {
        els.body.replaceChildren();
        if (preview.truncated) {
          els.body.appendChild(
            elNode('div', 'ql-trunc-note ql-content-enter', `文件较大（${formatSize(meta.size)}），仅预览前 128 KB（约 ${preview.lineCount} 行）`)
          );
        }
        const pre = elNode('pre', 'ql-code ql-content-enter');
        pre.appendChild(elNode('code', '', preview.text || '（空文件）'));
        els.body.appendChild(pre);
      }
      updateMetaLine(meta);
      return;
    }

    if (preview.kind === 'pdf') {
      renderPdfPreview(els.body, preview, rpc, item.path, isStale);
      updateMetaLine(meta);
      return;
    }

    if (preview.kind === 'sqlite') {
      renderSqlitePreview(els.body, preview, rpc, item.path, isStale);
      updateMetaLine(meta);
      return;
    }

    if (preview.kind === 'directory') {
      const info = elNode(
        'div',
        'ql-placeholder ql-content-enter',
        `文件夹${typeof preview.childCount === 'number' ? ` · 包含 ${preview.childCount} 个直接子项` : ''}`
      );
      els.body.replaceChildren(info);
      updateMetaLine(meta);
      return;
    }

    renderBinaryInspector(els.body, preview);
    updateMetaLine(meta);
  }

  async function open(item) {
    if (!item || !item.path) return;
    runCleanups();
    activeItem = item;
    const seq = ++reqSeq;
    const isStale = () => seq !== reqSeq || activeItem !== item;

    const ext = getEffectiveExt(item);
    const kind = getExtraPreviewKind(item);

    els.title.textContent = item.name || item.path;
    els.badge.textContent = item.isDirectory ? '文件夹' : (ext || item.ext || '');
    els.badge.style.display = els.badge.textContent ? 'inline-block' : 'none';
    const loadingEl = elNode('div', 'ql-placeholder', '正在加载预览...');
    els.body.replaceChildren(loadingEl);
    els.meta.textContent = item.path;
    if (els.btnAux) {
      els.btnAux.style.display = !item.isDirectory && item.fileUri && rpc.canPreview() ? 'inline-flex' : 'none';
    }
    openModalDialog(dialogEl);
    if (typeof dialogEl.focus === 'function') {
      dialogEl.focus({ preventScroll: true });
    }
    if (typeof onOpen === 'function') onOpen(item);

    const needsChunkBytes = new Set([
      'model', 'font',
      'ihex', 'jcamp', 'vcd', 'kicad', 'dfu',
      'docx', 'xlsx', 'pptx',
    ]);

    try {
      if (kind === 'archive') {
        await renderArchiveServerPreview(els.body, item, rpc, isStale);
        updateMetaLine(item);
        return;
      }

      if (kind === 'audio' || kind === 'video') {
        const mediaSize = await renderMediaStreamPreview(els.body, item, kind, ext, rpc, cleanups, isStale);
        if (!isStale()) updateMetaLine({ ...item, size: mediaSize || item.size });
        return;
      }

      if (kind && needsChunkBytes.has(kind)) {
        const fetched = await fetchFileBytes(rpc, item.path, {
          isStale,
          onProgress: (read, total) => {
            if (!isStale()) {
              loadingEl.textContent = total
                ? `正在读取文件 ${formatSize(read)} / ${formatSize(total)}...`
                : `正在读取文件 ${formatSize(read)}...`;
            }
          },
        });
        if (isStale() || !fetched) return;
        const { bytes, totalSize } = fetched;
        const meta = { ...item, size: totalSize || item.size };
        updateMetaLine(meta);

        if (kind === 'model') renderModelPreview(els.body, item, bytes, cleanups);
        else if (kind === 'font') await renderFontPreview(els.body, item, bytes, cleanups, isStale);
        else if (kind === 'ihex') renderIhexPreview(els.body, bytes);
        else if (kind === 'jcamp') renderJcampPreview(els.body, bytes);
        else if (kind === 'vcd') renderVcdPreview(els.body, bytes);
        else if (kind === 'kicad') renderKicadPreview(els.body, bytes);
        else if (kind === 'dfu') renderDfuPreview(els.body, bytes);
        else if (kind === 'docx') renderDocxView(els.body, await parseOfficeDocx(bytes, cleanups));
        else if (kind === 'xlsx') renderXlsxView(els.body, await parseOfficeXlsx(bytes, cleanups));
        else if (kind === 'pptx') renderPptxView(els.body, await parseOfficePptx(bytes, cleanups));
        return;
      }

      const res = await rpc.callServerTool('preview_file_content', { path: item.path });
      if (isStale()) return;
      const preview = res && res.structuredContent && res.structuredContent.preview;
      if (!preview) {
        renderStateBox(els.body, '无法读取文件预览', '', 'error');
        return;
      }
      renderServerPreview(preview, item, isStale);
    } catch (err) {
      if (isStale()) return;
      renderStateBox(els.body, '加载预览失败', err && err.message ? err.message : String(err), 'error');
    }
  }

  function close() {
    closeModalDialog(dialogEl);
  }

  function dispose() {
    reqSeq += 1;
    activeItem = null;
    runCleanups();
  }

  if (els.btnClose) els.btnClose.addEventListener('click', close);
  if (els.btnAux) {
    els.btnAux.addEventListener('click', () => {
      if (activeItem) actions.previewInAuxPane(activeItem);
    });
  }
  if (els.btnReveal) {
    els.btnReveal.addEventListener('click', () => {
      if (activeItem) actions.reveal(activeItem.path);
    });
  }
  if (els.btnOpen) {
    els.btnOpen.addEventListener('click', () => {
      if (activeItem) actions.openDefault(activeItem.path);
    });
  }
  if (els.btnCopy) {
    els.btnCopy.addEventListener('click', async () => {
      if (activeItem) {
        const ok = await actions.copyText(activeItem.path, '已复制完整路径');
        if (ok && typeof flashButtonCopied === 'function') flashButtonCopied(els.btnCopy);
      }
    });
  }
  dialogEl.addEventListener('keydown', (e) => {
    if (e.key === ' ' && !e.repeat && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.target !== dialogEl) {
        const tag = ((e.target && e.target.tagName) || '').toUpperCase();
        if (tag === 'BUTTON' || tag === 'A' || tag === 'INPUT' || tag === 'TEXTAREA') return;
        if (els.body && typeof els.body.contains === 'function' && els.body.contains(e.target)) {
          if (els.body.scrollHeight > els.body.clientHeight) return;
        }
      }
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  });
  dialogEl.addEventListener('close', () => {
    dispose();
    if (typeof onClose === 'function') onClose();
  });

  return {
    open,
    close,
    dispose,
    getActiveItem: () => activeItem,
    isOpen: () => Boolean(dialogEl.open || dialogEl.classList.contains('open')),
    renderServerPreview,
  };
}

window.WinExplorerExtraPreview = {
  getEffectiveExt,
  getExtraPreviewKind,
  isExtraPreviewFile,
  parseCsvTsv,
  parseSubtitle,
  parseOfficeDocx,
  parseOfficeXlsx,
  parseOfficePptx,
  createQuickLookController,
};
