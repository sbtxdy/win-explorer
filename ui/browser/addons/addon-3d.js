// Optional preview addon: zero-dependency software 3D viewer (STL / OBJ / PLY / GLB / GLTF).
// Registers itself with window.WinExplorerPreviewAddons; no external deps, no innerHTML / eval.
(function () {
  'use strict';

  var ADDON_ID = 'model3d';
  var SUPPORTED_EXTS = ['.stl', '.obj', '.ply', '.glb', '.gltf'];
  var MAX_RENDER_FACES = 25000;
  var MAX_PARSE_FACES = 400000;

  var HOST = typeof window !== 'undefined' ? window : {};

  // ---------- generic helpers ----------

  function noop() {}

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function isObj(v) {
    return !!v && typeof v === 'object';
  }

  function fallbackSize(bytes) {
    var n = Number(bytes);
    if (!isFinite(n) || n < 0) return '0 B';
    if (n < 1024) return n + ' B';
    var units = ['KB', 'MB', 'GB', 'TB'];
    var value = n;
    var idx = -1;
    while (value >= 1024 && idx < units.length - 1) {
      value /= 1024;
      idx += 1;
    }
    return (Math.round(value * 10) / 10) + ' ' + units[idx];
  }

  function fallbackEl(tag, className, text) {
    var node = null;
    try {
      node = document.createElement(tag || 'div');
    } catch (err) {
      return null;
    }
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function readText(bytes) {
    var text = '';
    var CHUNK = 8192;
    for (var i = 0; i < bytes.length; i += CHUNK) {
      var end = Math.min(i + CHUNK, bytes.length);
      var part = '';
      for (var j = i; j < end; j += 1) part += String.fromCharCode(bytes[j]);
      text += part;
    }
    return text;
  }

  function toBytes(payload, helpers) {
    if (!payload || typeof payload.data !== 'string') return null;
    if (payload.encoding === 'utf8') {
      var utf8 = readText(new Uint8Array(0));
      try {
        return new TextEncoder().encode(payload.data);
      } catch (err) {
        return new Uint8Array(0);
      }
    }
    try {
      if (helpers && typeof helpers.decodeBase64 === 'function') {
        var decoded = helpers.decodeBase64(payload.data);
        if (decoded instanceof Uint8Array) return decoded;
        if (decoded && typeof decoded.length === 'number') return Uint8Array.from(decoded);
      }
    } catch (err2) {
      return null;
    }
    return null;
  }

  function readU32LE(buf, off) {
    if (off < 0 || off + 4 > buf.length) return 0;
    return ((buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24)) >>> 0);
  }

  function readF32LE(buf, off) {
    if (off < 0 || off + 4 > buf.length) return 0;
    var view = new DataView(buf.buffer, buf.byteOffset + off, 4);
    return view.getFloat32(0, true);
  }

  function decodeBase64ToBytes(b64) {
    try {
      var bin = atob(String(b64 || '').replace(/\s+/g, ''));
      var out = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
      return out;
    } catch (err) {
      return new Uint8Array(0);
    }
  }

  // ---------- geometry model ----------

  function emptyGeometry() {
    return { positions: [], indices: [], pointsOnly: false };
  }

  function summarize(positions, indices, pointsOnly) {
    var count = positions.length / 3;
    var minX = Infinity, minY = Infinity, minZ = Infinity;
    var maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (var i = 0; i < positions.length; i += 3) {
      var x = positions[i], y = positions[i + 1], z = positions[i + 2];
      if (!isFinite(x) || !isFinite(y) || !isFinite(z)) continue;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
    }
    if (!isFinite(minX)) {
      minX = minY = minZ = 0;
      maxX = maxY = maxZ = 0;
    }
    return {
      vertexCount: count,
      faceCount: Math.floor(indices.length / 3),
      pointsOnly: !!pointsOnly || indices.length === 0,
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
      size: [maxX - minX, maxY - minY, maxZ - minZ],
    };
  }

  function downsampleIndices(indices, maxFaces) {
    var faceCount = Math.floor(indices.length / 3);
    if (faceCount <= maxFaces) return indices;
    var step = Math.ceil(faceCount / maxFaces);
    var out = [];
    for (var f = 0; f < faceCount; f += step) {
      out.push(indices[f * 3], indices[f * 3 + 1], indices[f * 3 + 2]);
    }
    return out;
  }

  // ---------- STL ----------

  function looksLikeBinaryStl(bytes) {
    if (bytes.length < 84) return false;
    var triCount = readU32LE(bytes, 80);
    if (triCount === 0) return false;
    var expected = 84 + triCount * 50;
    if (expected === bytes.length) return true;
    return triCount > 0 && expected <= bytes.length && expected > bytes.length - 50;
  }

  function parseStlBinary(bytes) {
    var geo = emptyGeometry();
    var triCount = readU32LE(bytes, 80);
    var limit = Math.min(triCount, MAX_PARSE_FACES);
    var offset = 84;
    var pos = geo.positions;
    var idx = geo.indices;
    for (var t = 0; t < limit && offset + 50 <= bytes.length; t += 1) {
      var base = offset + 12; // skip normal
      var v0 = pos.length / 3;
      pos.push(readF32LE(bytes, base), readF32LE(bytes, base + 4), readF32LE(bytes, base + 8));
      pos.push(readF32LE(bytes, base + 12), readF32LE(bytes, base + 16), readF32LE(bytes, base + 20));
      pos.push(readF32LE(bytes, base + 24), readF32LE(bytes, base + 28), readF32LE(bytes, base + 32));
      idx.push(v0, v0 + 1, v0 + 2);
      offset += 50;
    }
    return { geometry: geo, truncated: triCount > limit, declaredFaces: triCount };
  }

  function parseStlAscii(text) {
    var geo = emptyGeometry();
    var pos = geo.positions;
    var idx = geo.indices;
    var faceVertCount = 0;
    var faceStart = 0;
    var faceLimitReached = false;
    var re = /vertex\s+(-?[\d.eE+-]+)\s+(-?[\d.eE+-]+)\s+(-?[\d.eE+-]+)/g;
    var m;
    while ((m = re.exec(text)) !== null) {
      if (geo.indices.length / 3 >= MAX_PARSE_FACES) {
        faceLimitReached = true;
        break;
      }
      pos.push(Number(m[1]), Number(m[2]), Number(m[3]));
      faceVertCount += 1;
      if (faceVertCount === 3) {
        idx.push(faceStart, faceStart + 1, faceStart + 2);
        faceStart += 3;
        faceVertCount = 0;
      }
    }
    return { geometry: geo, truncated: faceLimitReached, declaredFaces: idx.length / 3 };
  }

  function parseStl(bytes, text) {
    if (looksLikeBinaryStl(bytes)) {
      var bin = parseStlBinary(bytes);
      bin.formatLabel = 'Binary STL';
      return bin;
    }
    var ascii = parseStlAscii(text);
    ascii.formatLabel = 'ASCII STL';
    return ascii;
  }

  // ---------- OBJ ----------

  function parseObj(text) {
    var geo = emptyGeometry();
    var pos = geo.positions;
    var idx = geo.indices;
    var vCount = 0;
    var lines = text.split(/\r?\n/);
    var limitHit = false;

    function resolve(token) {
      var n = parseInt(token.split('/')[0], 10);
      if (!isFinite(n) || n === 0) return -1;
      return n > 0 ? n - 1 : vCount + n;
    }

    for (var li = 0; li < lines.length; li += 1) {
      var line = lines[li];
      if (!line) continue;
      var head = line.charCodeAt(0);
      if (head === 118 && (line.charCodeAt(1) === 32 || line.charCodeAt(1) === 9)) {
        var vp = line.trim().split(/\s+/);
        pos.push(Number(vp[1]) || 0, Number(vp[2]) || 0, Number(vp[3]) || 0);
        vCount += 1;
      } else if (head === 102 && (line.charCodeAt(1) === 32 || line.charCodeAt(1) === 9)) {
        if (idx.length / 3 >= MAX_PARSE_FACES) {
          limitHit = true;
          break;
        }
        var fp = line.trim().split(/\s+/);
        var ring = [];
        for (var k = 1; k < fp.length; k += 1) {
          var vi = resolve(fp[k]);
          if (vi >= 0) ring.push(vi);
        }
        for (var f = 1; f + 1 < ring.length; f += 1) {
          idx.push(ring[0], ring[f], ring[f + 1]);
        }
      }
    }
    if (idx.length === 0 && pos.length > 0) geo.pointsOnly = true;
    return { geometry: geo, truncated: limitHit, declaredFaces: idx.length / 3, formatLabel: 'OBJ' };
  }

  // ---------- PLY ----------

  function parsePly(bytes, text) {
    var geo = emptyGeometry();
    var pos = geo.positions;
    var idx = geo.indices;
    var lineStart = 0;
    var headerEnd = -1;
    var headerLines = [];
    while (lineStart < text.length) {
      var nl = text.indexOf('\n', lineStart);
      if (nl < 0) break;
      var line = text.slice(lineStart, nl).replace(/\r$/, '');
      headerLines.push(line);
      if (/^end_header\s*$/.test(line)) {
        headerEnd = nl + 1;
        break;
      }
      lineStart = nl + 1;
      if (headerLines.length > 4000) break;
    }
    if (headerEnd < 0) return { geometry: geo, truncated: false, declaredFaces: 0, formatLabel: 'PLY', error: '缺少 end_header' };

    var formatLine = '';
    var vertexProps = [];
    var faceProps = [];
    var vertexCount = 0;
    var faceCount = 0;
    var current = null;
    for (var i = 0; i < headerLines.length; i += 1) {
      var parts = headerLines[i].trim().split(/\s+/);
      if (!parts[0]) continue;
      if (parts[0] === 'format') formatLine = parts[1] || '';
      else if (parts[0] === 'element') {
        current = { name: parts[1], count: parseInt(parts[2], 10) || 0, props: [] };
        if (current.name === 'vertex') {
          vertexCount = current.count;
          vertexProps = current.props;
        } else if (current.name === 'face') {
          faceCount = current.count;
          faceProps = current.props;
        } else {
          current = null;
        }
      } else if (parts[0] === 'property' && current) {
        if (parts[1] === 'list') current.props.push({ list: true, countType: parts[2], type: parts[3], name: parts[4] });
        else current.props.push({ list: false, type: parts[1], name: parts[2] });
      }
    }

    var isBinary = formatLine.indexOf('binary') === 0;
    var isBE = formatLine.indexOf('big_endian') >= 0;
    var limitHit = false;

    if (!isBinary) {
      var bodyLines = text.slice(headerEnd).split(/\r?\n/);
      var cursor = 0;
      var vRead = 0;
      for (; vRead < vertexCount && cursor < bodyLines.length; vRead += 1) {
        var parts2 = bodyLines[cursor].trim().split(/\s+/);
        cursor += 1;
        if (vertexProps.length === 0) {
          pos.push(Number(parts2[0]) || 0, Number(parts2[1]) || 0, Number(parts2[2]) || 0);
          continue;
        }
        var xyz = [0, 0, 0];
        var slot = 0;
        for (var pi = 0; pi < vertexProps.length; pi += 1) {
          if (vertexProps[pi].list) continue;
          var value = Number(parts2[pi]) || 0;
          var nm = String(vertexProps[pi].name || '').toLowerCase();
          if (nm === 'x' || nm === 'y' || nm === 'z') xyz[nm === 'x' ? 0 : nm === 'y' ? 1 : 2] = value;
          else if (slot < 3) {
            slot += 1;
          }
        }
        pos.push(xyz[0], xyz[1], xyz[2]);
      }
      var fRead = 0;
      for (; fRead < faceCount && cursor < bodyLines.length; fRead += 1) {
        if (idx.length / 3 >= MAX_PARSE_FACES) {
          limitHit = true;
          break;
        }
        var fp = bodyLines[cursor].trim().split(/\s+/);
        cursor += 1;
        var ring = [];
        if (faceProps.length > 0 && faceProps[0].list) {
          var n = parseInt(fp[0], 10) || 0;
          for (var k = 1; k <= n && k < fp.length; k += 1) ring.push(parseInt(fp[k], 10) || 0);
        } else {
          for (var c = 0; c < fp.length; c += 1) ring.push(parseInt(fp[c], 10) || 0);
        }
        for (var t = 1; t + 1 < ring.length; t += 1) idx.push(ring[0], ring[t], ring[t + 1]);
      }
    } else {
      var sizes = { char: 1, uchar: 1, int8: 1, uint8: 1, short: 2, ushort: 2, int16: 2, uint16: 2, int: 4, uint: 4, int32: 4, uint32: 4, float: 4, float32: 4, double: 8, float64: 8 };
      var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
      var off = headerEnd;
      function readScalar(type) {
        var size = sizes[type] || 1;
        var v = 0;
        try {
          if (type === 'char' || type === 'int8') v = view.getInt8(off);
          else if (type === 'uchar' || type === 'uint8') v = view.getUint8(off);
          else if (type === 'short' || type === 'int16') v = view.getInt16(off, !isBE);
          else if (type === 'ushort' || type === 'uint16') v = view.getUint16(off, !isBE);
          else if (type === 'int' || type === 'int32') v = view.getInt32(off, !isBE);
          else if (type === 'uint' || type === 'uint32') v = view.getUint32(off, !isBE);
          else if (type === 'float' || type === 'float32') v = view.getFloat32(off, !isBE);
          else if (type === 'double' || type === 'float64') v = view.getFloat64(off, !isBE);
        } catch (err) {
          v = 0;
        }
        off += size;
        return v;
      }
      for (var vi = 0; vi < vertexCount && off < bytes.length; vi += 1) {
        var xyz2 = [0, 0, 0];
        for (var pj = 0; pj < vertexProps.length; pj += 1) {
          var prop = vertexProps[pj];
          if (prop.list) {
            var ln = readScalar(prop.countType);
            for (var s = 0; s < ln; s += 1) readScalar(prop.type);
            continue;
          }
          var val = readScalar(prop.type);
          var nm2 = String(prop.name || '').toLowerCase();
          if (nm2 === 'x') xyz2[0] = val;
          else if (nm2 === 'y') xyz2[1] = val;
          else if (nm2 === 'z') xyz2[2] = val;
        }
        pos.push(xyz2[0], xyz2[1], xyz2[2]);
      }
      for (var fi = 0; fi < faceCount && off < bytes.length; fi += 1) {
        if (idx.length / 3 >= MAX_PARSE_FACES) {
          limitHit = true;
          break;
        }
        var ring2 = [];
        if (faceProps.length > 0 && faceProps[0].list) {
          var cnt = readScalar(faceProps[0].countType);
          for (var q = 0; q < cnt; q += 1) ring2.push(readScalar(faceProps[0].type));
        } else {
          for (var w = 0; w < faceProps.length; w += 1) ring2.push(readScalar(faceProps[w].type));
        }
        for (var t2 = 1; t2 + 1 < ring2.length; t2 += 1) idx.push(ring2[0], ring2[t2], ring2[t2 + 1]);
      }
    }

    if (idx.length === 0 && pos.length > 0) geo.pointsOnly = true;
    return {
      geometry: geo,
      truncated: limitHit,
      declaredFaces: idx.length / 3,
      formatLabel: isBinary ? 'PLY (binary)' : 'PLY (ascii)',
      vertexCount: vertexCount,
      faceCount: faceCount,
    };
  }

  // ---------- GLB / GLTF ----------

  function parseGlbContainer(bytes) {
    if (bytes.length < 12) return null;
    var magic = readU32LE(bytes, 0);
    if (magic !== 0x46546c67) return null;
    var total = readU32LE(bytes, 8);
    var off = 12;
    var json = null;
    var bin = null;
    while (off + 8 <= bytes.length) {
      var len = readU32LE(bytes, off);
      var type = readU32LE(bytes, off + 4);
      var start = off + 8;
      var end = Math.min(start + len, bytes.length);
      if (type === 0x4e4f534a && json === null) {
        json = readText(bytes.subarray(start, end));
      } else if (type === 0x004e4942 && bin === null) {
        bin = bytes.subarray(start, end);
      }
      off = start + len;
      if (len <= 0 || off >= (total || bytes.length)) break;
    }
    return { json: json, bin: bin };
  }

  function parseGlb(bytes, text) {
    var container = parseGlbContainer(bytes);
    var json = null;
    if (container && container.json) {
      try {
        json = JSON.parse(container.json);
      } catch (err) {
        json = null;
      }
    }
    return buildGltfResult(json, (container && container.bin) || null, text, !!container);
  }

  function buildGltfResult(json, bin, text, fromGlb) {
    var stats = {
      formatLabel: fromGlb ? 'GLB' : 'GLTF',
      generator: '',
      version: '',
      scenes: 0,
      nodes: 0,
      meshes: 0,
      materials: 0,
      animations: 0,
      accessors: 0,
      externalBin: false,
      note: '',
    };
    var geo = emptyGeometry();

    if (!json) {
      // Raw JSON .gltf handled below by caller when text is available.
      stats.note = '无法解析 GLB JSON chunk';
      return { geometry: geo, truncated: false, declaredFaces: 0, stats: stats };
    }

    var asset = isObj(json.asset) ? json.asset : {};
    stats.generator = String(asset.generator || '未知');
    stats.version = String(asset.version || '未声明');
    stats.scenes = Array.isArray(json.scenes) ? json.scenes.length : 0;
    stats.nodes = Array.isArray(json.nodes) ? json.nodes.length : 0;
    stats.meshes = Array.isArray(json.meshes) ? json.meshes.length : 0;
    stats.materials = Array.isArray(json.materials) ? json.materials.length : 0;
    stats.animations = Array.isArray(json.animations) ? json.animations.length : 0;
    stats.accessors = Array.isArray(json.accessors) ? json.accessors.length : 0;

    var buffers = Array.isArray(json.buffers) ? json.buffers : [];
    stats.externalBin = buffers.some(function (b) {
      return isObj(b) && typeof b.uri === 'string' && b.uri.indexOf('data:') !== 0;
    });

    var binBuffers = [null];
    if (bin) binBuffers[0] = bin;
    for (var bi = 0; bi < buffers.length; bi += 1) {
      var b = buffers[bi];
      if (!isObj(b)) continue;
      if (typeof b.uri === 'string' && b.uri.indexOf('data:') === 0) {
        var comma = b.uri.indexOf(',');
        var head = b.uri.slice(0, comma);
        var body = b.uri.slice(comma + 1);
        binBuffers[bi] = head.indexOf('base64') >= 0 ? decodeBase64ToBytes(body) : new TextEncoder().encode(decodeURIComponent(body));
      } else if (binFreeSlot(binBuffers, bi, b)) {
        binBuffers[bi] = null;
      }
    }

    function binFreeSlot() {
      return false;
    }

    var accessors = Array.isArray(json.accessors) ? json.accessors : [];
    var views = Array.isArray(json.bufferViews) ? json.bufferViews : [];

    function readAccessorVec3(index) {
      var acc = accessors[index];
      if (!isObj(acc) || acc.type !== 'VEC3') return null;
      var compType = acc.componentType;
      if (compType !== 5126) return null;
      var count = Number(acc.count) || 0;
      var view = views[acc.bufferView];
      if (!isObj(view)) return null;
      var bufIdx = Number(view.buffer) || 0;
      var buffer = binBuffers[bufIdx];
      if (!buffer) return null;
      var stride = Number(view.byteStride) || 12;
      var base = (Number(view.byteOffset) || 0) + (Number(acc.byteOffset) || 0);
      var out = new Float32Array(count * 3);
      for (var i = 0; i < count; i += 1) {
        var p = base + i * stride;
        out[i * 3] = readF32LE(buffer, p);
        out[i * 3 + 1] = readF32LE(buffer, p + 4);
        out[i * 3 + 2] = readF32LE(buffer, p + 8);
      }
      return out;
    }

    function readAccessorIndices(index) {
      var acc = accessors[index];
      if (!isObj(acc)) return null;
      var view = views[acc.bufferView];
      if (!isObj(view)) return null;
      var buffer = binBuffers[Number(view.buffer) || 0];
      if (!buffer) return null;
      var count = Number(acc.count) || 0;
      var base = (Number(view.byteOffset) || 0) + (Number(acc.byteOffset) || 0);
      var out = new Uint32Array(count);
      var ct = acc.componentType;
      for (var i = 0; i < count; i += 1) {
        if (ct === 5121) out[i] = buffer[base + i] || 0;
        else if (ct === 5123) out[i] = (buffer[base + i * 2] | (buffer[base + i * 2 + 1] << 8)) >>> 0;
        else if (ct === 5125) out[i] = readU32LE(buffer, base + i * 4);
        else return null;
      }
      return out;
    }

    var meshes = Array.isArray(json.meshes) ? json.meshes : [];
    var meshBudget = MAX_PARSE_FACES;
    var truncated = false;
    var pos = geo.positions;
    var idx = geo.indices;

    for (var mi = 0; mi < meshes.length; mi += 1) {
      var mesh = meshes[mi];
      if (!isObj(mesh) || !Array.isArray(mesh.primitives)) continue;
      for (var pi2 = 0; pi2 < mesh.primitives.length; pi2 += 1) {
        if (meshBudget <= 0) {
          truncated = true;
          break;
        }
        var prim = mesh.primitives[pi2];
        if (!isObj(prim) || !isObj(prim.attributes)) continue;
        var positions = readAccessorVec3(prim.attributes.POSITION);
        if (!positions) continue;
        var baseVertex = pos.length / 3;
        for (var vv = 0; vv < positions.length; vv += 1) pos.push(positions[vv]);
        var accessorIdx = prim.indices !== undefined ? readAccessorIndices(prim.indices) : null;
        if (accessorIdx) {
          var triCount = Math.floor(accessorIdx.length / 3);
          var take = Math.min(triCount, meshBudget);
          for (var t3 = 0; t3 < take; t3 += 1) {
            idx.push(baseVertex + accessorIdx[t3 * 3], baseVertex + accessorIdx[t3 * 3 + 1], baseVertex + accessorIdx[t3 * 3 + 2]);
          }
          meshBudget -= take;
          if (take < triCount) truncated = true;
        } else {
          var implicit = Math.floor(positions.length / 3);
          var takeImp = Math.min(implicit, meshBudget);
          for (var ti = 0; ti < takeImp; ti += 1) idx.push(baseVertex + ti);
          meshBudget -= takeImp;
        }
      }
    }

    if (idx.length === 0 && pos.length > 0) geo.pointsOnly = true;
    if (stats.externalBin && pos.length === 0) {
      stats.note = '引用了外部未打包的 .bin 缓冲，需与 .gltf 同目录打开才能预览几何体；以下仅展示元数据。';
    }
    return { geometry: geo, truncated: truncated, declaredFaces: idx.length / 3, stats: stats };
  }

  function parseGltfJson(text, containerBin) {
    var json = null;
    if (typeof text === 'string' && text.trim()) {
      try {
        json = JSON.parse(text);
      } catch (err) {
        json = null;
      }
    }
    if (!json) {
      var geo = emptyGeometry();
      return {
        geometry: geo,
        truncated: false,
        declaredFaces: 0,
        stats: { formatLabel: 'GLTF', generator: '未知', version: '未声明', scenes: 0, nodes: 0, meshes: 0, materials: 0, animations: 0, accessors: 0, note: 'JSON 元数据解析失败' },
      };
    }
    return buildGltfResult(json, containerBin, text, false);
  }

  // ---------- dispatch ----------

  function normalizeExt(ext) {
    return String(ext || '').toLowerCase().replace(/^\./, '');
  }

  function parseModel(ext, bytes, text) {
    switch (normalizeExt(ext)) {
      case 'stl':
        return parseStl(bytes, text);
      case 'obj':
        return parseObj(text);
      case 'ply':
        return parsePly(bytes, text);
      case 'glb': {
        var glbResult = parseGlb(bytes, text);
        if (!glbResult.stats || !glbResult.stats.note) {
          if (!glbResult.stats) glbResult.stats = { formatLabel: 'GLB' };
        }
        return glbResult;
      }
      case 'gltf': {
        var detected = parseGlbContainer(bytes);
        if (detected && detected.json) {
          var parsed = parseGlb(bytes, text);
          if (parsed.stats) parsed.stats.formatLabel = 'GLTF (binary chunk)';
          return parsed;
        }
        return parseGltfJson(text, null);
      }
      default:
        return { geometry: emptyGeometry(), truncated: false, declaredFaces: 0, stats: { formatLabel: '未知', note: '不支持的模型格式' } };
    }
  }

  // ---------- renderer ----------

  function rotate3(p, ax, ay) {
    var cy = Math.cos(ay), sy = Math.sin(ay);
    var cx = Math.cos(ax), sx = Math.sin(ax);
    var x1 = p[0] * cy + p[2] * sy;
    var z1 = -p[0] * sy + p[2] * cy;
    var y1 = p[1] * cx - z1 * sx;
    var z2 = p[1] * sx + z1 * cx;
    return [x1, y1, z2];
  }

  function renderScene(canvas, state) {
    var ctx = null;
    try {
      ctx = canvas.getContext('2d');
    } catch (err) {
      return;
    }
    if (!ctx) return;
    var w = Math.max(80, canvas.width || 640);
    var h = Math.max(80, canvas.height || 420);
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#0f1420';
    ctx.fillRect(0, 0, w, h);
    if (state.error) {
      ctx.fillStyle = '#f5a97f';
      ctx.font = '13px sans-serif';
      ctx.fillText(state.error, 16, 28);
      return;
    }
    var model = state.model;
    if (!model) return;
    var pos = model.positions;
    var idx = model.indices;
    var bbox = state.bbox;
    var cx = bbox.center[0], cy0 = bbox.center[1], cz = bbox.center[2];
    var scaleBase = state.scaleBase || 1;
    var zoom = state.zoom || 1;
    var focal = 2.6;
    var halfMin = Math.min(w, h) / 2;
    var projected = new Float64Array((pos.length / 3) * 3);
    var rot = new Float64Array(pos.length);
    var i;

    for (i = 0; i < pos.length; i += 3) {
      var r = rotate3([pos[i] - cx, pos[i + 1] - cy0, pos[i + 2] - cz], state.rotX, state.rotY);
      rot[i] = r[0];
      rot[i + 1] = r[1];
      rot[i + 2] = r[2];
    }

    function project(x, y, z) {
      var depth = state.perspective ? focal / Math.max(0.35, focal + z * 0.9) : 1;
      var s = halfMin * 0.82 * scaleBase * zoom * depth;
      return [w / 2 + x * s, h / 2 - y * s];
    }

    var renderIdx = state.renderIndices;
    var faceCount = Math.floor(renderIdx.length / 3);
    var lightDir = [-0.35, 0.62, 0.7];
    var ll = Math.sqrt(lightDir[0] * lightDir[0] + lightDir[1] * lightDir[1] + lightDir[2] * lightDir[2]);
    var lx = lightDir[0] / ll, ly = lightDir[1] / ll, lz = lightDir[2] / ll;

    if (model.pointsOnly || faceCount === 0) {
      ctx.fillStyle = '#9fd8ff';
      for (i = 0; i < pos.length; i += 3) {
        var pp = project(rot[i], rot[i + 1], rot[i + 2]);
        ctx.fillRect(pp[0], pp[1], 1.6, 1.6);
      }
      return;
    }

    var faceList = [];
    for (i = 0; i < faceCount; i += 1) {
      var a = renderIdx[i * 3] * 3, b = renderIdx[i * 3 + 1] * 3, c = renderIdx[i * 3 + 2] * 3;
      if (a + 2 >= rot.length || b + 2 >= rot.length || c + 2 >= rot.length) continue;
      var zAvg = (rot[a + 2] + rot[b + 2] + rot[c + 2]) / 3;
      faceList.push({ a: a, b: b, c: c, z: zAvg });
    }
    faceList.sort(function (m, n) {
      return m.z - n.z;
    });

    var wire = state.wireframe;
    var ambient = 0.34;
    for (i = 0; i < faceList.length; i += 1) {
      var f = faceList[i];
      var ax = rot[f.a], ay = rot[f.a + 1], az = rot[f.a + 2];
      var bx = rot[f.b], by = rot[f.b + 1], bz = rot[f.b + 2];
      var ccx = rot[f.c], ccy = rot[f.c + 1], ccz = rot[f.c + 2];
      var ux = bx - ax, uy = by - ay, uz = bz - az;
      var vx = ccx - ax, vy = ccy - ay, vz = ccz - az;
      var nx = uy * vz - uz * vy;
      var ny = uz * vx - ux * vz;
      var nz = ux * vy - uy * vx;
      var nl = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
      nx /= nl; ny /= nl; nz /= nl;
      var lamb = Math.abs(nx * lx + ny * ly + nz * lz);
      var lum = clamp(ambient + 0.66 * lamb, 0, 1);
      var shade = Math.round(60 + lum * 175);
      var p1 = project(ax, ay, az);
      var p2 = project(bx, by, bz);
      var p3 = project(ccx, ccy, ccz);
      ctx.beginPath();
      ctx.moveTo(p1[0], p1[1]);
      ctx.lineTo(p2[0], p2[1]);
      ctx.lineTo(p3[0], p3[1]);
      ctx.closePath();
      if (wire) {
        ctx.strokeStyle = 'rgb(' + shade + ',' + Math.round(shade * 0.92) + ',' + Math.round(shade * 0.8) + ')';
        ctx.lineWidth = 0.7;
        ctx.stroke();
      } else {
        ctx.fillStyle = 'rgb(' + shade + ',' + Math.round(shade * 0.92) + ',' + Math.round(shade * 0.8) + ')';
        ctx.fill();
        ctx.strokeStyle = 'rgba(15,20,32,0.35)';
        ctx.lineWidth = 0.4;
        ctx.stroke();
      }
    }
  }

  function resizeCanvas(canvas) {
    var rect = null;
    try {
      rect = canvas.getBoundingClientRect ? canvas.getBoundingClientRect() : null;
    } catch (err) {
      rect = null;
    }
    var cssW = Math.round((rect && rect.width) || canvas.clientWidth || 640);
    var cssH = Math.round((rect && rect.height) || canvas.clientHeight || 420);
    var dpr = (HOST.devicePixelRatio || 1);
    canvas.width = Math.max(80, Math.round(cssW * Math.min(dpr, 2)));
    canvas.height = Math.max(80, Math.round(cssH * Math.min(dpr, 2)));
    canvas.style.width = cssW + 'px';
    canvas.style.height = cssH + 'px';
  }

  // ---------- view assembly ----------

  function buildView(container, payload, helpers) {
    var el = helpers && typeof helpers.el === 'function' ? helpers.el : fallbackEl;
    var formatSize = helpers && typeof helpers.formatSize === 'function' ? helpers.formatSize : fallbackSize;
    var bytes = toBytes(payload, helpers);
    var ext = normalizeExt((payload && payload.ext) || (payload && payload.meta && payload.meta.ext));
    var text = '';

    if (!bytes) {
      var failWrap = el('div', 'ql-addon-error', '无法解码预览载荷（payload.data 缺失或编码不受支持）。');
      if (failWrap) container.appendChild(failWrap);
      return { dispose: noop };
    }

    var looksTextual = ext === 'obj' || ext === 'ply' || ext === 'gltf';
    var probe = readText(bytes.subarray(0, Math.min(bytes.length, 64)));
    if (looksTextual || !looksLikeBinaryStl(bytes)) {
      text = readText(bytes);
    }

    var parsed;
    try {
      parsed = parseModel(ext, bytes, text);
    } catch (err) {
      parsed = { geometry: emptyGeometry(), truncated: false, declaredFaces: 0, stats: { formatLabel: ext || '未知', note: '解析异常：' + (err && err.message ? err.message : String(err)) } };
    }

    var geo = parsed.geometry || emptyGeometry();
    var info = summarize(geo.positions, geo.indices, geo.pointsOnly);
    var statsRow = parsed.stats || {};

    var bar = el('div', 'ql-addon-bar');
    var titleEl = el('span', 'ql-addon-title', (statsRow.formatLabel || ext.toUpperCase() || '3D') + ' 预览');
    if (bar) {
      bar.appendChild(titleEl);
    }

    var btnReset = el('button', 'ql-addon-btn', '重置视角');
    var btnWire = el('button', 'ql-addon-btn', '线框：关');
    var btnProj = el('button', 'ql-addon-btn', '投影：透视');
    if (btnReset) btnReset.type = 'button';
    if (btnWire) btnWire.type = 'button';
    if (btnProj) btnProj.type = 'button';

    var canvas = null;
    try {
      canvas = document.createElement('canvas');
    } catch (err2) {
      canvas = null;
    }
    if (!canvas) {
      var noCanvas = el('div', 'ql-addon-error', '当前环境不支持 Canvas 2D 渲染。');
      if (noCanvas) container.appendChild(noCanvas);
      return { dispose: noop };
    }
    canvas.className = 'ql-addon-canvas';
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', '3D 模型预览画布');

    var state = {
      model: geo,
      renderIndices: downsampleIndices(geo.indices, MAX_RENDER_FACES),
      bbox: { center: [0, 0, 0] },
      scaleBase: 1,
      rotX: -0.42,
      rotY: 0.68,
      zoom: 1,
      wireframe: false,
      perspective: true,
      error: '',
    };

    var maxDim = Math.max(info.size[0], info.size[1], info.size[2]) || 1;
    state.scaleBase = 1 / maxDim;
    state.bbox.center = [
      (info.min[0] + info.max[0]) / 2,
      (info.min[1] + info.max[1]) / 2,
      (info.min[2] + info.max[2]) / 2,
    ];

    if (info.vertexCount === 0) {
      state.error = '未能从该文件中提取到几何顶点' + (statsRow.note ? '：' + statsRow.note : '。');
    }

    if (bar) {
      if (info.vertexCount > 0) {
        bar.appendChild(btnProj);
        bar.appendChild(btnWire);
      }
      bar.appendChild(btnReset);
      container.appendChild(bar);
    }

    var canvasWrap = el('div', 'ql-addon-canvas-wrap');
    if (canvasWrap) {
      canvasWrap.appendChild(canvas);
      container.appendChild(canvasWrap);
    } else {
      container.appendChild(canvas);
    }

    var statsLine = el('div', 'ql-addon-stats');
    function syncStats() {
      if (!statsLine) return;
      var shownFaces = Math.floor(state.renderIndices.length / 3);
      var parts = [];
      parts.push('格式 ' + (statsRow.formatLabel || ext.toUpperCase() || '未知'));
      parts.push('顶点 ' + info.vertexCount.toLocaleString('en-US'));
      if (info.pointsOnly) parts.push('点云模式');
      else if (shownFaces < info.faceCount) parts.push('三角面 ' + shownFaces.toLocaleString('en-US') + ' / ' + info.faceCount.toLocaleString('en-US') + '（降采样）');
      else parts.push('三角面 ' + info.faceCount.toLocaleString('en-US'));
      parts.push('尺寸 ' + info.size.map(function (v) {
        return Math.round(v * 1000) / 1000;
      }).join(' × '));
      parts.push('文件 ' + formatSize((payload && payload.size) || (payload && payload.meta && payload.meta.size) || bytes.length));
      if (parsed.truncated) parts.push('已截断解析');
      statsLine.textContent = parts.join(' · ') + (statsRow.note ? ' — ' + statsRow.note : '');
    }
    if (statsLine) container.appendChild(statsLine);

    var metaRow = el('div', 'ql-addon-stats ql-addon-stats--meta');
    if (metaRow && (statsRow.generator || statsRow.version || statsRow.meshes !== undefined)) {
      var bits = [];
      if (statsRow.version) bits.push('glTF ' + statsRow.version);
      if (statsRow.generator) bits.push('生成器 ' + statsRow.generator);
      if (statsRow.scenes !== undefined) bits.push('场景 ' + statsRow.scenes);
      if (statsRow.nodes !== undefined) bits.push('节点 ' + statsRow.nodes);
      if (statsRow.meshes !== undefined) bits.push('网格 ' + statsRow.meshes);
      if (statsRow.materials !== undefined) bits.push('材质 ' + statsRow.materials);
      if (statsRow.animations !== undefined) bits.push('动画 ' + statsRow.animations);
      if (bits.length > 0) {
        metaRow.textContent = bits.join(' · ');
        container.appendChild(metaRow);
      }
    }

    var dragging = false;
    var lastX = 0;
    var lastY = 0;

    function redraw() {
      try {
        renderScene(canvas, state);
      } catch (err3) {
        state.error = '渲染失败：' + (err3 && err3.message ? err3.message : String(err3));
      }
    }

    function onPointerDown(evt) {
      dragging = true;
      lastX = (evt && evt.clientX) || 0;
      lastY = (evt && evt.clientY) || 0;
      if (canvas.setPointerCapture && evt && evt.pointerId !== undefined) {
        try {
          canvas.setPointerCapture(evt.pointerId);
        } catch (err4) {
          /* ignore capture failures */
        }
      }
    }

    function onPointerMove(evt) {
      if (!dragging) return;
      var nx = (evt && evt.clientX) || 0;
      var ny = (evt && evt.clientY) || 0;
      state.rotY += (nx - lastX) * 0.0095;
      state.rotX = clamp(state.rotX + (ny - lastY) * 0.0095, -Math.PI / 2, Math.PI / 2);
      lastX = nx;
      lastY = ny;
      redraw();
    }

    function onPointerUp() {
      dragging = false;
    }

    function onWheel(evt) {
      if (evt && evt.preventDefault) evt.preventDefault();
      var delta = (evt && evt.deltaY) || 0;
      var factor = delta > 0 ? 0.9 : 1.1;
      state.zoom = clamp(state.zoom * factor, 0.12, 14);
      redraw();
    }

    function onResize() {
      resizeCanvas(canvas);
      redraw();
    }

    function resetView() {
      state.rotX = -0.42;
      state.rotY = 0.68;
      state.zoom = 1;
      redraw();
    }

    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointercancel', onPointerUp);
    canvas.addEventListener('pointerleave', onPointerUp);
    canvas.addEventListener('wheel', onWheel, { passive: false });

    function onResetClick(evt) {
      if (evt && evt.preventDefault) evt.preventDefault();
      resetView();
    }
    function onWireClick() {
      state.wireframe = !state.wireframe;
      btnWire.textContent = '线框：' + (state.wireframe ? '开' : '关');
      redraw();
    }
    function onProjClick() {
      state.perspective = !state.perspective;
      btnProj.textContent = '投影：' + (state.perspective ? '透视' : '正交');
      redraw();
    }

    if (btnReset) btnReset.addEventListener('click', onResetClick);
    if (btnWire) btnWire.addEventListener('click', onWireClick);
    if (btnProj) btnProj.addEventListener('click', onProjClick);

    var resizeObserver = null;
    if (typeof ResizeObserver === 'function') {
      try {
        resizeObserver = new ResizeObserver(function () {
          onResize();
        });
        resizeObserver.observe(canvas);
      } catch (err5) {
        resizeObserver = null;
      }
    } else if (HOST.addEventListener) {
      HOST.addEventListener('resize', onResize);
    }

    resizeCanvas(canvas);
    syncStats();
    redraw();

    var disposed = false;
    function dispose() {
      if (disposed) return;
      disposed = true;
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerUp);
      canvas.removeEventListener('pointerleave', onPointerUp);
      canvas.removeEventListener('wheel', onWheel);
      if (btnReset) btnReset.removeEventListener('click', onResetClick);
      if (btnWire) btnWire.removeEventListener('click', onWireClick);
      if (btnProj) btnProj.removeEventListener('click', onProjClick);
      if (resizeObserver) {
        try {
          resizeObserver.disconnect();
        } catch (err6) {
          /* ignore */
        }
      } else if (HOST.removeEventListener) {
        HOST.removeEventListener('resize', onResize);
      }
      state.model = null;
      state.renderIndices = null;
      dragging = false;
    }

    return { dispose: dispose };
  }

  function render(container, payload, helpers) {
    if (!container) return { dispose: noop };
    var result = null;
    try {
      result = buildView(container, payload || {}, helpers || {});
    } catch (err) {
      var el = helpers && typeof helpers.el === 'function' ? helpers.el : fallbackEl;
      var box = el('div', 'ql-addon-error', '3D 预览失败：' + (err && err.message ? err.message : String(err)));
      if (box) container.appendChild(box);
      return { dispose: noop };
    }
    return result || { dispose: noop };
  }

  var addon = {
    id: ADDON_ID,
    title: '3D 模型预览',
    extensions: SUPPORTED_EXTS,
    render: render,
  };

  // Pure parsing entry points (exposed for host-side diagnostics; no DOM access).
  addon.parse = function (payload, helpers) {
    var bytes = toBytes(payload, helpers || {});
    if (!bytes) return null;
    var ext = normalizeExt((payload && payload.ext) || '');
    var text = ext === 'obj' || ext === 'ply' || ext === 'gltf' || !looksLikeBinaryStl(bytes) ? readText(bytes) : '';
    return parseModel(ext, bytes, text);
  };

  var registry = HOST.WinExplorerPreviewAddons;
  if (registry && typeof registry.register === 'function') {
    registry.register(ADDON_ID, addon);
  }
})();
