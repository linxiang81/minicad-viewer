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

// 读取本地文件为 UTF-8 文本（STEP/BREP 为 ASCII），带超时兜底（约束 #5）。
// 与 POC 一致：直接把字符串交给 worker，避免依赖 ArrayBuffer 跨线程 transfer。
function readFileText(filePath, timeoutMs) {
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
        encoding: 'utf8',
        success: (res) => {
          if (done) return; done = true; clearTimeout(timer);
          resolve(typeof res.data === 'string' ? res.data : '');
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

module.exports = { pickFile, saveToUserData, writeBufferToUserData, readFileBuffer, readFileText, detectFormat, UnsupportedError };
