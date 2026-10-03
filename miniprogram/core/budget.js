// budget.js — 进入 Worker 前的**廉价**复杂度预判（计划 §3.2 护栏 R2）。
//
// 为什么要有：现在用户点开文件就直接进入一条不可中断的同步长任务
// （model.js → bridge.parse → importStep…），iOS 上这一段可长达数分钟且无法取消，
// 结果是「整个微信退出」而不是一句可读的错误。预判让我们有机会在**进 Worker 之前**
// 给用户一个选择（走 lite 降级档），而不是事后收尸。
//
// 成本约束（必须廉价，不得引入新的长耗时）：
//   - 只在主线程、读完文件之后、postMessage 之前跑；
//   - **单趟**扫描，用 indexOf/charCodeAt 手工推进，不用大正则
//     （无 JIT 的 JSC 上正则回溯很贵，1.36MB 文本会明显卡顿）。
//   - 已知失败点 GL13035.step 1.36MB 在 iOS 上约几十毫秒，可接受。
//
// ⚠️ 阈值（BUDGET）当前为 null = **未标定**，因此 estimate() 只会如实报告，
//    不会拦截任何文件。数字必须由 Phase 1 的 P1-10/P1-11 实测反推
//    （已知失败点 GL13035.step 1.36MB / 4,461 边，已知成功点 1.STEP 68KB），
//    计划明确要求「不要在 Phase 1 之前拍这个数」。

// 超过预算时的判定阈值；null = 未标定（不拦截）。标定后由真机实测填入。
const BUDGET = null;

// 单趟扫描：统计 `#N = ` 实体行数与其中 ADVANCED_FACE 的数量。
// 同时兼容 CRLF / 空文件 / 超长行（不做任何行缓冲分配）。
function estimateStep(text, size) {
  const n = typeof text === 'string' ? text.length : 0;
  let entities = 0;
  let faces = 0;
  let at = 0;
  while (at < n) {
    const h = text.indexOf('#', at);
    if (h < 0) break;
    at = h + 1;
    // `#` 后必须是至少一位数字
    let j = h + 1;
    let digits = 0;
    while (j < n) {
      const c = text.charCodeAt(j);
      if (c < 48 || c > 57) break;
      j++; digits++;
    }
    if (digits === 0) continue;
    // 数字后允许空格/制表符，再必须是 '='
    let k = j;
    while (k < n) {
      const c = text.charCodeAt(k);
      if (c !== 32 && c !== 9) break;
      k++;
    }
    if (k >= n || text.charCodeAt(k) !== 61) continue; // 61 = '='
    entities++;
    // 面实体在 '=' 之后紧跟类型名（标准 STEP 无空格，但部分导出器写成 `#1 = ADVANCED_FACE`，
    // 故跳过空白再匹配），一次扫描顺带统计，不额外遍历
    let t = k + 1;
    while (t < n) {
      const c = text.charCodeAt(t);
      if (c !== 32 && c !== 9) break;
      t++;
    }
    if (text.startsWith('ADVANCED_FACE', t)) faces++;
  }
  return { bytes: typeof size === 'number' ? size : n, chars: n, entities, faces };
}

// 预判结果 + 是否超预算。超预算时调用方应弹确认框让用户选「仍要尝试（走 lite）」。
function evaluate(text, size) {
  const est = estimateStep(text, size);
  const over = BUDGET != null && (est.entities > BUDGET.entities || est.bytes > BUDGET.bytes);
  return { estimated: est, over, calibrated: BUDGET != null, budget: BUDGET };
}

module.exports = { estimateStep, evaluate, BUDGET };
