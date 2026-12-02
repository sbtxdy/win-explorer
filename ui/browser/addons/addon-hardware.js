// Optional preview addon: hardware / EDA / firmware formats (KiCad, VCD, JCAMP-DX, Intel HEX, DFU).
// Registers itself with window.WinExplorerPreviewAddons; no external deps, no innerHTML / eval.
(function () {
  'use strict';

  var ADDON_ID = 'hardware';
  var SUPPORTED_EXTS = ['.kicad_sch', '.kicad_pcb', '.vcd', '.jdx', '.dx', '.jcamp', '.hex', '.ihex', '.dfu'];
  var MAX_TABLE_ROWS = 100;
  var MAX_WAVE_SIGNALS = 12;
  var MAX_HEX_ROWS = 64;

  var HOST = typeof window !== 'undefined' ? window : {};

  // ---------- generic helpers ----------

  function noop() {}

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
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

  function decodeUtf8(bytes) {
    try {
      return new TextDecoder('utf-8').decode(bytes);
    } catch (err) {
      return readText(bytes);
    }
  }

  function toBytes(payload, helpers) {
    if (!payload || typeof payload.data !== 'string') return null;
    if (payload.encoding === 'utf8') {
      try {
        return new TextEncoder().encode(payload.data);
      } catch (err) {
        return null;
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

  function hex2(n) {
    var s = (n >>> 0).toString(16).toUpperCase();
    return s.length < 2 ? '0' + s : s;
  }

  function hex4(n) {
    var s = (n >>> 0).toString(16).toUpperCase();
    while (s.length < 4) s = '0' + s;
    return s;
  }

  function hex8(n) {
    var s = (n >>> 0).toString(16).toUpperCase();
    while (s.length < 8) s = '0' + s;
    return s;
  }

  function pad(s, len) {
    var out = String(s);
    while (out.length < len) out += ' ';
    return out;
  }

  function makeCanvas() {
    try {
      return document.createElement('canvas');
    } catch (err) {
      return null;
    }
  }

  function sizeCanvas(canvas, cssH) {
    var rect = null;
    try {
      rect = canvas.getBoundingClientRect ? canvas.getBoundingClientRect() : null;
    } catch (err) {
      rect = null;
    }
    var cssW = Math.round((rect && rect.width) || canvas.clientWidth || 640);
    var dpr = Math.min(HOST.devicePixelRatio || 1, 2);
    canvas.width = Math.max(80, Math.round(cssW * dpr));
    canvas.height = Math.max(60, Math.round(cssH * dpr));
    canvas.style.width = cssW + 'px';
    canvas.style.height = cssH + 'px';
  }

  function get2d(canvas) {
    try {
      return canvas.getContext('2d');
    } catch (err) {
      return null;
    }
  }

  // ---------- shared view shell ----------

  function createShell(container, el, titleText, hintText) {
    var bar = el('div', 'ql-addon-bar');
    if (bar) {
      bar.appendChild(el('span', 'ql-addon-title', titleText));
      if (hintText) bar.appendChild(el('span', 'ql-addon-hint', hintText));
      container.appendChild(bar);
    }
    var body = el('div', 'ql-addon-body');
    if (body) container.appendChild(body);
    var stats = el('div', 'ql-addon-stats');
    if (stats) container.appendChild(stats);
    return { bar: bar, body: body || container, stats: stats };
  }

  function appendTable(parent, headers, rows, el, emptyText) {
    if (!rows || rows.length === 0) {
      if (emptyText) parent.appendChild(el('div', 'ql-addon-empty', emptyText));
      return null;
    }
    var wrap = el('div', 'ql-addon-table-wrap');
    var table = el('table', 'ql-addon-table');
    var thead = el('thead');
    var tr = el('tr');
    for (var i = 0; i < headers.length; i += 1) tr.appendChild(el('th', null, headers[i]));
    thead.appendChild(tr);
    table.appendChild(thead);
    var tbody = el('tbody');
    for (var r = 0; r < rows.length; r += 1) {
      var row = el('tr');
      for (var c = 0; c < rows[r].length; c += 1) row.appendChild(el('td', null, rows[r][c]));
      tbody.appendChild(row);
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
    parent.appendChild(wrap);
    return wrap;
  }

  // ---------- KiCad S-expression ----------

  function tokenizeSexpr(text) {
    var tokens = [];
    var i = 0;
    var n = text.length;
    while (i < n) {
      var ch = text.charCodeAt(i);
      if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
        i += 1;
      } else if (ch === 40) {
        tokens.push({ t: '(' });
        i += 1;
      } else if (ch === 41) {
        tokens.push({ t: ')' });
        i += 1;
      } else if (ch === 34) {
        var start = i + 1;
        var buf = '';
        i += 1;
        while (i < n) {
          var c2 = text.charCodeAt(i);
          if (c2 === 92 && i + 1 < n) {
            buf += text.charAt(i + 1);
            i += 2;
            continue;
          }
          if (c2 === 34) break;
          buf += text.charAt(i);
          i += 1;
        }
        i += 1;
        tokens.push({ t: 'str', v: buf, quotedFrom: start });
      } else {
        var s = i;
        while (i < n) {
          var c3 = text.charCodeAt(i);
          if (c3 === 32 || c3 === 9 || c3 === 10 || c3 === 13 || c3 === 40 || c3 === 41) break;
          i += 1;
        }
        tokens.push({ t: 'atom', v: text.slice(s, i) });
      }
    }
    return tokens;
  }

  function parseSexpr(text) {
    var tokens = tokenizeSexpr(text);
    var pos = 0;
    var depthLimit = 200;
    function parseList(depth) {
      if (depth > depthLimit) return null;
      var out = [];
      pos += 1; // consume '('
      while (pos < tokens.length) {
        var tok = tokens[pos];
        if (tok.t === ')') {
          pos += 1;
          return out;
        }
        if (tok.t === '(') {
          var child = parseList(depth + 1);
          if (child) out.push(child);
          continue;
        }
        out.push(tok.t === 'str' ? tok.v : tok.v);
        pos += 1;
      }
      return out;
    }
    var roots = [];
    while (pos < tokens.length) {
      if (tokens[pos].t === '(') {
        var node = parseList(0);
        if (node) roots.push(node);
      } else {
        pos += 1;
      }
    }
    return roots;
  }

  function head(node) {
    return Array.isArray(node) && typeof node[0] === 'string' ? node[0] : '';
  }

  function childLists(node, name) {
    var out = [];
    if (!Array.isArray(node)) return out;
    for (var i = 1; i < node.length; i += 1) {
      if (Array.isArray(node[i]) && head(node[i]) === name) out.push(node[i]);
    }
    return out;
  }

  function firstChild(node, name) {
    var list = childLists(node, name);
    return list.length > 0 ? list[0] : null;
  }

  function childValue(node, name) {
    var c = firstChild(node, name);
    if (!c || c.length < 2) return '';
    return typeof c[1] === 'string' ? c[1] : '';
  }

  function toNumber(v) {
    var n = Number(v);
    return isFinite(n) ? n : 0;
  }

  function findRoot(roots, name) {
    for (var i = 0; i < roots.length; i += 1) {
      if (head(roots[i]) === name) return roots[i];
    }
    return null;
  }

  function collectAll(roots, name, limit) {
    var out = [];
    var stack = roots.slice();
    while (stack.length > 0 && out.length < (limit || 100000)) {
      var node = stack.pop();
      if (!Array.isArray(node)) continue;
      if (head(node) === name) out.push(node);
      for (var i = node.length - 1; i >= 1; i -= 1) {
        if (Array.isArray(node[i])) stack.push(node[i]);
      }
    }
    return out;
  }

  function parseKiCad(bytes) {
    var text = decodeUtf8(bytes);
    var roots = parseSexpr(text);
    var root = findRoot(roots, 'kicad_sch') || findRoot(roots, 'kicad_pcb') || (roots.length > 0 ? roots[0] : null);
    var result = {
      kind: root ? head(root) : '未知',
      version: root ? childValue(root, 'version') : '',
      generator: root ? childValue(root, 'generator') : '',
      paper: '',
      layers: [],
      nets: [],
      items: [],
      wires: [],
      isPcb: root ? head(root) === 'kicad_pcb' : false,
    };
    if (!root) return result;

    var paper = firstChild(root, 'paper');
    if (paper && typeof paper[1] === 'string') result.paper = paper[1];

    var layerList = firstChild(root, 'layers');
    if (layerList) {
      for (var i = 1; i < layerList.length; i += 1) {
        var entry = layerList[i];
        if (Array.isArray(entry) && entry.length >= 2) result.layers.push(String(entry[1]));
      }
    }

    var netList = firstChild(root, 'net');
    if (netList && netList.length > 1) {
      for (var n = 1; n < netList.length; n += 1) {
        if (Array.isArray(netList[n]) && head(netList[n]) === 'net') result.nets.push(String(netList[n][1] || ''));
      }
    }
    var namedNets = collectAll([root], 'net', 4000);
    for (var nn = 0; nn < namedNets.length; nn += 1) {
      var nm = typeof namedNets[nn][1] === 'string' ? namedNets[nn][1] : (typeof namedNets[nn][2] === 'string' ? namedNets[nn][2] : '');
      if (nm && result.nets.indexOf(nm) < 0) result.nets.push(nm);
    }

    var defs = result.isPcb
      ? collectAll([root], 'footprint', 4000)
      : collectAll([root], 'symbol', 4000);

    for (var d = 0; d < defs.length; d += 1) {
      var def = defs[d];
      var at = firstChild(def, 'at');
      var x = at ? toNumber(at[1]) : 0;
      var y = at ? toNumber(at[2]) : 0;
      var label = def.length > 1 && typeof def[1] === 'string' ? def[1] : '';
      var reference = '';
      var value = '';
      var props = childLists(def, 'property');
      for (var p = 0; p < props.length; p += 1) {
        var key = String(props[p][1] || '');
        if (key === 'Reference') reference = String(props[p][2] || '');
        else if (key === 'Value') value = String(props[p][2] || '');
      }
      var libId = childValue(def, 'lib_id') || label;
      var layer = childValue(def, 'layer');
      result.items.push({
        reference: reference || label || ('#' + (d + 1)),
        value: value,
        x: x,
        y: y,
        layer: layer,
        libId: libId,
      });
    }

    var segments = collectAll([root], 'segment', 8000).concat(collectAll([root], 'wire', 8000));
    for (var s = 0; s < segments.length; s += 1) {
      var seg = segments[s];
      var startList = firstChild(seg, 'start');
      var endList = firstChild(seg, 'end');
      if (!startList || !endList) continue;
      result.wires.push({
        x1: toNumber(startList[1]),
        y1: toNumber(startList[2]),
        x2: toNumber(endList[1]),
        y2: toNumber(endList[2]),
      });
      if (result.wires.length >= 12000) break;
    }
    return result;
  }

  function drawKiCad(canvas, model) {
    var ctx = get2d(canvas);
    if (!ctx) return;
    var w = canvas.width, h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#0f1420';
    ctx.fillRect(0, 0, w, h);
    var items = model.items;
    var wires = model.wires;
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    function acc(x, y) {
      if (isFinite(x) && isFinite(y)) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
    for (var i = 0; i < items.length; i += 1) acc(items[i].x, items[i].y);
    for (var w2 = 0; w2 < wires.length; w2 += 1) {
      acc(wires[w2].x1, wires[w2].y1);
      acc(wires[w2].x2, wires[w2].y2);
    }
    if (!isFinite(minX)) {
      minX = 0; minY = 0; maxX = 1; maxY = 1;
    }
    var spanX = Math.max(maxX - minX, 1e-6);
    var spanY = Math.max(maxY - minY, 1e-6);
    var pad = 14;
    var scale = Math.min((w - pad * 2) / spanX, (h - pad * 2) / spanY);
    function sx(x) {
      return pad + (x - minX) * scale;
    }
    function sy(y) {
      return h - pad - (y - minY) * scale;
    }
    ctx.strokeStyle = 'rgba(120,190,255,0.55)';
    ctx.lineWidth = Math.max(1, canvas.width / 900);
    for (var k = 0; k < wires.length; k += 1) {
      ctx.beginPath();
      ctx.moveTo(sx(wires[k].x1), sy(wires[k].y1));
      ctx.lineTo(sx(wires[k].x2), sy(wires[k].y2));
      ctx.stroke();
    }
    ctx.font = '10px sans-serif';
    for (var it = 0; it < items.length && it < 3000; it += 1) {
      var px = sx(items[it].x);
      var py = sy(items[it].y);
      ctx.fillStyle = 'rgba(255,196,120,0.9)';
      ctx.fillRect(px - 2.5, py - 2.5, 5, 5);
      if (items.length <= 240) {
        ctx.fillStyle = 'rgba(225,235,250,0.85)';
        ctx.fillText(String(items[it].reference), px + 4, py - 3);
      }
    }
  }

  // ---------- VCD ----------

  function parseVcd(bytes) {
    var text = decodeUtf8(bytes);
    var model = {
      date: '',
      version: '',
      timescale: '',
      signals: [],
      byId: {},
      changes: [],
      maxTime: 0,
      minTime: Infinity,
      valueChanges: 0,
    };
    var lines = text.split(/\r?\n/);
    var i = 0;
    var scopeDepth = 0;
    var scopeNames = [];
    var inHeader = true;
    while (i < lines.length) {
      var line = lines[i].trim();
      i += 1;
      if (!line) continue;
      if (line.indexOf('$date') === 0) {
        var dateBuf = [];
        while (i < lines.length && lines[i].indexOf('$end') < 0) {
          dateBuf.push(lines[i].trim());
          i += 1;
        }
        i += 1;
        model.date = dateBuf.join(' ').trim();
      } else if (line.indexOf('$version') === 0) {
        var verBuf = [];
        while (i < lines.length && lines[i].indexOf('$end') < 0) {
          verBuf.push(lines[i].trim());
          i += 1;
        }
        i += 1;
        model.version = verBuf.join(' ').trim();
      } else if (line.indexOf('$timescale') === 0) {
        var tsBuf = [];
        var inline = line.replace('$timescale', '').replace('$end', '').trim();
        if (inline) tsBuf.push(inline);
        while (i < lines.length && lines[i].indexOf('$end') < 0) {
          tsBuf.push(lines[i].trim());
          i += 1;
        }
        i += 1;
        model.timescale = tsBuf.join(' ').trim();
      } else if (line.indexOf('$scope') === 0) {
        var sc = line.split(/\s+/);
        scopeNames.push(sc[1] || '');
        scopeDepth += 1;
        inHeader = true;
      } else if (line.indexOf('$upscope') === 0) {
        scopeNames.pop();
        scopeDepth = Math.max(0, scopeDepth - 1);
      } else if (line.indexOf('$var') === 0) {
        var parts = line.split(/\s+/);
        var ref = parts[4] || '';
        var idCode = parts[3] || '';
        var width = parseInt(parts[2], 10) || 1;
        var sig = {
          name: ref,
          scope: scopeNames.join('.'),
          id: idCode,
          width: width,
          display: (scopeNames.length > 0 ? scopeNames[scopeNames.length - 1] + '.' : '') + ref,
        };
        model.signals.push(sig);
        if (!model.byId[idCode]) model.byId[idCode] = sig;
        while (i < lines.length && lines[i].indexOf('$end') < 0) i += 1;
        i += 1;
      } else if (line.indexOf('$enddefinitions') === 0) {
        inHeader = false;
      } else if (line.charCodeAt(0) === 35) {
        var t = parseInt(line.slice(1), 10);
        if (isFinite(t)) {
          model.maxTime = Math.max(model.maxTime, t);
          model.minTime = Math.min(model.minTime, t);
        }
      } else if (!inHeader && model.changes.length < 400000) {
        var c0 = line.charCodeAt(0);
        if (c0 === 98 || c0 === 66) {
          var sp = line.indexOf(' ');
          if (sp > 0) {
            var bitsVal = line.slice(1, sp);
            var bitsId = line.slice(sp + 1).trim();
            model.changes.push({ t: model.maxTime, id: bitsId, value: bitsVal });
            model.valueChanges += 1;
          }
        } else if (c0 === 114 || c0 === 82) {
          var sp2 = line.indexOf(' ');
          if (sp2 > 0) {
            model.changes.push({ t: model.maxTime, id: line.slice(sp2 + 1).trim(), value: line.slice(1, sp2) });
            model.valueChanges += 1;
          }
        } else if (c0 === 48 || c0 === 49 || c0 === 120 || c0 === 88 || c0 === 122 || c0 === 90 || c0 === 117 || c0 === 85 || c0 === 119 || c0 === 87 || c0 === 108 || c0 === 104 || c0 === 104) {
          var idc = line.slice(1).trim();
          if (idc) {
            model.changes.push({ t: model.maxTime, id: idc, value: line.charAt(0) });
            model.valueChanges += 1;
          }
        }
      }
    }
    if (!isFinite(model.minTime)) model.minTime = 0;
    return model;
  }

  function vcdStateAt(signalId, changes, signals, t) {
    var sig = null;
    for (var i = 0; i < signals.length; i += 1) {
      if (signals[i].id === signalId) {
        sig = signals[i];
        break;
      }
    }
    var width = sig ? sig.width : 1;
    var last = null;
    for (var c = 0; c < changes.length; c += 1) {
      if (changes[c].id !== signalId) continue;
      if (changes[c].t > t) break;
      last = changes[c].value;
    }
    if (last === null) return { level: 0, text: 'x' };
    var ch = last.charAt(0);
    if (ch === '0') return { level: 0, text: '0' };
    if (ch === '1') return { level: 1, text: '1' };
    if (ch === 'z' || ch === 'Z') return { level: 0.5, text: 'z' };
    if (ch === 'x' || ch === 'X' || ch === 'u' || ch === 'U' || ch === 'w' || ch === 'W' || ch === 'l' || ch === 'L' || ch === 'h' || ch === 'H' || ch === '-' || ch === 'r' || ch === 'R') {
      var binLen = Math.min(width, last.length);
      if (binLen <= 1) return { level: 0.5, text: last.slice(0, 1) };
      return { level: 0.5, text: last.slice(Math.max(0, last.length - binLen)) };
    }
    if (/^[01]+$/.test(last)) {
      if (last.length === 1) return { level: last === '1' ? 1 : 0, text: last };
      return { level: 0.5, text: last };
    }
    return { level: 0.5, text: String(last).slice(0, 16) };
  }

  function drawVcd(canvas, model) {
    var ctx = get2d(canvas);
    if (!ctx) return;
    var w = canvas.width, h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#0f1420';
    ctx.fillRect(0, 0, w, h);
    var sigs = model.signals.slice(0, MAX_WAVE_SIGNALS);
    if (sigs.length === 0) return;
    var labelW = Math.min(190, Math.max(90, w * 0.3));
    var top = 10;
    var right = 12;
    var bottom = 20;
    var laneH = Math.max(16, (h - top - bottom) / sigs.length);
    var plotW = Math.max(40, w - labelW - right);
    var tMin = model.minTime;
    var tMax = Math.max(model.maxTime, tMin + 1);
    ctx.font = Math.max(9, Math.round(h / 42)) + 'px sans-serif';
    ctx.textBaseline = 'middle';

    for (var s = 0; s < sigs.length; s += 1) {
      var y0 = top + s * laneH;
      var yHigh = y0 + laneH * 0.22;
      var yLow = y0 + laneH * 0.78;
      ctx.fillStyle = 'rgba(200,215,235,0.86)';
      var label = sigs[s].display;
      if (label.length > 24) label = label.slice(0, 23) + '…';
      ctx.fillText(label, 6, y0 + laneH / 2);
      ctx.strokeStyle = 'rgba(120,140,170,0.22)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(labelW, y0 + laneH);
      ctx.lineTo(w - right, y0 + laneH);
      ctx.stroke();

      var points = [];
      var steps = Math.min(700, Math.max(120, Math.round(plotW / 2)));
      var prevLevel = null;
      var prevX = labelW;
      var prevY = null;
      for (var k = 0; k <= steps; k += 1) {
        var t = tMin + ((tMax - tMin) * k) / steps;
        var st = vcdStateAt(sigs[s].id, model.changes, model.signals, t);
        var px = labelW + (plotW * k) / steps;
        var py = st.level === 1 ? yHigh : st.level === 0 ? yLow : (yHigh + yLow) / 2;
        if (prevY === null) {
          prevY = py;
        } else if (py !== prevY) {
          points.push([prevX, prevY], [px, prevY]);
          prevY = py;
        }
        prevX = px;
      }
      points.push([prevX, prevY === null ? yLow : prevY]);
      ctx.strokeStyle = 'rgba(130,215,255,0.92)';
      ctx.lineWidth = Math.max(1, canvas.width / 800);
      ctx.beginPath();
      for (var p = 0; p < points.length; p += 1) {
        if (p === 0) ctx.moveTo(points[p][0], points[p][1]);
        else ctx.lineTo(points[p][0], points[p][1]);
      }
      ctx.stroke();
    }

    ctx.fillStyle = 'rgba(170,190,215,0.8)';
    ctx.fillText('t=' + tMin, labelW, h - 8);
    var endLabel = 't=' + tMax + (model.timescale ? ' (' + model.timescale + ')' : '');
    var tw = ctx.measureText(endLabel).width;
    ctx.fillText(endLabel, w - right - tw, h - 8);
  }

  // ---------- JCAMP-DX ----------

  function parseJcamp(bytes) {
    var text = decodeUtf8(bytes);
    var lines = text.split(/\r?\n/);
    var model = {
      title: '',
      dataType: '',
      xunits: '',
      yunits: '',
      firstX: 0,
      lastX: 0,
      npoints: 0,
      labels: {},
      points: [],
      factor: 1,
      deltaX: 0,
    };
    var i = 0;
    var inXyData = false;
    var xyLines = [];
    while (i < lines.length) {
      var raw = lines[i];
      var trim = raw.trim();
      i += 1;
      if (!trim) continue;
      if (trim.indexOf('##') === 0) {
        inXyData = false;
        var eq = trim.indexOf('=');
        var key = eq > 0 ? trim.slice(2, eq).trim().toUpperCase() : trim.slice(2).trim().toUpperCase();
        var rest = eq > 0 ? trim.slice(eq + 1) : '';
        model.labels[key] = rest.trim();
        if (key === 'TITLE') model.title = rest.trim();
        else if (key === 'DATA TYPE') model.dataType = rest.trim();
        else if (key === 'XUNITS') model.xunits = rest.trim();
        else if (key === 'YUNITS') model.yunits = rest.trim();
        else if (key === 'FIRSTX') model.firstX = toNumber(rest);
        else if (key === 'LASTX') model.lastX = toNumber(rest);
        else if (key === 'NPOINTS') model.npoints = parseInt(rest, 10) || 0;
        else if (key === 'FACTOR') model.factor = toNumber(rest) || 1;
        else if (key === 'DELTAX') model.deltaX = toNumber(rest);
        else if (key === 'XYDATA') inXyData = true;
        else if (key === 'END') inXyData = false;
      } else if (inXyData && xyLines.length < 200000) {
        xyLines.push(trim);
      }
    }

    var pts = [];
    var lastX = model.firstX;
    var haveX = false;
    for (var l = 0; l < xyLines.length; l += 1) {
      var line = xyLines[l];
      if (!line || line.charAt(0) === ';') continue;
      var comments = line.indexOf('$$');
      if (comments >= 0) line = line.slice(0, comments);
      line = line.trim();
      if (!line) continue;
      if (line.indexOf('(') === 0) {
        var inner = line.replace(/^\(/, '').replace(/\)+\s*$/, '');
        // (X++(Y..Y)) form
        var m = inner.match(/^([-+0-9.eE]+)\s*\+\+(\s*.*)$/);
        if (m) {
          var baseX = toNumber(m[1]);
          lastX = baseX;
          haveX = true;
          var nums = m[2].trim().split(/\s+/).filter(Boolean);
          for (var q = 0; q < nums.length; q += 1) {
            var yv = toNumber(nums[q]);
            if (!haveX) continue;
            pts.push([lastX, yv]);
            lastX += model.deltaX !== 0 ? model.deltaX : (model.npoints > 1 ? (model.lastX - model.firstX) / (model.npoints - 1) : 1);
          }
          continue;
        }
        // (XY..XY) form
        var pairs = inner.trim().split(/\s+/).filter(Boolean);
        for (var r = 0; r + 1 < pairs.length; r += 2) {
          pts.push([toNumber(pairs[r]), toNumber(pairs[r + 1])]);
        }
        continue;
      }
      // Plain "Y Y Y" continuation lines after an (X++(Y..Y)) block.
      var nums2 = line.split(/\s+/).filter(Boolean);
      var allNum = nums2.every(function (t) {
        return /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(t);
      });
      if (!allNum) continue;
      if (!haveX && model.deltaX === 0) continue;
      for (var y2 = 0; y2 < nums2.length; y2 += 1) {
        pts.push([lastX, toNumber(nums2[y2])]);
        lastX += model.deltaX !== 0 ? model.deltaX : (model.npoints > 1 ? (model.lastX - model.firstX) / (model.npoints - 1) : 1);
      }
    }
    model.points = pts;
    if (model.npoints === 0) model.npoints = pts.length;
    return model;
  }

  function drawJcamp(canvas, model) {
    var ctx = get2d(canvas);
    if (!ctx) return;
    var w = canvas.width, h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#0f1420';
    ctx.fillRect(0, 0, w, h);
    var pts = model.points;
    var padL = 62, padR = 16, padT = 14, padB = 34;
    var plotW = Math.max(30, w - padL - padR);
    var plotH = Math.max(30, h - padT - padB);
    ctx.strokeStyle = 'rgba(120,140,170,0.35)';
    ctx.lineWidth = 1;
    ctx.strokeRect(padL, padT, plotW, plotH);
    if (pts.length === 0) {
      ctx.fillStyle = 'rgba(230,170,140,0.95)';
      ctx.font = '12px sans-serif';
      ctx.fillText('未解析到 ##XYDATA 数据点', padL, padT + plotH / 2);
      return;
    }
    var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (var i = 0; i < pts.length; i += 1) {
      if (pts[i][0] < minX) minX = pts[i][0];
      if (pts[i][0] > maxX) maxX = pts[i][0];
      if (pts[i][1] < minY) minY = pts[i][1];
      if (pts[i][1] > maxY) maxY = pts[i][1];
    }
    if (!isFinite(minX) || maxX === minX) {
      minX = 0;
      maxX = 1;
    }
    if (!isFinite(minY) || maxY === minY) {
      minY = 0;
      maxY = minY + 1;
    }
    function sx(x) {
      return padL + ((x - minX) / (maxX - minX)) * plotW;
    }
    function sy(y) {
      return padT + plotH - ((y - minY) / (maxY - minY)) * plotH;
    }
    ctx.strokeStyle = 'rgba(140,225,180,0.95)';
    ctx.lineWidth = Math.max(1, canvas.width / 900);
    ctx.beginPath();
    for (var p = 0; p < pts.length; p += 1) {
      var px = sx(pts[p][0]);
      var py = sy(pts[p][1]);
      if (p === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.stroke();
    ctx.fillStyle = 'rgba(190,205,225,0.9)';
    ctx.font = '10px sans-serif';
    ctx.fillText(String(minX), padL, h - 20);
    var rl = String(maxX);
    ctx.fillText(rl, padL + plotW - ctx.measureText(rl).width, h - 20);
    ctx.fillText(String(maxY), 6, padT + 9);
    ctx.fillText(String(minY), 6, padT + plotH - 2);
    if (model.xunits) ctx.fillText(model.xunits, padL + plotW / 2 - 12, h - 6);
    if (model.yunits) ctx.fillText(model.yunits, 6, padT - 3 > 0 ? padT - 3 : 10);
  }

  // ---------- Intel HEX ----------

  function parseIntelHex(bytes) {
    var text = decodeUtf8(bytes);
    var lines = text.split(/\r?\n/);
    var model = {
      records: 0,
      dataBytes: 0,
      errors: 0,
      segments: [],
      rows: [],
      baseAddress: 0,
      startAddress: null,
      minAddr: Infinity,
      maxAddr: -Infinity,
    };
    var segments = [];
    var current = null;
    for (var i = 0; i < lines.length; i += 1) {
      var line = lines[i].trim();
      if (!line) continue;
      if (line.charAt(0) !== ':') {
        model.errors += 1;
        continue;
      }
      var byteCount = parseInt(line.substr(1, 2), 16);
      var addrField = parseInt(line.substr(3, 4), 16);
      var recType = parseInt(line.substr(7, 2), 16);
      if (!isFinite(byteCount) || !isFinite(addrField) || !isFinite(recType)) {
        model.errors += 1;
        continue;
      }
      var payloadHex = line.substr(9, byteCount * 2);
      if (payloadHex.length < byteCount * 2) {
        model.errors += 1;
        continue;
      }
      var sum = byteCount + (addrField >> 8) + (addrField & 0xff) + recType;
      var dataBytes = [];
      for (var b = 0; b < byteCount; b += 1) {
        var byteVal = parseInt(payloadHex.substr(b * 2, 2), 16);
        if (!isFinite(byteVal)) {
          model.errors += 1;
          dataBytes = null;
          break;
        }
        dataBytes.push(byteVal);
        sum += byteVal;
      }
      if (!dataBytes) continue;
      var checksum = parseInt(line.substr(9 + byteCount * 2, 2), 16);
      if (!isFinite(checksum) || ((sum + checksum) & 0xff) !== 0) {
        model.errors += 1;
        continue;
      }
      model.records += 1;
      if (recType === 0) {
        var abs = (model.baseAddress + addrField) >>> 0;
        model.dataBytes += byteCount;
        if (abs < model.minAddr) model.minAddr = abs;
        if (abs + byteCount - 1 > model.maxAddr) model.maxAddr = abs + byteCount - 1;
        if (current && current.end + 1 === abs) current.end = abs + byteCount - 1;
        else {
          current = { start: abs, end: abs + byteCount - 1, bytes: 0 };
          segments.push(current);
        }
        current.bytes += byteCount;
        if (model.rows.length < MAX_HEX_ROWS) {
          var hexPart = '';
          var asciiPart = '';
          for (var d = 0; d < dataBytes.length; d += 1) {
            hexPart += hex2(dataBytes[d]) + ' ';
            var ch = dataBytes[d];
            asciiPart += ch >= 32 && ch < 127 ? String.fromCharCode(ch) : '.';
          }
          model.rows.push([
            ':' + hex2(byteCount) + hex4(addrField) + hex2(recType),
            hex8(abs),
            hexPart.trim(),
            asciiPart,
          ]);
        }
      } else if (recType === 1) {
        if (model.rows.length < MAX_HEX_ROWS) model.rows.push(['(EOF)', '', '', '']);
      } else if (recType === 2) {
        model.baseAddress = dataBytes.length >= 2 ? ((dataBytes[0] << 8) | dataBytes[1]) * 16 : 0;
      } else if (recType === 4) {
        model.baseAddress = dataBytes.length >= 2 ? (((dataBytes[0] << 8) | dataBytes[1]) * 65536) >>> 0 : 0;
      } else if (recType === 3 || recType === 5) {
        model.startAddress = dataBytes.length >= 4
          ? (((dataBytes[0] << 24) | (dataBytes[1] << 16) | (dataBytes[2] << 8) | dataBytes[3]) >>> 0)
          : null;
      }
    }
    model.segments = segments.slice(0, MAX_TABLE_ROWS);
    if (!isFinite(model.minAddr)) {
      model.minAddr = 0;
      model.maxAddr = 0;
    }
    return model;
  }

  // ---------- DFU ----------

  function parseDfu(bytes) {
    var model = {
      valid: false,
      signature: '',
      version: '',
      imageSize: 0,
      targets: [],
      suffix: null,
      note: '',
    };
    if (bytes.length < 11) {
      model.note = '文件过小，不足 DfuSe 头部长度';
      return model;
    }
    var sig = '';
    for (var i = 0; i < 5; i += 1) sig += String.fromCharCode(bytes[i]);
    model.signature = sig;
    model.version = hex2(bytes[5]) + '.' + hex2(bytes[6]);
    model.imageSize = (bytes[7] | (bytes[8] << 8) | (bytes[9] << 16) | (bytes[10] << 24)) >>> 0;
    model.valid = sig === 'DfuSe';
    var targetCount = bytes[10];
    var off = 11;
    var view = null;
    try {
      view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    } catch (err) {
      view = null;
    }
    function u32(o) {
      if (!view || o + 4 > bytes.length) return 0;
      return view.getUint32(o, true);
    }
    for (var t = 0; t < targetCount && off < bytes.length; t += 1) {
      var nameLen = bytes[off] | 0;
      off += 1;
      var name = '';
      for (var n = 0; n < nameLen && off < bytes.length; n += 1) {
        name += String.fromCharCode(bytes[off + n]);
      }
      off += nameLen;
      var targetSize = u32(off);
      off += 4;
      var elementCount = u32(off);
      off += 4;
      var elements = [];
      for (var e = 0; e < elementCount && off + 8 <= bytes.length; e += 1) {
        var elemAddr = u32(off);
        var elemSize = u32(off + 4);
        off += 8;
        elements.push({ address: elemAddr, size: elemSize });
        off += elemSize;
      }
      model.targets.push({
        name: name || ('Target ' + (t + 1)),
        size: targetSize,
        elements: elements,
      });
    }
    if (bytes.length >= 16) {
      var s = bytes.length - 16;
      var suffix = {
        bcdDevice: u32(s),
        idProduct: readU16(bytes, s + 4),
        idVendor: readU16(bytes, s + 6),
        bcdDfu: readU16(bytes, s + 8),
        signature: String.fromCharCode(bytes[s + 10], bytes[s + 11], bytes[s + 12]),
        length: bytes[s + 13],
        crc: u32(s + 12),
      };
      model.suffix = suffix;
    } else {
      model.note = '缺少尾部 16 字节 DFU Suffix';
    }
    if (!model.valid) model.note = model.note || '未找到 DfuSe 签名（可能为原始 DFU 1.1 镜像）';
    return model;
  }

  function readU16(bytes, off) {
    if (off + 1 >= bytes.length) return 0;
    return (bytes[off] | (bytes[off + 1] << 8)) >>> 0;
  }

  // ---------- dispatch ----------

  function normalizeExt(ext) {
    return String(ext || '').toLowerCase().replace(/^\./, '');
  }

  function detectKind(ext) {
    switch (normalizeExt(ext)) {
      case 'kicad_sch':
      case 'kicad_pcb':
        return 'kicad';
      case 'vcd':
        return 'vcd';
      case 'jdx':
      case 'dx':
      case 'jcamp':
        return 'jcamp';
      case 'hex':
      case 'ihex':
        return 'hex';
      case 'dfu':
        return 'dfu';
      default:
        return 'unknown';
    }
  }

  // ---------- views ----------

  function renderKiCadView(shell, payload, bytes, el, helpers) {
    var formatSize = helpers && typeof helpers.formatSize === 'function' ? helpers.formatSize : fallbackSize;
    var model = parseKiCad(bytes);
    var canvas = makeCanvas();
    if (canvas) {
      canvas.className = 'ql-addon-canvas';
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', 'KiCad 器件与走线预览');
      shell.body.appendChild(canvas);
      sizeCanvas(canvas, 320);
      drawKiCad(canvas, model);
    }
    var kindText = model.isPcb ? 'PCB 封装' : '原理图符号';
    appendTable(
      shell.body,
      ['Reference', 'Value', 'X', 'Y', 'Layer'],
      model.items.slice(0, MAX_TABLE_ROWS).map(function (it) {
        return [it.reference, it.value || '-', String(Math.round(it.x * 1000) / 1000), String(Math.round(it.y * 1000) / 1000), it.layer || '-'];
      }),
      el,
      '未找到' + kindText + '定义'
    );
    if (shell.stats) {
      var parts = [];
      parts.push('类型 ' + (model.kind || '未知'));
      if (model.version) parts.push('版本 ' + model.version);
      if (model.generator) parts.push('生成器 ' + model.generator);
      if (model.paper) parts.push('图纸 ' + model.paper);
      parts.push(kindText + ' ' + model.items.length);
      parts.push('网络 ' + model.nets.length);
      parts.push('连线 ' + model.wires.length);
      if (model.layers.length > 0) parts.push('层 ' + model.layers.length);
      parts.push('文件 ' + formatSize((payload && payload.size) || bytes.length));
      shell.stats.textContent = parts.join(' · ');
    }
    if (model.items.length > MAX_TABLE_ROWS) {
      shell.body.appendChild(el('div', 'ql-addon-empty', '仅显示前 ' + MAX_TABLE_ROWS + ' 项器件，共 ' + model.items.length + ' 项。'));
    }
    return { canvas: canvas, redraw: function () {
      if (canvas) drawKiCad(canvas, model);
    } };
  }

  function renderVcdView(shell, payload, bytes, el, helpers) {
    var formatSize = helpers && typeof helpers.formatSize === 'function' ? helpers.formatSize : fallbackSize;
    var model = parseVcd(bytes);
    var canvas = makeCanvas();
    if (canvas) {
      canvas.className = 'ql-addon-canvas';
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', 'VCD 数字时序波形');
      shell.body.appendChild(canvas);
      sizeCanvas(canvas, Math.max(180, Math.min(360, 26 * Math.min(model.signals.length || 1, MAX_WAVE_SIGNALS) + 40)));
      drawVcd(canvas, model);
    }
    if (shell.stats) {
      var parts = [];
      if (model.date) parts.push('时间 ' + model.date);
      if (model.version) parts.push('工具 ' + model.version);
      if (model.timescale) parts.push('刻度 ' + model.timescale);
      parts.push('信号 ' + model.signals.length);
      if (model.signals.length > MAX_WAVE_SIGNALS) parts.push('仅绘制前 ' + MAX_WAVE_SIGNALS + ' 条');
      parts.push('变化事件 ' + model.valueChanges.toLocaleString('en-US'));
      parts.push('时间跨度 ' + model.minTime + ' → ' + model.maxTime);
      parts.push('文件 ' + formatSize((payload && payload.size) || bytes.length));
      shell.stats.textContent = parts.join(' · ');
    }
    return { canvas: canvas, redraw: function () {
      if (canvas) drawVcd(canvas, model);
    } };
  }

  function renderJcampView(shell, payload, bytes, el, helpers) {
    var formatSize = helpers && typeof helpers.formatSize === 'function' ? helpers.formatSize : fallbackSize;
    var model = parseJcamp(bytes);
    var canvas = makeCanvas();
    if (canvas) {
      canvas.className = 'ql-addon-canvas';
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', 'JCAMP-DX 光谱曲线');
      shell.body.appendChild(canvas);
      sizeCanvas(canvas, 300);
      drawJcamp(canvas, model);
    }
    if (shell.stats) {
      var parts = [];
      if (model.title) parts.push('标题 ' + model.title);
      if (model.dataType) parts.push('数据类型 ' + model.dataType);
      if (model.xunits) parts.push('X ' + model.xunits);
      if (model.yunits) parts.push('Y ' + model.yunits);
      if (model.npoints) parts.push('NPOINTS ' + model.npoints);
      parts.push('已解析点 ' + model.points.length);
      if (model.firstX || model.lastX) parts.push('X 范围 ' + model.firstX + ' → ' + model.lastX);
      parts.push('文件 ' + formatSize((payload && payload.size) || bytes.length));
      shell.stats.textContent = parts.join(' · ');
    }
    return { canvas: canvas, redraw: function () {
      if (canvas) drawJcamp(canvas, model);
    } };
  }

  function renderHexView(shell, payload, bytes, el, helpers) {
    var formatSize = helpers && typeof helpers.formatSize === 'function' ? helpers.formatSize : fallbackSize;
    var model = parseIntelHex(bytes);
    appendTable(
      shell.body,
      ['记录头', '绝对地址', '数据', 'ASCII'],
      model.rows,
      el,
      '未找到有效的 Intel HEX 记录'
    );
    if (model.segments.length > 0) {
      appendTable(
        shell.body,
        ['段起始', '段结束', '字节数'],
        model.segments.map(function (sg) {
          return ['0x' + hex8(sg.start), '0x' + hex8(sg.end), String(sg.bytes)];
        }),
        el,
        ''
      );
    }
    if (shell.stats) {
      var parts = [];
      parts.push('有效记录 ' + model.records);
      parts.push('数据字节 ' + model.dataBytes.toLocaleString('en-US'));
      parts.push('地址 0x' + hex8(model.minAddr) + ' – 0x' + hex8(model.maxAddr));
      parts.push('地址段 ' + model.segments.length);
      parts.push('错误行 ' + model.errors);
      if (model.startAddress !== null) parts.push('入口 0x' + hex8(model.startAddress));
      parts.push('文件 ' + formatSize((payload && payload.size) || bytes.length));
      shell.stats.textContent = parts.join(' · ');
    }
    if (model.rows.length >= MAX_HEX_ROWS) {
      shell.body.appendChild(el('div', 'ql-addon-empty', '仅显示前 ' + MAX_HEX_ROWS + ' 行记录。'));
    }
    return { canvas: null, redraw: noop };
  }

  function renderDfuView(shell, payload, bytes, el, helpers) {
    var formatSize = helpers && typeof helpers.formatSize === 'function' ? helpers.formatSize : fallbackSize;
    var model = parseDfu(bytes);
    var rows = [];
    for (var t = 0; t < model.targets.length; t += 1) {
      var target = model.targets[t];
      if (target.elements.length === 0) {
        rows.push([target.name, hex8(target.size), '-', '-']);
      }
      for (var e = 0; e < target.elements.length; e += 1) {
        rows.push([target.name, hex8(target.size), '0x' + hex8(target.elements[e].address), String(target.elements[e].size)]);
      }
    }
    appendTable(shell.body, ['Target', 'Target 大小', 'Element 地址', 'Element 大小'], rows, el, '未解析到任何 Target / Element');
    var suffixRows = [];
    if (model.suffix) {
      suffixRows.push(['bcdDevice', '0x' + hex4(model.suffix.bcdDevice)]);
      suffixRows.push(['idProduct', '0x' + hex4(model.suffix.idProduct)]);
      suffixRows.push(['idVendor', '0x' + hex4(model.suffix.idVendor)]);
      suffixRows.push(['ucDfuSignature', model.suffix.signature]);
      suffixRows.push(['bLength', String(model.suffix.length)]);
      suffixRows.push(['dwCRC', '0x' + hex8(model.suffix.crc)]);
    }
    if (suffixRows.length > 0) appendTable(shell.body, ['DFU Suffix 字段', '值'], suffixRows, el, '');
    if (shell.stats) {
      var parts = [];
      parts.push('签名 ' + (model.signature || '未知'));
      parts.push('版本 ' + (model.version || '-'));
      if (model.valid) parts.push('DfuSe 有效');
      parts.push('镜像大小 ' + formatSize(model.imageSize));
      parts.push('Target ' + model.targets.length);
      var elemTotal = model.targets.reduce(function (acc, tg) {
        return acc + tg.elements.length;
      }, 0);
      parts.push('Element ' + elemTotal);
      parts.push('文件 ' + formatSize((payload && payload.size) || bytes.length));
      if (model.note) parts.push(model.note);
      shell.stats.textContent = parts.join(' · ');
    }
    return { canvas: null, redraw: noop };
  }

  function render(container, payload, helpers) {
    if (!container) return { dispose: noop };
    var el = helpers && typeof helpers.el === 'function' ? helpers.el : fallbackEl;
    try {
      var ext = normalizeExt((payload && payload.ext) || (payload && payload.meta && payload.meta.ext));
      var kind = detectKind(ext);
      var bytes = toBytes(payload || {}, helpers || {});
      if (!bytes) {
        container.appendChild(el('div', 'ql-addon-error', '无法解码预览载荷（payload.data 缺失或编码不受支持）。'));
        return { dispose: noop };
      }
      if (kind === 'unknown') {
        container.appendChild(el('div', 'ql-addon-error', '不支持的硬件文件类型：' + (ext || '未知')));
        return { dispose: noop };
      }
      var titles = {
        kicad: 'KiCad 工程预览',
        vcd: 'VCD 时序波形',
        jcamp: 'JCAMP-DX 光谱',
        hex: 'Intel HEX 镜像',
        dfu: 'DFU 固件镜像',
      };
      var shell = createShell(container, el, titles[kind] || '硬件文件预览', ext ? '.' + ext : '');
      var view = null;
      if (kind === 'kicad') view = renderKiCadView(shell, payload, bytes, el, helpers);
      else if (kind === 'vcd') view = renderVcdView(shell, payload, bytes, el, helpers);
      else if (kind === 'jcamp') view = renderJcampView(shell, payload, bytes, el, helpers);
      else if (kind === 'hex') view = renderHexView(shell, payload, bytes, el, helpers);
      else view = renderDfuView(shell, payload, bytes, el, helpers);

      var canvas = view && view.canvas;
      var redraw = view && view.redraw ? view.redraw : noop;
      function onResize() {
        if (!canvas) return;
        var h = canvas.height / Math.min(HOST.devicePixelRatio || 1, 2);
        sizeCanvas(canvas, Math.max(60, Math.round(h)));
        redraw();
      }
      var observer = null;
      if (canvas && typeof ResizeObserver === 'function') {
        try {
          observer = new ResizeObserver(onResize);
          observer.observe(canvas);
        } catch (err) {
          observer = null;
        }
      } else if (canvas && HOST.addEventListener) {
        HOST.addEventListener('resize', onResize);
      }

      var disposed = false;
      return {
        dispose: function () {
          if (disposed) return;
          disposed = true;
          if (observer) {
            try {
              observer.disconnect();
            } catch (err2) {
              /* ignore */
            }
          } else if (canvas && HOST.removeEventListener) {
            HOST.removeEventListener('resize', onResize);
          }
        },
      };
    } catch (err) {
      container.appendChild(el('div', 'ql-addon-error', '硬件预览失败：' + (err && err.message ? err.message : String(err))));
      return { dispose: noop };
    }
  }

  var addon = {
    id: ADDON_ID,
    title: '硬件工程预览',
    extensions: SUPPORTED_EXTS,
    render: render,
  };

  // Pure parsing entry points (host-side diagnostics; no DOM access).
  addon.parsers = {
    kicad: function (bytes) {
      return parseKiCad(bytes);
    },
    vcd: function (bytes) {
      return parseVcd(bytes);
    },
    jcamp: function (bytes) {
      return parseJcamp(bytes);
    },
    intelHex: function (bytes) {
      return parseIntelHex(bytes);
    },
    dfu: function (bytes) {
      return parseDfu(bytes);
    },
  };

  var registry = HOST.WinExplorerPreviewAddons;
  if (registry && typeof registry.register === 'function') {
    registry.register(ADDON_ID, addon);
  }
})();
