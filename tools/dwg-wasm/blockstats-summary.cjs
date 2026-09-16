const fs = require('fs');

const lines = fs.readFileSync(process.argv[2], 'utf8').split(/\r?\n/);
const rows = [];
for (const line of lines) {
  const m = line.match(/^(.*?)\tms=(-?\d+)\tins=(\d+)\(ins_owned=(\d+)\)\tdim=(\d+)\(dim_owned=(\d+)\)\tblocks=(\d+)\(blk_owned=(\d+)\)/);
  if (!m) continue;
  const [, file, ms, ins, insOwned, dim, dimOwned, blocks, blkOwned] = m;
  rows.push({
    file: file.replace(/^.*test-data[\\/]/, ''),
    ms: +ms,
    ins: +ins,
    insOwned: +insOwned,
    dim: +dim,
    dimOwned: +dimOwned,
    blocks: +blocks,
    blkOwned: +blkOwned,
  });
}

function medianxs(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

const withBlocks = rows.filter((r) => r.ins > 0 || r.dim > 0);
const noBlocks = rows.filter((r) => r.ins === 0 && r.dim === 0);
const ratios = rows.filter((r) => r.ms > 0).map((r) => (r.insOwned + r.dimOwned) / r.ms);
const grew = rows.filter((r) => r.insOwned + r.dimOwned > r.ms);

console.log('files', rows.length);
console.log('files_with_insert_or_dimension', withBlocks.length);
console.log('files_without_block_refs (B-native has no gain)', noBlocks.length);
console.log('files_where_block_geometry_exceeds_model_space', grew.length);
console.log('ratio median', medianxs(ratios));
const sorted = [...ratios].sort((a, b) => a - b);
const q = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
console.log('ratio p25/p50/p75/p90', q(0.25), q(0.5), q(0.75), q(0.9));
console.log('ratio >2 files', ratios.filter((r) => r > 2).length);
console.log('\ntop 10 by hidden geometry');
for (const r of [...rows].sort((a, b) => b.insOwned + b.dimOwned - (a.insOwned + a.dimOwned)).slice(0, 10)) {
  console.log(
    `  ${r.file}  ms=${r.ms} ins=${r.ins}/${r.insOwned} dim=${r.dim}/${r.dimOwned} blocks=${r.blocks}/${r.blkOwned}`
  );
}
console.log('\nno-block files (first 12)');
for (const r of noBlocks.slice(0, 12)) console.log(`  ${r.file}  ms=${r.ms}`);
