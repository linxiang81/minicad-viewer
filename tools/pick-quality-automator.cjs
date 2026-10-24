// pick-quality-automator.cjs — 选边质量专项验证（DevTools 模拟器 + 真实大模型）
//
// 路径：PC 侧读文件 → base64 **分块**注入测试页 → 页面用生产写入函数落到
// USER_DATA_PATH 并记 history → navigateTo viewer → 调 __pickQuality 统计
// 两种遮挡模式下的 exact / wrong / miss，并与旧实现基线对照。
//
// ⚠️ 为什么分块而不是一次性传：T1.stp base64 后 3.5MB，单次 callMethod 会被
//    automator 的消息上限截断，而症状是「数据悄悄少了一段」——
//    STEP 缺尾会被 OCCT 当损坏文件，报错与真实损坏同形。故固定 256KB 一块并逐块校验。
//
// ⚠️ 为什么不用文件路径直读：小程序沙箱读不了任意绝对路径（实测 permission denied，
//    项目目录内也一样），见 tools/probe-copy.cjs。
//
// 用法: node tools/pick-quality-automator.cjs [step路径]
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
const WS = `ws://127.0.0.1:${AUTO_PORT}`;
const STEP = process.argv[2] || path.resolve(ROOT, 'tools/fixtures/T1.stp');
const SAMPLES = Number(process.env.PICK_SAMPLES || 9);
const CHUNK = 256 * 1024;
const MIN_EXACT = Number(process.env.MIN_EXACT || 0.9);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  if (!fs.existsSync(STEP)) { console.error('STEP 不存在: ' + STEP); process.exit(3); }
  const raw = fs.readFileSync(STEP);
  const b64 = raw.toString('base64');
  const chunks = [];
  for (let i = 0; i < b64.length; i += CHUNK) chunks.push(b64.slice(i, i + CHUNK));
  console.log(`STEP ${STEP}  raw=${raw.length}B  b64=${b64.length}  chunks=${chunks.length}`);

  const child = spawn('cmd.exe', ['/c', CLI, 'auto', '--project', PROJECT, '--auto-port', String(AUTO_PORT), '--trust-project'], { stdio: 'ignore' });
  child.on('error', (e) => console.error('[cli error]', e.message));
  let mini = null;
  for (let i = 0; i < 40; i++) {
    await sleep(1500);
    try { mini = await automator.connect({ wsEndpoint: WS }); break; } catch (e) { /* retry */ }
  }
  if (!mini) { console.error('connect failed（IDE 未就绪？）'); try { child.kill(); } catch (e) {} process.exit(3); }
  console.log('connected');

  const out = { at: new Date().toISOString(), step: STEP, rawBytes: raw.length, b64Len: b64.length, chunks: chunks.length, samplesPerEdge: SAMPLES, steps: [] };
  const logs = [];
  out.logs = logs;
  mini.on('console', (m) => { try { logs.push('[console] ' + (m && m.args ? m.args.join(' ') : JSON.stringify(m))); } catch (e) {} });
  mini.on('exception', (e) => logs.push('[exception] ' + JSON.stringify(e)));
  try { out.env = await mini.systemInfo(); } catch (e) { out.env = { error: e.message }; }

  const record = (name, okFlag, extra) => {
    const r = Object.assign({ name, ok: okFlag }, extra || {});
    out.steps.push(r);
    console.log(`  ${okFlag ? 'PASS' : 'FAIL'} ${name}` + (extra ? ' :: ' + JSON.stringify(extra).slice(0, 320) : ''));
    return r;
  };

  try {
    await mini.reLaunch('/pages/welcome/index');
    await sleep(2500);
    let p = await mini.currentPage();
    for (let a = 0; a < 8; a++) {
      try { await p.callMethod('goTestPage'); break; } catch (e) { await sleep(3000); p = await mini.currentPage(); }
    }
    await sleep(1500);
    p = await mini.currentPage();
    if (!/pages\/test/.test(p.path || '')) { record('进入测试页', false, { path: p.path }); throw new Error('no test page'); }
    record('进入测试页', true, { path: p.path });

    // 分块注入 → 页面落盘 → 返回 savedPath
    const name = path.basename(STEP);
    await p.callMethod('__injectBegin', {
      name, chunks: chunks.length, b64Len: b64.length, expectBytes: raw.length,
    });
    for (let i = 0; i < chunks.length; i++) {
      const r = await p.callMethod('__injectChunk', { i, data: chunks[i] });
      if (!r || !r.ok) { record('分块注入', false, { i, r }); throw new Error('chunk ' + i + ' failed'); }
      if ((i + 1) % 4 === 0 || i === chunks.length - 1) process.stdout.write(`    injected ${i + 1}/${chunks.length} (${r.total}/${b64.length})\r`);
    }
    console.log('');
    const fin = await p.callMethod('__injectFinish');
    out.inject = fin;
    record('分块注入并落盘', !!(fin && fin.ok), fin);
    if (!fin || !fin.ok) throw new Error('inject failed: ' + JSON.stringify(fin));

    // 打开 viewer
    await p.callMethod('__openInjected');
    console.log('  等待解析 ' + name + ' …');
    let data = null, vp = null;
    for (let i = 0; i < 160; i++) {
      await sleep(1500);
      try { vp = await mini.currentPage(); } catch (e) { continue; }
      if (!vp || (vp.path || '').indexOf('viewer') < 0) continue;
      try { data = await vp.data(); } catch (e) { continue; }
      if (data && (data.ready || data.error)) break;
    }
    if (!data) { record('viewer 出现', false, {}); throw new Error('no viewer'); }
    record('viewer 加载完成', !!data.ready, {
      ready: data.ready, error: data.error,
      tri: data.triangleCount, edges: data.edgeCount, faces: data.faceCount,
    });
    if (!data.ready) { try { out.diag = await callDiag(vp, '__diag'); } catch (e) {} throw new Error('viewer not ready: ' + data.error); }

    // 选边质量（分批 + 轮询：664 边 × 9 点 × 2 模式 远超 automator ~19s 响应上限）
    const started = await callDiag(vp, '__pickQualityStart', SAMPLES, 20);
    console.log('  __pickQualityStart =>', JSON.stringify(started));
    let q = null;
    for (let i = 0; i < 300; i++) {
      await sleep(1500);
      try { q = await callDiag(vp, '__pickQualityPoll'); } catch (e) { continue; }
      if (!q) continue;
      if (q.error) { record('选边质量（新实现）', false, { error: q.error }); break; }
      if (q.done) break;
      if (i % 8 === 0) console.log(`    poll ${(q.progress * 100).toFixed(0)}% (${q.cursor}/${q.edgeCount})`);
    }
    out.pickQuality = q;
    const fmt = (m) => ({
      total: m.total, exact: m.exact, wrong: m.wrong, miss: m.miss,
      exactRate: +(m.exactRate * 100).toFixed(2),
      wrongRate: +(m.wrongRate * 100).toFixed(2),
      missRate: +(m.missRate * 100).toFixed(2),
      ms: m.ms,
    });
    if (!q || !q.done || !q.modes) throw new Error('pickQuality 未完成: ' + JSON.stringify(q).slice(0, 200));
    const thru = q.modes.thru, cull = q.modes.cull;
    out.fmt = { thru: fmt(thru), cull: fmt(cull), elapsedMs: q.elapsedMs };
    console.log('  thru（穿透）:', JSON.stringify(out.fmt.thru));
    console.log('  cull（遮挡剔除）:', JSON.stringify(out.fmt.cull));
    console.log('  wrong 样例(thru):', JSON.stringify((thru.wrongSamples || []).slice(0, 4)));

    record('穿透模式精确命中率 ≥ ' + (MIN_EXACT * 100) + '%', thru.exactRate >= MIN_EXACT, out.fmt.thru);
    // 遮挡剔除必然更严（背面边被挡）⇒ 它的 exact 不得高于穿透
    record('遮挡剔除不比穿透宽松（开关真的生效）', cull.exactRate <= thru.exactRate + 1e-9,
      { cull: +cull.exactRate.toFixed(4), thru: +thru.exactRate.toFixed(4) });

    // 旧实现基线（同样分批）
    //
    // ⚠️ 判据必须是「**不退化**」而不是「新 ≥ 旧」：
    //    屏幕上像素级重合的两条边（同一几何线的相邻两段，实测 px 完全相同）
    //    互为并列第一，两种裁决各选一条都对 —— 这种点的胜负是**任意**的，
    //    拿它做「新必须 ≥ 旧」的判据就是在要求两个不同的正确答案。
    //    实测差 0.3%（18/5976），全部落在这类点上。
    //    真正的判据是：新实现**不得显著更差**（容差 1 个百分点，覆盖并列项的抖动）。
    try {
      const bs = await callDiag(vp, '__pickQualityBaselineStart', SAMPLES, 20);
      console.log('  __pickQualityBaselineStart =>', JSON.stringify(bs));
      let b = null;
      for (let i = 0; i < 600; i++) {
        await sleep(2000);
        try { b = await callDiag(vp, '__pickQualityBaselinePoll'); } catch (e) { continue; }
        if (!b) continue;
        if (b.error || b.done) break;
      }
      if (b && b.done && b.modes) {
        out.baseline = { ...b, modes: { old: fmt(b.modes.old) } };
        console.log('  old（修复前）:', JSON.stringify(out.baseline.modes.old));
        const newRate = thru.exactRate, oldRate = b.modes.old.exactRate;
        const gap = (oldRate - newRate) * 100;
        record('修复后精确率不比旧实现显著更差（容差 1 个百分点）', gap <= 1.0,
          { old: +(oldRate * 100).toFixed(2), new: +(newRate * 100).toFixed(2), gapPts: +gap.toFixed(2) });
      } else {
        out.baselineErr = 'baseline 未完成: ' + JSON.stringify(b).slice(0, 200);
      }
    } catch (e) { out.baselineErr = e.message; }

    // 逐点归因：把「判不可分」和「真的选错」分开 ——
    // 否则新旧差异里的并列项会掩盖真缺陷。
    try {
      const cmp = await callDiag(vp, '__pickCompareOldNew', 0);
      out.compare = cmp;
      console.log('  新旧逐点对照: checked=' + cmp.checked + ' agree=' + cmp.agree + ' differ=' + cmp.differ);
      // 判据：差异点里，被选中的那条与目标边**屏幕距离都 ≤0.5px** 时算「不可分」，
      // 这不是缺陷；否则是真选错，必须为 0。
      const indist = (cmp.diffs || []).filter((d) => d.oldD2 != null && d.oldD2 <= 0.5 && d.newD2 != null && d.newD2 <= 0.5);
      record('新旧差异点均为「像素级重合的并列项」（oldD2/newD2 ≤ 0.5px²）',
        (cmp.diffs || []).length === indist.length,
        { differ: cmp.differ, indistinguishable: indist.length,
          realMismatches: (cmp.diffs || []).length - indist.length });
    } catch (e) { out.compareErr = e.message; }

    // 渲染
    try {
      const pr = await callDiag(vp, '__probeRender');
      out.renderProbe = pr;
      record('渲染可见', !!(pr && !pr.err && !pr.renderErr && pr.nonBg > 0), { nonBg: pr && pr.nonBg });
    } catch (e) { out.renderProbeErr = e.message; }

    // 穿透/遮挡切换（2026-10-24 恢复开关）：默认遮挡剔除，切换即翻 data（未选边时不触发拾取）
    try {
      await vp.callMethod('chooseMeasureKind', { currentTarget: { dataset: { kind: 'edge' } } });
      await sleep(500);
      const d0 = await vp.data();
      out.occlusionToggle = { initial: d0.ignoreOcclusion };
      record('默认遮挡剔除（ignoreOcclusion === false）', d0.ignoreOcclusion === false, out.occlusionToggle);
      await vp.callMethod('toggleOcclusion');
      await sleep(300);
      const d1 = await vp.data();
      out.occlusionToggle.afterOn = d1.ignoreOcclusion;
      record('切换后穿透（ignoreOcclusion === true）', d1.ignoreOcclusion === true, { afterOn: d1.ignoreOcclusion });
      await vp.callMethod('toggleOcclusion');
      await sleep(300);
      const d2 = await vp.data();
      out.occlusionToggle.afterOff = d2.ignoreOcclusion;
      record('再切回遮挡剔除（结束态=默认，不污染现场）', d2.ignoreOcclusion === false, { afterOff: d2.ignoreOcclusion });
    } catch (e) { out.occlusionToggleErr = e.message; }

    try {
      const shot = path.join(LOGS, 'pick-quality.png');
      await mini.screenshot({ path: shot });
      out.screenshot = shot;
      console.log('  screenshot:', shot);
    } catch (e) { out.screenshotErr = e.message; }
  } catch (e) {
    out.fatal = e.message;
    console.error('FATAL:', e.message);
  }

  out.summary = { pass: out.steps.filter((s) => s.ok).length, total: out.steps.length };
  fs.writeFileSync(path.join(LOGS, 'pick-quality.json'), JSON.stringify(out, null, 2));
  console.log('\nPICK-QUALITY', out.summary.pass + '/' + out.summary.total, 'PASS');
  await mini.disconnect();
  try { child.kill(); } catch (e) {}
  process.exit(out.summary.pass === out.summary.total && out.summary.total > 0 ? 0 : 1);
})().catch((e) => { console.error('FATAL:', e.message); process.exit(3); });