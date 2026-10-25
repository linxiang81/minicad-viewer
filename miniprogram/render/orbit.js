// orbit.js — 轨道姿态的纯逻辑（不依赖 THREE，可在 Node 里直接数值断言）。
//
// ── 为什么存在（旧实现的死区）────────────────────────────────────────
// 旧实现用 (az, el) 球坐标，且俯仰角被**硬钳制**：
//     orbit.el = Math.max(EPS, Math.min(Math.PI - EPS, orbit.el));  // EPS = 0.05
// `el` 是从 +Y 轴量起的极角 ⇒ EPS=0.05 意味着相机距天顶只有 2.86°。
// 于是向上拖动时 el 被钳住 ⇒ **画面不再变化 ⇒「拖到一定角度就拖不动」**；
// 并且此时 up=(0,1,0) 与视线几乎平行，lookAt 的正交化方向对微小变化极其敏感
// ⇒ 画面出现莫名自转（看起来像失控），用户永远绕不到工件下方。
//
// ── 这里的模型：刚体帧（dir + up）─────────────────────────────────────
// 状态是「视线方向 dir（target→camera，单位向量）+ 屏幕上方 up（单位向量，恒 ⟂ dir）」。
//   - 俯仰不再是独立状态量，而是 dir 的自然结果 ⇒ **没有死区、没有硬极限**，
//     可以连续越过天顶/天底绕到工件下方。
//   - 拖拽时对**整个帧做刚体旋转**（dir 与 up 一起转）⇒ up 恒 ⟂ dir，
//     three 的 lookAt 永不退化（不会 180° 翻转，也不会在极点自转）。
//   - 水平绕行仍然绕**世界 Y 轴**（不是绕视线轴）⇒ 拖动手感与旧版一致。
//
// 纯函数、无副作用：状态由调用方（render/viewer-render.js）持有。

'use strict';

const EPS = 1e-9;

// ── 向量小工具（数组 [x,y,z]）──
function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }

function cross(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function length(a) { return Math.hypot(a[0], a[1], a[2]); }

/** 归一化；零向量返回 fallback（避免 NaN 污染整条链路） */
function normalize(v, fallback) {
  const l = length(v);
  if (!(l > EPS)) return fallback ? fallback.slice() : [0, 0, 1];
  return [v[0] / l, v[1] / l, v[2] / l];
}

/** b 去掉在 a 方向上的分量（把 b 正交化到 a 的法平面） */
function reject(a, b) {
  const d = dot(b, a);
  return [b[0] - a[0] * d, b[1] - a[1] * d, b[2] - a[2] * d];
}

/**
 * 构造与 dir 正交、且尽量贴近 preferred 的 up。
 * preferred 与 dir 平行时（退化）换一个备选方向 ⇒ 结果仍与 dir 正交。
 */
function orthogonalUp(dir, preferred) {
  const d = normalize(dir);
  const p = preferred || [0, 1, 0];
  const o = reject(d, p);
  const l = length(o);
  if (l > 1e-6) return [o[0] / l, o[1] / l, o[2] / l];
  const alt = Math.abs(d[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const o2 = reject(d, alt);
  const l2 = length(o2) || 1;
  return [o2[0] / l2, o2[1] / l2, o2[2] / l2];
}

/**
 * Rodrigues 旋转：把 v 绕单位轴 k 转 angle 弧度。
 * k·v ≠ 0 时用完整公式（含轴向分量）⇒ 结果长度保持不变。
 */
function rotateAxis(v, k, angle) {
  const c = Math.cos(angle), s = Math.sin(angle);
  const kv = dot(k, v);
  const cr = cross(k, v);
  return [
    v[0] * c + cr[0] * s + k[0] * kv * (1 - c),
    v[1] * c + cr[1] * s + k[1] * kv * (1 - c),
    v[2] * c + cr[2] * s + k[2] * kv * (1 - c),
  ];
}

/**
 * 由「视线方向 + 期望的屏幕上方」构造姿态。
 * @param {number[]} dir   视线方向（target→camera）
 * @param {number[]} [preferredUp] 期望的屏幕上方（默认世界 +Y）
 */
function frameFromDir(dir, preferredUp) {
  const d = normalize(dir);
  return { dir: d, up: orthogonalUp(d, preferredUp || [0, 1, 0]) };
}

/**
 * 拖拽旋转：屏幕位移 (dx, dy)（像素）→ 新姿态（dir 与 up 一起转的刚体旋转）。
 *
 * @param {number[]} dir  当前视线方向（单位向量）
 * @param {number[]} up   当前屏幕上方（单位向量且 ⟂ dir）
 * @param {number} dx     水平位移（像素，向右为正）
 * @param {number} dy     垂直位移（像素，向下为正）
 * @param {number} rotSpeed 弧度/像素
 * @returns {{dir:number[], up:number[]}}
 *
 * 语义（与旧版 (az, el) 拖拽对齐，手感不变）：
 *   - 水平：绕**世界 Y 轴**旋转整帧 ⇒ 水平拖动时画面绕竖直轴转（CAD 通用手感）。
 *   - 垂直：绕**屏幕右轴**（up × dir）旋转整帧 ⇒ 拖过天顶后继续，
 *     相机自然翻到工件下方，**不再有死区**。
 *
 * ⚠️ 两次旋转都作用在 dir 与 up 上 ⇒ up 恒与 dir 正交（rigid ⇒ 不变量保持）。
 */
function rotateFrame(dir, up, dx, dy, rotSpeed) {
  const d = normalize(dir);
  const u = normalize(up, [0, 1, 0]);

  // ── 水平：绕世界 Y 轴（拖动方向与旧版 az -= dx*s 一致）──
  // 旧版球坐标里 az 变化 = 视线绕世界 Y 轴转；up 同轴一起转。
  const yAxis = [0, 1, 0];
  const angH = dx * rotSpeed;
  let nd = rotateAxis(d, yAxis, angH);
  let nu = rotateAxis(u, yAxis, angH);

  // ── 垂直：绕**当前**屏幕右轴 ──
  // 屏幕右轴 = up × dir（three 的 lookAt 里 x = up × z，z 为 target→camera）。
  // ⚠️ 必须在**水平旋转之后**再取：旧版球坐标里 el 变化是「绕方位角所在竖直平面转」，
  //    而方位角已被水平拖动改过 ⇒ 旋转轴要跟着改，否则混合拖动时与旧版不等价。
  // 拖过天顶后继续 ⇒ 相机自然翻到工件下方，**不再有死区**。
  const right = normalize(cross(nu, nd));
  const angV = -dy * rotSpeed;
  nd = rotateAxis(nd, right, angV);
  nu = rotateAxis(nu, right, angV);

  return { dir: normalize(nd), up: normalize(nu) };
}

/**
 * 旧版球坐标（az/el，el 为从 +Y 量起的极角）→ 方向向量。
 * 保留用于**对照断言**（证明新实现与旧版在非死区区间手感一致）。
 */
function legacyDir(az, el) {
  return normalize([Math.sin(el) * Math.cos(az), Math.cos(el), Math.sin(el) * Math.sin(az)]);
}

module.exports = {
  dot, cross, length, normalize, reject, orthogonalUp, rotateAxis,
  frameFromDir, rotateFrame, legacyDir,
};
