/*
 * Spike driver: run the LibreDWG wasm DWG -> ASCII DXF conversion in Node and
 * (optionally) validate the result with the product's own parseDXF.
 *
 * usage: node convert-node.cjs <glueDir> <in.dwg> <out.dxf> [versionIndex]
 *   versionIndex: 0=r12 1=r14 2=r2000 3=r2004 4=r2007 5=r2010 6=r2013 7=r2018
 *                 (default 2=r2000, negative = keep source version)
 *
 * This is a build/verification tool for stage A; it is NOT shipped in the
 * mini program. LibreDWG is GPL-3.0-or-later.
 */
const fs = require('fs');
const path = require('path');

async function main() {
  const argv = process.argv.slice(2);
  const quiet = argv.includes('--quiet');
  const [glueDir, inPath, outPath, verArg] = argv.filter((a) => a !== '--quiet');
  if (!glueDir || !inPath || !outPath) {
    console.error('usage: node convert-node.cjs <glueDir> <in.dwg> <out.dxf> [versionIndex] [--quiet]');
    process.exit(2);
  }
  const versionIndex = verArg === undefined ? 2 : parseInt(verArg, 10);

  const factory = require(path.join(glueDir, 'libredwg.js'));
  const Module = await factory();

  const input = fs.readFileSync(inPath);
  const ptr = Module._malloc(input.length);
  Module.HEAPU8.set(input, ptr);
  const ver = Module._dwg_version_code(versionIndex);

  const t0 = Date.now();
  let rc;
  let errMsg = '';
  try {
    rc = Module._dwg_to_dxf(ptr, input.length, ver);
    if (rc !== 0) errMsg = Module.UTF8ToString(Module._dwg_last_error());
  } catch (e) {
    rc = -99;
    errMsg = String(e && e.message ? e.message : e);
  }
  const ms = Date.now() - t0;
  Module._free(ptr);

  if (rc !== 0) {
    const rec = { ok: false, rc, error: errMsg, convertMs: ms, inBytes: input.length };
    console.log(quiet ? JSON.stringify(rec) : JSON.stringify(rec, null, 2));
    process.exit(1);
  }

  const outPtr = Module._dwg_out_ptr();
  const outLen = Module._dwg_out_len();
  const dxf = Buffer.from(Module.HEAPU8.subarray(outPtr, outPtr + outLen));
  Module._dwg_out_free();
  fs.writeFileSync(outPath, dxf);

  const head = dxf.subarray(0, 40).toString('latin1');
  let parsed = null;
  try {
    const { parseDXF } = require(path.join(__dirname, '..', '..', 'miniprogram', 'core', 'dxf-parser.js'));
    const d = parseDXF(dxf);
    parsed = {
      entities: d.entities.length,
      segments: d.segments.length / 6,
      layers: d.layers.length,
      length: Math.round(d.measures.length),
      bbox: d.bbox,
    };
  } catch (e) {
    parsed = { parseError: String(e && e.message ? e.message : e) };
  }

  const rec = {
    ok: true,
    inBytes: input.length,
    outBytes: dxf.length,
    convertMs: ms,
    dxfHead: head.replace(/\r?\n/g, '|'),
    parsed,
  };
  console.log(quiet ? JSON.stringify(rec) : JSON.stringify(rec, null, 2));
}

main().catch((e) => {
  console.error('driver failed:', e);
  process.exit(1);
});
