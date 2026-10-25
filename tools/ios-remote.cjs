// ios-remote.cjs — iOS 真机自动化通路（Windows DevTools + 扫码真机调试）
//
// 为什么单独一个文件而不是给 test-page-automator.cjs 加 --remote：
//   真机链路有三个与模拟器**结构性不同**的点，混在一起会互相污染：
//     1) 必须先 remote() 扫码，脚本才会跑到手机上（模拟器没有这一步）；
//     2) 手机崩了 ws 就断，await 会**永久挂住**而不是 reject —— 模拟器上永远遇不到，
//        所以每个跨设备调用都必须套 withTimeout；
//     3) 崩溃后要「续跑」，进度必须记账（账本在 PC 侧 logs/，不依赖手机 storage）。
//   断言体从 test-page-automator.cjs 复用，账本粒度 = 一个测试项。
//
// 用法:
//   node tools/ios-remote.cjs probe                 # 连通性实验：扫码 → 读设备信息 → 截图
//   node tools/ios-remote.cjs test-page             # 测试页断言（逐项续跑）
//   node tools/ios-remote.cjs test-page --only=kernel-load,parse-step
//   node tools\ios-remote.cjs test-page --fresh      # 忽略账本，从头跑
//   node tools/ios-remote.cjs product                # 产品页真机取证（加载/测量/拾取/聊天冷启动）
//   node tools/ios-remote.cjs product --sim --fresh  # 模拟器 dry-run（不扫码、不跑聊天冷启动）
//   node tools/ios-remote.cjs product --only=load-step,pick-edge
//   其它：--port=9423  --keep-ledger --timeout=<ms>
//
// 退出码（刻意区分「失败」和「断线」，因为处置完全不同）：
//   0 = 全过   1 = 断言没过   2 = 断线/崩溃，需要重扫一次码续跑   3 = 环境未就绪
const { spawn, execSync, spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..');
const automator = require(path.resolve(ROOT, 'mvp/tools/node_modules/miniprogram-automator'));

const CLI = process.env.WX_CLI || 'C:\\Program Files (x86)\\Tencent\\微信web开发者工具\\cli.bat';
const PROJECT = path.resolve(ROOT, 'miniprogram');
const LOGS = path.resolve(ROOT, 'logs');
const LEDGER = path.join(LOGS, 'ios-remote-ledger.json');
// 产品页模式的账本/结果必须与测试页分开：代码指纹把本驱动算在内，
// 两套模式的 pass 生成条件不同，混一本账会让「pass 出自哪份代码」不可追溯。
const PRODUCT_LEDGER = path.join(LOGS, 'ios-remote-product-ledger.json');

const argv = process.argv.slice(2);
const flag = (n, d) => {
  const a = argv.find((x) => x.startsWith('--' + n));
  return a ? a.slice(n.length + 3) : d;
};
const has = (n) => argv.indexOf('--' + n) >= 0;

const PORT = Number(flag('port', process.env.AUTO_PORT || 9423));
const WS = `ws://127.0.0.1:${PORT}`;
const SCAN_TIMEOUT = Number(flag('timeout', 15 * 60 * 1000)); // 等人扫码，15 分钟

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 断线取证用的共享槽（E2）：main 写入，测试循环更新「最后一次有响应的时刻」。
let LINK = null;
function markLinkActivity() { if (LINK) LINK.lastActivityAt = new Date().toISOString(); }
// 每个测试项的进度文本变化轨迹。断线时它能回答「断之前主线程还收到过回执吗」。
const OUT_PROGRESS = [];

// iOS 上 wasm 慢 39×（AGENTS.md 约束 #11），60s 是模拟器超时；真机给足余量。
const TEST_TIMEOUT = Number(flag('test-timeout', 180000));

// 断线（手机崩 / 微信被杀）时 await 永不返回，只能靠超时把它变成可判定的错误。
function withTimeout(p, ms, label) {
  let timer;
  const hard = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new Error(`${label} 超时 ${Math.round(ms / 1000)}s（断线或卡死）`)), ms);
  });
  return Promise.race([Promise.resolve(p), hard]).finally(() => clearTimeout(timer));
}

// IDE 侧还有一道自己的响应超时（"timeout waiting for automator response"），
// SDK 管不了、也调不了。真机上 reLaunch 要连带 preload 1.8MB 的 pkg-cad，
// 偶发触发一次不代表失败 —— 重试即可。只用于幂等的读/导航操作。
const IDE_TIMEOUT = /timeout waiting for automator response|ETIMEDOUT/i;

// ⚠️ 第二类可重试错误：「page is not on top of page stack」。
// 来源：约束 #13 的兜底是**导航到 pkg-step 占位页**来激活分包（app.js
// 的 _warmupByNavigation → wx.navigateTo），而该 loading 页会自己 navigateBack。
// 在「压上去」到「弹回来」这个窗口里，对测试页调 page.data() 必然抛这句。
// 它是**已知的瞬态**，不是失败 —— 实测在 iOS 上把整轮跑打断了，而那次跑本来是好的。
// ⇒ 轮询必须容忍它，否则「自动化偶尔整轮挂掉」与「产品有问题」长得一模一样。
const PAGE_NOT_TOP = /page is not on top of page stack/i;

// ⚠️ 第三类信号：**桥接/连接没了**。这里的 `lost` 不是凑数 —— 它是本项目真实场景下
// 唯一会出现的那个词：真机大文件 import 那轮，IDE 本身活得好好的（ws 通着），
// 掉的只是 DevTools 到手机那一段，于是它把这件事当**普通 RPC 错误**回给在飞的调用，
// 原文 "Remote debug connection lost"。上一版的正则里没有 lost ⇒ 断线被判成
// 「断言没过」，退出码给 1（改代码）而实际该给 2（重扫一次码续跑）—— 处置方向正好相反。
// `closed` 覆盖 SDK 自己在 socket 断开时 reject 的那句
// "Connection closed, check if wechat web devTools is still running"。
const LINK_LOST = /超时|断线|卡死|closed|lost|ECONN|disconnect/i;

async function withRetry(make, ms, label, tries = 3) {
  let last;
  for (let i = 1; i <= tries; i++) {
    try {
      return await withTimeout(make(), ms, label);
    } catch (e) {
      last = e;
      const m = (e && e.message) || String(e);
      const retryable = IDE_TIMEOUT.test(m) || PAGE_NOT_TOP.test(m);
      if (!retryable || i === tries) throw e;
      console.warn(`  ↻ ${label} 触发${PAGE_NOT_TOP.test(m) ? '「页面不在栈顶」（分包激活导航窗口期）' : ' IDE 响应超时'}，重试 ${i}/${tries - 1}`);
      await sleep(1000);
    }
  }
  throw last;
}

function envReady() {
  if (!fs.existsSync(CLI)) {
    console.error(`找不到 DevTools CLI: ${CLI}`);
    console.error('装 DevTools，或用 --cli/环境变量 WX_CLI 指定路径。');
    process.exit(3);
  }
  if (!fs.existsSync(PROJECT)) {
    console.error('找不到 miniprogram 目录');
    process.exit(3);
  }
}

// ---- 代码指纹：账本必须知道「这份 pass 是哪份代码跑出来的」----
//
// 为什么需要：2026-10-07 22:39 实测 —— 我改了 evidence() 本身，账本仍记着
// status:'pass' ⇒ 下一轮直接跳过 ⇒ 新代码一次都没被执行，读数却像「已验证」。
// 账本原本只记状态。**一个结论必须带着它的生成条件。**
//
// 为什么范围是窄的：只收「决定测试项做什么」与「结果怎么报」的文件。
// 把整个 miniprogram/ 都算进来的话，改一句无关 UI 的文案就会作废整份账本，
// 真机重跑（每次都要人扫码）会退化成「每改一行全部重来」—— 那等于没有账本。
const BUILD_FILES = [
  'miniprogram/pkg-dev/pages/test/index.js',        // 结果怎么报（fmtResult）
  'miniprogram/pkg-dev/worker-tests.js',        // 测试项做什么（注册表与实现）
  'miniprogram/core/bridge-factory.js',      // 桥就绪与分包兜底路径
  'miniprogram/core/worker-bridge.js',       // 测试项经它驱动内核
  // ↓ worker 独立分包的开关与门控（2026-10-25 加入）：
  //   app.json 的 workers.isSubpackage 决定 Worker 能否创建，
  //   core/worker-pkg.js 是预下载门控 —— 这两处任一改动都会改变真机行为，
  //   却不在 worker-bridge.js 里 ⇒ 必须单独纳入指纹，否则改了账本不作废。
  'miniprogram/app.json',
  'miniprogram/core/worker-pkg.js',
  'miniprogram/core/diag.js',                // 取证数据源
  'miniprogram/workers/parse-worker.js',     // 被测的解析实现
  'miniprogram/workers/lib/diag.js',         // 同上（worker 侧副本）
  'tools/ios-remote.cjs',                    // 驱动本身（怎么发起、怎么判）
];
let BUILD = 'unknown';
function codeFingerprint() {
  let h = 0x811c9dc5;
  for (const rel of BUILD_FILES) {
    let s = '';
    try { s = fs.readFileSync(path.join(ROOT, rel), 'utf8'); } catch (e) { continue; }
    for (let i = 0; i < rel.length; i++) { h ^= rel.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  }
  return 'fnv1a-' + (h >>> 0).toString(16);
}

// ---- 账本：崩溃后续跑的唯一依据。放 PC 侧而不是手机侧 ——
// 手机 storage 负责「崩在哪个阶段」（取证），账本负责「哪些测试项已 PASS」（进度）。两件事，别混。
function loadLedger(file) {
  if (!file) file = LEDGER;
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (j && j.port === PORT && j.done) return j;
  } catch (e) { /* 无账本或读不了 → 从头跑 */ }
  return { at: new Date().toISOString(), port: PORT, device: null, done: {}, build: codeFingerprint() };
}
function saveLedger(l, file) {
  if (!file) file = LEDGER;
  try {
    fs.mkdirSync(LOGS, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(l, null, 2), 'utf8');
  } catch (e) {
    console.error('[ledger] 写失败:', e.message);
  }
}

// ---- 实例唯一性：这套流程的头号故障源 ----
//
// 「脚本起 IDE → 你在那个窗口点真机调试 → 扫码」隐含**一一对应**。但实测不成立：
// 上一轮结束时 child.kill() 只杀了 cmd.exe 包装进程，IDE 本身活着；下一轮 CLI 又起了
// 新实例。结果用户点的是旧窗口、扫码发到旧实例的桥接，而脚本连的是新实例的端口 ——
// iPhone 显示「已连接」，脚本收不到事件，干等到超时。
// 这个症状和「扫码失败/网络不通」长得几乎一样，但根因完全不同，所以必须拦在前面。
// 用 PowerShell 探测而不是 net.createServer().listen()：
//   DevTools 的自动端口绑在 ::（IPv6 any），而 IPv4 的 127.0.0.1 在 Windows 上可以和
//   IPv6 监听者共存 —— 于是 listen(9423,'127.0.0.1') 会成功，把「被占用」误判成「空闲」。
//   守卫自己瞎了比没有守卫更糟。Get-NetTCPConnection 的 cmdlet/参数名不分系统语言。
// 返回 0 = 端口空闲。
// PowerShell 一律走 spawnSync + argv，不经 shell。
// 两个坑叠在一起：① execSync 在 Windows 上经 cmd.exe，命令里的**换行会被吃掉** ——
//   PowerShell 只收到第一行（一条合法空语句），静默退出 0，于是清理「成功」却什么都没删；
//   ② 一旦命令里有 `[DateTime]::FromMilliseconds` 这类 .NET Core 才有的 API，
//   Windows PowerShell 5.1（.NET Framework）会报 MethodNotFound。
// 守卫返回一个「看起来成功的假读数」，比没有守卫更糟 —— 这两条都是实测撞出来的。
function ps(script) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8', timeout: 20000 });
  if (r.status !== 0) throw new Error(String(r.stderr || '').split('\n').find((l) => l.trim()) || `exit ${r.status}`);
  return String(r.stdout || '');
}

const DEVTOOLS_RE = 'wechat|devtools|微信';

function portOwnerPid(port) {
  try {
    const out = ps(`(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`);
    const n = parseInt(out.trim(), 10);
    return Number.isFinite(n) ? n : 0;
  } catch (e) {
    return 0;
  }
}

// 只清理由本轮启动的实例，绝不碰用户自己开的 DevTools。
// 不能只杀端口主人：DevTools 是多进程，杀掉监听者后子进程与窗口都还活着 ——
// 「端口空闲但旧窗口还在」仍会让用户点错窗口，正是本故障源的核心。
// 所以按**启动时间**划界：本轮 t0 之后才起来的 DevTools 进程，一律是本轮产物。
function cleanupOwnedIde(sinceMs) {
  try {
    const script = `$s=[DateTimeOffset]::FromUnixTimeMilliseconds(${sinceMs}).LocalDateTime; ` +
      `Get-Process | Where-Object { $_.StartTime -gt $s -and $_.ProcessName -match '${DEVTOOLS_RE}' } | ` +
      `ForEach-Object { $_.Kill(); $_.Id }`;
    const killed = ps(script).split(/\s+/).filter(Boolean);
    console.log(`已清理本轮启动的 DevTools 进程 ${killed.length} 个`);
  } catch (e) {
    console.warn('⚠ 清理本轮 DevTools 实例失败（可能已自行退出）:', e.message);
  }
}

// 预检要同时看两样，缺一不可：
//   ① 端口占用 —— 上一轮的 IDE 还活着并握着自动端口
//   ② 带窗口的 DevTools 进程 —— **端口空但旧窗口还在**同样会让用户点错，
//      而这恰恰是实测撞到的那一类（26 个残留进程，端口却是空的）
// 两者都只报不杀：用户自己开的 DevTools 不该被脚本关掉。
function preflightCleanIde() {
  const owner = portOwnerPid(PORT);
  let titled = [];
  try {
    titled = ps(`Get-Process | Where-Object { $_.MainWindowTitle -ne '' -and $_.ProcessName -match '${DEVTOOLS_RE}' } | ForEach-Object { $_.Id }`)
      .split(/\s+/).filter(Boolean);
  } catch (e) { /* 探测失败不拦人，交给后面的 connectIde 报错 */ }

  if (!owner && !titled.length) return;

  console.error('✗ 检测到上一轮残留的 DevTools：' + (owner ? `端口 ${PORT} 被 PID ${owner} 占用` : '端口空闲') +
    (titled.length ? `，且有带窗口的实例 PID ${titled.join(',')}` : '，无窗口'));
  console.error('  症状很有迷惑性：iPhone 会显示「已连接」，但那连接发给了**别的实例**，');
  console.error('  脚本这边永远收不到连接事件，一直等到超时 —— 看起来像「扫码失败」，根因完全不同。');
  console.error('  处置：关掉**所有**微信开发者工具窗口，然后重跑同一条命令。');
  process.exit(3);
}

async function connectIde() {
  console.log(`启动 DevTools（auto-port ${PORT}）…`);
  const child = spawn('cmd.exe', ['/c', CLI, 'auto', '--project', PROJECT, '--auto-port', String(PORT), '--trust-project'], { stdio: 'ignore' });
  child.on('error', (e) => console.error('[cli error]', e.message));
  let mini = null;
  for (let i = 0; i < 40; i++) {
    await sleep(1500);
    try { mini = await automator.connect({ wsEndpoint: WS }); break; } catch (e) { /* retry */ }
  }
  if (!mini) {
    console.error('connect failed（IDE 未就绪？）');
    try { child.kill(); } catch (e) {}
    process.exit(3);
  }
  return { mini, child };
}

// 扫码这一步无法自动化：全流程唯一必须人参与的交互。
//
// 为什么不用轮询 systemInfo().platform === 'ios' 来判定「连上真机了」：
//   DevTools 模拟器**可以选 iPhone 机型**，此时 platform 同样返回 'ios' ——
//   那个判据恒成立，模拟器上也是绿的。真/假的唯一可靠信号是
//   Tool.onRemoteDebugConnected 事件（只在真机调试桥接建立时触发）。
//   事件是**一次性**的，所以必须先注册再请用户操作，否则抢不到。
async function attachRemote(mini) {
  const connected = new Promise((resolve) => {
    mini.connection.once('Tool.onRemoteDebugConnected', () => setTimeout(resolve, 1500));
  });

  console.log('');
  console.log('════════════════════════════════════════════════════');
  console.log('  请在刚才弹出的 DevTools 窗口里点工具栏【真机调试】');
  console.log('  → 用 iPhone 上的微信扫它弹出的二维码');
  console.log('    （该账号需已被加为本小程序的体验成员/开发者）');
  console.log('  → PC 与 iPhone 需在同一 Wi-Fi');
  console.log('  ⚠ iOS 首次会弹「微信想要加入本地网络」——必须允许，否则连不上');
  console.log('');
  console.log('  我在监听连接事件，看到之后会自动继续，不用再操作。');
  console.log('════════════════════════════════════════════════════');
  console.log('');

  try {
    await withTimeout(connected, SCAN_TIMEOUT, '等待真机连接');
    console.log('✓ 真机已连接');
  } catch (e) {
    console.error('✗ ' + e.message);
    console.error('  排查：① IDE 是否点的是【真机调试】而非【预览】；② iPhone 微信账号是否为体验成员；');
    console.error('        ③ PC 与 iPhone 是否同网；④ iOS「微信 → 设置 → 本地网络」是否已允许（首连必弹，不允许则一直连不上）；');
    console.error('        ⑤ 调试窗口被关掉后状态是「已结束」，需重新发起。');
    process.exit(3);
  }
}

// ---- 模式 1：连通性实验 ----
async function modeProbe(mini) {
  const out = { at: new Date().toISOString(), steps: [] };
  const info = await withTimeout(mini.systemInfo(), 30000, 'systemInfo');
  out.steps.push({ step: 'systemInfo', info });
  console.log('设备:', info.brand, info.model, '| platform:', info.platform, '| system:', info.system);
  console.log('SDK:', info.SDKVersion, '| 窗口:', info.windowWidth + 'x' + info.windowHeight, '| dpr:', info.pixelRatio);

  // platform 单独不可信：模拟器选 iPhone 机型时同样返回 'ios'。
  // 能拿到 Tool.onRemoteDebugConnected 才说明桥接到了真机（那是 attachRemote 的判据）。
  // 这里做第二道正向确认：真机的 model 串里带硬件标识符（iPhone14,4 这种形式）。
  // 注意它**不是**整串就是硬件 ID —— DevTools 给的是「机型名<硬件标识符>」，
  // 形如 iPhone 13 mini<iPhone14,4>。用 ^...$ 锚全会误判。
  const model = String(info.model || '');
  const hw = /(iPhone|iPad)\d+,\d+/.test(model);
  const suspicious = info.platform !== 'ios' || !hw;
  out.steps.push({ step: 'device-guard', model, hardwareId: hw, suspicious });
  if (suspicious) {
    console.warn('⚠ model 不是 iOS 硬件标识符格式（期望 iPhone14,3 这类），请以截图为准人工确认。');
  } else {
    console.log('✓ model 为 iOS 硬件标识符格式，与真机一致');
  }

  const shot = path.join(LOGS, 'ios-remote-probe.png');
  fs.mkdirSync(LOGS, { recursive: true });
  await withTimeout(mini.screenshot({ path: shot }), 30000, 'screenshot');
  out.steps.push({ step: 'screenshot', path: shot });
  console.log('截图已落盘（真机判定的最终证据，请肉眼确认）:', shot);

  out.ok = !suspicious && fs.existsSync(shot);
  console.log(out.ok ? 'PROBE_PASS' : 'PROBE_FAIL');
  return out;
}

// ---- 模式 2：测试页断言（逐项续跑）----
const DEFAULT_SUITE = ['kernel-load', 'parse-step', 'evidence'];

async function waitTest(page, id, timeoutMs) {
  const t0 = Date.now();
  let notTopSeen = 0;
  let lastSummary = null;
  const progressTicks = [];
  for (;;) {
    // 「页面不在栈顶」由循环自己吞掉，而不是交给 withRetry 重试三次：
    // 分包激活的导航窗口长度不受我们控制（loading 页要等 wasm 起来才 navigateBack），
    // 而这个循环本来就有 timeoutMs 的总预算 —— 窗口内轮询几次、窗口过后自然恢复，
    // 比「猜一个够大的重试次数」可靠。
    let d = null;
    try {
      d = await withRetry(() => page.data(), 20000, `page.data(${id})`);
    } catch (e) {
      if (!PAGE_NOT_TOP.test((e && e.message) || String(e))) throw e;
      notTopSeen++;
      if (notTopSeen === 1) console.warn(`  ↻ ${id} 运行期间页面被分包激活导航顶掉了，继续等（这是已知瞬态，不是失败）`);
      if (Date.now() - t0 > timeoutMs) return { id, status: 'timeout', why: 'page-not-on-top' };
      await sleep(1000);
      continue;
    }
    const t = (d.tests || []).filter((x) => x.id === id)[0];
    // 进度文本的变化 = 主线程真的收到了 Worker 的阶段回执。
    // 为什么要在意：§1.21.6 的心跳 maxGap=201ms 是在 bench（getVolume）期间测的，
    // **不是**在 importStep 期间。而「25s 预算本该触发却没触发」（§1.21.3/§1.25）
    // 与「import 进场后再无任何记录」都指向同一个可能：**import 期间主线程是冻住的** ——
    // 那正是代码注释里写着的 H6（iOS Worker 非真并行）。本页的轮询能顺带把它测出来：
    // 文本一直不变 ⇒ 主线程没收到回执（冻住）；变 ⇒ 主线程活着。
    if (t && t.status === 'running' && t.summary !== lastSummary) {
      lastSummary = t.summary;
      progressTicks.push({ atMs: Date.now() - t0, summary: t.summary });
      console.log(`  · [${((Date.now() - t0) / 1000).toFixed(1)}s] ${t.summary}`);
    }
    if (t && t.status && t.status !== 'running') {
      if (progressTicks.length) OUT_PROGRESS.push({ id, ticks: progressTicks });
      return t;
    }
    if (Date.now() - t0 > timeoutMs) return t || { id, status: 'timeout' };
    await sleep(1000);
  }
}

async function startTestFromButton(page, id) {
  const button = await withTimeout(page.$(`button[data-id="${id}"]`), 20000, `findTest(${id})`);
  if (!button) throw new Error(`测试按钮不存在: ${id}`);
  await withTimeout(button.tap(), 30000, `tapTest(${id})`);
}

async function modeTestPage(mini) {
  const ledger = has('fresh') ? { at: new Date().toISOString(), port: PORT, device: null, done: {}, build: codeFingerprint() } : loadLedger();
  // 指纹在每次运行开始时取一次：同一轮里代码不会变，取多次只会引入「读到一半被改」的歧义。
  BUILD = ledger.build || 'unknown';
  const only = flag('only', '');
  const suite = only ? only.split(',').map((s) => s.trim()).filter(Boolean) : DEFAULT_SUITE;

  const out = { at: new Date().toISOString(), suite, steps: [], skipped: [], done: [] };

  // 真机可能携带聊天入口参数，reLaunch welcome 后被 App.onShow 转去 viewer；
  // 直接进入测试页，仍由页面 onLoad 的 isDebug() 守卫开发态访问。
  await withRetry(() => mini.reLaunch('/pkg-dev/pages/test/index'), 60000, 'reLaunch(test)');
  await sleep(2500);
  const page = await withRetry(() => mini.currentPage(), 20000, 'currentPage');
  console.log('当前页面:', page.path);
  if (!/pages\/test/.test(page.path || '')) throw new Error('未进入测试页: ' + page.path);

  const d0 = await withRetry(() => page.data(), 20000, 'page.data');
  const blocked = d0.blocked;
  const envText = d0.envText;
  out.steps.push({ step: 'enter', blocked, envText, testIds: (d0.tests || []).map((t) => t.id) });
  console.log('环境:', envText, '| blocked:', blocked, '| 可用测试项:', (d0.tests || []).length);
  if (blocked !== false) {
    console.error('✗ 测试页被判定为非开发环境（blocked=' + blocked + '），isDebug() 没放行');
    out.ok = false;
    return out;
  }
  const known = (d0.tests || []).map((t) => t.id);
  const missing = suite.filter((id) => known.indexOf(id) < 0);
  if (missing.length) console.warn('⚠ 注册表里没有：' + missing.join(', ') + '（将跳过）');

  for (const id of suite) {
    if (known.indexOf(id) < 0) { out.skipped.push({ id, why: 'not-registered' }); continue; }
    const prev = ledger.done[id];
    // 续跑判据：账本里这一项已是 pass **且出自同一份代码**才跳过。
    // fail/timeout 一律重跑 —— 崩在它后面 ≠ 它没过，重跑才是有信息量的动作。
    //
    // ⚠️ 为什么要比对代码指纹（2026-10-07 22:39 实测踩到）：我改了 evidence() 本身，
    // 账本仍记着 status:'pass' ⇒ 下一轮直接跳过 ⇒ **新代码一次都没被执行**，
    // 而读数看上去是「已验证」。账本原本只记状态、不记这份状态由哪份代码产生。
    // 与「测试路径 ≡ 生产路径」「跨会话比数字要找没被改动碰过的内对照」同源：
    // **一个结论必须带着它的生成条件，否则换个条件它就不再成立、却仍被当成成立。**
    // 取指纹的文件范围是**窄的**（只含决定「测试项做什么」与「结果怎么报」的那些）：
    // 改无关的 UI 不该作废整份账本 —— 那会让真机重跑变成每次都要全部重来。
    // ⚠️ `prev.build !== BUILD` 故意**不**写成「undefined 时不算过期」：
    //   没有 build 戳的旧条目恰恰是**最不可信**的（它可能出自修复前的实现），
    //   若判它有效就会照常跳过 —— 那正是本条要修的那个 bug 自己。
    const stale = prev && prev.build !== BUILD;
    if (prev && prev.status === 'pass' && !stale && !has('keep-ledger')) {
      out.skipped.push({ id, why: 'already-pass', prev: prev.at });
      console.log(`⏭ ${id} —— 账本已 pass，跳过（--fresh 可强制重跑）`);
      continue;
    }
    if (stale) console.log(`↻ ${id} —— 账本的 pass 来自另一份代码（build ${prev.build} ≠ ${BUILD}），重跑`);
    console.log(`▶ ${id} …`);
    const t0 = Date.now();
    // 断线时要能回答「它是在哪一项、跑了多久之后死的」。**必须在发起之前**打点：
    // 事后补的时间点会被「跑完了才发现断了」污染，读数看着自洽却答不了问题。
    if (LINK) { LINK.inFlightTest = id; LINK.inFlightTestStartedAt = new Date().toISOString(); }
    try {
      await withTimeout(startTestFromButton(page, id), 30000, `runTest(${id})`);
    } catch (e) {
      // 同理：分包激活导航期间对测试页 callMethod 也会抛「不在栈顶」。
      // 此时测试项**很可能已经在页面里跑着了**（副作用已发生），所以绝不能重跑——
      // 重跑会跑第二遍，而判据会被两次执行的结果污染。只能继续轮询它的结果。
      if (!PAGE_NOT_TOP.test((e && e.message) || String(e))) throw e;
      console.warn(`  ↻ runTest(${id}) 撞上分包激活导航；测试项应已在页面内运行，继续等结果（不重跑）`);
    }
    const t = await waitTest(page, id, TEST_TIMEOUT);
    markLinkActivity(); // 断线时最后一条「有响应」的时刻，用来把死亡区间收窄
    if (LINK && LINK.inFlightTest === id) { LINK.inFlightTest = null; LINK.inFlightTestStartedAt = null; }
    const rec = { id, status: t.status, summary: t.summary, ms: Date.now() - t0, at: new Date().toISOString(), build: BUILD };
    out.done.push(rec);
    ledger.done[id] = rec; // 每项立刻记账 —— 崩了也不丢前面的进度
    ledger.device = envText;
    saveLedger(ledger);
    console.log(`  ${id}: ${t.status} | ${t.summary || ''} (${rec.ms} ms)`);
  }

  // 取证永远最后跑：它读的是「本次运行的未完成标记 + stage 轨迹」，崩了才有内容
  if (known.indexOf('evidence') >= 0 && suite.indexOf('evidence') < 0) {
    console.log('▶ evidence（取证）…');
    if (LINK) { LINK.inFlightTest = 'evidence'; LINK.inFlightTestStartedAt = new Date().toISOString(); }
    try {
      await withTimeout(startTestFromButton(page, 'evidence'), 30000, 'runTest(evidence)');
    } catch (e) {
      if (!PAGE_NOT_TOP.test((e && e.message) || String(e))) throw e;
      console.warn('  ↻ runTest(evidence) 撞上分包激活导航，继续等结果');
    }
    const t = await waitTest(page, 'evidence', 60000);
    out.done.push({ id: 'evidence', status: t.status, summary: t.summary, at: new Date().toISOString() });
    console.log('  evidence:', t.status, '|', t.summary);
  }

  out.ok = out.done.length > 0 && out.done.every((r) => r.status === 'pass');
  return out;
}

// ---- 产品页真机取证 ----
// 与 modeTestPage 共用扫码连接、withTimeout/withRetry、断线取证，但：
// ① 独立账本/结果文件（PRODUCT_LEDGER / ios-remote-product.json）；
// ② 每项独立记账，断线记 interrupted 再上抛（退出码 2），断言失败记 fail 继续（退出码 1）；
// ③ --sim 供模拟器 dry-run（跳过扫码、设备守卫、截图；chat-coldstart 剔除并记 skipped）。

const SELF_TIMEOUT = / 超时 \d+s（断线或卡死）$/;
const PRODUCT_SUITE = ['load-step', 'load-fail', 'measure-clear', 'pick-edge', 'pick-latency', 'chat-coldstart'];

function productAssert(cond, msg) { if (!cond) throw new Error('[product] ' + msg); }
function productLinkLost() { if (LINK && LINK.disconnectedAt) throw new Error('远程调试连接已断线'); }

async function pCall(fn, ms, label, tries) {
  if (!tries) tries = 3;
  let last;
  for (let i = 1; i <= tries; i++) {
    productLinkLost();
    try { return await withTimeout(fn(), ms, label); }
    catch (e) {
      last = e;
      const m = (e && e.message) || String(e);
      productLinkLost();
      const retryable = IDE_TIMEOUT.test(m) || PAGE_NOT_TOP.test(m) || SELF_TIMEOUT.test(m) || /not exists/i.test(m);
      if (!retryable || i === tries) throw e;
      await sleep(1000);
    }
  }
  throw last;
}

async function pOpenTestPage(mini) {
  await withRetry(() => mini.reLaunch('/pkg-dev/pages/test/index'), 60000, 'reLaunch(test)');
  await sleep(2500);
  const page = await withRetry(() => mini.currentPage(), 20000, 'currentPage');
  if (!/pages\/test/.test(page.path || '')) throw new Error('[product] 未进入测试页: ' + page.path);
  const d0 = await withRetry(() => page.data(), 20000, 'page.data');
  if (d0.blocked !== false) throw new Error('[product] 测试页被判定为非开发环境(blocked=' + d0.blocked + ')');
  return page;
}

async function pOpenSample(page, key) {
  let last;
  for (let i = 0; i < 8; i++) {
    productLinkLost();
    try { await withTimeout(page.callMethod('onLoadSample', { currentTarget: { dataset: { key } } }), 30000, 'onLoadSample(' + key + ')'); return; }
    catch (e) { const m = (e && e.message) || String(e); if (!/not exists/i.test(m)) throw e; await sleep(1000); last = e; }
  }
  throw last;
}

async function pWaitViewer(mini, loops) {
  if (!loops) loops = 80;
  for (let i = 0; i < loops; i++) {
    productLinkLost();
    let page;
    try { page = await withTimeout(mini.currentPage(), 20000, 'currentPage'); }
    catch (e) {
      const m = (e && e.message) || String(e);
      if (IDE_TIMEOUT.test(m) || PAGE_NOT_TOP.test(m) || SELF_TIMEOUT.test(m)) { await sleep(1500); continue; }
      throw e;
    }
    if (/pages\/viewer/.test(page.path || '')) {
      let d;
      try { d = await withTimeout(page.data(), 20000, 'page.data'); }
      catch (e) {
        const m = (e && e.message) || String(e);
        if (IDE_TIMEOUT.test(m) || PAGE_NOT_TOP.test(m) || SELF_TIMEOUT.test(m)) { await sleep(1500); continue; }
        throw e;
      }
      if (d.ready || d.error) return page;
    }
    await sleep(1500);
  }
  throw new Error('[product] viewer 未就绪（' + Math.round(loops * 1.5) + 's 内未到达 ready/error 态）');
}

async function pInjectAndOpen(page) {
  // 完全无效的 STEP 内容：纯 ASCII，bytesToText 必产出非空文本，
  // 但不是合法 STEP 语法 → 失败来自 OCCT 导入阶段（不是 readFile/decode）
  const raw = Buffer.from('NOT_A_VALID_STEP_FILE ' .repeat(50), 'utf8');
  const name = 'bad-' + Date.now() + '.step';
  const b64 = raw.toString('base64');
  const CHUNK = 256 * 1024;
  const chunks = [];
  for (let i = 0; i < b64.length; i += CHUNK) chunks.push(b64.slice(i, i + CHUNK));
  await pCall(() => page.callMethod('__injectBegin', { name, chunks: chunks.length, b64Len: b64.length, expectBytes: raw.length }), 30000, '__injectBegin');
  for (let i = 0; i < chunks.length; i++) {
    const r = await pCall(() => page.callMethod('__injectChunk', { i, data: chunks[i] }), 30000, '__injectChunk_' + i);
    if (!r || !r.ok) throw new Error('[product] __injectChunk ' + i + ' 返回 !ok');
  }
  const fin = await pCall(() => page.callMethod('__injectFinish'), 30000, '__injectFinish');
  if (!fin || !fin.ok) throw new Error('[product] __injectFinish 返回 !ok');
  await pCall(() => page.callMethod('__openInjected'), 30000, '__openInjected');
}

function gridPoints(W, H) {
  const cx = Math.round(W / 2), cy = Math.round(H / 2);
  const pts = [{ x: cx, y: cy }];
  for (const dx of [-1, 1]) for (const dy of [-1, 1]) pts.push({ x: cx + Math.round(W / 6 * dx), y: cy + Math.round(H / 6 * dy) });
  for (const dx of [-1, 0, 1]) for (const dy of [-1, 0, 1]) { if (dx === 0 && dy === 0) continue; pts.push({ x: cx + Math.round(W / 3 * dx), y: cy + Math.round(H / 3 * dy) }); }
  return pts;
}

async function pTapScan(vp, methodName, infoField) {
  const d = await pCall(() => vp.data(), 20000, 'page.data');
  const cw = d.canvasW || 375, ch = d.canvasH || 667;
  const pts = gridPoints(cw, ch);
  for (const p of pts) {
    productLinkLost();
    try { await withTimeout(vp.callMethod(methodName, p.x, p.y), 30000, methodName); }
    catch (e) {
      const m = (e && e.message) || String(e);
      if (/not exists/i.test(m)) continue;
      if (IDE_TIMEOUT.test(m) || PAGE_NOT_TOP.test(m) || SELF_TIMEOUT.test(m)) { await sleep(1000); continue; }
      throw e;
    }
    const dd = await pCall(() => vp.data(), 20000, 'page.data');
    if (dd.hasPanel && (!infoField || dd[infoField])) return { x: p.x, y: p.y };
  }
  return null;
}

async function pEnsureSample(mini, key, expectKind) {
  try {
    const page = await withTimeout(mini.currentPage(), 20000, 'currentPage');
    if (/pages\/viewer/.test(page.path || '')) {
      const d = await withTimeout(page.data(), 20000, 'page.data');
      if (d.ready === true && !d.error && d.modelKind === expectKind) return page;
    }
  } catch (e) {}
  const tp = await pOpenTestPage(mini);
  await pOpenSample(tp, key);
  return await pWaitViewer(mini);
}

async function tLoadStep(mini) {
  const vp = await pEnsureSample(mini, 'box.step', 'occt');
  const d = await pCall(() => vp.data(), 20000, 'page.data');
  productAssert(d.ready === true, 'ready !== true');
  productAssert(!d.error, 'error 非空: ' + d.error);
  productAssert(d.triangleCount === 12, 'triangleCount !== 12 (got ' + d.triangleCount + ')');
  productAssert(d.edgeCount === 12, 'edgeCount !== 12 (got ' + d.edgeCount + ')');
  productAssert(d.sourceText === '示例模型', "sourceText !== '示例模型' (got " + d.sourceText + ')');
  let diag = {};
  try { diag = await pCall(() => vp.callMethod('__diag', '__diagExport'), 30000, '__diagExport'); } catch (e) {}
  return { load: { ready: true, triangleCount: d.triangleCount, edgeCount: d.edgeCount, sourceText: d.sourceText }, diag: { worker: diag.worker, stage: diag.stage, bridgeState: diag.bridgeState } };
}

async function tLoadFail(mini) {
  const tp = await pOpenTestPage(mini);
  await pInjectAndOpen(tp);
  const vp = await pWaitViewer(mini);
  const d = await pCall(() => vp.data(), 20000, 'page.data');
  productAssert(d.error, 'error 为空（应失败）');
  productAssert(d.ready === false, 'ready !== false (got ' + d.ready + ')');
  let diag = {};
  try { diag = await pCall(() => vp.callMethod('__diag', '__diagExport'), 30000, '__diagExport'); } catch (e) {}
  productAssert(diag.errorCategory, 'errorCategory 为空');
  return { fail: { error: String(d.error).slice(0, 200), ready: false, errorCategory: diag.errorCategory }, rawError: String(d.error).slice(0, 200) };
}

async function tMeasureClear(mini) {
  const rec = { kinds: [] };
  const vp = await pEnsureSample(mini, 'box.step', 'occt');
  // edge
  await pCall(() => vp.callMethod('applyMeasureKind', 'edge'), 30000, 'applyMeasureKind(edge)');
  const pe = await pCall(() => vp.callMethod('__diag', '__pickModePickAtEdge', 0, 0.5), 60000, '__pickModePickAtEdge');
  productAssert(pe.picked != null, 'edge pick 未命中' + (pe.err ? ' (' + pe.err + ')' : ''));
  await pCall(() => vp.callMethod('tapEdge', pe.x, pe.y), 30000, 'tapEdge');
  let de = await pCall(() => vp.data(), 20000, 'page.data');
  productAssert(de.hasPanel && de.edgeInfo, 'edge 面板未触发');
  await pCall(() => vp.callMethod('clearPanel'), 30000, 'clearPanel(edge)');
  de = await pCall(() => vp.data(), 20000, 'page.data');
  productAssert(!de.hasPanel && !de.edgeInfo, 'edge 面板未清除');
  rec.kinds.push('edge');
  // face
  await pCall(() => vp.callMethod('applyMeasureKind', 'face'), 30000, 'applyMeasureKind(face)');
  const pf = await pTapScan(vp, 'tapFace', 'faceInfo');
  productAssert(pf, 'face 扫描未命中');
  await pCall(() => vp.callMethod('clearPanel'), 30000, 'clearPanel(face)');
  let df = await pCall(() => vp.data(), 20000, 'page.data');
  productAssert(!df.hasPanel && !df.faceInfo, 'face 面板未清除');
  rec.kinds.push('face');
  // distance
  await pCall(() => vp.callMethod('applyMeasureKind', 'distance'), 30000, 'applyMeasureKind(distance)');
  const dt = await pCall(() => vp.callMethod('__diag', '__distanceTapTest'), 60000, '__distanceTapTest');
  productAssert(dt.info, 'distance 未命中');
  await pCall(() => vp.callMethod('clearPanel'), 30000, 'clearPanel(distance)');
  let dd = await pCall(() => vp.data(), 20000, 'page.data');
  productAssert(!dd.hasPanel && !dd.distanceInfo, 'distance 面板未清除');
  rec.kinds.push('distance');
  // line (DXF)
  const vl = await pEnsureSample(mini, 'plan.dxf', 'dxf');
  const pl = await pTapScan(vl, 'handleTap', 'lineInfo');
  productAssert(pl, 'line 扫描未命中');
  await pCall(() => vl.callMethod('clearPanel'), 30000, 'clearPanel(line)');
  let dl = await pCall(() => vl.data(), 20000, 'page.data');
  productAssert(!dl.hasPanel && !dl.lineInfo, 'line 面板未清除');
  rec.kinds.push('line');
  return rec;
}

async function tPickEdge(mini) {
  const vp = await pEnsureSample(mini, 'box.step', 'occt');
  await pCall(() => vp.callMethod('applyMeasureKind', 'edge'), 30000, 'applyMeasureKind(edge)');
  const pe = await pCall(() => vp.callMethod('__diag', '__pickModePickAtEdge', 0, 0.5), 60000, '__pickModePickAtEdge');
  productAssert(pe.picked != null, 'edge pick 未命中' + (pe.err ? ' (' + pe.err + ')' : ''));
  const firstPick = { pickMs: pe.pickMs, buildMs: pe.buildMs, picked: pe.picked };
  await pCall(() => vp.callMethod('tapEdge', pe.x, pe.y), 30000, 'tapEdge');
  const d = await pCall(() => vp.data(), 20000, 'page.data');
  productAssert(d.edgeInfo, 'edgeInfo 为空');
  // refreshMeasurement 把 indexText/lengthText 放在 edgeInfo 对象内部，页面数据没有顶层同名字段
  productAssert(d.edgeInfo.indexText, 'indexText 为空');
  productAssert(d.edgeInfo.lengthText, 'lengthText 为空');
  return { firstPick, panel: { edgeInfo: d.edgeInfo, indexText: d.edgeInfo.indexText, lengthText: d.edgeInfo.lengthText } };
}

async function tPickLatency(mini) {
  const vp = await pEnsureSample(mini, 'box.step', 'occt');
  const r = await pCall(() => vp.callMethod('__diag', '__pickAll'), 120000, '__pickAll');
  productAssert(r.items && r.items.length === 12, 'items.length !== 12 (got ' + (r.items ? r.items.length : 'null') + ')');
  const allExact = r.items.every((it) => it.exact);
  productAssert(allExact, 'not all 12 picks exact');
  return {
    pick: { edgeCount: r.edgeCount, totalMs: r.totalMs, maxMs: r.maxMs, avgMs: r.avgMs, exact: '12/12' },
    seg75k: { executed: false, why: '真机无 7.5 万线段夹具; PC/JIT 基准见 tools/pick-node-test.mjs' }
  };
}

async function tChatColdstart(mini) {
  const budget = Number(flag('chat-timeout', 600000));
  console.log('\n╔══════════════════════════════════════════════════════════╗');
  console.log('║  chat-coldstart：需要你在 iPhone 上操作                ║');
  console.log('║  1) 上滑退出当前小程序                                  ║');
  console.log('║  2) 打开微信聊天，找到对方发来的 STEP 文件              ║');
  console.log('║    （建议先用电脑微信把 box.step 发到「文件传输助手」） ║');
  console.log('║  3) 点击该文件 → 微信会拉起小程序                        ║');
  console.log('║  脚本会自动检测 viewer 出现并断言 scene=1173            ║');
  console.log('╚══════════════════════════════════════════════════════════╝\n');
  const t0 = Date.now();
  for (;;) {
    productLinkLost();
    if (Date.now() - t0 > budget) throw new Error('[product] chat-coldstart: ' + Math.round(budget / 1000) + 's 内未等到 viewer「聊天文件」态（未操作或未成功打开）');
    let page;
    try { page = await withTimeout(mini.currentPage(), 20000, 'currentPage'); }
    catch (e) {
      const m = (e && e.message) || String(e);
      if (IDE_TIMEOUT.test(m) || PAGE_NOT_TOP.test(m) || SELF_TIMEOUT.test(m)) { await sleep(1500); continue; }
      throw e;
    }
    if (/pages\/viewer/.test(page.path || '')) {
      let d;
      try { d = await withTimeout(page.data(), 20000, 'page.data'); }
      catch (e) {
        const m = (e && e.message) || String(e);
        if (IDE_TIMEOUT.test(m) || PAGE_NOT_TOP.test(m) || SELF_TIMEOUT.test(m)) { await sleep(1500); continue; }
        throw e;
      }
      if (d.ready && d.sourceText === '聊天文件') {
        const diag = await pCall(() => page.callMethod('__diag', '__diag'), 30000, '__diag(__diag)');
        productAssert(diag.scene === 1173, 'scene !== 1173 (got ' + diag.scene + ')');
        productAssert(diag.source === 'chat', "source !== 'chat' (got " + diag.source + ')');
        productAssert(diag.forward, 'forward 为空');
        productAssert(d.triangleCount > 0, 'triangleCount <= 0');
        if (diag.forward && diag.forward.name && /box/i.test(diag.forward.name)) {
          productAssert(d.triangleCount === 12, 'triangleCount !== 12 for box (got ' + d.triangleCount + ')');
        }
        return { chat: { scene: diag.scene, source: diag.source, forward: diag.forward, triangleCount: d.triangleCount, sourceText: d.sourceText } };
      }
    }
    await sleep(1500);
  }
}

const PRODUCT_TESTS = {
  'load-step': tLoadStep,
  'load-fail': tLoadFail,
  'measure-clear': tMeasureClear,
  'pick-edge': tPickEdge,
  'pick-latency': tPickLatency,
  'chat-coldstart': tChatColdstart
};

async function modeProduct(mini) {
  const sim = has('sim');
  const ledger = has('fresh')
    ? { at: new Date().toISOString(), port: PORT, device: null, done: {}, build: codeFingerprint() }
    : loadLedger(PRODUCT_LEDGER);
  BUILD = ledger.build || 'unknown';
  const only = flag('only', '');
  let suite = only ? only.split(',').map((s) => s.trim()).filter(Boolean) : PRODUCT_SUITE.slice();
  const out = { at: new Date().toISOString(), suite, sim, steps: [], skipped: [], done: [] };
  if (!sim) {
    const si = await withTimeout(mini.systemInfo(), 30000, 'systemInfo');
    const model = si.model || '';
    productAssert(/(iPhone|iPad)\d+,\d+/.test(model), '[product] 设备 model 不含 iPhone/iPad 硬件标识符: ' + model);
    ledger.device = model;
    const shot = path.join(LOGS, 'ios-remote-product.png');
    await withTimeout(mini.screenshot({ path: shot }), 30000, 'screenshot');
    out.device = { model, platform: si.platform, system: si.system, SDKVersion: si.SDKVersion };
  }
  if (sim && suite.indexOf('chat-coldstart') >= 0) {
    out.skipped.push({ id: 'chat-coldstart', why: 'sim 演练（需真机 + 真人从微信聊天打开）' });
    suite = suite.filter((s) => s !== 'chat-coldstart');
  }
  for (const id of suite) {
    if (!PRODUCT_TESTS[id]) { out.skipped.push({ id, why: 'unknown-test' }); continue; }
    const prev = ledger.done[id];
    const stale = prev && prev.build !== BUILD;
    if (prev && prev.status === 'pass' && !stale && !has('keep-ledger')) { out.skipped.push({ id, why: '已 pass（账本 ' + prev.at + '）' }); continue; }
    if (LINK) { LINK.inFlightTest = id; LINK.inFlightTestStartedAt = new Date().toISOString(); }
    const t0 = Date.now();
    let rec;
    try { rec = await PRODUCT_TESTS[id](mini); rec.status = 'pass'; }
    catch (e) {
      const m = (e && e.message) || String(e);
      rec = { status: 'fail', error: m };
      const isDisconnect = (LINK && LINK.disconnectedAt) || (LINK_LOST.test(m) && !SELF_TIMEOUT.test(m));
      if (isDisconnect) {
        rec.status = 'interrupted'; rec.id = id; rec.ms = Date.now() - t0; rec.at = new Date().toISOString(); rec.build = BUILD;
        ledger.done[id] = rec; saveLedger(ledger, PRODUCT_LEDGER); throw e;
      }
    }
    finally { if (LINK && LINK.inFlightTest === id) { LINK.inFlightTest = null; LINK.inFlightTestStartedAt = null; } }
    rec.id = id; rec.ms = Date.now() - t0; rec.at = new Date().toISOString(); rec.build = BUILD;
    out.done.push(rec); ledger.done[id] = rec; saveLedger(ledger, PRODUCT_LEDGER); markLinkActivity();
    console.log('  ' + id + ':', rec.status, '|', rec.ms + 'ms');
  }
  out.ok = out.done.length > 0 && out.done.every((r) => r.status === 'pass');
  return out;
}

// ---- 断线取证（E2）：必须在**两条**不同的断线路径上都能记下时刻 ----
//
// 上一轮这个数没拿到（`disconnectedAt` 一直是 null），读 SDK 源码才看清原因，
// 而且两条路径的机制完全不同 —— 这正是只做了一种就必然漏掉一种的原因：
//
//   A) 整个 IDE 掉了/被关 → ws 断开 → `transport` emit('close')。
//      但 **`Connection` 自己从不 emit close**：它在构造时只写了
//      `transport.on('close', onClose)`，而 onClose 仅把在飞的回调 reject 掉。
//      所以 `mini.connection.on('close', ...)` 是一个**永远不存在的监听器** ——
//      必须挂在 `mini.connection.transport` 上（Transport 才 emit）。
//
//   B) **IDE 还活着，只是它到手机的那段真机桥接掉了** —— 真机大文件那轮就是这个。
//      此时 ws 完好，transport 的 close **永远不会来**；DevTools 把这件事当作
//      一个普通 RPC 错误回给在飞的调用（Connection.onMessage 里
//      `o ? reject(Error(o.message))`），原文 "Remote debug connection lost"。
//      唯一的信号是「在飞的调用被 reject 了」⇒ 挂 send。
//
// 只挂 A 漏掉 B（本项目的真实场景），只靠 B 漏掉 A。故两条都写进同一个槽，
// 且只记第一次（断线后还会有一堆在飞的调用陆续 reject）。
function wireLink(mini, out) {
  const link = out.link;
  LINK = link;
  link.pushedEvents = [];

  const now = () => new Date().toISOString();
  const since = (a) => (a ? Date.now() - new Date(a).getTime() : null);

  const markDrop = (why) => {
    if (link.disconnectedAt) return; // 只记第一次
    link.disconnectedAt = now();
    link.disconnectedWhy = why;
    link.diedInTest = link.inFlightTest || null;
    link.diedAfterMs = since(link.inFlightTestStartedAt);
    link.lastActivityAgeMs = since(link.lastActivityAt);
    const bits = [why];
    if (link.diedInTest) bits.push(`当时正在跑「${link.diedInTest}」，已跑 ${(link.diedAfterMs / 1000).toFixed(1)}s`);
    if (link.lastActivityAgeMs != null) bits.push(`最后一次有响应在 ${(link.lastActivityAgeMs / 1000).toFixed(1)}s 之前`);
    console.error(`\n⚠ 断线（本机时刻 ${link.disconnectedAt}）：` + bits.join('；'));
    console.error('  → 重开 iPhone 上的微信，重扫一次码，再跑同一条命令即可从账本断点续跑。');
  };

  // A) socket 关闭：必须挂 transport，不能挂 connection（见上面的注释）
  try {
    mini.connection.transport.on('close', () => markDrop('ws-close（IDE 掉了）'));
  } catch (e) {
    console.warn('[link] 挂不上 transport.close：' + e.message);
  }

  // B) 桥接单独掉：唯一的信号是在飞调用被 reject。顺带在每次成功时盖「最后一次有响应」。
  //    ⚠️ 注意 lastActivityAt **不是**死亡时刻的上界 —— 测试页在长 import 期间仍在
  //    每秒轮询 page.data() 并成功返回（忙的是 Worker 线程，主线程是空的），
  //    所以它会被顶到断线前一秒左右。它的用途是「桥接一直有响应到多晚」，
  //    用来和「测试项已经跑了多久」对照，判断死前是否还有交互。
  const send = mini.connection.send.bind(mini.connection);
  mini.connection.send = function (method, params) {
    let p;
    try { p = send(method, params); } catch (e) { markDrop('send-throw: ' + method); throw e; }
    return Promise.resolve(p).then(
      (r) => { link.lastActivityAt = now(); return r; },
      (e) => {
        const message = (e && e.message) || String(e);
        if (LINK_LOST.test(message) || IDE_TIMEOUT.test(message)) markDrop('rpc-error: ' + message);
        throw e;
      }
    );
  };

  // 留证据：Connection 会把 DevTools push 的、**没有 id** 的消息按 method 名原样 emit。
  // 若将来查明「真机桥接掉线其实有正式通知」，名单里就会有它；现在不作判据，只记录。
  const KNOWN = new Set(['App.logAdded', 'App.bindingCalled', 'App.exceptionThrown', 'Tool.onRemoteDebugConnected']);
  const emit = mini.connection.emit.bind(mini.connection);
  mini.connection.emit = function (ev) {
    if (!KNOWN.has(ev) && link.pushedEvents.length < 20) link.pushedEvents.push(ev + ' @' + now());
    return emit.apply(mini.connection, arguments);
  };
}

// ---- 主流程 ----
(async () => {
  envReady();
  const mode = argv.find((x) => !x.startsWith('--')) || 'probe';
  console.log(`模式: ${mode} | 项目: ${PROJECT} | 端口: ${PORT}`);

  await preflightCleanIde();
  const startedAt = Date.now();
  const { mini, child } = await connectIde();
  const out = { mode, at: new Date().toISOString(), startedAt };
  let code = 0;

  // ── 断线时刻取证（E2）────────────────────────────────────────────
  // 为什么需要：现在只知道「进程没了」，**不知道它活了多久**。
  // 有了「断线的本机时刻」，配合设备侧持久化的「解析开始时刻」，
  // 就能算出**存活了多少秒才死** —— 2~3 次重复即可区分
  // 「稳定死在第 ~T 秒」（资源/时长上限，带一个可复现的数）与
  // 「随机死」（另有原因）。这个数此前根本不存在。
  // ⚠️ 记的是 **PC 侧**时刻，不是手机时刻：两者有时钟偏差，只能做差值不能对绝对时间。
  out.link = { connectedAt: null, disconnectedAt: null, lastActivityAt: null, inFlightTest: null, inFlightTestStartedAt: null };
  wireLink(mini, out);
  try {
    if (mode === 'product' && has('sim')) {
      console.log('[product --sim] 模拟器演练模式：跳过真机扫码、设备守卫与截图');
    } else {
      await attachRemote(mini);
      out.link.connectedAt = new Date().toISOString();
      markLinkActivity();
    }
    // 真机 console 里有大量**工具侧**噪音（每个文件 / 每次 postMessage 一条）：
    //   [FATAL] failed to parse metadata for ...   ← 真机调试的 sourcemap 上传没成
    //   [FATAL] sourcemap error [object Object]   ← 同上
    //   transfer is not supported in this version ← 桥接不支持 postMessage transferable
    //   wx.getSystemInfoSync is deprecated...      ← 基础库自身的弃用提示
    // 它们是刷屏级的（单次运行几十条），会把真正的产品错误埋掉。这里计数后折叠，
    // 保留条数作为证据 —— 「有噪音」是事实，「噪音淹没了错误」才是要防的事。
    const NOISE = /\[FATAL\] (failed to parse metadata for|sourcemap error)|getSystemInfoSync is deprecated|^transfer is not supported in this version$/;
    let noiseCount = 0;
    const noiseSamples = new Set();
    mini.on('console', (m) => {
      try {
        const line = (m && m.args ? m.args.join(' ') : String(m));
        if (NOISE.test(line)) {
          noiseCount++;
          if (noiseSamples.size < 5) noiseSamples.add(line.slice(0, 120));
          return;
        }
        console.log('  [console]', line.slice(0, 300));
      } catch (e) {}
    });
    mini.on('exception', (e) => { try { console.log('  [exception]', JSON.stringify(e).slice(0, 300)); } catch (e) {} });
    out.consoleNoise = { count: 0, samples: [] };

    // 保持屏幕常亮：息屏 → 小程序 onHide → iOS 挂起 WeChat 进程 → automator 的调用
    // 全部停住，脚本只能等到 withTimeout 超时。更实际的问题是本项目在 iOS 上解析大文件
    // 要几十秒~几分钟，息屏期间等于什么都不产出。交给用户手动改「自动锁定」是人工负担，
    // 这里直接用官方 API 消掉。（该 API 仅真机有效，正好是本脚本唯一的目标环境。）
    try {
      await withTimeout(mini.callWxMethod('setKeepScreenOn', { keepScreenOn: true }), 15000, 'setKeepScreenOn');
      console.log('✓ 已设置屏幕常亮（期间不必手动改系统「自动锁定」）');
      out.keepScreenOn = true;
    } catch (e) {
      console.warn('⚠ 设置常亮失败：' + e.message + ' —— 请手动把 iPhone 的自动锁定设为「永不」，否则息屏即断。');
      out.keepScreenOn = false;
    }

    const r = mode === 'probe' ? await modeProbe(mini)
      : mode === 'product' ? await modeProduct(mini)
      : await modeTestPage(mini);
    Object.assign(out, r);
    out.consoleNoise = { count: noiseCount, samples: [...noiseSamples] };
    if (noiseCount) console.log(`\n（已折叠 ${noiseCount} 条工具侧 console 噪音：sourcemap / metadata / 弃用提示）`);
    code = out.ok ? 0 : 1;
  } catch (e) {
    // 断线/崩：这是「需要重扫一次码」的信号，不是「测试没过」——退出码必须分开。
    // 注意 IDE 的响应超时是**英文**（timeout waiting for automator response），
    // 真机桥接掉线也是**英文**（Remote debug connection lost），
    // 只匹配中文「超时」会把两者都误判成「断言没过」，处置方向正好相反。
    const msg = (e && e.message) || String(e);
    out.ok = false;
    out.disconnected = LINK_LOST.test(msg) || IDE_TIMEOUT.test(msg);
    out.error = msg;
    console.error((out.disconnected ? '✗ 断线（大概率手机崩了）: ' : '✗ ') + msg);
    if (out.disconnected) {
      console.error('  → 重开 iPhone 上的微信，重扫一次码，再跑同一条命令即可从账本断点续跑。');
      code = 2;
    } else {
      code = 1;
    }
  }

  // uptimeMs 统一在这里算，而不是塞在某个事件回调里：
  // ① 上一轮它只挂在 close 回调上，于是「没 close」= 「连存活时长都没有」；
  // ② 现在断线时刻可能来自三条不同路径（transport.close / send reject / 走完没断），
  //    只有落盘前统一算才三种情况都有这个数。
  if (out.link) {
    const endAt = out.link.disconnectedAt || new Date().toISOString();
    out.link.uptimeMs = out.link.connectedAt ? new Date(endAt).getTime() - new Date(out.link.connectedAt).getTime() : null;
  }
  out.progressTicks = OUT_PROGRESS;
  try { fs.mkdirSync(LOGS, { recursive: true }); } catch (e) {}
  const name = mode === 'probe' ? 'ios-remote-probe.json'
    : mode === 'product' ? 'ios-remote-product.json'
    : 'ios-remote-test-page.json';
  fs.writeFileSync(path.join(LOGS, name), JSON.stringify(out, null, 2), 'utf8');
  console.log('saved logs/' + name);
  if (out.ok) console.log(mode === 'probe' ? 'PROBE_PASS' : mode === 'product' ? 'PRODUCT_PASS' : 'TEST_PAGE_PASS');
  else if (code === 1) console.log(mode === 'probe' ? 'PROBE_FAIL' : mode === 'product' ? 'PRODUCT_FAIL' : 'TEST_PAGE_FAIL');

  try { mini.disconnect(); } catch (e) {}
  try { child.kill(); } catch (e) {}
  // child.kill() 只杀 cmd.exe 包装，IDE 本身会活下来 → 下一轮就变成「有两个实例」，
  // 用户点到的窗口和脚本连的端口不是同一个，扫码静默发给错误的实例。必须按进程树收掉。
  cleanupOwnedIde(startedAt);
  process.exit(code);
})();
