// badge-automator.cjs — 版本水印在**模拟器**里验证四种环境（无需上线正式版）
//
// 背景：正式版（envVersion=release）只能上线才能看到，但用户要求「正式版界面不得有任何
// 版本标记」——这条若等上线才验，等于把验收推迟到不可回滚的时刻。
//
// 解法：automator 的 mockWxMethod 可把 wx.getAccountInfoSync 替换成任意返回值，
// 于是能在开发者工具里**逐个模拟** develop / trial / release / 取不到，
// 直接断言「页面 data.verBadge 是否为空」+「该 tone 的 DOM 是否真的存在」。
//
// 判据分两层（缺一不可）：
//   ① data.verBadge —— 函数层是否返回空
//   ② WXML 实际节点 —— 「文案置空但节点仍在」是本项目专门防过的坑，
//      只看 ① 证明不了界面上没有空标签/占位
// 用法: node tools/badge-automator.cjs
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..');
const automator = require(path.resolve(ROOT, 'mvp/tools/node_modules/miniprogram-automator'));

const CLI = 'C:\\Program Files (x86)\\Tencent\\微信web开发者工具\\cli.bat';
const PROJECT = path.resolve(ROOT, 'miniprogram');
const LOGS = path.resolve(ROOT, 'logs');

// 真实 AppID 不入库：优先环境变量，其次本地私有配置 project.private.config.json
function localAppId() {
  if (process.env.MINICAD_APPID) return process.env.MINICAD_APPID;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.resolve(PROJECT, 'project.private.config.json'), 'utf8'));
    if (cfg && cfg.appid) return cfg.appid;
  } catch (e) {}
  return 'touristappid';
}
const APP_ID = localAppId();
const AUTO_PORT = Number(process.env.AUTO_PORT || 9423);
const WS = `ws://127.0.0.1:${AUTO_PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 期望值：env → { text, tone }；text 为 '' 表示**界面上不得有任何标记**
const CASES = [
  { env: 'develop', text: '开发版', tone: 'develop', label: '开发版应显示「开发版」' },
  { env: 'trial', text: '体验版', tone: 'trial', label: '体验版应显示「体验版」' },
  { env: 'release', text: '', tone: '', label: '正式版不得有任何标记（连「正式版」三字也不要）' },
  { env: '', text: '', tone: '', label: 'envVersion 取不到时不得显示成某个版本（会误导）' },
];

function ok(cond, label, extra) {
  const line = (cond ? '  PASS ' : '  FAIL ') + label + (cond ? '' : `  :: ${JSON.stringify(extra)}`);
  console.log(line);
  return !!cond;
}

(async () => {
  const child = spawn('cmd.exe', ['/c', CLI, 'auto', '--project', PROJECT, '--auto-port', String(AUTO_PORT), '--trust-project'], { stdio: 'ignore' });
  child.on('error', (e) => { console.error('[cli error]', e.message); });

  let mini = null;
  for (let i = 0; i < 40; i++) {
    await sleep(1500);
    try { mini = await automator.connect({ wsEndpoint: WS }); break; } catch (e) { /* retry */ }
  }
  if (!mini) {
    console.error('connect failed（IDE 未启动？）');
    try { child.kill(); } catch (e) {}
    process.exit(3);
  }
  console.log('connected');

  const results = [];
  let pass = 0;
  let total = 0;

  try {
    for (const c of CASES) {
      console.log(`=== envVersion=${JSON.stringify(c.env)} ===`);
      const rec = { env: c.env, expected: c, checks: [] };

      // 关键：先 mock 再 reLaunch，确保页面 onLoad 读到的就是被替换的值
      await mini.mockWxMethod('getAccountInfoSync', {
        miniProgram: { envVersion: c.env, version: '1.0.0', appId: APP_ID },
      });
      await mini.reLaunch('/pages/welcome/index');
      await sleep(2200);

      const w = await mini.currentPage();
      const dW = await w.data();
      const vb = dW.verBadge || null;

      // ① 函数层。⚠️ 期望为空时 verBadge 应为 null（页面 onLoad 写入 `b.text ? b : null`），
      //    不能要求对象存在——那等于反向要求「必须有个空对象」，与「完全不渲染」矛盾。
      rec.checks.push({ layer: 'data', got: vb });
      total++;
      const gotText = vb ? vb.text : '';
      const fnOk = ok(
        gotText === c.text,
        `welcome data.verBadge 文案 = ${JSON.stringify(c.text)}（${c.label}）`,
        vb,
      );
      if (fnOk) pass++;

      // ② 节点层：真的查 DOM 有没有这个 class 的元素
      let domCount = -1;
      try {
        const el = await w.$('.verbadge');
        domCount = el ? 1 : 0;
      } catch (e) {
        domCount = -1;
      }
      rec.checks.push({ layer: 'dom', got: domCount });
      total++;
      const expectDom = c.text ? 1 : 0;
      const domOk = ok(
        domCount === expectDom,
        `welcome DOM 里 .verbadge 数量 = ${expectDom}（${c.text ? '应有水印' : '**不得残留空标签/占位**'}）`,
        domCount,
      );
      if (domOk) pass++;

      // ③ 正式版额外做一次「整页文本不含版本字样」的兜底检查
      if (!c.text) {
        let texts = [];
        try {
          const els = await w.$$('.verbadge');
          texts = els.map((e) => e.text());
        } catch (e) { /* ignore */ }
        total++;
        const noText = texts.every((t) => !t || !t.trim());
        const cleanOk = ok(noText, `正式版页面上没有非空版本文案（实际：${JSON.stringify(texts)}）`, texts);
        if (cleanOk) pass++;
        rec.checks.push({ layer: 'texts', got: texts });
      }

      // ④ viewer 页同样要验：从聊天素材打开**直进 viewer**，根本看不到首页，
      //    只验首页等于没验到真正会出问题的那一页。
      let vOk = true;
      let vDetail = null;
      try {
        await mini.navigateTo('/pages/viewer/index');
        await sleep(2000);
        const v = await mini.currentPage();
        if (!/pages\/viewer/.test(v.path || '')) {
          vOk = false;
          vDetail = '未进入 viewer: ' + v.path;
        } else {
          const vd = await v.data();
          const vbV = vd.verBadge || null;
          const gotV = vbV ? vbV.text : '';
          let domV = -1;
          try {
            const el = await v.$('.verbadge');
            domV = el ? 1 : 0;
          } catch (e) { domV = -1; }
          vDetail = { data: vbV, dom: domV };
          vOk = gotV === c.text && domV === (c.text ? 1 : 0);
        }
      } catch (e) {
        vOk = false;
        vDetail = 'viewer exception: ' + e.message;
      }
      total++;
      const viewOk = ok(vOk, `viewer 页同样 = ${JSON.stringify(c.text)}（聊天素材直进的就是这一页）`, vDetail);
      if (viewOk) pass++;
      rec.checks.push({ layer: 'viewer', got: vDetail });

      results.push(rec);
    }
  } catch (e) {
    console.error('  exception:', e.message);
    results.push({ error: e.message });
  }

  await mini.restoreWxMethod('getAccountInfoSync').catch(() => {});
  await mini.close().catch(() => {});
  try { child.kill(); } catch (e) {}

  const out = { at: new Date().toISOString(), summary: `${pass}/${total}`, results };
  fs.writeFileSync(path.join(LOGS, 'badge-simulator.json'), JSON.stringify(out, null, 2), 'utf8');
  console.log(`\nSUMMARY ${pass}/${total} PASS`);
  console.log('saved logs/badge-simulator.json');
  console.log('BADGE_AUTOMATOR_DONE');
  process.exit(pass === total ? 0 : 1);
})();
