const fs = require('fs');
const m = new WebAssembly.Module(fs.readFileSync(process.argv[2]));
const modules = {};
for (const i of WebAssembly.Module.imports(m)) {
  modules[`${i.module}.${i.kind}`] = (modules[`${i.module}.${i.kind}`] || 0) + 1;
}
console.log('import modules/kinds:', JSON.stringify(modules, null, 2));
console.log('import names:', JSON.stringify(WebAssembly.Module.imports(m).map((i) => `${i.module}.${i.name}`)));
console.log('exports:', JSON.stringify(WebAssembly.Module.exports(m).map((e) => e.name)));
