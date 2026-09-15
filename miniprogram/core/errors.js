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
  const m = lower.match(/\.(dwg|dxf|iges|igs|obj|f3d|sldprt|ipt|x_t|x_b|step|stp|stl|brep)$/);
  const ext = m ? m[1] : '';
  if (ext === 'dwg') return 'DWG 为 AutoCAD 二进制格式，暂不支持。建议导出为 DXF/STEP 后查看。';
  if (ext === 'iges' || ext === 'igs') return 'IGES 暂不支持，建议导出为 STEP。';
  if (ext === 'obj') return 'OBJ 暂不支持，建议导出为 STL/STEP。';
  if (ext === 'dxf') return 'DXF 2D 查看器将在后续版本支持。';
  return '该格式暂不支持，建议导出为 STEP/STL/BREP 后查看。';
}

module.exports = { translate, decodeRaw, unsupportedFormat };
