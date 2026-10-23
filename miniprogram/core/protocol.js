// 主线程与 Worker 的消息协议值；worker 侧保留独立字面量，由生命周期测试校验对应关系。
const TYPE = {
  ACK: 'ack', CLOSED: 'closed', PROGRESS: 'progress', STAGE_GUARD: 'stage-guard',
  STAGE_GUARD_ACK: 'stage-guard-ack', READY: 'ready', RESULT: 'result',
  STAGE_RESULT: 'stage-result', EDGE_INFO: 'edgeInfo', ERROR: 'error', FATAL: 'fatal',
  INIT: 'init', PARSE: 'parse', GET_EDGE_INFO: 'getEdgeInfo', DISPOSE: 'dispose',
  GROW_PROBE: 'grow-probe', CHURN_PROBE: 'churn-probe', SPIN_PROBE: 'spin-probe',
  BENCH_PROBE: 'bench-probe', WIREPROBE: 'wireprobe', CONVERT: 'convert',
};
const STAGE = {
  GROW_OK: 'grow-ok', CHURN_OK: 'churn-ok', SPIN_OK: 'spin-ok', BENCH_OK: 'bench-ok',
};
const PREFIX = { GROW: 'grow:', CHURN: 'churn:', SPIN: 'spin:', BENCH: 'bench:' };
const WIRE = { TYPED: 'typed', BUFFER: 'buffer', PLAIN: 'plain', B64: 'b64' };

// 模拟器可能把 typed array 序列化成普通对象，需按实际回传探测。
function detectWire(probe) {
  if (!probe) return WIRE.PLAIN;
  const f32 = probe.f32;
  if (f32 && f32.length === 2 && Math.abs(f32[0] - 1.5) < 1e-9 && Math.abs(f32[1] - 2.5) < 1e-9) return WIRE.TYPED;
  const ab = probe.ab;
  if (ab && typeof ab.byteLength === 'number' && ab.byteLength === 2
    && typeof ab.slice === 'function' && typeof ab.length !== 'number') return WIRE.BUFFER;
  return WIRE.PLAIN;
}

module.exports = { TYPE, STAGE, PREFIX, WIRE, detectWire };
