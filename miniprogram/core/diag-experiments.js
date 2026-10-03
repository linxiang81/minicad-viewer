// diag-experiments.js — 解析诊断批次的实验清单（单一落点）。
//
// 抽出来的原因：批次曾经把 B2/B3 排除在外，而「运行解析诊断」是 GL13035 这类
// 会崩的模型**唯一**能拿到阶段分布的入口 —— 批次里没有它们，诊断就等于没测真文件。
// 这种丢失不报错、不告警，只会让报告看起来一切正常。放进纯函数是为了让它可被单测钉住。
//
// 实验含义（都作用在「当前打开的那个真文件」上，参数取自 pages/viewer 的 this.params）：
//   B0  不建 Worker、不建 WebGL 的环境基线
//   B1  建桥 + 初始化后立即关闭（只测内核启动）
//   B2  stopAfter:'import'  —— 只跑 STEP 读取，拿到真文件的 import 耗时
//   B3  stopAfter:'faces'   —— 跑到面信息为止；B3 − B2 ≈ measure + edges + faces
//
// G2 刻意**不进**默认批次：它是 box.step 上的 20 万次 churn（约 2 分钟的纯分配压力），
// 既不回答「真文件阶段分布」这个问题，又会在 iOS 上把进程带走 —— 真机上观察到整批诊断
// 停在它的第 8192 次迭代，导致前面所有结果都拿不到。要跑请显式传 `__runExperiment('G2')`。
function experimentList(name) {
  const n = String(name || '').toUpperCase();
  if (n === 'ALL') return ['B0', 'B1', 'B2', 'B3', 'B4', 'B5'];
  if (n === 'DIAG') return ['B0', 'B1', 'B2', 'B3'];
  return [n];
}

module.exports = { experimentList };
