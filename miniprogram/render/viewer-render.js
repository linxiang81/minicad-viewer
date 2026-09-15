// viewer-render.js — 3D 渲染层（three-platformize）。
// 主线程：接收 Worker 产出的 mesh + 边几何，构建场景；自定义触摸轨道控制器；
// 屏幕空间选边（raycaster 对线段不稳定，改用投影点-线距离更可靠）。
// 不依赖 three 的 OrbitControls（其 DOM 事件模型在小程序需额外桥接）。
const { THREE, setupPlatform } = require('./three-platform');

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

  const camera = new THREE.PerspectiveCamera(45, cssW / cssH, 0.01, 1e7);
  // 轨道状态（球坐标，围绕 target）
  const orbit = { az: Math.PI / 4, el: Math.PI / 3, radius: 100, target: new THREE.Vector3(0, 0, 0) };
  const ROT_SPEED = 0.006;
  const PAN_SPEED = 0.0026;

  const lights = [];
  const amb = new THREE.AmbientLight(0xffffff, 0.62); scene.add(amb); lights.push(amb);
  const dir1 = new THREE.DirectionalLight(0xffffff, 0.8); dir1.position.set(1, 1.2, 0.8); scene.add(dir1); lights.push(dir1);
  const dir2 = new THREE.DirectionalLight(0xbcd2ff, 0.35); dir2.position.set(-1, -0.4, -0.8); scene.add(dir2); lights.push(dir2);

  const meshGroup = new THREE.Group(); scene.add(meshGroup);
  let solidMesh = null;
  let edgeLines = null;
  let highlightLines = null;
  let grid = null;

  // 边几何（用于屏幕空间拾取）
  let segP0 = null, segP1 = null, segEdgeId = null;
  let edgeMeta = [];
  let edgePointsArr = null;
  let edgeGroupsArr = null;

  let selectedEdge = -1;
  let selectedFace = -1;
  let faceOverlay = null;
  let faces = [];
  let dirty = true;
  let lastModel = null;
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
    camera.updateMatrixWorld(true);
    dirty = true;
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
    if (mesh.normals && mesh.normals.length === mesh.positions.length) {
      g.setAttribute('normal', new THREE.BufferAttribute(mesh.normals, 3));
    } else {
      g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(mesh.positions.length), 3));
      g.computeVertexNormals();
    }
    if (mesh.indices && mesh.indices.length) g.setIndex(new THREE.BufferAttribute(mesh.indices, 1));
    const m = new THREE.MeshPhongMaterial({ color: 0x9fb3c8, shininess: 36, side: THREE.DoubleSide, specular: 0x223344 });
    const obj = new THREE.Mesh(g, m);
    meshGroup.add(obj);
    return obj;
  }

  function buildEdgeLines(edgePoints, edgeGroups, meta) {
    // 把每条边的折线拆为连续线段，写入一个 LineSegments + 每段 edgeId
    edgePointsArr = edgePoints;
    edgeGroupsArr = edgeGroups;
    edgeMeta = meta || [];
    const segCount = (edgeGroups ? edgeGroups.length / 3 : 0);
    let totalSeg = 0;
    for (let e = 0; e < segCount; e++) {
      const count = edgeGroups[e * 3 + 1];
      totalSeg += Math.max(0, count - 1);
    }
    if (totalSeg <= 0) return null;
    const pos = new Float32Array(totalSeg * 6);
    const eid = new Float32Array(totalSeg * 2);
    segP0 = new Float32Array(totalSeg * 3);
    segP1 = new Float32Array(totalSeg * 3);
    segEdgeId = new Int32Array(totalSeg);
    let si = 0;
    for (let e = 0; e < segCount; e++) {
      const start = edgeGroups[e * 3];
      const count = edgeGroups[e * 3 + 1];
      const id = meta[e] ? meta[e].index : e;
      for (let j = 0; j < count - 1; j++) {
        const a = (start + j) * 3;
        const b = (start + j + 1) * 3;
        pos[si * 6 + 0] = edgePoints[a]; pos[si * 6 + 1] = edgePoints[a + 1]; pos[si * 6 + 2] = edgePoints[a + 2];
        pos[si * 6 + 3] = edgePoints[b]; pos[si * 6 + 4] = edgePoints[b + 1]; pos[si * 6 + 5] = edgePoints[b + 2];
        eid[si * 2] = id; eid[si * 2 + 1] = id;
        segP0[si * 3] = edgePoints[a]; segP0[si * 3 + 1] = edgePoints[a + 1]; segP0[si * 3 + 2] = edgePoints[a + 2];
        segP1[si * 3] = edgePoints[b]; segP1[si * 3 + 1] = edgePoints[b + 1]; segP1[si * 3 + 2] = edgePoints[b + 2];
        segEdgeId[si] = id;
        si++;
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('edgeId', new THREE.BufferAttribute(eid, 1));
    const mat = new THREE.LineBasicMaterial({ color: 0x7dd3fc, transparent: true, opacity: 0.9 });
    const lines = new THREE.LineSegments(g, mat);
    meshGroup.add(lines);
    return lines;
  }

  function buildHighlight() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(6), 3));
    const mat = new THREE.LineBasicMaterial({ color: 0xff3b3b, depthTest: false, transparent: true });
    const lines = new THREE.LineSegments(g, mat);
    lines.renderOrder = 999;
    lines.visible = false;
    meshGroup.add(lines);
    return lines;
  }

  function setHighlightEdge(edgeIndex) {
    selectedEdge = edgeIndex;
    if (!highlightLines) return;
    if (edgeIndex < 0 || !edgePointsArr || !edgeGroupsArr) { highlightLines.visible = false; dirty = true; return; }
    const start = edgeGroupsArr[edgeIndex * 3];
    const count = edgeGroupsArr[edgeIndex * 3 + 1];
    const npts = count;
    const pos = new Float32Array(Math.max(0, npts - 1) * 6);
    let si = 0;
    for (let j = 0; j < count - 1; j++) {
      const a = (start + j) * 3;
      const b = (start + j + 1) * 3;
      pos[si * 6 + 0] = edgePointsArr[a]; pos[si * 6 + 1] = edgePointsArr[a + 1]; pos[si * 6 + 2] = edgePointsArr[a + 2];
      pos[si * 6 + 3] = edgePointsArr[b]; pos[si * 6 + 4] = edgePointsArr[b + 1]; pos[si * 6 + 5] = edgePointsArr[b + 2];
      si++;
    }
    highlightLines.geometry.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    highlightLines.geometry.computeBoundingSphere();
    highlightLines.visible = pos.length > 0;
    dirty = true;
  }

  function setModel(parsed) {
    lastModel = parsed;
    faces = parsed.faces || [];
    // 清旧
    if (solidMesh) { meshGroup.remove(solidMesh); solidMesh.geometry.dispose(); solidMesh.material.dispose(); solidMesh = null; }
    if (edgeLines) { meshGroup.remove(edgeLines); edgeLines.geometry.dispose(); edgeLines.material.dispose(); edgeLines = null; }
    if (faceOverlay) { meshGroup.remove(faceOverlay); faceOverlay.geometry.dispose(); faceOverlay.material.dispose(); faceOverlay = null; }
    if (!highlightLines) highlightLines = buildHighlight();
    selectedEdge = -1;
    selectedFace = -1;
    setHighlightEdge(-1);

    solidMesh = buildSolid(parsed.mesh);
    if (parsed.edgePoints && parsed.edgeGroups && parsed.edges && parsed.edges.length) {
      edgeLines = buildEdgeLines(parsed.edgePoints, parsed.edgeGroups, parsed.edges);
    }
    fitView(false);
    setMode('shaded');
    dirty = true;
  }

  function fitView(animate) {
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
    if (!solidMesh) return;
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
    gridOn = !!on;
    if (on) {
      if (grid) { grid.visible = true; dirty = true; return; }
      const bbox = lastModel && lastModel.bbox;
      const max = bbox ? Math.max(
        Math.abs(bbox.max[0] - bbox.min[0]),
        Math.abs(bbox.max[1] - bbox.min[1]),
        Math.abs(bbox.max[2] - bbox.min[2])) : 100;
      const size = Math.max(max * 2, 10);
      const c = THEMES[theme];
      grid = new THREE.GridHelper(size, 10, c.gridMain, c.gridSub);
      if (bbox) grid.position.y = bbox.min[1];
      scene.add(grid);
    } else if (grid) {
      grid.visible = false;
    }
    dirty = true;
  }

  // ── 屏幕空间选边 ──
  const _v = new THREE.Vector3();
  function projectToScreen(x, y, z) {
    _v.set(x, y, z).project(camera);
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
  function pickEdge(px, py) {
    if (!segP0) return -1;
    const thr = 14; // CSS px
    const thr2 = thr * thr;
    let best = -1, bestD2 = thr2;
    const n = segP0.length / 3;
    for (let i = 0; i < n; i++) {
      const a = projectToScreen(segP0[i * 3], segP0[i * 3 + 1], segP0[i * 3 + 2]);
      const b = projectToScreen(segP1[i * 3], segP1[i * 3 + 1], segP1[i * 3 + 2]);
      const d = pointSegDist2(px, py, a[0], a[1], b[0], b[1]);
      if (d < bestD2) { bestD2 = d; best = segEdgeId[i]; }
    }
    if (best < 0) return -1;
    setHighlightEdge(best);
    return best;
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
    const f = faceOfTriangle(hit.faceIndex);
    if (!f) return null;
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
    if (!edgePointsArr || !edgeGroupsArr) return null;
    const start = edgeGroupsArr[edgeIndex * 3];
    const count = edgeGroupsArr[edgeIndex * 3 + 1];
    if (!count || count < 2) return null;
    const mid = start + Math.floor(count / 2);
    return projectToScreen(edgePointsArr[mid * 3], edgePointsArr[mid * 3 + 1], edgePointsArr[mid * 3 + 2]);
  }

  // ── 触摸控制器 ──
  let lastTouches = null;
  function touchStart(touches) {
    lastTouches = touches.map((t) => ({ x: t.x, y: t.y }));
  }
  function touchMove(touches) {
    if (!lastTouches || !touches.length) return;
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
    applyCamera();
  }

  function getInfo() {
    return {
      triangleCount: lastModel && lastModel.measures ? lastModel.measures.triangleCount : 0,
      positionCount: lastModel && lastModel.measures ? lastModel.measures.positionCount : 0,
      edgeCount: edgeMeta.length,
    };
  }

  // 渲染循环（按需）
  let disposed = false;
  let renderErr = null;
  function frame() {
    if (disposed) return;
    if (dirty) {
      try { renderer.render(scene, camera); }
      catch (e) { renderErr = renderErr || String((e && e.message) || e); }
      dirty = false;
    }
    if (canvas && typeof canvas.requestAnimationFrame === 'function') {
      canvas.requestAnimationFrame(frame);
    } else {
      setTimeout(frame, 16);
    }
  }
  frame();

  // 同步渲染一帧并读回像素，验证画布确有模型内容（供自动化断言）
  function probeRender() {
    const gl = renderer.getContext();
    const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
    const info = { w, h, samples: 64 };
    let nonBg = 0;
    const bgv = [11, 18, 32]; // clearColor 0x0b1220
    try {
      renderer.render(scene, camera);
      const px = new Uint8Array(4);
      for (let i = 0; i < 64; i++) {
        const x = Math.floor(((i % 8) + 0.5) / 8 * w);
        const y = Math.floor((Math.floor(i / 8) + 0.5) / 8 * h);
        gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
        if (Math.abs(px[0] - bgv[0]) + Math.abs(px[1] - bgv[1]) + Math.abs(px[2] - bgv[2]) > 24) nonBg++;
      }
      info.nonBg = nonBg;
      // 角落像素（WebGL 缓冲区内的清屏色，未被 DOM 遮罩影响）
      const corner = new Uint8Array(4);
      gl.readPixels(3, h - 4, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, corner);
      info.corner = [corner[0], corner[1], corner[2]];
    } catch (e) {
      info.err = String((e && e.message) || e);
    }
    info.renderErr = renderErr || null;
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
    if (solidMesh) { solidMesh.geometry.dispose(); solidMesh.material.dispose(); }
    if (edgeLines) { edgeLines.geometry.dispose(); edgeLines.material.dispose(); }
    if (highlightLines) { highlightLines.geometry.dispose(); highlightLines.material.dispose(); }
    if (faceOverlay) { faceOverlay.geometry.dispose(); faceOverlay.material.dispose(); }
    if (measureLine) { measureLine.geometry.dispose(); measureLine.material.dispose(); }
    if (measureMarkers) { measureMarkers.geometry.dispose(); measureMarkers.material.dispose(); }
    if (grid) { grid.geometry.dispose(); grid.material.dispose(); }
    try { renderer.dispose(); } catch (e) {}
    try { platform.dispose(); } catch (e) {}
    solidMesh = edgeLines = highlightLines = faceOverlay = grid = measureLine = measureMarkers = null;
    segP0 = segP1 = segEdgeId = null;
    edgePointsArr = edgeGroupsArr = null;
    faces = [];
  }

  return {
    setModel, setMode, setView, fitView, setGrid, setTheme,
    pickEdge, clearPick, pickFace, clearPickFace, edgeMidScreen, setHighlightFace,
    setMeasurePoints, clearMeasure,
    touchStart, touchMove, touchEnd,
    resize, getInfo, dispose, probeRender,
    get selectedEdge() { return selectedEdge; },
    get selectedFace() { return selectedFace; },
    THREE,
  };
}

module.exports = { createViewer };
