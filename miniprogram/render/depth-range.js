/**
 * 动态深度范围计算（纯函数，不依赖 THREE）。
 *
 * 为什么存在：透视相机静态 near=0.01 / far=1e7（比率 1e9）会让深度缓冲精度
 * 崩塌（z-fighting），工件稍远即支离破碎。改为按当前相机距离与模型/网格
 * 尺寸动态收紧 near/far，比率随视距自适应。
 *
 * 坐标约定与 viewer-render.js 的 applyCamera() 一致：
 * dist 为相机到 orbit.target 的距离；R 为模型 bbox 半对角线（无模型回退 100）。
 */

'use strict';

// 平面网格也必须落在 [near, far] 内，否则默认网格被裁剪。
// gridExtent 形如 { centerX, centerZ, half }（世界坐标）；null 表示无网格。
function gridFarTerm(dist, target, gridExtent) {
  if (!gridExtent) return 0;
  const dx = (target ? target.x : 0) - gridExtent.centerX;
  const dz = (target ? target.z : 0) - gridExtent.centerZ;
  const centerDist = Math.sqrt(dx * dx + dz * dz);
  // 平移网格通常贴着模型（y≈bbox.min.y），水平面深度近似取水平距离；
  // ×1.5 覆盖倾斜视角下网格边缘朝相机方向「抬高」的投影深度。
  return dist + centerDist + gridExtent.half * 1.5;
}

/**
 * @param {object} p
 * @param {number} p.dist 相机到 target 的距离（orbit.radius）
 * @param {number} [p.R] 模型 bbox 半对角线；缺省回退 100
 * @param {{x:number,y:number,z:number}} [p.target] orbit.target（缺省原点）
 * @param {{centerX:number,centerZ:number,half:number}} [p.gridExtent] 网格范围；null/缺省跳过网格项
 * @param {number} [p.minNear] near 下限，缺省 1e-4
 * @returns {{near:number,far:number,ratio:number}}
 */
function computeDepthRange(p) {
  const dist = Math.max(Number(p.dist) || 0, 0);
  const R = Math.max(Number(p.R) || 0, 0) || 100; // 无 bbox 回退 100
  const minNear = Math.max(Number(p.minNear) || 0, 1e-4) || 1e-4;
  const target = p.target || { x: 0, y: 0, z: 0 };

  const front = dist - R;
  // front>0：模型最近点在相机前方，near 取其一半（贴近后仍保留 2 倍余量）。
  // front≤0：相机已进入/贴近模型包围球，退化为按视距比例取，避免 near 贴 0。
  const near = Math.max(
    front > 0 ? front / 2 : 0,
    dist * 0.005,
    minNear
  );

  const farModel = dist + R;
  const farGrid = gridFarTerm(dist, target, p.gridExtent == null ? null : p.gridExtent);
  const far = Math.max(farModel, farGrid) * 1.02; // 2% 余量防边界抖动

  // 只作诊断输出（getInfo），不做硬钳制。
  const ratio = far / near;
  return { near, far, ratio };
}

module.exports = { computeDepthRange };
