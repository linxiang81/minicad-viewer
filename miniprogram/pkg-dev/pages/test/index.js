// test — 独立测试页（仅开发态可用，入口在首页自测区末尾）。
//
// 内容：
//   1) 测试项：pkg-dev/worker-tests.js 的注册表（内核加载 / 解析冒烟 / DWG / 内存探针 / 取证）
//   2) 示例模型：9 个格式示例 → 查看器
//   3) 模拟聊天转发（dev）
//   4) 特性探针：pkg-dev/probes.js（WXWebAssembly 特性矩阵，逐项落盘、崩溃可恢复）
//
// 新增测试：在 pkg-dev/worker-tests.js 的 TESTS 里加一项即可，本页自动出现入口。
// 本页在 pkg-dev 分包内（pkg-dev/pages/test/，与 miniprogram/ 同级）。
// 分包可以 require 主包的 JS（官方规则），故 core/* 走 ../../../core/
// ——「从 pkg-dev/pages/test/ 上溯三级到小程序根，再进 core/」；
// 同包模块（worker-tests / probes / samples）走相对路径。
// 这个写法与 Node 的文件系统解析一致 ⇒ 单元测试能直接 require 本文件。
const debug = require('../../../core/debug');
const history = require('../../../core/history');
const { detectFormat, writeBufferToUserData, copyLocalToUserData } = require('../../../core/file-intake');
const { createDiag, readTrail, readUnfinishedRun, readWarnings, stampDiag, markRunStart, markRunEnd } = require('../../../core/diag');
const samples = require('../../samples.js');       // 测试样本（除 box.step 外）同在 pkg-dev 内
const workerTests = require('../../worker-tests.js');
const probes = require('../../probes.js');
const log = require('../../../core/log');

const SAMPLE_KEYS = ['box.step', 'box.brep', 'compound.step', 'box.stl', 'plan.dxf', 'plan.dwg', 'solid.dwg', 'box.gltf', 'box.glb'];

function strToBuf(s) {
  const a = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i) & 0xff;
  return a.buffer;
}

function fmtResult(r) {
  if (!r) return '';
  if (!r.ok && r.error) return 'FAIL: ' + r.error;
  const parts = [];
  if (r.ms != null) parts.push(r.ms + 'ms');
  if (r.initMs != null) parts.push('init ' + r.initMs + 'ms');
  if (r.parseMs != null) parts.push('parse ' + r.parseMs + 'ms');
  if (r.wire) parts.push('wire=' + r.wire);
  // 实验 Worker 开没开（§1.28）：真机报告里没这一项就不知道数字该怎么解释。
  if (r.workerMode) parts.push('worker=' + r.workerMode);
  if (r.kernel) parts.push('kernel=' + JSON.stringify(r.kernel).slice(0, 120));
  if (r.measures) parts.push('measures=' + JSON.stringify(r.measures).slice(0, 160));
  // 分段耗时：iOS 上「慢在哪一段」只有这里能看到。少了它，账本里只剩 parse 总数，
  // per-stage 一律拿不到 —— 而 §1.8/§1.18 的全部结论都建立在 per-stage 上。
  if (r.forcedTimeout != null) parts.push('强制超时=' + (r.forcedTimeout ? '是' : '否') + (r.forcedMs ? '/' + r.forcedMs + 'ms' : ''));
  if (r.recovered != null) parts.push('恢复解析=' + (r.recovered ? '成功' : '失败') + (r.recoverMs ? '/' + r.recoverMs + 'ms' : ''));
  if (r.stages && r.stages.length) {
    parts.push('阶段 ' + r.stages.map((s) => s.name + '=' + s.ms + 'ms').join('/'));
  }
  if (r.importMs != null) parts.push('import=' + r.importMs + 'ms');
  if (r.measureMs != null) parts.push('measure=' + r.measureMs + 'ms');
  if (r.entityCount != null) parts.push('entities=' + r.entityCount);
  if (r.solids != null) parts.push('solids=' + r.solids);
  // 吞吐探针：ops/s 是 H3 的量，心跳 maxGapMs/ticks 是 H6 的量，两者必须一起看
  if (r.opsPerSec != null) {
    parts.push('ops/s=' + (Math.round(r.opsPerSec * 10) / 10));
    if (r.call) parts.push('call=' + r.call);
    if (r.avgUsPerOp != null) parts.push('avg=' + (Math.round(r.avgUsPerOp * 100) / 100) + 'µs');
    if (r.iterations != null) parts.push('n=' + r.iterations);
  }
  // 运行内吞吐曲线：只看首尾两点就能判「有没有爬升」（分层编译会表现为 µs/op 明显下降）
  if (r.checkpoints && r.checkpoints.length >= 2) {
    const c = r.checkpoints;
    const f = c[0], l = c[c.length - 1];
    parts.push('曲线 ' + f.usPerOp + '→' + l.usPerOp + 'µs/op（' + c.length + '点，'
      + (l.usPerOp < f.usPerOp * 0.9 ? '有爬升' : '持平') + '）');
  }
  if (r.timerZeroDiffRatio != null) {
    parts.push('计时器零差=' + (Math.round(r.timerZeroDiffRatio * 1000) / 10) + '%'
      + (r.timerResolutionMs != null ? '(分辨率≥' + r.timerResolutionMs + 'ms)' : ''));
  }
  if (r.maxGapMs != null) parts.push('心跳 maxGap=' + r.maxGapMs + 'ms ticks=' + r.ticks);
  if (r.heartbeat && r.maxGapMs == null) parts.push('心跳 maxGap=' + r.heartbeat.maxGapMs + 'ms ticks=' + r.heartbeat.ticks);
  if (r.kernelReadyWasmBytes != null) parts.push('wasm@ready=' + (r.kernelReadyWasmBytes / 1048576).toFixed(0) + 'MB');
  if (r.checks) {
    const bad = r.checks.filter((c) => !c.ok);
    parts.push('golden ' + (r.checks.length - bad.length) + '/' + r.checks.length + (bad.length ? ' 不符: ' + bad.map((b) => b.field).join(',') : ''));
  }
  if (r.result) parts.push('result=' + JSON.stringify(r.result).slice(0, 160));
  if (r.trailCount != null) parts.push('trail=' + r.trailCount + ' 条'
    + (r.unfinished ? ' · 有未完成标记(' + ((r.unfinished.name || '?') + '@' + (r.unfinished.at || '?')) + ')' : ''));
  // 内存告警 = jetsam 的唯一直接探针。0 次与「本来就没告警」读数一样，
  // 所以**非空时必须把内容带出来**，否则这条判据没有牙（只报个 0 无法自证）。
  if (Array.isArray(r.memoryWarnings)) {
    parts.push('内存告警 ' + r.memoryWarnings.length + ' 次'
      + (r.memoryWarnings.length ? '：' + JSON.stringify(r.memoryWarnings.slice(-3)).slice(0, 220) : ''));
  }
  // 轨迹尾部：崩溃那次的记录就在这里（persistTrail 是 FIFO，满 64 条时保留最近的）。
  // 只有 trailCount 时驱动侧只知道「满了」，不知道**死在哪一步**。
  if (r.trailTail && r.trailTail.length) parts.push('尾部 ' + r.trailTail.map(trailEntryText).join(' '));
  return (r.ok ? 'PASS: ' : 'FAIL: ') + parts.join(' · ');
}

// 轨迹条目压成一行。只取「哪一步、什么阶段、wasm 多大、有没有消息」，
// 不带其它字段 —— 判据要的是「最后停在哪」，不是把整条记录贴进摘要。
function trailEntryText(t) {
  if (!t) return '?';
  const p = [];
  if (t.kind) p.push(t.kind);
  if (t.phase) p.push(t.phase);
  if (t.stage) p.push(t.stage);
  if (t.wasmBytes != null) p.push('wasm=' + Math.round(t.wasmBytes / 1048576) + 'MB');
  if (t.message) p.push(String(t.message).slice(0, 60));
  return p.join('/') + '@' + t.at;
}

Page({
  data: {
    blocked: false,
    envText: '',
    tests: [],
    probeRows: [],
    probeSummary: '',
    restoring: false,
    running: false,
    localPath: '',
    log: '',
    diagHas: false,
    diagText: '',
  },

  onLoad() {
    // 自测 UI 必须挂 isDebug 开关（AGENTS §4）：体验版/正式版即使被导航进来也不可用
    if (!debug.isDebug()) {
      this.setData({ blocked: true });
      return;
    }
    const env = probes.envInfo();
    this.setData({
      envText: [env.platform, env.system, 'SDK ' + env.SDKVersion, '微信 ' + env.version, env.envVersion].filter(Boolean).join(' · '),
      tests: workerTests.TESTS.map((t) => ({
        id: t.id, title: t.title, desc: t.desc, danger: !!t.danger, status: '', summary: '',
        calls: t.calls || null, call: t.call || null,
      })),
    });
    this.restoreProbes();
    this.refreshDiag();
  },

  onShow() { if (!this.data.blocked) this.refreshDiag(); },

  // 崩溃取证：首页不再提示，改在测试页底部展示（崩溃后重进本页即可看到并复制）
  refreshDiag() {
    const unfinished = readUnfinishedRun();
    // 摘要显示最后【进入】的高风险阶段与告警次数（轨迹末尾可能是告警/错误，不是阶段）
    const trail = unfinished ? readTrail() : [];
    const lastStage = trail.filter((x) => x && x.kind === 'stage' && x.phase === 'enter').slice(-1)[0];
    // 告警次数从**独立告警槽**读（不再从 stageTrail 筛 kind:'warning'）：
    // 告警是 jetsam 的唯一探针，不能被 64 条轨迹上限挤掉，否则这里会显示「0 次」
    // 而实际上会话早期收过告警 —— 那是一个**看起来正常**的假读数。
    const warnCount = readWarnings().length;
    let text = lastStage ? `最后进入阶段：${lastStage.stage}` : '未记录到阶段';
    if (warnCount > 0) text += ` · 内存告警 ${warnCount} 次`;
    this.setData({
      diagHas: !!unfinished,
      diagText: unfinished ? `上次加载未正常结束 · ${text}` : '本次会话未记录到未完成的加载',
    });
  },

  // 复制崩溃前诊断（持久化轨迹 + 告警 + 设备信息），不依赖查看器页面存活
  copyDiag() {
    const evidence = stampDiag('crash-evidence', {
      unfinished: readUnfinishedRun(),
      device: createDiag({ scope: 'main' }).toJSON().device,
      trail: readTrail(),
    });
    wx.setClipboardData({
      data: JSON.stringify(evidence),
      success: () => this.toast('诊断信息已复制，请粘贴发给开发者', 2600),
      fail: () => this.toast('复制失败'),
    });
  },

  // ── 测试项 ──
  async onRunTest(e) {
    if (this.data.running) return;
    const id = e.currentTarget.dataset.id;
    const t = workerTests.TESTS.filter((x) => x.id === id)[0];
    if (!t) return;
    // 时长类探针先选规模（探针默认时长在 pkg-dev/worker-tests.js 的注册表里，这里只覆盖所选值）
    let picked = null;
    if (t.durations && t.durations.length) {
      const v = await this.pickDuration(t);
      if (v == null) return; // 用户取消
      picked = v;
    }
    // 危险测试（内存探针）先确认：真机可能被杀
    if (t.danger) {
      const go = await this.confirm('该测试为压力探针，真机（尤其 iOS）可能触发进程被杀，且运行期间不可中断。继续？');
      if (!go) return;
    }
    // 超过 30s 的探针再加一道确认：P1 协议要求单次执行、死亡后不重跑，起手前必须让操作者明确知情
    if (t.secUnit && picked != null && picked > 30) {
      const go = await this.confirm(
        '本次将连续运行 ' + picked + ' 秒且无法中途停止。\n'
        + '若进程在此期间被系统杀死，属于本次探针的预期观测结果，不会丢数据（进度已落盘）。\n'
        + '死亡后请立刻取证，不要重跑。确认继续？');
      if (!go) return;
    }
    this.setData({ running: true });
    this.markTest(id, 'running', '运行中…');
    // 上「未完成标记」：此前 markRunStart **只在 pages/viewer 里调用**，
    // 于是测试页跑的项（E4 的 bigstep-import 正是其一）崩溃后
    // readUnfinishedRun() 恒为 null —— 崩溃现场没被标记，取证读不到「上次没跑完」。
    // 正常结束/抛错的三条出口都要 markRunEnd；**崩溃时它们都不会执行**，标记因此留存。
    //
    // ⚠️ `evidence` 必须豁免：它是**读标记的人**。若也给它上标记，它会先写后读，
    // 于是每次取证都报「有未完成标记」—— 而那正是它自己刚写的那一条，
    // 判据从此恒为真、与「上次是否崩过」无关（读数恒定且两种情形同形 = 没有牙）。
    if (id !== 'evidence') markRunStart({ name: 'test:' + id, title: t.title, danger: !!t.danger });
    // 被测调用必须经 workerTests.resolveCall 解析：它读的是页面上那份 this.data.tests，
    // 而不是注册表里硬编码的默认值。直接用 t.call 会让选择器变成纯装饰。
    const call = workerTests.resolveCall(id, this.data.tests);
    this.appendLog('▶ ' + t.title + (picked != null ? '（' + picked + (t.unit || '') + '）' : '')
      + (call ? ' · 被测调用：' + call : ''));
    const t0 = Date.now();
    let res;
    try {
      const ctx = {
        onStage: (m) => {
          const s = m.kind === 'diag' ? 'diag ' + JSON.stringify(m.diag).slice(0, 80) : m.stage + (m.pct != null ? ' ' + m.pct + '%' : '');
          this.markTest(id, 'running', s);
        },
      };
      if (picked != null && t.ctxKey) ctx[t.ctxKey] = picked * (t.ctxScale || 1);
      if (call) ctx.call = call;
      // ── 长任务项：只发起，不 await ──
      // 为什么需要：automator 的 callMethod 在 IDE 侧有响应超时（实测 ~19s 尚可，
      // 再久就报 "timeout waiting for automator response"），而长预算解析动辄几分钟。
      // **不能**靠「把 callMethod 的超时调大」解决 —— 那是 IDE 侧的，改不了。
      // 本页发起后立刻返回，驱动侧本来就在轮询 page.data()，结果照样拿得到。
      // ⚠️ running 标志**不**在这里清：内核同一时刻只能跑一个解析，
      //    等 promise 落定再清，否则并发两个解析会互相踩。
      if (t.fireAndForget) {
        const tf0 = Date.now();
        this.appendLog('▶ ' + t.title + '（长任务：已发起，结果会在本页持续更新）');
        workerTests.runTest(id, ctx).then((r) => {
          const sm = fmtResult(r);
          markRunEnd();
          this.markTest(id, r && r.ok ? 'pass' : 'fail', sm);
          this.appendLog('  [长任务完成] ' + sm + ' (' + (Date.now() - tf0) + 'ms)');
          this.setData({ running: false });
        }, (err) => {
          markRunEnd();
          this.markTest(id, 'fail', 'FAIL: ' + ((err && err.message) || String(err)));
          this.appendLog('  [长任务抛错] ' + ((err && err.message) || err));
          this.setData({ running: false });
        });
        return;
      }
      res = await workerTests.runTest(id, ctx);
    } catch (err) {
      res = { ok: false, error: (err && err.message) || String(err) };
    }
    const summary = fmtResult(res);
    markRunEnd(); // 走到这里说明没崩 ⇒ 标记该清（崩溃时这行不会执行）
    this.markTest(id, res && res.ok ? 'pass' : 'fail', summary);
    res = stampDiag('test:' + id, res);
    this.appendLog('  [' + res._diag.tag + '] ' + summary + ' (' + (Date.now() - t0) + 'ms)');
    this.lastResult = res;
    this.setData({ running: false });
  },

  // 选择 bench 的被测内核调用（不启动测试，只改选中项）
  onPickCall(e) {
    const id = e.currentTarget.dataset.id;
    const call = e.currentTarget.dataset.call;
    this.setData({ tests: this.data.tests.map((t) => (t.id === id ? Object.assign({}, t, { call }) : t)) });
  },

  markTest(id, status, summary) {
    const tests = this.data.tests.map((t) => (t.id === id ? Object.assign({}, t, { status, summary }) : t));
    this.setData({ tests });
  },

  confirm(content) {
    return new Promise((resolve) => {
      wx.showModal({ title: '确认', content, success: (r) => resolve(!!r.confirm), fail: () => resolve(false) });
    });
  },

  // 规模选择：返回所选值（已含 ctxScale 换算前的原始档位），取消返回 null
  pickDuration(t) {
    return new Promise((resolve) => {
      const items = t.durations.map((v) => v + (t.unit || ''));
      try {
        wx.showActionSheet({
          itemList: items,
          success: (r) => resolve(t.durations[r.tapIndex]),
          fail: () => resolve(null),
        });
      } catch (e) {
        resolve(t.durations[0]);
      }
    });
  },

  appendLog(line) {
    const log = (this.data.log ? this.data.log + '\n' : '') + line;
    this.setData({ log: log.length > 4000 ? log.slice(-4000) : log });
  },

  copyLast() {
    if (!this.lastResult) return this.toast('还没有测试结果');
    wx.setClipboardData({ data: JSON.stringify(this.lastResult, null, 2), success: () => this.toast('已复制结果 JSON') });
  },

  clearLog() { this.setData({ log: '' }); },

  // ── 特性探针 ──
  async onRunProbes() {
    if (this.data.running) return;
    this.setData({ running: true, probeRows: [], probeSummary: '运行中…' });
    this.appendLog('▶ 特性探针（逐项落盘，崩溃后可恢复）');
    let env;
    try {
      env = await probes.runAll((id, status) => {
        const rows = this.data.probeRows.slice();
        const i = rows.findIndex((r) => r.id === id);
        const rec = { id, status };
        if (i >= 0) rows[i] = Object.assign({}, rows[i], rec); else rows.push(rec);
        this.setData({ probeRows: rows, probeSummary: '运行中… ' + id + ' ' + status });
      });
      const rows = env.results.map((r) => ({
        id: r.id, title: r.title,
        status: r.skipped ? 'skip' : (r.info ? 'info' : (r.ok ? 'pass' : 'fail')),
        detail: r.skipped ? '跳过：' + (r.reason || '') : (r.error || JSON.stringify(r.detail || r.conclusion || r.value || '').slice(0, 160)),
        ms: r.ms,
      }));
      this.setData({
        probeRows: rows,
        probeSummary: 'PASS ' + env.summary.pass + '/' + env.summary.total +
          ' · 信息项 ' + env.summary.informational + ' · 跳过 ' + env.summary.skipped,
      });
      const stamped = stampDiag('probes', env);
      this.lastResult = stamped;
      this.appendLog('  [' + stamped._diag.tag + '] 探针 PASS ' + env.summary.pass + '/' + env.summary.total);
    } catch (e) {
      this.setData({ probeSummary: 'FAIL: ' + ((e && e.message) || e) });
      this.appendLog('  探针 FAIL: ' + ((e && e.message) || e));
    } finally {
      this.setData({ running: false });
    }
  },

  restoreProbes() {
    const saved = probes.restore();
    if (!saved || !saved.results || !saved.results.length) return;
    const rows = saved.results.map((r) => ({
      id: r.id, title: r.title,
      status: r.skipped ? 'skip' : (r.info ? 'info' : (r.ok ? 'pass' : 'fail')),
      detail: r.error || JSON.stringify(r.detail || r.conclusion || r.value || '').slice(0, 120),
      ms: r.ms,
    }));
    this.setData({ probeRows: rows, probeSummary: '上次结果（' + saved.at + ' · ' + saved.platform + '）' });
  },

  // ── 示例 / 转发 ──
  async onLoadSample(e) {
    const key = e.currentTarget.dataset.key;
    const s = samples[key];
    if (!s) return this.toast('示例不可用');
    this.setData({ running: true });
    let format = '';
    try {
      format = detectFormat('.' + key.split('.').pop());
      const name = key.replace(/\./g, '_') + '.' + format;
      let buf;
      if (s.text != null) buf = strToBuf(s.text);
      else if (s.b64) buf = wx.base64ToArrayBuffer(s.b64);
      else throw new Error('示例数据缺失');
      const { savedPath } = await writeBufferToUserData(buf, name, format);
      history.add({ name, format, size: buf.byteLength, ts: Date.now(), savedPath });
      wx.navigateTo({ url: this.viewerUrl(savedPath, name, format, buf.byteLength, 'sample') });
    } catch (err) {
      this.toast((err && err.message) || '加载示例失败');
      log.event('file.read', { phase: 'test-write', ext: format, timeout: 0, err: (err && err.message) || String(err) });
    } finally {
      this.setData({ running: false });
    }
  },

  async onForwardTest() {
    this.setData({ running: true });
    try {
      const s = samples['box.step'];
      const buf = strToBuf(s.text);
      const { savedPath } = await writeBufferToUserData(buf, 'fwd.step', 'step');
      const app = getApp();
      app.globalData.forwardMaterial = { type: 'application/step', name: 'fwd.step', path: savedPath, size: buf.byteLength };
      wx.reLaunch({ url: '/pages/viewer/index' });
    } catch (e) {
      this.toast((e && e.message) || '模拟转发失败');
    } finally {
      this.setData({ running: false });
    }
  },

  // 诊断：把「本地路径 → USER_DATA_PATH」这一步的每一步成败读出来。
  // 为什么需要单独探针：viewer 不出现时，**复制失败**与**导航失败**症状完全同形，
  // 不分开就会把「文件没进来」当成「打开流程坏了」（AGENTS §7 那一类误判）。
  async __probeCopyLocal(srcPath) {
    const step = [];
    const fsm = wx.getFileSystemManager();
    const userDir = wx.env.USER_DATA_PATH;
    // 1) 源文件可读吗
    try {
      await new Promise((res, rej) => fsm.stat({
        path: srcPath, success: (r) => res(r && r.stats), fail: (e) => rej(new Error((e && e.errMsg) || 'stat fail')),
      }));
      step.push({ k: 'stat', ok: true });
    } catch (e) {
      step.push({ k: 'stat', ok: false, err: (e && e.message) || String(e) });
      return { srcPath, userDir, step };
    }
    // 2) copyFile
    const name = srcPath.split(/[\\/]/).pop();
    const format = detectFormat(name);
    try {
      const saved = await copyLocalToUserData(srcPath, name, format);
      step.push({ k: 'copyLocalToUserData', ok: true, savedPath: saved.savedPath, size: saved.size });
      return { srcPath, userDir, format, step, saved };
    } catch (e) {
      step.push({ k: 'copyLocalToUserData', ok: false, err: (e && e.message) || String(e) });
      return { srcPath, userDir, format, step };
    }
  },

  __probeHistory() {
    return (history.list() || []).slice(0, 5).map((h) => ({ name: h.name, format: h.format, savedPath: h.savedPath }));
  },

// ── 自动化注入：把 PC 侧的真实大文件送进来（dev only）──
// 为什么需要：小程序沙箱读不了任意绝对路径（实测 permission denied，项目目录内
// 同样被拒），而真实装配体（T1.stp 2.7MB / 137 面 / 379 边）又不能内嵌进
// samples.js（主包 ≤2MB，AGENTS R3）⇒ 只能由 PC 侧经 automator 注入。
// 分块是必需的：base64 后 3.5MB，单次 callMethod 会被消息上限截断，
// 而「悄悄少一段」的 STEP 会被 OCCT 判成损坏文件（症状与真实损坏同形）。
// 打开 history 里第一个名字含 match 的条目（自动化复用已注入的文件，避免重复灌 3.5MB）
__openHistoryMatch(match) {
  const hit = (history.list() || []).filter((h) => h.name && h.name.indexOf(String(match)) >= 0)[0];
  if (!hit) return { ok: false, err: 'history 无匹配 ' + match, seen: (history.list() || []).slice(0, 6).map((h) => h.name) };
  wx.navigateTo({ url: `/pages/viewer/index?savedPath=${encodeURIComponent(hit.savedPath)}&name=${encodeURIComponent(hit.name)}&format=${hit.format}&size=${hit.size || 0}&source=local` });
  return { ok: true, name: hit.name, savedPath: hit.savedPath };
},

__injectBegin(e) {
  if (!this.__inject) this.__inject = {};
  const d = (e && e.currentTarget && e.currentTarget.dataset) || e || {};
  this.__inject.name = d.name;
  this.__inject.chunks = d.chunks;
  this.__inject.b64Len = d.b64Len;
  this.__inject.expectBytes = d.expectBytes;
  this.__inject.got = [];
  this.__inject.total = 0;
  return { ok: true, chunks: d.chunks, b64Len: d.b64Len };
},

__injectChunk(e) {
  if (!this.__inject) return { ok: false, err: 'inject not begun' };
  const d = (e && e.currentTarget && e.currentTarget.dataset) || e || {};
  const i = d.i, data = d.data;
  if (typeof i !== 'number' || typeof data !== 'string') return { ok: false, err: 'bad chunk', gotI: typeof i, gotD: typeof data };
  this.__inject.got[i] = data;
  this.__inject.total += data.length;
  return { ok: true, i, len: data.length, total: this.__inject.total };
},

async __injectFinish() {
  const inj = this.__inject;
  if (!inj) return { ok: false, err: 'inject not begun' };
  const missing = [];
  for (let i = 0; i < inj.chunks; i++) if (typeof inj.got[i] !== 'string') missing.push(i);
  if (missing.length) return { ok: false, err: '缺块 ' + missing.length + ' 个: ' + missing.slice(0, 8).join(',') };
  const b64 = inj.got.join('');
  if (b64.length !== inj.b64Len) {
    return { ok: false, err: 'base64 长度不符 got=' + b64.length + ' want=' + inj.b64Len };
  }
  let buf;
  try { buf = wx.base64ToArrayBuffer(b64); }
  catch (e) { return { ok: false, err: 'base64 解码失败: ' + ((e && e.message) || e) }; }
  if (!buf || !buf.byteLength) return { ok: false, err: '解码得到 0 字节' };
  // 与 PC 侧字节数对账：静默截断在这里就露出来，不会拖到 OCCT 才报「文件损坏」
  if (inj.expectBytes && buf.byteLength !== inj.expectBytes) {
    return { ok: false, err: '字节数不符 got=' + buf.byteLength + ' want=' + inj.expectBytes };
  }
  const format = detectFormat(inj.name);
  if (!format) return { ok: false, err: '不支持的格式: ' + inj.name };
  const saved = await writeBufferToUserData(buf, inj.name, format);
  history.add({ name: inj.name, format, size: buf.byteLength, ts: Date.now(), savedPath: saved.savedPath });
  this.__injectedSaved = saved.savedPath;
  this.setData({ running: false });
  return { ok: true, savedPath: saved.savedPath, bytes: buf.byteLength, format };
},

__openInjected() {
  const inj = this.__inject;
  if (!inj || !this.__injectedSaved) return;
  wx.navigateTo({
    url: this.viewerUrl(this.__injectedSaved, inj.name, detectFormat(inj.name), 0, 'local'),
  });
},

onLocalPathInput(e) { this.setData({ localPath: e.detail.value }); },

  __loadLocalFilePath(src) {
    if (!src) throw new Error('缺少文件路径');
    const name = src.split(/[\\\\/]/).pop() || 'local.step';
    const format = detectFormat(name);
    if (!format) throw new Error('不支持的格式：' + name);
    return copyLocalToUserData(src, name, format).then((saved) => {
      history.add({ name, format, size: saved.size || 0, ts: Date.now(), savedPath: saved.savedPath });
      wx.navigateTo({ url: this.viewerUrl(saved.savedPath, name, format, saved.size || 0, 'local') });
      return { ok: true, name, savedPath: saved.savedPath, size: saved.size || 0 };
    });
  },

  // 从开发者工具可见的**本地绝对路径**加载一个真实大文件（dev only）。
  //
  // 为什么需要它：选边质量只能在**真实装配体**上量（2.7MB / 137 面 / 379 边的
  // T1.stp 这类「边密集 + 互相遮挡」的模型才有代表性），而
  //   ① 2.7MB 绝不能内嵌进 assets/samples.js（主包 ≤2MB，AGENTS R3）；
  //   ② 桌面路径在真机上不存在，所以这只能是**开发者工具**里的 dev 入口。
  // 落盘后走 USER_DATA_PATH + history.add，与「用户聊天转发一个文件」完全同一条路
  // —— 于是 viewer / 选边 / 测量全部是生产代码路径，没有任何为测试开的旁门。
  async onLoadLocalFile(e) {
    const src = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.path) || '';
    if (!src) return this.toast('缺少文件路径');
    this.setData({ running: true });
    try {
      // 测试自动化与手动入口共用同一段生产式文件接收路径。
      await this.__loadLocalFilePath(src);
      this.toast('已载入 ' + (src.split(/[\\/]/).pop() || 'local.step') + '，正在打开…', 1600);
    } catch (err) {
      this.toast('加载失败：' + ((err && err.message) || err));
    } finally {
      this.setData({ running: false });
    }
  },

  viewerUrl(savedPath, name, format, size, source) {
    return `/pages/viewer/index?savedPath=${encodeURIComponent(savedPath)}&name=${encodeURIComponent(name || '')}&format=${format || ''}&size=${size || 0}&source=${source || 'local'}`;
  },

  toast(msg, dur) { if (msg) wx.showToast({ title: msg, icon: 'none', duration: dur || 2200 }); },
});
