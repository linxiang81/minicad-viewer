// smoke-trim.mjs — 验证裁剪版 glue 的 instantiateWasm 钩子契约（Phase E 前置）
// 用 Node 标准 WebAssembly 模拟小程序侧行为：不走 glue 自带加载路径，
// 而是像 miniprogram 一样传入 instantiateWasm 钩子完成实例化，然后跑一个完整解析闭环。
// 用法: node smoke-trim.mjs [--dist ../occt-trim/dist-trim]
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
function argOf(name, dflt) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : dflt;
}
const distDir = resolve(here, argOf('--dist', '../occt-trim/dist-trim'));
const assetsDir = resolve(here, '../miniprogram/assets');

const gluePath = resolve(distDir, 'occt-wasm.js');
const wasmPath = resolve(distDir, 'occt-wasm.wasm');

// 以钩子方式实例化（模拟 miniprogram 的 WXWebAssembly 路径式实例化）
const wasmBytes = readFileSync(wasmPath);
let hookCalled = 0;
let importKeysSeen = null;

const instantiateWasm = (imports, successCallback) => {
  hookCalled++;
  importKeysSeen = Object.keys(imports);
  console.log('instantiateWasm 钩子被调用；imports.env keys:', importKeysSeen.length);
  WebAssembly.instantiate(wasmBytes, imports).then((res) => {
    successCallback(res.instance, res.module);
  });
  return {};
};

const src = readFileSync(gluePath, 'utf8');
let factory;
if (/export\s+default/.test(src)) {
  const mod = await import(pathToFileURL(gluePath).href);
  factory = mod.default || mod.createOcctWasm || mod;
} else {
  factory = require(gluePath);
}

const t0 = Date.now();
const Module = await factory({ instantiateWasm });
const instantiateMs = Date.now() - t0;
console.log('实例化 OK（钩子调用 ' + hookCalled + ' 次，' + instantiateMs + 'ms）');

// 解析闭环：box.step 全链路（与 golden 协议一致）
const kernel = new Module.OcctKernel();
const data = readFileSync(resolve(assetsDir, 'box.step.json'), 'utf8');
const id = kernel.importStep(data);
const vol = kernel.getVolume(id);
const area = kernel.getSurfaceArea(id);
const edges = kernel.getSubShapes(id, 'edge');
const mesh = kernel.tessellate(id, 0.1, 0.5);
console.log('box.step: volume=' + vol, 'area=' + area, 'edges=' + edges.size(), 'tris=' + mesh.indexCount / 3);

const pass =
  hookCalled === 1 &&
  Math.abs(vol - 6000) < 1e-9 &&
  Math.abs(area - 2200) < 1e-9 &&
  edges.size() === 12 &&
  mesh.indexCount / 3 === 12;
console.log(pass ? 'SMOKE_TRIM_PASS' : 'SMOKE_TRIM_FAIL');
if (!pass) process.exit(1);
