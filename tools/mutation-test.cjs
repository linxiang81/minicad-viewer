// mutation-test.cjs — 证明「改指到 module 源码」的那些守护**还有牙**。
//
// 背景：A/B/F 三项把逻辑搬进 module 后，tools/unit-test.cjs 里一批源码级
// regex 断言也跟着改指了新位置。改指有三种坏法：
//   ① 指错文件（断言对着一份没人改的副本白过）
//   ② 指对了但正则写虚（任何内容都能匹配）
//   ③ 指对了、也匹配，但**已经不覆盖真正的生产路径**（比如搬到 module 后
//      页面其实还在用旧的实现）
// 静态看源码分不出来，只能**故意把生产代码改坏**，看守护会不会叫。
//
// 做法：把 miniprogram/ 与 tools/unit-test.cjs 复制到 .tmp/ 下的一次性沙箱，
// 逐个施加「真实世界会发生的退化」，跑单测，断言对应守护确实变红。
//
// 用法: node tools/mutation-test.cjs
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const SANDBOX = path.join(ROOT, '.tmp', 'mutation');

// ── 退化清单 ──
const MUTATIONS = [
  {
    id: 'M1-slop-default',
    file: 'miniprogram/core/pick-core.js',
    from: 'Math.max(1e-4, R * 0.2)',
    to: 'Math.max(1e-4, R * 0.3)',
    expect: ['遮挡容差默认 R*0.2'],
  },
  {
    id: 'M2-tolerance-14',
    file: 'miniprogram/core/pick-core.js',
    from: 'tolerance: 14',
    to: 'tolerance: 18',
    expect: ['默认命中半径仍是实测过的 14px'],
  },
  {
    id: 'M3-naive-lerp',
    file: 'miniprogram/core/pick-core.js',
    from: 'const wa2 = (1 - t) / aw, wb2 = t / bw;',
    to: 'const wa2 = (1 - t), wb2 = t;',
    expect: ['最近点深度用 1/w 空间插值'],
  },
  {
    id: 'M4-nonmonotonic-tiebreak',
    file: 'miniprogram/core/pick-core.js',
    from: 'if (r.d2 < bestD2 || (r.d2 === bestD2 && r.depth < bestDepth)) {',
    to: 'if (r.d2 < bestD2 - 4 || (r.d2 < bestD2 + 4 && r.depth < bestDepth)) {',
    expect: ['裁决严格单调于屏幕距离'],
  },
  {
    id: 'M5-w-row-convention',
    file: 'miniprogram/core/pick-core.js',
    from: 'const w = m[3] * x + m[7] * y + m[11] * z + m[15];',
    to: 'const w = m[0] * x + m[4] * y + m[8] * z + m[12];',
    expect: ['生产投影的 w 取第 3 行'],
  },
  {
    id: 'M6-default-pierce',
    file: 'miniprogram/core/pick-core.js',
    from: 'ignoreOcclusion: true',
    to: 'ignoreOcclusion: false',
    expect: ['core 默认仍穿透'],
  },
  {
    id: 'M7-factory-drops-ensurePkgCad',
    file: 'miniprogram/core/bridge-factory.js',
    from: 'try { if (app && app.ensurePkgCad) await app.ensurePkgCad(); } catch (_) {}',
    to: '/* 故意删掉 ensurePkgCad */',
    expect: ['工厂在第一次 ensureReady 之前确保 pkg-cad'],
  },
  {
    id: 'M8-diag-single-mode',
    file: 'miniprogram/core/pick-diagnostics.js',
    from: "key: 'thru'",
    to: "key: 'onlyMode'",
    expect: ['__pickQuality 覆盖两种遮挡模式'],
  },
  {
    id: 'M9-diag-loses-ambiguity-audit',
    file: 'miniprogram/core/pick-diagnostics.js',
    from: 'function __pickAmbiguityAudit(ctx,',
    to: 'function __pickAmbiguityAuditX(ctx,',
    expect: ['歧义审计'],
  },
  {
    id: 'M10-toggle-norepick',
    file: 'miniprogram/pages/viewer/index.js',
    // 删行→注释形态：stripComments 后重投守护必须抓到（注释喂饱=断言失明）
    // ⚠️ 重投逻辑已抽成共享方法 repickLastTap（两处调用点写同一行字面量会让
    //    退化打到先出现的那行 ⇒ 守护失声）。锚点必须指向**唯一**的那一行。
    from: '    if (this.data.edgeInfo && this._lastTap) this.tapEdge(this._lastTap[0], this._lastTap[1]);',
    to: '    // 切换后不重投',
    expect: ['按最近触点重投'],
  },
  {
    id: 'M11-diag-loses-multiview',
    file: 'miniprogram/core/pick-diagnostics.js',
    from: 'function __pickQualityViews(ctx,',
    to: 'function __pickQualityViewsX(ctx,',
    expect: ['提供多视角选边量测'],
  },
  {
    id: 'M12-comment-only-ensurePkgCad',
    file: 'miniprogram/core/bridge-factory.js',
    // 注释里保留名字、真调用删掉：注释不得喂饱守护
    from: 'try { if (app && app.ensurePkgCad) await app.ensurePkgCad(); } catch (_) {}',
    to: '// try { if (app && app.ensurePkgCad) await app.ensurePkgCad(); } catch (_) {}',
    expect: ['工厂在第一次 ensureReady 之前确保 pkg-cad'],
  },
  {
    id: 'M13-diag-export-dropped',
    file: 'miniprogram/core/pick-diagnostics.js',
    // 导出表里删掉一项：运行时守卫必须发现「诊断名不在 module 里了」
    from: '__pickOcclusionBlame,',
    to: '',
    expect: ['基线里的每个诊断方法都搬进了 module 且可调用'],
  },
  {
    id: 'M14-diag-function-commented-out',
    file: 'miniprogram/core/pick-diagnostics.js',
    // 整块注释掉 + 从导出表里摘掉：源码正则会失明（`function __x(` 的字样还在），
    // 运行时守卫必须抓住「这个诊断名不再可调用」
    commentOut: { name: '__pickQualityViews', alsoRemoveExport: true },
    expect: ['基线里的每个诊断方法都搬进了 module 且可调用'],
  },
  {
    id: 'M15-page-duplicates-diag-method',
    file: 'miniprogram/pages/viewer/index.js',
    // 页面把诊断方法又抄了一份：两处实现 ⇒ 只有一处被调用 ⇒ 漂移
    from: '  clearPanel() {',
    to: '  __pickQualityViews() { return null; },\n  clearPanel() {',
    expect: ['页面只剩分发器'],
  },
  {
    id: 'M16-page-default-thru',
    file: 'miniprogram/pages/viewer/index.js',
    from: 'ignoreOcclusion: false,',
    to: 'ignoreOcclusion: true,',
    expect: ['页面默认遮挡剔除'],
  },
  {
    id: 'M17-wxml-drops-toggle',
    file: 'miniprogram/pages/viewer/index.wxml',
    from: 'bindtap="toggleOcclusion"',
    to: '',
    expect: ['有穿透开关接线'],
  },
  {
    id: 'M18-page-loses-lastTap',
    file: 'miniprogram/pages/viewer/index.js',
    // 注释形态删行：stripComments 后守护必须抓到
    from: 'this._lastTap = [x, y];',
    to: '// this._lastTap = [x, y];',
    expect: ['记录最近触点'],
  },
  // ── R-VIEW / R-ORBIT：7 视图 + up 覆盖 + 「拖到一定角度就拖不动」的根因 ──
  // 这一组守护对应的用户症状是「切到上视图后画面翻转 / 侧躺」与
  // 「拖动绕工件查阅时，拖到一定角度就拖不动了」，**没有任何报错**，
  // 也没有任何数值测试会红 ⇒ 只能靠源码级守护 + 运行时数值断言钉住机制。
  //
  // ⚠️ 姿态模型已从 (az, el) 球坐标改为「视线 dir + 屏幕上方 up」的刚体帧
  //    （render/orbit.js）⇒ 这里的锚点也跟着改指到新结构。
  {
    id: 'M19-view-drops-rigid-rotation',
    file: 'miniprogram/render/viewer-render.js',
    // 拖拽不再走刚体帧旋转（dir 与 up 一起转）⇒ up 不再跟着视线走
    // ⇒ up 与视线可能平行 ⇒ lookAt 退化 ⇒ 画面 180° 翻转。
    from: '      const f = orbitMath.rotateFrame(',
    to: '      const f = { dir: [orbit.dir.x, orbit.dir.y, orbit.dir.z], up: [orbit.up.x, orbit.up.y, orbit.up.z] }; const _unused = (',
    expect: ['R-VIEW touchMove 旋转走 orbitMath.rotateFrame'],
  },
  {
    id: 'M20-view-bottom-loses-up',
    file: 'miniprogram/render/viewer-render.js',
    // 下视图丢掉 up 覆盖：视线与世界 up 平行 ⇒ lookAt 只能靠 1e-4 扰动兜底 ⇒ 朝向不可预期
    from: "case 'bottom': dir = [0, -1, 0]; up = [0, 0, 1]; break;",
    to: "case 'bottom': dir = [0, -1, 0]; break;",
    expect: ['R-VIEW 下视图 up 覆盖为 (0,0,1)'],
  },
  {
    id: 'M21-view-top-up-flipped',
    file: 'miniprogram/render/viewer-render.js',
    // 上视图 up 方向写反：画面上下颠倒
    from: "case 'top': dir = [0, 1, 0]; up = [0, 0, -1]; break;",
    to: "case 'top': dir = [0, 1, 0]; up = [0, 0, 1]; break;",
    expect: ['R-VIEW 上视图 up 覆盖为 (0,0,-1)'],
  },
  {
    id: 'M22-view-fitview-keeps-orientation',
    file: 'miniprogram/render/viewer-render.js',
    // 适配不复位姿态：适配回等轴视角后朝向仍是翻转过的
    from: '    setFrameFromDir(ISO_DIR, null);',
    to: '    // setFrameFromDir(ISO_DIR, null);',
    expect: ['R-VIEW fitView 复位姿态'],
  },
  {
    id: 'M23-view-applycamera-hardcodes-up',
    file: 'miniprogram/render/viewer-render.js',
    // applyCamera 写死世界 up：上/下视图的覆盖等于没做
    from: 'camera.up.set(orbit.up.x, orbit.up.y, orbit.up.z);',
    to: 'camera.up.set(0, 1, 0);',
    expect: ['R-VIEW applyCamera 不再写死 camera.up.set(0, 1, 0)', 'R-VIEW applyCamera 使用 orbit.up 覆盖'],
  },
  {
    id: 'M24-view-cycle-shrinks-to-4',
    file: 'miniprogram/pages/viewer/index.js',
    // 循环数组缩回 4 项：后视/右视/下视再也切不到
    from: "const order = ['iso', 'front', 'left', 'back', 'right', 'top', 'bottom'];",
    to: "const order = ['iso', 'front', 'top', 'left'];",
    expect: ['R-VIEW cycleView 循环顺序为等轴/前/左/后/右/上/下'],
  },
  {
    id: 'M25-view-wxml-label-changed',
    file: 'miniprogram/pages/viewer/index.wxml',
    // 按钮文案被改：用户看到的名字与循环顺序对不上
    from: "viewDir==='top'?'上视'",
    to: "viewDir==='top'?'俯视图'",
    expect: ['R-VIEW 视图按钮文案用词为前视/左视/后视/右视/上视/下视'],
  },
  {
    id: 'M26-view-setview-loses-bottom',
    file: 'miniprogram/render/viewer-render.js',
    // setView 里 bottom 分支被改名：视图集合少一个（页面循环仍会切到它 ⇒ 静默失效）
    from: "case 'bottom': dir = [0, -1, 0]; up = [0, 0, 1]; break;",
    to: "case 'bottomView': dir = [0, -1, 0]; up = [0, 0, 1]; break;",
    expect: ['R-VIEW setView 覆盖 7 个视图名', 'R-VIEW 下视图 up 覆盖为 (0,0,1)'],
  },
  {
    id: 'M27-view-label-back-to-3chars',
    file: 'miniprogram/pages/viewer/index.wxml',
    // 把两字文案改回三字：按钮不等宽了，且「前视图」与循环顺序描述对不上
    from: "viewDir==='front'?'前视'",
    to: "viewDir==='front'?'前视图'",
    expect: ['R-VIEW 视图按钮文案用词为前视/左视/后视/右视/上视/下视', 'R-VIEW 视图按钮文案全部两字'],
  },
  // ── R-ORBIT：把「俯仰硬钳制」重新引入（本次修复的根因）──
  {
    id: 'M44-orbit-reintroduces-pitch-clamp',
    file: 'miniprogram/render/viewer-render.js',
    // 重新引入旧版的俯仰硬钳制：拖到极点画面就停住 ⇒「拖到一定角度就拖不动」
    from: '      orbit.dir.set(f.dir[0], f.dir[1], f.dir[2]);',
    to: '      const EPS = 0.05; const el = Math.acos(Math.max(-1, Math.min(1, f.dir[1]))); const cl = Math.max(EPS, Math.min(Math.PI - EPS, el)); const s = Math.sin(cl); const ax = Math.atan2(f.dir[2], f.dir[0]); f.dir = [s * Math.cos(ax), Math.cos(cl), s * Math.sin(ax)];\n      orbit.dir.set(f.dir[0], f.dir[1], f.dir[2]);',
    expect: ['R-ORBIT 连续上拖 400 帧无任何一帧冻结', 'R-VIEW 渲染层不再有俯仰角硬钳制'],
  },
  {
    id: 'M45-orbit-breaks-orthogonality',
    file: 'miniprogram/render/orbit.js',
    // up 不再跟着 dir 一起转（只转 dir）⇒ up 与 dir 不再正交 ⇒ lookAt 退化
    from: '  nd = rotateAxis(nd, right, angV);\n  nu = rotateAxis(nu, right, angV);',
    to: '  nd = rotateAxis(nd, right, angV);',
    expect: ['R-ORBIT 拖动全程 dir·up ≈ 0'],
  },
  {
    id: 'M46-orbit-wrong-iso-constant',
    file: 'miniprogram/render/viewer-render.js',
    // 等轴常量写错 ⇒ 打开文件时的初始机位与历史版本不同（用户以为模型歪了）
    from: 'const ISO_DIR = [0.6123724356957945, 0.5, 0.6123724356957945];',
    to: 'const ISO_DIR = [0.5773502691896258, 0.5773502691896258, 0.5773502691896258];',
    expect: ['R-ORBIT ISO_DIR 常量存在且与旧版 (az=PI/4, el=PI/3) 等价'],
  },
  {
    id: 'M28-occlusion-btn-loses-mesh',
    file: 'miniprogram/pages/viewer/index.wxml',
    // 穿透按钮的门槛退回 occt-only：网格用户被锁在「遮挡剔除」模式却没有开关
    from: "<view wx:if=\"{{(modelKind==='occt' || modelKind==='mesh') && !liteMode}}\" class=\"tbtn {{ignoreOcclusion?'on':''}}\" bindtap=\"toggleOcclusion\">穿透</view>",
    to: "<view wx:if=\"{{modelKind==='occt' && !liteMode}}\" class=\"tbtn {{ignoreOcclusion?'on':''}}\" bindtap=\"toggleOcclusion\">穿透</view>",
    expect: ['R-PICK 穿透按钮门槛与选边入口同门槛'],
  },
  {
    id: 'M29-measure-btn-loses-mesh',
    file: 'miniprogram/pages/viewer/index.wxml',
    // 选边入口的门槛退回 occt-only：两处门槛不再一致（穿透按钮仍含网格）
    from: "{{(modelKind==='occt' || modelKind==='mesh') && !liteMode ? (measureKind==='face'",
    to: "{{modelKind==='occt' && !liteMode ? (measureKind==='face'",
    expect: ['R-PICK 穿透按钮门槛与选边入口同门槛'],
  },
  // ── R-PROJ：透视 / 平行（正交）投影切换 ──
  // 用户症状是「切到平行后画面不对」——不报错、无任何测试会红：
  //   按钮位置错 / 默认不是透视 / 页面不下发 / 轴向深度方向反 / 缩放方向反 / 射线写死透视相机
  {
    id: 'M30-proj-btn-moved-after-grid',
    file: 'miniprogram/pages/viewer/index.wxml',
    // 投影按钮被挪到网格按钮后面：需求指定的位置（网格前面）被破坏
    from: `      <view wx:if="{{modelKind!=='dxf'}}" class="tbtn {{projection==='orthographic'?'on':''}}" bindtap="toggleProjection">
        {{projection==='orthographic'?'平行':'透视'}}
      </view>
      <view wx:if="{{modelKind!=='dxf'}}" class="tbtn {{gridOn?'on':''}}" bindtap="toggleGrid">网格</view>`,
    to: `      <view wx:if="{{modelKind!=='dxf'}}" class="tbtn {{gridOn?'on':''}}" bindtap="toggleGrid">网格</view>
      <view wx:if="{{modelKind!=='dxf'}}" class="tbtn {{projection==='orthographic'?'on':''}}" bindtap="toggleProjection">
        {{projection==='orthographic'?'平行':'透视'}}
      </view>`,
    expect: ['R-PROJ 投影按钮排在网格按钮前面'],
  },
  {
    id: 'M31-proj-default-not-perspective',
    file: 'miniprogram/pages/viewer/index.js',
    // 默认投影改成平行：需求要求默认透视视图
    from: "projection: 'perspective',",
    to: "projection: 'orthographic',",
    expect: ['R-PROJ 页面初始投影为透视'],
  },
  {
    id: 'M32-proj-page-loses-setprojection',
    file: 'miniprogram/pages/viewer/index.js',
    // 页面只改状态、不下发渲染层 ⇒ 按钮点了没反应（装饰性开关）
    from: 'this.viewer && this.viewer.setProjection(p);',
    to: '// this.viewer && this.viewer.setProjection(p);',
    expect: ['R-PROJ toggleProjection 把投影写回页面状态并下发给渲染层'],
  },
  {
    id: 'M33-proj-depth-axis-direction-flipped',
    file: 'miniprogram/render/viewer-render.js',
    // 轴向深度方向取反（不 negate）：与 Raycaster 的 hit.distance 反向
    // ⇒ 「更近」被判成「更深」⇒ 遮挡剔除完全失效（可见的边选不中）
    from: 'return viewDir(_depthAxis).negate();',
    to: 'return viewDir(_depthAxis);',
    expect: ['R-PROJ 深度轴向方向为 camera→target'],
  },
  {
    id: 'M34-proj-zoom-direction-flipped',
    file: 'miniprogram/render/viewer-render.js',
    // 缩放方向反了：zoom>1（拉远）却让可见半高变小 ⇒ 双指捏合变成拉远
    from: 'return Math.max(1e-6, baseHalfH * zoomFactor);',
    to: 'return Math.max(1e-6, baseHalfH / zoomFactor);',
    expect: ['R-PROJ 正交取景半高随缩放系数**增大**而增大'],
  },
  {
    id: 'M35-proj-ray-hardcodes-perspective',
    file: 'miniprogram/render/viewer-render.js',
    // 拾取射线写死透视相机：正交下射线方向错 ⇒ 选边/选面整体错位（且不报错）
    from: '_occRay.setFromCamera(_occNdc, activeCamera());',
    to: '_occRay.setFromCamera(_occNdc, camera);',
    expect: ['R-PROJ frontSurfaceDepth 用生效相机发射线'],
  },
  {
    id: 'M36-proj-wxml-drops-button',
    file: 'miniprogram/pages/viewer/index.wxml',
    // 投影按钮被整个删掉
    from: 'bindtap="toggleProjection"',
    to: '',
    expect: ['R-PROJ WXML 有投影切换按钮且有网格按钮'],
  },
  {
    id: 'M37-proj-dxf-not-shortcircuit',
    file: 'miniprogram/pages/viewer/index.js',
    // DXF 也允许切投影：2D 图纸没有投影概念 ⇒ 渲染层会拿到不存在的语义
    from: "if (this.data.modelKind === 'dxf') return;",
    to: '// DXF 也允许切投影',
    expect: ['R-PROJ toggleProjection 对 DXF（2D）无操作'],
  },
  {
    id: 'M38-proj-loses-repick',
    file: 'miniprogram/pages/viewer/index.js',
    // 投影切换后不重投：屏幕上的边位置变了，旧高亮对不上画面 ⇒ 选中状态陈旧
    from: '    this.repickLastTap();\n  },\n\n  // 穿透/遮挡切换',
    to: '    // 不重投\n  },\n\n  // 穿透/遮挡切换',
    expect: ['R-PROJ toggleProjection 切换后走重投链路'],
  },
  {
    id: 'M39-proj-ortho-skips-radius',
    file: 'miniprogram/render/viewer-render.js',
    // 正交下不更新 orbit.radius：radius 决定相机距离 ⇒ near/far。
    // 切投影时相机距离跳变 ⇒ near/far 突变 ⇒ 可能把模型裁掉（画面空白）。
    from: `  function applyZoomFactor() {
    const fov = FOV * Math.PI / 180;
    const baseDist = baseHalfH / Math.tan(fov / 2);
    orbit.radius = baseDist * zoomFactor;
  }`,
    to: `  function applyZoomFactor() {
    if (projection === 'orthographic') return;
    const fov = FOV * Math.PI / 180;
    const baseDist = baseHalfH / Math.tan(fov / 2);
    orbit.radius = baseDist * zoomFactor;
  }`,
    expect: ['R-PROJ applyZoomFactor 无条件更新 orbit.radius'],
  },
  {
    id: 'M40-probe-face-ray-hardcodes-perspective',
    file: 'miniprogram/render/viewer-render.js',
    // 探选的 pickFaceAt 写死透视相机（合并探选分支时带入的）：
    // 平行投影下射线方向错误 ⇒ 探选扫选出来的面全错
    from: '    _ray.setFromCamera(_ndc, activeCamera());\n    let hits = [];\n    try { hits = _ray.intersectObject(solidMesh, false); } catch (e) { hits = []; }\n    if (!hits.length) return null;\n    const hit = hits[0];\n    const f = faceOfTriangle(hit.faceIndex);\n    // STL/glTF 无 OCCT 面：合成伪面（无面片可高亮，faceIndex 仍是 -1）',
    to: '    _ray.setFromCamera(_ndc, camera);\n    let hits = [];\n    try { hits = _ray.intersectObject(solidMesh, false); } catch (e) { hits = []; }\n    if (!hits.length) return null;\n    const hit = hits[0];\n    const f = faceOfTriangle(hit.faceIndex);\n    // STL/glTF 无 OCCT 面：合成伪面（无面片可高亮，faceIndex 仍是 -1）',
    expect: ['R-PROJ 全部 setFromCamera 调用点都用生效相机'],
  },
  {
    id: 'M41-probe-no-initial-pick',
    file: 'miniprogram/pages/viewer/index.js',
    // 回归：进入探选态（就绪）时**不**做初始探选。
    // 退化后果：按住不动就绪后什么都不发生 —— 屏幕无候选高亮，
    // _probeLastEdge/_probeLastFace 为空 ⇒ 抬手时回落链只能退到
    // 「进入探选前已选中的那条」⇒ 用户必须先挪一下手才选得中。
    from: '      // 就绪瞬间**立刻**做一次探选（不等手指移动）。\n      this._requestInitialProbePick();',
    to: '      // 就绪瞬间不做初始探选（退化）',
    expect: ['R-PROBE 就绪（probing）时立刻提交一次探选（不等手指移动）'],
  },
  {
    id: 'M42-probe-initial-pick-uses-start-point',
    file: 'miniprogram/pages/viewer/index.js',
    // 初始探选取**按下点**而不是当前手指位置：
    // 用户在预备期（0.6s 内）手指已经挪开，就绪后探选仍打在原处 ⇒ 候选错位。
    from: '    const p = this.probe.getLastPoint();\n    const x = p.x, y = p.y;',
    to: '    const x = this.touchStart ? this.touchStart.x : 0;\n    const y = this.touchStart ? this.touchStart.y : 0;',
    expect: ['R-PROBE 初始探选取状态机记录的当前手指位置（getLastPoint）'],
  },
  {
    id: 'M43-probe-arming-does-not-track-point',
    file: 'miniprogram/core/probe-select.js',
    // 预备期不更新 lastX/lastY ⇒ getLastPoint() 永远给按下点
    // ⇒ 初始探选落在按下点而不是手指实际位置。
    from: '      // 预备期也要记住**当前**手指位置（不只是按下点）。\n      // 为什么：就绪瞬间要立刻做一次探选，用的是当时的实际手指位置；\n      // 若这里不更新，getLastPoint() 只会给出按下点 ⇒ 探选打在偏掉的位置上。\n      lastX = x; lastY = y;',
    to: '      // 预备期不记录当前位置（退化）',
    expect: ['R-PROBE 预备期移动后 getLastPoint 反映最新手指位置（初始探选才准）'],
  },
];

function sh(cmd, args, cwd) {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function sandbox() {
  fs.rmSync(SANDBOX, { recursive: true, force: true });
  fs.mkdirSync(SANDBOX, { recursive: true });
  fs.cpSync(path.join(ROOT, 'miniprogram'), path.join(SANDBOX, 'miniprogram'), { recursive: true });
  // 单测还会读 tools/ 下的夹具（DWG golden 等），整个 tools/ 一起搬过来
  fs.cpSync(path.join(ROOT, 'tools'), path.join(SANDBOX, 'tools'), {
    recursive: true,
    filter: (src) => src.indexOf('node_modules') < 0,
  });
}

function runTests() {
  try {
    const out = sh(process.execPath, [path.join(SANDBOX, 'tools', 'unit-test.cjs')], SANDBOX);
    return { out, rc: 0 };
  } catch (e) {
    return { out: (e.stdout || '') + (e.stderr || ''), rc: e.status === undefined ? -1 : e.status };
  }
}

function failingLines(out) {
  return out.split('\n').filter((l) => l.includes('FAIL '));
}

// 整块注释掉某个函数：注释掉从 `function <name>(` 到其**配对收尾**的所有行。
// （只注释首行会把函数体留在模块顶层 ⇒ 语法错误，那是「另一种坏」，不是这里要测的；
//   也不能用「第一个 `}`」来找收尾 —— 嵌套块的 `}` 缩进更浅，会提前收尾。）
function commentOutFunction(lines, name) {
  const start = lines.findIndex((l) => new RegExp('^\\s*(async\\s+)?function\\s+' + name + '\\s*\\(').test(l));
  if (start < 0) return null;
  let depth = 0;
  let opened = false;
  let end = -1;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i].replace(/'[^']*'/g, "''").replace(/"[^"]*"/g, '""');
    for (const ch of line) {
      if (ch === '{') { depth++; opened = true; }
      else if (ch === '}') { depth--; }
    }
    if (opened && depth === 0) { end = i; break; }
  }
  if (end < 0) return null;
  const out = lines.slice();
  for (let i = start; i <= end; i++) out[i] = '// ' + out[i];
  return { text: out.join('\n'), span: [start, end] };
}

// 基线：未施加任何退化时必须全绿
sandbox();
const base = runTests();
const baseFail = failingLines(base.out);
console.log(`基线（未改坏）：${base.rc === 0 && baseFail.length === 0 ? '全绿' : '异常 FAIL ' + baseFail.length + ' 条'}`);
if (baseFail.length) {
  baseFail.forEach((l) => console.log('  ' + l.trim()));
  console.log('基线就不绿 ⇒ 沙箱环境有问题，突变测试无效');
  process.exit(2);
}

let bad = 0;
for (const m of MUTATIONS) {
  const target = path.join(SANDBOX, m.file);
  const original = fs.readFileSync(target, 'utf8');
  let mutated = null;
  if (m.commentOut) {
    const r = commentOutFunction(original.split('\n'), m.commentOut.name);
    if (!r) {
      console.log(`  [${m.id}] SKIP — 找不到可注释的函数 ${m.commentOut.name}`);
      bad++;
      continue;
    }
    mutated = r.text;
    if (m.commentOut.alsoRemoveExport) {
      // 导出表里也摘掉，否则 module 加载即 ReferenceError（那是另一种坏，
      // 会让运行时守卫根本没机会跑）
      mutated = mutated.replace(new RegExp('\\b' + m.commentOut.name + ',', 'g'), '');
    }
  } else {
    if (original.indexOf(m.from) < 0) {
      console.log(`  [${m.id}] SKIP — 退化锚点未命中（源已变，锚点过时）: ${m.from}`);
      bad++;
      continue;
    }
    mutated = original.replace(m.from, m.to);
  }
  fs.writeFileSync(target, mutated, 'utf8');
  const r = runTests();
  const fails = failingLines(r.out);
  fs.writeFileSync(target, original, 'utf8');

  const hit = m.expect.filter((e) => fails.some((l) => l.includes(e)));
  // 守护有两种叫法：断言变红（FAIL），或整个套件直接崩掉（FATAL）。
  // 后者更响，同样算「被抓住」。
  const crashed = /FATAL/.test(r.out);
  const guardBite = hit.length > 0 || crashed;
  if (!guardBite) bad++;
  console.log(`  [${m.id}] ${guardBite ? '守护有牙 ✓' : '守护失声 ✗'}  期望命中 ${m.expect.length} 条，实际命中 ${hit.length} 条（共 ${fails.length} 条 FAIL${crashed ? '，且套件崩溃' : ''}）`);
  if (!guardBite) {
    console.log('    未命中的期望：' + m.expect.filter((e) => !hit.includes(e)).map((e) => JSON.stringify(e)).join(', '));
    fails.slice(0, 6).forEach((l) => console.log('    FAIL: ' + l.trim()));
  }
}

fs.rmSync(SANDBOX, { recursive: true, force: true });
console.log(bad ? `MUTATION_TEST_FAIL（${bad} 项）` : 'MUTATION_TEST_PASS（全部退化都被守护抓住）');
process.exit(bad ? 1 : 0);
