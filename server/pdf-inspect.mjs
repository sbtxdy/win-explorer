import fs from 'node:fs';
import zlib from 'node:zlib';

const DEFAULT_MAX_READ_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_TEXT_BYTES = 128 * 1024;
const MAX_INFLATE_STREAMS = 400;
const MAX_SINGLE_STREAM_OUT = 2 * 1024 * 1024;

function decodeUtf16BeHex(hexRaw) {
  const clean = String(hexRaw || '').replace(/\s+/g, '');
  if (!clean) return '';
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const buf = Buffer.from(padded, 'hex');
  if (buf.length === 1) return String.fromCharCode(buf[0]);
  let out = '';
  for (let i = 0; i + 1 < buf.length; i += 2) {
    const code = (buf[i] << 8) | buf[i + 1];
    if (code !== 0) out += String.fromCharCode(code);
  }
  return out;
}

export function parseToUnicodeCMap(cmapText, target = { twoByte: new Map(), oneByte: new Map() }) {
  if (!cmapText || !cmapText.includes('beginbf')) return target;

  for (const sec of cmapText.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const pair of sec[1].matchAll(/<([0-9A-Fa-f\s]+)>\s*<([0-9A-Fa-f\s]+)>/g)) {
      const srcHex = pair[1].replace(/\s+/g, '').toUpperCase();
      const dstUnicode = decodeUtf16BeHex(pair[2]);
      if (!srcHex || !dstUnicode) continue;
      if (srcHex.length === 4) target.twoByte.set(srcHex, dstUnicode);
      else if (srcHex.length === 2) target.oneByte.set(srcHex, dstUnicode);
    }
  }

  for (const sec of cmapText.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    const body = sec[1];
    for (const rangeArr of body.matchAll(/<([0-9A-Fa-f\s]+)>\s*<([0-9A-Fa-f\s]+)>\s*\[([\s\S]*?)\]/g)) {
      const sHex = rangeArr[1].replace(/\s+/g, '').toUpperCase();
      const eHex = rangeArr[2].replace(/\s+/g, '').toUpperCase();
      const startCode = Number.parseInt(sHex, 16);
      const endCode = Number.parseInt(eHex, 16);
      if (!Number.isFinite(startCode) || !Number.isFinite(endCode) || endCode < startCode || endCode - startCode > 4096) {
        continue;
      }
      const items = [...rangeArr[3].matchAll(/<([0-9A-Fa-f\s]+)>/g)];
      const map = sHex.length === 4 ? target.twoByte : sHex.length === 2 ? target.oneByte : null;
      if (!map) continue;
      const padLen = sHex.length;
      for (let idx = 0; idx < items.length && startCode + idx <= endCode; idx += 1) {
        const key = (startCode + idx).toString(16).toUpperCase().padStart(padLen, '0');
        const val = decodeUtf16BeHex(items[idx][1]);
        if (val) map.set(key, val);
      }
    }

    for (const rangeSingle of body.matchAll(/<([0-9A-Fa-f\s]+)>\s*<([0-9A-Fa-f\s]+)>\s*<([0-9A-Fa-f\s]+)>/g)) {
      const sHex = rangeSingle[1].replace(/\s+/g, '').toUpperCase();
      const eHex = rangeSingle[2].replace(/\s+/g, '').toUpperCase();
      const dstHex = rangeSingle[3].replace(/\s+/g, '').toUpperCase();
      const startCode = Number.parseInt(sHex, 16);
      const endCode = Number.parseInt(eHex, 16);
      const dstStart = Number.parseInt(dstHex, 16);
      if (
        !Number.isFinite(startCode) ||
        !Number.isFinite(endCode) ||
        !Number.isFinite(dstStart) ||
        endCode < startCode ||
        endCode - startCode > 4096
      ) {
        continue;
      }
      const map = sHex.length === 4 ? target.twoByte : sHex.length === 2 ? target.oneByte : null;
      if (!map) continue;
      const padLen = sHex.length;
      for (let code = startCode; code <= endCode; code += 1) {
        const key = code.toString(16).toUpperCase().padStart(padLen, '0');
        const uCode = dstStart + (code - startCode);
        if (uCode > 0 && uCode <= 0xffff) {
          map.set(key, String.fromCharCode(uCode));
        }
      }
    }
  }

  return target;
}

function decodeWithCMap(buf, cmap) {
  if (!buf || buf.length === 0 || !cmap) return null;
  if (cmap.twoByte.size > 0 && buf.length >= 2 && buf.length % 2 === 0) {
    let hits = 0;
    const total = buf.length / 2;
    let out = '';
    for (let i = 0; i + 1 < buf.length; i += 2) {
      const hex = ((buf[i] << 8) | buf[i + 1]).toString(16).toUpperCase().padStart(4, '0');
      const mapped = cmap.twoByte.get(hex);
      if (mapped !== undefined) {
        hits += 1;
        out += mapped;
      }
    }
    if (hits > 0 && hits >= Math.ceil(total * 0.5)) {
      return out;
    }
  }
  if (cmap.oneByte.size > 0) {
    let hits = 0;
    let out = '';
    for (let i = 0; i < buf.length; i += 1) {
      const hex = buf[i].toString(16).toUpperCase().padStart(2, '0');
      const mapped = cmap.oneByte.get(hex);
      if (mapped !== undefined) {
        hits += 1;
        out += mapped;
      } else if (buf[i] >= 0x20 && buf[i] <= 0x7e) {
        out += String.fromCharCode(buf[i]);
      }
    }
    if (hits > 0 && hits >= Math.ceil(buf.length * 0.4)) {
      return out;
    }
  }
  return null;
}

function parsePdfLiteralBytes(raw) {
  if (!raw) return Buffer.alloc(0);
  const bytes = [];
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== '\\') {
      bytes.push(raw.charCodeAt(i) & 0xff);
      continue;
    }
    i += 1;
    if (i >= raw.length) break;
    const esc = raw[i];
    if (esc === 'n') bytes.push(0x0a);
    else if (esc === 'r') bytes.push(0x0d);
    else if (esc === 't') bytes.push(0x09);
    else if (esc === 'b') bytes.push(0x08);
    else if (esc === 'f') bytes.push(0x0c);
    else if (esc === '(' || esc === ')' || esc === '\\') bytes.push(esc.charCodeAt(0));
    else if (esc === '\r') {
      if (raw[i + 1] === '\n') i += 1;
    } else if (esc === '\n') {
      // Escaped newline continuation.
    } else if (esc >= '0' && esc <= '7') {
      let oct = esc;
      for (let k = 0; k < 2 && i + 1 < raw.length; k += 1) {
        const next = raw[i + 1];
        if (next >= '0' && next <= '7') {
          oct += next;
          i += 1;
        } else {
          break;
        }
      }
      bytes.push(parseInt(oct, 8) & 0xff);
    } else {
      bytes.push(esc.charCodeAt(0) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

function decodePdfLiteralString(raw, cmap = null) {
  return decodePdfBytes(parsePdfLiteralBytes(raw), cmap);
}

function decodePdfHexString(hexRaw, cmap = null) {
  const clean = String(hexRaw || '').replace(/\s+/g, '');
  if (!clean) return '';
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const buf = Buffer.from(padded, 'hex');
  return decodePdfBytes(buf, cmap);
}

function decodePdfBytes(buf, cmap = null) {
  if (!buf || buf.length === 0) return '';
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < buf.length; i += 2) {
      const code = (buf[i] << 8) | buf[i + 1];
      if (code !== 0) out += String.fromCharCode(code);
    }
    return out;
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le').replace(/\0/g, '');
  }
  if (cmap) {
    const mapped = decodeWithCMap(buf, cmap);
    if (mapped !== null) return mapped;
  }
  return buf.toString('latin1');
}

function readBalancedParen(str, startIdx) {
  let depth = 1;
  let i = startIdx;
  let out = '';
  while (i < str.length && depth > 0) {
    const ch = str[i];
    if (ch === '\\') {
      out += ch;
      if (i + 1 < str.length) {
        out += str[i + 1];
        i += 2;
        continue;
      }
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        i += 1;
        break;
      }
    }
    out += ch;
    i += 1;
  }
  return { raw: out, nextIndex: i };
}

function extractPdfInfo(latinText) {
  const info = {};
  const keys = ['Title', 'Author', 'Subject', 'Creator', 'Producer', 'CreationDate', 'ModDate'];
  for (const key of keys) {
    const re = new RegExp(`/${key}\\s*(?:(\\()|<([0-9A-Fa-f\\s]*)>)`, 'g');
    const m = re.exec(latinText);
    if (!m) continue;
    let val = '';
    if (m[1]) {
      const parsed = readBalancedParen(latinText, m.index + m[0].length);
      val = decodePdfLiteralString(parsed.raw);
    } else if (m[2] !== undefined) {
      val = decodePdfHexString(m[2]);
    }
    const cleaned = val.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '').trim();
    if (cleaned) info[key] = cleaned.slice(0, 300);
  }
  return info;
}

function countPdfPages(latinText) {
  const pageMatches = latinText.match(/\/Type\s*\/Page(?![A-Za-z0-9_])/g);
  if (pageMatches && pageMatches.length > 0) {
    return pageMatches.length;
  }
  let maxCount = null;
  for (const m of latinText.matchAll(/\/Count\s+(\d+)/g)) {
    const n = Number.parseInt(m[1], 10);
    if (Number.isFinite(n) && n > 0 && (maxCount === null || n > maxCount)) {
      maxCount = n;
    }
  }
  return maxCount;
}

function cleanExtractedText(text) {
  return text
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function looksLikeMojibake(text) {
  const nonSpace = String(text || '').replace(/\s+/g, '');
  if (!nonSpace) return true;

  let cjk = 0;
  let latin1High = 0;
  let latin1Symbols = 0;
  let asciiWord = 0;
  let weirdOther = 0;
  let replacement = 0;

  for (const ch of nonSpace) {
    const cp = ch.codePointAt(0);
    if (cp === 0xfffd) {
      replacement += 1;
    } else if (
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0x3400 && cp <= 0x4dbf) ||
      (cp >= 0x3000 && cp <= 0x30ff) ||
      (cp >= 0xff00 && cp <= 0xffef)
    ) {
      cjk += 1;
    } else if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a) || (cp >= 0x30 && cp <= 0x39)) {
      asciiWord += 1;
    } else if (cp >= 0x80 && cp <= 0xff) {
      latin1High += 1;
      if (cp <= 0xbf) latin1Symbols += 1;
    } else if (cp >= 0x20 && cp <= 0x7e) {
      // ASCII punctuation
    } else if (cp >= 0x2000 && cp <= 0x206f) {
      // General punctuation (bullets, em-dash, quotes, ellipsis)
    } else {
      weirdOther += 1;
    }
  }

  const total = nonSpace.length;
  if (replacement / total > 0.1) return true;
  if (cjk / total >= 0.08 && latin1High / total <= 0.12) return false;
  if (latin1Symbols >= 2 && (latin1High + weirdOther) / total > 0.12) return true;
  if (latin1High >= 5 && latin1High / total > 0.22 && cjk / total < 0.05) return true;
  if ((latin1High + weirdOther) / total > 0.35 && cjk / total < 0.05) return true;

  if (total >= 20 && cjk === 0 && asciiWord / total < 0.55 && (latin1High + weirdOther) / total > 0.1) {
    return true;
  }
  return false;
}

function extractTextOperators(streamStr, cmap = null) {
  if (!streamStr || (!streamStr.includes('Tj') && !streamStr.includes('TJ') && !streamStr.includes("'") && !streamStr.includes('"'))) {
    return '';
  }
  const chunks = [];
  const btBlocks = streamStr.matchAll(/\bBT\b([\s\S]*?)\bET\b/g);
  for (const blockMatch of btBlocks) {
    const block = blockMatch[1];
    let i = 0;
    const lineParts = [];
    while (i < block.length) {
      const ch = block[i];
      if (ch === '(') {
        const { raw, nextIndex } = readBalancedParen(block, i + 1);
        i = nextIndex;
        const rest = block.slice(i, i + 16);
        if (/^\s*(?:Tj|'|")/.test(rest)) {
          const decoded = decodePdfLiteralString(raw, cmap);
          if (decoded) lineParts.push(decoded);
        }
        continue;
      }
      if (ch === '<' && block[i + 1] !== '<') {
        const endHex = block.indexOf('>', i + 1);
        if (endHex > i) {
          const hexRaw = block.slice(i + 1, endHex);
          i = endHex + 1;
          const rest = block.slice(i, i + 16);
          if (/^\s*(?:Tj|'|")/.test(rest)) {
            const decoded = decodePdfHexString(hexRaw, cmap);
            if (decoded) lineParts.push(decoded);
          }
          continue;
        }
      }
      if (ch === '[') {
        const endArr = block.indexOf(']', i + 1);
        if (endArr > i && /\s*TJ\b/.test(block.slice(endArr + 1, endArr + 12))) {
          const arrBody = block.slice(i + 1, endArr);
          let j = 0;
          let arrText = '';
          while (j < arrBody.length) {
            if (arrBody[j] === '(') {
              const parsed = readBalancedParen(arrBody, j + 1);
              arrText += decodePdfLiteralString(parsed.raw, cmap);
              j = parsed.nextIndex;
            } else if (arrBody[j] === '<') {
              const endH = arrBody.indexOf('>', j + 1);
              if (endH > j) {
                arrText += decodePdfHexString(arrBody.slice(j + 1, endH), cmap);
                j = endH + 1;
              } else {
                j += 1;
              }
            } else {
              const numMatch = /^-\d+(?:\.\d+)?/.exec(arrBody.slice(j));
              if (numMatch && Number.parseFloat(numMatch[0]) <= -180) {
                arrText += ' ';
              }
              j += numMatch ? numMatch[0].length : 1;
            }
          }
          if (arrText.trim()) lineParts.push(arrText);
          i = endArr + 1;
          continue;
        }
      }
      if ((ch === 'T' && (block[i + 1] === 'd' || block[i + 1] === 'D' || block[i + 1] === '*')) && lineParts.length > 0) {
        lineParts.push('\n');
      }
      i += 1;
    }
    const blockText = lineParts.join('').trim();
    if (blockText) chunks.push(blockText);
  }
  return chunks.join('\n');
}

function tryInflateStream(slice) {
  try {
    return zlib.inflateSync(slice, { maxOutputLength: MAX_SINGLE_STREAM_OUT });
  } catch {
    try {
      return zlib.inflateRawSync(slice, { maxOutputLength: MAX_SINGLE_STREAM_OUT });
    } catch {
      return null;
    }
  }
}

/**
 * Inspect PDF metadata, page count, encryption status, and extract readable text.
 * Supports /ToUnicode CMaps and suppresses undecodable CID mojibake when page rendering is available.
 */
export async function inspectPdfFile(
  filePath,
  fileSize,
  { maxReadBytes = DEFAULT_MAX_READ_BYTES, maxTextBytes = DEFAULT_MAX_TEXT_BYTES } = {}
) {
  let handle;
  try {
    handle = await fs.promises.open(filePath, 'r');
    const readLen = Math.min(Math.max(0, Number(fileSize) || 0), maxReadBytes);
    if (readLen < 8) {
      return { ok: false, error: 'PDF 文件过小或为空' };
    }
    const buf = Buffer.allocUnsafe(readLen);
    const { bytesRead } = await handle.read(buf, 0, readLen, 0);
    const slice = buf.subarray(0, bytesRead);
    const header = slice.subarray(0, 16).toString('latin1');
    const verMatch = /%PDF-(\d+\.\d+)/.exec(header);
    if (!verMatch) {
      return { ok: false, error: '文件头不是有效的 PDF (%PDF-)' };
    }

    const latinText = slice.toString('latin1');
    const encrypted = /\/Encrypt\b/.test(latinText);
    const info = extractPdfInfo(latinText);
    const pageCount = countPdfPages(latinText);
    const canRenderPages = process.platform === 'win32';

    const contentStreams = [];
    const cmap = { twoByte: new Map(), oneByte: new Map() };

    if (!encrypted) {
      const streamRe = /stream\r?\n/g;
      let match;
      let streamCount = 0;
      while ((match = streamRe.exec(latinText)) !== null) {
        if (streamCount >= MAX_INFLATE_STREAMS) break;
        const dictStart = Math.max(0, match.index - 400);
        const dictSnippet = latinText.slice(dictStart, match.index);
        const startOffset = match.index + match[0].length;
        const endIdx = latinText.indexOf('endstream', startOffset);
        if (endIdx < 0) continue;
        streamCount += 1;

        let endOffset = endIdx;
        while (endOffset > startOffset && (slice[endOffset - 1] === 0x0a || slice[endOffset - 1] === 0x0d)) {
          endOffset -= 1;
        }
        const rawStream = slice.subarray(startOffset, endOffset);
        if (rawStream.length === 0 || rawStream.length > MAX_SINGLE_STREAM_OUT) {
          streamRe.lastIndex = endIdx + 9;
          continue;
        }

        let contentStr = '';
        if (/\/FlateDecode\b/.test(dictSnippet)) {
          const inflated = tryInflateStream(rawStream);
          if (inflated) contentStr = inflated.toString('latin1');
        } else if (!/\/DCTDecode\b|\/JPXDecode\b|\/CCITTFaxDecode\b|\/JBIG2Decode\b/.test(dictSnippet)) {
          contentStr = rawStream.toString('latin1');
        }

        if (contentStr) {
          if (contentStr.includes('begincmap') && contentStr.includes('beginbf')) {
            parseToUnicodeCMap(contentStr, cmap);
          } else if (
            contentStr.includes('Tj') ||
            contentStr.includes('TJ') ||
            contentStr.includes("'") ||
            contentStr.includes('"')
          ) {
            contentStreams.push(contentStr);
          }
        }
        streamRe.lastIndex = endIdx + 9;
      }
    }

    const activeCMap = cmap.twoByte.size > 0 || cmap.oneByte.size > 0 ? cmap : null;
    const textParts = [];
    let textBytes = 0;
    let textTruncated = false;

    for (const contentStr of contentStreams) {
      if (textBytes >= maxTextBytes) {
        textTruncated = true;
        break;
      }
      const extracted = extractTextOperators(contentStr, activeCMap);
      if (extracted) {
        textParts.push(extracted);
        textBytes += Buffer.byteLength(extracted, 'utf8');
      }
    }

    const joined = cleanExtractedText(textParts.join('\n\n'));
    const finalBuf = Buffer.from(joined, 'utf8');
    let finalText = finalBuf.length > maxTextBytes
      ? finalBuf.subarray(0, maxTextBytes).toString('utf8')
      : joined;
    if (finalBuf.length > maxTextBytes) textTruncated = true;

    let textUnreadable = false;
    if (finalText && looksLikeMojibake(finalText)) {
      finalText = '';
      textTruncated = false;
      textUnreadable = true;
    }

    return {
      ok: true,
      pdf: {
        version: verMatch[1],
        pageCount,
        encrypted,
        info,
        text: finalText,
        textTruncated,
        hasText: finalText.length > 0,
        textUnreadable,
        canRenderPages,
        partialRead: Number(fileSize) > bytesRead,
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: `PDF 解析失败：${err && err.message ? err.message : String(err)}`,
    };
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Ignore close error.
      }
    }
  }
}
