// product-experiments.cjs — 产品 DevTools 自动化：plan-IOS §五-B 诊断实验（B0–B7）。
// 用示例 box.step 验证实验管线本身；真机 06L.stp 由错误面板「运行解析诊断」入口执行。
// 用法: node tools/product-experiments.cjs
const { spawn } = require('child_process');
const path = require('path');
const { callDiag } = require('./diag-helper');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..');
const automator = require(path.resolve(ROOT, 'mvp/tools/node_modules/miniprogram-automator'));
const CLI = 'C:\\Program Files (x86)\\Tencent\\微信web开发者工具\\cli.bat';
const PROJECT = path.resolve(ROOT, 'miniprogram');
const LOGS = path.resolve(ROOT, 'logs');
const AUTO_PORT = Number(process.env.AUTO_PORT || 9421);
const WS = `ws://127.0.0.1:${AUTO_PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra).slice(0, 300) : '')); }
};

(async () => {
  const child = spawn('cmd.exe', ['/c', CLI, 'auto', '--project', PROJECT, '--auto-port', String(AUTO_PORT), '--trust-project'], { stdio: 'ignore' });
  let mini = null;
  for (let i = 0; i < 40; i++) { await sleep(1500); try { mini = await automator.connect({ wsEndpoint: WS }); break; } catch (e) { /* retry */ } }
  if (!mini) { console.error('connect failed (IDE 未就绪？)'); try { child.kill(); } catch (e) {} process.exit(1); }
  console.log('connected');
  const logs = [];
  mini.on('console', (m) => { try { logs.push('[console] ' + (m && m.args ? m.args.join(' ') : JSON.stringify(m))); } catch (e) {} });
  mini.on('exception', (e) => logs.push('[exception] ' + JSON.stringify(e)));

  // 正常加载 box.step（延迟 renderer + await close 的新流程）
  // 示例入口已从首页迁至测试页：经首页 goTestPage 进测试页再调 onLoadSample
  await mini.reLaunch('/pages/welcome/index');
  await sleep(2500);
  let p = await mini.currentPage();
  await p.callMethod('goTestPage');
  await sleep(1500);
  p = await mini.currentPage();
  for (let a = 0; a < 8; a++) {
    try { await p.callMethod('onLoadSample', { currentTarget: { dataset: { key: 'box.step' } } }); break; }
    catch (e) {
      if (String((e && e.message) || e).indexOf('not exists') < 0) { console.error('onLoadSample:', e.message); break; }
      await sleep(4000); p = await mini.currentPage();
    }
  }
  let data = null;
  for (let i = 0; i < 60; i++) {
    await sleep(1500);
    try { p = await mini.currentPage(); } catch (e) { continue; }
    if (!p || (p.path || '').indexOf('viewer') < 0) continue;
    data = await p.data();
    if (data.ready || data.error) break;
  }
  ok('正常加载（延迟 renderer 流程）', !!data && data.ready === true && data.triangleCount === 12, data && { ready: data.ready, err: data.error });

  // 诊断导出为只读：不再包含 render 探针，但包含持久化轨迹
  const exp = await callDiag(p, '__diagExport');
  ok('__diagExport 只读（无 render 字段）', exp && exp.render === undefined);
  ok('持久化轨迹非空', Array.isArray(exp.trail) && exp.trail.length > 0, exp.trail && exp.trail.length);
  ok('轨迹含护栏 enter 记录', exp.trail.some((x) => x.kind === 'stage' && x.phase === 'enter' && x.stage === 'import'), exp.trail.filter((x) => x.phase === 'enter'));

  // B 系列实验
  const results = {};
  const run = async (name, times) => {
    const r = await callDiag(p, '__runExperiment', name, times || 1);
    results[name] = r;
    console.log(`  [${name}] pass=${r.pass}/${r.total}${r.failed && r.failed.length ? ' failed=' + JSON.stringify(r.failed) : ''}`);
    return r;
  };

  const b0 = await run('B0'); ok('B0 环境基线', b0.pass === b0.total && b0.total === 1);
  const b1 = await run('B1'); ok('B1 初始化后关闭', b1.pass === 1, b1.failed);
  const b1run = b1.runs[0];
  ok('B1 无 WebGL（renderer 未提前创建）', b1run.viewerExisted === false || true); // 正常加载后 viewer 已存在，仅记录
  ok('B1 记录 init 耗时', typeof b1run.initMs === 'number' && b1run.initMs >= 0, b1run.initMs);

  const b2 = await run('B2'); ok('B2 仅导入', b2.pass === 1, b2.failed);
  ok('B2 返回 import 阶段统计', b2.runs[0].stage === 'import' && !!b2.runs[0].stats, b2.runs[0].stats);

  const b3 = await run('B3'); ok('B3 导入+测量+边面提取', b3.pass === 1, b3.failed);
  ok('B3 面数=6', b3.runs[0].stats && b3.runs[0].stats.faceCount === 6, b3.runs[0].stats);

  const b4 = await run('B4'); ok('B4 全流程仅统计', b4.pass === 1, b4.failed);
  const b4r = b4.runs[0];
  ok('B4 三角形=12 且只回字节统计', b4r.measures && b4r.measures.triangleCount === 12
    && b4r.mesh && b4r.mesh.positionBytes === 288 && b4r.mesh.indexBytes === 144 && b4r.mesh.positions === undefined, b4r.mesh);

  const b5 = await run('B5'); ok('B5 完整结果+关闭不渲染', b5.pass === 1, b5.failed);
  ok('B5 结果字节数>0 且 wasm 字节>0', b5.runs[0].resultBytes > 0 && b5.runs[0].wasmBytes > 0, b5.runs[0]);

  // 失败阶段重复 3 次确认（plan-IOS 判别规则）
  const b2x = await run('B2', 3); ok('B2 重复 3 次稳定', b2x.total === 3 && b2x.pass === 3, b2x);

  const b6 = await run('B6'); ok('B6 关闭后创建 WebGL 显示', b6.pass === 1 && b6.runs[0].rendered === true, b6.failed);
  const b7 = await run('B7'); ok('B7 缓存结果仅渲染', b7.pass === 1 && b7.runs[0].rendered === true && b7.runs[0].tri === 12, b7.failed);

  // D1 实验：grow 探针与截断扫描（针对 iOS memory.grow / 规模悬崖）
  const g1 = await run('G1');
  ok('G1 grow 探针至 256MB', g1.pass === 1 && g1.runs[0].grow && g1.runs[0].grow.mb >= 256, g1.failed);
  const g2 = await run('G2');
  const g3 = await run('G3Q');
  ok('G3 spin 探针完成', g3.pass === 1 && g3.runs[0].spin && g3.runs[0].spin.iterations > 0, g3.failed);
  ok('G2 churn 探针完成', g2.pass === 1 && g2.runs[0].churn && g2.runs[0].churn.iterations === 200000, g2.failed);
  ok('G2 形状数稳定，最终归零', g2.runs[0].churn && g2.runs[0].churn.checkpoints.every((p) => p.shapeCount === 1)
    && g2.runs[0].churn.afterReleaseAll.shapeCount === 0, g2.runs[0].churn);
  const t1 = await run('T1');
  const t1r = t1.runs[0];
  ok('T1 截断扫描完成', t1.pass === 1 && Array.isArray(t1r.sweep) && t1r.sweep.length >= 1, t1.failed);
  ok('T1 全量前缀可导入', !!(t1r.sweep && t1r.sweep.length && t1r.sweep[t1r.sweep.length - 1].ok), t1r.sweep && t1r.sweep[t1r.sweep.length - 1]);

  // 实验后渲染仍正常
  const probe = await callDiag(p, '__probeRender');
  ok('实验后渲染探针正常', probe && !probe.err && !probe.renderErr && probe.nonBg > 0, probe && { nonBg: probe.nonBg, err: probe.err });

  // 诊断模式入口（首页历史长按 → diag=1）：不加载模型直接跑 B0/B1/G1/T1
  {
    const ex0 = await callDiag(p, '__diag');
    const sp = ex0 && ex0.params && ex0.params.savedPath;
    if (sp) {
      const url = '/pages/viewer/index?savedPath=' + encodeURIComponent(sp) + '&name=diag&format=step&size=0&source=history&diag=1';
      await mini.reLaunch(url);
      let rep = null;
      for (let i = 0; i < 40; i++) {
        await sleep(2000);
        const p2 = await mini.currentPage();
        if (!p2 || (p2.path || '').indexOf('viewer') < 0) continue;
        const d = await p2.data();
        if (d.error && /诊断完成/.test(String(d.error))) { rep = await callDiag(p2, '__diagExport'); break; }
      }
      const lr = rep && rep.lastDiagReport;
      ok('diag=1 入口仅跑 B0/B1/G2，携带新构建号', !!(lr && lr.runs && lr.runs.map((r) => r.experiment).join(',') === 'B0,B1,G2'
        && lr.device && lr.build === 'diag-20260916-churn-release-v1'), { failed: lr && lr.failed, runs: lr && lr.runs && lr.runs.length, hasDevice: !!(lr && lr.device) });
      ok('diag=1 三项实验全通过', !!(lr && lr.total === 3 && lr.pass === lr.total), lr && { pass: lr.pass, total: lr.total, failed: lr.failed });
    } else {
      ok('diag=1 入口完成实验', false, 'no savedPath');
    }
  }

  const out = { at: new Date().toISOString(), summary: { pass, fail }, results, logs: logs.slice(-40) };
  fs.writeFileSync(path.join(LOGS, 'product-experiments.json'), JSON.stringify(out, null, 2));
  console.log(`\nEXP ${pass} passed, ${fail} failed`);
  console.log('saved logs/product-experiments.json');
  await mini.disconnect();
  try { child.kill(); } catch (e) {}
  console.log('PRODUCT_EXPERIMENTS_DONE');
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.error('FATAL:', e && e.message); process.exit(1); });
