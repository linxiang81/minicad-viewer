// probe-views.cjs — 多视角选边质量：默认等轴视图复现不出用户的故障，
// 换几个典型视角（含拉远 3 倍）再量一遍，找 miss 的真正来源。
const { spawn } = require('child_process');
const path = require('path');
const { callDiag } = require('./diag-helper');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..');
const automator = require(path.resolve(ROOT, 'mvp/tools/node_modules/miniprogram-automator'));
const CLI = 'C:\\Program Files (x86)\\Tencent\\微信web开发者工具\\cli.bat';
const PROJECT = path.resolve(ROOT, 'miniprogram');
const LOGS = path.resolve(ROOT, 'logs');
const AUTO_PORT = Number(process.env.AUTO_PORT || 9423);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const child = spawn('cmd.exe', ['/c', CLI, 'auto', '--project', PROJECT, '--auto-port', String(AUTO_PORT), '--trust-project'], { stdio: 'ignore' });
  child.on('error', () => {});
  let mini = null;
  for (let i = 0; i < 40; i++) { await sleep(1500); try { mini = await automator.connect({ wsEndpoint: 'ws://127.0.0.1:' + AUTO_PORT }); break; } catch (e) {} }
  if (!mini) { console.error('connect failed'); try { child.kill(); } catch (e) {} process.exit(3); }
  console.log('connected');
  const out = { at: new Date().toISOString() };
  try {
    await mini.reLaunch('/pages/welcome/index');
    await sleep(2500);
    let p = await mini.currentPage();
    for (let a = 0; a < 8; a++) { try { await p.callMethod('goTestPage'); break; } catch (e) { await sleep(3000); p = await mini.currentPage(); } }
    await sleep(1500);
    p = await mini.currentPage();
    const opened = await p.callMethod('__openHistoryMatch', 'T1');
    if (!opened || !opened.ok) { console.error('history 无 T1：' + JSON.stringify(opened)); process.exit(1); }
    let vp = null, data = null;
    for (let i = 0; i < 160; i++) {
      await sleep(1500);
      try { vp = await mini.currentPage(); } catch (e) { continue; }
      if (!vp || (vp.path || '').indexOf('viewer') < 0) continue;
      try { data = await vp.data(); } catch (e) { continue; }
      if (data && (data.ready || data.error)) break;
    }
    if (!data || !data.ready) { console.error('viewer not ready'); process.exit(1); }
    console.log('viewer ready edges=' + data.edgeCount);
    const views = await callDiag(vp, '__pickQualityViews', 5, 60);
    out.views = views;
    console.log('view    zoom  n      thru(exact/wrong/miss)   cull(exact/wrong/miss)');
    for (const r of views.rows) {
      console.log(
        (r.view + '@' + r.zoom).padEnd(9) + String(r.samples).padEnd(7) +
        ('  ' + r.thru.exact + '/' + r.thru.wrong + '/' + r.thru.miss + ' = ' + (r.thru.exactRate * 100).toFixed(1) + '%').padEnd(24) +
        ('  ' + r.cull.exact + '/' + r.cull.wrong + '/' + r.cull.miss + ' = ' + (r.cull.exactRate * 100).toFixed(1) + '%'));
    }
    console.log('worst:', JSON.stringify(views.worst));
    const diag = await callDiag(vp, '__pickOcclusionDiagnose', 'front');
    out.frontDiag = diag;
    console.log('front 遮挡诊断: R=' + diag.R + ' samples=' + diag.samples + ' probe=' + JSON.stringify(diag.probe));
    for (const r of diag.rows) console.log('  slop=' + r.slop.toFixed(0) + ' exactRate=' + (r.exactRate*100).toFixed(1) + '% (e=' + r.exact + ' w=' + r.wrong + ' m=' + r.miss + ')');
  } catch (e) { out.fatal = e.message; console.error('FATAL:', e.message); }
  fs.writeFileSync(path.join(LOGS, 'pick-views.json'), JSON.stringify(out, null, 2));
  console.log('saved logs/pick-views.json');
  await mini.disconnect();
  try { child.kill(); } catch (e) {}
})().catch((e) => { console.error('FATAL:', e.message); process.exit(3); });