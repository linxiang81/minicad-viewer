// probe-ambiguity.cjs — 判别残余选边失败是「真缺陷」还是「共享顶点几何歧义」。
//
// 归因已证伪「正对视角判据失效」的说法（88% 是正确剔除）。剩下的问题是：
// 残余的 wrongVisible 全部落在边的**端点**，且两条边 d² 都精确为 0。
// 若成立，说明「必须选中边 i」这个判据在该点**几何上无唯一解**，
// 精确率分母里掺了不可判定的样本 —— 该修的是口径，不是拾取。
const { spawn } = require('child_process');
const path = require('path');
const { callDiag } = require('./diag-helper');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..');
const automator = require(path.resolve(ROOT, 'mvp/tools/node_modules/miniprogram-automator'));
const CLI = 'C:\\Program Files (x86)\\Tencent\\微信web开发者工具\\cli.bat';
const PROJECT = path.resolve(ROOT, 'miniprogram');
const LOGS = path.resolve(ROOT, 'logs');
const AUTO_PORT = Number(process.env.AUTO_PORT || 9425);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const child = spawn('cmd.exe', ['/c', CLI, 'auto', '--project', PROJECT, '--auto-port', String(AUTO_PORT), '--trust-project'], { stdio: 'ignore' });
  child.on('error', () => {});
  let mini = null;
  for (let i = 0; i < 40; i++) { await sleep(1500); try { mini = await automator.connect({ wsEndpoint: 'ws://127.0.0.1:' + AUTO_PORT }); break; } catch (e) {} }
  if (!mini) { console.error('connect failed'); try { child.kill(); } catch (e) {} process.exit(3); }
  console.log('connected');
  const out = { at: new Date().toISOString(), rows: [] };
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
    for (const v of ['iso', 'front', 'top', 'left', 'back']) {
      for (const interior of [false, true]) {
        for (const cull of [false, true]) {
          const r = await callDiag(vp, '__pickAmbiguityAudit', 5, 60, v, interior, !cull);
          r.mode = (interior ? 'interior' : 'withEndpoints') + '/' + (cull ? 'cull' : 'thru');
          out.rows.push(r);
          console.log(v + '/' + r.mode + ' => ' + JSON.stringify({
            total: r.total, exact: r.exact, miss: r.miss,
            wrongBehind: r.wrongBehind, wrongAmbiguous: r.wrongAmbiguous, wrongReal: r.wrongReal,
            exactRateRaw: r.exactRateRaw, exactRateDeterminable: r.exactRateDeterminable,
          }));
        }
      }
    }
  } catch (e) { out.fatal = e.message; console.error('FATAL:', e.message); }
  fs.writeFileSync(path.join(LOGS, 'pick-ambiguity.json'), JSON.stringify(out, null, 2));
  console.log('saved logs/pick-ambiguity.json');
  await mini.disconnect();
  try { child.kill(); } catch (e) {}
})().catch((e) => { console.error('FATAL:', e.message); process.exit(3); });