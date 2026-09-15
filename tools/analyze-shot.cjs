// analyze-shot.cjs — 无图像库解码 PNG（zlib inflate + unfilter），统计颜色多样性，
// 判定 3D 画布是否真的渲染出内容（而非纯背景色）。
// 用法: node tools/analyze-shot.cjs logs/product-box-step.png
const fs = require('fs');
const zlib = require('zlib');

function decodePNG(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let off = 8, w = 0, h = 0, bitDepth = 0, colorType = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (bitDepth !== 8) throw new Error('unsupported bitDepth ' + bitDepth);
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error('unsupported colorType ' + colorType);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * channels;
  const out = Buffer.alloc(w * h * channels);
  let pos = 0;
  for (let y = 0; y < h; y++) {
    const filter = raw[pos++];
    const line = raw.subarray(pos, pos + stride); pos += stride;
    const cur = out.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? cur[x - channels] : 0;
      const b = prev ? prev[x] : 0;
      const c = x >= channels && prev ? prev[x - channels] : 0;
      let v = line[x];
      switch (filter) {
        case 0: break;
        case 1: v = (v + a) & 0xff; break;
        case 2: v = (v + b) & 0xff; break;
        case 3: v = (v + ((a + b) >> 1)) & 0xff; break;
        case 4: {
          const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          v = (v + (pa <= pb && pa <= pc ? a : (pb <= pc ? b : c))) & 0xff; break;
        }
        default: throw new Error('bad filter ' + filter);
      }
      cur[x] = v;
    }
  }
  return { w, h, channels, data: out };
}

const file = process.argv[2];
const { w, h, channels, data } = decodePNG(fs.readFileSync(file));
console.log(`${file}: ${w}x${h} channels=${channels}`);

// 背景色为 clear color 0x0b1220（考虑 UI 遮罩近似），统计与其差异显著的像素
const bg = [0x0b, 0x12, 0x20];
let diff = 0, total = 0;
const colors = new Set();
// 中央区域（避开顶栏/工具栏）：y ∈ [15%, 80%], x ∈ [5%, 95%]
const y0 = Math.floor(h * 0.15), y1 = Math.floor(h * 0.80);
const x0 = Math.floor(w * 0.05), x1 = Math.floor(w * 0.95);
let centerDiff = 0, centerTotal = 0;
for (let y = y0; y < y1; y++) {
  for (let x = x0; x < x1; x++) {
    const i = (y * w + x) * channels;
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const d = Math.abs(r - bg[0]) + Math.abs(g - bg[1]) + Math.abs(b - bg[2]);
    if (d > 24) centerDiff++;
    centerTotal++;
    colors.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
    total++;
  }
}
console.log(`central region: ${centerDiff}/${centerTotal} non-background pixels (${(100 * centerDiff / centerTotal).toFixed(1)}%)`);
console.log(`distinct quantized colors: ${colors.size}`);
const rendered = centerDiff / centerTotal > 0.01 && colors.size > 20;
console.log(rendered ? 'RENDER_OK（画布有可见模型内容）' : 'RENDER_SUSPECT（可能空白）');
process.exit(rendered ? 0 : 2);
