// probe-mode-pick.cjs — 验证假设：默认着色模式下 segPos 未构建，pickEdgeDetail 直接返回 null。
//
// 假设链（来自读码，待实测证伪）：
//   setModel → 边几何存进 pendingEdgeData，**不**调 buildEdgeSegments
//   setMode('shaded') → `if (mode !== 'shaded') ensureEdgeLines()` 不触发
//   ⇒ 默认着色模式下 segPos === null
//   pickEdgeDetail 入口 `if (!segPos || !segCount) return null;` **无兜底**
//   ⇒ 点选直接返回 null，表现为「选了没反应 / 很难选中」
//   切到线框 → ensureEdgeLines → buildEdgeSegments → segPos 就位 → 能选中
//   切回着色 → `if (edgeLines) return edgeLines;`（已缓存）→ segPos 仍在 → 继续能选中
//
// ⚠️ 这条链如果成立，我**之前所有的自动化精确率测量都是无效的**：
//   __segments() 里 `if (!segPos && pendingEdgeData) buildEdgeSegments(...)`
//   会替诊断路径把 segPos 建好，而探针全走 edgePointScreen/edgeRange/__segments。
//   ⇒ 探针量到 100%，真实用户走 pickEdgeDetail 却选不中。
//
// 本探针必须在**任何诊断接口被调用之前**读状态，否则 __segments() 会污染观测。
const { spawn } = require('child_process');
const path = require('path');
const { callDiag } = require('./diag-helper');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..');
const automator = require(path.resolve(ROOT, 'mvp/tools/node_modules/miniprogram-automator'));
const CLI = 'C:\\Program Files (x86)\\Tencent\\微信web开发者工具\\cli.bat';
const PROJECT = path.resolve(ROOT, 'miniprogram');
const LOGS = path.resolve(ROOT, 'logs');
const AUTO_PORT = Number(process.env.AUTO_PORT || 9426);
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

    // ⚠️ 用 page.data() 而不是任何 __ 诊断方法 —— 后者会触发构建、污染观测
    out.shadedBeforeAnyProbe = await callDiag(vp, '__pickModeState');
    console.log('shaded(首次，未碰任何诊断接口) => ' + JSON.stringify(out.shadedBeforeAnyProbe));

    // 真实用户路径：走 tapEdge 的生产链路 pickEdgeDetail

    // 先单独量「纯构建耗时」——必须在任何取点之前，否则 edgePointScreen 会先构建
    out.buildCost = await callDiag(vp, '__pickModeBuildCost');
    console.log('首次选边构建成本 => ' + JSON.stringify(out.buildCost));

    // 连续在**同一条边的中点**点选 5 次：区分「首次（含延迟构建）」与「稳态」耗时。
    // ⚠️ 必须用边上的点：空白处返回 null 是正确行为，不能据此判断「选不中」。
    // ⚠️ edgePointScreen 会触发构建，所以第一次调用后 segPos 就位 —— 这正好是
    //    「首次点选」的等价场景，不再需要为了纯净观测而回避它。
    const series = [];
    for (let n = 0; n < 5; n++) {
      const r = await callDiag(vp, '__pickModePickAtEdge', 0, 0.5);
      series.push({ n, picked: r.picked, pickMs: r.pickMs, buildMs: r.buildMs, segCount: r.segCountAfter });
    }
    out.shadedSeries = series;
    console.log('shaded 边中点连点 5 次 => ' + JSON.stringify(series));

    // 切到线框
    await callDiag(vp, '__pickSetMode', 'wireframe');
    await sleep(600);
    out.wireframe = await callDiag(vp, '__pickModeState');
    const wt = await callDiag(vp, '__pickModePickAtEdge', 0, 0.5);
    console.log('wireframe => ' + JSON.stringify(out.wireframe));
    console.log('wireframe 选边 => ' + JSON.stringify({ picked: wt.picked, pickMs: wt.pickMs }));

    // 切回着色（关键：segPos 是否还在？）
    await callDiag(vp, '__pickSetMode', 'shaded');
    await sleep(600);
    out.shadedAfterRoundTrip = await callDiag(vp, '__pickModeState');
    const st = await callDiag(vp, '__pickModePickAtEdge', 0, 0.5);
    console.log('shaded(往返后) => ' + JSON.stringify(out.shadedAfterRoundTrip));
    console.log('shaded(往返后) 选边 => ' + JSON.stringify({ picked: st.picked, pickMs: st.pickMs }));
  } catch (e) { out.fatal = e.message; console.error('FATAL:', e.message); }
  fs.writeFileSync(path.join(LOGS, 'pick-mode-state.json'), JSON.stringify(out, null, 2));
  console.log('saved logs/pick-mode-state.json');
  await mini.disconnect();
  try { child.kill(); } catch (e) {}
})().catch((e) => { console.error('FATAL:', e.message); process.exit(3); });