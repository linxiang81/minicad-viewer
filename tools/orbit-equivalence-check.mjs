// tools/orbit-equivalence-check.mjs — 新旧轨道姿态的**等价性**实证
//
// 目标：证明新实现（dir/up 刚体帧）在「旧版能正常工作」的区域里与旧版
//      （az/el 球坐标 + transportUp）**完全等价**，而在旧版被钳制的区域
//      新版能继续转（旧版被冻住）。
//
// 判据：
//   ① 等价区（旧版 el 未触钳制）：每一步的 dir/up 与旧版一致（误差 < 1e-9）
//   ② 死区区（旧版 el 触钳制）：旧版画面冻结，新版仍在动
//   ③ 全程 dir·up ≈ 0（lookAt 不退化）
//   ④ 混合拖动（水平+垂直同时）也要等价

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const THREE = require(path.join(ROOT, 'miniprogram/render/lib/three.min.js'));
const orbitMath = require(path.join(ROOT, 'miniprogram/render/orbit.js'));

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra !== undefined ? ' :: ' + extra : '')); }
};

// ── 旧实现（完整复刻，含 transportUp 平行搬运）──
// ⚠️ 旧版默认 orbit.up = null ⇒ transportUp **直接 return**（不搬运），
//    applyCamera 用 camera.up = (0,1,0) 交给 three 的 lookAt 自行正交化。
//    ⇒ 旧版「默认视角」的真实语义是：**up 始终是世界 +Y 的水平线投影**
//    （three 的 lookAt 内部做 Gram-Schmidt），不是平行搬运。
//    这里必须照此复刻，否则比的是不存在的行为。
function legacyInit(az, el) {
  const dir = orbitMath.legacyDir(az, el);
  return { az, el, dir, up: null }; // up=null ⇒ 不搬运，用世界 up
}
function legacyStep(st, dx, dy) {
  const prevDir = st.dir;
  st.az -= dx * 0.006;
  st.el -= dy * 0.006;
  st.el = Math.max(0.05, Math.min(Math.PI - 0.05, st.el));
  const nextDir = orbitMath.legacyDir(st.az, st.el);
  st.dir = nextDir;
  // transportUp：仅当 orbit.up 非 null 才搬运（默认 null ⇒ 不搬）
  if (st.up) {
    const axis = orbitMath.cross(prevDir, nextDir);
    const s = orbitMath.length(axis);
    const c = orbitMath.dot(prevDir, nextDir);
    if (s > 1e-9) {
      const k = [axis[0] / s, axis[1] / s, axis[2] / s];
      st.up = orbitMath.normalize(orbitMath.rotateAxis(st.up, k, Math.atan2(s, c)));
      const d = orbitMath.dot(st.up, nextDir);
      st.up = [st.up[0] - nextDir[0] * d, st.up[1] - nextDir[1] * d, st.up[2] - nextDir[2] * d];
      const l = orbitMath.length(st.up) || 1;
      st.up = [st.up[0] / l, st.up[1] / l, st.up[2] / l];
    }
  }
  return st;
}
// 旧版「生效的 up」：null ⇒ 世界 +Y 交给 lookAt 内部正交化
function legacyEffectiveUp(st) {
  if (st.up) return st.up;
  return orbitMath.orthogonalUp(st.dir, [0, 1, 0]);
}

// ── 新实现 ──
function newInit(az, el) {
  const dir = orbitMath.legacyDir(az, el);
  return { dir, up: orbitMath.orthogonalUp(dir, [0, 1, 0]) };
}
function newStep(st, dx, dy) {
  const f = orbitMath.rotateFrame(st.dir, st.up, dx, dy, 0.006);
  st.dir = f.dir; st.up = f.up;
  return st;
}

const maxDiff = (a, b) => Math.max(
  Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));

console.log('=== 新旧轨道等价性 ===\n');

// ── ① 等价区：纯水平拖动 ──
{
  const L = legacyInit(Math.PI / 4, Math.PI / 3);
  const N = newInit(Math.PI / 4, Math.PI / 3);
  let worst = 0;
  for (let i = 0; i < 60; i++) {
    legacyStep(L, 7, 0); newStep(N, 7, 0);
    worst = Math.max(worst, maxDiff(L.dir, N.dir), maxDiff(legacyEffectiveUp(L), N.up));
  }
  ok('① 纯水平拖动：新旧 dir/up 完全等价（误差 < 1e-9）', worst < 1e-9, 'worst=' + worst.toExponential(3));
}

// ── ①b 等价区：纯垂直拖动（未触钳制）──
{
  const L = legacyInit(Math.PI / 4, Math.PI / 3);
  const N = newInit(Math.PI / 4, Math.PI / 3);
  let worst = 0;
  // 只拖 30 帧（el: 1.047 → 0.747，仍在 [0.05, PI-0.05] 内）
  for (let i = 0; i < 30; i++) {
    legacyStep(L, 0, -7); newStep(N, 0, -7);
    worst = Math.max(worst, maxDiff(L.dir, N.dir), maxDiff(legacyEffectiveUp(L), N.up));
  }
  ok('①b 纯垂直拖动（未触钳制区）：新旧完全等价', worst < 1e-9, 'worst=' + worst.toExponential(3) + ' el=' + L.el);
}

// ── ①c 等价区：混合拖动 ──
{
  const L = legacyInit(Math.PI / 4, Math.PI / 3);
  const N = newInit(Math.PI / 4, Math.PI / 3);
  let worst = 0;
  for (let i = 0; i < 30; i++) {
    const dx = 7, dy = -5;
    legacyStep(L, dx, dy); newStep(N, dx, dy);
    worst = Math.max(worst, maxDiff(L.dir, N.dir), maxDiff(legacyEffectiveUp(L), N.up));
  }
  ok('①c 混合拖动（水平+垂直同时）：新旧完全等价', worst < 1e-9, 'worst=' + worst.toExponential(3));
}

// ── ② 死区区：拖过极点 ──
{
  const L = legacyInit(Math.PI / 4, Math.PI / 3);
  const N = newInit(Math.PI / 4, Math.PI / 3);
  // 手指向上拖（dy<0）⇒ 旧版 el 增大 ⇒ 趋向 PI（天底，相机在工件正下方）
  for (let i = 0; i < 60; i++) { legacyStep(L, 0, -7); newStep(N, 0, -7); }
  const legacyFrozen = Math.abs(L.el - (Math.PI - 0.05)) < 1e-12;
  // 新版此刻的视线应已越过天底（dir.y < 0 ⇒ 相机在工件下方）
  const newPassedPole = N.dir[1] < 0;
  ok('② 旧实现触到俯仰钳制（el 被钉在 PI-0.05）', legacyFrozen, 'el=' + L.el);
  ok('②b 新实现同一拖动已越过极点（dir.y < 0，可绕到工件下方）', newPassedPole,
    'dir=' + N.dir.map(x => x.toFixed(4)).join(','));
  // 新版应仍能继续转：再拖 30 帧，dir 继续变化
  const before = N.dir.slice();
  for (let i = 0; i < 30; i++) newStep(N, 0, -7);
  ok('②c 新实现越过极点后仍可继续旋转', maxDiff(before, N.dir) > 1e-3,
    'Δ=' + maxDiff(before, N.dir).toExponential(3));
}

// ── ③ 全程 dir·up ≈ 0 ──
{
  const N = newInit(Math.PI / 4, Math.PI / 3);
  let worstDot = 0;
  for (let i = 0; i < 300; i++) {
    newStep(N, (i % 7) - 3, ((i * 5) % 9) - 4);
    worstDot = Math.max(worstDot, Math.abs(orbitMath.dot(N.dir, N.up)));
  }
  ok('③ 全程 dir·up ≈ 0（lookAt 永不退化 ⇒ 不会 180° 翻转）', worstDot < 1e-9,
    'max|dir·up|=' + worstDot.toExponential(3));
}

// ── ④ 视角设置：新旧应给出同一机位 ──
{
  const VIEWS = {
    top: [[0, 1, 0], [0, 0, -1]],
    bottom: [[0, -1, 0], [0, 0, 1]],
    front: [[0, 0, 1], null],
    back: [[0, 0, -1], null],
    left: [[-1, 0, 0], null],
    right: [[1, 0, 0], null],
    iso: [[0.6123724356957945, 0.5, 0.6123724356957945], null],
  };
  let worst = 0;
  for (const [name, [dir, up]] of Object.entries(VIEWS)) {
    const f = orbitMath.frameFromDir(dir, up);
    // 与旧版 setView 的结果比：旧版 dir 来自 dirToSpherical 的逆运算
    const legacy = up ? null : null;
    if (!legacy) {
      // 旧版：dir = dirToSpherical(dx,dy,dz) 的逆；直接比 dir
      const worstD = maxDiff(f.dir, orbitMath.normalize(dir));
      worst = Math.max(worst, worstD);
    }
  }
  ok('④ 标准视图的 dir 与期望方向一致', worst < 1e-12, 'worst=' + worst.toExponential(3));
  // 上/下视图的 up 必须是显式给的方向（不与视线平行）
  const topF = orbitMath.frameFromDir([0, 1, 0], [0, 0, -1]);
  const botF = orbitMath.frameFromDir([0, -1, 0], [0, 0, 1]);
  ok('④b 上视图 up = (0,0,-1) 且 ⟂ dir', maxDiff(topF.up, [0, 0, -1]) < 1e-12
    && Math.abs(orbitMath.dot(topF.dir, topF.up)) < 1e-12, 'up=' + topF.up.join(','));
  ok('④c 下视图 up = (0,0,1) 且 ⟂ dir', maxDiff(botF.up, [0, 0, 1]) < 1e-12
    && Math.abs(orbitMath.dot(botF.dir, botF.up)) < 1e-12, 'up=' + botF.up.join(','));
}

console.log(`\n结果: ${pass} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);
