import { promisify } from 'node:util';
import zlib from 'node:zlib';
import {
  REMOTE_ACTION_TIMEOUT_MS,
  isRemoteOrNetworkPath,
} from './fs-browse.mjs';
import { SYMLINK_TARGET_TIMEOUT_MS, TIMEOUT_SENTINEL, inspectFilePathAsync } from './paths.mjs';
import {
  closeHandle,
  hasPrefetchedMeta,
  openReadHandle,
  readHandleAt,
  resolveRealPathSafe,
  trimIncompleteTrailingUtf8,
} from './preview-common.mjs';

export const DEFAULT_MAX_READ_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_TEXT_BYTES = 128 * 1024;
export const MAX_INFLATE_STREAMS = 400;
export const MAX_SINGLE_STREAM_OUT = 2 * 1024 * 1024;
export const MAX_TOTAL_INFLATED_BYTES = 16 * 1024 * 1024;
export const MAX_CMAP_ENTRIES = 65536;
export const TAIL_PROBE_BYTES = 128 * 1024;
export const MAX_PDF_RENDER_BYTES = 64 * 1024 * 1024;
export const REMOTE_PDF_TIMEOUT_REASON = '读取网络 PDF 超时，请稍后重试或用系统默认程序打开';

const inflateAsync = promisify(zlib.inflate);
const inflateRawAsync = promisify(zlib.inflateRaw);

const MAX_BF_RANGE = 4096;
const MAX_SCAN_STREAMS = 4000;
const IMAGE_FILTER_RE = /\/(?:DCTDecode|JPXDecode|CCITTFaxDecode|JBIG2Decode)\b/;
const NON_CONTENT_DICT_RE =
  /\/Subtype\s*\/(?:Image|Type1C|CIDFontType0C|OpenType)(?=$|[\s/<>[\]()])|\/Type\s*\/XRef(?=$|[\s/<>[\]()])|\/FontFile(?:2|3)?(?=$|[\s/<>[\]()])|\/Length1(?=$|[\s/<>[\]()])/;
const CONTENT_STREAM_OP_RE = /(?:\bBT\b|\bTj\b|\bTJ\b|\bTd\b|\bTD\b)/;

function normalizeHexToken(raw) {
  return String(raw || '').replace(/[^0-9A-Fa-f]/g, '');
}

function hexToUtf16(str, littleEndian = false) {
  const clean = normalizeHexToken(str);
  if (!clean) return '';
  if (!littleEndian && clean.length <= 2) {
    const code = parseInt(clean, 16);
    return Number.isFinite(code) && code !== 0 ? String.fromCharCode(code) : '';
  }
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  let out = '';
  for (let i = 0; i + 3 < padded.length; i += 4) {
    const code = littleEndian
      ? (parseInt(padded.slice(i + 2, i + 4), 16) << 8) | parseInt(padded.slice(i, i + 2), 16)
      : parseInt(padded.slice(i, i + 4), 16);
    if (Number.isFinite(code) && code !== 0) out += String.fromCharCode(code);
  }
  return out;
}

const hexToUtf16BE = (str) => hexToUtf16(str, false);
const hexToUtf16LE = (str) => hexToUtf16(str, true);

function hexToLatin1(str) {
  let out = '';
  const even = str.length - (str.length % 2);
  for (let i = 0; i < even; i += 2) {
    const code = parseInt(str.slice(i, i + 2), 16);
    if (!Number.isFinite(code)) continue;
    out += String.fromCharCode(code);
  }
  return out;
}

/**
 * Parse a ToUnicode CMap (beginbfchar / beginbfrange) into `target`.
 * Bounded to MAX_BF_RANGE entries per range to avoid runaway maps.
 */
export function parseToUnicodeCMap(cmapText, target = new Map(), maxEntries = MAX_CMAP_ENTRIES) {
  if (typeof cmapText !== 'string' || !cmapText) return target;
  const map = target instanceof Map ? target : new Map();
  const limit = Number.isFinite(maxEntries) && maxEntries > 0 ? maxEntries : MAX_CMAP_ENTRIES;
  if (map.size >= limit) return map;

  const bfcharRe = /beginbfchar([\s\S]*?)endbfchar/g;
  let m;
  while ((m = bfcharRe.exec(cmapText)) !== null && map.size < limit) {
    const body = m[1] || '';
    const pairRe = /<([0-9A-Fa-f\s]+)>\s*<([0-9A-Fa-f\s]+)>/g;
    let p;
    while ((p = pairRe.exec(body)) !== null && map.size < limit) {
      const src = normalizeHexToken(p[1]);
      const dst = normalizeHexToken(p[2]);
      if (!src) continue;
      map.set(src.toUpperCase(), hexToUtf16BE(dst));
    }
  }

  const bfrangeRe = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((m = bfrangeRe.exec(cmapText)) !== null && map.size < limit) {
    const body = m[1] || '';
    const rangeRe = /<([0-9A-Fa-f\s]+)>\s*<([0-9A-Fa-f\s]+)>\s*(?:<([0-9A-Fa-f\s]+)>|\[([^\]]*)\])/g;
    let r;
    while ((r = rangeRe.exec(body)) !== null && map.size < limit) {
      const loHex = normalizeHexToken(r[1]);
      const hiHex = normalizeHexToken(r[2]);
      if (!loHex || !hiHex) continue;
      const width = Math.max(loHex.length, hiHex.length);
      const lo = parseInt(loHex, 16);
      const hi = parseInt(hiHex, 16);
      if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi < lo) continue;
      const span = Math.min(hi - lo, MAX_BF_RANGE - 1);
      const keyFor = (code) => code.toString(16).toUpperCase().padStart(width, '0');
      if (r[3] !== undefined) {
        const dstHex = normalizeHexToken(r[3]);
        const base = dstHex.length >= 2 ? parseInt(dstHex.slice(-4), 16) : 0;
        const prefix = dstHex.length > 4 ? dstHex.slice(0, dstHex.length - 4) : '';
        for (let i = 0; i <= span && map.size < limit; i += 1) {
          const offset = base + i;
          if (!Number.isFinite(offset) || offset > 0xffff) break;
          map.set(keyFor(lo + i), hexToUtf16BE(prefix + offset.toString(16).toUpperCase().padStart(4, '0')));
        }
      } else {
        const items = (r[4] || '').match(/<([0-9A-Fa-f\s]+)>/g) || [];
        for (let i = 0; i <= span && i < items.length && map.size < limit; i += 1) {
          const dstHex = normalizeHexToken(items[i]);
          map.set(keyFor(lo + i), hexToUtf16BE(dstHex));
        }
      }
    }
  }

  return map;
}

/**
 * Heuristic: detect undecodable CID mojibake such as U+FFFD runs or
 * high concentration of Private Use / control-ish glyphs while keeping
 * valid CJK, ASCII and punctuation text intact.
 */
export function looksLikeMojibake(text) {
  if (typeof text !== 'string' || !text) return false;
  let replacement = 0;
  let privateUse = 0;
  let meaningful = 0;
  let nonSpace = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (
      code === 0x0a ||
      code === 0x0d ||
      code === 0x09 ||
      code === 0x20 ||
      code === 0x0b ||
      code === 0x0c ||
      code === 0xa0
    ) {
      continue;
    }
    nonSpace += 1;
    if (code === 0xfffd) {
      replacement += 1;
    } else if ((code >= 0xe000 && code <= 0xf8ff) || (code >= 0xf0000 && code <= 0x10ffff)) {
      privateUse += 1;
    } else if (
      (code >= 0x21 && code <= 0x7e) ||
      (code >= 0x00a1 && code <= 0x024f) ||
      (code >= 0x0370 && code <= 0x04ff) ||
      (code >= 0x1100 && code <= 0x11ff) ||
      (code >= 0x2000 && code <= 0x27bf) ||
      (code >= 0x3000 && code <= 0x33ff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xfe00 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      meaningful += 1;
    }
  }
  if (nonSpace === 0) return false;
  if (replacement > 0 && (nonSpace < 20 || replacement / nonSpace > 0.05)) return true;
  if (privateUse / nonSpace > 0.05) return true;
  return meaningful / nonSpace < 0.5;
}

function cleanText(raw) {
  if (!raw) return '';
  return String(raw)
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Decode a PDF literal string `(...)` body with escapes. */
function decodeLiteralString(body) {
  let out = '';
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    i += 1;
    if (i >= body.length) break;
    const esc = body[i];
    switch (esc) {
      case 'n': out += '\n'; break;
      case 'r': out += '\r'; break;
      case 't': out += '\t'; break;
      case 'b': out += '\b'; break;
      case 'f': out += '\f'; break;
      case '(': out += '('; break;
      case ')': out += ')'; break;
      case '\\': out += '\\'; break;
      case '\r': if (body[i + 1] === '\n') i += 1; break;
      case '\n': break;
      default:
        if (/[0-7]/.test(esc)) {
          let oct = esc;
          for (let k = 0; k < 2 && /[0-7]/.test(body[i + 1] || ''); k += 1) {
            i += 1;
            oct += body[i];
          }
          out += String.fromCharCode(parseInt(oct, 8) & 0xff);
        } else {
          out += esc;
        }
        break;
    }
  }
  return out;
}

/** Extract a raw PDF literal `(...)` value starting at `start` (index of '('). */
function readBalancedLiteral(text, start) {
  let depth = 0;
  let out = '';
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\') {
      out += ch;
      if (i + 1 < text.length) {
        out += text[i + 1];
        i += 1;
      }
      continue;
    }
    if (ch === '(') {
      depth += 1;
      if (depth === 1) continue;
      out += ch;
      continue;
    }
    if (ch === ')') {
      depth -= 1;
      if (depth === 0) return { value: out, end: i };
      out += ch;
      continue;
    }
    out += ch;
  }
  return null;
}

function decodePdfByteString(rawStr) {
  const str = String(rawStr || '');
  if (str.length >= 2) {
    const b0 = str.charCodeAt(0) & 0xff;
    const b1 = str.charCodeAt(1) & 0xff;
    if (b0 === 0xfe && b1 === 0xff) {
      let out = '';
      for (let i = 2; i + 1 < str.length; i += 2) {
        const code = ((str.charCodeAt(i) & 0xff) << 8) | (str.charCodeAt(i + 1) & 0xff);
        if (code !== 0) out += String.fromCharCode(code);
      }
      return out;
    }
    if (b0 === 0xff && b1 === 0xfe) {
      let out = '';
      for (let i = 2; i + 1 < str.length; i += 2) {
        const code = (str.charCodeAt(i) & 0xff) | ((str.charCodeAt(i + 1) & 0xff) << 8);
        if (code !== 0) out += String.fromCharCode(code);
      }
      return out;
    }
    if (str.length >= 3 && b0 === 0xef && b1 === 0xbb && (str.charCodeAt(2) & 0xff) === 0xbf) {
      return Buffer.from(str.slice(3), 'latin1').toString('utf8');
    }
  }
  return str;
}

function decodePdfTextValue(rawValue) {
  const raw = String(rawValue || '').trim();
  if (!raw) return '';
  if (raw.startsWith('<') && raw.endsWith('>')) {
    const hex = normalizeHexToken(raw.slice(1, -1)).toUpperCase();
    if (!hex) return '';
    // Prefer UTF-16BE when a BOM (FEFF) is present, else try BE then LE then Latin1.
    if (hex.startsWith('FEFF')) return hexToUtf16BE(hex.slice(4));
    if (hex.startsWith('FFFE')) return hexToUtf16LE(hex.slice(4));
    if (hex.startsWith('EFBBBF')) {
      return Buffer.from(hexToLatin1(hex.slice(6)), 'latin1').toString('utf8');
    }
    const be = hexToUtf16BE(hex);
    const hasPrintable = /[\x20-\x7e\u4e00-\u9fff]/.test(be);
    if (hasPrintable) return be;
    const le = hexToUtf16LE(hex);
    if (/[\x20-\x7e\u4e00-\u9fff]/.test(le)) return le;
    return hexToLatin1(hex);
  }
  if (raw.startsWith('(')) {
    return decodePdfByteString(decodeLiteralString(raw.slice(1, -1)));
  }
  return raw;
}

const INFO_KEYS = ['Title', 'Author', 'Subject', 'Creator', 'Producer', 'CreationDate', 'ModDate'];
const MAX_INFO_DICT_LEN = 8000;
const INFO_KEY_HINT_RE = /\/(?:Title|Author|Subject|Creator|Producer|CreationDate|ModDate)(?=$|[\s(<\[/])/;

export function extractInfoDict(bufText) {
  const info = {};
  if (typeof bufText !== 'string' || !bufText) return info;
  const len = bufText.length;
  let pos = 0;
  let cachedClose = -2;

  while (pos < len) {
    const start = bufText.indexOf('<<', pos);
    if (start === -1) break;
    const bodyStart = start + 2;
    if (cachedClose < bodyStart) {
      cachedClose = bufText.indexOf('>>', bodyStart);
    }
    if (cachedClose === -1) break;
    if (cachedClose - bodyStart > MAX_INFO_DICT_LEN) {
      // Jump straight to the earliest offset that can still be within MAX_INFO_DICT_LEN of cachedClose.
      pos = Math.max(bodyStart, cachedClose - MAX_INFO_DICT_LEN - 2);
      continue;
    }
    const body = bufText.slice(bodyStart, cachedClose);
    pos = cachedClose + 2;
    if (!INFO_KEY_HINT_RE.test(body)) continue;
    for (const key of INFO_KEYS) {
      if (Object.hasOwn(info, key)) continue;
      const keyRe = new RegExp(`/${key}(?=$|[\\s(<\\[/])\\s*`);
      const keyMatch = keyRe.exec(body);
      if (!keyMatch) continue;
      const valueStart = keyMatch.index + keyMatch[0].length;
      const rest = body.slice(valueStart);
      let value = '';
      if (rest.startsWith('(')) {
        const literal = readBalancedLiteral(body, valueStart);
        if (!literal) continue;
        value = decodePdfByteString(decodeLiteralString(literal.value));
      } else if (rest.startsWith('<')) {
        const close = body.indexOf('>', valueStart);
        if (close === -1) continue;
        value = decodePdfTextValue(body.slice(valueStart, close + 1));
      } else {
        const tok = /^([^\s/<>[\]()]+)/.exec(rest);
        if (!tok) continue;
        value = tok[1];
      }
      const cleaned = cleanText(value);
      if (cleaned) info[key] = cleaned;
    }
    if (Object.keys(info).length >= INFO_KEYS.length) break;
  }
  return info;
}

function extractMaxPageTreeCount(bufText) {
  let maxCount = 0;
  const countRe = /\/Count\s+(\d+)/g;
  let m;
  while ((m = countRe.exec(bufText)) !== null) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > maxCount) maxCount = n;
  }
  return maxCount;
}

function extractPageCount(bufText, { partialRead = false } = {}) {
  let count = 0;
  const pageRe = /\/Type\s*\/Page(?![A-Za-z0-9_])/g;
  let m;
  while ((m = pageRe.exec(bufText)) !== null) count += 1;
  const maxCount = extractMaxPageTreeCount(bufText);
  if (partialRead) return Math.max(count, maxCount);
  if (count > 0) return count;
  return maxCount;
}

function analyzeCMap(cmap) {
  let has2 = false;
  let has4 = false;
  if (cmap && cmap.size > 0) {
    for (const key of cmap.keys()) {
      if (key.length === 2) has2 = true;
      else if (key.length === 4) has4 = true;
      if (has2 && has4) break;
    }
  }
  return { has2, has4 };
}

function decodePdfStringToken(token, cmap, cmapMeta = null) {
  const raw = String(token || '').trim();
  if (!raw) return '';
  const meta = cmap && cmap.size > 0 ? (cmapMeta || analyzeCMap(cmap)) : null;
  if (raw.startsWith('<')) {
    const hex = normalizeHexToken(raw.slice(1, -1)).toUpperCase();
    if (!hex) return '';
    if (meta) {
      const paddedHex = hex.length % 2 === 1 ? `${hex}0` : hex;
      let out = '';
      let i = 0;
      while (i < paddedHex.length) {
        if (i + 4 <= paddedHex.length) {
          const k4 = paddedHex.slice(i, i + 4);
          const m4 = cmap.get(k4);
          if (m4 !== undefined) {
            out += m4;
            i += 4;
            continue;
          }
        }
        if (meta.has2 && i + 2 <= paddedHex.length) {
          const k2 = paddedHex.slice(i, i + 2);
          const m2 = cmap.get(k2);
          if (m2 !== undefined) {
            out += m2;
            i += 2;
            continue;
          }
          if (!meta.has4) {
            out += hexToLatin1(k2);
            i += 2;
            continue;
          }
        }
        if (i + 4 <= paddedHex.length) {
          out += hexToUtf16BE(paddedHex.slice(i, i + 4));
          i += 4;
        } else {
          out += hexToLatin1(paddedHex.slice(i, i + 2));
          i += 2;
        }
      }
      return out;
    }
    return hexToUtf16BE(hex);
  }
  if (raw.startsWith('(')) {
    const decoded = decodeLiteralString(raw.slice(1, -1));
    if (meta) {
      let out = '';
      let mapped = false;
      let i = 0;
      while (i < decoded.length) {
        if (meta.has4 && i + 1 < decoded.length) {
          const k4 = ((decoded.charCodeAt(i) << 8) | decoded.charCodeAt(i + 1))
            .toString(16)
            .toUpperCase()
            .padStart(4, '0');
          const v4 = cmap.get(k4);
          if (v4 !== undefined) {
            out += v4;
            mapped = true;
            i += 2;
            continue;
          }
        }
        if (meta.has2) {
          const k2 = (decoded.charCodeAt(i) & 0xff)
            .toString(16)
            .toUpperCase()
            .padStart(2, '0');
          const v2 = cmap.get(k2);
          if (v2 !== undefined) {
            out += v2;
            mapped = true;
            i += 1;
            continue;
          }
        }
        if (meta.has4 && !meta.has2 && i + 1 < decoded.length) {
          out += decoded[i] + decoded[i + 1];
          i += 2;
        } else {
          out += decoded[i];
          i += 1;
        }
      }
      return mapped ? out : decoded;
    }
    return decoded;
  }
  return '';
}

const PDF_DELIM_RE = /[\s()<>[\]{}/%'"]/;
const PDF_NUM_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;

function readPdfArray(text, start) {
  const items = [];
  let i = start + 1;
  const len = text.length;
  while (i < len) {
    const ch = text[i];
    if (ch <= ' ') {
      i += 1;
      continue;
    }
    if (ch === '%') {
      while (i < len && text[i] !== '\n' && text[i] !== '\r') i += 1;
      continue;
    }
    if (ch === ']') {
      return { items, end: i };
    }
    if (ch === '(') {
      const literal = readBalancedLiteral(text, i);
      if (!literal) {
        i += 1;
        continue;
      }
      items.push({ type: 'str', raw: `(${literal.value})` });
      i = literal.end + 1;
      continue;
    }
    if (ch === '<') {
      if (text[i + 1] === '<') {
        i += 2;
        continue;
      }
      const close = text.indexOf('>', i + 1);
      if (close === -1) {
        i += 1;
        continue;
      }
      items.push({ type: 'hex', raw: text.slice(i, close + 1) });
      i = close + 1;
      continue;
    }
    if (ch === '+' || ch === '-' || ch === '.' || (ch >= '0' && ch <= '9')) {
      let j = i + 1;
      while (j < len && !PDF_DELIM_RE.test(text[j])) j += 1;
      const word = text.slice(i, j);
      if (PDF_NUM_RE.test(word)) {
        items.push({ type: 'num', value: Number(word) });
      }
      i = j;
      continue;
    }
    i += 1;
  }
  return { items, end: len - 1 };
}

function extractTextFromContentStream(content, cmap) {
  const out = [];
  const cmapMeta = analyzeCMap(cmap);
  const len = content.length;
  const operands = [];
  let inText = false;
  let pending = '';
  let lastTmY = null;

  const pushOperand = (op) => {
    if (operands.length >= 16) operands.shift();
    operands.push(op);
  };

  const flush = (withNewline) => {
    if (pending) {
      out.push(pending);
      pending = '';
    }
    if (withNewline && out.length > 0 && out[out.length - 1] !== '\n') {
      out.push('\n');
    }
  };

  const popLastString = () => {
    for (let k = operands.length - 1; k >= 0; k -= 1) {
      const item = operands[k];
      if (item.type === 'str' || item.type === 'hex') return item.raw;
    }
    return null;
  };

  const popLastNumbers = (count) => {
    const nums = [];
    for (let k = operands.length - 1; k >= 0 && nums.length < count; k -= 1) {
      if (operands[k].type === 'num') nums.unshift(operands[k].value);
    }
    return nums;
  };

  let i = 0;
  while (i < len) {
    const ch = content[i];
    if (ch <= ' ') {
      i += 1;
      continue;
    }
    if (ch === '%') {
      while (i < len && content[i] !== '\n' && content[i] !== '\r') i += 1;
      continue;
    }
    if (ch === '(') {
      const literal = readBalancedLiteral(content, i);
      if (!literal) {
        i += 1;
        continue;
      }
      if (inText) pushOperand({ type: 'str', raw: `(${literal.value})` });
      i = literal.end + 1;
      continue;
    }
    if (ch === '<') {
      if (content[i + 1] === '<') {
        i += 2;
        continue;
      }
      const close = content.indexOf('>', i + 1);
      if (close === -1) {
        i += 1;
        continue;
      }
      if (inText) pushOperand({ type: 'hex', raw: content.slice(i, close + 1) });
      i = close + 1;
      continue;
    }
    if (ch === '[') {
      const arr = readPdfArray(content, i);
      if (inText) pushOperand({ type: 'arr', items: arr.items });
      i = arr.end + 1;
      continue;
    }
    if (ch === '/') {
      i += 1;
      while (i < len && !PDF_DELIM_RE.test(content[i])) i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      if (inText) {
        const strRaw = popLastString();
        flush(true);
        if (strRaw) {
          pending += decodePdfStringToken(strRaw, cmap, cmapMeta);
          flush(false);
        }
        operands.length = 0;
      }
      i += 1;
      continue;
    }
    if (ch === ')' || ch === '>' || ch === ']' || ch === '{' || ch === '}') {
      i += 1;
      continue;
    }

    let j = i + 1;
    while (j < len && !PDF_DELIM_RE.test(content[j])) j += 1;
    const word = content.slice(i, j);
    i = j;

    if (word === 'BT') {
      inText = true;
      operands.length = 0;
      continue;
    }
    if (word === 'ET') {
      if (inText) {
        flush(false);
        inText = false;
        operands.length = 0;
      }
      continue;
    }
    if (!inText) continue;

    if (PDF_NUM_RE.test(word)) {
      pushOperand({ type: 'num', value: Number(word) });
      continue;
    }

    if (word === 'Tj') {
      const strRaw = popLastString();
      if (strRaw) pending += decodePdfStringToken(strRaw, cmap, cmapMeta);
      flush(false);
    } else if (word === 'TJ') {
      let arr = null;
      for (let k = operands.length - 1; k >= 0; k -= 1) {
        if (operands[k].type === 'arr') {
          arr = operands[k].items;
          break;
        }
      }
      if (arr) {
        let lastGap = 0;
        for (const item of arr) {
          if (item.type === 'num') {
            lastGap = item.value;
            continue;
          }
          if (lastGap <= -180 && pending && !pending.endsWith(' ')) {
            pending += ' ';
          }
          lastGap = 0;
          pending += decodePdfStringToken(item.raw, cmap, cmapMeta);
        }
        flush(false);
      }
    } else if (word === 'Td' || word === 'TD') {
      const nums = popLastNumbers(2);
      const dy = nums.length === 2 ? nums[1] : NaN;
      flush(!Number.isFinite(dy) || dy !== 0);
      if (lastTmY !== null && Number.isFinite(dy)) lastTmY += dy;
    } else if (word === 'T*') {
      flush(true);
    } else if (word === 'Tm') {
      const nums = popLastNumbers(6);
      if (nums.length === 6) {
        const ty = nums[5];
        if (lastTmY !== null && Number.isFinite(ty) && Math.abs(ty - lastTmY) > 0.5) {
          flush(true);
        } else {
          flush(false);
        }
        if (Number.isFinite(ty)) lastTmY = ty;
      }
    }
    operands.length = 0;
  }

  flush(false);
  return out.join('');
}

function extractOuterStreamDict(header) {
  const dictEnd = header.lastIndexOf('>>');
  if (dictEnd < 0) {
    const fallbackStart = header.lastIndexOf('<<');
    return fallbackStart >= 0 ? header.slice(fallbackStart) : header;
  }
  let depth = 1;
  let dictStart = 0;
  for (let i = dictEnd - 1; i >= 1; ) {
    if (header[i - 1] === '>' && header[i] === '>') {
      depth += 1;
      i -= 2;
      continue;
    }
    if (header[i - 1] === '<' && header[i] === '<') {
      depth -= 1;
      if (depth === 0) {
        dictStart = i - 1;
        break;
      }
      i -= 2;
      continue;
    }
    i -= 1;
  }
  return header.slice(dictStart, dictEnd + 2);
}

function collectStreams(buf) {
  const streams = [];
  const text = buf.toString('latin1');
  const streamRe = /\bstream\r?\n/g;
  let m;
  let scanned = 0;
  while (
    (m = streamRe.exec(text)) !== null &&
    streams.length < MAX_INFLATE_STREAMS &&
    scanned < MAX_SCAN_STREAMS
  ) {
    scanned += 1;
    const start = m.index + m[0].length;
    const end = text.indexOf('endstream', start);
    if (end === -1) break;
    streamRe.lastIndex = end + 9;
    const headerStart = Math.max(0, m.index - 2048);
    const header = text.slice(headerStart, m.index);
    const dict = extractOuterStreamDict(header);
    if (IMAGE_FILTER_RE.test(dict) || NON_CONTENT_DICT_RE.test(dict)) continue;
    if (/\/Filter\b/.test(dict) && !/\/FlateDecode\b/.test(dict)) continue;
    streams.push({
      dict,
      startByte: start,
      endByte: end,
    });
  }
  return streams;
}

export async function inspectPdfFile(
  filePath,
  {
    maxReadBytes = DEFAULT_MAX_READ_BYTES,
    maxTextBytes = DEFAULT_MAX_TEXT_BYTES,
    maxTotalInflatedBytes = MAX_TOTAL_INFLATED_BYTES,
    knownDrives = [],
    remoteTimeoutMs = REMOTE_ACTION_TIMEOUT_MS,
    prefetchedMeta = null,
  } = {}
) {
  const remote = isRemoteOrNetworkPath(filePath, knownDrives);
  const knownIsSymlink = hasPrefetchedMeta(prefetchedMeta) && typeof prefetchedMeta.isSymlink === 'boolean'
    ? prefetchedMeta.isSymlink
    : undefined;
  const rp = await resolveRealPathSafe(filePath, {
    knownDrives,
    knownIsSymlink,
    timeoutMs: SYMLINK_TARGET_TIMEOUT_MS,
    remoteTimeoutMs,
  });
  if (rp.timedOut) {
    return { ok: false, timedOut: true, error: REMOTE_PDF_TIMEOUT_REASON };
  }
  const effectiveRemote = Boolean(remote || rp.isRemote);
  const ioTarget = rp.isSymlink || rp.isRemote ? (rp.realPath || filePath) : filePath;
  const statTarget = rp.isRemote ? ioTarget : filePath;
  const timeoutMs = effectiveRemote && remoteTimeoutMs > 0 ? remoteTimeoutMs : 0;

  const meta = hasPrefetchedMeta(prefetchedMeta)
    ? prefetchedMeta
    : await inspectFilePathAsync(statTarget, { timeoutMs });

  if (!meta.exists) return { ok: false, error: '文件不存在或无法读取' };
  if (meta.isDirectory) return { ok: false, error: '目标不是 PDF 文件' };
  if (meta.isBrokenLink) return { ok: false, error: '符号链接目标已失效' };

  let handle = null;
  let timedOut = false;
  try {
    const opened = await openReadHandle(ioTarget, timeoutMs);
    if (opened === TIMEOUT_SENTINEL) {
      timedOut = true;
      return { ok: false, timedOut: true, error: REMOTE_PDF_TIMEOUT_REASON };
    }
    handle = opened;

    const readLen = Math.min(meta.size, maxReadBytes);
    const buf = Buffer.allocUnsafe(Math.max(0, readLen));
    let bytesRead = 0;
    if (readLen > 0) {
      const readRes = await readHandleAt(handle, ioTarget, timeoutMs, buf, 0, readLen, 0);
      if (readRes === TIMEOUT_SENTINEL) {
        timedOut = true;
        return { ok: false, timedOut: true, error: REMOTE_PDF_TIMEOUT_REASON };
      }
      bytesRead = readRes.bytesRead;
    }
    const data = buf.subarray(0, bytesRead);

    const headerProbe = data.subarray(0, 16).toString('latin1');
    const headerMatch = /%PDF-(\d+\.\d+)/.exec(headerProbe);
    if (!headerMatch) {
      return { ok: false, error: '文件头不是有效的 PDF (%PDF-)' };
    }
    const version = headerMatch[1];

    const partialRead = meta.size > bytesRead;
    let tailText = '';
    if (partialRead) {
      const tailStart = Math.max(bytesRead, meta.size - TAIL_PROBE_BYTES);
      const tailLen = meta.size - tailStart;
      if (tailLen > 0) {
        const tailBuf = Buffer.allocUnsafe(tailLen);
        const tailRes = await readHandleAt(handle, ioTarget, timeoutMs, tailBuf, 0, tailLen, tailStart);
        if (tailRes === TIMEOUT_SENTINEL) {
          timedOut = true;
          return { ok: false, timedOut: true, error: REMOTE_PDF_TIMEOUT_REASON };
        }
        tailText = tailBuf.subarray(0, tailRes.bytesRead).toString('latin1');
      }
    }

    const bufText = data.toString('latin1');
    const probeText = tailText ? `${bufText}\n${tailText}` : bufText;
    const encrypted = /\/Encrypt(?:\s+\d+\s+\d+\s+R\b|\s*<<)/.test(probeText);
    const info = extractInfoDict(probeText);
    const pageCount = extractPageCount(probeText, { partialRead });

    let cmap = new Map();
    const contentChunks = [];
    const totalInflateBudget =
      typeof maxTotalInflatedBytes === 'number' && maxTotalInflatedBytes > 0
        ? maxTotalInflatedBytes
        : MAX_TOTAL_INFLATED_BYTES;
    let totalInflatedBytes = 0;
    if (!encrypted) {
      const streams = collectStreams(data);
      for (const stream of streams) {
        let endByte = stream.endByte;
        while (endByte > stream.startByte && (data[endByte - 1] === 0x0a || data[endByte - 1] === 0x0d)) {
          endByte -= 1;
        }
        const rawSlice = data.subarray(stream.startByte, endByte);
        if (!rawSlice.length) continue;
        if (IMAGE_FILTER_RE.test(stream.dict) || NON_CONTENT_DICT_RE.test(stream.dict)) continue;
        let decoded = null;
        if (/\/FlateDecode\b/.test(stream.dict)) {
          const remaining = totalInflateBudget - totalInflatedBytes;
          if (remaining <= 0) break;
          const streamMaxOut = Math.min(MAX_SINGLE_STREAM_OUT, remaining);
          try {
            decoded = await inflateAsync(rawSlice, { maxOutputLength: streamMaxOut });
          } catch {
            try {
              decoded = await inflateRawAsync(rawSlice, { maxOutputLength: streamMaxOut });
            } catch {
              decoded = null;
            }
          }
          if (decoded) totalInflatedBytes += decoded.length;
        } else if (!/\/Filter\b/.test(stream.dict)) {
          decoded = rawSlice;
        }
        if (!decoded) continue;
        const text = decoded.toString('latin1');
        if (/\bbegincmap\b|\bbeginbf/.test(text)) {
          parseToUnicodeCMap(text, cmap, MAX_CMAP_ENTRIES);
        } else if (CONTENT_STREAM_OP_RE.test(text)) {
          contentChunks.push(text);
        }
      }
    }

    let rawText = '';
    if (contentChunks.length > 0) {
      rawText = extractTextFromContentStream(contentChunks.join('\n'), cmap);
    }
    let finalText = cleanText(rawText);
    let textTruncated = false;
    if (finalText.length > 0) {
      const encoded = Buffer.from(finalText, 'utf8');
      if (encoded.length > maxTextBytes) {
        const sliced = trimIncompleteTrailingUtf8(encoded.subarray(0, maxTextBytes));
        finalText = cleanText(sliced.toString('utf8'));
        textTruncated = true;
      }
    }

    let textUnreadable = false;
    if (finalText && looksLikeMojibake(finalText)) {
      finalText = '';
      textUnreadable = true;
    }

    const canRenderPages =
      process.platform === 'win32' &&
      !effectiveRemote &&
      !encrypted &&
      meta.size <= MAX_PDF_RENDER_BYTES;

    return {
      ok: true,
      pdf: {
        version,
        pageCount,
        encrypted,
        info,
        text: finalText,
        textTruncated,
        hasText: finalText.length > 0,
        textUnreadable,
        canRenderPages,
        remote: effectiveRemote,
        partialRead: meta.size > bytesRead,
      },
    };
  } catch (err) {
    return { ok: false, error: `读取 PDF 失败：${err.code || err.message}` };
  } finally {
    await closeHandle(handle, timedOut);
  }
}
