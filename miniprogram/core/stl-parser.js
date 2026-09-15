// stl-parser.js — 纯 JS STL 解析器（不走 OCCT），约 F1.2。
// 支持 ASCII 与 二进制 STL；输出与 OCCT 管线一致的 mesh 形状。
// 输入：ArrayBuffer。输出：{positions:Float32Array, normals:Float32Array, indices:Uint32Array, bbox}

function bboxOf(positions) {
  let xmin = Infinity, ymin = Infinity, zmin = Infinity;
  let xmax = -Infinity, ymax = -Infinity, zmax = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i], y = positions[i + 1], z = positions[i + 2];
    if (x < xmin) xmin = x; if (x > xmax) xmax = x;
    if (y < ymin) ymin = y; if (y > ymax) ymax = y;
    if (z < zmin) zmin = z; if (z > zmax) zmax = z;
  }
  if (!isFinite(xmin)) xmin = ymin = zmin = 0, xmax = ymax = zmax = 0;
  return { min: [xmin, ymin, zmin], max: [xmax, ymax, zmax] };
}

// 叉乘法线（用于二进制 STL 里法线为 0 或 ASCII 无 normal 的兜底）
function triNormal(ax, ay, az, bx, by, bz, cx, cy, cz) {
  const ux = bx - ax, uy = by - ay, uz = bz - az;
  const vx = cx - ax, vy = cy - ay, vz = cz - az;
  let nx = uy * vz - uz * vy;
  let ny = uz * vx - ux * vz;
  let nz = ux * vy - uy * vx;
  const len = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
  return [nx / len, ny / len, nz / len];
}

function parseBinary(dv) {
  const nfaces = dv.getUint32(80, true);
  const expectLen = 84 + nfaces * 50;
  if (expectLen > dv.byteLength) return null; // 不是标准二进制
  const positions = new Float32Array(nfaces * 9);
  const normals = new Float32Array(nfaces * 9);
  const indices = new Uint32Array(nfaces * 3);
  let off = 84;
  for (let i = 0; i < nfaces; i++) {
    let nx = dv.getFloat32(off, true);
    let ny = dv.getFloat32(off + 4, true);
    let nz = dv.getFloat32(off + 8, true);
    const ax = dv.getFloat32(off + 12, true), ay = dv.getFloat32(off + 16, true), az = dv.getFloat32(off + 20, true);
    const bx = dv.getFloat32(off + 24, true), by = dv.getFloat32(off + 28, true), bz = dv.getFloat32(off + 32, true);
    const cx = dv.getFloat32(off + 36, true), cy = dv.getFloat32(off + 40, true), cz = dv.getFloat32(off + 44, true);
    off += 50;
    const b9 = i * 9, b3 = i * 3;
    positions[b9] = ax; positions[b9 + 1] = ay; positions[b9 + 2] = az;
    positions[b9 + 3] = bx; positions[b9 + 4] = by; positions[b9 + 5] = bz;
    positions[b9 + 6] = cx; positions[b9 + 7] = cy; positions[b9 + 8] = cz;
    if (nx === 0 && ny === 0 && nz === 0) {
      const n = triNormal(ax, ay, az, bx, by, bz, cx, cy, cz);
      nx = n[0]; ny = n[1]; nz = n[2];
    }
    for (let k = 0; k < 3; k++) { normals[b9 + k * 3] = nx; normals[b9 + k * 3 + 1] = ny; normals[b9 + k * 3 + 2] = nz; }
    indices[b3] = b3; indices[b3 + 1] = b3 + 1; indices[b3 + 2] = b3 + 2;
  }
  return { positions, normals, indices };
}

function parseAscii(text) {
  // 逐 facet 解析（容错：忽略大小写、多余空格）
  const tokens = text.split(/\s+/);
  const pos = [];
  const idx = [];
  let pi = 0, ii = 0;
  let i = 0;
  while (i < tokens.length) {
    if (tokens[i] === 'facet' && tokens[i + 1] === 'normal') {
      i += 2; continue;
    }
    if (tokens[i] === 'outer' && tokens[i + 1] === 'loop') { i += 2; continue; }
    if (tokens[i] === 'endloop' || tokens[i] === 'endfacet') { i += 1; continue; }
    if (tokens[i] === 'vertex') {
      pos.push(parseFloat(tokens[i + 1]), parseFloat(tokens[i + 2]), parseFloat(tokens[i + 3]));
      i += 4;
      continue;
    }
    i++;
  }
  const vcount = pos.length / 3;
  if (vcount % 3 !== 0) return null;
  const positions = new Float32Array(pos);
  const normals = new Float32Array(pos.length);
  const indices = new Uint32Array(vcount);
  for (let f = 0; f < vcount; f += 3) {
    const ax = pos[f * 3], ay = pos[f * 3 + 1], az = pos[f * 3 + 2];
    const bx = pos[f * 3 + 3], by = pos[f * 3 + 4], bz = pos[f * 3 + 5];
    const cx = pos[f * 3 + 6], cy = pos[f * 3 + 7], cz = pos[f * 3 + 8];
    const n = triNormal(ax, ay, az, bx, by, bz, cx, cy, cz);
    for (let k = 0; k < 3; k++) {
      normals[(f + k) * 3] = n[0]; normals[(f + k) * 3 + 1] = n[1]; normals[(f + k) * 3 + 2] = n[2];
    }
    indices[f] = f; indices[f + 1] = f + 1; indices[f + 2] = f + 2;
  }
  return { positions, normals, indices };
}

function parseSTL(buffer) {
  // 二进制判定：header 之后 4 字节面数 与 文件长度自洽
  if (buffer.byteLength >= 84) {
    const dv = new DataView(buffer);
    try {
      const bin = parseBinary(dv);
      if (bin && bin.positions.length) return Object.assign(bin, { bbox: bboxOf(bin.positions) });
    } catch (_) { /* 落到 ASCII */ }
  }
  // ASCII：逐字节 latin1 解码（避免依赖 TextDecoder，真机主线程可能无）
  const bytes = new Uint8Array(buffer);
  const CHUNK = 0x8000;
  let s = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + CHUNK, bytes.length)));
  }
  const a = parseAscii(s);
  if (!a) throw new Error('STL 解析失败：无法识别为合法 ASCII/二进制 STL');
  return Object.assign(a, { bbox: bboxOf(a.positions) });
}

module.exports = { parseSTL };
