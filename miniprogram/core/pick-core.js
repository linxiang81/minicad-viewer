// 屏幕空间选边的纯计算；每个 viewer 独享 scratch，逐段扫描不分配对象。
function pointSegDist2(px, py, ax, ay, bx, by) {
  const vx = bx - ax, vy = by - ay;
  const wx = px - ax, wy = py - ay;
  const c1 = vx * wx + vy * wy;
  if (c1 <= 0) return (px - ax) * (px - ax) + (py - ay) * (py - ay);
  const c2 = vx * vx + vy * vy;
  let t = c1 / c2;
  if (t > 1) t = 1;
  const cx = ax + t * vx, cy = ay + t * vy;
  return (px - cx) * (px - cx) + (py - cy) * (py - cy);
}

// three.js Matrix4.elements 为列主序；out=[CSS x,CSS y,clip w]。
function projectPoint(m, x, y, z, cssW, cssH, out) {
  const w = m[3] * x + m[7] * y + m[11] * z + m[15];
  if (w <= 1e-9) return null;
  const xc = m[0] * x + m[4] * y + m[8] * z + m[12];
  const yc = m[1] * x + m[5] * y + m[9] * z + m[13];
  out[0] = ((xc / w) * 0.5 + 0.5) * cssW;
  out[1] = (0.5 - (yc / w) * 0.5) * cssH;
  out[2] = w;
  return out;
}

function createPickCore() {
  const pickOpts = { tolerance: 14, ignoreOcclusion: true };
  const _segOut = { d2: 0, depth: 0, screenLen: 0 };
  const _a = [0, 0, 0], _b = [0, 0, 0];

  function setPickOptions(o) {
    if (!o) return;
    if (typeof o.occlusionSlop === 'number' && o.occlusionSlop > 0) pickOpts.occlusionSlop = o.occlusionSlop;
    if (typeof o.ignoreOcclusion === 'boolean') pickOpts.ignoreOcclusion = o.ignoreOcclusion;
    if (typeof o.tolerance === 'number' && o.tolerance > 0) pickOpts.tolerance = o.tolerance;
  }
  function getPickOptions() { return Object.assign({}, pickOpts); }
  function resolveOptions(o) { return o ? Object.assign({}, pickOpts, o) : pickOpts; }

  // 返回共享可变对象；下次调用会覆盖，调用方需立即读取。
  function segNearest(m, segPos, camPos, cssW, cssH, px, py, i) {
    const s = i * 6;
    const ax = segPos[s], ay = segPos[s + 1], az = segPos[s + 2];
    const bx = segPos[s + 3], by = segPos[s + 4], bz = segPos[s + 5];
    const a = projectPoint(m, ax, ay, az, cssW, cssH, _a);
    const b = projectPoint(m, bx, by, bz, cssW, cssH, _b);
    if (!a || !b) { _segOut.d2 = Infinity; _segOut.depth = Infinity; _segOut.screenLen = 0; return _segOut; }
    const aw = a[2], bw = b[2];
    const aSx = a[0], aSy = a[1], bSx = b[0], bSy = b[1];
    const vx = bSx - aSx, vy = bSy - aSy;
    const wxx = px - aSx, wyy = py - aSy;
    const c2 = vx * vx + vy * vy;
    const c1 = vx * wxx + vy * wyy;
    let t = c2 > 0 ? c1 / c2 : 0;
    if (t < 0) t = 0; else if (t > 1) t = 1;
    const cx = aSx + t * vx, cy = aSy + t * vy;
    _segOut.d2 = (px - cx) * (px - cx) + (py - cy) * (py - cy);
    _segOut.screenLen = Math.sqrt(c2);
    // 屏幕 t 需按 1/w 调和插值还原世界点，才能与射线深度比较。
    const wa2 = (1 - t) / aw, wb2 = t / bw;
    const wsum = wa2 + wb2;
    const ka = wsum > 0 ? wa2 / wsum : 1 - t;
    const kb = wsum > 0 ? wb2 / wsum : t;
    const wx = ax * ka + bx * kb, wy = ay * ka + by * kb, wz = az * ka + bz * kb;
    const cpx = camPos.x, cpy = camPos.y, cpz = camPos.z;
    _segOut.depth = Math.sqrt((wx - cpx) * (wx - cpx) + (wy - cpy) * (wy - cpy) + (wz - cpz) * (wz - cpz));
    return _segOut;
  }

  function pickEdgeDetail(m, camPos, cssW, cssH, segPos, segEdgeId, segCount, px, py, front, radius, opts, diagnostics) {
    const tolPx = opts.tolerance;
    const tolPx2 = tolPx * tolPx;
    // 边在面的交线上，射线命中面内点通常比边更近；保留标定后的 10% 包围球半径容差。
    const R = Math.max(1e-6, radius * 0.5);
    const slop = (opts.occlusionSlop != null && opts.occlusionSlop > 0)
      ? opts.occlusionSlop
      : Math.max(1e-4, R * 0.2);
    let bestI = -1, bestD2 = tolPx2, bestDepth = Infinity;
    let candidates = 0, occluded = 0;
    for (let i = 0; i < segCount; i++) {
      const r = segNearest(m, segPos, camPos, cssW, cssH, px, py, i);
      if (r.d2 >= tolPx2) continue;
      candidates++;
      if (front != null && r.depth > front + slop) { occluded++; continue; }
      // d² 严格更小一定赢；完全相等才以深度打破平局。
      if (r.d2 < bestD2 || (r.d2 === bestD2 && r.depth < bestDepth)) {
        bestD2 = r.d2; bestDepth = r.depth; bestI = i;
      }
    }
    if (bestI < 0) {
      if (diagnostics) { diagnostics.candidates = candidates; diagnostics.occluded = occluded; }
      return null;
    }
    return {
      edgeIndex: segEdgeId[bestI],
      segIndex: bestI,
      screenDistPx: Math.sqrt(bestD2),
      depth: bestDepth,
      frontDepth: front,
      candidates, occluded,
      pickedBehindSurface: front != null && bestDepth > front + slop,
      tolerance: tolPx,
      ignoreOcclusion: !!opts.ignoreOcclusion
    };
  }

  return { pointSegDist2, projectPoint, segNearest, pickEdgeDetail, setPickOptions, getPickOptions, resolveOptions };
}

module.exports = { createPickCore };
