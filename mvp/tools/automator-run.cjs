// automator-run.cjs — 自行 spawn CLI（走 cmd.exe，规避 automator 内部 spawn .bat 的 Windows 限制），
// 然后用 automator.connect 连接自动化 WebSocket，跑诊断。
const { spawn } = require('child_process');
const path = require('path');
const automator = require('miniprogram-automator');

const CLI = 'C:\\Program Files (x86)\\Tencent\\微信web开发者工具\\cli.bat';
const PROJECT = path.resolve(__dirname, '..', 'miniprogram');
const AUTO_PORT = Number(process.env.AUTO_PORT || 9420);
const WS = `ws://127.0.0.1:${AUTO_PORT}`;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

(async () => {
  console.log('spawning cli auto on port', AUTO_PORT);
  const child = spawn('cmd.exe', ['/c', CLI, 'auto', '--project', PROJECT, '--auto-port', String(AUTO_PORT), '--trust-project'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => process.stdout.write('[cli] ' + d.toString()));
  child.stderr.on('data', (d) => process.stderr.write('[cli!] ' + d.toString()));
  child.on('error', (e) => console.error('[cli spawn error]', e.message));
  child.on('exit', (c) => console.log('[cli exited]', c));

  // 轮询连接自动化端口
  let mini = null;
  for (let i = 0; i < 40; i++) {
    await sleep(1500);
    try {
      mini = await automator.connect({ wsEndpoint: WS });
      console.log('connected to automation at', WS, 'after', (i + 1) * 1.5, 's');
      break;
    } catch (e) {
      if (i % 5 === 0) console.log('  waiting...', e.message.slice(0, 80));
    }
  }
  if (!mini) {
    console.error('FAILED to connect to automation');
    process.exit(1);
  }

  await sleep(3000);
  let page = await mini.currentPage();
  console.log('current page:', page.path);

  // 诊断：进入测试页并逐步实例化
  try {
    await mini.navigateTo('/pkg-cad/pages/test/test');
    await sleep(2500);
    page = await mini.currentPage();
    console.log('navigated to:', page.path);
  } catch (e) {
    console.error('navigate failed:', e.message);
  }

  console.log('--- 方式1: 调用页面 start() 并读 data ---');
  try {
    await page.callMethod('start');
    await sleep(25000);
    const data = await page.data();
    console.log('statusText:', data.statusText);
    console.log('summary:', data.summary);
    console.log('rows:', JSON.stringify(data.rows, null, 2));
  } catch (e) {
    console.error('callMethod start failed:', e.message);
  }

  console.log('--- 方式2: 资源路径读取诊断 ---');
  try {
    const diag = await mini.evaluate(function () {
      var fs = wx.getFileSystemManager();
      var out = { env: wx.env && wx.env.USER_DATA_PATH };
      var paths = [
        'assets/_probe.txt',
        'assets/_probe.step.txt',
        'assets/golden.json',
        'assets/box.step',
        'assets/box.step.txt',
        'app.json',
        'probes-wasm/simd.wasm',
        'core/report.js',
        'assets/',
        'assets',
      ];
      for (var i = 0; i < paths.length; i++) {
        var p = paths[i];
        try {
          var r = fs.readFileSync(p, 'utf8');
          out[p] = 'OK len=' + (r && r.length);
        } catch (e) {
          out[p] = 'ERR ' + String((e && e.errMsg) || e).slice(0, 90);
        }
      }
      // stat 也试一下
      try {
        out['stat:pkg-cad/assets/box.step'] = JSON.stringify(fs.statSync('pkg-cad/assets/box.step').size);
      } catch (e) {
        out['stat:pkg-cad/assets/box.step'] = 'ERR ' + String((e && e.errMsg) || e).slice(0, 80);
      }
      return out;
    });
    console.log('DIAG:', JSON.stringify(diag, null, 2));
  } catch (e) {
    console.error('evaluate failed:', e.message);
  }

  await mini.disconnect();
  try { child.kill(); } catch (e) { /* ignore */ }
  console.log('DEBUG_DONE');
})().catch((e) => {
  console.error('FATAL:', e.message, e.stack);
  process.exit(1);
});
