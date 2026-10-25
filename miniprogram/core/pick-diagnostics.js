// 查看器只读诊断与拾取质量探针。
const { readTrail } = require('./diag');
const { DIAG_BUILD } = require('./experiments');

function getSystemTheme() {
  try { return wx.getSystemInfoSync().theme === 'dark' ? 'dark' : 'light'; } catch (e) { return 'light'; }
}

  // ── 自动化诊断 ──
  function __diag(ctx) {
    return {
      hasCanvas: !!ctx.canvas, hasViewer: !!ctx.viewer, rect: ctx.rect, params: ctx.params,
      error: ctx.data.error, progressText: ctx.data.progressText, ready: ctx.data.ready,
      rawError: ctx.data.rawError || null,
      hasBridge: !!(ctx.bridge || ctx.dwgBridge),
      bridgeReady: !!(ctx.activeBridge() && ctx.activeBridge().isReady()),
      scene: (() => { try { return wx.getEnterOptionsSync().scene; } catch (e) { return null; } })(),
      forward: ctx.forward ? { name: ctx.forward.name, format: ctx.forward.format, size: ctx.forward.size } : null,
      source: ctx.params && ctx.params.source,
      solidNotice: !!ctx.data.showSolidNotice,
      navInsets: { navTop: ctx.data.navTop, navRight: ctx.data.navRight, statusBarHeight: ctx.data.statusBarHeight, panelTop: ctx.data.panelTop },
    };
  }
  // 可导出的诊断 JSON（只读，不触发渲染/像素读取 —— plan-IOS A3）
  // 渲染探针请单独调用 __probeRender，避免内存故障记录被主动探针污染。
  function __diagExport(ctx) {
    return {
      at: new Date().toISOString(),
      build: DIAG_BUILD,
      unfinished: ctx.unfinished || null,
      trail: readTrail(),
      run: ctx.diag ? ctx.diag.toJSON() : null,
      worker: ctx.lastWorkerDiag || null,
      stage: ctx.lastStage || null,
      errorCategory: ctx.data.errorCategory || null,
      bridgeState: ctx.bridge ? ctx.bridge.getState() : 'closed',
      lastDiagReport: ctx.lastDiagReport || null,
      diag: __diag(ctx),
      measures: __measures(ctx),
    };
  }
  function __measures(ctx) {
    if (!ctx.parsed) return null;
    return {
      measures: ctx.parsed.measures, bbox: ctx.parsed.bbox, metadata: ctx.parsed.metadata,
      edgeCount: ctx.parsed.edges ? ctx.parsed.edges.length : 0,
      faceCount: ctx.parsed.faces ? ctx.parsed.faces.length : 0,
      faceSample: (ctx.parsed.faces || []).slice(0, 3),
      edgeSample: (ctx.parsed.edges || []).slice(0, 2),
    };
  }
  function __probeRender(ctx) { return ctx.viewer ? ctx.viewer.probeRender() : { err: 'no viewer' }; }
  // 主题一致性：3D 清屏色应跟随系统主题
  function __themeTest(ctx) {
    const sys = getSystemTheme();
    const pr = ctx.viewer ? ctx.viewer.probeRender() : {};
    return { systemTheme: sys, corner: pr.corner, mode2d: pr.mode2d };
  }
  function __pickTest(ctx, edgeIndex) {
    if (!ctx.viewer) return { err: 'no viewer' };
    const pos = ctx.viewer.edgeMidScreen(edgeIndex);
    if (!pos) return { err: 'no pos', edgeIndex };
    const picked = ctx.viewer.pickEdge(pos[0], pos[1]);
    const edge = ctx.parsed.edges[picked];
    return { pos, expected: edgeIndex, picked, length: edge ? edge.length : null, type: edge ? edge.type : null };
  }
  function __pickAll(ctx) {
    if (!ctx.viewer || !ctx.parsed) return null;
    const out = [];
    let totalMs = 0, maxMs = 0;
    for (let i = 0; i < ctx.parsed.edges.length; i++) {
      const pos = ctx.viewer.edgeMidScreen(i);
      if (!pos) { out.push({ i, picked: -1, hit: false, exact: false }); continue; }
      const t0 = Date.now();
      const picked = ctx.viewer.pickEdge(pos[0], pos[1]);
      const dt = Date.now() - t0;
      totalMs += dt; if (dt > maxMs) maxMs = dt;
      out.push({ i, picked, hit: picked >= 0, exact: picked === i });
    }
    return { items: out, totalMs, maxMs, avgMs: out.length ? totalMs / out.length : 0, edgeCount: out.length };
  }

  // 选边质量专项：两种遮挡模式各跑一遍，对每条边用**沿线多点采样**做拾取。
  //
  // 为什么不能只看 __pickAll 的「命中率」：中点拾取只测「点在边上」，
  // 测不到「点在边上但选错了旁边那条」这个真实故障（旧实现正是这样）。
  // 沿线多点采样把每条边拆成若干点，逐点验「拾到的边是否属于该边」，
  // 于是「选错」与「选不中」被分别计数（exact / wrong / miss）。
  //
  // ⚠️ **必须分批跑**：T1.stp 有 664 条边，664×9×2 ≈ 12k 次拾取，
  //    每次都要扫 664 段 ⇒ 单次调用远超 automator 的 ~19s 响应上限（IDE 侧，改不了）。
  //    与 bigstep-import 同一套路：__pickQualityStart 发起后立刻返回，
  //    驱动侧轮询 __pickQualityPoll 取结果（设备侧已在页面方法里记着，无需 IPC）。
  function __pickQualityStart(ctx, samplesPerEdge, batchEdges) {
    ctx.__pq = {
      samples: Math.max(3, samplesPerEdge || 9),
      batch: Math.max(1, batchEdges || 40),
      cursor: 0,
      done: false,
      error: null,
      startedAt: Date.now(),
      modes: {
        thru: { total: 0, exact: 0, wrong: 0, miss: 0, wrongSamples: [], ms: 0 },
        cull: { total: 0, exact: 0, wrong: 0, miss: 0, wrongSamples: [], ms: 0 },
      },
      edgeCount: (ctx.parsed && ctx.parsed.edges ? ctx.parsed.edges.length : 0),
    };
    // 后台跑完；不 await（否则撞 IDE 响应上限）
    const drive = () => __pqStep(ctx);
    try { setTimeout(drive, 0); } catch (e) { drive(); }
    return { started: true, edgeCount: ctx.__pq.edgeCount, samples: ctx.__pq.samples, batch: ctx.__pq.batch };
  }

  // 一批：每批处理 batchEdges 条边，两个模式各扫一遍，然后立刻续下一批
  function __pqStep(ctx) {
    const q = ctx.__pq;
    if (!q || q.done) return;
    try {
      const edges = (ctx.parsed && ctx.parsed.edges) || [];
      const N = q.samples;
      const end = Math.min(edges.length, q.cursor + q.batch);
      const modes = [
        { key: 'thru', ignoreOcclusion: true },
        { key: 'cull', ignoreOcclusion: false },
      ];
      for (const mode of modes) {
        const acc = q.modes[mode.key];
        const t0 = Date.now();
        for (let i = q.cursor; i < end; i++) {
          for (let k = 0; k < N; k++) {
            const p = ctx.viewer.edgePointScreen(i, k / (N - 1));
            if (!p) continue;
            acc.total++;
            const r = ctx.viewer.pickEdgeDetail(p[0], p[1], { ignoreOcclusion: mode.ignoreOcclusion });
            if (!r || r.edgeIndex < 0) { acc.miss++; continue; }
            if (r.edgeIndex === i) acc.exact++;
            else {
              acc.wrong++;
              if (acc.wrongSamples.length < 12) {
                acc.wrongSamples.push({ want: i, got: r.edgeIndex, at: k, px: +p[0].toFixed(1), py: +p[1].toFixed(1), cands: r.candidates, occl: r.occluded });
              }
            }
          }
        }
        acc.ms += Date.now() - t0;
      }
      q.cursor = end;
      q.progress = end / Math.max(1, edges.length);
      if (end >= edges.length) {
        q.done = true;
        q.finishedAt = Date.now();
        return;
      }
      const drive = () => __pqStep(ctx);
      try { setTimeout(drive, 0); } catch (e) { drive(); }
    } catch (e) {
      q.error = (e && e.message) || String(e);
      q.done = true;
    }
  }

  function __pickQualityPoll(ctx) {
    const q = ctx.__pq;
    if (!q) return { err: 'not started' };
    const out = { done: q.done, progress: q.progress || 0, cursor: q.cursor, edgeCount: q.edgeCount, error: q.error, elapsedMs: q.finishedAt ? q.finishedAt - q.startedAt : Date.now() - q.startedAt };
    if (q.done && !q.error) {
      out.modes = {};
      for (const k of ['thru', 'cull']) {
        const m = q.modes[k];
        out.modes[k] = {
          total: m.total, exact: m.exact, wrong: m.wrong, miss: m.miss,
          exactRate: m.total ? m.exact / m.total : 0,
          wrongRate: m.total ? m.wrong / m.total : 0,
          missRate: m.total ? m.miss / m.total : 0,
          ms: m.ms, wrongSamples: m.wrongSamples,
        };
      }
    }
    return out;
  }

  // 同步版：只在小模型（边数少）上用；大模型请用 __pickQualityStart + __pickQualityPoll
  function __pickQuality(ctx, samplesPerEdge) {
    if (!ctx.viewer || !ctx.parsed) return { err: 'no viewer' };
    const N = Math.max(3, samplesPerEdge || 9);
    const edges = ctx.parsed.edges || [];
    if (edges.length > 120) return { err: '模型边数 ' + edges.length + ' 过多，请改用 __pickQualityStart（会撞 automator 响应上限）' };
    __pickQualityStart(ctx, samplesPerEdge, 1e9);
    // 同步驱动到完成
    let guard = 0;
    while (ctx.__pq && !ctx.__pq.done && guard++ < 1000) __pqStep(ctx);
    return __pickQualityPoll(ctx);
  }
  function __pickFaceTest(ctx) {
    if (!ctx.viewer) return { err: 'no viewer' };
    const center = [ctx.data.canvasW / 2, ctx.data.canvasH / 2];
    const r = ctx.viewer.pickFace(center[0], center[1]);
    return r ? { faceIndex: r.faceIndex, area: r.face.area, surfaceType: r.face.surfaceType, point: r.point } : { miss: true };
  }
  // 走真实 tapDistance 路径验证两点测距
  function __distanceTapTest(ctx) {
    if (!ctx.viewer) return { err: 'no viewer' };
    const cx = ctx.data.canvasW / 2, cy = ctx.data.canvasH / 2;
    ctx.setData({ measureMode: true, measureKind: 'distance' });
    ctx.measurePts = [];
    ctx.tapDistance(cx - 24, cy - 24);
    ctx.tapDistance(cx + 24, cy + 24);
    return { info: ctx.data.distanceInfo, raw: ctx.raw.distance };
  }
  // 旧实现的对照基线：固定 14px + 遍历顺序首个最小 + 无深度。
  // 只在**自动化**里跑，用来量化「改前 vs 改后」的差距（用户报的是手感，数字要能追溯）。
  // ⚠️ 必须复刻**旧逻辑**，不是再实现一遍新逻辑；否则两组数同源、差异恒为 0。
  // ⚠️ 同样分批：12k 次 × 664 段会撞 automator 响应上限（同 __pickQuality）。
  function __pickQualityBaselineStart(ctx, samplesPerEdge, batchEdges) {
    ctx.__pqb = {
      samples: Math.max(3, samplesPerEdge || 9),
      batch: Math.max(1, batchEdges || 40),
      cursor: 0, done: false, error: null, startedAt: Date.now(),
      total: 0, exact: 0, wrong: 0, miss: 0, wrongSamples: [], ms: 0,
      edgeCount: (ctx.parsed && ctx.parsed.edges ? ctx.parsed.edges.length : 0),
    };
    const drive = () => __pqbStep(ctx);
    try { setTimeout(drive, 0); } catch (e) { drive(); }
    return { started: true, edgeCount: ctx.__pqb.edgeCount, samples: ctx.__pqb.samples, batch: ctx.__pqb.batch };
  }

  function __pqbStep(ctx) {
    const q = ctx.__pqb;
    if (!q || q.done) return;
    try {
      const seg = ctx.viewer.__segments();
      if (!seg) { q.error = 'viewer 未暴露线段'; q.done = true; return; }
      const { segPos, segCount, segEdgeId } = seg;
      const edges = (ctx.parsed && ctx.parsed.edges) || [];
      const N = q.samples;
      const end = Math.min(edges.length, q.cursor + q.batch);
      const thr2 = 14 * 14; // 旧实现的固定阈值
      const t0 = Date.now();
      for (let i = q.cursor; i < end; i++) {
        for (let k = 0; k < N; k++) {
          const p = ctx.viewer.edgePointScreen(i, k / (N - 1));
          if (!p) continue;
          q.total++;
          // 旧裁决：屏幕距离最小者胜（相等则先来者胜），无任何深度概念
          let best = -1, bestD2 = thr2;
          for (let s = 0; s < segCount; s++) {
            const o = s * 6;
            const a = ctx.viewer.projectScreen(segPos[o], segPos[o + 1], segPos[o + 2]);
            const b = ctx.viewer.projectScreen(segPos[o + 3], segPos[o + 4], segPos[o + 5]);
            if (!a || !b) continue;
            const d = ctx.viewer.pointSegDist2(p[0], p[1], a[0], a[1], b[0], b[1]);
            if (d < bestD2) { bestD2 = d; best = segEdgeId[s]; }
          }
          if (best < 0) q.miss++;
          else if (best === i) q.exact++;
          else { q.wrong++; if (q.wrongSamples.length < 12) q.wrongSamples.push({ want: i, got: best, at: k }); }
        }
      }
      q.ms += Date.now() - t0;
      q.cursor = end;
      q.progress = end / Math.max(1, edges.length);
      if (end >= edges.length) { q.done = true; q.finishedAt = Date.now(); return; }
      const drive = () => __pqbStep(ctx);
      try { setTimeout(drive, 0); } catch (e) { drive(); }
    } catch (e) {
      q.error = (e && e.message) || String(e);
      q.done = true;
    }
  }

  function __pickQualityBaselinePoll(ctx) {
    const q = ctx.__pqb;
    if (!q) return { err: 'not started' };
    const out = {
      done: q.done, progress: q.progress || 0, cursor: q.cursor, edgeCount: q.edgeCount, error: q.error,
      elapsedMs: q.finishedAt ? q.finishedAt - q.startedAt : Date.now() - q.startedAt,
    };
    if (q.done && !q.error) {
      out.modes = {
        old: {
          total: q.total, exact: q.exact, wrong: q.wrong, miss: q.miss,
          exactRate: q.total ? q.exact / q.total : 0,
          wrongRate: q.total ? q.wrong / q.total : 0,
          missRate: q.total ? q.miss / q.total : 0,
          ms: q.ms, tolerance: 14, wrongSamples: q.wrongSamples,
        },
      };
    }
    return out;
  }

  // 同步版（仅小模型）：大模型请用 __pickQualityBaselineStart + Poll
  function __pickQualityBaseline(ctx, samplesPerEdge) {
    if (!ctx.viewer || !ctx.parsed) return { err: 'no viewer' };
    const edges = ctx.parsed.edges || [];
    if (edges.length > 120) return { err: '模型边数 ' + edges.length + ' 过多，请改用 __pickQualityBaselineStart' };
    __pickQualityBaselineStart(ctx, samplesPerEdge, 1e9);
    let guard = 0;
    while (ctx.__pqb && !ctx.__pqb.done && guard++ < 1000) __pqbStep(ctx);
    return __pickQualityBaselinePoll(ctx);
  }

  // 选边几何诊断：把「边在屏幕上到底挤成什么样」量化出来。
  // 为什么需要：选边精确率低有**两种完全不同的成因**——
  //   ① 裁决错（实现问题）② 判据不可分（两条边在屏幕上重合到 <1px，人眼也分不出）。
  // 只报精确率时两者同形，必须先把「可分性」量出来才知道该修哪边。
  function __pickGeometryProbe(ctx) {
    if (!ctx.viewer || !ctx.parsed) return { err: 'no viewer' };
    const edges = ctx.parsed.edges || [];
    const pts = [];
    for (let i = 0; i < edges.length; i++) {
      const p = ctx.viewer.edgePointScreen(i, 0.5);
      if (p) pts.push({ i, x: p[0], y: p[1] });
    }
    if (!pts.length) return { err: '没有边能投影到屏幕', edgeCount: edges.length };
    const W = ctx.data.canvasW, H = ctx.data.canvasH;
    const outside = pts.filter((p) => p.x < 0 || p.x > W || p.y < 0 || p.y > H).length;
    const TOL = 18, INDIST = 2; // CSS px
    const nearestList = [];
    const crowd = pts.map((p) => {
      let n = 0, nearest = Infinity;
      for (const q of pts) {
        if (q.i === p.i) continue;
        const d = Math.hypot(q.x - p.x, q.y - p.y);
        if (d < nearest) nearest = d;
        if (d <= TOL) n++;
      }
      nearestList.push(nearest);
      return { i: p.i, crowd: n, nearest: +nearest.toFixed(2), x: +p.x.toFixed(1), y: +p.y.toFixed(1) };
    });
    nearestList.sort((a, b) => a - b);
    const pct = (q) => nearestList[Math.min(nearestList.length - 1, Math.floor(nearestList.length * q))];
    const indist = nearestList.filter((d) => d < INDIST).length;
    const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
    return {
      edgeCount: edges.length, canvas: { W, H }, withMid: pts.length, outside,
      bbox: {
        minX: +Math.min.apply(null, xs).toFixed(1), maxX: +Math.max.apply(null, xs).toFixed(1),
        minY: +Math.min.apply(null, ys).toFixed(1), maxY: +Math.max.apply(null, ys).toFixed(1),
      },
      nearest: { min: +nearestList[0].toFixed(2), p10: +pct(0.1).toFixed(2), median: +pct(0.5).toFixed(2), p90: +pct(0.9).toFixed(2) },
      INDIST,
      indistinguishableCount: indist,
      indistinguishableRate: +(indist / Math.max(1, nearestList.length)).toFixed(4),
      worstCrowd: crowd.slice().sort((a, b) => b.crowd - a.crowd).slice(0, 8),
      closestPairs: crowd.slice().sort((a, b) => a.nearest - b.nearest).slice(0, 12),
    };
  }

  // 两套裁决的**同点对照**：在同一批采样点上同时跑「新裁决」与「旧裁决」，
// 逐点比较并只报告不一致的那些。
// 为什么要有它：新旧精确率差了 5 倍（92.45% vs 24.85%）但两者的裁决公式看起来一样，
//   光看公式推不出来。必须把**第一个不一致的点**连同该点的全部中间量一起吐出来，
//   否则只能猜。（第一版就猜错了三轮：先怪阈值、再怪 tie-break、最后怪矩阵幂等。）
function __pickCompareOldNew(ctx, limit) {
    if (!ctx.viewer || !ctx.parsed) return { err: 'no viewer' };
    const seg = ctx.viewer.__segments();
    if (!seg) return { err: 'no segments' };
    const { segPos, segCount, segEdgeId } = seg;
    const edges = ctx.parsed.edges || [];
    const tol2 = 14 * 14;
    let checked = 0, agree = 0, differ = 0;
    const diffs = [];
    for (let i = 0; i < edges.length && diffs.length < (limit || 6); i++) {
      const p = ctx.viewer.edgePointScreen(i, 0.5);
      if (!p) continue;
      const [px, py] = p;
      checked++;
      // 旧：projectScreen + pointSegDist2 + 严格 <
      let oldBest = -1, oldD2 = tol2, oldSeg = -1;
      for (let s = 0; s < segCount; s++) {
        const o = s * 6;
        const a = ctx.viewer.projectScreen(segPos[o], segPos[o + 1], segPos[o + 2]);
        const b = ctx.viewer.projectScreen(segPos[o + 3], segPos[o + 4], segPos[o + 5]);
        if (!a || !b) continue;
        const d = ctx.viewer.pointSegDist2(px, py, a[0], a[1], b[0], b[1]);
        if (d < oldD2) { oldD2 = d; oldBest = segEdgeId[s]; oldSeg = s; }
      }
      // 新：同一个点走生产裁决
      const r = ctx.viewer.pickEdgeDetail(px, py, { ignoreOcclusion: true });
      const newBest = r ? r.edgeIndex : -1;
      if (newBest === oldBest) { agree++; continue; }
      differ++;
      // 把该点上「目标边」与「两边各自选中段」的 d2 / 深度全吐出来
      const targetSeg = [];
      for (let s = 0; s < segCount; s++) if (segEdgeId[s] === i) targetSeg.push(s);
      const targetD2 = targetSeg.map((s) => {
        const o = s * 6;
        const a = ctx.viewer.projectScreen(segPos[o], segPos[o + 1], segPos[o + 2]);
        const b = ctx.viewer.projectScreen(segPos[o + 3], segPos[o + 4], segPos[o + 5]);
        if (!a || !b) return null;
        return +ctx.viewer.pointSegDist2(px, py, a[0], a[1], b[0], b[1]).toFixed(3);
      });
      diffs.push({
        want: i, oldBest, newBest,
        px: +px.toFixed(2), py: +py.toFixed(2),
        oldD2: +oldD2.toFixed(3), oldSeg,
        newD2: r ? +r.screenDistPx.toFixed(3) : null, newSeg: r ? r.segIndex : null,
        newDepth: r ? +r.depth.toFixed(2) : null,
        newCands: r ? r.candidates : null,
        targetSegCount: targetSeg.length,
        targetD2,
      });
    }
    return { checked, agree, differ, diffs };
  }

  // 遮挡容差扫描：在**同一批采样点**上试若干 slop，量出每档的 exact/wrong/miss。
  // 为什么必须扫：slop 的合理值依赖「三角形面内部 vs 面交线」的几何差，
  // 它随模型尺度、网格化密度、相机距离而变 —— 拍一个常数必然在某个模型上失效。
  // 实测 T1.stp 用 1% 时遮挡模式精确率只有 38.97%（728/1409 候选被误判）。
  function __pickOcclusionSweep(ctx, samplesPerEdge, edgeLimit) {
    if (!ctx.viewer || !ctx.parsed) return { err: 'no viewer' };
    const edges = (ctx.parsed && ctx.parsed.edges) || [];
    const N = Math.max(3, samplesPerEdge || 5);
    const limit = Math.min(edges.length, edgeLimit || 120);
    const R = ctx.viewer.getOrbitRadius ? ctx.viewer.getOrbitRadius() : 100;
    const SLOP_FACTORS = [0.005, 0.01, 0.02, 0.05, 0.1, 0.25];
    const out = { edgeLimit: limit, samples: N, radius: R, rows: [] };
    // 先收集采样点（一次投影，供所有档复用）
    const pts = [];
    for (let i = 0; i < limit; i++) {
      for (let k = 0; k < N; k++) {
        const p = ctx.viewer.edgePointScreen(i, k / (N - 1));
        if (p) pts.push([i, p[0], p[1]]);
      }
    }
    for (const f of SLOP_FACTORS) {
      let exact = 0, wrong = 0, miss = 0;
      for (const [i, px, py] of pts) {
        const r = ctx.viewer.pickEdgeDetail(px, py, { ignoreOcclusion: false, occlusionSlop: Math.max(1e-4, R * f) });
        if (!r || r.edgeIndex < 0) { miss++; continue; }
        if (r.edgeIndex === i) exact++; else wrong++;
      }
      const total = pts.length;
      out.rows.push({
        factor: f, slop: Math.max(1e-4, R * f), total, exact, wrong, miss,
        exactRate: total ? exact / total : 0,
      });
    }
    out.best = out.rows.reduce((a, b) => (b.exactRate > a.exactRate ? b : a), out.rows[0]);
    return out;
  }

// 共享顶点歧义度量：残余失败里有多少是**几何上无法区分**的。
  //
  // 为什么还要再拆一层：__pickOcclusionBlame 把「目标边没被选中」记成 wrongVisible，
  // 实测残余全部落在边的**端点**（k=0）且 tD2===winD2===0。但「点落在共享顶点上」
  // 并不自动等于「拾取错了」—— 相邻两条边**都**经过那个顶点，两条边的 d² 都精确为 0，
  // 裁决走到「d² 相等」这一支时由深度决胜，选中哪条都是合法的。
  //
  // 换句话说：**如果点恰好落在共享顶点上，「必须选中边 i」这个判据本身是病态的**，
  // 它要求拾取器做到几何上不可能的区分。这类样本不该计入精确率分母。
  //
  // 判据（逐点）：
  //   sharedVertex = 点是否精确落在目标边的端点上（t=0 或 t=1）
  //   同屏重合    = 目标边与胜出边在**屏幕像素尺度**上不可分辨（d² 同为 0）
  // 两者同时成立 ⇒ 该样本对「选中边 i」没有唯一正确答案 ⇒ 计入 ambiguous，不计 defect。
  //
  // ⚠️ 这仍然是**判据**，不是修复。是否要用它修正精确率口径，
  //    取决于本轮量出来的 ambiguous 占比 —— 若占比极高，说明「92%」这类数字
  //    本身就掺了不可判定的样本，需要一并说明而不是假装是精确率。
  // 共享顶点歧义 + 遮挡正确性审计（**统一口径**，取代分别用两个探针复核）
  //
  // ⚠️ 这段曾经有过一个严重错误：歧义审计只排除了「共享顶点无解」，
  //    却**从未判断目标边是否被实体面遮挡** ⇒ 遮挡模式下被正确剔除的**背边**
  //    全被记成 wrongReal。于是出现了自相矛盾的两个读数：
  //      __pickOcclusionBlame  ⇒ front wrong=170，其中 150(88%) 是「目标边本就在背后」
  //      __pickAmbiguityAudit  ⇒ front/interior wrongReal=150（判为「真实缺陷」）
  //    同一批样本，两个探针给出互斥的归因。
  //    ⇒ **任何"审计未选中"的口径，都必须同时区分「歧义」与「被挡」两件事**，
  //      只拆一层会把下一层重新混进来。下面四类互斥且穷尽：
  //
  //      exact          选中目标边
  //      miss           什么都没选中
  //      wrongAmbiguous 选错，且该点两条边屏幕距离都≈0 ⇒ 判据无唯一解（不可判定）
  //      wrongBehind    选错，且目标边本就在射线首个命中面之后 ⇒ **正确剔除**
  //      wrongReal      选错，且目标边既无歧义也未被挡 ⇒ 真实缺陷
  //
  // 只有 wrongReal 才是「该修的东西」。
  function __pickAmbiguityAudit(ctx, samplesPerEdge, edgeLimit, viewName, interiorOnly, ignoreOcc) {
    if (!ctx.viewer || !ctx.parsed) return { err: 'no viewer' };
    const edges = (ctx.parsed && ctx.parsed.edges) || [];
    const N = Math.max(3, samplesPerEdge || 5);
    const limit = Math.min(edges.length, edgeLimit || 60);
    if (viewName) ctx.viewer.setView(viewName);
    // interiorOnly：只采**内点**（t 避开两端）。
    // 为什么需要：t=0/1 恰好落在相邻边共用的顶点上，那里两条边的屏幕距离都精确为 0，
    //   「必须选中边 i」在几何上无唯一解 —— 实测 iso/top/left 三个视角的失败
    //   100% 属于此类（ambiguousShare=1，可判定精确率 100%）。
    //   端点采样统计的是「用户根本分不清自己点了哪条边」的样本，不代表点击手感。
    //   ⚠️ 两组数字都要保留：内点数是用户实际手感，端点数暴露共享顶点密度。
    const tLo = interiorOnly ? 0.15 : 0;
    const tHi = interiorOnly ? 0.85 : 1;
    let exact = 0, wrongBehind = 0, wrongAmbiguous = 0, wrongReal = 0, miss = 0;
    const realSamples = [];
    const R = ctx.viewer.getOrbitRadius ? ctx.viewer.getOrbitRadius() : 100;
    const slop = Math.max(1e-4, R * 0.2);
    for (let i = 0; i < limit; i++) {
      for (let k = 0; k < N; k++) {
        const t = tLo + (tHi - tLo) * (k / (N - 1));
        const p = ctx.viewer.edgePointScreen(i, t);
        if (!p) continue;
        const [px, py] = p;
        const res = ctx.viewer.pickEdgeDetail(px, py, { ignoreOcclusion: ignoreOcc });
        if (!res || res.edgeIndex < 0) { miss++; continue; }
        if (res.edgeIndex === i) { exact++; continue; }

        // ① 先判「是否歧义」：目标边在��点的 d² 与胜出边的 d² 都≈0 ⇒ 屏幕上不可分辨。
        //    注意：**内点也可能歧义** —— 相邻边在屏幕上贴合到亚像素时同样无唯一解，
        //    所以这里不能靠 k===0 判定，必须实测 d²。
        const rr = ctx.viewer.edgeRange(i);
        let tD2 = null, tDepth = null;
        if (rr) {
          const [start, count] = rr;
          let best = Infinity, bestDepth = null;
          for (let q = 0; q < count; q++) {
            const r = ctx.viewer.__segNearestFor(px, py, start + q);
            if (r && r.d2 < best) { best = r.d2; bestDepth = r.depth; }
          }
          tD2 = best; tDepth = bestDepth;
        }
        const winD2 = res.screenDistPx * res.screenDistPx;
        if (tD2 != null && tD2 <= 1e-6 && winD2 <= 1e-6) { wrongAmbiguous++; continue; }

        // ② 再判「是否被挡」：目标边本就在射线首个命中面之后 ⇒ 剔除它是正确行为。
        //    穿透模式下没有剔除发生，此时 behind 不该算作失败的一部分 ——
        //    穿透选中别的边只可能是「更近的另一条边在屏幕上更贴」，那是正常的歧义/覆盖。
        if (ignoreOcc === false) {
          const probe = ctx.viewer.frontSurfaceProbe(px, py);
          const front = probe ? probe.depth : null;
          if (front != null && tDepth != null && tDepth > front + slop) { wrongBehind++; continue; }
        }

        // ③ 都不成立 ⇒ 真实的过度剔除 / 拾取缺陷（唯一该修的东西）
        wrongReal++;
        if (realSamples.length < 10) realSamples.push({ edge: i, k, picked: res.edgeIndex, tD2, winD2, tDepth });
      }
    }
    const total = exact + wrongBehind + wrongAmbiguous + wrongReal + miss;
    const wrongTotal = wrongBehind + wrongAmbiguous + wrongReal;
    return {
      view: viewName || 'iso', interiorOnly: !!interiorOnly, tRange: [tLo, tHi],
      mode: ignoreOcc === false ? 'cull' : 'thru',
      total, exact, miss,
      wrongBehind, wrongAmbiguous, wrongReal,
      // 残余失败里「几何上无唯一解」的占比 —— 越高说明精确率口径本身需要说明
      ambiguousShare: wrongTotal ? wrongAmbiguous / wrongTotal : 0,
      // 只计「可判定」样本后的精确率
      exactRateDeterminable: (exact + wrongReal) ? exact / (exact + wrongReal) : null,
      exactRateRaw: total ? exact / total : 0,
      realSamples,
    };
  }

  // 选边模式诊断：验证「默认着色模式下 segPos 未构建 ⇒ 选不中」。
  //
  // ⚠️ 这三个方法**不得**经过 viewer.__segments()/edgePointScreen/edgeRange ——
  //    那些接口会替调用方构建 segPos，把待测状态修好。
  //    __pickModeState 只读 __segState()（无构建副作用）。
  function __pickModeState(ctx) {
    if (!ctx.viewer) return { err: 'no viewer' };
    const st = ctx.viewer.__segState();
    return Object.assign({ mode: ctx.data.mode, ready: !!ctx.data.ready }, st);
  }
  // 只读方式量取「纯延迟构建耗时」：不预先调用 edgePointScreen（它自己会构建）。
  // 这是判断「方案A 首次卡顿 vs 方案C 预热」的唯一依据。
  // ⚠️ 必须走一条**不构建**的取点路径：这里直接用只读 __segState 前后对比计时。
  function __pickModeBuildCost(ctx) {
    if (!ctx.viewer) return { err: 'no viewer' };
    const before = ctx.viewer.__segState();
    if (!before.segPosNull) return { skipped: 'already built', segCount: before.segCount };
    const t0 = Date.now();
    // 生产路径：第一次选边必然触发 ensureEdgeLines
    ctx.viewer.pickEdgeDetail(1, 1, { ignoreOcclusion: true });
    const pickMs = Date.now() - t0;
    const after = ctx.viewer.__segState();
    return { pickMs, buildMs: after.buildMs, segCountAfter: after.segCount, segPosNullAfter: after.segPosNull };
  }

  // 走**真实生产链路** pickEdgeDetail，不用任何诊断替代路径。
  // ⚠️ 调用方必须传**确实落在某条边上的**屏幕坐标：空白处点选返回 null 是正确行为，
  //    不能据此判断「选不中」。取点请用 __pickModePickAtEdge（它用只读投影，不触发构建）。
  function __pickModePickAtEdge(ctx, edgeIndex, t) {
    if (!ctx.viewer || !ctx.data.ready) return { err: 'not ready' };
    const p = ctx.viewer.edgePointScreen(edgeIndex == null ? 0 : edgeIndex, t == null ? 0.5 : t);
    if (!p) return { err: 'edge not projectable', edgeIndex };
    const result = __pickModeTap(ctx, p[0], p[1]);
    result.x = p[0]; result.y = p[1];
    return result;
  }
  function __pickModeTap(ctx, x, y) {
    if (!ctx.viewer || !ctx.data.ready) return { err: 'not ready' };
    const before = ctx.viewer.__segState();
    const t0 = Date.now();
    const detail = ctx.viewer.pickEdgeDetail(x, y, { ignoreOcclusion: ctx.data.ignoreOcclusion });
    const pickMs = Date.now() - t0;
    const after = ctx.viewer.__segState();
    return {
      mode: ctx.data.mode,
      segPosNullBefore: before.segPosNull,
      segCountBefore: before.segCount,
      picked: detail ? detail.edgeIndex : null,
      hitPanel: !!ctx.data.hasPanel,
      // 关键：点选前后 segPos 是否发生构建（若构建了，说明被测路径自己救了场）
      segPosNullAfter: after.segPosNull,
      segCountAfter: after.segCount,
      // 首次点选（含延迟构建）与后续点选分别耗时
      buildMs: after.buildMs,
      pickMs,
    };
  }
  function __pickSetMode(ctx, mode) {
    if (!ctx.viewer) return { err: 'no viewer' };
    ctx.viewer.setMode(mode);
    return { ok: true, mode };
  }

  // 遮挡剔除「wrong」归因：把每个未选中目标边的采样点按**目标边自身**是否
  // 落在遮挡面之后拆开。
  //
  // 为什么必须这么拆：__pickQualityViews 把「没选中目标边」一律记成 wrong，
  // 但在遮挡剔除模式下存在一个**指标自身的盲区**：
  // 采样点是从目标边的几何上取的，若这条边本身就在实体面背后（背边），
  // 那么「剔除它、改为选中挡在它前面的那条边」正是遮挡剔除的**定义行为**，
  // 把它记成 wrong 会得出「遮挡模式退化」的错误结论。
  //
  // 判据（逐点、只看目标边自身，不依赖最终选中谁）：
  //   frontDepth       = 该屏幕点的射线首个实体面深度
  //   targetDepth      = 目标边在该点的相机距离
  //   behind           = frontDepth!=null && targetDepth > frontDepth + slop
  // 归因：
  //   behind=true  ⇒ 剔除是正确行为，wrong 属**指标误判**（不计入选边失败）
  //   behind=false ⇒ 目标边本该可选却没被选中 ⇒ 真实的**过度剔除缺陷**
  //
  // ⚠️ 这是判据不是修复：先量清楚「43.3% 里有多少是真缺陷」再决定要不要动判据。
  function __pickOcclusionBlame(ctx, samplesPerEdge, edgeLimit, viewName) {
    if (!ctx.viewer || !ctx.parsed) return { err: 'no viewer' };
    const edges = (ctx.parsed && ctx.parsed.edges) || [];
    const N = Math.max(3, samplesPerEdge || 5);
    const limit = Math.min(edges.length, edgeLimit || 60);
    if (viewName) ctx.viewer.setView(viewName);
    const R = ctx.viewer.getOrbitRadius ? ctx.viewer.getOrbitRadius() : 100;
    const slop = Math.max(1e-4, R * 0.2);
    let exact = 0, wrongBehind = 0, wrongVisible = 0, miss = 0, noFront = 0;
    const wrongVisibleSamples = [];
    for (let i = 0; i < limit; i++) {
      for (let k = 0; k < N; k++) {
        const p = ctx.viewer.edgePointScreen(i, k / (N - 1));
        if (!p) continue;
        const [px, py] = p;
        const probe = ctx.viewer.frontSurfaceProbe(px, py);
        const front = probe ? probe.depth : null;
        // 目标边在该采样点的相机距离：用逐段最近点取「落在目标边上的那一段」
        const segs = ctx.viewer.__segments();
        let targetDepth = null, bd2 = null;
        const rr = ctx.viewer.edgeRange(i);
        if (rr && segs && segs.segPos) {
          const [start, count] = rr;
          // 复用渲染层零分配的 segNearest：逐段找屏幕上最贴近点击点的那段，
          // 但只在目标边自己的段里找，避免被别的边「代答」。
          let bestD2 = Infinity, bD = null;
          for (let q = 0; q < count; q++) {
            const r = ctx.viewer.__segNearestFor(px, py, start + q);
            if (!r) continue;
            if (r.d2 < bestD2) { bestD2 = r.d2; bD = r.depth; }
          }
          bd2 = bestD2; targetDepth = bD;
        }
        const behind = (front != null && targetDepth != null) ? (targetDepth > front + slop) : (front == null);
        const res = ctx.viewer.pickEdgeDetail(px, py, { ignoreOcclusion: false, occlusionSlop: slop });
        if (!res || res.edgeIndex < 0) { miss++; continue; }
        if (res.edgeIndex === i) { exact++; continue; }
        if (front == null) noFront++;
        if (behind) wrongBehind++;
        else { wrongVisible++; if (wrongVisibleSamples.length < 12) wrongVisibleSamples.push({ edge: i, k, px: Math.round(px), py: Math.round(py), picked: res.edgeIndex, front: front == null ? null : Math.round(front), tDepth: targetDepth == null ? null : Math.round(targetDepth), tD2: bd2 == null ? null : Math.round(bd2 * 100) / 100, winD2: Math.round(res.screenDistPx * res.screenDistPx * 100) / 100 }); }
      }
    }
    const total = exact + wrongBehind + wrongVisible + miss;
    return {
      view: viewName || 'iso', slop, total,
      exact, wrongBehind, wrongVisible, miss, noFront,
      // 真实缺陷率：目标边本可被选中却没选中
      realDefectRate: total ? wrongVisible / total : 0,
      // 剔除正确率：被剔除的确实是背边
      correctCullRate: (wrongBehind + wrongVisible) ? wrongBehind / (wrongBehind + wrongVisible) : 0,
      wrongVisibleSamples,
    };
  }

// 多视角选边质量：同一模型在若干**典型视角**下各跑一遍两种模式。
  //
  // 为什么必须多视角：用户抱怨的是「有些边根本选不中」，而默认等轴视图下
  // T1.stp 的 miss 率是 0% —— 也就是说**默认视角复现不出用户的故障**。
  // 真实使用会旋转/缩放；某些视角下模型会侧视、边会退化成「屏幕上极短的点」
  // 或「深度层次拉开」，那才是 miss 的来源。测不出来就等于没测。
  //
  // 视角选「用户真的会转到的」那几个：等轴 / 前视 / 左视 / 后视 / 右视 / 上视 / 下视，
  // 外加一个**拉远 3 倍**（模拟用户缩小看全貌）。
  function __pickQualityViews(ctx, samplesPerEdge, edgeLimit) {
    if (!ctx.viewer || !ctx.parsed) return { err: 'no viewer' };
    const edges = (ctx.parsed && ctx.parsed.edges) || [];
    const N = Math.max(3, samplesPerEdge || 5);
    const limit = Math.min(edges.length, edgeLimit || 80);
    // 7 个标准视图（与页面 cycleView 的循环顺序一致）
    const VIEWS = ['iso', 'front', 'left', 'back', 'right', 'top', 'bottom'];
    const ZOOMS = [1, 3];
    const rows = [];
    const origView = ctx.data.mode;
    for (const zoom of ZOOMS) {
      for (const v of VIEWS) {
        ctx.viewer.setView(v);
        if (zoom !== 1) ctx.viewer.zoomBy(zoom);
        const pts = [];
        for (let i = 0; i < limit; i++) {
          for (let k = 0; k < N; k++) {
            const p = ctx.viewer.edgePointScreen(i, k / (N - 1));
            if (p) pts.push([i, p[0], p[1]]);
          }
        }
        const acc = { thru: { e: 0, w: 0, m: 0 }, cull: { e: 0, w: 0, m: 0 } };
        for (const [i, px, py] of pts) {
          for (const mode of [{ k: 'thru', occ: true }, { k: 'cull', occ: false }]) {
            const r = ctx.viewer.pickEdgeDetail(px, py, { ignoreOcclusion: mode.occ });
            const a = acc[mode.k];
            if (!r || r.edgeIndex < 0) a.m++;
            else if (r.edgeIndex === i) a.e++;
            else a.w++;
          }
        }
        const t = pts.length || 1;
        rows.push({
          view: v, zoom, samples: pts.length,
          thru: { exact: acc.thru.e, wrong: acc.thru.w, miss: acc.thru.m, exactRate: acc.thru.e / t },
          cull: { exact: acc.cull.e, wrong: acc.cull.w, miss: acc.cull.m, exactRate: acc.cull.e / t },
        });
      }
    }
    // 复位视角
    ctx.viewer.fitView();
    ctx.viewer.setMode(origView || 'shaded');
    const worst = rows.reduce((a, b) => (b.thru.exactRate < a.thru.exactRate ? b : a), rows[0]);
    return { edgeLimit: limit, samples: N, rows, worst };
  }

// 定位「某个视角下遮挡模式精确率塌陷」的原因：是容差不够，还是射线本身失效。
  // 量三个东西：被剔除候选的深度差分布（相对 front）、射线是否命中、以及
  // 若把容差放大到 0.5R 是否恢复。
  function __pickOcclusionDiagnose(ctx, view) {
    if (!ctx.viewer || !ctx.parsed) return { err: 'no viewer' };
    ctx.viewer.setView(view || 'front');
    const edges = ctx.parsed.edges || [];
    const limit = Math.min(edges.length, 40);
    const N = 5;
    const pts = [];
    for (let i = 0; i < limit; i++) {
      for (let k = 0; k < N; k++) {
        const p = ctx.viewer.edgePointScreen(i, k / (N - 1));
        if (p) pts.push([i, p[0], p[1]]);
      }
    }
    const R = ctx.viewer.getOrbitRadius() * 0.5;
    const run = (slop) => {
      let e = 0, w = 0, m = 0;
      for (const [i, px, py] of pts) {
        const r = ctx.viewer.pickEdgeDetail(px, py, { ignoreOcclusion: false, occlusionSlop: slop });
        if (!r || r.edgeIndex < 0) m++; else if (r.edgeIndex === i) e++; else w++;
      }
      return { slop, exact: e, wrong: w, miss: m, exactRate: e / Math.max(1, pts.length) };
    };
    const rows = [0.02, 0.05, 0.1, 0.2, 0.35, 0.5, 1.0].map((f) => run(Math.max(1e-4, R * f * 2)));
    // 射线命中率：遮挡判定依赖射线，若射线在某些视角打不中，front=Infinity ⇒ 全放行
    const probe = ctx.viewer.frontSurfaceProbe ? ctx.viewer.frontSurfaceProbe(pts[0][1], pts[0][2]) : null;
    ctx.viewer.fitView();
    return { view: view || 'front', R, samples: pts.length, rows, probe };
  }

function __modeViewTest(ctx) {
    if (!ctx.viewer) return { err: 'no viewer' };
    const out = { modes: [], views: [] };
    for (const m of ['shaded', 'wireframe', 'mixed', 'transparent']) {
      ctx.viewer.setMode(m);
      const pr = ctx.viewer.probeRender();
      out.modes.push({ mode: m, nonBg: pr.nonBg, err: pr.err || pr.renderErr || null });
    }
    ctx.viewer.setMode('shaded');
    // 渲染冒烟覆盖全部 7 个标准视图（含新加的 bottom —— 它的 up 覆盖最容易写错）
    for (const v of ['iso', 'front', 'left', 'back', 'right', 'top', 'bottom']) {
      ctx.viewer.setView(v);
      const pr = ctx.viewer.probeRender();
      out.views.push({ view: v, nonBg: pr.nonBg, err: pr.err || pr.renderErr || null });
    }
    ctx.viewer.fitView();
    ctx.viewer.setMode(ctx.data.mode || 'shaded');
    return out;
  }
module.exports = { __diag, __diagExport, __measures, __probeRender, __themeTest, __pickTest, __pickAll, __pickQualityStart, __pqStep, __pickQualityPoll, __pickQuality, __pickFaceTest, __distanceTapTest, __pickQualityBaselineStart, __pqbStep, __pickQualityBaselinePoll, __pickQualityBaseline, __pickGeometryProbe, __pickCompareOldNew, __pickOcclusionSweep, __pickAmbiguityAudit, __pickModeState, __pickModeBuildCost, __pickModePickAtEdge, __pickModeTap, __pickSetMode, __pickOcclusionBlame, __pickQualityViews, __pickOcclusionDiagnose, __modeViewTest };
