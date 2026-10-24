// probe-slop.cjs — 扫遮挡容差 slop，量出每档的 exact/wrong/miss
// 目的：slop 的合理值依赖几何（三角形面内部 vs 面交线），不能拍常数。
// 实测 T1.stp 用 1% 时遮挡模式精确率 38.97%；这里量出真实曲线再定默认值。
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
    const sweep = await callDiag(vp, '__pickOcclusionSweep', 5, 100);
    out.sweep = sweep;
    console.log(JSON.stringify(sweep, null, 2));
  } catch (e) { out.fatal = e.message; console.error('FATAL:', e.message); }
  fs.writeFileSync(path.join(LOGS, 'pick-slop-sweep.json'), JSON.stringify(out, null, 2));
  console.log('saved logs/pick-slop-sweep.json');
  await mini.disconnect();
  try { child.kill(); } catch (e) {}
})().catch((e) => { console.error('FATAL:', e.message); process.exit(3); });