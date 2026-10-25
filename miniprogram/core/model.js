// model.js — 统一模型加载入口：读文件 → 路由(STL 主线程 / STEP·BREP 走 Worker) → 产出 ParsedModel。
// 产出形状（与 PRD §9 一致）：
//   { metadata, mesh:{positions,normals,indices}, edges, edgePoints, edgeGroups, bbox, measures }
const { readFileBuffer, readStepText, bytesToText } = require('./file-intake');
const { parseSTL } = require('./stl-parser');
const { parseDXF } = require('./dxf-parser');
const { parseGLTF } = require('./gltf-parser');
const { deriveMeshTopology } = require('./mesh-topology');
const { translate } = require('./errors');
const budgetMod = require('./budget');

// 3D 实体（ACIS）实例数：3DSOLID/REGION/BODY 都无法在无 ACIS 内核时渲染，
// 用于区分「图纸是 3D 实体模型」与「真的没有几何」。
function solidCount(skipped) {
  if (!skipped) return 0;
  return (skipped['3DSOLID'] || 0) + (skipped['REGION'] || 0) + (skipped['BODY'] || 0);
}

// 归一化 worker 回传的二进制：可能是 typed array（真机）、ArrayBuffer（buffer 档）
// 或普通数组（模拟器 JSON 通道）。统一还原为指定类型的 typed array。
function toTyped(x, Ctor) {
  if (!x) return new Ctor(0);
  if (x instanceof Ctor) return x;
  if (Array.isArray(x)) return new Ctor(x);
  if (typeof x.byteLength === 'number' && typeof x.slice === 'function' && typeof x.length !== 'number') {
    return new Ctor(x);
  }
  // 退化的普通对象（{}）：无法还原
  return new Ctor(0);
}

function normalizeResult(res) {
  if (!res || !res.mesh) return res;
  res.mesh = {
    positions: toTyped(res.mesh.positions, Float32Array),
    normals: toTyped(res.mesh.normals, Float32Array),
    indices: toTyped(res.mesh.indices, Uint32Array),
  };
  res.edgePoints = res.edgePoints ? toTyped(res.edgePoints, Float32Array) : null;
  res.edgeGroups = res.edgeGroups ? toTyped(res.edgeGroups, Int32Array) : null;
  res.faceGroups = res.faceGroups ? toTyped(res.faceGroups, Int32Array) : null;
  return res;
}

// 从 history/chooseMessageFile 落盘后的 savedPath 加载
// profile: 'lite' 走自动降级档（计划 §3.3 护栏 R3）：跳过边采样与面信息，
// 网格改相对挠度粗起点、三角面上限降到 12 万，测量与渲染保留。
async function loadModel({ savedPath, name, format, size, bridge, profile }) {
  const t0 = Date.now();

  // STL：主线程纯 JS 解析（二进制，读 ArrayBuffer）
  if (format === 'stl') {
    const tRead = Date.now();
    const buf = await readFileBuffer(savedPath);
    const readMs = Date.now() - tRead;
    const tParse = Date.now();
    const m = parseSTL(buf);
    const parseMs = Date.now() - tParse;
    // STL 是三角网格，没有显式的边/面拓扑：从网格派生，供线框模式与选边/选面使用。
    // 不派生的话线框模式无线可画、选边/选面没有候选。
    const topo = deriveMeshTopology({ positions: m.positions, indices: m.indices, normals: m.normals });
    return {
      metadata: { sourceFile: name, fileSize: size, parseDuration: Date.now() - t0, format: 'STL' },
      mesh: { positions: m.positions, normals: m.normals, indices: m.indices },
      edges: topo.edges,
      faces: topo.faces,
      edgePoints: topo.edgePoints,
      edgeGroups: topo.edgeGroups,
      bbox: m.bbox,
      measures: {
        triangleCount: m.indices.length / 3,
        positionCount: m.positions.length / 3,
        volume: null, area: null, length: null, edgeCount: topo.edges.length,
        surfaceArea: null,
      },
      topologyStats: topo.stats,
      timings: { readMs, parseMs },
    };
  }

  // DXF 2D：主线程解析（纯 JS）
  if (format === 'dxf') {
    try {
      const tRead = Date.now();
      const buf = await readFileBuffer(savedPath);
      const readMs = Date.now() - tRead;
      const tParse = Date.now();
      const d = parseDXF(buf);
      d.timings = { readMs, parseMs: Date.now() - tParse };
      d.metadata = { sourceFile: name, fileSize: size, parseDuration: Date.now() - t0, format: 'DXF', layers: d.layers };
      return d;
    } catch (e) {
      const t = translate(e);
      const err = new Error(t.zh); err.raw = t.raw; err.translated = true;
      throw err;
    }
  }

  // DWG：Worker 内用 LibreDWG wasm 转 ASCII DXF，再复用上面同一条 DXF 渲染/测量路径。
  // 数据丢失口径见 tools/dwg-wasm/RESULTS.md：首版只有线框几何（无块/文字/标注/3DSOLID）。
  if (format === 'dwg') {
    const tRead = Date.now();
    const buf = await readFileBuffer(savedPath);
    const readMs = Date.now() - tRead;
    if (!bridge) {
      const e = new Error('DWG_CONVERT_FAILED: 转换组件缺失');
      const t = translate(e); const err = new Error(t.zh); err.raw = t.raw; err.translated = true;
      throw err;
    }
    if (!bridge.isReady()) await bridge.ensureReady();
    let dxfBuf = null;
    let convertMs = 0;
    try {
      const res = await bridge.convert(buf);
      dxfBuf = res.bytes;
      convertMs = res.convertMs || 0;
    } catch (e) {
      const t = translate(e);
      const err = new Error(t.zh); err.raw = t.raw; err.translated = true;
      throw err;
    }
    try {
      const tParse = Date.now();
      const d = parseDXF(dxfBuf);
      d.timings = { readMs, convertMs, parseMs: Date.now() - tParse };
      d.metadata = {
        sourceFile: name, fileSize: size, parseDuration: Date.now() - t0,
        format: 'DWG', layers: d.layers,
        // >0 表示图纸含 3D 实体模型：viewer 据此给出可关闭的提示
        solids: solidCount(d.skipped),
      };
      return d;
    } catch (e) {
      // 转换成功但无可渲染几何：区分「含 3D 实体」与「真的空」，措辞指向对应成因
      const raw = (e && e.message) || String(e);
      let mapped = e;
      if (/DXF_NO_GEOMETRY/.test(raw)) {
        mapped = new Error(solidCount(e && e.skipped) > 0 ? 'DWG_SOLID_MODEL' : 'DWG_NO_GEOMETRY');
      }
      const t = translate(mapped);
      const err = new Error(t.zh); err.raw = t.raw; err.translated = true;
      throw err;
    }
  }

  // glTF/GLB：主线程解析（仅几何）
  if (format === 'gltf' || format === 'glb') {
    try {
      const tRead = Date.now();
      const buf = await readFileBuffer(savedPath);
      const readMs = Date.now() - tRead;
      const tParse = Date.now();
      const gl = parseGLTF(buf, name);
      gl.timings = { readMs, parseMs: Date.now() - tParse };
      gl.metadata = { sourceFile: name, fileSize: size, parseDuration: Date.now() - t0, format: format === 'glb' ? 'GLB' : 'glTF' };
      // gltf-parser 是纯几何解析器，边/面显式置空；这里从网格派生补上，
      // 与 STL 走同一条数据契约（渲染层/拾取层不区分来源）。
      const topo = deriveMeshTopology(gl.mesh);
      gl.edges = topo.edges;
      gl.faces = topo.faces;
      gl.edgePoints = topo.edgePoints;
      gl.edgeGroups = topo.edgeGroups;
      gl.measures.edgeCount = topo.edges.length;
      gl.topologyStats = topo.stats;
      return gl;
    } catch (e) {
      const t = translate(e);
      const err = new Error(t.zh); err.raw = t.raw; err.translated = true;
      throw err;
    }
  }

  // STEP/BREP：读字节流 + 纯 JS 宽松 UTF-8 解码后传给 Worker。
  // 不用 readFile(encoding:'utf8')：iOS 真机原生解码遇 GBK 等非法 UTF-8 字节
  // 可能返回空串/截断 → OCCT 报「文件损坏」（Android/DevTools 宽松解码故正常）。
  const tRead = Date.now();
  let text = await readStepText(savedPath);
  const readMs = Date.now() - tRead;
  const method = format === 'brep' ? 'fromBREP' : 'importStep';
  // 进 Worker 前的廉价预判（护栏 R2）：当前阈值未标定，故只报告不拦截。
  // 结果随 metadata 上报，供日志/诊断与后续标定使用。
  const budget = budgetMod.evaluate(text, size);
  if (!bridge.isReady()) {
    await bridge.ensureReady();
  }
  let res;
  const tParse = Date.now();
  try {
    res = await bridge.parse({ fileName: name, method, text, profile });
  } catch (e) {
    const t = translate(e);
    const err = new Error(t.zh); err.raw = t.raw; err.translated = true;
    throw err;
  }
  const parseMs = Date.now() - tParse;
  // 输入文本（大模型可达数 MB）已交给 Worker，主线程引用到此结束
  text = null;
  // worker 结果字段：mesh/edges/edgePoints/edgeGroups/bbox/measures/metadata
  normalizeResult(res);
  res.metadata = res.metadata || {};
  res.metadata.sourceFile = name;
  res.metadata.fileSize = size;
  res.metadata.format = format === 'brep' ? 'BREP' : 'STEP';
  // lite 标记兜底：Worker 未回传时以入参为准（viewer 据此关闭边/面拾取入口）
  if (res.metadata.lite == null) res.metadata.lite = profile === 'lite';
  res.metadata.estimated = budget.estimated;
  res.timings = { readMs, parseMs };
  return res;
}

module.exports = { loadModel, normalizeResult };
