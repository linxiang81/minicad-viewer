// 公共：环境信息采集 + 结果信封 + 数值比较工具
function envInfo() {
  const info = {};
  try {
    const sys = wx.getSystemInfoSync();
    info.platform = sys.platform; // devtools | android | ios
    info.system = sys.system;
    info.SDKVersion = sys.SDKVersion;
    info.version = sys.version; // 微信版本
    info.model = sys.model;
    info.benchmarkLevel = sys.benchmarkLevel;
  } catch (e) {
    info.error = String(e);
  }
  try {
    const ai = wx.getAccountInfoSync();
    info.miniProgram = {
      appId: ai.miniProgram && ai.miniProgram.appId,
      envVersion: ai.miniProgram && ai.miniProgram.envVersion, // develop/trial/release
    };
  } catch (e) {
    info.accountError = String(e);
  }
  info.hasWXWebAssembly = typeof WXWebAssembly !== 'undefined';
  info.hasWebAssembly = typeof WebAssembly !== 'undefined';
  info.hasTag = !!(typeof WXWebAssembly !== 'undefined' && WXWebAssembly.Tag);
  return info;
}

function envelope(kind) {
  const app = getApp();
  return {
    schema: 'minicad-poc-v1',
    kind,
    env: envInfo(),
    startedAt: new Date().toISOString(),
    memoryWarnings: app && app.globalData ? app.globalData.memoryWarnings.length : 0,
    results: [],
  };
}

function fmtBytes(n) {
  if (n == null) return 'null';
  if (n < 1024) return n + 'B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + 'KB';
  return (n / 1024 / 1024).toFixed(2) + 'MB';
}

// 相对误差（分母取 max(|golden|, |value|, 1e-12)）；数组逐元素取最大
function relErr(a, b) {
  const d = Math.abs(a - b);
  const m = Math.max(Math.abs(a), Math.abs(b), 1e-12);
  return d / m;
}

function maxRelErrArr(arr, golden) {
  if (!golden || arr.length !== golden.length) return Infinity;
  let e = 0;
  for (let i = 0; i < arr.length; i++) e = Math.max(e, relErr(arr[i], golden[i]));
  return e;
}

function round(x, digits) {
  const d = digits == null ? 6 : digits;
  if (typeof x !== 'number' || !isFinite(x)) return x;
  const f = Math.pow(10, d);
  return Math.round(x * f) / f;
}

function copyResult(obj) {
  wx.setClipboardData({
    data: JSON.stringify(obj),
    success() {
      wx.showToast({ title: '已复制结果 JSON', icon: 'success' });
    },
  });
}

module.exports = {
  envInfo,
  envelope,
  fmtBytes,
  relErr,
  maxRelErrArr,
  round,
  copyResult,
};
