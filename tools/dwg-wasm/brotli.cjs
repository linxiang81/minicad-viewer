/*
 * brotli.cjs — compress a file with brotli (quality 11) for the mini program
 * subpackages, and verify the result decompresses to the exact input.
 *
 * usage: node brotli.cjs <in> <out>
 */
const fs = require('fs');
const zlib = require('zlib');

const [inPath, outPath] = process.argv.slice(2);
if (!inPath || !outPath) {
  console.error('usage: node brotli.cjs <in> <out>');
  process.exit(2);
}
const raw = fs.readFileSync(inPath);
const br = zlib.brotliCompressSync(raw, {
  params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
});
const back = zlib.brotliDecompressSync(br);
if (!back.equals(raw)) {
  console.error('brotli round-trip mismatch for ' + inPath);
  process.exit(1);
}
fs.writeFileSync(outPath, br);
console.log(
  `${outPath}  raw ${raw.length} B → br ${br.length} B (${(br.length / 1024).toFixed(1)} KB, ${(
    raw.length / br.length
  ).toFixed(2)}x)`
);
