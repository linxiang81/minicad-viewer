// probe-edge-tip.cjs — 验证选边引导提示：出现、5 秒后自动消失、重进重置。
// 单测只断言源码里有 setTimeout(5000)，不能证明真会自动消失 ⇒ 这里跑真实计时。
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..');
const automator = require(path.resolve(ROOT, 'mvp/tools/node_modules/miniprogram-automator'));
const CLI = 'C:\\Program Files (x86)\\Tencent\\微信web开发者工具\\cli.bat';
const PROJECT = path.resolve(ROOT, 'miniprogram');
const LOGS = path.resolve(ROOT, 'logs');
const AUTO_PORT = Number(process.env.AUTO_PORT || 9427);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const child = spawn('cmd.exe', ['/c', CLI, 'auto', '--project', PROJECT, '--auto-port', String(AUTO_PORT), '--trust-project'], { stdio: 'ignore' });
  child.on('error', () => {});
  let mini = null;
  for (let i = 0; i < 40; i++) { await sleep(1500); try { mini = await automator.connect({ wsEndpoint: 'ws://127.0.0.1:' + AUTO_PORT }); break; } catch (e) {} }
  if (!mini) { console.error('connect failed'); try { child.kill(); } catch (e) {} process.exit(3); }
  console.log('connected');
  const out = { at: new Date().toISOString() };
  let pass = 0, fail = 0;
  const chk = (name, cond, extra) => {
    if (cond) { pass++; console.log('  PASS ' + name); }
    else { fail++; console.log('  FAIL ' + name + (extra ? ' :: ' + extra : '')); }
  };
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
    console.log('viewer ready');

    // 初始：提示应为 false
    let d = await vp.data();
    out.initial = d.edgeTip;
    chk('初始不显示提示', d.edgeTip === false, 'edgeTip=' + d.edgeTip);

    // 进入选边
    await vp.callMethod('chooseMeasureKind', { currentTarget: { dataset: { kind: 'edge' } } });
    await sleep(300);
    d = await vp.data();
    out.afterEnter = d.edgeTip;
    chk('进入选边后提示出现', d.edgeTip === true, 'edgeTip=' + d.edgeTip);
    chk('measureKind=edge', d.measureKind === 'edge', 'measureKind=' + d.measureKind);

    // 2 秒时仍在（不应提前消失）
    await sleep(2000);
    d = await vp.data();
    out.at2s = d.edgeTip;
    chk('2 秒时仍在（未提前消失）', d.edgeTip === true, 'edgeTip=' + d.edgeTip);

    // 到 5.6 秒应已消失
    await sleep(3600);
    d = await vp.data();
    out.at5_6s = d.edgeTip;
    chk('5.6 秒后自动消失', d.edgeTip === false, 'edgeTip=' + d.edgeTip);
    chk('提示消失不影响选边模式', d.measureKind === 'edge', 'measureKind=' + d.measureKind);

    // 重进选边：提示应重新出现
    await vp.callMethod('chooseMeasureKind', { currentTarget: { dataset: { kind: 'face' } } });
    await sleep(300);
    d = await vp.data();
    out.afterFace = d.edgeTip;
    chk('切到选面后不弹选边提示', d.edgeTip === false, 'edgeTip=' + d.edgeTip);
    await vp.callMethod('chooseMeasureKind', { currentTarget: { dataset: { kind: 'edge' } } });
    await sleep(300);
    d = await vp.data();
    out.reenter = d.edgeTip;
    chk('重进选边提示重新出现', d.edgeTip === true, 'edgeTip=' + d.edgeTip);

    // 测量循环：cycleMeasure 从 edge 进 face，提示应随之清掉（无「关闭」项，measureMode 恒 true）
    await vp.callMethod('cycleMeasure');
    await sleep(300);
    d = await vp.data();
    out.afterCycleFace = { edgeTip: d.edgeTip, measureKind: d.measureKind, measureMode: d.measureMode };
    chk('cycleMeasure 切 face 后提示隐藏', d.edgeTip === false && d.measureKind === 'face',
      'edgeTip=' + d.edgeTip + ' measureKind=' + d.measureKind);
    chk('测量循环中 measureMode 恒 true', d.measureMode === true, 'measureMode=' + d.measureMode);

    out.summary = { pass, fail };
    console.log('TIP ' + pass + ' passed, ' + fail + ' failed');
  } catch (e) { out.fatal = e.message; console.error('FATAL:', e.message); fail++; }
  fs.writeFileSync(path.join(LOGS, 'edge-tip.json'), JSON.stringify(out, null, 2));
  console.log('saved logs/edge-tip.json');
  await mini.disconnect();
  try { child.kill(); } catch (e) {}
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('FATAL:', e.message); process.exit(3); });