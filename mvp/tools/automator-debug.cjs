// automator-debug.cjs — 连接微信开发者工具，自动运行 G2 测试并捕获详细错误
const automator = require('miniprogram-automator');
const path = require('path');

const CLI = 'C:\\Program Files (x86)\\Tencent\\微信web开发者工具\\cli.bat';
const PROJECT = path.resolve(__dirname, '..', 'miniprogram');
const AUTO_PORT = Number(process.env.AUTO_PORT || 9420);

(async () => {
  console.log('launching automator (auto port ' + AUTO_PORT + ')...');
  let mini;
  try {
    mini = await automator.launch({
      cliPath: CLI,
      projectPath: PROJECT,
      port: AUTO_PORT,
      trustProject: true,
    });
  } catch (e) {
    console.error('launch failed:', e.message);
    process.exit(1);
  }
  console.log('connected, waiting for compile...');
  await mini.waitFor(3000);

  // 导航到 G2 测试页（pkg-cad 分包，触发分包加载）
  console.log('navigating to test page...');
  try {
    await mini.navigateTo('/pkg-cad/pages/test/test');
  } catch (e) {
    console.error('navigate failed:', e.message);
  }
  await mini.waitFor(2000);

  let page = await mini.currentPage();
  console.log('current page:', page.path);

  // 先用 evaluate 做详细诊断：逐步加载 glue + instantiate
  console.log('--- evaluate diagnostic ---');
  try {
    const diag = await page.evaluate(function () {
      return new Promise(function (resolve) {
        // 1. 检查 WXWebAssembly
        var wa = typeof WXWebAssembly !== 'undefined' ? WXWebAssembly : (typeof WebAssembly !== 'undefined' ? WebAssembly : null);
        var info = {
          hasWXWebAssembly: typeof WXWebAssembly !== 'undefined',
          hasWebAssembly: typeof WebAssembly !== 'undefined',
          hasInstantiate: !!(wa && typeof wa.instantiate === 'function'),
          hasInstantiateStreaming: !!(wa && typeof wa.instantiateStreaming === 'function'),
          hasTag: !!(wa && typeof wa.Tag === 'function'),
        };

        // 2. 尝试加载 glue
        var factory;
        try {
          factory = require('../../glue.js');
          info.glueLoaded = typeof factory;
          info.glueType = Object.prototype.toString.call(factory);
        } catch (e) {
          info.glueLoadError = e.message;
          resolve(info);
          return;
        }

        // 3. 尝试实例化（locateFile 方式）
        info.startInstantiate = Date.now();
        factory({ locateFile: function () { return 'pkg-cad/occt.wasm.br'; } })
          .then(function (Module) {
            info.instantiateOk = true;
            info.instantiateMs = Date.now() - info.startInstantiate;
            info.moduleKeys = Object.keys(Module).slice(0, 15);
            // 尝试创建 kernel + parse
            try {
              var k = new Module.OcctKernel();
              info.kernelCreated = true;
              info.kernelKeys = Object.keys(Object.getPrototypeOf(k)).slice(0, 10);
            } catch (e) {
              info.kernelError = e.message;
            }
            resolve(info);
          })
          .catch(function (e) {
            info.instantiateMs = Date.now() - info.startInstantiate;
            info.instantiateError = e.message;
            info.instantiateStack = (e.stack || '').slice(0, 800);
            resolve(info);
          });

        // 超时保护
        setTimeout(function () {
          info.timeout = true;
          info.instantiateMs = Date.now() - info.startInstantiate;
          resolve(info);
        }, 30000);
      });
    });
    console.log('DIAG:', JSON.stringify(diag, null, 2));
  } catch (e) {
    console.error('evaluate failed:', e.message);
  }

  // 也调用页面自己的 start 方法并读 data
  console.log('--- calling page start ---');
  try {
    await page.callMethod('start');
    await mini.waitFor(15000);
    const data = await page.data();
    console.log('statusText:', data.statusText);
    console.log('rows:', JSON.stringify(data.rows));
  } catch (e) {
    console.error('callMethod failed:', e.message);
  }

  await mini.close();
  console.log('DEBUG_DONE');
})().catch((e) => {
  console.error('FATAL:', e);
  process.exit(1);
});
