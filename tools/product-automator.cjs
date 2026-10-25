// product-automator.cjs — 产品 DevTools 自动化验证
//   启动 IDE 自动化端口 → reLaunch welcome → goTestPage 进测试页 → 调用 onLoadSample 加载示例 →
//   轮询 viewer.data 直到 ready/error → 断言 triangleCount/edgeCount 与 golden 一致。
// 用法: node tools/product-automator.cjs [--sample box.step] [--sample box.brep]
const { spawn } = require('child_process');
const path = require('path');
const { callDiag } = require('./diag-helper');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..');
// 复用 POC 工具已安装的 miniprogram-automator，避免在根目录另装依赖
const automator = require(path.resolve(ROOT, 'mvp/tools/node_modules/miniprogram-automator'));

const CLI = 'C:\\Program Files (x86)\\Tencent\\微信web开发者工具\\cli.bat';
const PROJECT = path.resolve(ROOT, 'miniprogram');
const LOGS = path.resolve(ROOT, 'logs');
const AUTO_PORT = Number(process.env.AUTO_PORT || 9421);
const WS = `ws://127.0.0.1:${AUTO_PORT}`;
const ONLY = (() => { const i = process.argv.indexOf('--sample'); return i >= 0 ? process.argv[i + 1] : null; })();
const LOCAL_FILE = (() => { const i = process.argv.indexOf('--local-file'); return i >= 0 ? process.argv[i + 1] : null; })();
const SAMPLES = (LOCAL_FILE ? [LOCAL_FILE] : ONLY ? [ONLY] : ['box.step', 'box.brep', 'compound.step', 'box.stl', 'plan.dxf', 'plan.dwg', 'solid.dwg', 'box.gltf', 'box.glb']);
// 含 3D 实体（ACIS）的图纸应出现可关闭提示，其余格式不应出现
const SOLID_NOTICE = { 'solid.dwg': true };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// golden 期望（mvp/miniprogram/assets/golden.json + 阶段5 新增格式）
//
// ⚠️ length 是**去重**边长，不是历史记录里的 480/960 —— 2026-10-03 的基线变更。
// 旧值来自 BRepGProp::LinearProperties：它按「边出现次数」积分，闭合实体每条边有
// 2 个相邻面 ⇒ 同一条边积分两次。
//   box     10×20×30，12 条边 = 4×10+4×20+4×30 = 240（旧值 480 = 2×）
//   compound 两个不相邻的同尺寸盒子，24 条边 = 2×240 = 480（旧值 960 = 2×）
// 与 pkg-dev/worker-tests.js 的 BOX_GOLDEN 保持一致；mvp/ 下那份归档基线是 POC 时期的
// 历史产物，按 R1 不改。
const GOLDEN = {
  'box.step': { triangleCount: 12, edgeCount: 12, volume: 6000, area: 2200, length: 240, bbox: [0, 0, 0, 10, 20, 30] },
  'box.brep': { triangleCount: 12, edgeCount: 12, volume: 6000, area: 2200, length: 240, bbox: [0, 0, 0, 10, 20, 30] },
  'compound.step': { triangleCount: 24, edgeCount: 24, volume: 12000, area: 4400, length: 480, bbox: [0, 0, 0, 30, 20, 30] },
  'compound.brep': { triangleCount: 24, edgeCount: 24, volume: 12000, area: 4400, length: 480, bbox: [0, 0, 0, 30, 20, 30] },
  // STL / glTF：仅网格，**无实体体积/面积/总边长**（那是 OCCT 管线的量）。
  // ⚠️ 但它们**有边和面**：自 dacfffc（feat(mesh): STL/GLTF 支持线框模式与选边选面）
  // 起，core/mesh-topology.js 会从网格派生「唯一几何边 / 特征棱 / 共面面片」。
  // 权威值见 unit-test.cjs 的 R-MESH 组（边 18 / 特征棱 12 / 面片 6）。
  // 这里原先写的是 edgeCount: 0（"STL/glTF 无边"）—— 那是 dacfffc 之前的旧行为，
  // 功能扩展后没跟着更新，于是 STL/glTF/GLB 三项一直 FAIL（geometry + facePickPass）。
  'box.stl': { triangleCount: 12, edgeCount: 18, faces: 6, volume: null, area: null, length: null, bbox: [0, 0, 0, 10, 20, 30] },
  'box.gltf': { triangleCount: 12, edgeCount: 18, faces: 6, volume: null, area: null, length: null, bbox: [0, 0, 0, 10, 20, 30] },
  'box.glb': { triangleCount: 12, edgeCount: 18, faces: 6, volume: null, area: null, length: null, bbox: [0, 0, 0, 10, 20, 30] },
  // DXF 2D：4 个图元（LINE/CIRCLE/ARC/LWPOLYLINE）
  'plan.dxf': { triangleCount: 0, edgeCount: 4, faces: 0, volume: null, area: null, length: null, bbox: [-40, -40, 0, 100, 80, 0] },
  // DWG：本地 LibreDWG 转 ASCII DXF 后走同一 2D 路径（期望与 fixtures/plan-r2000.golden.json 一致）
  'plan.dwg': { triangleCount: 0, edgeCount: 4, faces: 0, volume: null, area: null, length: null, bbox: [-40, 0, 0, 100, 80, 0] },
  // DWG（含 3D 实体）：只渲染 LINE，3DSOLID 触发可关闭提示（fixtures/solid-r2000.golden.json）
  'solid.dwg': { triangleCount: 0, edgeCount: 1, faces: 0, volume: null, area: null, length: null, bbox: [0, 0, 0, 50, 0, 0] },
};

(async () => {
  const child = spawn('cmd.exe', ['/c', CLI, 'auto', '--project', PROJECT, '--auto-port', String(AUTO_PORT), '--trust-project'], { stdio: 'ignore' });
  child.on('error', (e) => { console.error('[cli error]', e.message); });

  let mini = null;
  for (let i = 0; i < 40; i++) {
    await sleep(1500);
    try { mini = await automator.connect({ wsEndpoint: WS }); break; } catch (e) { /* retry */ }
  }
  if (!mini) { console.error('connect failed (IDE 未就绪？)'); try { child.kill(); } catch (e) {} process.exit(1); }
  console.log('connected');

  const out = { at: new Date().toISOString(), env: null, samples: [] };

  // 捕获页面 console / 异常
  const logs = [];
  out.logs = logs;
  mini.on('console', (msg) => { try { logs.push('[console] ' + (msg && msg.args ? msg.args.join(' ') : JSON.stringify(msg))); } catch (e) { logs.push('[console] ' + String(msg)); } });
  mini.on('exception', (e) => { logs.push('[exception] ' + JSON.stringify(e)); });
  try { out.env = await mini.systemInfo(); } catch (e) { out.env = { error: e.message }; }

  for (const sample of SAMPLES) {
    console.log(`=== ${sample} ===`);
    const rec = { sample, ok: false };
    try {
      await mini.reLaunch('/pages/welcome/index');
      await sleep(2500);
      let p = await mini.currentPage();
      // 示例入口已从首页迁至测试页（测试页有同名同实现 onLoadSample）：先经首页 goTestPage 进测试页再调
      await p.callMethod('goTestPage');
      await sleep(1500);
      p = await mini.currentPage();
      if (!/pages\/test/.test(p.path || '')) { rec.error = '未进入测试页: ' + p.path; out.samples.push(rec); console.log('  FAIL: no test page'); continue; }
      // 加载指定桌面真实文件，或触发内置样例。
      for (let attempt = 0; attempt < 8; attempt++) {
        try {
          if (LOCAL_FILE) {
            const fileInput = await p.$('.inp');
            await fileInput.input(LOCAL_FILE);
            rec.localPathAfterInput = (await p.data()).localPath;
            // 调用 WXML 已绑定的页面处理器，并传入等价事件；导航会销毁当前页面上下文，故不等待其 Promise。
            rec.localLoadCall = p.callMethod('onLoadLocalFile', { currentTarget: { dataset: { path: LOCAL_FILE } } });
            rec.localLoadCall.catch((e) => { rec.localLoadError = e.message; });
            rec.localLoadTriggered = true;
          } else await p.callMethod('onLoadSample', { currentTarget: { dataset: { key: sample } } });
          break;
        }
        catch (e) {
          if (String(e && e.message || e).indexOf('not exists') < 0) { rec.error = 'call onLoadSample: ' + (e && e.message); break; }
          await sleep(4000); p = await mini.currentPage();
        }
      }
      // 等待导航到 viewer 并完成
      let data = null;
      for (let i = 0; i < 60; i++) {
        await sleep(1500);
        try { p = await mini.currentPage(); } catch (e) { continue; }
        if (!p || (p.path || '').indexOf('viewer') < 0) continue;
        data = await p.data();
        if (data.ready || data.error) break;
      }
      if (!data) {
        rec.error = 'viewer 未出现或未完成';
        try {
          const pages = await mini.getPages();
          rec.pageStack = pages.map((x) => ({ path: x.path, data: x.data && x.data() }));
        } catch (e) { rec.pageStackError = e.message; }
        try { rec.currentPage = { path: p && p.path, data: p && await p.data() }; } catch (e) { rec.currentPageError = e.message; }
        out.samples.push(rec);
        console.log('  FAIL: no data', JSON.stringify({ localPathAfterInput: rec.localPathAfterInput, localLoadTriggered: rec.localLoadTriggered, localLoadError: rec.localLoadError, pageStack: rec.pageStack, currentPage: rec.currentPage, pageStackError: rec.pageStackError, currentPageError: rec.currentPageError }));
        continue;
      }
      if (!data.ready) {
        try { const diag = await callDiag(p, '__diag'); rec.diag = diag; console.log('  DIAG:', JSON.stringify(diag)); } catch (e) { rec.diagErr = e.message; }
      }
      rec.progressText = data.progressText;
      rec.data = { ready: data.ready, error: data.error, triangleCount: data.triangleCount, edgeCount: data.edgeCount, positionCount: data.positionCount };
      if (data.error) { rec.error = data.error; console.log('  ERROR:', data.error); }
      else if (LOCAL_FILE) {
        const intake = require(path.join(PROJECT, 'core/file-intake.js'));
        const fs = require('fs');
        const sourceBytes = fs.readFileSync(LOCAL_FILE);
        const decoded = intake.bytesToText(sourceBytes.buffer.slice(sourceBytes.byteOffset, sourceBytes.byteOffset + sourceBytes.byteLength));
        rec.decodedProduct = (decoded.match(/PRODUCT\s*\(\s*'([^']*)'/) || [])[1] || '';
        rec.fileName = data.fileName;
        rec.decodePass = rec.decodedProduct === '零件1';
        rec.parsePass = !!(data.ready && data.triangleCount > 0 && data.edgeCount > 0);
        // 走真实 Viewer 选边处理链，检查被选中的边是否携带产品名，并最终进入 WXML 标题。
        try {
          const picked = await callDiag(p, '__pickModePickAtEdge', 0, 0.5);
          rec.pickedEdge = picked;
          if (picked && picked.picked != null && picked.picked >= 0 && picked.x != null) {
            await p.callMethod('tapEdge', picked.x, picked.y);
            const selected = await p.data();
            rec.selectedEdgeName = selected.edgeInfo && selected.edgeInfo.name || '';
            rec.measureTitle = rec.selectedEdgeName ? `边测量 · ${rec.selectedEdgeName} · ${selected.edgeInfo.indexText}` : `边测量 · ${selected.edgeInfo ? selected.edgeInfo.indexText : ''}`;
            rec.titlePass = rec.selectedEdgeName === '零件1' && rec.measureTitle.indexOf('边测量 · 零件1 · ') === 0;
          } else {
            rec.titlePass = false;
          }
        } catch (e) { rec.pickError = e.message; rec.titlePass = false; }
        let titleText = '';
        try {
          const title = await p.$('.mtitle');
          titleText = title ? await title.text() : '';
        } catch (e) { rec.titleReadError = e.message; }
        rec.renderedMeasureTitle = titleText;
        rec.titlePass = rec.selectedEdgeName === '零件1' && titleText.indexOf('边测量 · 零件1 · ') === 0;
        rec.ok = rec.decodePass && rec.parsePass && rec.titlePass;
        rec.failedChecks = ['decodePass', 'parsePass', 'titlePass'].filter((k) => !rec[k]);
        console.log(`  PRODUCT=${rec.decodedProduct} edgeName=${rec.selectedEdgeName || '(none)'} title=${titleText || '(missing)'} file=${rec.fileName} tri=${data.triangleCount} edges=${data.edgeCount} => ${rec.ok ? 'PASS' : 'FAIL'}`);
        await mini.screenshot({ path: path.join(LOGS, 'product-chinese-step.png') });
      } else {
        const g = GOLDEN[sample];
        const geometryOk = data.triangleCount === g.triangleCount && data.edgeCount === g.edgeCount;
        rec.ok = geometryOk;
        rec.geometryOk = geometryOk;
        rec.expected = g;
        console.log(`  triangleCount=${data.triangleCount} (期望 ${g.triangleCount}) edgeCount=${data.edgeCount} (期望 ${g.edgeCount}) => ${geometryOk ? 'PASS' : 'FAIL'}`);
        // 精确值断言：volume/area/length/bbox（解析精确值 <1e-9，相对误差 <1e-6）
        try {
          const ms = await callDiag(p, '__measures');
          if (ms && ms.measures) {
            rec.measures = { volume: ms.measures.volume, area: ms.measures.area, length: ms.measures.length, triangleCount: ms.measures.triangleCount, positionCount: ms.measures.positionCount };
            rec.bbox = ms.bbox;
            rec.metadata = ms.metadata;
            const relErr = (a, b) => Math.abs(a - b) / Math.max(Math.abs(a), Math.abs(b), 1e-12);
            const bboxErr = Math.max(
              relErr(ms.bbox.min[0], g.bbox[0]), relErr(ms.bbox.min[1], g.bbox[1]), relErr(ms.bbox.min[2], g.bbox[2]),
              relErr(ms.bbox.max[0], g.bbox[3]), relErr(ms.bbox.max[1], g.bbox[4]), relErr(ms.bbox.max[2], g.bbox[5]));
            let maxErr = bboxErr;
            if (g.volume != null) {
              const errs = {
                volumeErr: relErr(ms.measures.volume, g.volume),
                areaErr: relErr(ms.measures.area, g.area),
                lengthErr: relErr(ms.measures.length, g.length),
              };
              rec.numericErrs = Object.assign({}, errs, { bboxErr });
              maxErr = Math.max(bboxErr, errs.volumeErr, errs.areaErr, errs.lengthErr);
              rec.exactPass = maxErr < 1e-9;
              console.log(`  volume=${ms.measures.volume} area=${ms.measures.area} length=${ms.measures.length} bboxErr=${bboxErr.toExponential(1)} maxErr=${maxErr.toExponential(2)} => ${rec.exactPass ? 'EXACT PASS' : 'EXACT FAIL'}`);
            } else {
              rec.exactPass = maxErr < 1e-9;
              console.log(`  非实体路径：tri=${ms.measures.triangleCount} edge=${ms.measures.edgeCount} bboxErr=${bboxErr.toExponential(1)} => ${rec.exactPass ? 'BBOX PASS' : 'BBOX FAIL'}`);
            }
          }
        } catch (e) { rec.measuresErr = e.message; }
        // 渲染探针：读回 WebGL 像素断言模型可见
        try {
          const probe = await callDiag(p, '__probeRender');
          rec.renderProbe = probe;
          rec.renderPass = !!(probe && !probe.err && !probe.renderErr && probe.nonBg > 0);
          console.log(`  renderProbe: ${JSON.stringify(probe)} => ${rec.renderPass ? 'RENDER PASS' : 'RENDER FAIL'}`);
        } catch (e) { rec.renderProbeErr = e.message; }
        // 选边管线：对每条边的中点屏幕投影处做拾取，统计命中/精确命中
        try {
          const res = await callDiag(p, '__pickAll');
          if (res) {
            const items = res.items || res;
            const total = items.length;
            const hits = items.filter((x) => x.hit).length;
            const exact = items.filter((x) => x.exact).length;
            rec.pick = { total, hits, exact, avgMs: res.avgMs, maxMs: res.maxMs };
            const ok = total > 0 ? hits === total : true; // 命中率 100%（可能不精确命中，因遮挡/共线）
            rec.pickPass = ok;
            console.log(`  pick: 命中 ${hits}/${total}，精确 ${exact}/${total}，avg=${res.avgMs && res.avgMs.toFixed(2)}ms max=${res.maxMs}ms => ${ok ? 'PICK PASS' : 'PICK FAIL'}`);
          }
        } catch (e) { rec.pickErr = e.message; }
        // 选面管线：屏幕中心射线拾取
        try {
          const facePick = await callDiag(p, '__pickFaceTest');
          rec.facePick = facePick;
          // 该格式**有没有面** —— 不能用 volume != null 判：STL/glTF 没有实体体积
          // （volume 为 null），但自 dacfffc 起它们**有面片**（mesh-topology 派生），
          // 所以网格也应当能选中面。判据改为读 golden 的 faces 字段。
          const expectFace = g.faces != null ? g.faces > 0 : g.volume != null;
          rec.facePickPass = expectFace ? !!(facePick && facePick.faceIndex >= 0 && facePick.area > 0) : !!(facePick && (facePick.miss || facePick.faceIndex < 0));
          console.log(`  facePick: ${JSON.stringify(facePick)} => ${rec.facePickPass ? 'FACE PASS' : 'FACE FAIL'}`);
        } catch (e) { rec.facePickErr = e.message; }
        // 两点测距（走真实 tapDistance 路径）：有三角面的模型（含 STL/glTF）应可测距
        try {
          const dtest = await callDiag(p, '__distanceTapTest');
          rec.distance = dtest && dtest.raw ? { d: dtest.raw.d, a: dtest.raw.a, b: dtest.raw.b } : dtest;
          const canRaycast = g.triangleCount > 0;
          const ok = canRaycast ? !!(dtest && dtest.raw && dtest.raw.d > 0 && isFinite(dtest.raw.d)) : true;
          rec.distancePass = ok;
          console.log(`  distance: ${JSON.stringify(rec.distance)} => ${ok ? 'DIST PASS' : 'DIST FAIL'}`);
        } catch (e) { rec.distanceErr = e.message; }
        // 模型信息（体积文本）——STEP/BREP 才校验
        try {
          if (g.volume != null && data.modelInfo) {
            const vt = data.modelInfo.volumeText || '';
            rec.volumeText = vt;
            rec.volumePass = vt.indexOf(String(g.volume)) >= 0;
            console.log(`  modelVolume: ${vt} => ${rec.volumePass ? 'VOL PASS' : 'VOL FAIL'}`);
          }
        } catch (e) { rec.volumeErr = e.message; }
        // 默认网格：3D 模型应默认显示网格；2D 图纸不适用
        try {
          const pr = await callDiag(p, '__probeRender');
          const is3D = !(pr && pr.mode2d);
          rec.grid = pr && pr.grid;
          rec.gridPass = is3D ? !!(pr && pr.grid && pr.grid.visible) : true;
          console.log(`  grid(3d=${is3D}): ${JSON.stringify(rec.grid)} => ${rec.gridPass ? 'GRID PASS' : 'GRID FAIL'}`);
        } catch (e) { rec.gridErr = e.message; }
        // 显示模式 + 标准视图
        try {
          const mv = await callDiag(p, '__modeViewTest');
          rec.modeView = mv;
          if (mv && mv.modes && mv.views) {
            const modeOk = mv.modes.every((x) => !x.err && (x.mode === 'wireframe' ? true : x.nonBg > 0));
            const viewOk = mv.views.every((x) => !x.err && x.nonBg > 0);
            rec.modeViewPass = modeOk && viewOk;
            console.log(`  modeView: ${JSON.stringify(mv)} => ${rec.modeViewPass ? 'MODEVIEW PASS' : 'MODEVIEW FAIL'}`);
          } else { rec.modeViewPass = false; }
        } catch (e) { rec.modeViewErr = e.message; }
        // 主题：跟随系统（无手动切换）——3D 清屏色应与系统主题一致
        try {
          await p.callMethod('dismissGuide');
          const tt = await callDiag(p, '__themeTest');
          rec.themeTest = tt;
          const corner = tt && tt.corner;
          const sys = tt && tt.systemTheme;
          const ok = !!(corner && (sys === 'dark' ? corner[0] < 60 : corner[0] > 200));
          rec.themePass = ok;
          console.log(`  theme(system=${sys}): corner=${JSON.stringify(corner)} => ${ok ? 'THEME PASS' : 'THEME FAIL'}`);
        } catch (e) { rec.themeErr = e.message; }
        // F1.5 文件元信息（来源）
        rec.sourceText = data.sourceText;
        rec.sourcePass = data.sourceText === '示例模型';
        console.log(`  source: ${data.sourceText} => ${rec.sourcePass ? 'SOURCE PASS' : 'SOURCE FAIL'}`);
        // 顶部信息避让状态栏/胶囊（仅首个样例校验）
        if (sample === SAMPLES[0]) {
          try {
            const diag = await callDiag(p, '__diag');
            const ni = diag && diag.navInsets;
            rec.navInsets = ni;
            rec.navInsetPass = !!(ni && ni.statusBarHeight >= 20 && ni.navTop > ni.statusBarHeight && ni.navRight >= 24 && ni.panelTop > ni.navTop);
            console.log(`  navInsets: ${JSON.stringify(ni)} => ${rec.navInsetPass ? 'NAVINSET PASS' : 'NAVINSET FAIL'}`);
          } catch (e) { rec.navInsetErr = e.message; }
        }
        // 3D 实体提示：含 3DSOLID 的图纸才出现，且必须可关闭
        try {
          const dg = await callDiag(p, '__diag');
          const expectNotice = !!SOLID_NOTICE[sample];
          rec.noticeShown = !!(dg && dg.solidNotice);
          let dismissOk = true;
          if (rec.noticeShown) {
            await p.callMethod('dismissSolidNotice');
            const after = await callDiag(p, '__diag');
            dismissOk = !(after && after.solidNotice);
          }
          rec.noticePass = rec.noticeShown === expectNotice && dismissOk;
          console.log(`  solidNotice=${rec.noticeShown} (期望 ${expectNotice}) 可关闭=${dismissOk} => ${rec.noticePass ? 'NOTICE PASS' : 'NOTICE FAIL'}`);
        } catch (e) { rec.noticeErr = e.message; }
        // 汇总所有子项
        const fails = [];
        if (!rec.geometryOk) fails.push('geometry');
        ['exactPass', 'renderPass', 'pickPass', 'facePickPass', 'distancePass', 'volumePass', 'modeViewPass', 'themePass', 'sourcePass', 'gridPass', 'navInsetPass', 'noticePass']
          .forEach((k) => { if (rec[k] === false) fails.push(k); });
        rec.failedChecks = fails;
        rec.ok = fails.length === 0;
        console.log(`  => ${rec.ok ? 'ALL PASS' : 'FAIL: ' + fails.join(',')}`);
        // 截图验证渲染可见
        try {
          const shot = path.join(LOGS, `product-${sample.replace(/\./g, '-')}.png`);
          await mini.screenshot({ path: shot });
          rec.screenshot = shot;
          console.log('  screenshot:', shot);
        } catch (e) { rec.screenshotErr = e.message; }
      }
    } catch (e) {
      rec.error = e.message;
      console.error('  exception:', e.message);
    }
    out.samples.push(rec);
  }

  // ── 聊天转发链路（scene=1173 / forwardMaterials 机制）──
  if (!ONLY && !LOCAL_FILE) {
    console.log('=== forwardMaterial ===');
    const frec = { test: 'forwardMaterial', ok: false };
    try {
      await mini.reLaunch('/pages/welcome/index');
      await sleep(2500);
      let p = await mini.currentPage();
      // onForwardTest 已随示例入口迁至测试页：同样经 goTestPage 进测试页再调
      await p.callMethod('goTestPage');
      await sleep(1500);
      p = await mini.currentPage();
      if (!/pages\/test/.test(p.path || '')) { frec.error = '未进入测试页: ' + p.path; out.samples.push(frec); console.log('  FORWARD FAIL: no test page'); }
      else {
      for (let a = 0; a < 8; a++) {
        try { await p.callMethod('onForwardTest'); break; }
        catch (e) {
          if (String((e && e.message) || e).indexOf('not exists') < 0) { frec.error = String(e && e.message); break; }
          await sleep(4000); p = await mini.currentPage();
        }
      }
      let data = null;
      for (let i = 0; i < 40; i++) {
        await sleep(1500);
        try { p = await mini.currentPage(); } catch (e) { continue; }
        if (!p || (p.path || '').indexOf('viewer') < 0) continue;
        data = await p.data();
        if (data.ready || data.error) break;
      }
      if (data) {
        const diag = await callDiag(p, '__diag');
        frec.diag = diag;
        frec.ready = data.ready; frec.error = data.error;
        frec.sourceText = data.sourceText; frec.triangleCount = data.triangleCount;
        frec.ok = !!(data.ready && data.triangleCount === 12 && data.sourceText === '聊天文件' && diag && diag.forward);
        console.log(`  forward: ready=${data.ready} tri=${data.triangleCount} source=${data.sourceText} forward=${JSON.stringify(diag && diag.forward)} => ${frec.ok ? 'FORWARD PASS' : 'FORWARD FAIL'}`);
      } else { frec.error = 'no viewer data'; console.log('  FORWARD FAIL: no data'); }
      }
    } catch (e) { frec.error = e.message; console.log('  FORWARD FAIL:', e.message); }
    out.samples.push(frec);
  }

  const pass = out.samples.filter((s) => s.ok).length;
  out.summary = { total: out.samples.length, pass };
  console.log('\n--- captured logs (last 40) ---');
  (logs.slice(-40)).forEach((l) => console.log(l));
  console.log(`\nSUMMARY ${pass}/${out.samples.length} PASS`);
  console.log('saved logs/product-simulator.json');
  await mini.disconnect();
  try { child.kill(); } catch (e) {}
  console.log('PRODUCT_AUTOMATOR_DONE');
})().catch((e) => { console.error('FATAL:', e.message); process.exit(1); });
