// three-platform.js — three-platformize 的微信小程序平台适配器（精简版）。
// 仅提供 WebGLRenderer 在本产品（无贴图/无外部资源）运行所需的 globals，
// 不引第三方 EventTarget/XHR/Blob 全家桶；触摸由 viewer-render 自行处理。
// 约束 #2 兼容：自带 UTF-8 TextDecoder 兜底（真机主线程可能无此全局）。
const THREE = require('./lib/three.min.js');

// 极简 UTF-8 TextDecoder（decode only）。three 仅在加载文本资源时用到，这里兜底。
function makeTextDecoder() {
  function decode(input) {
    let bytes;
    if (input instanceof ArrayBuffer) bytes = new Uint8Array(input);
    else if (input && input.buffer instanceof ArrayBuffer) bytes = new Uint8Array(input.buffer);
    else bytes = new Uint8Array(0);
    let out = '', c, c2, c3, i = 0;
    while (i < bytes.length) {
      c = bytes[i++];
      if (c < 0x80) { out += String.fromCharCode(c); }
      else if (c < 0xE0) { c2 = bytes[i++]; out += String.fromCharCode(((c & 0x1F) << 6) | (c2 & 0x3F)); }
      else { c2 = bytes[i++]; c3 = bytes[i++]; out += String.fromCharCode(((c & 0x0F) << 12) | ((c2 & 0x3F) << 6) | (c3 & 0x3F)); }
    }
    return out;
  }
  function TextDecoder() {}
  TextDecoder.prototype.decode = decode;
  return TextDecoder;
}

function NoopURL() {}
NoopURL.prototype.createObjectURL = function () { return ''; };
NoopURL.prototype.revokeObjectURL = function () {};
function NoopDOMParser() {}
NoopDOMParser.prototype.parseFromString = function () { return { querySelector: () => null }; };

class WechatPlatform {
  constructor(canvas, width, height) {
    const sys = (() => { try { return wx.getSystemInfoSync(); } catch (e) { return { windowWidth: 375, windowHeight: 667, pixelRatio: 2 }; } })();
    this.canvas = canvas;
    this.canvasW = width || (canvas && canvas.width) || sys.windowWidth;
    this.canvasH = height || (canvas && canvas.height) || sys.windowHeight;
    const raf = (canvas && typeof canvas.requestAnimationFrame === 'function')
      ? canvas.requestAnimationFrame.bind(canvas)
      : (cb) => setTimeout(() => cb(Date.now()), 16);
    const caf = (canvas && typeof canvas.cancelAnimationFrame === 'function')
      ? canvas.cancelAnimationFrame.bind(canvas)
      : (id) => clearTimeout(id);
    this.window = {
      innerWidth: sys.windowWidth,
      innerHeight: sys.windowHeight,
      devicePixelRatio: sys.pixelRatio || 1,
      requestAnimationFrame: raf,
      cancelAnimationFrame: caf,
      URL: NoopURL,
      DOMParser: NoopDOMParser,
      TextDecoder: makeTextDecoder(),
    };
    this.document = {
      createElementNS: function (_ns, type) {
        if (type === 'canvas' && canvas) return canvas;
        return {};
      },
    };
    this.patchCanvas();
  }

  // 给 canvas 节点补 EventTarget（three 的 WebGLRenderer 会 addEventListener
  // 'webglcontextlost' 等）+ style/clientW/H 兜底。完整版 WechatPlatform 用
  // libs/EventTarget 做同样的事；这里最小实现即可（本产品不依赖触摸事件分发）。
  patchCanvas() {
    const c = this.canvas;
    if (!c) return;
    const handlers = {};
    try { c.addEventListener = function (type, fn) { (handlers[type] = handlers[type] || []).push(fn); return c; }; } catch (e) {}
    try { c.removeEventListener = function (type, fn) { if (handlers[type]) handlers[type] = handlers[type].filter((h) => h !== fn); return c; }; } catch (e) {}
    try { c.dispatchEvent = function (ev) { const hs = handlers[ev && ev.type] || []; for (const f of hs) { try { f(ev); } catch (e) {} } return true; }; } catch (e) {}
    try {
      Object.defineProperty(c, 'style', { get: () => ({ width: this.canvasW + 'px', height: this.canvasH + 'px' }), configurable: true });
    } catch (e) {}
    try { Object.defineProperty(c, 'clientWidth', { get: () => this.canvasW, configurable: true }); } catch (e) {}
    try { Object.defineProperty(c, 'clientHeight', { get: () => this.canvasH, configurable: true }); } catch (e) {}
    try { c.ownerDocument = this.document; } catch (e) {}
  }
  getGlobals() {
    return {
      atob: function (s) {
        try { const ab = wx.base64ToArrayBuffer(s); let r = ''; const b = new Uint8Array(ab); const C = 0x8000; for (let i = 0; i < b.length; i += C) r += String.fromCharCode.apply(null, b.subarray(i, Math.min(i + C, b.length))); return r; } catch (e) { return ''; }
      },
      Blob: undefined,
      window: this.window,
      document: this.document,
      XMLHttpRequest: undefined,
      OffscreenCanvas: undefined,
      HTMLCanvasElement: undefined,
      createImageBitmap: undefined,
    };
  }
  dispose() {
    if (this.canvas) { try { this.canvas.width = 0; this.canvas.height = 0; } catch (e) {} }
    this.canvas = null;
    this.window = null;
    this.document = null;
  }
}

// 注入平台 globals 到 three（必须在 new WebGLRenderer 之前调用）
function setupPlatform(canvas, width, height) {
  const platform = new WechatPlatform(canvas, width, height);
  THREE.PLATFORM.set(platform);
  return platform;
}

module.exports = { THREE, WechatPlatform, setupPlatform };
