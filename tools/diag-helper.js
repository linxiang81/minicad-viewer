// 自动化脚本只通过 viewer 的统一诊断入口调用内部探针。
function callDiag(page, name, ...args) {
  return page.callMethod('__diag', name, ...args);
}

module.exports = { callDiag };
