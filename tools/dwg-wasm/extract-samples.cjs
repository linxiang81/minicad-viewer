const fs = require('fs');
const path = require('path');

const outDir = process.argv[2];
if (!outDir) {
  console.error('usage: node extract-samples.cjs <outDir>');
  process.exit(2);
}
const samples = require(path.join(__dirname, '..', '..', 'miniprogram', 'assets', 'samples.js'));
fs.mkdirSync(outDir, { recursive: true });
let n = 0;
for (const [name, v] of Object.entries(samples)) {
  if (v.text) {
    fs.writeFileSync(path.join(outDir, name), v.text);
    n++;
  } else if (v.b64) {
    fs.writeFileSync(path.join(outDir, name), Buffer.from(v.b64, 'base64'));
    n++;
  }
}
console.log('extracted', n, 'samples to', outDir);
