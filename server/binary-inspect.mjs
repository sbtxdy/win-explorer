function readAscii(buf, start, len) {
  if (!buf || start < 0 || start + len > buf.length) return '';
  return buf.subarray(start, start + len).toString('latin1');
}

function hasBytes(buf, offset, sig) {
  if (!buf || offset < 0 || offset + sig.length > buf.length) return false;
  for (let i = 0; i < sig.length; i += 1) {
    if (buf[offset + i] !== sig[i]) return false;
  }
  return true;
}

function readU16LE(buf, off) {
  return off + 2 <= buf.length ? buf.readUInt16LE(off) : null;
}

function readU16BE(buf, off) {
  return off + 2 <= buf.length ? buf.readUInt16BE(off) : null;
}

function readU32LE(buf, off) {
  return off + 4 <= buf.length ? buf.readUInt32LE(off) : null;
}

function readU32BE(buf, off) {
  return off + 4 <= buf.length ? buf.readUInt32BE(off) : null;
}

/**
 * Identify common binary formats by magic bytes and extract lightweight header metadata.
 * @param {Buffer|Uint8Array} rawBuf
 * @param {string} ext
 * @returns {{ label: string, details: Array<{ label: string, value: string }> } | null}
 */
export function detectBinaryFormat(rawBuf, ext = '') {
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf || []);
  if (buf.length < 2) return null;
  const lowerExt = String(ext || '').toLowerCase();

  // PE / EXE / DLL / SYS
  if (buf[0] === 0x4d && buf[1] === 0x5a) {
    const details = [];
    const peOff = readU32LE(buf, 0x3c);
    if (peOff !== null && peOff > 0 && peOff + 24 <= buf.length && hasBytes(buf, peOff, [0x50, 0x45, 0x00, 0x00])) {
      const machine = readU16LE(buf, peOff + 4);
      const archMap = {
        0x8664: 'x64 (AMD64)',
        0x014c: 'x86 (32-bit)',
        0xaa64: 'ARM64',
        0x01c4: 'ARM Thumb-2',
      };
      if (machine !== null) {
        details.push({ label: '架构', value: archMap[machine] || `0x${machine.toString(16)}` });
      }
      const sections = readU16LE(buf, peOff + 6);
      if (sections !== null) details.push({ label: '区段数', value: String(sections) });
      const chars = readU16LE(buf, peOff + 22);
      if (chars !== null) details.push({ label: '类型', value: (chars & 0x2000) ? 'DLL 动态库' : '可执行映像' });
      return { label: 'Windows PE 可执行文件 / 动态库', details };
    }
    return { label: 'DOS / MZ 可执行文件', details };
  }

  // ELF
  if (hasBytes(buf, 0, [0x7f, 0x45, 0x4c, 0x46])) {
    const bits = buf[4] === 2 ? '64-bit' : buf[4] === 1 ? '32-bit' : '未知位宽';
    const endian = buf[5] === 1 ? 'Little-Endian' : buf[5] === 2 ? 'Big-Endian' : '';
    return {
      label: 'ELF 可执行文件 / 共享库',
      details: [
        { label: '格式', value: [bits, endian].filter(Boolean).join(' · ') },
      ],
    };
  }

  // WebAssembly
  if (hasBytes(buf, 0, [0x00, 0x61, 0x73, 0x6d])) {
    const ver = readU32LE(buf, 4);
    return {
      label: 'WebAssembly 二进制模块 (.wasm)',
      details: ver !== null ? [{ label: '版本', value: String(ver) }] : [],
    };
  }

  // Photoshop PSD
  if (hasBytes(buf, 0, [0x38, 0x42, 0x50, 0x53])) {
    const ver = readU16BE(buf, 4);
    const channels = readU16BE(buf, 12);
    const height = readU32BE(buf, 14);
    const width = readU32BE(buf, 18);
    const depth = readU16BE(buf, 22);
    const details = [];
    if (width !== null && height !== null) details.push({ label: '画布尺寸', value: `${width} × ${height} px` });
    if (channels !== null) details.push({ label: '通道数', value: String(channels) });
    if (depth !== null) details.push({ label: '位深', value: `${depth} bit` });
    return { label: ver === 2 ? 'Adobe Photoshop PSB 大型文档' : 'Adobe Photoshop PSD 文档', details };
  }

  // Live2D MOC3
  if (hasBytes(buf, 0, [0x4d, 0x4f, 0x43, 0x33])) {
    const ver = buf.length > 4 ? buf[4] : null;
    return {
      label: 'Live2D Cubism 模型 (.moc3)',
      details: ver !== null ? [{ label: 'MOC3 版本', value: `v${ver}` }] : [],
    };
  }

  // Blender .blend
  if (readAscii(buf, 0, 7) === 'BLENDER') {
    const ptr = buf[7] === 0x5f ? '64-bit' : buf[7] === 0x2d ? '32-bit' : '';
    const verRaw = readAscii(buf, 9, 3);
    const ver = /^\d{3}$/.test(verRaw) ? `${verRaw[0]}.${verRaw.slice(1)}` : '';
    const details = [];
    if (ver) details.push({ label: 'Blender 版本', value: ver });
    if (ptr) details.push({ label: '指针位宽', value: ptr });
    return { label: 'Blender 工程文件 (.blend)', details };
  }

  // FBX Binary
  if (readAscii(buf, 0, 18) === 'Kaydara FBX Binary') {
    const ver = readU32LE(buf, 23);
    return {
      label: 'Autodesk FBX 二进制 3D 模型',
      details: ver ? [{ label: 'FBX 版本', value: String(ver) }] : [],
    };
  }

  // OLE2 Compound Document (.doc/.xls/.ppt/.msi/Thumbs.db)
  if (hasBytes(buf, 0, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
    const hintMap = {
      '.doc': 'Word 97-2003 二进制文档 (.doc)',
      '.xls': 'Excel 97-2003 二进制表格 (.xls)',
      '.ppt': 'PowerPoint 97-2003 二进制演示文稿 (.ppt)',
      '.msi': 'Windows Installer 安装包 (.msi)',
      '.msg': 'Outlook 邮件文件 (.msg)',
    };
    return {
      label: hintMap[lowerExt] || 'OLE2 复合二进制文档',
      details: [{ label: '容器格式', value: 'Microsoft Compound Binary File' }],
    };
  }

  // SQLite 3
  if (readAscii(buf, 0, 16) === 'SQLite format 3\0') {
    const pageSize = readU16BE(buf, 16);
    return {
      label: 'SQLite 3 数据库',
      details: pageSize ? [{ label: '页大小', value: `${pageSize === 1 ? 65536 : pageSize} B` }] : [],
    };
  }

  // PDF
  if (readAscii(buf, 0, 5) === '%PDF-') {
    const ver = readAscii(buf, 5, 3).replace(/[^\d.]/g, '');
    return {
      label: 'PDF 文档',
      details: ver ? [{ label: 'PDF 版本', value: ver }] : [],
    };
  }

  // Archives
  if (hasBytes(buf, 0, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) {
    return { label: '7-Zip 压缩包 (.7z)', details: [] };
  }
  if (hasBytes(buf, 0, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07])) {
    return { label: buf[6] === 0x01 ? 'RAR5 压缩包 (.rar)' : 'RAR 压缩包 (.rar)', details: [] };
  }
  if (hasBytes(buf, 0, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])) {
    return { label: 'XZ 压缩文件 (.xz)', details: [] };
  }
  if (hasBytes(buf, 0, [0x42, 0x5a, 0x68])) {
    return { label: 'BZip2 压缩文件 (.bz2)', details: [] };
  }
  if (hasBytes(buf, 0, [0x28, 0xb5, 0x2f, 0xfd])) {
    return { label: 'Zstandard 压缩文件 (.zst)', details: [] };
  }
  if (hasBytes(buf, 0, [0x1f, 0x8b])) {
    return { label: 'Gzip 压缩文件 (.gz)', details: [] };
  }
  if (hasBytes(buf, 0, [0x50, 0x4b, 0x03, 0x04]) || hasBytes(buf, 0, [0x50, 0x4b, 0x05, 0x06])) {
    return { label: 'ZIP / OpenXML 归档容器', details: [] };
  }

  // TIFF
  if (hasBytes(buf, 0, [0x49, 0x49, 0x2a, 0x00]) || hasBytes(buf, 0, [0x4d, 0x4d, 0x00, 0x2a])) {
    return {
      label: 'TIFF 图像文件',
      details: [{ label: '字节序', value: buf[0] === 0x49 ? 'Little-Endian' : 'Big-Endian' }],
    };
  }

  // ISO Base Media (HEIC/HEIF/MP4/MOV)
  if (readAscii(buf, 4, 4) === 'ftyp' && buf.length >= 12) {
    const brand = readAscii(buf, 8, 4).trim();
    const heicBrands = new Set(['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1']);
    return {
      label: heicBrands.has(brand.toLowerCase()) ? 'HEIC / HEIF 高效图像' : 'ISO BMFF 媒体容器 (MP4/MOV)',
      details: brand ? [{ label: '主品牌 (ftyp)', value: brand }] : [],
    };
  }

  // RIFF (WAV / AVI / WEBP)
  if (readAscii(buf, 0, 4) === 'RIFF' && buf.length >= 12) {
    const form = readAscii(buf, 8, 4);
    return {
      label: `RIFF ${form.trim()} 媒体容器`,
      details: [{ label: '类型标识', value: form.trim() }],
    };
  }

  // EBML (MKV / WebM)
  if (hasBytes(buf, 0, [0x1a, 0x45, 0xdf, 0xa3])) {
    return { label: 'Matroska / WebM (EBML) 媒体容器', details: [] };
  }

  // Apache Parquet
  if (readAscii(buf, 0, 4) === 'PAR1') {
    return { label: 'Apache Parquet 列式数据文件', details: [] };
  }

  // Java Class / Mach-O Fat
  if (hasBytes(buf, 0, [0xca, 0xfe, 0xba, 0xbe])) {
    const second = readU32BE(buf, 4);
    if (second !== null && second <= 30) {
      return { label: 'Apple Universal Mach-O 胖二进制', details: [{ label: '架构数', value: String(second) }] };
    }
    const major = readU16BE(buf, 6);
    const minor = readU16BE(buf, 4);
    return {
      label: 'Java 编译字节码 (.class)',
      details: major !== null ? [{ label: 'Class 版本', value: `${major}.${minor ?? 0}` }] : [],
    };
  }

  // Mach-O 32/64
  if (
    hasBytes(buf, 0, [0xcf, 0xfa, 0xed, 0xfe]) ||
    hasBytes(buf, 0, [0xce, 0xfa, 0xed, 0xfe]) ||
    hasBytes(buf, 0, [0xfe, 0xed, 0xfa, 0xcf]) ||
    hasBytes(buf, 0, [0xfe, 0xed, 0xfa, 0xce])
  ) {
    return { label: 'Apple Mach-O 可执行/目标文件', details: [] };
  }

  // Python .pyc fallback by extension
  if (lowerExt === '.pyc' && buf.length >= 8) {
    const magic = readU16LE(buf, 0);
    return {
      label: 'Python 编译字节码 (.pyc)',
      details: magic !== null ? [{ label: 'Magic', value: `0x${magic.toString(16)}` }] : [],
    };
  }

  return null;
}

/**
 * Format a Buffer prefix as classic 16-byte-per-line hex + ASCII dump lines.
 * @param {Buffer|Uint8Array} rawBuf
 * @param {number} maxBytes
 * @returns {{ lines: string[], shownBytes: number, totalBytes: number, truncated: boolean }}
 */
export function formatHexDumpLines(rawBuf, maxBytes = 4096) {
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf || []);
  const totalBytes = buf.length;
  const shownBytes = Math.min(totalBytes, Math.max(16, maxBytes));
  const lines = [];

  for (let off = 0; off < shownBytes; off += 16) {
    const addr = off.toString(16).padStart(8, '0');
    let hexLeft = '';
    let hexRight = '';
    let ascii = '';
    for (let j = 0; j < 16; j += 1) {
      if (off + j < shownBytes) {
        const b = buf[off + j];
        const hex = b.toString(16).padStart(2, '0');
        if (j < 8) hexLeft += `${hex} `;
        else hexRight += `${hex} `;
        ascii += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '.';
      } else {
        if (j < 8) hexLeft += '   ';
        else hexRight += '   ';
        ascii += ' ';
      }
    }
    lines.push(`${addr}  ${hexLeft} ${hexRight} |${ascii}|`);
  }

  return {
    lines,
    shownBytes,
    totalBytes,
    truncated: totalBytes > shownBytes,
  };
}
