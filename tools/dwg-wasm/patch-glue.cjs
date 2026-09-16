/*
 * patch-glue.cjs — enforce the WeChat worker guard in the Emscripten glue.
 *
 * AGENTS.md platform constraint #6: a WeChat worker has no `self.location`, so
 * the generated `_scriptName = self.location.href` line crashes on real devices
 * (the simulator has it, so this never reproduces locally). The OCCT glue was
 * hand-patched for the same reason; here it is enforced by the build so the
 * guard can never be silently dropped by a rebuild.
 *
 * usage: node patch-glue.cjs <glue.js>
 * exits non-zero if neither the guarded nor the unguarded shape is found.
 */
const fs = require('fs');

const file = process.argv[2];
if (!file) {
  console.error('usage: node patch-glue.cjs <glue.js>');
  process.exit(2);
}
let src = fs.readFileSync(file, 'utf8');

const unguarded = 'else if(ENVIRONMENT_IS_WORKER){_scriptName=self.location.href}';
const guarded = 'else if(ENVIRONMENT_IS_WORKER&&typeof self!="undefined"&&self.location){_scriptName=self.location.href}';

if (src.includes(guarded)) {
  console.log('[patch-glue] worker guard already present:', file);
  process.exit(0);
}
if (!src.includes(unguarded)) {
  console.error('[patch-glue] FAILED: expected glue shape not found in ' + file);
  console.error('  looked for: ' + unguarded);
  console.error('  emscripten output changed — re-check the worker guard before shipping.');
  process.exit(1);
}
src = src.split(unguarded).join(guarded);
if (src.includes(unguarded)) {
  console.error('[patch-glue] FAILED: unguarded self.location still present');
  process.exit(1);
}
fs.writeFileSync(file, src);
console.log('[patch-glue] worker guard applied:', file);
