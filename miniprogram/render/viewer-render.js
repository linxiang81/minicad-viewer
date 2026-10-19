// viewer-render.js — 3D 渲染层（three-platformize）。
// 主线程：接收 Worker 产出的 mesh + 边几何，构建场景；自定义触摸轨道控制器；
// 屏幕空间选边（raycaster 对线段不稳定，改用投影点-线距离更可靠）。
// 不依赖 three 的 OrbitControls（其 DOM 事件模型在小程序需额外桥接）。
const { THREE, setupPlatform } = require('./three-platform');
const { computeDepthRange } = require('./depth-range');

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

  const camera = new THREE.PerspectiveCamera(45, cssW / cssH, 0.01, 1e7);
  // 轨道状态（球坐标，围绕 target）
  const orbit = { az: Math.PI / 4, el: Math.PI / 3, radius: 100, target: new THREE.Vector3(0, 0, 0) };
  const ROT_SPEED = 0.006;
  const PAN_SPEED = 0.0026;

  // 2D（DXF）视图：正交相机 + 平移/缩放
  const ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, -1e6, 1e6);
  let is2D = false;
  const view2d = { cx: 0, cy: 0, halfH: 100 };
  function activeCamera() { return is2D ? ortho : camera; }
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
  let dirty = true;
  let lastModel = null;
  let lastMode = 'shaded';
  let lastBuildMs = 0;
  let lastMeshStats = null;

  function applyCamera() {
    const { az, el, radius, target } = orbit;
    const sinE = Math.sin(el), cosE = Math.cos(el);
    const sinA = Math.sin(az), cosA = Math.cos(az);
    camera.position.set(
      target.x + radius * sinE * cosA,
      target.y + radius * cosE,
      target.z + radius * sinE * sinA
    );
    camera.up.set(0, 1, 0);
    camera.lookAt(target);
    // 动态深度范围：near/far 随视距收紧，避免大 far/near 比导致的 z-fighting（远处碎片化）
    const dr = computeDepthRange({ dist: radius, R: modelR, target, gridExtent });
    camera.near = dr.near;
    camera.far = dr.far;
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
    const fov = camera.fov * Math.PI / 180;
    orbit.radius = radius / Math.sin(fov / 2) * 1.25;
    orbit.az = Math.PI / 4; orbit.el = Math.PI / 3;
    applyCamera();
  }

  function setMode(mode) {
    lastMode = mode;
    if (!solidMesh) return;
    // 线框/混合/透明需要边线 → 首次使用时才创建
    if (mode !== 'shaded') ensureEdgeLines();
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
    switch (name) {
      case 'top': s = dirToSpherical(0, 1, 0); break;
      case 'front': s = dirToSpherical(0, 0, 1); break;
      case 'back': s = dirToSpherical(0, 0, -1); break;
      case 'left': s = dirToSpherical(-1, 0, 0); break;
      case 'right': s = dirToSpherical(1, 0, 0); break;
      case 'iso': default: s = dirToSpherical(1, 1, 1); break;
    }
    orbit.az = s.az; orbit.el = s.el;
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
  function pointSegDist2(px, py, ax, ay, bx, by) {
    const vx = bx - ax, vy = by - ay;
    const wx = px - ax, wy = py - ay;
    const c1 = vx * wx + vy * wy;
    if (c1 <= 0) return (px - ax) * (px - ax) + (py - ay) * (py - ay);
    const c2 = vx * vx + vy * vy;
    let t = c1 / c2;
    if (t > 1) t = 1;
    const cx = ax + t * vx, cy = ay + t * vy;
    return (px - cx) * (px - cx) + (py - cy) * (py - cy);
  }
  // ── 选边可调参数（由 setPickOptions 写入）──
  // 为什么要有这些开关：旧实现对所有线段用**固定 14px 阈值 + 遍历顺序首个最小**裁决。
  // 在 2.7MB 的真实模型（几百条边挤在几十像素内）里，14px 内的候选有几十条，
  // 平局时按 segCount 顺序取先来者 ⇒ 用户点 A 边经常高亮 B 边 —— 即「经常选不中」。
  const pickOpts = {
    // 命中半径（CSS px）。
    // ⚠️ 14 是**实测**值不是拍脑袋：T1.stp（664 边）在 14px 下精确率 92.45%。
    //    曾在没有依据的情况下改成 18px（只为了让「候选更多」），实测反而更差 ——
    //    阈值越大，同一区域里挤进来的无关边越多，错选率随之上升。
    tolerance: 14,
    ignoreOcclusion: true // true = 穿透选边（旧行为）；false = 只选未被面挡住的边
  };
  function setPickOptions(o) {
    if (!o) return;
    if (typeof o.occlusionSlop === 'number' && o.occlusionSlop > 0) pickOpts.occlusionSlop = o.occlusionSlop;
    if (typeof o.ignoreOcclusion === 'boolean') pickOpts.ignoreOcclusion = o.ignoreOcclusion;
    if (typeof o.tolerance === 'number' && o.tolerance > 0) pickOpts.tolerance = o.tolerance;
  }
  function getPickOptions() { return Object.assign({}, pickOpts); }

  const _pa = new THREE.Vector3();
  const _pb = new THREE.Vector3();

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

  // 线段上离点击点最近的屏幕距离（CSS px²）。
  // ⚠️ **零分配**：大模型有 ~75k 线段，一次点击若每段 new 一个 Vector3 就是 22 万个对象，
  // 在 iOS 上足以卡住一帧以上（约束 #11 的量级）。所有临时量都写进复用的标量/矩阵。
  // 同时返回最近点的**相机距离**（世界单位），供遮挡比较——屏幕距离与深度量纲不同，
  // 不可混用：前者是「用户点得准不准」，后者是「谁挡住了谁」。
  // ⚠️ 返回的是**共享可变对象**：调用方必须当次读完再用，下次调用会覆盖。
  // 这是零分配的前提（见下），所以不允许 `const a = segNearest(); const b = segNearest();` 这种写法。
  const _segOut = { d2: 0, depth: 0, screenLen: 0 };
  function segNearest(px, py, i) {
    const s = i * 6;
    const m = _vpM.elements;
    // 世界 → 裁剪（手写 4×4）。
    // ⚠️ **行约定必须与 three.js 的 applyMatrix4 一致**（elements 是列主序）：
    //     x' = e0*x + e4*y + e8*z + e12
    //     y' = e1*x + e5*y + e9*z + e13
    //     z' = e2*x + e6*y + e10*z + e14
    //     w' = e3*x + e7*y + e11*z + e15
    // 这里曾经把 x' 写进了 w 的位置 ⇒ 「w≤0 丢弃」丢掉的其实是屏幕中央的点，
    // 而屏幕坐标用 x 当除数 ⇒ 拾取全线失效。是靠 tools/pick-node-test.mjs 用
    // **真实 three 的 project()** 交叉比对才抓到的 —— 镜像测试用同样错误的约定会全绿。
    const ax = segPos[s], ay = segPos[s + 1], az = segPos[s + 2];
    const bx = segPos[s + 3], by = segPos[s + 4], bz = segPos[s + 5];
    const aw = m[3] * ax + m[7] * ay + m[11] * az + m[15];
    const bw = m[3] * bx + m[7] * by + m[11] * bz + m[15];
    const axc = m[0] * ax + m[4] * ay + m[8] * az + m[12];
    const ayc = m[1] * ax + m[5] * ay + m[9] * az + m[13];
    const bxc = m[0] * bx + m[4] * by + m[8] * bz + m[12];
    const byc = m[1] * bx + m[5] * by + m[9] * bz + m[13];
    // w = 相机前方距离的倍数：≤0 说明点在相机背后/视锥外 → 不可拾取
    if (aw <= 1e-9 || bw <= 1e-9) { _segOut.d2 = Infinity; _segOut.depth = Infinity; _segOut.screenLen = 0; return _segOut; }
    const aSx = ((axc / aw) * 0.5 + 0.5) * cssW, aSy = (0.5 - (ayc / aw) * 0.5) * cssH;
    const bSx = ((bxc / bw) * 0.5 + 0.5) * cssW, bSy = (0.5 - (byc / bw) * 0.5) * cssH;
    // 点-线段最近距离
    const vx = bSx - aSx, vy = bSy - aSy;
    const wxx = px - aSx, wyy = py - aSy;
    const c2 = vx * vx + vy * vy;
    const c1 = vx * wxx + vy * wyy;
    let t = c2 > 0 ? c1 / c2 : 0;
    if (t < 0) t = 0; else if (t > 1) t = 1;
    const cx = aSx + t * vx, cy = aSy + t * vy;
    _segOut.d2 = (px - cx) * (px - cx) + (py - cy) * (py - cy);
    _segOut.screenLen = Math.sqrt(c2);
    // 最近点的世界坐标：透视下屏幕上的 t **不能**直接当世界 lerp 参数
    // （透视除法非线性，直接插值会让深度系统性偏大 ⇒ 遮挡判定把前面的边误判成被挡）。
    // 正确公式：屏幕位置是 1/w 的线性函数，故
    //     1/w(t) = (1-t)/aw + t/bw  ⇒  目标世界点 = 该 1/w 处对应的点
    // 由 w 的调和插值反解，再用 t 在两端点间取点（w 是端点的 1/w 的线性组合，
    // 对应世界点即端点按同一权重线性插值 —— 这是 three.js unproject 的同一支推导）。
    const wa2 = (1 - t) / aw, wb2 = t / bw;
    const wsum = wa2 + wb2;
    const ka = wsum > 0 ? wa2 / wsum : 1 - t;
    const kb = wsum > 0 ? wb2 / wsum : t;
    const wx = ax * ka + bx * kb, wy = ay * ka + by * kb, wz = az * ka + bz * kb;
    const cpx = camera.position.x, cpy = camera.position.y, cpz = camera.position.z;
    _segOut.depth = Math.sqrt((wx - cpx) * (wx - cpx) + (wy - cpy) * (wy - cpy) + (wz - cpz) * (wz - cpz));
    return _segOut;
  }

  // 遮挡面：屏幕点处射线命中的第一个实体面（世界距离）。无命中 null。仅不穿透时算。
  const _occRay = new THREE.Raycaster();
  const _occNdc = new THREE.Vector2();
  function frontSurfaceDepth(px, py) {
    if (!solidMesh || !solidMesh.visible) return null;
    _occNdc.set((px / cssW) * 2 - 1, -(py / cssH) * 2 + 1);
    _occRay.setFromCamera(_occNdc, camera);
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
    const opts = o ? Object.assign({}, pickOpts, o) : pickOpts;
    refreshPickMatrix();
    const tolPx = opts.tolerance;
    const tolPx2 = tolPx * tolPx;
    // 只有「遮挡剔除」模式才需要射线求交（穿透模式完全不碰深度，省掉每点击一次射线求交）
    const front = (!opts.ignoreOcclusion && solidMesh && solidMesh.visible && !is2D)
      ? frontSurfaceDepth(px, py) : null;
    // 遮挡容差（世界单位）。默认 = 包围球半径的 10%，**实测标定**而非拍脑袋。
    //
    // ⚠️ 为什么需要这么大的容差：边是**面与面的交线**，必然落在实体表面上；
    //    而「遮挡面深度」来自射线命中的**三角形内部**，那个点几乎总是比边的
    //    实际位置更靠近相机 ⇒ `edgeDepth - frontDepth` 系统性为正。
    //    T1.stp（2.7MB / 664 边）实测扫描（tools/probe-slop.cjs）：
    //
    //      因子   0.005   0.01    0.02    0.05    0.10    0.25
    //      精确率 18.8%   39.6%   50.2%   84.4%   88.6%   88.6%
    //
    //    ⇒ 1% 时有 728/1409 个候选被误判为「被挡」（精确率塌到 38.97%），
    //      10% 起进入饱和平台；取 10%：既覆盖几何差，又远离平台右端
    //      （再放大只会逐渐放过真正深埋的背面边，0.25 虽同分但那是因为模型里
    //      没有「差 10%~25% 深度」的中间层，不代表更大更安全）。
    const R = Math.max(1e-6, orbit.radius * 0.5);
    const slop = (opts.occlusionSlop != null && opts.occlusionSlop > 0)
      ? opts.occlusionSlop
      : Math.max(1e-4, R * 0.2);

    let bestI = -1, bestD2 = tolPx2, bestDepth = Infinity;
    let candidates = 0, occluded = 0;

    for (let i = 0; i < segCount; i++) {
      const r = segNearest(px, py, i);
      if (r.d2 >= tolPx2) continue;
      candidates++;
      if (front != null && r.depth > front + slop) { occluded++; continue; }
      // 裁决只认屏幕距离，**且严格单调**：
      //   · d² 更小 ⇒ 一定赢（哪怕只小 0.001 px²）
      //   · d² 相等 ⇒ 深度更小者赢（消除遍历顺序依赖）
      //
      // ⚠️ 2026-10-12 的退化就出在把 tie-break 写成「|d² 差 <4px² 时比深度」。
      //    实测 T1.stp（664 边）：那版精确率 24.85%，而「纯 d² + 严格相等才比深度」
      //    的旧裁决是 92.45%。原因是**已经精确命中（d²=0）的边会被差 1px 但更近的
      //    邻居边推翻** —— 「差一点点」不是「打平」，拿深度去裁决它必然选错。
      if (r.d2 < bestD2 || (r.d2 === bestD2 && r.depth < bestDepth)) {
        bestD2 = r.d2; bestDepth = r.depth; bestI = i;
      }
    }

    if (bestI < 0) return null;
    return {
      edgeIndex: segEdgeId[bestI],
      segIndex: bestI,
      screenDistPx: Math.sqrt(bestD2),
      depth: bestDepth,
      frontDepth: front,
      candidates, occluded,
      // 命中是否落在遮挡面之后（UI 可据此提示「这条边被挡住了」）
      pickedBehindSurface: front != null && bestDepth > front + slop,
      tolerance: tolPx,
      ignoreOcclusion: !!opts.ignoreOcclusion
    };
  }

  function pickEdge(px, py, o) {
    const r = pickEdgeDetail(px, py, o);
    if (!r) return -1;
    setHighlightEdge(r.edgeIndex);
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
    _ray.setFromCamera(_ndc, camera);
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

  // ── 两点测距可视化（连线 + 端点标记）──
  let measureLine = null;
  let measureMarkers = null;
  let gridOn = false;
  let theme = 'dark';
  const THEMES = {
    dark: { bg: 0x0b1220, mesh: 0x9fb3c8, edge: 0x7dd3fc, gridMain: 0x2a3a5c, gridSub: 0x16223a },
    light: { bg: 0xf2f5fb, mesh: 0x8ea3bd, edge: 0x1d4ed8, gridMain: 0xb9c6da, gridSub: 0xd9e2f0 },
  };

  function setTheme(t) {
    theme = t === 'light' ? 'light' : 'dark';
    const c = THEMES[theme];
    try { renderer.setClearColor(c.bg, 1); } catch (e) {}
    scene.background = new THREE.Color(c.bg);
    if (solidMesh) solidMesh.material.color.setHex(c.mesh);
    if (edgeLines) edgeLines.material.color.setHex(c.edge);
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
    const e = _vpM.elements;
    const w = e[3] * wx + e[7] * wy + e[11] * wz + e[15];
    if (w <= 1e-9) return null;
    const x = e[0] * wx + e[4] * wy + e[8] * wz + e[12];
    const y = e[1] * wx + e[5] * wy + e[9] * wz + e[13];
    return [((x / w) * 0.5 + 0.5) * cssW, (0.5 - (y / w) * 0.5) * cssH];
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
      orbit.az -= dx * ROT_SPEED;
      orbit.el -= dy * ROT_SPEED;
      const EPS = 0.05;
      orbit.el = Math.max(EPS, Math.min(Math.PI - EPS, orbit.el));
      applyCamera();
    } else if (touches.length === 2 && lastTouches.length === 2) {
      const dold = Math.hypot(lastTouches[0].x - lastTouches[1].x, lastTouches[0].y - lastTouches[1].y);
      const dnew = Math.hypot(touches[0].x - touches[1].x, touches[0].y - touches[1].y);
      if (dold > 0) {
        const scale = dold / dnew;
        orbit.radius = Math.max(orbit.radius * scale, 0.02);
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
  function panBy(dx, dy) {
    // 在相机平面内平移 target（与相机移动方向相反）
    const dist = orbit.radius;
    const worldPerPx = 2 * Math.tan(camera.fov * Math.PI / 360) * dist / cssH;
    const right = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0);
    const up = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 1);
    orbit.target.addScaledVector(right, -dx * worldPerPx);
    orbit.target.addScaledVector(up, dy * worldPerPx);
  }

  function resize(w, h) {
    opts.width = w; opts.height = h;
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    if (is2D) updateOrtho(); else applyCamera();
  }

  function getInfo() {
    return {
      triangleCount: lastModel && lastModel.measures ? lastModel.measures.triangleCount : 0,
      positionCount: lastModel && lastModel.measures ? lastModel.measures.positionCount : 0,
      edgeCount: edgeMeta.length,
      depth: Object.assign(
        { near: camera.near, far: camera.far, bits: depthBits, modelR, gridExtent },
        camera.near > 0
          ? { ratio: camera.far / camera.near, dist: orbit.radius }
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
      info.camPos = [camera.position.x, camera.position.y, camera.position.z];
      info.camTarget = [orbit.target.x, orbit.target.y, orbit.target.z];
      info.camRadius = orbit.radius;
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
    release(faceOverlay, meshGroup); faceOverlay = null;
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
  }

  return {
    setModel, setDXF, setMode, setView, fitView, setGrid, setTheme,
    pickEdge, clearPick, pickFace, clearPickFace, edgeMidScreen, setHighlightFace,
    pickEdgeDetail, setPickOptions, getPickOptions, setHighlightEdge,
    edgeRange, edgePointScreen,
    // 诊断：某个屏幕点的射线是否命中实体面、命中深度是多少（无命中返回 null）
    frontSurfaceProbe(px, py) {
      const d = frontSurfaceDepth(px, py);
      return { hasSolid: !!(solidMesh && solidMesh.visible), depth: d, is2D };
    },
getOrbitRadius() { return orbit.radius; },
    // 按倍数拉远/拉近（自动化多视角量测用；用户侧走双指缩放）
    zoomBy(k) {
      if (!is2D && k > 0) { orbit.radius = Math.max(orbit.radius * k, 0.02); applyCamera(); }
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
    pointSegDist2(px, py, ax, ay, bx, by) { return pointSegDist2(px, py, ax, ay, bx, by); },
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
