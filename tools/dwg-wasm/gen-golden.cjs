/*
 * gen-golden.cjs — turn a LibreDWG-produced DXF into the golden summary that
 * tools/dwg-node-test.cjs compares the wasm conversion against.
 *
 * usage: node gen-golden.cjs <dxf> <out.json>
 */
const fs = require('fs');
const path = require('path');

const [dxfPath, outPath] = process.argv.slice(2);
if (!dxfPath || !outPath) {
  console.error('usage: node gen-golden.cjs <dxf> <out.json>');
  process.exit(2);
}
const { parseDXF } = require(path.join(__dirname, '..', '..', 'miniprogram', 'core', 'dxf-parser.js'));
const d = parseDXF(fs.readFileSync(dxfPath));

const round = (v) => (typeof v === 'number' ? Number(v.toPrecision(15)) : v);
const golden = {
  source: path.basename(dxfPath),
  entities: d.entities.length,
  entityTypes: d.entities.map((e) => e.type).sort(),
  layers: [...d.layers].sort(),
  segments: d.segments.length / 6,
  length: round(d.measures.length),
  bbox: { min: d.bbox.min.map(round), max: d.bbox.max.map(round) },
};
fs.writeFileSync(outPath, JSON.stringify(golden, null, 2) + '\n');
console.log(JSON.stringify(golden));
