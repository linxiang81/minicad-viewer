// errors.js — 把 OCCT/Emscripten/平台异常翻译为中文用户可读信息。
// 不直接暴露英文内部异常给用户（AGENTS.md §4）。
// 关键：内存越界（wasm trap）与分配失败（OOM）必须区分，不能把 /memory/ 一律当成 OOM。

const CODES = {
  STEP_READ_EMPTY: '文件内容为空或读取失败，请重新发送/选择文件后重试',
  DXF_BINARY_UNSUPPORTED: '暂不支持二进制 DXF，请另存为 ASCII DXF 后重试',
  DXF_NO_GEOMETRY: 'DXF 中没有可显示的几何实体（LINE/CIRCLE/ARC/POLYLINE 等）',
  GLTF_BAD_MAGIC: '不是有效的 GLB 文件',
  GLTF_BAD_JSON: 'glTF 文件损坏或不是有效的 glTF 2.0',
  GLTF_NO_JSON: 'GLB 中缺少 JSON 段',
  GLTF_NO_GEOMETRY: 'glTF 中没有可显示的网格几何',
  GLTF_EXTERNAL_UNSUPPORTED: '该 glTF 引用了外部 .bin/贴图文件，请改用自包含的 .glb 或内嵌数据的 .gltf',
  // DWG（LibreDWG 转换）错误码。前缀 DWG_ 与既有码无子串重叠，避免误匹配。
  DWG_EMPTY_INPUT: '文件内容为空或不可读',
  DWG_READ_FAILED: '该 DWG 无法解析：文件可能已损坏、版本不受支持，或包含读取被跳过的对象',
  DWG_CONVERT_FAILED: 'DWG 转换失败：图纸结构异常，建议在 CAD 中另存为 DXF 后重试',
  DWG_CONVERT_TIMEOUT: 'DWG 转换超时：图纸过大或过于复杂，建议先在 CAD 中处理',
  DWG_OUTPUT_TOO_LARGE: 'DWG 转换结果过大，无法在本机渲染，建议先在 CAD 中拆分或另存为 DXF',
  DWG_TOO_LARGE: 'DWG 文件过大（超过 24MB），建议先在 CAD 中处理',
  DWG_NO_GEOMETRY: '图纸中没有可显示的几何图形（当前支持直线/圆弧/多段线等线框几何，不含块、文字与标注）',
  // 3D 实体（ACIS 3DSOLID/REGION/BODY）图纸：无 ACIS 内核，只能提示导出 STEP/STL
  DWG_SOLID_MODEL: '该图纸为3D实体模型，当前支持不完整，建议预先导出STEP/STL格式',
  // 我们主动中止（分平台超时先于系统杀进程触发）。与「处理失败」必须一眼可分：
  // 前者是「这台机器/这个模型太慢，换个办法」，后者是「文件或内核有问题」。
  // ⚠️ 2026-11-09：删掉「改用安卓设备打开」—— 两端解析预算已同为 90s（iOS 已对齐 Android），
  //    且 §1.30 之后 iOS（实验 Worker）算力已不比 Android 慢，换机不再能换来更多时间。
  PARSE_BUDGET_EXCEEDED: '已主动中止：在这台设备上打开该模型耗时过长（建议换用体积更小的模型，或先用 STL 等轻量格式查看）',
  // iOS 实验 Worker 被系统回收（§1.28 开启 useExperimentalWorker 后官方明确说明的机制）。
  // 与「处理失败」「已主动中止」都必须一眼可分：这是**设备内存不够**，
  // 用户的正确动作是「关掉小程序重开 / 换小模型」，不是「重试」也不是「换安卓」。
  WORKER_KILLED: '设备运行内存不足，3D 内核已被系统回收（请关闭小程序后重新打开，或换用体积更小的模型）',
};

// ── 分类规则（顺序敏感）──
// wasm 内存越界/trap 必须排在 OOM 之前：其文本含 "memory"，否则会被误报为内存不足。
const RULES = [
  { category: 'cancelled', re: /cancel|abort by user|用户取消|已取消/i, zh: null },
  {
    category: 'wasm_bounds',
    re: /memory access out of bounds|out[-\s]of[-\s]bounds|RuntimeError:\s*memory|unreachable executed|table index is out of bounds/i,
    zh: '内核内存访问越界，模型或几何数据异常',
  },
  {
    category: 'oom',
    re: /out of memory|\bOOM\b|Cannot enlarge memory|abort\(OOM\)|failed to allocate|allocation failed|std::bad_alloc|Array buffer allocation failed|Invalid array length/i,
    zh: '内存不足，模型过大或设备内存受限',
  },
  { category: 'timeout', re: /timeout|超时|既不回调/i, zh: '处理超时，请重试或更换更小的模型' },
  { category: 'missing_import', re: /missing import (function|global)/i, zh: 'WASM 组件缺失（分包未就绪），请重试或重装小程序' },
  { category: 'textdecoder', re: /TextDecoder is not defined/i, zh: '运行环境缺少 TextDecoder（构建配置错误）' },
  { category: 'parse', re: /step.*read|reader|StepData|StepFile/i, zh: 'STEP 文件解析失败：文件损坏或非标准 STEP' },
  { category: 'parse', re: /BRep|fromBREP/i, zh: 'BREP 文件解析失败：文件损坏或非标准 BREP' },
  { category: 'tessellate', re: /tessellate[: ]*meshing failed/i, zh: '曲面网格化失败：模型可能包含非流形几何' },
  { category: 'stale_shape', re: /Invalid shape ID/i, zh: '几何对象已失效（可能已被释放）' },
  { category: 'init', re: /instantiat|compile|LinkError|TypeError/i, zh: '3D 内核初始化失败' },
  { category: 'runtime', re: /aborted|runtime_error|std::exception/i, zh: '内核运行时异常' },
];

function decodeRaw(e) {
  if (e == null) return '';
  if (typeof e === 'string') return e;
  if (e.message) return (e.name ? e.name + ': ' : '') + e.message;
  try { return JSON.stringify(e); } catch (_) { return String(e); }
}

// 归约为 { category, zh, raw }：zh 供 UI，raw 供日志/诊断。
// category 供调用方决定是提示还是静默（如用户取消）。
function classify(e) {
  const raw = decodeRaw(e);
  for (const code in CODES) {
    if (raw.indexOf(code) >= 0) return { category: 'parse', zh: CODES[code], raw };
  }
  for (const r of RULES) {
    if (r.re.test(raw)) return { category: r.category, zh: r.zh, raw };
  }
  if (/STEP|step/i.test(raw) && /fail|error/i.test(raw)) return { category: 'parse', zh: 'STEP 文件解析失败', raw };
  return { category: 'unknown', zh: '处理模型时出错，请重试或更换文件', raw };
}

// 兼容既有调用点：仅需中文提示时使用
function translate(e) {
  const c = classify(e);
  return { zh: c.zh || '处理模型时出错，请重试或更换文件', raw: c.raw };
}

// 文件类型不支持的友好引导（F1.6）
function unsupportedFormat(name) {
  const lower = (name || '').toLowerCase();
  const m = lower.match(/\.(dwg|dxf|iges|igs|obj|f3d|sldprt|ipt|x_t|x_b|step|stp|stl|brep|gltf|glb)$/);
  const ext = m ? m[1] : '';
  if (ext === 'dwg') return 'DWG 打开失败：可尝试在 CAD 中另存为 DXF/STEP 后重试。';
  if (ext === 'iges' || ext === 'igs') return 'IGES 暂不支持，建议导出为 STEP。';
  if (ext === 'obj') return 'OBJ 暂不支持，建议导出为 STL/glTF/STEP。';
  if (ext === 'dxf') return 'DXF 解析失败：暂不支持二进制 DXF，请另存为 ASCII DXF（R12 及以上）。';
  if (ext === 'gltf' || ext === 'glb') return 'glTF 解析失败：仅支持自包含文件（.glb 或内嵌数据的 .gltf），不支持引用外部 .bin/贴图。';
  return '该格式暂不支持，建议导出为 STEP/STL/BREP/DXF/glTF 后查看。';
}

module.exports = { translate, classify, decodeRaw, unsupportedFormat };
