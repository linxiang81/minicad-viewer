// probe-occlusion-blame.cjs — 归因：遮挡剔除模式在正对视角的「失败」里，
// 有多少是**真实过度剔除缺陷**，有多少是**指标把正确剔除记成了失败**。
//
// 为什么必须拆：__pickQualityViews 把「没选中目标边」一律记 wrong，但采样点
// 是从目标边几何上取的。若这条边本身在实体面背后，剔除它正是遮挡剔除的定义
// 行为 —— 记成 wrong 会得出「遮挡模式退化」的错误结论。
// 处置两者完全不同：真缺陷要改判据，指标盲区要改指标。不能混。
const { spawn } = require('child_process');
const path = require('path');
const { callDiag } = require('./diag-helper');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..');
const automator = require(path.resolve(ROOT, 'mvp/tools/node_modules/miniprogram-automator'));
const CLI = 'C:\\Program Files (x86)\\Tencent\\微信web开发者工具\\cli.bat';
const PROJECT = path.resolve(ROOT, 'miniprogram');
const LOGS = path.resolve(ROOT, 'logs');
const AUTO_PORT = Number(process.env.AUTO_PORT || 9424);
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
    for (const v of ['iso', 'front', 'back']) {
      const r = await callDiag(vp, '__pickOcclusionBlame', 5, 60, v);
      out.rows.push(r);
      console.log(v + ' => ' + JSON.stringify({
        total: r.total, exact: r.exact, wrongBehind: r.wrongBehind,
        wrongVisible: r.wrongVisible, miss: r.miss, noFront: r.noFront,
        realDefectRate: r.realDefectRate, correctCullRate: r.correctCullRate,
      }));
    }
  } catch (e) { out.fatal = e.message; console.error('FATAL:', e.message); }
  fs.writeFileSync(path.join(LOGS, 'pick-occlusion-blame.json'), JSON.stringify(out, null, 2));
  console.log('saved logs/pick-occlusion-blame.json');
  await mini.disconnect();
  try { child.kill(); } catch (e) {}
})().catch((e) => { console.error('FATAL:', e.message); process.exit(3); });