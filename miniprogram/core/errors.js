// errors.js — 把 OCCT/Emscripten/平台异常翻译为中文用户可读信息。
// 不直接暴露英文内部异常给用户（AGENTS.md §4）。

const PHRASES = [
  { re: /Invalid shape ID/i, zh: '几何对象已失效（可能已被释放）' },
  { re: /tessellate[: ]*meshing failed/i, zh: '曲面网格化失败：模型可能包含非流形几何' },
  { re: /step.*read|reader|StepData|StepFile/i, zh: 'STEP 文件解析失败：文件损坏或非标准 STEP' },
  { re: /BRep|fromBREP/i, zh: 'BREP 文件解析失败：文件损坏或非标准 BREP' },
  { re: /out of memory|memory|OOM|allocation/i, zh: '内存不足，模型过大或设备内存受限' },
  { re: /missing import (function|global)/i, zh: 'WASM 组件缺失（分包未就绪），请重试或重装小程序' },
  { re: /TextDecoder is not defined/i, zh: '运行环境缺少 TextDecoder（构建配置错误）' },
  { re: /instantiat|compile|LinkError|TypeError/i, zh: '3D 内核初始化失败' },
  { re: /aborted|runtime_error|std::exception/i, zh: '内核运行时异常' },
];

function decodeRaw(e) {
  if (e == null) return '';
  if (typeof e === 'string') return e;
  if (e.message) return (e.name ? e.name + ': ' : '') + e.message;
  try { return JSON.stringify(e); } catch (_) { return String(e); }
}

// 把内部异常归约为 {zh, raw} 供 UI 展示 zh、日志记 raw
function translate(e) {
  const raw = decodeRaw(e);
  // 解析器错误码精确匹配
  for (const code in CODES) {
    if (raw.indexOf(code) >= 0) return { zh: CODES[code], raw };
  }
  for (const p of PHRASES) {
    if (p.re.test(raw)) return { zh: p.zh, raw };
  }
  if (/STEP|step/i.test(raw) && /fail|error/i.test(raw)) return { zh: 'STEP 文件解析失败', raw };
  if (/timeout|超时|既不回调/i.test(raw)) return { zh: '文件读取超时，请重试', raw };
  return { zh: '处理模型时出错，请重试或更换文件', raw };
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

// 解析器内部错误码 → 中文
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
};

module.exports = { translate, decodeRaw, unsupportedFormat };
