/*
 * Stage A corpus scan (plan G3): convert every DWG under the given roots with
 * the LibreDWG wasm build and validate the ASCII DXF with the product's own
 * parseDXF. Each file runs in its own node process with a hard timeout, because
 * a LibreDWG abort poisons the wasm instance for every later conversion.
 *
 * usage: node corpus-scan.cjs <glueDir> <dwgRoot...> [--ver=N] [--limit=N] [--timeout=N]
 *
 * Local build/verification tool only; LibreDWG is GPL-3.0-or-later and the
 * corpus is not part of the repository.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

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

function percentile(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

function main() {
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
  const versionIndex = opts.ver === undefined ? 2 : parseInt(opts.ver, 10);
  const limit = opts.limit ? parseInt(opts.limit, 10) : Infinity;
  const timeout = opts.timeout ? parseInt(opts.timeout, 10) : 30000;

  const driver = path.join(__dirname, 'convert-node.cjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dwgscan-'));
  const files = roots.flatMap((r) => walk(r, [])).sort().slice(0, limit);

  const results = [];
  for (const f of files) {
    const rel = f.replace(/^.*libredwg-src[\\/]/, '').replace(/^.*test-data[\\/]/, '');
    const outPath = path.join(tmpDir, 'out.dxf');
    const input = fs.statSync(f).size;
    const r = spawnSync(
      process.execPath,
      [driver, glueDir, f, outPath, String(versionIndex), '--quiet'],
      { timeout, encoding: 'utf8', maxBuffer: 1 << 28 }
    );

    let rec;
    if (r.signal) {
      rec = { file: rel, inBytes: input, hang: true, signal: r.signal };
    } else {
      const line = (r.stdout || '').trim().split('\n').pop();
      try {
        rec = { file: rel, inBytes: input, ...JSON.parse(line) };
      } catch {
        rec = {
          file: rel,
          inBytes: input,
          crash: true,
          exitCode: r.status,
          stderrTail: (r.stderr || '').trim().split('\n').slice(-3).join(' / '),
        };
      }
    }
    results.push(rec);
    const tag = rec.hang
      ? `HANG(${rec.signal})`
      : rec.crash
        ? `CRASH(${rec.exitCode})`
        : !rec.ok
          ? `READFAIL(${rec.rc})`
          : rec.parsed && rec.parsed.parseError
            ? `PARSEFAIL(${rec.parsed.parseError})`
            : `${rec.parsed.entities}ent/${rec.outBytes}B`;
    process.stdout.write(`${rel}\t${input}B\t${rec.convertMs || '-'}ms\t${tag}\n`);
  }

  const readFail = results.filter((r) => !r.ok && !r.hang && !r.crash);
  const converted = results.filter((r) => r.ok);
  const parseFail = converted.filter((r) => r.parsed && r.parsed.parseError);
  const ok = converted.filter((r) => r.parsed && !r.parsed.parseError);
  const ms = results.map((r) => r.convertMs).filter((x) => typeof x === 'number').sort((a, b) => a - b);
  const summary = {
    total: results.length,
    converted: converted.length,
    readFail: readFail.length,
    parseFail: parseFail.length,
    parseOk: ok.length,
    hangOrCrash: results.filter((r) => r.hang || r.crash).map((r) => ({ file: r.file, signal: r.signal, exitCode: r.exitCode, stderrTail: r.stderrTail })),
    readFailFiles: readFail.map((r) => ({ file: r.file, rc: r.rc, error: r.error })),
    parseFailFiles: parseFail.map((r) => ({ file: r.file, err: r.parsed.parseError, outBytes: r.outBytes })),
    convertMs: { p50: percentile(ms, 50), p90: percentile(ms, 90), max: ms[ms.length - 1] },
    maxOutBytes: Math.max(0, ...converted.map((r) => r.outBytes || 0)),
  };
  console.log('\n=== SUMMARY ===');
  console.log(JSON.stringify(summary, null, 2));
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

main();
