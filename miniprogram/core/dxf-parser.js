// dxf-parser.js — 轻量 DXF 2D 解析器（ASCII DXF）。
// 支持实体：LINE / LWPOLYLINE（含 bulge 圆弧）/ POLYLINE(+VERTEX) / CIRCLE / ARC /
//           ELLIPSE / SPLINE（控制点近似）/ POINT / SOLID / 3DFACE。
// 忽略 TEXT/MTEXT/INSERT/HATCH/DIMENSION 等非几何实体。
// 输出：{ kind:'dxf', segments:Float32Array(6/段), segEntity:Int32Array, entities, bbox, measures, layers }
// 仅依赖纯 JS（无 wx），可在 Node 下单测。

const DEG = Math.PI / 180;

function isBinaryDXF(bytes) {
  const sig = 'AutoCAD Binary DXF';
  if (bytes.length < sig.length) return false;
  for (let i = 0; i < sig.length; i++) if (bytes[i] !== sig.charCodeAt(i)) return false;
  return true;
}

function tokenize(text) {
  const lines = text.split(/\r\n|\n|\r/);
  const pairs = [];
  let i = 0;
  while (i < lines.length - 1) {
    const codeStr = lines[i].trim();
    if (codeStr === '') { i++; continue; }
    const code = parseInt(codeStr, 10);
    if (!isFinite(code)) { i++; continue; }
    pairs.push({ code, value: lines[i + 1] });
    i += 2;
  }
  return pairs;
}

function num(v) { const n = parseFloat(v); return isFinite(n) ? n : 0; }

// 收集 ENTITIES 段内的实体（以 code 0 分界）
function collectEntities(pairs) {
  let inEntities = false;
  let section = null;
  const entities = [];
  let cur = null;
  const flush = () => { if (cur && cur.type) entities.push(cur); cur = null; };
  for (let i = 0; i < pairs.length; i++) {
    const { code, value } = pairs[i];
    const val = value.trim();
    if (code === 0 && val === 'SECTION') {
      if (i + 1 < pairs.length && pairs[i + 1].code === 2) { section = pairs[i + 1].value.trim(); i++; }
      inEntities = section === 'ENTITIES';
      continue;
    }
    if (code === 0 && val === 'ENDSEC') { flush(); inEntities = false; section = null; continue; }
    if (!inEntities) continue;
    if (code === 0) { flush(); cur = { type: val, codes: {} }; continue; }
    if (!cur) continue;
    (cur.codes[code] = cur.codes[code] || []).push(value);
  }
  flush();
  return entities;
}

const g = (e, code, idx) => {
  const arr = e.codes[code];
  if (!arr || !arr.length) return undefined;
  return arr[idx || 0];
};
const gn = (e, code, idx) => { const v = g(e, code, idx); return v === undefined ? undefined : num(v); };

function arcPoints(cx, cy, cz, r, a0, a1, out, maxSeg) {
  let sweep = a1 - a0;
  while (sweep < 0) sweep += Math.PI * 2;
  while (sweep > Math.PI * 2) sweep -= Math.PI * 2;
  const seg = Math.max(6, Math.min(maxSeg || 96, Math.ceil(Math.abs(sweep) / (Math.PI * 2) * 96)));
  for (let i = 0; i <= seg; i++) {
    const a = a0 + sweep * (i / seg);
    out.push([cx + r * Math.cos(a), cy + r * Math.sin(a), cz]);
  }
}

// bulge（凸度）→ 圆弧点集：out 末尾已是 p1，函数追加到 p2（含 p2）
function bulgePoints(p1, p2, bulge, out, maxSeg) {
  if (!bulge) { out.push(p2); return; }
  const dx = p2[0] - p1[0], dy = p2[1] - p1[1];
  const chord = Math.hypot(dx, dy);
  if (chord < 1e-12) { out.push(p2); return; }
  const theta = 4 * Math.atan(bulge);
  const r = chord / (2 * Math.sin(Math.abs(theta) / 2));
  const mx = (p1[0] + p2[0]) / 2, my = (p1[1] + p2[1]) / 2;
  const h = Math.sqrt(Math.max(0, r * r - (chord / 2) * (chord / 2)));
  const nx = -dy / chord, ny = dx / chord;
  const sign = theta > 0 ? -1 : 1;
  const cx = mx + nx * h * sign, cy = my + ny * h * sign;
  const cz = p1[2] || 0;
  const a0 = Math.atan2(p1[1] - cy, p1[0] - cx);
  const a1 = Math.atan2(p2[1] - cy, p2[0] - cx);
  let sweep = a1 - a0;
  if (theta > 0 && sweep < 0) sweep += Math.PI * 2;
  if (theta < 0 && sweep > 0) sweep -= Math.PI * 2;
  const seg = Math.max(6, Math.min(maxSeg || 96, Math.ceil(Math.abs(sweep) / (Math.PI * 2) * 96)));
  for (let i = 1; i <= seg; i++) {
    const a = a0 + sweep * (i / seg);
    out.push([cx + r * Math.cos(a), cy + r * Math.sin(a), cz]);
  }
}

function lwPolylinePoints(e, z) {
  const xs = (e.codes[10] || []).map(num);
  const ys = (e.codes[20] || []).map(num);
  const bulges = (e.codes[42] || []);
  const n = xs.length;
  const pts = [];
  for (let i = 0; i < n; i++) {
    const p = [xs[i], ys[i] || 0, z];
    if (i === 0) pts.push(p);
    if (i < n - 1) {
      const b = num(bulges[i] || 0);
      if (b) bulgePoints(p, [xs[i + 1], ys[i + 1] || 0, z], b, pts, 96);
      else pts.push([xs[i + 1], ys[i + 1] || 0, z]);
    } else if (!e.closedFlag) {
      // 末点已在上面 push
    } else {
      const b = num(bulges[n - 1] || 0);
      if (b) bulgePoints(p, [xs[0], ys[0] || 0, z], b, pts, 96);
    }
  }
  return pts;
}

function parseDXF(buffer) {
  const bytes = new Uint8Array(buffer);
  if (isBinaryDXF(bytes)) throw new Error('DXF_BINARY_UNSUPPORTED');
  const CHUNK = 0x8000;
  let text = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    text += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + CHUNK, bytes.length)));
  }

  const pairs = tokenize(text);
  const raw = collectEntities(pairs);

  const segs = [];
  const segEntity = [];
  const entityMeta = [];
  const layers = new Set();
  // 不支持渲染的实体类型计数（TEXT/INSERT/HATCH/DIMENSION/3DSOLID 等）：
  // 供上层判断「图纸是 3D 实体模型 / 以块为主」并给出针对性提示（不增加额外遍历）。
  const skipped = {};
  let minx = Infinity, miny = Infinity, minz = Infinity, maxx = -Infinity, maxy = -Infinity, maxz = -Infinity;
  const trackPt = (p) => {
    if (p[0] < minx) minx = p[0]; if (p[0] > maxx) maxx = p[0];
    if (p[1] < miny) miny = p[1]; if (p[1] > maxy) maxy = p[1];
    if (p[2] < minz) minz = p[2]; if (p[2] > maxz) maxz = p[2];
  };
  const addPolyline = (pts, closed, eIdx) => {
    if (!pts.length) return 0;
    pts.forEach(trackPt);
    let len = 0;
    const n = pts.length;
    const last = closed ? n : n - 1;
    for (let i = 0; i < last; i++) {
      const a = pts[i], b = pts[(i + 1) % n];
      const d = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
      if (d < 1e-12) continue; // 跳过退化段
      segs.push(a[0], a[1], a[2], b[0], b[1], b[2]);
      segEntity.push(eIdx);
      len += d;
    }
    return len;
  };

  for (let i = 0; i < raw.length; i++) {
    const e = raw[i];
    const layer = (g(e, 8) || '0').trim();
    const eIdx = entityMeta.length;
    let pts = null;
    let closed = false;
    let type = e.type;

    if (type === 'POLYLINE') {
      // 其后紧跟 VERTEX（直到 SEQEND）
      closed = ((gn(e, 70) || 0) & 1) === 1;
      pts = [];
      let j = i + 1;
      for (; j < raw.length; j++) {
        if (raw[j].type === 'VERTEX') {
          pts.push([gn(raw[j], 10) || 0, gn(raw[j], 20) || 0, gn(raw[j], 30) || 0]);
        } else if (raw[j].type === 'SEQEND') { j++; break; } else break;
      }
      i = j - 1;
      if (!pts.length) continue;
    } else if (type === 'VERTEX' || type === 'SEQEND') {
      continue;
    } else if (type === 'LINE') {
      pts = [[gn(e, 10) || 0, gn(e, 20) || 0, gn(e, 30) || 0], [gn(e, 11) || 0, gn(e, 21) || 0, gn(e, 31) || 0]];
    } else if (type === 'LWPOLYLINE') {
      e.closedFlag = ((gn(e, 70) || 0) & 1) === 1;
      closed = e.closedFlag;
      pts = lwPolylinePoints(e, gn(e, 38) || 0);
    } else if (type === 'CIRCLE') {
      const cx = gn(e, 10) || 0, cy = gn(e, 20) || 0, cz = gn(e, 30) || 0, r = gn(e, 40) || 0;
      pts = []; arcPoints(cx, cy, cz, r, 0, Math.PI * 2, pts, 96); closed = true;
    } else if (type === 'ARC') {
      const cx = gn(e, 10) || 0, cy = gn(e, 20) || 0, cz = gn(e, 30) || 0, r = gn(e, 40) || 0;
      pts = []; arcPoints(cx, cy, cz, r, (gn(e, 50) || 0) * DEG, (gn(e, 51) || 0) * DEG, pts, 96);
    } else if (type === 'ELLIPSE') {
      const cx = gn(e, 10) || 0, cy = gn(e, 20) || 0, cz = gn(e, 30) || 0;
      const mx = gn(e, 11) || 0, my = gn(e, 21) || 0, ratio = gn(e, 40) || 1;
      let t0 = gn(e, 41); let t1 = gn(e, 42);
      if (t0 === undefined) t0 = 0; if (t1 === undefined) t1 = Math.PI * 2;
      const a = Math.hypot(mx, my), b = a * ratio, rot = Math.atan2(my, mx);
      let sweep = t1 - t0; while (sweep < 0) sweep += Math.PI * 2;
      const seg = Math.max(8, Math.min(96, Math.ceil(sweep / (Math.PI * 2) * 96)));
      pts = [];
      for (let k = 0; k <= seg; k++) {
        const t = t0 + sweep * (k / seg);
        const px = a * Math.cos(t), py = b * Math.sin(t);
        pts.push([cx + px * Math.cos(rot) - py * Math.sin(rot), cy + px * Math.sin(rot) + py * Math.cos(rot), cz]);
      }
      closed = Math.abs(sweep - Math.PI * 2) < 1e-6;
    } else if (type === 'SPLINE') {
      const xs = (e.codes[10] || []).map(num);
      const ys = (e.codes[20] || []).map(num);
      const zs = (e.codes[30] || []).map(num);
      pts = xs.map((x, k) => [x, ys[k] || 0, zs[k] || 0]);
    } else if (type === 'POINT') {
      pts = [[gn(e, 10) || 0, gn(e, 20) || 0, gn(e, 30) || 0]];
    } else if (type === 'SOLID' || type === '3DFACE') {
      pts = [
        [gn(e, 10) || 0, gn(e, 20) || 0, gn(e, 30) || 0],
        [gn(e, 11) || 0, gn(e, 21) || 0, gn(e, 31) || 0],
        [gn(e, 12) || 0, gn(e, 22) || 0, gn(e, 32) || 0],
        [gn(e, 13) || 0, gn(e, 23) || 0, gn(e, 33) || 0],
      ];
      closed = true;
    } else {
      skipped[type] = (skipped[type] || 0) + 1;
      continue;
    }

    if (!pts || !pts.length) continue;
    if (type === 'POINT') {
      trackPt(pts[0]);
      entityMeta.push({ index: eIdx, type: 'POINT', layer, length: 0, closed: false });
      continue;
    }
    const len = addPolyline(pts, closed, eIdx);
    entityMeta.push({ index: eIdx, type, layer, length: len, closed });
    layers.add(layer);
  }

  if (!entityMeta.length) {
    // 带上被忽略实体的计数：上层可据此区分「3D 实体模型」与「真的空图纸」
    const e = new Error('DXF_NO_GEOMETRY');
    e.skipped = skipped;
    throw e;
  }
  if (!isFinite(minx)) { minx = miny = minz = 0; maxx = maxy = maxz = 0; }

  return {
    kind: 'dxf',
    segments: new Float32Array(segs),
    segEntity: new Int32Array(segEntity),
    entities: entityMeta,
    layers: Array.from(layers),
    skipped,
    bbox: { min: [minx, miny, minz], max: [maxx, maxy, maxz] },
    measures: {
      triangleCount: 0,
      positionCount: 0,
      volume: null, area: null, surfaceArea: null,
      edgeCount: entityMeta.length,
      length: entityMeta.reduce((s, x) => s + x.length, 0),
    },
  };
}

module.exports = { parseDXF };
