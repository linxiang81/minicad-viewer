const fs = require('fs');
WebAssembly.instantiate(fs.readFileSync('tailcall.wasm')).then((r) => {
  const f = r.instance.exports.probe;
  for (const d of [100, 1000, 5000, 20000, 65535, 1000000]) {
    try {
      console.log(d, '=>', f(d));
    } catch (e) {
      console.log(d, 'ERR', e.message);
      break;
    }
  }
});
