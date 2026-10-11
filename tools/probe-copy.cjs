// probe-copy.cjs — 单独验证「本地绝对路径 → USER_DATA_PATH」这一步
// 用途：T1.stp 验证跑挂时，先确定是**文件复制**坏了还是**导航**坏了。
//   症状两者同形（viewer 不出现），必须分开。
// 用法: node tools/probe-copy.cjs "C:\path\file.stp"
const { spawn } = require('child_process');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const automator = require(path.resolve(ROOT, 'mvp/tools/node_modules/miniprogram-automator'));
const CLI = 'C:\\Program Files (x86)\\Tencent\\微信web开发者工具\\cli.bat';
const PROJECT = path.resolve(ROOT, 'miniprogram');
const AUTO_PORT = Number(process.env.AUTO_PORT || 9424);
const WS = `ws://127.0.0.1:${AUTO_PORT}`;
const SRC = process.argv[2] || 'C:\\Users\\linxi\\Desktop\\T1.stp';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const child = spawn('cmd.exe', ['/c', CLI, 'auto', '--project', PROJECT, '--auto-port', String(AUTO_PORT), '--trust-project'], { stdio: 'ignore' });
  child.on('error', () => {});
  let mini = null;
  for (let i = 0; i < 40; i++) {
    await sleep(1500);
    try { mini = await automator.connect({ wsEndpoint: WS }); break; } catch (e) { /* retry */ }
  }
  if (!mini) { console.error('connect failed'); try { child.kill(); } catch (e) {} process.exit(3); }
  console.log('connected');

  const logs = [];
  mini.on('console', (m) => { try { logs.push('[console] ' + (m && m.args ? m.args.join(' ') : JSON.stringify(m))); } catch (e) {} });
  mini.on('exception', (e) => logs.push('[exception] ' + JSON.stringify(e)));

  try {
    await mini.reLaunch('/pages/welcome/index');
    await sleep(2500);
    let p = await mini.currentPage();
    for (let a = 0; a < 8; a++) {
      try { await p.callMethod('goTestPage'); break; } catch (e) { await sleep(3000); p = await mini.currentPage(); }
    }
    await sleep(1500);
    p = await mini.currentPage();
    console.log('page:', p.path);

    // 直接在页面上下文里调 file-intake 的复制函数，把每一步的成败都读出来
    const r = await p.callMethod('__probeCopyLocal', SRC);
    console.log('__probeCopyLocal =>');
    console.log(JSON.stringify(r, null, 2));

    const hist = await p.callMethod('__probeHistory');
    console.log('history head =>', JSON.stringify(hist).slice(0, 400));
  } catch (e) {
    console.error('FATAL:', e.message);
  }
  console.log('--- logs ---');
  logs.slice(-20).forEach((l) => console.log(l));
  await mini.disconnect();
  try { child.kill(); } catch (e) {}
})().catch((e) => { console.error('FATAL:', e.message); process.exit(3); });