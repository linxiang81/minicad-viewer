// automator-full.cjs — 自动化验证套件
//   V0 探针 / G2 主线程 / G3 Worker / Gate 0（Cross-WASM 状态共享）/ Gate 0.5（JS-created Global）
// 用法:
//   node automator-full.cjs                 # 全部
//   node automator-full.cjs --suite gate05  # 只跑 Gate 0.5
//   node automator-full.cjs --suite gate0
// 结果写入 mvp/logs/simulator-full.json
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const automator = require('miniprogram-automator');

const CLI = 'C:\\Program Files (x86)\\Tencent\\微信web开发者工具\\cli.bat';
const PROJECT = path.resolve(__dirname, '..', 'miniprogram');
const LOGS = path.resolve(__dirname, '..', 'logs');
const AUTO_PORT = Number(process.env.AUTO_PORT || 9420);
const WS = `ws://127.0.0.1:${AUTO_PORT}`;

// 子套件过滤（默认 all）
const SUITE = (() => {
  const i = process.argv.indexOf('--suite');
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : 'all';
})();
const want = (name) => SUITE === 'all' || SUITE === name;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 调用页面方法（DevTools 重编译有延迟，会短暂读到旧 bundle → 重试）
async function callWithRetry(mini, p, name, attempts = 10) {
  for (let i = 0; i < attempts; i++) {
    try {
      await p.callMethod(name);
      return p;
    } catch (e) {
      const msg = String((e && e.message) || e);
      if (msg.indexOf('not exists') < 0) throw e;
      let path = '?';
      try { path = p.path; } catch (e3) { /* ignore */ }
      console.log('  [retry] page.' + name + ' 未就绪；当前页=' + path + '；等待重编译…');
      await sleep(4000);
      try { p = await mini.currentPage(); } catch (e2) { /* ignore */ }
    }
  }
  throw new Error('method not available after retries: ' + name);
}

(async () => {
  const child = spawn('cmd.exe', ['/c', CLI, 'auto', '--project', PROJECT, '--auto-port', String(AUTO_PORT), '--trust-project'], { stdio: 'ignore' });
  child.on('error', (e) => console.error('[cli error]', e.message));

  let mini = null;
  for (let i = 0; i < 40; i++) {
    await sleep(1500);
    try { mini = await automator.connect({ wsEndpoint: WS }); break; } catch (e) { /* retry */ }
  }
  if (!mini) { console.error('connect failed'); process.exit(1); }
  console.log('connected (suite=' + SUITE + ')');

  const out = { at: new Date().toISOString(), suite: SUITE, env: null, probes: null, g2: null, g3: null, gate0: null, gate05: null };
  try { out.env = await mini.systemInfo(); } catch (e) { out.env = { error: e.message }; }

  // ── V0 探针 ──
  if (want('probes')) {
    console.log('=== V0 probes ===');
    try {
      await mini.reLaunch('/pages/probes/probes');
      await sleep(2500);
      const p = await mini.currentPage();
      await p.callMethod('start');
      await sleep(20000);
      const d = await p.data();
      out.probes = { summary: d.summary, rows: d.rows };
      console.log('probes summary:', d.summary);
      d.rows.forEach((r) => console.log('  ', r.id, r.status, '|', String(r.detail).slice(0, 90)));
    } catch (e) {
      out.probes = { error: e.message };
      console.error('probes failed:', e.message);
    }
  }

  // ── G2 主线程 ──
  if (want('g2')) {
    console.log('=== G2 main thread ===');
    try {
      await mini.navigateTo('/pkg-cad/pages/test/test');
      await sleep(2500);
      const p = await mini.currentPage();
      await p.callMethod('start');
      await sleep(25000);
      const d = await p.data();
      out.g2 = { summary: d.summary, statusText: d.statusText, rows: d.rows };
      console.log('g2:', d.summary);
    } catch (e) {
      out.g2 = { error: e.message };
      console.error('g2 failed:', e.message);
    }
  }

  // ── G3 组合 A（主包 worker + 跨包 wasm）──
  if (want('g3')) {
    console.log('=== G3 combo A ===');
    try {
      await mini.reLaunch('/pages/index/index');
      await sleep(3000);
      let p = await mini.currentPage();
      p = await callWithRetry(mini, p, 'runComboA');
      for (let i = 0; i < 40; i++) {
        await sleep(4000);
        const d = await p.data();
        if (d.comboResult && !d.running) break;
      }
      const d = await p.data();
      out.g3 = { comboResult: d.comboResult, workersForm: d.workersForm, lastEnv: d.lastEnv };
      console.log('g3 comboResult:');
      console.log(d.comboResult);
      if (d.lastEnv && d.lastEnv.stages) {
        console.log('g3 stages:');
        d.lastEnv.stages.forEach((s) => console.log('  ', JSON.stringify(s).slice(0, 400)));
      }
    } catch (e) {
      out.g3 = { error: e.message };
      console.error('g3 failed:', e.message);
    }
  }

  // ── Gate 0：Cross-WASM 状态共享 ──
  if (want('gate0')) {
    console.log('=== Gate 0 (Cross-WASM state sharing) ===');
    try {
      await mini.reLaunch('/pages/index/index');
      await sleep(3000);
      let p = await mini.currentPage();
      p = await callWithRetry(mini, p, 'runGate0A');
      for (let i = 0; i < 30; i++) {
        await sleep(3000);
        const d = await p.data();
        if (d.gate0Result && !d.running) break;
      }
      const d = await p.data();
      out.gate0 = { result: d.gate0Result };
      console.log(d.gate0Result);
    } catch (e) {
      out.gate0 = { error: e.message };
      console.error('gate0 failed:', e.message);
    }
  }

  // ── Gate 0.5：JS 创建共享 Global（wasm-split 的另一种 ABI）──
  if (want('gate05')) {
    console.log('=== Gate 0.5 (JS-created shared Global) ===');
    try {
      await mini.reLaunch('/pages/index/index');
      await sleep(3000);
      let p = await mini.currentPage();
      p = await callWithRetry(mini, p, 'runGate05A');
      for (let i = 0; i < 30; i++) {
        await sleep(3000);
        const d = await p.data();
        if (d.gate05Result && !d.running) break;
      }
      const d = await p.data();
      out.gate05 = { result: d.gate05Result };
      console.log(d.gate05Result);
    } catch (e) {
      out.gate05 = { error: e.message };
      console.error('gate05 failed:', e.message);
    }
  }

  // ── P0.5 拆分模式（primary + secondary + shared globals）──
  if (want('split')) {
    console.log('=== P0.5 split mode ===');
    try {
      await mini.reLaunch('/pages/index/index');
      await sleep(3000);
      let p = await mini.currentPage();
      p = await callWithRetry(mini, p, 'runSplit');
      for (let i = 0; i < 50; i++) {
        await sleep(3000);
        const d = await p.data();
        if (d.splitResult && !d.running) break;
      }
      const d = await p.data();
      out.split = { result: d.splitResult };
      console.log(d.splitResult);
    } catch (e) {
      out.split = { error: e.message };
      console.error('split failed:', e.message);
    }
  }

  const outFile = SUITE === 'all' ? 'simulator-full.json' : ('simulator-' + SUITE + '.json');
  fs.writeFileSync(path.join(LOGS, outFile), JSON.stringify(out, null, 2), 'utf8');
  console.log('saved mvp/logs/' + outFile);
  await mini.disconnect();
  try { child.kill(); } catch (e) { /* ignore */ }
  console.log('FULL_DONE');
})().catch((e) => { console.error('FATAL:', e.message); process.exit(1); });
