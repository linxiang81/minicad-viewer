// 本地身份配置（备案号等）：真实值放 miniprogram/local.config.js（被 .gitignore 忽略），
// 仓库只提交 local.config.example.js；首次使用请按 README §3.2.1 复制并填写。
const local = require('../local.config.js');

const ICP_PLACEHOLDER = '请填写ICP备案号';

module.exports = {
  icp: (local && local.icp) || ICP_PLACEHOLDER,
};
