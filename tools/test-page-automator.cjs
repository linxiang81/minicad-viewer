// test-page-automator.cjs — 测试页（pages/test）DevTools 自动化验证
//   1) 首页 → goTestPage 进入测试页；断言非 blocked、测试项注册表已渲染
//   2) 运行「内核两阶段加载」→ 断言 PASS（走真实桥接层与 §3.2 加载序列）
//   3) 运行「STEP 解析冒烟」→ 断言 golden 逐项一致
//   4) 运行全部特性探针 → 断言 PASS 汇总
// 用法: node tools/test-page-automator.cjs
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..');
const automator = require(path.resolve(ROOT, 'mvp/tools/node_modules/miniprogram-automator'));

const CLI = 'C:\\Program Files (x86)\\Tencent\\微信web开发者工具\\cli.bat';
const PROJECT = path.resolve(ROOT, 'miniprogram');
const LOGS = path.resolve(ROOT, 'logs');
const AUTO_PORT = Number(process.env.AUTO_PORT || 9422);
const WS = `ws://127.0.0.1:${AUTO_PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitTest(page, id, timeoutMs) {
  const t0 = Date.now();
  for (;;) {
    const d = await page.data();
    const t = (d.tests || []).filter((x) => x.id === id)[0];
    if (t && t.status && t.status !== 'running') return t;
    if (Date.now() - t0 > timeoutMs) return t || { id, status: 'timeout' };
    await sleep(1000);
  }
}

(async () => {
  const child = spawn('cmd.exe', ['/c', CLI, 'auto', '--project', PROJECT, '--auto-port', String(AUTO_PORT), '--trust-project'], { stdio: 'ignore' });
  child.on('error', (e) => console.error('[cli error]', e.message));

  let mini = null;
  for (let i = 0; i < 40; i++) {
    await sleep(1500);
    try { mini = await automator.connect({ wsEndpoint: WS }); break; } catch (e) { /* retry */ }
  }
  if (!mini) { console.error('connect failed (IDE 未就绪？)'); try { child.kill(); } catch (e) {} process.exit(1); }
  console.log('connected');

  const out = { at: new Date().toISOString(), steps: [] };
  const logs = [];
  out.logs = logs;
  mini.on('console', (msg) => { try { logs.push('[console] ' + (msg && msg.args ? msg.args.join(' ') : JSON.stringify(msg))); } catch (e) {} });
  mini.on('exception', (e) => logs.push('[exception] ' + JSON.stringify(e)));

  try {
    // 1) 首页 → 测试页
    await mini.reLaunch('/pages/welcome/index');
    await sleep(1200);
    const home = await mini.currentPage();
    const hd = await home.data();
    // 首页不应再有崩溃提示（已迁到测试页底部）：hasDiag/diagText 不应存在
    const homeBannerGone = hd.hasDiag === undefined && hd.diagText === undefined;
    await home.callMethod('goTestPage');
    await sleep(1500);
    const page = await mini.currentPage();
    if (!/pages\/test/.test(page.path || '')) throw new Error('未进入测试页: ' + page.path);
    const d = await page.data();
    const step1 = {
      path: page.path,
      blocked: d.blocked,
      envText: d.envText,
      diagText: d.diagText,
      diagHas: d.diagHas,
      homeBannerGone,
      testIds: (d.tests || []).map((t) => t.id),
      ok: d.blocked === false && (d.tests || []).length >= 8 && !!d.envText && !!d.diagText && homeBannerGone,
    };
    out.steps.push({ step: 'enter', ...step1 });
    console.log('enter:', JSON.stringify({ blocked: step1.blocked, tests: step1.testIds.length, env: step1.envText, diag: step1.diagText, homeBannerGone }));
    if (!step1.ok) throw new Error('测试页未正确渲染或首页仍在提示（blocked=' + d.blocked + ' tests=' + step1.testIds.length + ' diag=' + !!d.diagText + ' homeBannerGone=' + homeBannerGone + '）');

    // 2) 内核两阶段加载
    const kernelButton = await page.$('button[data-id="kernel-load"]');
    if (!kernelButton) throw new Error('内核测试按钮不存在');
    await kernelButton.tap();
    const kt = await waitTest(page, 'kernel-load', 60000);
    out.steps.push({ step: 'kernel-load', status: kt.status, summary: kt.summary });
    console.log('kernel-load:', kt.status, '|', kt.summary);

    // 3) STEP 解析冒烟（golden 逐项）
    await page.callMethod('onRunTest', { currentTarget: { dataset: { id: 'parse-step' } } });
    const pt = await waitTest(page, 'parse-step', 60000);
    out.steps.push({ step: 'parse-step', status: pt.status, summary: pt.summary });
    console.log('parse-step:', pt.status, '|', pt.summary);

    // 3b) 两刀之后的 measure 成本（1.STEP，stopAfter=measure）
    // 与 ios-remote 的 --only=measure-knife 是同一项：模拟器先确认这项能跑通、
    // 能拿到 import/measure 两个毫秒数，真机上才值得占用一次扫码。
    await page.callMethod('onRunTest', { currentTarget: { dataset: { id: 'measure-knife' } } });
    const mk = await waitTest(page, 'measure-knife', 60000);
    out.steps.push({ step: 'measure-knife', status: mk.status, summary: mk.summary });
    console.log('measure-knife:', mk.status, '|', mk.summary);

    // 3c) 强制超时后能不能干净地再跑一次（E1）
    // 排在最末：它会故意 terminate 一次 Worker，虽然预期安全，但不该影响前面的读数。
    await page.callMethod('onRunTest', { currentTarget: { dataset: { id: 'timeout-recovery' } } });
    const tr = await waitTest(page, 'timeout-recovery', 90000);
    out.steps.push({ step: 'timeout-recovery', status: tr.status, summary: tr.summary });
    console.log('timeout-recovery:', tr.status, '|', tr.summary);

    // 4) 特性探针
    await page.callMethod('onRunProbes');
    let probesOk = false;
    let probeSummary = '';
    for (let i = 0; i < 60; i++) {
      await sleep(1000);
      const dd = await page.data();
      probeSummary = dd.probeSummary || '';
      if (/^(PASS|FAIL)/.test(probeSummary) || /^上次结果/.test(probeSummary)) { probesOk = /^PASS/.test(probeSummary); break; }
    }
    out.steps.push({ step: 'probes', summary: probeSummary });
    console.log('probes:', probeSummary);

    // 5) 崩溃诊断：模拟未完成标记 → 测试页底部应展示并可复制（无需真崩溃）
    //
    // ⚠️ 告警**不能**再种在 diag.stageTrail 里（2026-10-07 起它有独立槽
    // diag.memoryWarnings，见 core/diag.js 的 persistWarning）。
    // 夹具种在旧位置的话，测试页会显示「无告警」而这与真实行为不符 ——
    // 而且它会**安静地**让 crashOk 判据失去意义（判据读到 0 次，
    // 而成功路径本来就不该有告警，两种情形读数一样）。
    await mini.callWxMethod('setStorageSync', 'diag.unfinishedRun', { at: Date.now(), pid: 'sim', name: 'sim.step', format: 'step' });
    await mini.callWxMethod('setStorageSync', 'diag.stageTrail', [
      { at: Date.now(), kind: 'stage', phase: 'enter', stage: 'import' },
    ]);
    await mini.callWxMethod('setStorageSync', 'diag.memoryWarnings', [
      { at: Date.now(), level: 2 },
    ]);
    await mini.reLaunch('/pkg-dev/pages/test/index');
    await sleep(1500);
    const dp = await mini.currentPage();
    const dd = await dp.data();
    const crashOk = dd.diagHas === true
      && /最后进入阶段：import/.test(dd.diagText || '')
      && /内存告警 1 次/.test(dd.diagText || '');
    out.steps.push({ step: 'crash-diag', diagHas: dd.diagHas, diagText: dd.diagText, ok: crashOk });
    console.log('crash-diag:', dd.diagHas, '|', dd.diagText);
    // 清理模拟标记（不留副作用）
    await mini.callWxMethod('removeStorageSync', 'diag.unfinishedRun');
    await mini.callWxMethod('removeStorageSync', 'diag.stageTrail');
    await mini.callWxMethod('removeStorageSync', 'diag.memoryWarnings');

    // ⚠️ measure-knife 必须进汇总判据。此前它只被就地判一次，而 out.ok 随后被
    // 整体覆盖 —— 那次就地判是死代码，这一项挂了汇总照样绿。
    const ok = step1.ok && kt.status === 'pass' && pt.status === 'pass' && mk.status === 'pass'
      && tr.status === 'pass' && /^PASS/.test(probeSummary) && crashOk;
    out.ok = ok;
    console.log(ok ? 'TEST_PAGE_PASS' : 'TEST_PAGE_FAIL');
  } catch (e) {
    out.ok = false;
    out.error = (e && e.message) || String(e);
    console.error('FAIL:', out.error);
  }

  try { fs.mkdirSync(LOGS, { recursive: true }); } catch (e) {}
  fs.writeFileSync(path.join(LOGS, 'test-page-simulator.json'), JSON.stringify(out, null, 2), 'utf8');
  console.log('saved logs/test-page-simulator.json');
  try { await mini.disconnect(); } catch (e) {}
  try { child.kill(); } catch (e) {}
  process.exit(out.ok ? 0 : 1);
})();
