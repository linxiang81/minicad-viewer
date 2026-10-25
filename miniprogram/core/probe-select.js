// probe-select.js — 探选（按住不动 → 实时扫选边/面）的状态机。
//
// 背景：选边/选面靠「点」，但边在着色模式下被表面遮住、位置难判断。
// 探选把「点」变成「扫」：手指按住不动一小会儿后进入探选态，此后移动
// 不再旋转视角，而是实时高亮手指位置当前可选中的边/面；抬手时在抬手位置
// 做一次精确拾取并弹信息面板。
//
// 为什么独立成纯逻辑模块（不碰 wx / three）：
//   1) 状态机是这个功能最容易出错的部分（时序、边界、竞态），必须能脱离
//      设备做确定性断言 —— tools/unit-test.cjs 里直接 require 本文件即可。
//   2) 页面层只做「宿主」：定时器驱动 tick、帧内拾取、UI 刷新。
//      渲染层只提供「只算不落」的拾取与候选高亮，完全不感知状态机。
//
// 状态：idle → arming → probing → idle
//   arming：手指按下但还没到 HOLD_MS。此期间移动超抖动预算就放弃探选
//           （用户其实想旋转），此时旋转是通的。
//   probing：已就绪，本次手势内锁定为探选，移动不再旋转。

const HOLD_MS = 600;        // 预备态就绪延时（ms）
const JITTER_BUDGET = 8;    // 预备期累计抖动预算（px）：超过就判定「想旋转」
const PICK_STEP = 4;        // 探选期重拾取的位移阈值（px）
const PICK_TOLERANCE = 12;  // 探选期拾取容差（px），比常规选边 14px 略紧

const STATE_IDLE = 'idle';
const STATE_ARMING = 'arming';
const STATE_PROBING = 'probing';

function createProbeSelector(opts) {
  const o = opts || {};
  const onStateChange = typeof o.onStateChange === 'function' ? o.onStateChange : null;
  const onArmProgress = typeof o.onArmProgress === 'function' ? o.onArmProgress : null;

  let state = STATE_IDLE;
  let startT = 0;         // 按下时刻
  let startX = 0, startY = 0;
  let lastX = 0, lastY = 0;   // 上一次 move 的位置（探选期的增量基准）
  let travel = 0;         // 预备期累计位移（判定「其实想旋转」）
  let pendingTravel = 0;  // 探选期：自上次拾取以来的累计位移
  let progress = 0;       // 预备进度 0..1

  function setState(s) {
    if (state === s) return;
    state = s;
    if (onStateChange) onStateChange(s);
  }

  function reset() {
    state = STATE_IDLE;
    startT = 0; travel = 0; pendingTravel = 0; progress = 0;
    lastX = 0; lastY = 0;
  }

  // 手指按下：进入预备态。调用方需保证「探选适用」（测量档 + 有边/面几何）。
  function begin(x, y, t) {
    state = STATE_ARMING;
    startT = t;
    startX = x; startY = y;
    lastX = x; lastY = y;
    travel = 0; pendingTravel = 0; progress = 0;
    if (onStateChange) onStateChange(state);
  }

  // 手指移动。
  // 返回 'probing-dirty' 表示「探选态且移动够了，需要重拾取」。
  function move(x, y, t) {
    if (state === STATE_IDLE) return null;
    // 预备期：用「相对按下点」的距离判定抖动预算 —— 必须相对按下点，
    // 因为这里要回答的是「用户是不是其实想旋转」。
    if (state === STATE_ARMING) {
      const fromStart = Math.hypot(x - startX, y - startY);
      travel = fromStart;
      if (travel > JITTER_BUDGET) {
        // 用户想旋转：放弃探选预备，回到普通手势。
        reset();
        return 'aborted';
      }
      // 预备期也要记住**当前**手指位置（不只是按下点）。
      // 为什么：就绪瞬间要立刻做一次探选，用的是当时的实际手指位置；
      // 若这里不更新，getLastPoint() 只会给出按下点 ⇒ 探选打在偏掉的位置上。
      lastX = x; lastY = y;
      return null;
    }
    // 探选期：增量位移（相对**上一次** move），并把增量累积到 pendingTravel。
    //
    // ⚠️ 这里必须用增量，不能用「相对按下点」的距离：
    //    相对按下点的距离一旦超过 PICK_STEP 就永远超 ⇒ 若再配一个「只触发一次」
    //    的标志位，候选就只更新一次就永久卡死（真机实测：手指动一次后
    //    候选再也不动了）。累积消费（触发后清零）则慢速移动也能攒够阈值，
    //    快速移动则每次都超阈值 —— 后者由宿主的帧节流合并。
    const step = Math.hypot(x - lastX, y - lastY);
    lastX = x; lastY = y;
    pendingTravel += step;
    if (pendingTravel > PICK_STEP) {
      pendingTravel = 0;   // 消费：这段位移已计入一次拾取
      return 'probing-dirty';
    }
    return null;
  }

  // 驱动计时：arming → probing。t 为当前时刻（ms）。
  // 返回当前状态与预备进度。
  function tick(t) {
    if (state === STATE_ARMING) {
      const p = Math.max(0, Math.min(1, (t - startT) / HOLD_MS));
      if (p !== progress) {
        progress = p;
        if (onArmProgress) onArmProgress(p);
      }
      if (t - startT >= HOLD_MS) {
        progress = 1;
        if (onArmProgress) onArmProgress(1);
        setState(STATE_PROBING);
      }
    }
    return { state, progress };
  }

  // 抬手。
  // 返回 { mode, x, y }：
  //   mode='probing' → 宿主必须在 (x,y) 做一次**精确拾取**（不复用缓存）
  //   mode='arming'  → 交给宿主按既有单击规则处理（moved<10 && dt<300）
  //   mode='idle'    → 宿主按既有逻辑处理
  function end(x, y, t) {
    const mode = state;
    const r = { mode, x, y, t };
    reset();
    return r;
  }

  // 取消（双指出现 / 模式不适用 / 页面卸载 / 模型重载）
  function abort() {
    const was = state;
    reset();
    return was;
  }

  function isArming() { return state === STATE_ARMING; }
  function isProbing() { return state === STATE_PROBING; }
  function isActive() { return state !== STATE_IDLE; }
  function getState() { return state; }
  function getProgress() { return progress; }
  function getLastPoint() { return { x: lastX, y: lastY }; }

  return {
    HOLD_MS, JITTER_BUDGET, PICK_STEP, PICK_TOLERANCE,
    begin, move, tick, end, abort, reset,
    isArming, isProbing, isActive, getState, getProgress, getLastPoint,
  };
}

module.exports = {
  createProbeSelector,
  HOLD_MS, JITTER_BUDGET, PICK_STEP, PICK_TOLERANCE,
  STATE_IDLE, STATE_ARMING, STATE_PROBING,
};
