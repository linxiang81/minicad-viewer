// mesh-topology.js — 从三角网格派生「边」与「面」数据，供线框显示与选边/选面使用。
// 纯 JS、无 wx 依赖（可在 Node 下单测）。
//
// 产出严格对齐 OCCT 管线的既有契约（消费方 render/viewer-render.js 的 buildEdgeSegments）：
//   edgePoints  Float32Array，扁平点数组，每点 3 float
//   edgeGroups  Int32Array，每条折线 3 个数 [start, count, hash?]
//                start = 首点在 edgePoints 中的点索引；count = **点数**（段数 = count - 1）
//   edges       meta 数组，edges[i].index === i（页面按 index 反查）
//                vertices 是**端点坐标** [x,y,z]，与 parse-worker.js 的 OCCT 边同义
//   faces       meta 数组，triStart = 顶点索引下标；triCount = 索引个数（三角面数 × 3）
//
// 类型必须是 Float32Array / Int32Array：core/model.js 的 toTyped 只在 instanceof 命中时
// 原样返回，跨类型会走到 `new Ctor(0)` 把数据**静默清空**（不报错，只是没边）。

const DEFAULT_FEATURE_ANGLE_DEG = 25;
const DEFAULT_MAX_FACES_FOR_FULL_EDGES = 50000;

function toFloat32(x) {
  if (x instanceof Float32Array) return x;
  if (x && typeof x.length === 'number') return new Float32Array(x);
  return new Float32Array(0);
}

function toIndexArray(x) {
  if (x instanceof Uint32Array) return x;
  if (x instanceof Int32Array) return x;
  if (x && typeof x.length === 'number') return new Uint32Array(x);
  return new Uint32Array(0);
}

// 焊接容差：'auto' ⇒ 包围盒对角线 × 1e-5（随模型大小缩放）；
// 下限 1e-9 防止退化模型（对角线 0）除零。
function resolveQuant(pos, tolerance) {
  if (typeof tolerance === 'number' && isFinite(tolerance) && tolerance > 0) return tolerance;
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < pos.length; i += 3) {
    const x = pos[i], y = pos[i + 1], z = pos[i + 2];
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  if (!isFinite(minX)) return 1e-6;
  const diag = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ);
  return Math.max(diag > 0 ? diag * 1e-5 : 1e-6, 1e-9);
}

// 焊接顶点：把位级相同（或量化后相同）的顶点合并成一个。
// 两级键：先精确键（float32 位模式），未命中再落量化键 —— STL 每 facet 存 3 个独立顶点，
// 跨 facet 共享的顶点坐标通常位级相同 ⇒ 精确键命中率高；部分导出器带微小噪声 ⇒ 量化键兜底。
function weldVertices(positions, options) {
  const opts = options || {};
  const pos = toFloat32(positions);
  const n = Math.floor(pos.length / 3);
  const quant = resolveQuant(pos, opts.weldTolerance);
  const invQuant = 1 / quant;
  const bits = new Int32Array(pos.buffer, pos.byteOffset, pos.length);
  const weldOf = new Int32Array(n);
  const welded = [];
  const exactMap = new Map();
  const quantMap = new Map();

  for (let i = 0; i < n; i++) {
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    const ek = bits[i * 3] + ',' + bits[i * 3 + 1] + ',' + bits[i * 3 + 2];
    const qk = Math.round(x * invQuant) + ',' + Math.round(y * invQuant) + ',' + Math.round(z * invQuant);
    let w = exactMap.has(ek) ? exactMap.get(ek) : -1;
    if (w < 0) w = quantMap.has(qk) ? quantMap.get(qk) : -1;
    if (w < 0) {
      w = welded.length / 3;
      welded.push(x, y, z);
      exactMap.set(ek, w);
      quantMap.set(qk, w);
    } else if (!exactMap.has(ek)) {
      // 合并进来的顶点也登记精确键，避免后续同位坐标再走一遍量化查询
      exactMap.set(ek, w);
    }
    weldOf[i] = w;
  }
  return { weldOf, weldedPositions: new Float32Array(welded), weldedCount: welded.length / 3 };
}

// 面法线：STL 的法线是 per-facet 展开到 3 个顶点（长度 = 面数 × 9）⇒ 可直接取；
// GLTF 是 per-vertex（长度 = 顶点数）⇒ 不可当作面法线，改用几何叉积。
function faceNormalMode(normals, triCount) {
  if (!normals || !normals.length) return 'cross';
  if (normals.length === triCount * 9) return 'perFacet9';
  return 'cross';
}

function crossNormal(px, py, pz, ax, ay, az, bx, by, bz, out, off) {
  const ux = ax - px, uy = ay - py, uz = az - pz;
  const vx = bx - px, vy = by - py, vz = bz - pz;
  const nx = uy * vz - uz * vy;
  const ny = uz * vx - ux * vz;
  const nz = ux * vy - uy * vx;
  const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
  if (!(len > 0)) { out[off] = 0; out[off + 1] = 0; out[off + 2] = 0; return 0; }
  out[off] = nx / len; out[off + 1] = ny / len; out[off + 2] = nz / len;
  return len / 2; // 面积 = |cross| / 2
}

function buildMeshFaces(pos, indices, triCount, normals, weldOf) {
  const faces = [];
  const mode = faceNormalMode(normals, triCount);
  const fn = new Float32Array(triCount * 3);
  for (let t = 0; t < triCount; t++) {
    const i0 = indices[t * 3], i1 = indices[t * 3 + 1], i2 = indices[t * 3 + 2];
    const p0 = i0 * 3, p1 = i1 * 3, p2 = i2 * 3;
    let area = 0;
    if (mode === 'perFacet9') {
      const o = t * 9;
      const nx = normals[o], ny = normals[o + 1], nz = normals[o + 2];
      const l = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (l > 0) { fn[t * 3] = nx / l; fn[t * 3 + 1] = ny / l; fn[t * 3 + 2] = nz / l; }
      else { area = crossNormal(pos[p0], pos[p0 + 1], pos[p0 + 2], pos[p1], pos[p1 + 1], pos[p1 + 2], pos[p2], pos[p2 + 1], pos[p2 + 2], fn, t * 3); }
      if (!area) {
        // 法线可用但面积仍需几何算
        const ux = pos[p1] - pos[p0], uy = pos[p1 + 1] - pos[p0 + 1], uz = pos[p1 + 2] - pos[p0 + 2];
        const vx = pos[p2] - pos[p0], vy = pos[p2 + 1] - pos[p0 + 1], vz = pos[p2 + 2] - pos[p0 + 2];
        const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
        area = Math.sqrt(cx * cx + cy * cy + cz * cz) / 2;
      }
    } else {
      area = crossNormal(pos[p0], pos[p0 + 1], pos[p0 + 2], pos[p1], pos[p1 + 1], pos[p1 + 2], pos[p2], pos[p2 + 1], pos[p2 + 2], fn, t * 3);
    }
    const w0 = weldOf[i0], w1 = weldOf[i1], w2 = weldOf[i2];
    faces.push({
      index: t,
      id: t,
      area: area,
      surfaceType: 'triangle',
      hash: w0 + '-' + w1 + '-' + w2,
      triStart: t * 3,
      triCount: 3,
    });
  }
  return { faces, faceNormals: fn };
}

function buildMeshEdges(pos, indices, triCount, faceNormals, weld, options) {
  const opts = options || {};
  const angleDeg = typeof opts.featureAngleDeg === 'number' ? opts.featureAngleDeg : DEFAULT_FEATURE_ANGLE_DEG;
  const cosThreshold = Math.cos(Math.max(0, Math.min(180, angleDeg)) * Math.PI / 180);
  const W = weld.weldedCount;
  const wp = weld.weldedPositions;
  // 无向边：key = min*W + max（W² 远小于 2^53，number key 比字符串 key 快得多）
  const map = new Map();
  const addEdge = (a, b, face) => {
    if (a === b) return; // 退化边（焊接后两端重合）跳过
    const lo = a < b ? a : b, hi = a < b ? b : a;
    const key = lo * W + hi;
    let rec = map.get(key);
    if (!rec) { rec = { a: lo, b: hi, f0: face, f1: -1, n: 1 }; map.set(key, rec); }
    else if (rec.n === 1) { rec.f1 = face; rec.n = 2; }
    else { rec.n++; }
  };

  for (let t = 0; t < triCount; t++) {
    const i0 = indices[t * 3], i1 = indices[t * 3 + 1], i2 = indices[t * 3 + 2];
    addEdge(weld.weldOf[i0], weld.weldOf[i1], t);
    addEdge(weld.weldOf[i1], weld.weldOf[i2], t);
    addEdge(weld.weldOf[i2], weld.weldOf[i0], t);
  }

  const all = [];
  let featureEdgeCount = 0;
  map.forEach((rec) => {
    let feature = false;
    if (rec.n === 1) {
      feature = true; // 边界边：只邻接一个面
    } else {
      // 邻接面法线夹角超阈值 ⇒ 特征棱；非流形（>2 面）取两两最大夹角
      const nf = rec.n;
      let maxCos = 1;
      for (let i = 0; i < nf; i++) {
        const fi = i === 0 ? rec.f0 : (i === 1 ? rec.f1 : -1);
        if (fi < 0) continue;
        for (let j = i + 1; j < nf; j++) {
          const fj = j === 0 ? rec.f0 : (j === 1 ? rec.f1 : -1);
          if (fj < 0) continue;
          const d = faceNormals[fi * 3] * faceNormals[fj * 3]
            + faceNormals[fi * 3 + 1] * faceNormals[fj * 3 + 1]
            + faceNormals[fi * 3 + 2] * faceNormals[fj * 3 + 2];
          if (d < maxCos) maxCos = d;
        }
      }
      feature = maxCos < cosThreshold;
    }
    if (feature) featureEdgeCount++;
    all.push({ a: rec.a, b: rec.b, feature: feature, n: rec.n });
  });

  return { all: all, featureEdgeCount: featureEdgeCount, angleDeg: angleDeg };
}

// 主入口：从 positions/indices/normals 派生 edges/edgePoints/edgeGroups/faces。
// 不修改入参（调用方可能复用同一份 mesh 数组）。
function deriveMeshTopology(mesh, options) {
  const opts = options || {};
  const pos = toFloat32(mesh && mesh.positions);
  const idx = toIndexArray(mesh && mesh.indices);
  const normals = mesh && mesh.normals ? toFloat32(mesh.normals) : new Float32Array(0);
  const empty = {
    edges: [],
    edgePoints: new Float32Array(0),
    edgeGroups: new Int32Array(0),
    faces: [],
    stats: { faceCount: 0, edgeCount: 0, featureEdgeCount: 0, weldedVertexCount: 0, degraded: false },
  };
  if (!pos.length || !idx.length) return empty;

  const triCount = Math.floor(idx.length / 3);
  if (triCount <= 0) return empty;

  const weld = weldVertices(pos, opts);
  const { faces, faceNormals } = buildMeshFaces(pos, idx, triCount, normals, weld.weldOf);
  const built = buildMeshEdges(pos, idx, triCount, faceNormals, weld, opts);

  // 超大网格降级：只保留特征棱（数量通常小一个量级），否则选边的线性扫描会到百毫秒级
  const maxFaces = typeof opts.maxFacesForFullEdges === 'number'
    ? opts.maxFacesForFullEdges
    : DEFAULT_MAX_FACES_FOR_FULL_EDGES;
  const degraded = triCount > maxFaces;
  const kept = degraded ? built.all.filter((e) => e.feature) : built.all;

  const wp = weld.weldedPositions;
  const edgePoints = new Float32Array(kept.length * 6);
  const edgeGroups = new Int32Array(kept.length * 3);
  const edges = new Array(kept.length);
  for (let e = 0; e < kept.length; e++) {
    const rec = kept[e];
    const a = rec.a * 3, b = rec.b * 3;
    const o = e * 6;
    edgePoints[o] = wp[a]; edgePoints[o + 1] = wp[a + 1]; edgePoints[o + 2] = wp[a + 2];
    edgePoints[o + 3] = wp[b]; edgePoints[o + 4] = wp[b + 1]; edgePoints[o + 5] = wp[b + 2];
    edgeGroups[e * 3] = e * 2;      // 首点在 edgePoints 中的点索引
    edgeGroups[e * 3 + 1] = 2;      // 点数（段数 = count - 1）
    edgeGroups[e * 3 + 2] = e;      // 占位 hash（渲染层忽略）
    const dx = wp[b] - wp[a], dy = wp[b + 1] - wp[a + 1], dz = wp[b + 2] - wp[a + 2];
    edges[e] = {
      index: e,
      id: e,
      type: 'other',
      length: Math.sqrt(dx * dx + dy * dy + dz * dz),
      closed: false,
      // vertices 是端点坐标（与 parse-worker.js 的 OCCT 边同义）—— 页面直接 fmtVec3 取用
      vertices: [[wp[a], wp[a + 1], wp[a + 2]], [wp[b], wp[b + 1], wp[b + 2]]],
      feature: rec.feature,
      range: [e * 2, 2],
    };
  }

  return {
    edges: edges,
    edgePoints: edgePoints,
    edgeGroups: edgeGroups,
    faces: faces,
    stats: {
      faceCount: triCount,
      edgeCount: edges.length,
      featureEdgeCount: built.featureEdgeCount,
      weldedVertexCount: weld.weldedCount,
      degraded: degraded,
    },
  };
}

module.exports = {
  deriveMeshTopology: deriveMeshTopology,
  weldVertices: weldVertices,
  buildMeshEdges: buildMeshEdges,
  buildMeshFaces: buildMeshFaces,
  DEFAULT_FEATURE_ANGLE_DEG: DEFAULT_FEATURE_ANGLE_DEG,
  DEFAULT_MAX_FACES_FOR_FULL_EDGES: DEFAULT_MAX_FACES_FOR_FULL_EDGES,
};
