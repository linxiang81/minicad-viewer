// 独立验证脚本：从当前目录读 <name>.wasm，按探针语义断言（Node 侧行为参考）
const p = process.argv[2] || 'tailcall';
const fs = require('fs');
(async () => {
  const bytes = fs.readFileSync(p + '.wasm');
  let first;
  try {
    first = await WebAssembly.instantiate(bytes, {});
  } catch (e1) {
    if (p === 'exceptions' && typeof WebAssembly.Tag === 'function') {
      first = await WebAssembly.instantiate(bytes, { env: { __cpp_exception: new WebAssembly.Tag({ parameters: ['i32'] }) } });
    } else {
      throw e1;
    }
  }
  const inst = first.instance || first;
  const fn = inst.exports.probe || inst.exports._probe;
  if (p === 'tailcall') {
    const v = fn(65535);
    console.log('result:', v, v === 2147450880 ? 'PASS' : 'BAD');
  } else if (p === 'simd') {
    const v = fn(10);
    console.log('result:', v, v === 50 ? 'PASS' : 'BAD');
  } else if (p === 'mutableglobals') {
    inst.exports.set(9);
    console.log(inst.exports.g.value === 9 && inst.exports.get() === 9 ? 'PASS' : 'BAD');
  } else if (p === 'i64bigint') {
    const v = fn();
    console.log(typeof v === 'bigint' && v === 42n ? 'PASS' : 'BAD: ' + typeof v + ':' + v);
  } else {
    const v = fn();
    const expect = { exceptions: 42, bulkmem: 10944 }[p];
    console.log('result:', v, v === expect ? 'PASS' : 'BAD');
  }
})().catch((e) => console.log('SKIP/FAIL:', String((e && e.message) || e).slice(0, 160)));
