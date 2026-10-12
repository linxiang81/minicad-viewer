// pick-node-test.mjs — 选边算法的纯 Node 回归（不依赖 DevTools / WebGL）
//
// 为什么需要它：选边是纯数学（投影 + 点线距离 + 深度比较），可以在 Node 里
// 用可控几何把「经常选不中」这种手感问题变成可断言的判据。
//
// ⚠️ 本文件**不自己复刻投影矩阵**：早期版本手写了一份 mul4/lookAt，
//    结果它和被测代码犯了同一个错误（把 x' 写进 w），于是测试全绿而生产全线失效。
//    ⇒ 这里的投影一律用**真实 three.js 的 Vector3.project()** 作参照，
//    被测实现（segNearest 的手写投影）必须与它逐像素一致。
//
// 判据：
//   1) 手写投影 ≡ three 的 project（回归守卫：曾出现的行列约定错误）
//   2) 穿透模式能选到被挡住的背面边（用户要的「穿透过前面的面」）
//   3) 遮挡剔除模式选不到它，且 occluded>0（剔除真的生效而非恰好无候选）
//   4) 遮挡模式会改选到可见边，而不是「选不中」
//   5) 透视最近点深度落在两端点深度之间（1/w 插值正确）
//   6) 7.5 万线段单次拾取耗时 < 60ms（iOS 一次点击要即时响应）
//   7) R-MIRROR：页面层/WXML 确实接上了开关（否则开关是装饰）
//
// 用法: node tools/pick-node-test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const THREE = require(path.join(ROOT, 'miniprogram/render/lib/three.min.js'));

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra !== undefined ? ' :: ' + extra : '')); }
};

const norm3 = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

// ── 相机（用真实 three 建，投影矩阵也来自 three）──
const cssW = 375, cssH = 667;
function makeCam(camPos, target) {
  const cam = new THREE.PerspectiveCamera(45, cssW / cssH, 0.01, 1e7);
  cam.position.set(camPos[0], camPos[1], camPos[2]);
  cam.lookAt(new THREE.Vector3(target[0], target[1], target[2]));
  cam.updateMatrixWorld(true);
  const m = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
  return { cam, m, camPos };
}
// three 的权威投影：world → {sx, sy}（CSS px），w≤0 时返回 null
function projThree(cam, p) {
  const v = new THREE.Vector3(p[0], p[1], p[2]).project(cam);
  if (!isFinite(v.x) || !isFinite(v.y)) return null;
  return { sx: (v.x * 0.5 + 0.5) * cssW, sy: (0.5 - v.y * 0.5) * cssH };
}

// ── 被测实现（镜像自 viewer-render.js 的 segNearest）──
// ⚠️ 参数是 **Matrix4.elements**（Float32Array），不是 Matrix4 对象。
//    传对象会让 m[3] 变成 undefined → 全部算成 NaN → 拾取静默返回 -1。
//    这正是「探针自身坏掉的现象与被测缺陷完全同形」的实例：症状和「选不中」一模一样。
// 返回 {d2, depth, screenLen}；depth 是最近点的相机距离（世界单位）
function segNearest(el, segPos, camPos, px, py, i) {
  const s = i * 6;
  const ax = segPos[s], ay = segPos[s + 1], az = segPos[s + 2];
  const bx = segPos[s + 3], by = segPos[s + 4], bz = segPos[s + 5];
  // three.js applyMatrix4 的行约定（elements 列主序）：
  //   x'=e0x+e4y+e8z+e12 ; y'=e1x+e5y+e9z+e13 ; z'=e2x+e6y+e10z+e14 ; w'=e3x+e7y+e11z+e15
  const m = el;
  const aw = m[3] * ax + m[7] * ay + m[11] * az + m[15];
  const bw = m[3] * bx + m[7] * by + m[11] * bz + m[15];
  const axc = m[0] * ax + m[4] * ay + m[8] * az + m[12];
  const ayc = m[1] * ax + m[5] * ay + m[9] * az + m[13];
  const bxc = m[0] * bx + m[4] * by + m[8] * bz + m[12];
  const byc = m[1] * bx + m[5] * by + m[9] * bz + m[13];
  if (aw <= 1e-9 || bw <= 1e-9) return { d2: Infinity, depth: Infinity, screenLen: 0 };
  const aSx = ((axc / aw) * 0.5 + 0.5) * cssW, aSy = (0.5 - (ayc / aw) * 0.5) * cssH;
  const bSx = ((bxc / bw) * 0.5 + 0.5) * cssW, bSy = (0.5 - (byc / bw) * 0.5) * cssH;
  const vx = bSx - aSx, vy = bSy - aSy;
  const wxx = px - aSx, wyy = py - aSy;
  const c2 = vx * vx + vy * vy;
  const c1 = vx * wxx + vy * wyy;
  let t = c2 > 0 ? c1 / c2 : 0;
  if (t < 0) t = 0; else if (t > 1) t = 1;
  const cx = aSx + t * vx, cy = aSy + t * vy;
  const d2 = (px - cx) * (px - cx) + (py - cy) * (py - cy);
  const screenLen = Math.sqrt(c2);
  // 1/w 空间插值（透视下屏幕 t 不能直接当世界 lerp 参数）
  const wa2 = (1 - t) / aw, wb2 = t / bw;
  const wsum = wa2 + wb2;
  const ka = wsum > 0 ? wa2 / wsum : 1 - t;
  const kb = wsum > 0 ? wb2 / wsum : t;
  const wx = ax * ka + bx * kb, wy = ay * ka + by * kb, wz = az * ka + bz * kb;
  const depth = Math.hypot(wx - camPos[0], wy - camPos[1], wz - camPos[2]);
  return { d2, depth, screenLen };
}
// ── 两种模式的裁决：必须**语义不同**，且都不得依赖遍历顺序──
// 穿透模式：纯屏幕距离，不碰深度（穿透 = 不管谁挡着）。
// 遮挡模式：先剔除被挡候选，再取屏幕距离最小者。
function pickEdgeNew(el, segPos, segEdgeId, camPos, px, py, o) {
  o = o || {};
  const tolPx = o.tolerance || 14;
  const tolPx2 = tolPx * tolPx;
  // 只有遮挡模式才需要 front（生产同款：穿透不调射线）
  const front = (!o.ignoreOcclusion && o.frontDepth != null) ? o.frontDepth : Infinity;
  const slop = o.slop != null ? o.slop : 0;
  let bestI = -1, bestD2 = tolPx2, bestDepth = Infinity;
  let candidates = 0, occluded = 0;
  for (let i = 0; i < segEdgeId.length; i++) {
    const r = segNearest(el, segPos, camPos, px, py, i);
    if (r.d2 >= tolPx2) continue;
    candidates++;
    if (r.depth > front + slop) { occluded++; continue; }
    // 严格单调：d² 更小必赢；完全相等才比深度。
    // ⚠️ 不得写回 `d2 < bestD2 - 4 || (d2 < bestD2 + 4 && depth < bestDepth)`：
    //    那会把「已精确命中（d²=0）」的边让给「差 1px 但更近」的邻居边
    //    （实测 T1.stp：精确率 24.85% vs 92.45%）。
    if (r.d2 < bestD2 || (r.d2 === bestD2 && r.depth < bestDepth)) {
      bestD2 = r.d2; bestDepth = r.depth; bestI = i;
    }
  }
  return {
    edgeIndex: bestI < 0 ? -1 : segEdgeId[bestI],
    candidates, occluded,
    pickedBehindSurface: front !== Infinity && bestI >= 0 && bestDepth > front + slop,
    screenDistPx: bestI < 0 ? -1 : Math.sqrt(bestD2),
  };
}

// ── 场景：前盒 z∈[0,20]，后盒 z∈[60,80]，xy 重合 ⇒ 屏幕投影重叠 ──
const BOX_E = [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]];
function boxVerts(x0, y0, z0, X, Y, Z) {
  return [
    [x0, y0, z0], [x0 + X, y0, z0], [x0 + X, y0 + Y, z0], [x0, y0 + Y, z0],
    [x0, y0, z0 + Z], [x0 + X, y0, z0 + Z], [x0 + X, y0 + Y, z0 + Z], [x0, y0 + Y, z0 + Z],
  ];
}
// ── 场景 A：前后重叠的两个盒子（遮挡剔除的核心用例）──
//   前盒 x∈[-10,10] z∈[0,20]；后盒 x∈[-10,10] z∈[60,80]（完全重合）
//   ⇒ 后盒的每条边在屏幕上都被前盒的边覆盖 ⇒ 遮挡模式下不得选中后盒
function twoBoxesScene() {
  const segPos = [], segEdgeId = [];
  [[0, -10], [60, -10]].forEach(([z, x0], bi) => {
    const v = boxVerts(x0, -10, z, 20, 20, 20);
    BOX_E.forEach((e, i) => {
      segPos.push(...v[e[0]], ...v[e[1]]);
      segEdgeId.push(bi * 100 + i);
    });
  });
  return { segPos: Float64Array.from(segPos), segEdgeId: Int32Array.from(segEdgeId) };
}

// ── 场景 B：后盒有一条**没被挡住**的边（两种模式都应能选到）──
//   前盒 x∈[-10,10]；后盒 x∈[20,40] z 更远 ⇒ 后盒在屏幕上偏右但**仍在视野内**，
//   前盒遮不到它。（x 取 40 时后盒会落到屏幕左缘之外、离中心 158px，测不到「同屏重叠」。）
function offsetScene() {
  const segPos = [], segEdgeId = [];
  [[0, -10], [60, 18]].forEach(([z, x0], bi) => {
    const v = boxVerts(x0, -10, z, 20, 20, 20);
    BOX_E.forEach((e, i) => {
      segPos.push(...v[e[0]], ...v[e[1]]);
      segEdgeId.push(bi * 100 + i);
    });
  });
  return { segPos: Float64Array.from(segPos), segEdgeId: Int32Array.from(segEdgeId) };
}

// ── 跑 ──
console.log('=== 选边算法回归 ===\n');
// 相机在 z=-110 看向 z=30（three 的相机看向自身 -z，故相机必须在目标后方）
const { cam, m, camPos } = makeCam([0, 0, -110], [0, 0, 30]);
const el = m.elements; // 被测实现吃的是 elements（Float32Array），不是 Matrix4 对象
const sc = twoBoxesScene();

// ── 1) 手写投影 ≡ three.project（这条守卫曾抓到行列约定错误）──
{
  let worst = 0;
  const n = sc.segEdgeId.length;
  for (let i = 0; i < n; i++) {
    const s = i * 6;
    for (const base of [0, 3]) {
      const p = [sc.segPos[s + base], sc.segPos[s + 1 + base], sc.segPos[s + 2 + base]];
      const ref = projThree(cam, p);
      if (!ref) continue;
      // 用 segNearest 的内部约定重算该端点
      const e = m.elements;
      const w = e[3] * p[0] + e[7] * p[1] + e[11] * p[2] + e[15];
      if (w <= 1e-9) continue;
      const x = e[0] * p[0] + e[4] * p[1] + e[8] * p[2] + e[12];
      const y = e[1] * p[0] + e[5] * p[1] + e[9] * p[2] + e[13];
      const sx = ((x / w) * 0.5 + 0.5) * cssW, sy = (0.5 - (y / w) * 0.5) * cssH;
      worst = Math.max(worst, Math.abs(sx - ref.sx), Math.abs(sy - ref.sy));
    }
  }
  ok('手写投影与 three.project() 逐点一致（最大偏差 < 1e-6 px）', worst < 1e-6,
    'worst=' + worst.toExponential(2) + 'px');
  // 反证：错误的行列约定（x 写进 w）必须**不**通过
  const p0 = [0, 0, 0];
  const e = m.elements;
  const badW = e[0] * p0[0] + e[4] * p0[1] + e[8] * p0[2] + e[12]; // 错法：取第 0 行当 w
  const rightW = e[3] * p0[0] + e[7] * p0[1] + e[11] * p0[2] + e[15];
  ok('该断言有牙：错误行列约定会给出不同的 w（不是恒真）', badW !== rightW,
    'badW=' + badW.toFixed(2) + ' rightW=' + rightW.toFixed(2));
}

// ── 定位后盒的一条竖边（BOX_E index 10 = [2,6]）──
let probe = null;
for (let i = 0; i < sc.segEdgeId.length; i++) {
  if (sc.segEdgeId[i] !== 110) continue;
  const s = i * 6;
  const mid = [
    (sc.segPos[s] + sc.segPos[s + 3]) / 2,
    (sc.segPos[s + 1] + sc.segPos[s + 4]) / 2,
    (sc.segPos[s + 2] + sc.segPos[s + 5]) / 2,
  ];
  const p = projThree(cam, mid);
  if (p) {
    probe = {
      i, mid, sx: p.sx, sy: p.sy,
      depth: Math.hypot(mid[0] - camPos[0], mid[1] - camPos[1], mid[2] - camPos[2]),
    };
  }
  break;
}
ok('场景：后盒竖边中点投影在屏幕内', !!probe && probe.sx > 0 && probe.sx < cssW && probe.sy > 0 && probe.sy < cssH,
  probe ? JSON.stringify({ sx: +probe.sx.toFixed(1), sy: +probe.sy.toFixed(1) }) : 'null');
ok('场景：后盒比相机远（遮挡前提成立）', !!probe && probe.depth > 100,
  probe ? 'depth=' + probe.depth.toFixed(1) : '');

// ── 遮挡面深度：与生产同源的射线求交替身 ──
// ⚠️ 不能用「前盒边的最近距离」近似：边在面的**边界**上，其距离普遍 ≥ 面内部最近点，
//    于是前盒自己的边也被判成 hidden（本文件第一版就是这么错的，
//    症状「全部 got -1」与真实缺陷「选不中」完全同形）。
//    这里对每个盒子的 12 个三角面做真正的射线-三角形求交，取最近命中。
function rayTriDepth(ox, oy, oz, dx, dy, dz, v0, v1, v2) {
  // Möller–Trumbore
  const e1 = [v1[0] - v0[0], v1[1] - v0[1], v1[2] - v0[2]];
  const e2 = [v2[0] - v0[0], v2[1] - v0[1], v2[2] - v0[2]];
  const pv = [dy * e2[2] - dz * e2[1], dz * e2[0] - dx * e2[2], dx * e2[1] - dy * e2[0]];
  const det = e1[0] * pv[0] + e1[1] * pv[1] + e1[2] * pv[2];
  if (Math.abs(det) < 1e-12) return null;
  const inv = 1 / det;
  const tv = [ox - v0[0], oy - v0[1], oz - v0[2]];
  const u = (tv[0] * pv[0] + tv[1] * pv[1] + tv[2] * pv[2]) * inv;
  if (u < -1e-9 || u > 1 + 1e-9) return null;
  const qv = [tv[1] * e1[2] - tv[2] * e1[1], tv[2] * e1[0] - tv[0] * e1[2], tv[0] * e1[1] - tv[1] * e1[0]];
  const v = (dx * qv[0] + dy * qv[1] + dz * qv[2]) * inv;
  if (v < -1e-9 || u + v > 1 + 1e-9) return null;
  const t = (e2[0] * qv[0] + e2[1] * qv[1] + e2[2] * qv[2]) * inv;
  return t > 1e-6 ? t : null;
}
const BOX_TRI = [[0, 2, 1], [0, 3, 2]]; // 朝 -z 的面（两个三角）
function frontDepthByRay(boxes, camPos, ndc) {
  // ndc = {x, y}（-1..1）
  const dir = new THREE.Vector3(ndc.x, ndc.y, 0.5).unproject(cam).sub(new THREE.Vector3(camPos[0], camPos[1], camPos[2])).normalize();
  let best = Infinity;
  boxes.forEach((b) => {
    const v = boxVerts(...b);
    BOX_TRI.forEach((t) => {
      const r = rayTriDepth(camPos[0], camPos[1], camPos[2], dir.x, dir.y, dir.z, v[t[0]], v[t[1]], v[t[2]]);
      if (r != null && r < best) best = r;
    });
  });
  return best;
}

// 遮挡剔除：被挡的后盒边选不中（且剔除真的生效）──
const ndcAt = (sx, sy) => ({ x: (sx / cssW) * 2 - 1, y: -(sy / cssH) * 2 + 1 });
const frontDepth = frontDepthByRay([[-10, -10, 0, 20, 20, 20]], camPos, ndcAt(probe.sx, probe.sy));
ok('遮挡面深度可解析求得（射线命中前盒前面）', isFinite(frontDepth),
  'front=' + frontDepth.toFixed(2));

// ── 遮挡剔除：被挡的后盒边选不中（且剔除真的生效）──
const cull = pickEdgeNew(el, sc.segPos, sc.segEdgeId, camPos, probe.sx, probe.sy,
  { tolerance: 14, frontDepth, slop: 0, ignoreOcclusion: false });
// ── 遮挡剔除：被挡的后盒边选不中（且剔除真的生效）──
// 注意该点的实测几何（见下方断言的 extra 输出）：
//   后盒边 110 的屏幕距离 d2≈0（最贴合点击点），前盒的边 d2≈296（≈17px，勉强在阈值内）。
//   ⇒ 遮挡模式下**不该**选到 110；至于是否回落到前盒边，取决于它是否仍算「可见」。
ok('遮挡剔除模式选不到被完全挡住的后盒边', cull.edgeIndex !== 110, 'got ' + cull.edgeIndex);
ok('遮挡剔除确实标记出被挡候选（occluded>0 ⇒ 不是恰好无候选）', cull.occluded > 0,
  'candidates=' + cull.candidates + ' occluded=' + cull.occluded);
ok('遮挡模式若返回某条边，则它必须是可见的（不得落在遮挡面之后）',
  cull.edgeIndex === -1 || !cull.pickedBehindSurface,
  'got ' + cull.edgeIndex + ' behind=' + cull.pickedBehindSurface);

// ── 穿透：屏幕位置只有被挡边可选时（把前盒整体移出该点邻域）──
// 构造方式：只保留后盒的边集，且**显式给一个前表面深度** ⇒ 全部候选被判为被挡。
// 这是「穿透关闭就能穿透过前面的面」的语义。
//
// ⚠️ 2026-10-12 的教训：穿透模式**不得**先做「可见组优先」再回落。
//    实测 T1.stp（664 边）时那版精确率从 92.45% 塌到 16.6% —— 用户点在背面边上，
//    可见的邻居边把它挤掉了，与「穿透」语义正好相反。
//    这里的 frontDepth 在穿透模式下必须被**忽略**，由下面两条断言钉住。
{
  const backOnly = { segPos: sc.segPos.slice(12 * 6), segEdgeId: sc.segEdgeId.slice(12) };
  // 故意把 frontDepth 传进去：穿透模式若误用它就会返回 -1
  const thruOnly = pickEdgeNew(el, backOnly.segPos, backOnly.segEdgeId, camPos, probe.sx, probe.sy,
    { tolerance: 14, frontDepth, slop: 0, ignoreOcclusion: true });
  ok('穿透模式：即使给了 frontDepth 也**不**剔除候选（穿透 = 不管谁挡着）',
    thruOnly.edgeIndex === 110, 'got ' + thruOnly.edgeIndex + ' occluded=' + thruOnly.occluded);
  ok('穿透模式：候选数不被 frontDepth 削减', thruOnly.candidates > 0 && thruOnly.occluded === 0,
    'candidates=' + thruOnly.candidates + ' occluded=' + thruOnly.occluded);
  const cullOnly = pickEdgeNew(el, backOnly.segPos, backOnly.segEdgeId, camPos, probe.sx, probe.sy,
    { tolerance: 14, frontDepth, slop: 0, ignoreOcclusion: false });
  ok('遮挡模式：同一点选不中（只返回空，而不是选中被挡边）', cullOnly.edgeIndex === -1,
    'got ' + cullOnly.edgeIndex);
  ok('遮挡模式确实标记出被挡候选（剔除真的生效）', cullOnly.occluded > 0,
    'candidates=' + cullOnly.candidates + ' occluded=' + cullOnly.occluded);
}

// ── 关键产品行为：屏幕距离完全相同时，**可见边优先于被挡边**（旧实现的真实缺陷）──
// 旧实现只有屏幕距离，距离一样时按遍历顺序决胜 ⇒ 同样「准星下」有时选可见边、
// 有时选被它挡住的边（用户描述的「有些边根本选不中」）。
// 这里构造两条**屏幕距离完全相同**、深度不同的边，前表面深度取二者之间：
//   near 边 depth < front ⇒ 可见； far 边 depth > front ⇒ 被挡。
// 期望：两种模式都选 near（999）。
//
// ⚠️ 必须让两者**屏幕距离真正相同**：把同一条边的端点沿相机视线方向平移，
//    透视投影下它会移到屏幕别处。所以改为「沿视线方向平移后重新投影取中点」，
//    并把两次拾取都打在同一屏幕点上 —— 用同一段的两个不同深度副本实现。
{
  const off = offsetScene();
  let op = null, offSeg = -1;
  for (let i = 0; i < off.segEdgeId.length; i++) {
    if (off.segEdgeId[i] !== 108) continue;
    offSeg = i;
    const s = i * 6;
    const mid = [
      (off.segPos[s] + off.segPos[s + 3]) / 2,
      (off.segPos[s + 1] + off.segPos[s + 4]) / 2,
      (off.segPos[s + 2] + off.segPos[s + 5]) / 2,
    ];
    const p = projThree(cam, mid);
    if (p) op = { sx: p.sx, sy: p.sy };
    break;
  }
  ok('场景 B：后盒竖边投影在屏幕内', !!op, 'null');

  if (op) {
    const s108 = offSeg * 6; // ⚠️ 不能硬编码 10：场景 B 里 id=108 的**线段下标**不是 10
    const a = [off.segPos[s108], off.segPos[s108 + 1], off.segPos[s108 + 2]];
    const b = [off.segPos[s108 + 3], off.segPos[s108 + 4], off.segPos[s108 + 5]];
    // 沿**背离相机**的方向平移 far 副本 ⇒ 屏幕位置几乎不变（透视下沿视线移动不改变投影），
    // 而深度确实变远。沿固定 +z 平移是错的：那会让它在屏幕上横向/纵向漂移
    // （实测 farD2=50px），于是测到的是「距离裁决」而不是「遮挡裁决」。
    // ⚠️ vdir 指向**相机**（camPos - p），所以要往深处走必须**减**它，加它反而变近
    //   （第一版写成加，测出 near=171 > far=146，near/far 标签整个反了）。
    const vdir = norm3([camPos[0] - off.segPos[s108], camPos[1] - off.segPos[s108 + 1], camPos[2] - off.segPos[s108 + 2]]);
    const SHIFT = 25;
    const far = [
      [a[0] - vdir[0] * SHIFT, a[1] - vdir[1] * SHIFT, a[2] - vdir[2] * SHIFT],
      [b[0] - vdir[0] * SHIFT, b[1] - vdir[1] * SHIFT, b[2] - vdir[2] * SHIFT],
    ];
    const two = new Float64Array(12);
    two.set([...a, ...b], 0);        // 边 1：近
    two.set([...far[0], ...far[1]], 6); // 边 2：远
    const ids2 = Int32Array.from([1, 2]);
    const nearDepth = Math.hypot(a[0] - camPos[0], a[1] - camPos[1], a[2] - camPos[2]);
    const farDepth = Math.hypot(far[0][0] - camPos[0], far[0][1] - camPos[1], far[0][2] - camPos[2]);
    const front = (nearDepth + farDepth) / 2; // 前表面深度夹在两者之间
    ok('构造前提：近边 depth < front < 远边 depth',
      nearDepth < front && front < farDepth,
      'near=' + nearDepth.toFixed(1) + ' front=' + front.toFixed(1) + ' far=' + farDepth.toFixed(1));
    const dNear = segNearest(el, two, camPos, op.sx, op.sy, 0);
    const dFar = segNearest(el, two, camPos, op.sx, op.sy, 1);
    ok('构造前提：两条边屏幕距离确实几乎相同（否则测的是距离裁决而非遮挡）',
      Math.abs(dNear.d2 - dFar.d2) < 4, 'nearD2=' + dNear.d2.toFixed(2) + ' farD2=' + dFar.d2.toFixed(2));
    const r1 = pickEdgeNew(el, two, ids2, camPos, op.sx, op.sy,
      { tolerance: 14, frontDepth: front, slop: 0, ignoreOcclusion: false });
    ok('遮挡模式：同屏重叠时不选被挡的那条（选可见的近边）', r1.edgeIndex === 1,
      'got ' + r1.edgeIndex + ' candidates=' + r1.candidates + ' occluded=' + r1.occluded);
    const r2 = pickEdgeNew(el, two, ids2, camPos, op.sx, op.sy,
      { tolerance: 14, frontDepth: front, slop: 0, ignoreOcclusion: true });
    ok('穿透模式：同屏重叠时按屏幕距离裁决且不剔除（occluded=0）', r2.edgeIndex === 1 && r2.occluded === 0,
      'got ' + r2.edgeIndex + ' occluded=' + r2.occluded);
  }
}

// ── 未被遮挡的远边（场景 B）：两种模式都应选得到（不能过度剔除）──
{
  const off = offsetScene();
  // 后盒左上竖边 [0,4]（index 8）在屏幕上应与前盒不重叠
  let op = null;
  for (let i = 0; i < off.segEdgeId.length; i++) {
    if (off.segEdgeId[i] !== 108) continue;
    const s = i * 6;
    const mid = [
      (off.segPos[s] + off.segPos[s + 3]) / 2,
      (off.segPos[s + 1] + off.segPos[s + 4]) / 2,
      (off.segPos[s + 2] + off.segPos[s + 5]) / 2,
    ];
    const p = projThree(cam, mid);
    if (p) op = { sx: p.sx, sy: p.sy };
    break;
  }
  ok('场景 B：后盒竖边投影在屏幕内', !!op, 'null');
  if (op) {
    const rC = pickEdgeNew(el, off.segPos, off.segEdgeId, camPos, op.sx, op.sy,
      { tolerance: 14, frontDepth: Infinity, slop: 0, ignoreOcclusion: false });
    const rT = pickEdgeNew(el, off.segPos, off.segEdgeId, camPos, op.sx, op.sy,
      { tolerance: 14, frontDepth: Infinity, slop: 0, ignoreOcclusion: true });
    ok('未被遮挡的远边在遮挡模式下也能选中（不能过度剔除）', rC.edgeIndex === 108, 'got ' + rC.edgeIndex);
    ok('未被遮挡的远边在穿透模式下同样能选中（两种模式结果一致）', rT.edgeIndex === 108, 'got ' + rT.edgeIndex);
  }
}

// ── 5) 透视最近点深度落在两端点之间（1/w 插值正确）──
// 用**深度差大**的竖边（BOX_E index 8 = [0,4]，沿 z 跨 20mm）：
// 上一版挑的边两端等深（沿视线方向），区间退化成一点，断言几乎恒真、没有牙。
{
  const i = 8;
  const s = i * 6;
  const a = [sc.segPos[s], sc.segPos[s + 1], sc.segPos[s + 2]];
  const b = [sc.segPos[s + 3], sc.segPos[s + 4], sc.segPos[s + 5]];
  const da = Math.hypot(a[0] - camPos[0], a[1] - camPos[1], a[2] - camPos[2]);
  const db = Math.hypot(b[0] - camPos[0], b[1] - camPos[1], b[2] - camPos[2]);
  ok('所选边的两端深度确有差异（否则区间断言没有牙）', Math.abs(da - db) > 1,
    'da=' + da.toFixed(2) + ' db=' + db.toFixed(2));
  const pa = projThree(cam, a), pb = projThree(cam, b);
  const r = segNearest(el, sc.segPos, camPos, (pa.sx + pb.sx) / 2, (pa.sy + pb.sy) / 2, i);
  ok('透视最近点深度落在两端点深度之间（1/w 插值正确）',
    r.depth >= Math.min(da, db) - 1e-6 && r.depth <= Math.max(da, db) + 1e-6,
    'depth=' + r.depth.toFixed(3) + ' da=' + da.toFixed(3) + ' db=' + db.toFixed(3));
  // 反证：对这条深度差大的边，朴素 lerp 与真值可区分（断言不是恒真）
  const naive = Math.hypot(
    (a[0] + b[0]) / 2 - camPos[0], (a[1] + b[1]) / 2 - camPos[1], (a[2] + b[2]) / 2 - camPos[2]);
  ok('该断言有牙：朴素 lerp 与 1/w 插值结果不同', Math.abs(naive - r.depth) > 1e-9,
    'naive=' + naive.toFixed(4) + ' true=' + r.depth.toFixed(4) + ' diff=' + Math.abs(naive - r.depth).toExponential(2));
}

// ── 6) 性能：7.5 万线段 ──
{
  const N = 75000;
  const bigPos = new Float64Array(N * 6);
  const bigIds = new Int32Array(N);
  for (let i = 0; i < N; i++) {
    const a = [30 * Math.sin(i * 0.001), (i % 200) * 0.2, 30 * Math.cos(i * 0.0013)];
    bigPos.set([a[0], a[1], a[2], a[0] + 1.5, a[1] + 1.2, a[2] + 1.5], i * 6);
    bigIds[i] = i;
  }
  const REP = 20;
  const t0 = performance.now();
  for (let k = 0; k < REP; k++) {
    pickEdgeNew(el, bigPos, bigIds, camPos, cssW / 2, cssH / 2, { tolerance: 14, frontDepth: Infinity });
  }
  const avg = (performance.now() - t0) / REP;
  ok('大规模（7.5 万线段）单次拾取 < 60ms（一次点击要即时响应）', avg < 60, 'avg=' + avg.toFixed(1) + 'ms');
  console.log('    （7.5 万线段单次拾取 avg=' + avg.toFixed(2) + 'ms）');
}

// ── 7) R-MIRROR：页面/WXML 确实接上了开关 ──
{
  const src = fs.readFileSync(path.join(ROOT, 'miniprogram/render/viewer-render.js'), 'utf8');
  ok('R-MIRROR 生产 segNearest 用 1/w 空间插值', /\(1 - t\) \/ aw/.test(src), 'missing 1/w interp');
  ok('R-MIRROR 生产 segNearest 的行列约定与 three 一致（w 取第 3 行）',
    /const aw = m\[3\] \* ax \+ m\[7\] \* ay \+ m\[11\] \* az \+ m\[15\]/.test(src)
    && /const axc = m\[0\] \* ax \+ m\[4\] \* ay \+ m\[8\] \* az \+ m\[12\]/.test(src), 'row convention wrong');
  ok('R-MIRROR 生产保留遮挡剔除分支', /r\.depth > front \+ slop/.test(src), 'missing occlude');
  // 穿透模式**不得**调 frontSurfaceDepth（每点击一次射线求交，大模型上是纯浪费），
  // 也不得做「可见组优先」—— 后者曾让 T1.stp 精确率从 92.45% 塌到 16.6%。
  ok('R-MIRROR 生产只在遮挡模式才算 frontSurfaceDepth（穿透不付射线求交的代价）',
    /!opts\.ignoreOcclusion && solidMesh/.test(src), '穿透仍在算 front');
  ok('R-MIRROR 生产已无「可见组优先」分组（该分支把穿透语义搞反了）',
    !/visI/.test(src) && !/occI/.test(src), '分组裁决仍��');
  ok('R-MIRROR 生产默认穿透（不改变旧的手感）', /ignoreOcclusion:\s*true/.test(src), 'default changed');
  ok('R-MIRROR 旧实现（固定 14px 阈值）已下线', !/const thr = 14/.test(src), 'old impl still present');
  ok('R-MIRROR 生产导出 pickEdgeDetail / setPickOptions',
    /pickEdgeDetail, setPickOptions, getPickOptions/.test(src), 'not exported');

  // ⚠️ 本文件用的是自己复刻的 pickEdgeNew，**从不调用生产 createViewer**
  //    ⇒ 上面 38 项验证的是**算法数学**，不是**生产接线**。
  //    真实事故：默认着色模式下 pickEdgeDetail 入口没有触发 ensureEdgeLines，
  //    segPos 恒为 null ⇒ 恒返回 null，而本文件全部 38 项照样全绿。
  //    所以生产接线必须在这里被显式断言，否则这类故障永远测不到。
  ok('R-MIRROR 生产 pickEdgeDetail 入口触发 ensureEdgeLines（默认着色模式否则恒选不中）',
    /function pickEdgeDetail\(px, py, o\)\s*\{[\s\S]{0,900}?ensureEdgeLines\(\);[\s\S]{0,120}?if \(!segPos \|\| !segCount\) return null;/.test(src),
    '入口未接上延迟构建');
  ok('R-MIRROR 生产 setMode 只在非 shaded 时建边线（延迟构建的前提，不得删）',
    /if \(mode !== 'shaded'\) ensureEdgeLines\(\);/.test(src), '延迟构建条件被改动');
  // 量测陷阱守卫：__segments 有构建副作用，必须另有真正只读的变体
  ok('R-MIRROR 存在只读 __segState（__segments 带构建副作用，会污染待测状态）',
    /__segState\(\)\s*\{/.test(src), '缺只读状态探针');
  const segS = src.indexOf('__segState()');
  const segE = segS >= 0 ? src.indexOf('},\n', segS) : -1;
  const segBodyTxt = segS >= 0 && segE > segS ? src.slice(segS, segE) : null;
  ok('R-MIRROR __segState 方法体可提取（取不到即守护失效）', !!segBodyTxt, 'not found');
  ok('R-MIRROR __segState 内无构建副作用（量测不得修好被测对象）',
    !!segBodyTxt && !/buildEdgeSegments|ensureEdgeLines/.test(segBodyTxt),
    segBodyTxt ? '有副作用' : 'not found');
  const pg = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/viewer/index.js'), 'utf8');
  ok('R-MIRROR 页面 tapEdge 把 ignoreOcclusion 传给拾取',
    /pickEdge\(x, y, \{ ignoreOcclusion: this\.data\.ignoreOcclusion \}\)/.test(pg), 'not passed through');
  ok('R-MIRROR 页面存在 toggleOcclusion', /toggleOcclusion\(\)/.test(pg), 'missing toggle');
  const wxml = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/viewer/index.wxml'), 'utf8');
  ok('R-MIRROR WXML 渲染遮挡开关（只在选边态出现）',
    /bindtap="toggleOcclusion"/.test(wxml) && /measureKind==='edge'/.test(wxml), 'missing wxml toggle');
}

// ── 退化回归：已精确命中的边不得被「差一点点但更近」的邻居边抢走 ──
// 2026-10-12 T1.stp 实测：tie-break 写成「|d² 差 <4px² 时比深度」时，
// 精确率从 92.45% 塌到 24.85%。构造两条边：一条 d²≈0（就在点击点上），
// 一条 d² 略大但**更近**；正确裁决必须选 d² 更小的那条。
{
  const off = offsetScene();
  let op = null, seg = -1;
  for (let i = 0; i < off.segEdgeId.length; i++) {
    if (off.segEdgeId[i] !== 108) continue;
    seg = i; const s = i * 6;
    const mid = [
      (off.segPos[s] + off.segPos[s + 3]) / 2,
      (off.segPos[s + 1] + off.segPos[s + 4]) / 2,
      (off.segPos[s + 2] + off.segPos[s + 5]) / 2,
    ];
    const p = projThree(cam, mid);
    if (p) op = { sx: p.sx, sy: p.sy };
    break;
  }
  if (op && seg >= 0) {
    const s = seg * 6;
    const a = [off.segPos[s], off.segPos[s + 1], off.segPos[s + 2]];
    const b = [off.segPos[s + 3], off.segPos[s + 4], off.segPos[s + 5]];
    // 邻居边：沿**屏幕横向**平移极小量（制造 d² > 0），同时沿视线拉近（深度更小）。
    // ⚠️ 只沿视线平移制造不出 d²>0：透视投影下沿视线移动几乎不改变屏幕位置
    //    （实测 d² 恒为 0）—— 于是测到的是「完全相等按深度」这个**另一个**分支。
    //    必须给一个横向偏移把两条线在屏幕上错开。
    const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
    const vdir = norm3([camPos[0] - mid[0], camPos[1] - mid[1], camPos[2] - mid[2]]);
    // 相机右向量 = normalize(cross(up, viewDir))，与视线正交 ⇒ 横向平移
    const right = norm3(cross3([0, 1, 0], vdir));
    const SH_DEPTH = 1.5;  // 朝相机拉近 ⇒ 深度更小
    const SH_SIDE = 0.6;   // 横向错开 ⇒ d² > 0（≈ SH_SIDE² 量级）
    const nb = [
      [a[0] + right[0] * SH_SIDE + vdir[0] * SH_DEPTH,
       a[1] + right[1] * SH_SIDE + vdir[1] * SH_DEPTH,
       a[2] + right[2] * SH_SIDE + vdir[2] * SH_DEPTH],
      [b[0] + right[0] * SH_SIDE + vdir[0] * SH_DEPTH,
       b[1] + right[1] * SH_SIDE + vdir[1] * SH_DEPTH,
       b[2] + right[2] * SH_SIDE + vdir[2] * SH_DEPTH],
    ];
    const two = new Float64Array(12);
    two.set([...a, ...b], 0);
    two.set([...nb[0], ...nb[1]], 6);
    const ids2 = Int32Array.from([1, 2]);
    const dNear = segNearest(el, two, camPos, op.sx, op.sy, 0);
    const dOther = segNearest(el, two, camPos, op.sx, op.sy, 1);
    ok('构造前提：目标边 d² ≈ 0', dNear.d2 < 1, 'd2=' + dNear.d2.toFixed(4));
    ok('构造前提：邻居边 d² 略大（<4px²）且**更近**',
      dOther.d2 > dNear.d2 && dOther.d2 < 4 && dOther.depth < dNear.depth,
      'other d2=' + dOther.d2.toFixed(4) + ' depth=' + dOther.depth.toFixed(2)
      + ' vs near d2=' + dNear.d2.toFixed(4) + ' depth=' + dNear.depth.toFixed(2));
    const r = pickEdgeNew(el, two, ids2, camPos, op.sx, op.sy,
      { tolerance: 14, frontDepth: Infinity, ignoreOcclusion: true });
    ok('精确命中的边不被「差一点点但更近」的邻居边抢走', r.edgeIndex === 1,
      'got ' + r.edgeIndex + ' (want 1)');
  } else {
    ok('退化回归场景可构造', false, 'no probe');
  }
}

console.log(`\nPICK ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);