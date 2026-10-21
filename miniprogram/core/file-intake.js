// file-intake.js — 文件接收 / 类型路由 / 本地持久化（F1.1–F1.7）。
// 约束：Worker 内无 wx API；FileSystemManager 只认 .json/.wasm 后缀（约束 #4），
// 且真机 readFile 可能不回调（约束 #5）→ 读取带超时兜底。

const FSM = () => wx.getFileSystemManager();
const USER_DIR = () => wx.env.USER_DATA_PATH;

// 扩展名 → 解析方法（worker 侧）/ 本地解析
function detectFormat(name) {
  const n = (name || '').toLowerCase();
  if (n.endsWith('.step') || n.endsWith('.stp')) return 'step';
  if (n.endsWith('.brep')) return 'brep';
  if (n.endsWith('.stl')) return 'stl';
  if (n.endsWith('.dxf')) return 'dxf';
  if (n.endsWith('.dwg')) return 'dwg';
  if (n.endsWith('.gltf')) return 'gltf';
  if (n.endsWith('.glb')) return 'glb';
  return null;
}

// chooseMessageFile 包裹（F1.3）
function pickFile() {
  return new Promise((resolve, reject) => {
    wx.chooseMessageFile({
      count: 1,
      type: 'file',
      // extension 过滤无忽略大小写选项，各端按字面精确匹配（Android/PC 实测）
      // → 小写/全大写/首字母大写三种变体都列出，否则 .STEP / .Step 选不到
      extension: [
        'step', 'stp', 'stl', 'brep', 'dxf', 'dwg', 'gltf', 'glb',
        'STEP', 'STP', 'STL', 'BREP', 'DXF', 'DWG', 'GLTF', 'GLB',
        'Step', 'Stp', 'Stl', 'Brep', 'Dxf', 'Dwg', 'Gltf', 'Glb',
      ],
      success: (res) => {
        const f = res.tempFiles && res.tempFiles[0];
        if (!f) return reject(new Error('未选择文件'));
        const fmt = detectFormat(f.name);
        if (!fmt) {
          const { unsupportedFormat } = require('./errors');
          return reject(new UnsupportedError(unsupportedFormat(f.name)));
        }
        resolve({ tempFilePath: f.path, name: f.name, size: f.size, format: fmt });
      },
      fail: (e) => reject(new Error('选择文件取消或失败：' + (e && e.errMsg))),
    });
  });
}

class UnsupportedError extends Error {
  constructor(msg) { super(msg); this.unsupported = true; }
}

// 安全文件名（约束 #4：持久化文件统一加 .json 后缀以便 readFile 放行）
function safeStoreName(name, format, ts) {
  const base = (name || 'model').replace(/[^A-Za-z0-9._-]/g, '_').slice(-60);
  return `${base}.${format}.${ts}.json`;
}

// 把临时文件落盘到 USER_DATA_PATH，返回 {savedPath, savedName}
function saveToUserData(tempFilePath, name, format) {
  const ts = Date.now();
  const savedName = safeStoreName(name, format, ts);
  const savedPath = `${USER_DIR()}/${savedName}`;
  return new Promise((resolve, reject) => {
    FSM().copyFile({
      srcPath: tempFilePath,
      destPath: savedPath,
      success: () => resolve({ savedPath, savedName }),
      fail: (e) => {
        // copyFile 失败则尝试 saveFile
        FSM().saveFile({
          tempFilePath,
          filePath: savedPath,
          success: (r) => resolve({ savedPath: r.savedFilePath || savedPath, savedName }),
          fail: (e2) => reject(new Error('保存文件失败：' + (e2 && e2.errMsg))),
        });
      },
    });
  });
}

// 读取本地文件为 ArrayBuffer，带超时兜底（约束 #5）
function readFileBuffer(filePath, timeoutMs) {
  timeoutMs = timeoutMs || 12000;
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      reject(new Error('读取文件超时：' + filePath));
    }, timeoutMs);
    try {
      FSM().readFile({
        filePath,
        success: (res) => {
          if (done) return; done = true; clearTimeout(timer);
          resolve(res.data);
        },
        fail: (e) => {
          if (done) return; done = true; clearTimeout(timer);
          reject(new Error('读取文件失败：' + (e && e.errMsg)));
        },
      });
    } catch (e) {
      if (done) return; done = true; clearTimeout(timer);
      reject(new Error('读取文件异常：' + (e && e.message)));
    }
  });
}

// 把一段字节直接落盘到 USER_DATA_PATH（用于 dev 示例走完整管线）
function writeBufferToUserData(buffer, name, format) {
  const ts = Date.now();
  const savedName = safeStoreName(name, format, ts);
  const savedPath = `${USER_DIR()}/${savedName}`;
  return new Promise((resolve, reject) => {
    try {
      FSM().writeFile({
        filePath: savedPath,
        data: buffer,
        encoding: 'binary',
        success: () => resolve({ savedPath, savedName }),
        fail: (e) => reject(new Error('写入文件失败：' + (e && e.errMsg))),
      });
    } catch (e) {
      reject(new Error('写入文件异常：' + (e && e.message)));
    }
  });
}

// ArrayBuffer → JS 字符串：优先 UTF-8，遇非法序列回退 GBK（常见于中文 CAD 导出）。
// 不用 readFile(encoding:'utf8')，避免 iOS 原生解码遇 GBK 字节返回空串或截断。
function bytesToText(buf) {
  const bytes = new Uint8Array(buf);
  // STEP 结构符号为 ASCII；严格 UTF-8 能保留合法文件原文，并区分真正的 GBK 字节流。
  let validUtf8 = true;
  for (let i = 0; i < bytes.length;) {
    const b = bytes[i];
    if (b < 0x80) { i++; continue; }
    let extra, min2 = 0x80, max2 = 0xbf;
    if (b >= 0xc2 && b <= 0xdf) extra = 1;
    else if (b >= 0xe0 && b <= 0xef) {
      extra = 2;
      if (b === 0xe0) min2 = 0xa0;
      else if (b === 0xed) max2 = 0x9f;
    } else if (b >= 0xf0 && b <= 0xf4) {
      extra = 3;
      if (b === 0xf0) min2 = 0x90;
      else if (b === 0xf4) max2 = 0x8f;
    } else { validUtf8 = false; break; }
    if (i + extra >= bytes.length || bytes[i + 1] < min2 || bytes[i + 1] > max2) { validUtf8 = false; break; }
    for (let k = 2; k <= extra; k++) {
      if (bytes[i + k] < 0x80 || bytes[i + k] > 0xbf) { validUtf8 = false; break; }
    }
    if (!validUtf8) break;
    i += extra + 1;
  }
  if (!validUtf8) {
    const map = require('./gbk-map');
    let decoded = '';
    for (let p = 0; p < bytes.length;) {
      const b = bytes[p];
      if (b < 0x80) { decoded += String.fromCharCode(b); p++; continue; }
      if (b >= 0x81 && b <= 0xfe && p + 1 < bytes.length) {
        const t = bytes[p + 1];
        const ti = t >= 0x40 && t <= 0x7e ? t - 0x40 : t >= 0x80 && t <= 0xfe ? t - 0x41 : -1;
        if (ti >= 0) {
          const cp = map.charCodeAt((b - 0x81) * 190 + ti);
          if (cp) { decoded += String.fromCharCode(cp); p += 2; continue; }
        }
      }
      decoded += '\\uFFFD'; p++;
    }
    return decoded;
  }
  const n = bytes.length;
  let s = '';
  let i = 0;
  while (i < n) {
    const b = bytes[i];
    if (b < 0x80) {
      // ASCII 快路径：整段直转（封顶 0x8000，避免 apply 参数溢栈）
      let j = i + 1;
      const cap = Math.min(n, i + 0x8000);
      while (j < cap && bytes[j] < 0x80) j++;
      s += String.fromCharCode.apply(null, bytes.subarray(i, j));
      i = j;
      continue;
    }
    let cp = -1, extra = 0, b2min = 0x80, b2max = 0xbf;
    // WHATWG 边界：E0/ED/F0/F4 特判首续字节，排除超长编码与代理区（其余首字节非法）
    if (b >= 0xc2 && b <= 0xdf) { cp = b & 0x1f; extra = 1; }
    else if (b >= 0xe0 && b <= 0xef) {
      cp = b & 0x0f; extra = 2;
      if (b === 0xe0) b2min = 0xa0;
      else if (b === 0xed) b2max = 0x9f;
    }
    else if (b >= 0xf0 && b <= 0xf4) {
      cp = b & 0x07; extra = 3;
      if (b === 0xf0) b2min = 0x90;
      else if (b === 0xf4) b2max = 0x8f;
    }
    if (cp < 0) {
      // 非法首字节（含孤立续字节）：1 个 FFFD，前进 1 字节
      s += '\uFFFD'; i += 1;
      continue;
    }
    let k = 1;
    while (k <= extra && i + k < n) {
      const b2 = bytes[i + k];
      const lo = k === 1 ? b2min : 0x80;
      const hi = k === 1 ? b2max : 0xbf;
      if (b2 < lo || b2 > hi) break;
      cp = (cp << 6) | (b2 & 0x3f);
      k++;
    }
    if (k <= extra) {
      // 序列中断（非法续字节或 EOF）：只消费已匹配部分，1 个 FFFD（同 WHATWG 重同步）
      i += k;
      s += '\uFFFD';
      continue;
    }
    i += extra + 1;
    // 边界已保证 cp 合法（无超长/代理区/越界），无需再校正
    if (cp >= 0x10000) {
      cp -= 0x10000;
      s += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    } else {
      s += String.fromCharCode(cp);
    }
  }
  return s;
}

// STEP/BREP 专用读法：**生产与诊断共用的唯一实现**。
// ⚠️ 这里**曾经**有一个 readFileText（readFile + encoding:'utf8'）并存于本文件，
// 生产路径早已改用字节 + 宽松解码，而诊断路径忘了跟着改 —— 结果 iOS 真机上
// GL13035.step 被读成 0 字节，诊断实验拿着空串去 importStep，报出
// `failed to read STEP data`：把「读文件失败」伪装成「解析失败」。
// 该函数已删除。**不要再引入 readFile + encoding:'utf8' 读 STEP/BREP**：
// iOS 真机的原生解码遇 GBK 等非法 UTF-8 字节会返回空串/截断，而 Android/DevTools
// 的宽松解码正常 —— 同一文件两端行为不同，症状还推迟到 OCCT 层才显现。
// 现在读字节 + 宽松 UTF-8 解码（bytesToText），空结果当场抛 STEP_READ_EMPTY。
function readStepText(filePath, timeoutMs) {
  return readFileBuffer(filePath, timeoutMs).then((buf) => {
    const text = bytesToText(buf);
    if (!text || !text.length) {
      throw new Error('STEP_READ_EMPTY: 文件内容为空或读取异常（读出 0 字节）');
    }
    return text;
  });
}

// 从**开发者工具可见的本地绝对路径**复制文件到 USER_DATA_PATH（dev only）。
//
// 为什么要有它：选边质量必须在真实装配体上量（T1.stp：2.7MB / 137 面 / 379 边），
// 而 2.7MB 内嵌进 assets/samples.js 会把主包顶爆（≤2MB，AGENTS R3），
// 所以走「桌面文件 → USER_DATA_PATH」这条路。落盘后与「聊天转发文件」同一条生产路径。
//
// ⚠️ copyFile 在跨盘符 / 部分沙箱下会失败，故必须 fallback 到 readFile+writeFile，
//    否则这个入口在某些机器上会「有时能开有时不能」，而症状与文件损坏同形。
// ⚠️ 真机上不存在桌面路径，调用方必须挂在 isDebug() 之下（AGENTS §4）。
function copyLocalToUserData(srcPath, name, format, timeoutMs) {
  timeoutMs = timeoutMs || 20000;
  const ts = Date.now();
  const savedName = safeStoreName(name, format, ts);
  const savedPath = `${USER_DIR()}/${savedName}`;
  return new Promise((resolve, reject) => {
    const done = (fn, arg) => { try { fn(arg); } catch (e) { /* ignore */ } };
    // 1) 直接复制（最快，2.7MB 也不进 JS 堆）
    try {
      FSM().copyFile({
        srcPath, destPath: savedPath,
        success: () => {
          // copyFile 不给大小，补一次 stat 让调用方能显示尺寸
          try {
            FSM().stat({
              path: savedPath,
              success: (r) => resolve({ savedPath, savedName, size: (r && r.stats && r.stats.size) || 0 }),
              fail: () => resolve({ savedPath, savedName, size: 0 }),
            });
          } catch (e) { resolve({ savedPath, savedName, size: 0 }); }
        },
        fail: () => fallback(),
      });
    } catch (e) { fallback(); }

    // 2) 兜底：读进内存再写（大文件会吃内存，仅在 copyFile 不可用时走）
    function fallback() {
      done(() => {
        readFileBuffer(srcPath, timeoutMs).then((buf) => {
          FSM().writeFile({
            filePath: savedPath, data: buf, encoding: 'binary',
            success: () => resolve({ savedPath, savedName, size: buf.byteLength }),
            fail: (e) => reject(new Error('写入文件失败：' + ((e && e.errMsg) || 'copyFile 与 readFile 都不可用'))),
          });
        }, (e) => reject(e));
      });
    }
  });
}

module.exports = { pickFile, saveToUserData, writeBufferToUserData, copyLocalToUserData, readFileBuffer, readStepText, bytesToText, detectFormat, UnsupportedError };
