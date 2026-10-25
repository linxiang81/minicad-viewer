// viewer-render.js — 3D 渲染层（three-platformize）。
// 主线程：接收 Worker 产出的 mesh + 边几何，构建场景；自定义触摸轨道控制器；
// 屏幕空间选边（raycaster 对线段不稳定，改用投影点-线距离更可靠）。
// 不依赖 three 的 OrbitControls（其 DOM 事件模型在小程序需额外桥接）。
const { THREE, setupPlatform } = require('./three-platform');
const { computeDepthRange } = require('./depth-range');
const { createPickCore } = require('../core/pick-core');

function createViewer(canvas, opts) {
  opts = opts || {};
  const platform = setupPlatform(canvas, opts.width, opts.height);
  const cssW = opts.width || canvas.width || 375;
  const cssH = opts.height || canvas.height || 667;
  const dpr = (platform.window && platform.window.devicePixelRatio) || 1;

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false });
  renderer.setPixelRatio(dpr);
  renderer.setSize(cssW, cssH, false);
  renderer.setClearColor(0x0b1220, 1);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0b1220);

  // 深度缓冲位数（只读一次，getInfo 诊断用；WebGL1 环境通常 16）
  let depthBits = 0;
  try {
    const gl = renderer.getContext();
    depthBits = gl.getParameter(gl.DEPTH_BITS) || 0;
  } catch (e) {}

  // 透视相机的 fov 是常量：取景计算（fitView / 平移）与当前生效哪台相机无关，
  // 所以不读 camera.fov —— 正交相机没有 fov。
  const FOV = 45;
  // 透视相机实例（projection==='perspective' 时生效）
  const perspCam = new THREE.PerspectiveCamera(FOV, cssW / cssH, 0.01, 1e7);
  // 3D 平行（正交）投影相机：与 DXF 的 2D 正交相机（下面的 ortho）是两回事，
  // 单独一个实例 —— 2D 那台是「图纸正视」语义，3D 这台是「同一模型换投影方式」。
  const ortho3d = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01, 1e7);
  // 当前生效的 3D 相机：投影方式切换时整体换引用，
  // 于是 applyCamera / 拾取 / 射线等所有路径共用同一套代码，不存在「一半路径还用旧相机」。
  let camera = perspCam;
  // 投影方式：'perspective' 透视（默认）| 'orthographic' 平行
  let projection = 'perspective';
  // 轨道状态（球坐标，围绕 target）
  // up：本次视图的 up 覆盖（Vector3 或 null）。上/下视图中视线与世界 up(0,1,0) 平行，
  // three 的 lookAt 只能靠 1e-4 扰动兜底 ⇒ 朝向不可预期，所以这两个视图必须显式给 up。
  // 覆盖的 up 还要跟着视线一起转（见 transportUp），否则拖到正面/背面机位时
  // up 与视线平行 ⇒ lookAt 退化 ⇒ 画面 180° 翻转。
  const orbit = { az: Math.PI / 4, el: Math.PI / 3, radius: 100, target: new THREE.Vector3(0, 0, 0), up: null };
  // 默认世界 up：除上/下视图外，所有视图都用它
  const DEFAULT_UP = new THREE.Vector3(0, 1, 0);
  // 视线方向 / 搬运轴的临时量，避免每帧分配
  const _prevDir = new THREE.Vector3();
  const _nextDir = new THREE.Vector3();
  const _axis = new THREE.Vector3();
  const ROT_SPEED = 0.006;
  const PAN_SPEED = 0.0026;

  // 2D（DXF）视图：正交相机 + 平移/缩放
  const ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, -1e6, 1e6);
  let is2D = false;
  const view2d = { cx: 0, cy: 0, halfH: 100 };
  // 3D 视图当前生效的相机：DXF 用 2D 正交（ortho）；3D 用 camera（随投影方式切换引用）
  function activeCamera() { return is2D ? ortho : camera; }
  // 3D 视图的深度度量方向（正交口径用）：视线单位向量，方向为 **camera→target**。
  // 缺省（null）= 欧氏距离（透视口径）。见 core/pick-core.js 的 segNearest 说明。
  // ⚠️ 方向必须是 camera→target（不是 viewDir 的 target→camera）：
  //    Raycaster 的 hit.distance 是沿射线方向（camera→target）量起，
  //    而正交相机的射线原点恒在相机位置 ⇒ 轴向深度必须同向才能与之直接比较。
  //    方向反了会把「更近」判成「更深」⇒ 遮挡剔除完全失效。
  // 用专属 scratch 向量：_axis 被 transportUp 占用，不能借用。
  const _depthAxis = new THREE.Vector3();
  function depthAxis() {
    if (is2D || projection !== 'orthographic') return null;
    return viewDir(_depthAxis).negate();
  }
  function updateOrtho() {
    const aspect = cssW / cssH;
    const h = Math.max(1e-6, view2d.halfH);
    ortho.left = -h * aspect; ortho.right = h * aspect;
    ortho.top = h; ortho.bottom = -h;
    ortho.position.set(view2d.cx, view2d.cy, 1e5);
    ortho.up.set(0, 1, 0);
    ortho.lookAt(view2d.cx, view2d.cy, 0);
    ortho.updateProjectionMatrix();
    dirty = true;
  }
  function fit2D() {
    const bbox = lastModel && lastModel.bbox;
    if (!bbox) return;
    const dx = (bbox.max[0] - bbox.min[0]) || 1, dy = (bbox.max[1] - bbox.min[1]) || 1;
    const aspect = cssW / cssH;
    view2d.cx = (bbox.min[0] + bbox.max[0]) / 2;
    view2d.cy = (bbox.min[1] + bbox.max[1]) / 2;
    view2d.halfH = Math.max((dy / 2) * 1.15, ((dx / 2) * 1.15) / Math.max(0.0001, aspect)) || 1;
    updateOrtho();
  }

  const lights = [];
  const amb = new THREE.AmbientLight(0xffffff, 0.62); scene.add(amb); lights.push(amb);
  const dir1 = new THREE.DirectionalLight(0xffffff, 0.8); dir1.position.set(1, 1.2, 0.8); scene.add(dir1); lights.push(dir1);
  const dir2 = new THREE.DirectionalLight(0xbcd2ff, 0.35); dir2.position.set(-1, -0.4, -0.8); scene.add(dir2); lights.push(dir2);

  const meshGroup = new THREE.Group(); scene.add(meshGroup);
  let solidMesh = null;
  let edgeLines = null;
  let highlightLines = null;
  let grid = null;
  // 动态深度范围缓存：modelR = 模型 bbox 半对角线；gridExtent = 网格水平范围（far 项用）
  let modelR = 0;
  let gridExtent = null;

  // 边几何（GPU 与屏幕空间拾取共用同一份线段坐标，避免 segP0/segP1 重复副本）
  // segPos 布局 = [x0,y0,z0, x1,y1,z1] × 段数：既可直接作为 LineSegments 的 position
  let segPos = null;
  let segEdgeId = null;
  let segCount = 0;
  let entRange = null; // 每实体 [startSeg, segCount]（3D=边，2D=DXF 实体）
  let edgeMeta = [];
  // 延迟构建：默认着色模式不建边线，首次需要时才创建（AGENTS 允许调整创建时机）
  let pendingEdgeData = null;

  let selectedEdge = -1;
  let selectedFace = -1;
  let faceOverlay = null;
  let faces = [];
  // ── 探选候选（与「选中」并列的第二套高亮）──
  // 为什么要两套：探选期显示的是「当前手指下能选中的那个」，抬手后才变成
  // 真正的选中。两者样式必须一眼可分（候选淡、选中实），否则用户不知道
  // 「我现在看到的是候选还是已经选中了」。
  // ⚠️ 候选对象**不得**写 selectedEdge/selectedFace：那会把已选中的样式
  //    覆盖掉（用户已选的边会突然变成淡色）。
  let candidateLines = null;
  let candidateFaceOverlay = null;
  let candidateEdge = -1;
  let candidateFace = -1;
  // 候选边的颜色：**必须与正式选中的边同色系**（选中边是红 0xff3b3b，
  // 见 buildHighlight），只是更淡 ⇒ 用户一眼看出「这就是待选的那条边」。
  // ⚠️ 不能用主题边色（深色主题 0x7dd3fc 淡蓝 / 浅色主题 0x1d4ed8 深蓝）——
  //    那与红色选中完全不同色，真机反馈「蓝色不明显、看不出选的是哪条」。
  // 候选面同理：与选中面同色（0xffb020），只是 opacity 更低。
  const CANDIDATE_EDGE_COLOR = 0xff6b6b;
  let dirty = true;
  let lastModel = null;
  let lastMode = 'shaded';
  let lastBuildMs = 0;
  let lastMeshStats = null;

  // 视线方向（target→相机，已归一化）：直接由轨道参数算，不依赖上一次的 camera.position
  function viewDir(out) {
    const { az, el } = orbit;
    return out.set(Math.sin(el) * Math.cos(az), Math.cos(el), Math.sin(el) * Math.sin(az));
  }

  // 把 up 覆盖沿视线平行移动（parallel transport）：随视线一起转，始终保持 up ⟂ 视线。
  // 必须搬运的原因：up 若原地不动，拖到正面/背面机位时会与视线平行 ⇒ lookAt 退化 ⇒ 画面 180° 翻转。
  // 平行移动是「最小旋转」，因此 az/el 各自变化时都不会额外引入滚转。
  function transportUp(prevDir, nextDir) {
    if (!orbit.up) return;
    const axis = _axis.crossVectors(prevDir, nextDir);
    const s = axis.length();
    const c = prevDir.dot(nextDir);
    if (s < 1e-9) {
      // 视线几乎没转：无需搬运。反向的情形被 el 钳制挡住，这里只做兜底。
      if (c < 0) {
        const alt = _axis.crossVectors(prevDir, orbit.up);
        const l2 = alt.length();
        if (l2 > 1e-9) orbit.up.applyAxisAngle(alt.divideScalar(l2), Math.PI);
      }
      return;
    }
    axis.divideScalar(s);
    orbit.up.applyAxisAngle(axis, Math.atan2(s, c));
    // 正交化兜底：抹掉数值漂移出来的「与视线平行」分量，保证 lookAt 不退化
    orbit.up.addScaledVector(nextDir, -orbit.up.dot(nextDir));
    const len = orbit.up.length();
    if (len < 1e-6) {
      // 理论上到不了（up 始终 ⟂ 视线）：退回世界 up 在视线上的垂线
      orbit.up.copy(DEFAULT_UP).addScaledVector(nextDir, -DEFAULT_UP.dot(nextDir));
      const l2 = orbit.up.length();
      if (l2 < 1e-6) orbit.up.set(0, 0, 1); else orbit.up.divideScalar(l2);
    } else {
      orbit.up.divideScalar(len);
    }
  }

  function applyCamera() {
    const { az, el, radius, target } = orbit;
    const sinE = Math.sin(el), cosE = Math.cos(el);
    const sinA = Math.sin(az), cosA = Math.cos(az);
    camera.position.set(
      target.x + radius * sinE * cosA,
      target.y + radius * cosE,
      target.z + radius * sinE * sinA
    );
    // up 有覆盖就用覆盖（上/下视图），否则用世界 up(0,1,0)
    const up = orbit.up || DEFAULT_UP;
    camera.up.set(up.x, up.y, up.z);
    camera.lookAt(target);
    // 动态深度范围：near/far 随视距收紧，避免大 far/near 比导致的 z-fighting（远处碎片化）
    const dr = computeDepthRange({ dist: radius, R: modelR, target, gridExtent });
    camera.near = dr.near;
    camera.far = dr.far;
    if (projection === 'orthographic') {
      // 正交投影：取景由视口半高决定，与相机距离无关 ⇒ 双指缩放改 halfH 而不是 radius。
      // 视口比例按 cssW/cssH 展开；halfH 由 currentHalfH() 统一维护（与透视同口径）。
      const aspect = cssW / cssH;
      const h = currentHalfH();
      camera.left = -h * aspect; camera.right = h * aspect;
      camera.top = h; camera.bottom = -h;
    } else {
      camera.aspect = cssW / cssH;
    }
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);
    dirty = true;
  }

  // 法线是否可用（全零视为缺失 → 需重算）
  function normalsUsable(n) {
    if (!n || !n.length) return false;
    const step = Math.max(3, Math.floor(n.length / 300));
    for (let i = 0; i < n.length; i += step) {
      if (n[i] !== 0) return true;
    }
    return false;
  }

  function buildSolid(mesh) {
    lastMeshStats = {
      posType: Object.prototype.toString.call(mesh.positions),
      posLen: mesh.positions ? mesh.positions.length : null,
      normType: Object.prototype.toString.call(mesh.normals),
      normLen: mesh.normals ? mesh.normals.length : null,
      idxType: Object.prototype.toString.call(mesh.indices),
      idxLen: mesh.indices ? mesh.indices.length : null,
      first9: mesh.positions ? Array.prototype.slice.call(Array.prototype.slice.call(mesh.positions, 0, 9)) : null,
    };
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(mesh.positions, 3));
    // 必须先设索引，computeVertexNormals 才能基于正确拓扑计算
    if (mesh.indices && mesh.indices.length) g.setIndex(new THREE.BufferAttribute(mesh.indices, 1));
    const useNormals = mesh.normals && mesh.normals.length === mesh.positions.length && normalsUsable(mesh.normals);
    if (useNormals) {
      g.setAttribute('normal', new THREE.BufferAttribute(mesh.normals, 3));
    } else {
      // 缺失/全零法线（如未导出 NORMAL 的 glTF）→ 依据几何重算，避免渲染成纯黑
      g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(mesh.positions.length), 3));
      g.computeVertexNormals();
    }
    lastMeshStats.normalsUsed = useNormals ? 'provided' : 'computed';
    if (mesh.indices && mesh.indices.length) g.setIndex(new THREE.BufferAttribute(mesh.indices, 1));
    const m = new THREE.MeshPhongMaterial({ color: 0x9fb3c8, shininess: 36, side: THREE.DoubleSide, specular: 0x223344 });
    const obj = new THREE.Mesh(g, m);
    meshGroup.add(obj);
    return obj;
  }

  // 由边折线构建线段坐标（GPU position 与拾取共享）；返回总段数
  function buildEdgeSegments(edgePoints, edgeGroups, meta) {
    edgeMeta = meta || [];
    const groupCount = (edgeGroups ? edgeGroups.length / 3 : 0);
    let totalSeg = 0;
    for (let e = 0; e < groupCount; e++) totalSeg += Math.max(0, edgeGroups[e * 3 + 1] - 1);
    if (totalSeg <= 0) {
      segPos = new Float32Array(0);
      segEdgeId = new Int32Array(0);
      segCount = 0;
      entRange = new Int32Array(2);
      return 0;
    }
    segPos = new Float32Array(totalSeg * 6);
    segEdgeId = new Int32Array(totalSeg);
    entRange = new Int32Array(Math.max(1, groupCount) * 2);
    let si = 0;
    for (let e = 0; e < groupCount; e++) {
      const start = edgeGroups[e * 3];
      const count = edgeGroups[e * 3 + 1];
      const id = meta[e] ? meta[e].index : e;
      const eStart = si;
      for (let j = 0; j < count - 1; j++) {
        const a = (start + j) * 3;
        const b = (start + j + 1) * 3;
        segPos[si * 6 + 0] = edgePoints[a]; segPos[si * 6 + 1] = edgePoints[a + 1]; segPos[si * 6 + 2] = edgePoints[a + 2];
        segPos[si * 6 + 3] = edgePoints[b]; segPos[si * 6 + 4] = edgePoints[b + 1]; segPos[si * 6 + 5] = edgePoints[b + 2];
        segEdgeId[si] = id;
        si++;
      }
      entRange[e * 2] = eStart;
      entRange[e * 2 + 1] = si - eStart;
    }
    segCount = si;
    return si;
  }

  // 延迟创建边线 GPU 资源：默认着色模式不需要边线，首次进入线框/混合/透明或选边时才建
  function ensureEdgeLines() {
    if (edgeLines) return edgeLines;
    if (!pendingEdgeData) return null;
    // segPos 已建但 edgeLines 为空（例如：选边只建了几何时序又释放了线框资源）时
    // 不要再跑一遍 buildEdgeSegments —— 那会重新分配 37908 段的大数组。
    if (!segPos) {
      const t0 = Date.now();
      buildEdgeSegments(pendingEdgeData.edgePoints, pendingEdgeData.edgeGroups, pendingEdgeData.edges);
      lastBuildMs = Date.now() - t0;
    }
    if (!segCount) return null;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(segPos, 3));
    const mat = new THREE.LineBasicMaterial({ color: THEMES[theme].edge, transparent: true, opacity: 0.9 });
    edgeLines = new THREE.LineSegments(g, mat);
    edgeLines.visible = false;
    meshGroup.add(edgeLines);
    return edgeLines;
  }

  function buildHighlight() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(0), 3));
    const mat = new THREE.LineBasicMaterial({ color: 0xff3b3b, depthTest: false, transparent: true });
    const lines = new THREE.LineSegments(g, mat);
    lines.renderOrder = 999;
    lines.visible = false;
    lines.frustumCulled = false;
    meshGroup.add(lines);
    return lines;
  }

  // 边高亮：复用容量缓冲 + drawRange，清除时仅隐藏（避免每次分配/替换 BufferAttribute）
  function setHighlightEdge(edgeIndex) {
    selectedEdge = edgeIndex;
    if (!highlightLines) return;
    if (edgeIndex < 0 || !entRange || !segPos || edgeIndex * 2 + 1 >= entRange.length) {
      highlightLines.visible = false;
      if (highlightLines.geometry.setDrawRange) highlightLines.geometry.setDrawRange(0, 0);
      dirty = true;
      return;
    }
    if (!edgeLines) ensureEdgeLines(); // 选边需要边数据
    const start = entRange[edgeIndex * 2];
    const count = entRange[edgeIndex * 2 + 1];
    if (count <= 0) {
      highlightLines.visible = false;
      if (highlightLines.geometry.setDrawRange) highlightLines.geometry.setDrawRange(0, 0);
      dirty = true;
      return;
    }
    const need = count * 6;
    let attr = highlightLines.geometry.getAttribute('position');
    if (!attr || attr.array.length < need) {
      const cap = Math.max(need, Math.ceil(need * 1.5 / 6) * 6);
      attr = new THREE.BufferAttribute(new Float32Array(cap), 3);
      attr.usage = THREE.DynamicDrawUsage;
      highlightLines.geometry.setAttribute('position', attr);
    }
    const arr = attr.array;
    for (let j = 0; j < count; j++) {
      const s = (start + j) * 6;
      arr[j * 6 + 0] = segPos[s]; arr[j * 6 + 1] = segPos[s + 1]; arr[j * 6 + 2] = segPos[s + 2];
      arr[j * 6 + 3] = segPos[s + 3]; arr[j * 6 + 4] = segPos[s + 4]; arr[j * 6 + 5] = segPos[s + 5];
    }
    attr.needsUpdate = true;
    if (highlightLines.geometry.setDrawRange) highlightLines.geometry.setDrawRange(0, count * 2);
    else highlightLines.geometry.setAttribute('position', new THREE.BufferAttribute(arr.slice(0, need), 3));
    highlightLines.visible = true;
    dirty = true;
  }

  // ── 探选候选高亮（淡色，与「选中」并列）──
  // 边：红色系淡化版（与选中边同色系），比选中更淡。
  // 刻意不用主题边色：主题色在深色主题下是淡蓝、浅色主题下是深蓝，
  // 与红色的正式选中完全不同色 ⇒ 用户看不出「待选的是哪条」（真机反馈）。
  function buildCandidateLines() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(0), 3));
    const mat = new THREE.LineBasicMaterial({
      color: CANDIDATE_EDGE_COLOR, depthTest: false, transparent: true, opacity: 0.75,
    });
    const lines = new THREE.LineSegments(g, mat);
    // renderOrder 落在「选中高亮(999)」与「选中面片(998)」之下
    lines.renderOrder = 997;
    lines.visible = false;
    lines.frustumCulled = false;
    meshGroup.add(lines);
    return lines;
  }

  // 候选边：写法与 setHighlightEdge 一致（容量缓冲 + drawRange），但用**自己**
  // 的 BufferAttribute —— 与选中高亮抢同一个 attribute 会互相覆盖。
  function setCandidateEdge(edgeIndex) {
    candidateEdge = edgeIndex;
    if (!candidateLines) {
      if (edgeIndex < 0) return;
      candidateLines = buildCandidateLines();
    }
    if (edgeIndex < 0 || !entRange || !segPos || edgeIndex * 2 + 1 >= entRange.length) {
      candidateLines.visible = false;
      if (candidateLines.geometry.setDrawRange) candidateLines.geometry.setDrawRange(0, 0);
      dirty = true;
      return;
    }
    if (!edgeLines) ensureEdgeLines(); // 候选边同样需要边数据
    const start = entRange[edgeIndex * 2];
    const count = entRange[edgeIndex * 2 + 1];
    if (count <= 0) {
      candidateLines.visible = false;
      if (candidateLines.geometry.setDrawRange) candidateLines.geometry.setDrawRange(0, 0);
      dirty = true;
      return;
    }
    const need = count * 6;
    let attr = candidateLines.geometry.getAttribute('position');
    if (!attr || attr.array.length < need) {
      const cap = Math.max(need, Math.ceil(need * 1.5 / 6) * 6);
      attr = new THREE.BufferAttribute(new Float32Array(cap), 3);
      attr.usage = THREE.DynamicDrawUsage;
      candidateLines.geometry.setAttribute('position', attr);
    }
    const arr = attr.array;
    for (let j = 0; j < count; j++) {
      const s = (start + j) * 6;
      arr[j * 6 + 0] = segPos[s]; arr[j * 6 + 1] = segPos[s + 1]; arr[j * 6 + 2] = segPos[s + 2];
      arr[j * 6 + 3] = segPos[s + 3]; arr[j * 6 + 4] = segPos[s + 4]; arr[j * 6 + 5] = segPos[s + 5];
    }
    attr.needsUpdate = true;
    if (candidateLines.geometry.setDrawRange) candidateLines.geometry.setDrawRange(0, count * 2);
    else candidateLines.geometry.setAttribute('position', new THREE.BufferAttribute(arr.slice(0, need), 3));
    candidateLines.visible = true;
    dirty = true;
  }

  // 候选面：与 setHighlightFace 同样式但更淡（0.28 vs 0.55），且**同面不重建**
  // —— 探选期每帧都可能拾取到同一个面，每次重建 BufferGeometry 会造成 GC 压力。
  function setCandidateFace(faceIndex) {
    if (faceIndex === candidateFace && faceIndex >= 0) { dirty = true; return; }
    candidateFace = faceIndex;
    if (!solidMesh || !lastModel) return;
    const f = faces[faceIndex];
    if (!f || f.triCount <= 0) {
      if (candidateFaceOverlay) candidateFaceOverlay.visible = false;
      dirty = true;
      return;
    }
    const src = solidMesh.geometry;
    const posAttr = src.getAttribute('position');
    const idxAttr = src.getIndex();
    const triCount = f.triCount / 3;
    const pos = new Float32Array(triCount * 9);
    const ind = new Uint32Array(triCount * 3);
    for (let t = 0; t < triCount; t++) {
      for (let k = 0; k < 3; k++) {
        const gi = idxAttr.getX(f.triStart + t * 3 + k);
        pos[(t * 3 + k) * 3 + 0] = posAttr.getX(gi);
        pos[(t * 3 + k) * 3 + 1] = posAttr.getY(gi);
        pos[(t * 3 + k) * 3 + 2] = posAttr.getZ(gi);
        ind[t * 3 + k] = t * 3 + k;
      }
    }
    if (!candidateFaceOverlay) {
      const g = new THREE.BufferGeometry();
      const mat = new THREE.MeshBasicMaterial({
        color: 0xffb020, transparent: true, opacity: 0.28, side: THREE.DoubleSide, depthTest: true,
      });
      candidateFaceOverlay = new THREE.Mesh(g, mat);
      candidateFaceOverlay.renderOrder = 997;
      meshGroup.add(candidateFaceOverlay);
    }
    candidateFaceOverlay.geometry.dispose();
    const ng = new THREE.BufferGeometry();
    ng.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    ng.setIndex(new THREE.BufferAttribute(ind, 1));
    ng.computeVertexNormals();
    candidateFaceOverlay.geometry = ng;
    candidateFaceOverlay.visible = true;
    dirty = true;
  }

  // 清除候选（抬手 / 退出探选 / 模型重载）
  function clearCandidate() {
    candidateEdge = -1;
    candidateFace = -1;
    if (candidateLines) {
      candidateLines.visible = false;
      if (candidateLines.geometry.setDrawRange) candidateLines.geometry.setDrawRange(0, 0);
    }
    if (candidateFaceOverlay) candidateFaceOverlay.visible = false;
    dirty = true;
  }

  // 读取「当前候选」：探选期最后一次命中的边/面索引（没有则 -1）。
  // 为什么需要：用户滑过某条边后滑到空白处抬手，抬手位置拾取不到 ⇒
  // 应当**维持滑动过程中最后命中的那条**，而不是清空。
  function getCandidate() {
    return { edgeIndex: candidateEdge, faceIndex: candidateFace };
  }

  function setModel(parsed) {
    lastModel = parsed;
    is2D = false;
    faces = parsed.faces || [];
    // 清旧
    if (solidMesh) { meshGroup.remove(solidMesh); solidMesh.geometry.dispose(); solidMesh.material.dispose(); solidMesh = null; }
    if (edgeLines) { meshGroup.remove(edgeLines); edgeLines.geometry.dispose(); edgeLines.material.dispose(); edgeLines = null; }
    if (faceOverlay) { meshGroup.remove(faceOverlay); faceOverlay.geometry.dispose(); faceOverlay.material.dispose(); faceOverlay = null; }
    segPos = null; segEdgeId = null; segCount = 0; entRange = null;
    if (!highlightLines) highlightLines = buildHighlight();
    selectedEdge = -1;
    selectedFace = -1;
    setHighlightEdge(-1);
    // 模型重载 ⇒ 旧的候选边/面已无意义（索引指向旧几何）
    clearCandidate();

    solidMesh = buildSolid(parsed.mesh);
    edgeMeta = parsed.edges || [];
    // 延迟构建边线：默认着色模式先只上传实体网格，降低首次构建的 CPU 内存峰值
    pendingEdgeData = (parsed.edgePoints && parsed.edgeGroups && parsed.edges && parsed.edges.length)
      ? { edgePoints: parsed.edgePoints, edgeGroups: parsed.edgeGroups, edges: parsed.edges }
      : null;
    // 深度范围：bbox 半对角线（与 fitView 同公式），fitView→applyCamera 前就位
    const bb = parsed.bbox;
    modelR = (bb && bb.min && bb.max) ? Math.sqrt(
      Math.pow(bb.max[0] - bb.min[0], 2) +
      Math.pow(bb.max[1] - bb.min[1], 2) +
      Math.pow(bb.max[2] - bb.min[2], 2)) / 2 : 0;
    fitView(false);
    setMode('shaded');
    dirty = true;
  }

  // 2D（DXF）：线段集合 + 正交视图
  function clear3D() {
    if (solidMesh) { meshGroup.remove(solidMesh); solidMesh.geometry.dispose(); solidMesh.material.dispose(); solidMesh = null; }
    if (edgeLines) { meshGroup.remove(edgeLines); edgeLines.geometry.dispose(); edgeLines.material.dispose(); edgeLines = null; }
    if (faceOverlay) { meshGroup.remove(faceOverlay); faceOverlay.geometry.dispose(); faceOverlay.material.dispose(); faceOverlay = null; }
    pendingEdgeData = null;
    segPos = null; segEdgeId = null; segCount = 0; entRange = null;
    // 3D 资源被清掉 ⇒ 候选面片（挂在 meshGroup 上但引用旧几何）也要清
    if (candidateFaceOverlay) { candidateFaceOverlay.visible = false; }
    candidateEdge = -1; candidateFace = -1;
  }

  function setDXF(parsed) {
    lastModel = parsed;
    is2D = true;
    modelR = 0; // 2D 正交视图不使用透视深度范围，清掉旧模型的缓存
    gridExtent = null;
    faces = [];
    clear3D();
    if (!highlightLines) highlightLines = buildHighlight();
    selectedEdge = -1; selectedFace = -1;
    clearMeasure();
    setHighlightEdge(-1);

    const segs = parsed.segments || new Float32Array(0);
    const nSeg = Math.floor(segs.length / 6);
    // 2D 只有线段几何：直接复用 parsed.segments 作为共享坐标（不再复制 segP0/segP1）
    segPos = segs;
    segEdgeId = new Int32Array(nSeg);
    segCount = nSeg;
    for (let i = 0; i < nSeg; i++) {
      segEdgeId[i] = parsed.segEntity ? parsed.segEntity[i] : 0;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(segPos, 3));
    const mat = new THREE.LineBasicMaterial({ color: THEMES[theme].edge, transparent: true, opacity: 0.95 });
    edgeLines = new THREE.LineSegments(g, mat);
    edgeLines.visible = true;
    meshGroup.add(edgeLines);

    // 每实体段范围（解析器按实体顺序输出段，故为连续区间）
    const entCount = (parsed.entities && parsed.entities.length) || 0;
    entRange = new Int32Array(Math.max(1, entCount) * 2);
    let si = 0;
    for (let e = 0; e < entCount; e++) {
      const start = si;
      while (si < nSeg && segEdgeId[si] === e) si++;
      entRange[e * 2] = start;
      entRange[e * 2 + 1] = si - start;
    }
    edgeMeta = parsed.entities || [];
    fit2D();
    dirty = true;
  }

  // 取景缩放系数：1 = 刚适配好；>1 = 拉远；<1 = 拉近。
  // 两种投影共用这一个系数 ⇒ 切换投影时画面大小不变（用户的缩放手感也延续）。
  // 透视下它体现为 orbit.radius，正交下体现为取景半高 halfH。
  let zoomFactor = 1;
  // 基础取景半高（未缩放）：透视可见半高。正交的 halfH = 基础值 * zoomFactor。
  let baseHalfH = 100;

  // 透视取景下的「可见半高」（世界单位）：相机距离 × tan(fov/2)。
  // 正交投影的取景半高必须取这个值，两种投影的画面大小才一致（切换时模型不忽大忽小）。
  function perspHalfHeight(radius) {
    const fov = FOV * Math.PI / 180;
    const dist = radius / Math.sin(fov / 2) * 1.25;
    return dist * Math.tan(fov / 2);
  }
  // 当前取景半高（含缩放）：正交相机的 top/bottom 用它
  // zoomFactor 语义：>1 = 拉远（看得更大范围）⇒ 可见半高**变大**。
  // 正交下取景半高就是可见半高 ⇒ halfH = base * zoomFactor（不是除）。
  function currentHalfH() { return Math.max(1e-6, baseHalfH * zoomFactor); }
  // 设置缩放系数：同步到轨道状态。
  // orbit.radius 在**两种投影下都要更新**：正交下它不决定画面大小，
  // 但决定相机到 target 的距离 ⇒ 决定 near/far 与深度范围。
  // 若正交下不更新，切投影时相机距离会跳变 ⇒ near/far 突变（可能裁掉模型）。
  function applyZoomFactor() {
    const fov = FOV * Math.PI / 180;
    const baseDist = baseHalfH / Math.tan(fov / 2);
    orbit.radius = baseDist * zoomFactor;
  }

  function fitView(animate) {
    if (is2D) { fit2D(); return; }
    const bbox = lastModel && lastModel.bbox;
    if (!bbox) { orbit.radius = 100; orbit.target.set(0, 0, 0); applyCamera(); return; }
    const min = bbox.min || [0, 0, 0], max = bbox.max || [0, 0, 0];
    const cx = (min[0] + max[0]) / 2, cy = (min[1] + max[1]) / 2, cz = (min[2] + max[2]) / 2;
    const dx = (max[0] - min[0]) || 1, dy = (max[1] - min[1]) || 1, dz = (max[2] - min[2]) || 1;
    // 用包围球半径（半对角线）取景，保证任意视角下整体入画并留边距
    const radius = Math.sqrt(dx * dx + dy * dy + dz * dz) / 2 || 1;
    orbit.target.set(cx, cy, cz);
    // 基础取景：透视可见半高。正交取同样的 halfH ⇒ 两种投影画面大小一致。
    baseHalfH = perspHalfHeight(radius);
    zoomFactor = 1;   // 适配 = 重置缩放
    applyZoomFactor(); // 写回轨道状态（radius）
    orbit.az = Math.PI / 4; orbit.el = Math.PI / 3;
    // 适配回等轴视角 ⇒ 清掉上/下视图遗留的 up 覆盖，否则朝向仍是翻转过的
    orbit.up = null;
    applyCamera();
  }

  function setMode(mode) {
    lastMode = mode;
    if (!solidMesh) return;
    // 线框/混合/透明需要边线 → 首次使用时才创建
    if (mode !== 'shaded') ensureEdgeLines();
    // 线框模式必须真的有边线可画才隐藏实体：没有边数据时若照旧隐藏实体，
    // 画面就只剩一片空白（用户看到的就是「切了线框什么都没出来」）。
    // 这种情况下回退成着色模式，至少还能看到模型。
    if (mode === 'wireframe' && (!edgeLines || !segCount)) {
      mode = 'shaded';
      lastMode = mode;
    }
    const mat = solidMesh.material;
    switch (mode) {
      case 'wireframe':
        solidMesh.visible = false;
        if (edgeLines) edgeLines.visible = true;
        mat.transparent = false; mat.opacity = 1;
        break;
      case 'mixed':
        solidMesh.visible = true;
        if (edgeLines) edgeLines.visible = true;
        mat.transparent = false; mat.opacity = 1;
        break;
      case 'transparent':
        solidMesh.visible = true;
        if (edgeLines) edgeLines.visible = true;
        mat.transparent = true; mat.opacity = 0.32;
        break;
      default: // shaded
        solidMesh.visible = true;
        if (edgeLines) edgeLines.visible = false;
        mat.transparent = false; mat.opacity = 1;
    }
    mat.needsUpdate = true;
    dirty = true;
  }

  function dirToSpherical(dx, dy, dz) {
    const len = Math.hypot(dx, dy, dz) || 1;
    const el = Math.acos(Math.max(-1, Math.min(1, dy / len)));
    const az = Math.atan2(dz, dx);
    return { az, el };
  }
  function setView(name) {
    if (is2D) { fit2D(); return; }
    let s;
    // up 覆盖：仅上/下视图需要（视线与世界 up 平行，lookAt 无法自洽）。
    // 其它视图一律清空，避免切回等轴时残留上/下视图的朝向。
    let up = null;
    switch (name) {
      case 'top': s = dirToSpherical(0, 1, 0); up = new THREE.Vector3(0, 0, -1); break;
      case 'bottom': s = dirToSpherical(0, -1, 0); up = new THREE.Vector3(0, 0, 1); break;
      case 'front': s = dirToSpherical(0, 0, 1); break;
      case 'back': s = dirToSpherical(0, 0, -1); break;
      case 'left': s = dirToSpherical(-1, 0, 0); break;
      case 'right': s = dirToSpherical(1, 0, 0); break;
      case 'iso': default: s = dirToSpherical(1, 1, 1); break;
    }
    orbit.az = s.az; orbit.el = s.el;
    orbit.up = up;
    applyCamera();
  }

  function setGrid(on) {
    if (is2D) return; // 2D 视图不使用 3D 网格
    gridOn = !!on;
    if (on) {
      if (grid) { grid.visible = true; dirty = true; }
      if (grid && gridExtent) return; // 缓存仍有效才早返回
      const bbox = lastModel && lastModel.bbox;
      const max = bbox ? Math.max(
        Math.abs(bbox.max[0] - bbox.min[0]),
        Math.abs(bbox.max[1] - bbox.min[1]),
        Math.abs(bbox.max[2] - bbox.min[2])) : 100;
      // 深度范围：网格以世界原点为中心、半边长 max(边长,5)；far 需覆盖网格边缘
      gridExtent = { centerX: 0, centerZ: 0, half: Math.max(max, 5) };
      if (grid) { applyCamera(); return; } // 已有 grid 仅补缓存，重算深度范围即可
      const size = Math.max(max * 2, 10);
      const c = THEMES[theme];
      grid = new THREE.GridHelper(size, 10, c.gridMain, c.gridSub);
      if (bbox) grid.position.y = bbox.min[1];
      scene.add(grid);
      applyCamera(); // far 覆盖网格后重算深度范围
    } else if (grid) {
      grid.visible = false;
    }
    dirty = true;
  }

  // ── 屏幕空间选边 ──
  const _v = new THREE.Vector3();
  function projectToScreen(x, y, z) {
    _v.set(x, y, z).project(activeCamera());
    return [(_v.x * 0.5 + 0.5) * cssW, (0.5 - _v.y * 0.5) * cssH];
  }
  const pickCore = createPickCore();
  const { setPickOptions, getPickOptions } = pickCore;

  // 相机矩阵（每次拾取刷新一次），供手写投影用。
  // ⚠️ 显式 updateMatrixWorld：不能假设「谁调过 camera 就会更新 matrixWorldInverse」——
  // applyCamera 只调 camera.updateMatrixWorld（perspective 走这条），而正交的 updateOrtho
  // 只 lookAt + updateProjectionMatrix，matrixWorld 可能停留在旧帧 ⇒ 拾取会用到过期矩阵。
  let _vpM = null;
  function refreshPickMatrix() {
    const cam = activeCamera();
    cam.updateMatrixWorld(true);
    if (!_vpM) _vpM = new THREE.Matrix4();
    _vpM.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    return _vpM;
  }

  function segNearest(px, py, i) {
    // 视点必须与 _vpM 同源：_vpM 来自 activeCamera()（2D 时为正交相机，视点随平移实时更新），
    // 此处若写死透视 camera.position，2D 下 depth（d² tie-break 与诊断用）会按错误的视点计算。
    // depthAxis：正交投影下深度必须用轴向距离（否则遮挡剔除误判），见 pick-core 的说明。
    return pickCore.segNearest(_vpM.elements, segPos, activeCamera().position, cssW, cssH, px, py, i, depthAxis());
  }

  // 遮挡面：屏幕点处射线命中的第一个实体面（世界距离）。无命中 null。仅不穿透时算。
  const _occRay = new THREE.Raycaster();
  const _occNdc = new THREE.Vector2();
  function frontSurfaceDepth(px, py) {
    if (!solidMesh || !solidMesh.visible) return null;
    _occNdc.set((px / cssW) * 2 - 1, -(py / cssH) * 2 + 1);
    // 射线必须用**当前生效的相机**：正交投影下用透视相机会得到错误的射线方向
    _occRay.setFromCamera(_occNdc, activeCamera());
    let hits = [];
    try { hits = _occRay.intersectObject(solidMesh, false); } catch (e) { return null; }
    if (!hits.length) return null;
    return hits[0].distance;
  }

  // 选边一次遍历：同时算屏幕距离与遮挡，返回最优边索引与诊断信息。
  //
  // 裁决规则（这是修「经常选不中 / 选错边」的核心）：
  // 裁决规则：
  //
  // 【穿透模式 ignoreOcclusion=true（默认，旧手感）】
  //   纯屏幕距离裁决：候选中取 d² 最小者；d² 完全相等时才看深度（避免遍历顺序决胜）。
  //   深度**不参与**优先级 —— 穿透的定义就是「不管谁挡着」；
  //   ⚠️ 2026-10-12 曾在穿透模式下也做「可见组优先」，实测 T1.stp 精确率从
  //      92.45% 掉到 16.6%：用户点在一条背面边上时，可见的邻居边把它挤掉了 ——
  //      那与「穿透」的语义正好相反。两个模式混用是这次退化的直接原因。
  //
  // 【遮挡剔除模式 ignoreOcclusion=false】
  //   先剔除被面挡住的候选（depth > front + slop），再在剩下的里取 d² 最小者。
  //   这样「屏幕上重叠的边」里，被挡的那条不会被选到 —— 正是用户抱怨
  //   「看着 A 边却高亮了挡在 A 前面的 B 边」时想要的。
  //
  // 两条规则都只依赖屏幕距离与深度，不含遍历顺序 ⇒ 同一输入永远同一输出。
  function pickEdgeDetail(px, py, o) {
    // ⚠️ **必须先触发延迟构建**：setModel 只把边几何放进 pendingEdgeData，
    //    且 setMode('shaded') 因 `if (mode !== 'shaded')` 不会调 ensureEdgeLines
    //    ⇒ 默认着色模式下 segPos 恒为 null。
    //    原先此处只有 `if (!segPos || !segCount) return null;`，**没有兜底**，
    //    于是默认着色模式下点选恒返回 null（实测 picked=null，segCount=0），
    //    表现为「点了完全没反应」；切到线框触发构建后才恢复，切回着色因
    //    `if (edgeLines) return edgeLines;` 缓存了 segPos 于是继续正常。
    //    ensureEdgeLines 只在 segPos 缺失时构建，已就位时立即返回，无重复开销。
    ensureEdgeLines();
    if (!segPos || !segCount) return null;
    const opts = pickCore.resolveOptions(o);
    refreshPickMatrix();
    // 穿透模式不做射线求交。
    const front = (!opts.ignoreOcclusion && solidMesh && solidMesh.visible && !is2D)
      ? frontSurfaceDepth(px, py) : null;
    // 深度口径随投影方式变化：正交下 front（hit.distance）是轴向距离，
    // 边的深度也必须用轴向距离，否则两者不同量纲 ⇒ 遮挡剔除会误判。
    const axis = depthAxis();
    const o2 = axis ? Object.assign({}, opts, { depthAxis: axis }) : opts;
    return pickCore.pickEdgeDetail(_vpM.elements, activeCamera().position, cssW, cssH,
      segPos, segEdgeId, segCount, px, py, front, orbit.radius, o2);
  }

  function pickEdge(px, py, o) {
    const r = pickEdgeDetail(px, py, o);
    if (!r) return -1;
    setHighlightEdge(r.edgeIndex);
    return r.edgeIndex;
  }

  // 探选用：**只算不落高亮**的边拾取。
  // 为什么不能直接用 pickEdge：它内部会调 setHighlightEdge，把结果写进
  // 「选中高亮」那套对象 —— 探选期会覆盖用户已选中的边的样式（会突然变淡）。
  function pickEdgeAt(px, py, o) {
    const r = pickEdgeDetail(px, py, o);
    if (!r) return -1;
    return r.edgeIndex;
  }

  function clearPick() { selectedEdge = -1; setHighlightEdge(-1); clearPickFace(); }

  // ── 面拾取（射线 → 三角面 → OCCT 面）──
  function faceOfTriangle(triIndex) {
    const idx = triIndex * 3;
    for (let i = 0; i < faces.length; i++) {
      const f = faces[i];
      if (f.triCount > 0 && idx >= f.triStart && idx < f.triStart + f.triCount) return f;
    }
    return null;
  }

  function clearPickFace() {
    selectedFace = -1;
    if (faceOverlay) faceOverlay.visible = false;
    dirty = true;
  }

  function setHighlightFace(faceIndex) {
    selectedFace = faceIndex;
    if (!solidMesh || !lastModel) return;
    const f = faces[faceIndex];
    if (!f || f.triCount <= 0) { if (faceOverlay) faceOverlay.visible = false; dirty = true; return; }
    const src = solidMesh.geometry;
    const posAttr = src.getAttribute('position');
    const idxAttr = src.getIndex();
    const triCount = f.triCount / 3;
    const pos = new Float32Array(triCount * 9);
    const ind = new Uint32Array(triCount * 3);
    for (let t = 0; t < triCount; t++) {
      for (let k = 0; k < 3; k++) {
        const gi = idxAttr.getX(f.triStart + t * 3 + k);
        pos[(t * 3 + k) * 3 + 0] = posAttr.getX(gi);
        pos[(t * 3 + k) * 3 + 1] = posAttr.getY(gi);
        pos[(t * 3 + k) * 3 + 2] = posAttr.getZ(gi);
        ind[t * 3 + k] = t * 3 + k;
      }
    }
    if (!faceOverlay) {
      const g = new THREE.BufferGeometry();
      const mat = new THREE.MeshBasicMaterial({ color: 0xffb020, transparent: true, opacity: 0.55, side: THREE.DoubleSide, depthTest: true });
      faceOverlay = new THREE.Mesh(g, mat);
      faceOverlay.renderOrder = 998;
      meshGroup.add(faceOverlay);
    }
    faceOverlay.geometry.dispose();
    const ng = new THREE.BufferGeometry();
    ng.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    ng.setIndex(new THREE.BufferAttribute(ind, 1));
    ng.computeVertexNormals();
    faceOverlay.geometry = ng;
    faceOverlay.visible = true;
    dirty = true;
  }

  const _ray = new THREE.Raycaster();
  const _ndc = new THREE.Vector2();
  function pickFace(px, py) {
    if (!solidMesh) return null;
    _ndc.set((px / cssW) * 2 - 1, -(py / cssH) * 2 + 1);
    // 射线用当前生效的相机（正交投影下透视相机会给出错误的射线方向）
    _ray.setFromCamera(_ndc, activeCamera());
    let hits = [];
    try { hits = _ray.intersectObject(solidMesh, false); } catch (e) { hits = []; }
    if (!hits.length) return null;
    const hit = hits[0];
    let f = faceOfTriangle(hit.faceIndex);
    // STL/glTF 无 OCCT 面：合成一个伪面，仅用于两点测距（无面积/面高亮）
    if (!f) {
      setHighlightFace(-1);
      return {
        faceIndex: -1,
        point: [hit.point.x, hit.point.y, hit.point.z],
        distance: hit.distance,
        face: { index: -1, area: null, surfaceType: 'triangle', triStart: hit.faceIndex * 3, triCount: 3 },
      };
    }
    setHighlightFace(f.index);
    return {
      faceIndex: f.index,
      point: [hit.point.x, hit.point.y, hit.point.z],
      distance: hit.distance,
      face: f,
    };
  }

  // 探选用：**只算不落高亮**的面拾取。
  // 与 pickEdgeAt 同理：pickFace 内部会 setHighlightFace，会覆盖已选中的面片。
  function pickFaceAt(px, py) {
    if (!solidMesh) return null;
    _ndc.set((px / cssW) * 2 - 1, -(py / cssH) * 2 + 1);
    // 射线用**生效相机**：写死透视 camera 的话，平行（正交）投影下射线方向错误
    // ⇒ 探选扫选出来的面全是错的。
    _ray.setFromCamera(_ndc, activeCamera());
    let hits = [];
    try { hits = _ray.intersectObject(solidMesh, false); } catch (e) { hits = []; }
    if (!hits.length) return null;
    const hit = hits[0];
    const f = faceOfTriangle(hit.faceIndex);
    // STL/glTF 无 OCCT 面：合成伪面（无面片可高亮，faceIndex 仍是 -1）
    if (!f) {
      return {
        faceIndex: -1,
        point: [hit.point.x, hit.point.y, hit.point.z],
        distance: hit.distance,
        face: { index: -1, area: null, surfaceType: 'triangle', triStart: hit.faceIndex * 3, triCount: 3 },
      };
    }
    return {
      faceIndex: f.index,
      point: [hit.point.x, hit.point.y, hit.point.z],
      distance: hit.distance,
      face: f,
    };
  }

  // ── 两点测距可视化（连线 + 端点标记）──
  let measureLine = null;
  let measureMarkers = null;
  let gridOn = false;
  let theme = 'dark';
  const THEMES = {
    dark: { bg: 0x0b1220, mesh: 0x9fb3c8, edge: 0x7dd3fc, gridMain: 0x2a3a5c, gridSub: 0x16223a },
    light: { bg: 0xf2f5fb, mesh: 0x8ea3bd, edge: 0x1d4ed8, gridMain: 0xb9c6da, gridSub: 0xd9e2f0 },
  };

  // 切换 3D 投影方式：透视 / 平行（正交）。
  // DXF（2D）没有这个概念 ⇒ 直接忽略（页面也不给 DXF 显示这个按钮）。
  function setProjection(kind) {
    if (is2D) return projection;
    const next = kind === 'orthographic' ? 'orthographic' : 'perspective';
    if (next === projection) return projection;
    projection = next;
    // 换相机引用：两种投影共用同一套相机路径（position/up/lookAt/near/far），
    // 差别只在投影矩阵参数（fov+aspect vs left/right/top/bottom）。
    camera = next === 'orthographic' ? ortho3d : perspCam;
    // 两种投影的取景口径不同（透视靠 fov+视距，正交靠取景半高）⇒ 各自算好再切，
    // 不能只换相机类型，否则画面会突然变大/变小或跑出视野。
    // 缩放系数 zoomFactor 跨投影保持 ⇒ 用户的手感与画面大小都延续。
    const bbox = lastModel && lastModel.bbox;
    if (bbox) {
      const min = bbox.min || [0, 0, 0], max = bbox.max || [0, 0, 0];
      const dx = (max[0] - min[0]) || 1, dy = (max[1] - min[1]) || 1, dz = (max[2] - min[2]) || 1;
      const radius = Math.sqrt(dx * dx + dy * dy + dz * dz) / 2 || 1;
      baseHalfH = perspHalfHeight(radius);
    }
    applyZoomFactor();
    applyCamera();
    dirty = true;
    return projection;
  }

  function setTheme(t) {
    theme = t === 'light' ? 'light' : 'dark';
    const c = THEMES[theme];
    try { renderer.setClearColor(c.bg, 1); } catch (e) {}
    scene.background = new THREE.Color(c.bg);
    if (solidMesh) solidMesh.material.color.setHex(c.mesh);
    if (edgeLines) edgeLines.material.color.setHex(c.edge);
    // ⚠️ 候选边**不跟随主题**：它必须与红色的正式选中同色系
    //    （见 CANDIDATE_EDGE_COLOR 处的说明），故这里不 setHex。
    // GridHelper 颜色烘焙在顶点色里 → 重建
    if (grid) {
      scene.remove(grid);
      grid.geometry.dispose(); grid.material.dispose();
      grid = null;
      if (gridOn) { gridOn = false; setGrid(true); }
    }
    dirty = true;
  }

  function setMeasurePoints(pts) {
    if (!measureLine) {
      const lg = new THREE.BufferGeometry();
      const lm = new THREE.LineBasicMaterial({ color: 0x22c55e, depthTest: false, transparent: true });
      measureLine = new THREE.LineSegments(lg, lm);
      measureLine.renderOrder = 1000;
      meshGroup.add(measureLine);
      const mg = new THREE.BufferGeometry();
      const mm = new THREE.PointsMaterial({ color: 0x22c55e, size: 9, sizeAttenuation: false, depthTest: false });
      measureMarkers = new THREE.Points(mg, mm);
      measureMarkers.renderOrder = 1001;
      meshGroup.add(measureMarkers);
    }
    if (!pts || !pts.length) { measureLine.visible = false; measureMarkers.visible = false; dirty = true; return; }
    const lp = [];
    for (let i = 0; i < pts.length - 1; i++) lp.push(pts[i][0], pts[i][1], pts[i][2], pts[i + 1][0], pts[i + 1][1], pts[i + 1][2]);
    measureLine.geometry.dispose();
    const lg = new THREE.BufferGeometry();
    lg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(lp), 3));
    measureLine.geometry = lg;
    measureLine.visible = lp.length > 0;
    measureMarkers.geometry.dispose();
    const mp = [];
    pts.forEach((p) => mp.push(p[0], p[1], p[2]));
    const mg = new THREE.BufferGeometry();
    mg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(mp), 3));
    measureMarkers.geometry = mg;
    measureMarkers.visible = true;
    dirty = true;
  }
  function clearMeasure() { setMeasurePoints(null); }

  // 边折线中点投影到屏幕（供自动化选边验证 / 未来标注重定位）
  function edgeMidScreen(edgeIndex) {
    if (!segPos && pendingEdgeData) buildEdgeSegments(pendingEdgeData.edgePoints, pendingEdgeData.edgeGroups, pendingEdgeData.edges);
    if (!entRange || !segPos || edgeIndex * 2 + 1 >= entRange.length) return null;
    const start = entRange[edgeIndex * 2];
    const count = entRange[edgeIndex * 2 + 1];
    if (!count) return null;
    const s = (start + Math.floor(count / 2)) * 6;
    return projectToScreen(
      (segPos[s] + segPos[s + 3]) / 2,
      (segPos[s + 1] + segPos[s + 4]) / 2,
      (segPos[s + 2] + segPos[s + 5]) / 2);
  }

  // 边的线段范围（自动化选边质量统计用）：返回 [startSeg, segCount] 或 null
  function edgeRange(edgeIndex) {
    if (!segPos && pendingEdgeData) buildEdgeSegments(pendingEdgeData.edgePoints, pendingEdgeData.edgeGroups, pendingEdgeData.edges);
    if (!entRange || !segPos || edgeIndex * 2 + 1 >= entRange.length) return null;
    const start = entRange[edgeIndex * 2];
    const count = entRange[edgeIndex * 2 + 1];
    return count > 0 ? [start, count] : null;
  }

  // 边上参数 t∈[0,1] 处的**折线插值点**投影到屏幕。
  // ⚠️ 沿屏幕长度均匀取点，而不是沿段序：采样点必须落在边真实经过的地方，
  //    否则「拾取失败」会混入「我根本没点在边上」这种自造误差。
  function edgePointScreen(edgeIndex, t) {
    const r = edgeRange(edgeIndex);
    if (!r) return null;
    refreshPickMatrix();
    const [start, count] = r;
    const f = Math.max(0, Math.min(1, t)) * (count - 1);
    const i0 = Math.floor(f);
    const i1 = Math.min(count - 1, i0 + 1);
    const u = f - i0;
    const a = (start + i0) * 6, b = (start + i1) * 6;
    const wx = segPos[a] + (segPos[b] - segPos[a]) * u;
    const wy = segPos[a + 1] + (segPos[b + 1] - segPos[a + 1]) * u;
    const wz = segPos[a + 2] + (segPos[b + 2] - segPos[a + 2]) * u;
    const screen = pickCore.projectPoint(_vpM.elements, wx, wy, wz, cssW, cssH, [0, 0, 0]);
    return screen ? [screen[0], screen[1]] : null;
  }

  // ── 触摸控制器 ──
  let lastTouches = null;
  function touchStart(touches) {
    lastTouches = touches.map((t) => ({ x: t.x, y: t.y }));
  }
  function touchMove(touches) {
    if (!lastTouches || !touches.length) return;
    if (is2D) {
      const worldPerPx = 2 * view2d.halfH / cssH;
      if (touches.length === 1 && lastTouches.length === 1) {
        view2d.cx -= (touches[0].x - lastTouches[0].x) * worldPerPx;
        view2d.cy += (touches[0].y - lastTouches[0].y) * worldPerPx;
      } else if (touches.length === 2 && lastTouches.length === 2) {
        const dold = Math.hypot(lastTouches[0].x - lastTouches[1].x, lastTouches[0].y - lastTouches[1].y);
        const dnew = Math.hypot(touches[0].x - touches[1].x, touches[0].y - touches[1].y);
        if (dnew > 0) view2d.halfH = Math.max(1e-4, view2d.halfH * (dold / dnew));
        const ox = (lastTouches[0].x + lastTouches[1].x) / 2, oy = (lastTouches[0].y + lastTouches[1].y) / 2;
        const nx = (touches[0].x + touches[1].x) / 2, ny = (touches[0].y + touches[1].y) / 2;
        view2d.cx -= (nx - ox) * worldPerPx;
        view2d.cy += (ny - oy) * worldPerPx;
      }
      updateOrtho();
      lastTouches = touches.map((t) => ({ x: t.x, y: t.y }));
      return;
    }
    if (touches.length === 1 && lastTouches.length === 1) {
      const dx = touches[0].x - lastTouches[0].x;
      const dy = touches[0].y - lastTouches[0].y;
      // 旋转前后各取一次视线方向：up 覆盖要跟着视线一起搬，
      // 否则拖到正面/背面机位时 up 与视线平行 ⇒ lookAt 退化 ⇒ 画面 180° 翻转。
      viewDir(_prevDir);
      orbit.az -= dx * ROT_SPEED;
      orbit.el -= dy * ROT_SPEED;
      const EPS = 0.05;
      orbit.el = Math.max(EPS, Math.min(Math.PI - EPS, orbit.el));
      viewDir(_nextDir);
      transportUp(_prevDir, _nextDir);
      applyCamera();
    } else if (touches.length === 2 && lastTouches.length === 2) {
      const dold = Math.hypot(lastTouches[0].x - lastTouches[1].x, lastTouches[0].y - lastTouches[1].y);
      const dnew = Math.hypot(touches[0].x - touches[1].x, touches[0].y - touches[1].y);
      if (dold > 0) {
        const scale = dold / dnew;
        // 缩放统一走 zoomFactor（跨投影一致）：透视下它体现为 radius，正交下为 halfH。
        zoomFactor = Math.max(zoomFactor * scale, 1e-4);
        applyZoomFactor();
      }
      // 双指中点平移
      const ox = (lastTouches[0].x + lastTouches[1].x) / 2;
      const oy = (lastTouches[0].y + lastTouches[1].y) / 2;
      const nx = (touches[0].x + touches[1].x) / 2;
      const ny = (touches[0].y + touches[1].y) / 2;
      panBy(nx - ox, ny - oy);
      applyCamera();
    }
    lastTouches = touches.map((t) => ({ x: t.x, y: t.y }));
  }
  function touchEnd(touches) {
    lastTouches = touches && touches.length ? touches.map((t) => ({ x: t.x, y: t.y })) : null;
  }
  // 重置手势锚点：探选态下我们**不**把 touchMove 转发进来（否则会旋转），
  // 于是 lastTouches 会停留在按下时刻。等探选结束、用户下一次拖动时，
  // 第一帧的 dx/dy 会是「按下点 → 当前点」的巨大差值 ⇒ 画面猛地跳一下。
  // 进入探选态时调用一次即可把锚点对齐到当前手指位置。
  function resetTouchAnchor(touches) {
    if (touches && touches.length) lastTouches = touches.map((t) => ({ x: t.x, y: t.y }));
    else lastTouches = null;
  }

  // ── 探选拾取：帧节流钩子 ──
  // 边拾取是 O(N) 全量扫描（7.5 万线段单次 ~60ms，见 tools/pick-node-test.mjs），
  // 绝不能每个 touchmove 都跑。这里做「覆盖式队列 + 每帧至多一次」：
  //   requestProbePick → 覆盖 pending（只留最新位置）
  //   frame() 里取出并调用 handler（每帧最多 1 次）
  // 页面层再叠加「4px 位移阈值 + 同位置缓存」，三重限流。
  let probePickPending = null;
  let probePickHandler = null;
  function requestProbePick(job) {
    // 覆盖式：只保留最新一次，避免积压导致高亮滞后越久越久
    probePickPending = job;
  }
  function setProbePickHandler(fn) {
    probePickHandler = typeof fn === 'function' ? fn : null;
    if (!fn) probePickPending = null;
  }
  function panBy(dx, dy) {
    // 在相机平面内平移 target（与相机移动方向相反）
    const dist = orbit.radius;
    // 每像素对应的世界长度：
    //   透视 ⇒ 由 fov 与视距决定（worldPerPx 随距离变化）
    //   正交 ⇒ 由取景半高决定（与视距无关：正交投影没有近大远小）
    const worldPerPx = projection === 'orthographic'
      ? (2 * currentHalfH() / cssH)
      : (2 * Math.tan(FOV * Math.PI / 360) * dist / cssH);
    const cam = activeCamera();
    const right = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 0);
    const up = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 1);
    orbit.target.addScaledVector(right, -dx * worldPerPx);
    orbit.target.addScaledVector(up, dy * worldPerPx);
  }

  function resize(w, h) {
    opts.width = w; opts.height = h;
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
    renderer.setSize(w, h, false);
    if (is2D) { updateOrtho(); }
    else {
      applyCamera();   // 视口比例（透视 aspect / 正交 left-right-top-bottom）都在 applyCamera 里
    }
  }

  function getInfo() {
    // 读**生效相机**的 near/far：正交模式下透视相机的值没有意义（会误导诊断）
    const cam = activeCamera();
    return {
      triangleCount: lastModel && lastModel.measures ? lastModel.measures.triangleCount : 0,
      positionCount: lastModel && lastModel.measures ? lastModel.measures.positionCount : 0,
      edgeCount: edgeMeta.length,
      projection,
      depth: Object.assign(
        { near: cam.near, far: cam.far, bits: depthBits, modelR, gridExtent },
        cam.near > 0
          ? { ratio: cam.far / cam.near, dist: orbit.radius }
          : {}
      ),
    };
  }

  // 渲染循环（按需）：句柄可取消，避免页面销毁后仍在调度
  let disposed = false;
  let renderErr = null;
  let rafId = null;
  function requestFrame(cb) {
    if (canvas && typeof canvas.requestAnimationFrame === 'function') return { kind: 'raf', id: canvas.requestAnimationFrame(cb) };
    return { kind: 'timeout', id: setTimeout(cb, 16) };
  }
  function cancelFrame(h) {
    if (!h) return;
    try {
      if (h.kind === 'raf' && canvas && typeof canvas.cancelAnimationFrame === 'function') canvas.cancelAnimationFrame(h.id);
      else clearTimeout(h.id);
    } catch (e) {}
  }
  function frame() {
    if (disposed) return;
    // 探选拾取：每帧至多执行一次，且放在 render 之前 —— 拾取结果会置脏
    // （setCandidateEdge/Face 里 dirty=true），这样同一帧就能把新候选画出来，
    // 不会晚一帧。
    if (probePickPending && probePickHandler) {
      const job = probePickPending;
      probePickPending = null;
      try { probePickHandler(job); }
      catch (e) { renderErr = renderErr || String((e && e.message) || e); }
    }
    if (dirty) {
      try { renderer.render(scene, activeCamera()); }
      catch (e) { renderErr = renderErr || String((e && e.message) || e); }
      dirty = false;
    }
    rafId = requestFrame(frame);
  }
  frame();

  // 整帧读回缓冲：缓存复用，避免诊断/自动化期间反复分配 ~12MB
  let probeBuf = null;

  // 同步渲染一帧并读回像素，验证画布确有模型内容（供自动化断言）
  // 注意：不能用少量点采样——2D 线框是细线，8×8=64 个点会整体漏掉（DWG/DXF 实测
  // 同一张图分别得到 0 和 2，而截图证明两者都已渲染）。故整帧读回后统计非背景像素。
  function probeRender() {
    const gl = renderer.getContext();
    const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
    const bgHex = THEMES[theme].bg; // 背景参考色随主题变化
    const bgv = [(bgHex >> 16) & 255, (bgHex >> 8) & 255, bgHex & 255];
    const isDiff = (px, i) => Math.abs(px[i] - bgv[0]) + Math.abs(px[i + 1] - bgv[1]) + Math.abs(px[i + 2] - bgv[2]) > 24;
    const info = { w, h, samples: 0 };
    let nonBg = 0;
    try {
      renderer.render(scene, activeCamera());
      const MAX_PX = 4e6; // 整帧读回上限（≈4M 像素 / 16MB），超出则退回点采样
      if (w * h <= MAX_PX) {
        if (!probeBuf || probeBuf.length !== w * h * 4) {
          probeBuf = new Uint8Array(w * h * 4);
        }
        gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, probeBuf);
        info.samples = w * h;
        for (let i = 0; i < probeBuf.length; i += 4) if (isDiff(probeBuf, i)) nonBg++;
      } else {
        const N = 64;
        const px = new Uint8Array(4);
        info.samples = N * N;
        for (let i = 0; i < N; i++) {
          for (let j = 0; j < N; j++) {
            const x = Math.floor(((j + 0.5) / N) * w);
            const y = Math.floor(((i + 0.5) / N) * h);
            gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
            if (isDiff(px, 0)) nonBg++;
          }
        }
      }
      info.nonBg = nonBg;
      // 角落与中心像素（诊断用）
      const corner = new Uint8Array(4);
      gl.readPixels(3, h - 4, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, corner);
      info.corner = [corner[0], corner[1], corner[2], corner[3]];
      const ctr = new Uint8Array(4);
      gl.readPixels(Math.floor(w / 2), Math.floor(h / 2), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, ctr);
      info.center = [ctr[0], ctr[1], ctr[2], ctr[3]];
    } catch (e) {
      info.err = String((e && e.message) || e);
    }
    info.renderErr = renderErr || null;
    info.grid = { present: !!grid, visible: !!(grid && grid.visible) };
    info.mode2d = is2D;
    // 几何与相机诊断
    try {
      if (solidMesh) {
        const g = solidMesh.geometry;
        const attr = g.getAttribute('position');
        info.attrType = Object.prototype.toString.call(attr);
        info.attrCount = attr ? attr.count : null;
        info.arrayType = attr && attr.array ? Object.prototype.toString.call(attr.array) : null;
        info.arrayLen = attr && attr.array ? attr.array.length : null;
        info.lastMeshStats = lastMeshStats || null;
        info.indexLen = g.index ? g.index.array.length : null;
        info.meshVisible = solidMesh.visible;
        if (attr && attr.array && attr.array.length) {
          const arr = attr.array;
          let minx = Infinity, miny = Infinity, minz = Infinity, maxx = -Infinity, maxy = -Infinity, maxz = -Infinity;
          for (let i = 0; i < arr.length; i += 3) {
            if (arr[i] < minx) minx = arr[i]; if (arr[i] > maxx) maxx = arr[i];
            if (arr[i + 1] < miny) miny = arr[i + 1]; if (arr[i + 1] > maxy) maxy = arr[i + 1];
            if (arr[i + 2] < minz) minz = arr[i + 2]; if (arr[i + 2] > maxz) maxz = arr[i + 2];
          }
          info.geoBB = [minx, miny, minz, maxx, maxy, maxz];
          info.first9 = Array.prototype.slice.call(arr.slice(0, 9));
        }
      }
      info.camPos = (() => { const c = activeCamera().position; return [c.x, c.y, c.z]; })();
      info.camTarget = [orbit.target.x, orbit.target.y, orbit.target.z];
      info.camRadius = orbit.radius;
      info.projection = projection;
    } catch (e) { info.statsErr = String((e && e.message) || e); }
    return info;
  }

  function dispose() {
    disposed = true;
    cancelFrame(rafId); rafId = null;
    // 先从场景移除，再释放独占几何/材质（避免渲染循环再引用已释放资源）
    const release = (obj, parent) => {
      if (!obj) return;
      try { if (parent) parent.remove(obj); } catch (e) {}
      try { if (obj.geometry) obj.geometry.dispose(); } catch (e) {}
      try { if (obj.material) obj.material.dispose(); } catch (e) {}
    };
    release(solidMesh, meshGroup); solidMesh = null;
    release(edgeLines, meshGroup); edgeLines = null;
    release(highlightLines, meshGroup); highlightLines = null;
    release(candidateLines, meshGroup); candidateLines = null;
    release(faceOverlay, meshGroup); faceOverlay = null;
    release(candidateFaceOverlay, meshGroup); candidateFaceOverlay = null;
    release(measureLine, meshGroup); measureLine = null;
    release(measureMarkers, meshGroup); measureMarkers = null;
    release(grid, scene); grid = null;
    try { renderer.dispose(); } catch (e) {}
    try { platform.dispose(); } catch (e) {}
    segPos = segEdgeId = null; segCount = 0;
    pendingEdgeData = null;
    entRange = null;
    edgeMeta = [];
    lastModel = null;
    modelR = 0;
    gridExtent = null;
    is2D = false;
    faces = [];
    candidateEdge = -1; candidateFace = -1;
    // 释放探选拾取钩子：页面若已卸载，handler 里的 setData 会打到已销毁的页面
    probePickHandler = null;
    probePickPending = null;
  }

  return {
    setModel, setDXF, setMode, setView, fitView, setGrid, setTheme,
    setProjection,
    getProjection: () => projection,
    pickEdge, clearPick, pickFace, clearPickFace, edgeMidScreen, setHighlightFace,
    pickEdgeDetail, setPickOptions, getPickOptions, setHighlightEdge,
    edgeRange, edgePointScreen,
    // ── 探选：只算不落的拾取 + 淡色候选高亮 + 帧节流钩子 ──
    pickEdgeAt, pickFaceAt,
    setCandidateEdge, setCandidateFace, clearCandidate, getCandidate,
    requestProbePick, setProbePickHandler, resetTouchAnchor,
    // 诊断：某个屏幕点的射线是否命中实体面、命中深度是多少（无命中返回 null）
    frontSurfaceProbe(px, py) {
      const d = frontSurfaceDepth(px, py);
      return { hasSolid: !!(solidMesh && solidMesh.visible), depth: d, is2D };
    },
getOrbitRadius() { return orbit.radius; },
    // 按倍数拉远/拉近（自动化多视角量测用；用户侧走双指缩放）
    zoomBy(k) {
      if (!is2D && k > 0) {
        zoomFactor = Math.max(zoomFactor * k, 1e-4);
        applyZoomFactor();
        applyCamera();
      }
      return orbit.radius;
    },
    // ── 自动化诊断用的只读探针（自动化要复刻「旧实现」做对照，故必须能取到
    //    底层线段与投影/距离工具；生产路径一律走 pickEdge/pickEdgeDetail）──
    __segments() {
      if (!segPos && pendingEdgeData) buildEdgeSegments(pendingEdgeData.edgePoints, pendingEdgeData.edgeGroups, pendingEdgeData.edges);
      return { segPos, segCount, segEdgeId, entRange };
    },
    // ⚠️ 诊断专用：**只读** segPos 状态，绝不触发构建。
    //    为什么必须与 __segments 分开：__segments() 里有
    //    `if (!segPos && pendingEdgeData) buildEdgeSegments(...)`，
    //    会替调用方把边线段建好 ⇒ 任何经过它的探针都会量到「一切正常」，
    //    而真实用户走 pickEdgeDetail（无此兜底）恰恰可能选不中。
    //    这个「量测自己修好了被测对象」的陷阱让此前所有自动化精确率数字失效。
    __segState() {
      return {
        segPosNull: segPos === null,
        segCount,
        pendingEdgeData: !!pendingEdgeData,
        edgeLinesExists: !!edgeLines,
        hasEdgeMeta: (edgeMeta && edgeMeta.length) || 0,
        mode: lastMode,
        // 首次延迟构建耗时（ms）：判断「方案A 首次卡顿」是否可接受的依据
        buildMs: lastBuildMs,
      };
    },
    projectScreen(x, y, z) { const p = projectToScreen(x, y, z); return p; },
    pointSegDist2(px, py, ax, ay, bx, by) { return pickCore.pointSegDist2(px, py, ax, ay, bx, by); },
    // 诊断：指定某一条线段上离点击点最近的点的屏幕距离²与相机距离。
    // 为什么单独暴露：遮挡归因需要「只看**目标边自己**那一段的深度」，
    // 不能让 pickEdgeDetail 的全局最优候选代答——那会把「别的边挡住了」
    // 误读成「这条边很深」。返回新对象（诊断路径不在点击热路径上）。
    __segNearestFor(px, py, segIndex) {
      refreshPickMatrix();
      const r = segNearest(px, py, segIndex);
      return { d2: r.d2, depth: r.depth, screenLen: r.screenLen };
    },
    setMeasurePoints, clearMeasure,
    touchStart, touchMove, touchEnd,
    resize, getInfo, dispose, probeRender,
    is2D: () => is2D,
    get selectedEdge() { return selectedEdge; },
    get selectedFace() { return selectedFace; },
    THREE,
  };
}

module.exports = { createViewer };
