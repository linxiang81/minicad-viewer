// gltf-parser.js — 最小 glTF 2.0 解析器（仅几何，用于查看）。
// 支持：.glb（二进制容器，含 BIN chunk）与自包含 .gltf（buffer 为 data:base64）。
//       图元 mode=4(TRIANGLES)、POSITION/NORMAL、indices、节点 matrix 或 TRS 变换。
// 不支持：外部 .bin/.png 引用（小程序只能拿到单文件）、纹理/材质/动画/蒙皮 —— 忽略或友好报错。
// 纯 JS（无 wx），可在 Node 下单测。

function base64ToBytes(b64) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const lookup = new Uint8Array(256);
  for (let i = 0; i < chars.length; i++) lookup[chars.charCodeAt(i)] = i;
  let len = b64.length;
  while (len > 0 && b64[len - 1] === '=') len--;
  const outLen = Math.floor(len * 3 / 4);
  const out = new Uint8Array(outLen);
  let p = 0;
  for (let i = 0; i < len; i += 4) {
    const c0 = lookup[b64.charCodeAt(i)];
    const c1 = lookup[b64.charCodeAt(i + 1)];
    const c2 = i + 2 < len ? lookup[b64.charCodeAt(i + 2)] : 0;
    const c3 = i + 3 < len ? lookup[b64.charCodeAt(i + 3)] : 0;
    out[p++] = (c0 << 2) | (c1 >> 4);
    if (p < outLen) out[p++] = ((c1 & 15) << 4) | (c2 >> 2);
    if (p < outLen) out[p++] = ((c2 & 3) << 6) | c3;
  }
  return out;
}

function parseGLB(buffer) {
  const dv = new DataView(buffer);
  const magic = dv.getUint32(0, true);
  if (magic !== 0x46546C67) throw new Error('GLTF_BAD_MAGIC'); // 'glTF'
  const total = dv.getUint32(8, true);
  // 容错：header 里的总长可能为 0 或不准，回退到实际字节长度
  const end = (total >= 12 && total <= buffer.byteLength) ? total : buffer.byteLength;
  let off = 12;
  let json = null, bin = null;
  while (off + 8 <= end) {
    const chunkLen = dv.getUint32(off, true);
    const chunkType = dv.getUint32(off + 4, true);
    const start = off + 8;
    if (chunkType === 0x4E4F534A) { // JSON
      const bytes = new Uint8Array(buffer, start, chunkLen);
      const CH = 0x8000; let s = '';
      for (let i = 0; i < bytes.length; i += CH) s += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + CH, bytes.length)));
      json = JSON.parse(s);
    } else if (chunkType === 0x004E4942) { // BIN
      bin = new Uint8Array(buffer, start, chunkLen);
    }
    off = start + chunkLen;
    if (chunkLen % 4 !== 0) off += (4 - (chunkLen % 4));
  }
  if (!json) throw new Error('GLTF_NO_JSON');
  return { json, bin };
}

const COMP = { 5120: Int8Array, 5121: Uint8Array, 5122: Int16Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array };
const COMP_SIZE = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const TYPE_N = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };

function resolveBuffers(json, bin, baseName) {
  const buffers = [];
  for (let i = 0; i < (json.buffers || []).length; i++) {
    const b = json.buffers[i];
    if (!b.uri) {
      if (!bin) throw new Error('GLTF_EXTERNAL_UNSUPPORTED');
      buffers.push(bin);
    } else if (b.uri.startsWith('data:')) {
      const comma = b.uri.indexOf(',');
      const meta = b.uri.slice(5, comma);
      const payload = b.uri.slice(comma + 1);
      if (meta.indexOf('base64') >= 0) buffers.push(base64ToBytes(payload));
      else {
        const s = decodeURIComponent(payload);
        const u = new Uint8Array(s.length);
        for (let k = 0; k < s.length; k++) u[k] = s.charCodeAt(k) & 0xff;
        buffers.push(u);
      }
    } else {
      throw new Error('GLTF_EXTERNAL_UNSUPPORTED');
    }
  }
  return buffers;
}

function readAccessor(accessor, bufferViews, buffers) {
  const bv = bufferViews[accessor.bufferView];
  const buf = buffers[bv.buffer];
  const Ctor = COMP[accessor.componentType];
  const compSize = COMP_SIZE[accessor.componentType];
  const nComp = TYPE_N[accessor.type];
  const byteOffset = (bv.byteOffset || 0) + (accessor.byteOffset || 0);
  const elemSize = compSize * nComp;
  const count = accessor.count;
  const stride = bv.byteStride && bv.byteStride !== elemSize ? bv.byteStride : 0;
  if (!stride) {
    // 连续：直接切片（注意对齐）
    const bytes = buf.subarray(byteOffset, byteOffset + count * elemSize);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return new Ctor(copy.buffer, 0, count * nComp);
  }
  // 交错：逐元素解交错
  const out = new Ctor(count * nComp);
  const tmp = new Uint8Array(elemSize);
  for (let i = 0; i < count; i++) {
    const base = byteOffset + i * stride;
    for (let k = 0; k < elemSize; k++) tmp[k] = buf[base + k];
    const view = new Ctor(tmp.buffer, 0, nComp);
    for (let c = 0; c < nComp; c++) out[i * nComp + c] = view[c];
  }
  return out;
}

// mat4（列主序，glTF 约定）× 点
function xform(m, x, y, z) {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}
function mul(a, b) {
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let s = 0;
    for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
    o[c * 4 + r] = s;
  }
  return o;
}
function trsToMatrix(node) {
  if (node.matrix) return node.matrix.slice();
  const t = node.translation || [0, 0, 0];
  const q = node.rotation || [0, 0, 0, 1];
  const s = node.scale || [1, 1, 1];
  const [x, y, z, w] = q;
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  const m = [
    (1 - (yy + zz)) * s[0], (xy + wz) * s[0], (xz - wy) * s[0], 0,
    (xy - wz) * s[1], (1 - (xx + zz)) * s[1], (yz + wx) * s[1], 0,
    (xz + wy) * s[2], (yz - wx) * s[2], (1 - (xx + yy)) * s[2], 0,
    t[0], t[1], t[2], 1,
  ];
  return m;
}

function parseGLTF(buffer, name) {
  let json, bin = null;
  const bytes = new Uint8Array(buffer);
  const isGLB = bytes.length >= 4 && bytes[0] === 0x67 && bytes[1] === 0x6C && bytes[2] === 0x54 && bytes[3] === 0x46;
  if (isGLB) {
    const g = parseGLB(buffer);
    json = g.json; bin = g.bin;
  } else {
    const CH = 0x8000; let s = '';
    for (let i = 0; i < bytes.length; i += CH) s += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + CH, bytes.length)));
    try { json = JSON.parse(s); } catch (e) { throw new Error('GLTF_BAD_JSON'); }
  }
  if (!json || !json.asset) throw new Error('GLTF_BAD_JSON');

  const buffers = resolveBuffers(json, bin, name);
  const bviews = json.bufferViews || [];
  const accessors = json.accessors || [];
  const meshes = json.meshes || [];
  const nodes = json.nodes || [];

  const positions = [];
  const normals = [];
  const indices = [];
  let base = 0;

  const addNode = (node, parentM) => {
    const m = mul(parentM, trsToMatrix(node));
    if (node.mesh != null && meshes[node.mesh]) {
      const prims = meshes[node.mesh].primitives || [];
      for (const prim of prims) {
        if (prim.mode !== undefined && prim.mode !== 4) continue; // 仅 TRIANGLES
        const attrs = prim.attributes || {};
        if (attrs.POSITION == null) continue;
        const pos = readAccessor(accessors[attrs.POSITION], bviews, buffers);
        const nor = attrs.NORMAL != null ? readAccessor(accessors[attrs.NORMAL], bviews, buffers) : null;
        const n = pos.length / 3;
        for (let i = 0; i < n; i++) {
          const p = xform(m, pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]);
          positions.push(p[0], p[1], p[2]);
          if (nor) {
            const nn = xform(m, nor[i * 3], nor[i * 3 + 1], nor[i * 3 + 2]);
            normals.push(nn[0], nn[1], nn[2]);
          } else {
            normals.push(0, 0, 0);
          }
        }
        if (prim.indices != null) {
          const idx = readAccessor(accessors[prim.indices], bviews, buffers);
          for (let i = 0; i < idx.length; i++) indices.push(base + idx[i]);
        } else {
          for (let i = 0; i < n; i++) indices.push(base + i);
        }
        base += n;
      }
    }
    for (const c of (node.children || [])) addNode(nodes[c], m);
  };

  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const sceneIdx = json.scene != null ? json.scene : 0;
  const scene = (json.scenes || [])[sceneIdx] || { nodes: nodes.map((_, i) => i) };
  for (const n of (scene.nodes || [])) addNode(nodes[n] || {}, identity);

  if (!positions.length) throw new Error('GLTF_NO_GEOMETRY');

  const positionsArr = new Float32Array(positions);
  const normalsArr = new Float32Array(normals);
  const indicesArr = new Uint32Array(indices);
  // 法线缺失/为零时置零（渲染层会 computeVertexNormals 兜底）
  let normalsValid = false;
  for (let i = 0; i < normalsArr.length; i += 3) {
    if (normalsArr[i] || normalsArr[i + 1] || normalsArr[i + 2]) { normalsValid = true; break; }
  }
  if (!normalsValid) normalsArr.fill(0);

  let minx = Infinity, miny = Infinity, minz = Infinity, maxx = -Infinity, maxy = -Infinity, maxz = -Infinity;
  for (let i = 0; i < positionsArr.length; i += 3) {
    if (positionsArr[i] < minx) minx = positionsArr[i]; if (positionsArr[i] > maxx) maxx = positionsArr[i];
    if (positionsArr[i + 1] < miny) miny = positionsArr[i + 1]; if (positionsArr[i + 1] > maxy) maxy = positionsArr[i + 1];
    if (positionsArr[i + 2] < minz) minz = positionsArr[i + 2]; if (positionsArr[i + 2] > maxz) maxz = positionsArr[i + 2];
  }

  return {
    kind: 'gltf',
    mesh: { positions: positionsArr, normals: normalsArr, indices: indicesArr },
    edges: [],
    faces: [],
    edgePoints: null,
    edgeGroups: null,
    bbox: { min: [minx, miny, minz], max: [maxx, maxy, maxz] },
    measures: {
      triangleCount: indicesArr.length / 3,
      positionCount: positionsArr.length / 3,
      volume: null, area: null, length: null, surfaceArea: null,
      edgeCount: 0,
    },
  };
}

module.exports = { parseGLTF };
