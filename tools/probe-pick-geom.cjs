// probe-pick-geom.cjs — 量清 T1.stp 的边在屏幕上的真实分布
// 目的：判断 16.6% 的精确率到底是「实现错」还是「判据错」。
// 关键量：每条边的屏幕中点落在哪、有多少条边挤在同一像素、阈值内候选数分布。
const { spawn } = require('child_process');
const path = require('path');
const { callDiag } = require('./diag-helper');
const ROOT = path.resolve(__dirname, '..');
const automator = require(path.resolve(ROOT, 'mvp/tools/node_modules/miniprogram-automator'));
const CLI = 'C:\\Program Files (x86)\\Tencent\\微信web开发者工具\\cli.bat';
const PROJECT = path.resolve(ROOT, 'miniprogram');
const AUTO_PORT = Number(process.env.AUTO_PORT || 9425);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const child = spawn('cmd.exe', ['/c', CLI, 'auto', '--project', PROJECT, '--auto-port', String(AUTO_PORT), '--trust-project'], { stdio: 'ignore' });
  child.on('error', () => {});
  let mini = null;
  for (let i = 0; i < 40; i++) { await sleep(1500); try { mini = await automator.connect({ wsEndpoint: 'ws://127.0.0.1:' + AUTO_PORT }); break; } catch (e) {} }
  if (!mini) { console.error('connect failed'); try { child.kill(); } catch (e) {} process.exit(3); }
  console.log('connected');

  try {
    await mini.reLaunch('/pages/welcome/index');
    await sleep(2500);
    let p = await mini.currentPage();
    for (let a = 0; a < 8; a++) { try { await p.callMethod('goTestPage'); break; } catch (e) { await sleep(3000); p = await mini.currentPage(); } }
    await sleep(1500);
    p = await mini.currentPage();
    // 走 history 里的 T1（上一轮注入过）
    await p.callMethod('__openHistoryMatch', 'T1');
    let vp = null, data = null;
    for (let i = 0; i < 160; i++) {
      await sleep(1500);
      try { vp = await mini.currentPage(); } catch (e) { continue; }
      if (!vp || (vp.path || '').indexOf('viewer') < 0) continue;
      try { data = await vp.data(); } catch (e) { continue; }
      if (data && (data.ready || data.error)) break;
    }
    if (!data || !data.ready) { console.error('viewer not ready: ' + JSON.stringify(data)); process.exit(1); }
    console.log('viewer ready: edges=' + data.edgeCount + ' faces=' + data.faceCount + ' tri=' + data.triangleCount);

    const g = await callDiag(vp, '__pickGeometryProbe');
    console.log(JSON.stringify(g, null, 2));
  } catch (e) { console.error('FATAL:', e.message); }
  await mini.disconnect();
  try { child.kill(); } catch (e) {}
})().catch((e) => { console.error('FATAL:', e.message); process.exit(3); });