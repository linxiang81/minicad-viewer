/*
 * Stage A/G3 analysis: for every DWG in the corpus, convert with LibreDWG wasm
 * (keep source version) and diff the entity types the DXF actually contains
 * against the entity types the product renderer (parseDXF) can draw. This
 * separates "converter lost the data" from "renderer does not support that
 * entity type yet".
 *
 * usage: node corpus-analyze.cjs <glueDir> <dwgRoot...> [--limit=N]
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SUPPORTED = new Set(['LINE', 'LWPOLYLINE', 'POLYLINE', 'VERTEX', 'CIRCLE', 'ARC', 'ELLIPSE', 'SPLINE', 'POINT', 'SOLID', '3DFACE']);

function walk(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.dwg$/i.test(e.name)) out.push(p);
  }
  return out;
}

function entityTypeHistogram(dxfText) {
  const lines = dxfText.split(/\r\n|\n|\r/);
  const hist = {};
  let inEntities = false;
  let pendingType = null;
  for (let i = 0; i + 1 < lines.length; i += 2) {
    const code = lines[i].trim();
    const val = lines[i + 1].trim();
    if (code === '0' && val === 'SECTION') {
      inEntities = (lines[i + 2] || '').trim() === '2' && (lines[i + 3] || '').trim() === 'ENTITIES';
      i += 2;
      continue;
    }
    if (!inEntities) continue;
    if (code === '0' && val === 'ENDSEC') break;
    if (code === '0') {
      if (pendingType) hist[pendingType] = (hist[pendingType] || 0) + 1;
      pendingType = val;
    }
  }
  if (pendingType) hist[pendingType] = (hist[pendingType] || 0) + 1;
  return hist;
}

async function main() {
  const args = process.argv.slice(2);
  const positional = args.filter((a) => !a.startsWith('--'));
  const opts = Object.fromEntries(
    args
      .filter((a) => a.startsWith('--'))
      .map((a) => {
        const [k, v] = a.replace(/^--/, '').split('=');
        return [k, v === undefined ? true : v];
      })
  );
  const [glueDir, ...roots] = positional;
  const limit = opts.limit ? parseInt(opts.limit, 10) : Infinity;

  const driver = path.join(__dirname, 'convert-node.cjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dwganalyze-'));
  const { parseDXF } = require(path.join(__dirname, '..', '..', 'miniprogram', 'core', 'dxf-parser.js'));

  const files = roots.flatMap((r) => walk(r, [])).sort().slice(0, limit);
  const rows = [];
  const agg = { ignored: 0 };
  const ignoredByType = {};
  const typeTotals = {};

  for (const f of files) {
    const rel = f.replace(/^.*libredwg-src[\\/]/, '').replace(/^.*test-data[\\/]/, '');
    const outPath = path.join(tmpDir, 'out.dxf');
    fs.rmSync(outPath, { force: true });
    const r = spawnSync(process.execPath, [driver, glueDir, f, outPath, '-1', '--quiet'], {
      timeout: 30000,
      encoding: 'utf8',
      maxBuffer: 1 << 28,
    });
    if (r.signal || !fs.existsSync(outPath)) {
      rows.push({ file: rel, convertFail: r.signal || ((r.stdout || '').trim() || r.status) });
      continue;
    }
    const dxf = fs.readFileSync(outPath);

    const hist = entityTypeHistogram(dxf.toString('latin1'));
    let rendered = 0;
    let parseError = null;
    try {
      rendered = parseDXF(dxf).entities.length;
    } catch (e) {
      parseError = String(e && e.message ? e.message : e);
    }
    let total = 0;
    let ignored = 0;
    for (const [t, n] of Object.entries(hist)) {
      typeTotals[t] = (typeTotals[t] || 0) + n;
      total += n;
      if (!SUPPORTED.has(t)) {
        ignored += n;
        ignoredByType[t] = (ignoredByType[t] || 0) + n;
      }
    }
    agg.ignored += ignored;
    rows.push({ file: rel, outBytes: dxf.length, dxfEntities: total, ignoredEntities: ignored, renderedEntities: rendered, parseError, hist });
  }

  console.log(JSON.stringify({
    files: rows.length,
    parseOkFiles: rows.filter((r) => !r.parseError && !r.convertFail).length,
    convertFailFiles: rows.filter((r) => r.convertFail).length,
    noRenderableFiles: rows.filter((r) => !r.convertFail && r.renderedEntities === 0).map((r) => ({ file: r.file, hist: r.hist })),
    ignoredEntityInstances: agg.ignored,
    ignoredByType,
    typeTotals,
    rows,
  }, null, 2));
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

main().catch((e) => {
  console.error('analyze failed:', e);
  process.exit(1);
});
