'use strict';
/**
 * PrintShelf · 原生 GLB（glTF 2.0 Binary）只读解析（纯 Node，禁止 require('electron')）。
 *
 * 与 model3mf.parse3mf / modelstl.parseStl 保持同构输出契约：
 *   - 绝不向外抛异常，失败收敛为 { ok:false, error, meta, thumbnail:null }
 *   - 仅读文件头 + JSON chunk + 抽样几何（支持超大 50MB+ 高模 GLB 低内存解析）
 *   - glTF 为 Y-up，送入 renderStlThumbnail 前转为 Z-up (x, -z, y) 保持模型直立
 */
const fs = require('fs');
const { MAX_FILE_SIZE } = require('./constants');
const { renderStlThumbnail } = require('./stl-thumb');

const GLB_MAGIC = 0x46546c67;      // 'glTF'
const CHUNK_JSON = 0x4e4f534a;     // 'JSON'
const CHUNK_BIN = 0x004e4942;      // 'BIN\0'
const MAX_JSON_BYTES = 16 * 1024 * 1024;
const MAX_RASTER_TRIS = 120000;
const FULL_READ_LIMIT = 128 * 1024 * 1024;

const COMP_BYTE = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const TYPE_COMPS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };

function emptyGlbMeta() {
  return {
    format: 'glb',
    glbVersion: 2,
    objectCount: 0,
    buildItemCount: 0,
    plateCount: 1,
    filamentCount: 0,
    printerModel: null,
    slicerVersion: null,
    layerHeight: null,
    infill: null,
    unit: null,
    hasThumbnail: false,
    hasSliceInfo: false,
    hasMultiColor: false,
    title: null,
    designer: null,
    thumbnailEntry: null,
    entryCount: 0,
    filamentColors: [],
    filamentTypes: [],
    colorSource: 'none',
    filamentFaceCounts: [],
    objNames: [],
    sourceUrl: null,
    designModelId: null,
    designProfileId: null,
    designRegion: null,
    weightG: null,
    weightSource: null,
    filamentUsages: [],
    triangleCount: 0,
    vertexCount: 0,
    bboxMm: null,
    volumeMm3: null,
    materialCount: 0,
    textureCount: 0,
  };
}

function readUIntAt(reader, absOff, compType) {
  if (compType === 5125) return reader.readUInt32LE(absOff);
  if (compType === 5123) return reader.readUInt16LE(absOff);
  if (compType === 5121) return reader.readUInt8(absOff);
  return 0;
}

function makeReader(fd, binOffset, binLength) {
  if (binLength <= FULL_READ_LIMIT) {
    const buf = Buffer.allocUnsafe(binLength);
    let pos = 0;
    while (pos < binLength) {
      const n = fs.readSync(fd, buf, pos, binLength - pos, binOffset + pos);
      if (n <= 0) break;
      pos += n;
    }
    return {
      readUInt32LE: (off) => (off + 4 <= buf.length ? buf.readUInt32LE(off) : 0),
      readUInt16LE: (off) => (off + 2 <= buf.length ? buf.readUInt16LE(off) : 0),
      readUInt8: (off) => (off + 1 <= buf.length ? buf.readUInt8(off) : 0),
      readVec3LE: (off, out) => {
        if (off + 12 > buf.length) return false;
        out[0] = buf.readFloatLE(off);
        out[1] = buf.readFloatLE(off + 4);
        out[2] = buf.readFloatLE(off + 8);
        return true;
      },
    };
  }
  const small = Buffer.allocUnsafe(16);
  return {
    readUInt32LE: (off) => {
      if (off + 4 > binLength) return 0;
      const n = fs.readSync(fd, small, 0, 4, binOffset + off);
      return n === 4 ? small.readUInt32LE(0) : 0;
    },
    readUInt16LE: (off) => {
      if (off + 2 > binLength) return 0;
      const n = fs.readSync(fd, small, 0, 2, binOffset + off);
      return n === 2 ? small.readUInt16LE(0) : 0;
    },
    readUInt8: (off) => {
      if (off + 1 > binLength) return 0;
      const n = fs.readSync(fd, small, 0, 1, binOffset + off);
      return n === 1 ? small.readUInt8(0) : 0;
    },
    readVec3LE: (off, out) => {
      if (off + 12 > binLength) return false;
      const n = fs.readSync(fd, small, 0, 12, binOffset + off);
      if (n !== 12) return false;
      out[0] = small.readFloatLE(0);
      out[1] = small.readFloatLE(4);
      out[2] = small.readFloatLE(8);
      return true;
    },
  };
}

/** 收集所有 mode=4 (TRIANGLES) 的图元与统计 */
function collectPrimitives(gltf) {
  const accessors = Array.isArray(gltf.accessors) ? gltf.accessors : [];
  const bufferViews = Array.isArray(gltf.bufferViews) ? gltf.bufferViews : [];
  const meshes = Array.isArray(gltf.meshes) ? gltf.meshes : [];
  const prims = [];
  let totalTris = 0;
  let totalVerts = 0;
  const objNames = [];

  for (const mesh of meshes) {
    if (mesh && mesh.name) objNames.push(String(mesh.name));
    const list = (mesh && Array.isArray(mesh.primitives)) ? mesh.primitives : [];
    for (const prim of list) {
      if (!prim) continue;
      const mode = prim.mode == null ? 4 : Number(prim.mode);
      if (mode !== 4) continue;
      const posIdx = prim.attributes && prim.attributes.POSITION;
      const posAcc = posIdx != null ? accessors[posIdx] : null;
      if (!posAcc || posAcc.type !== 'VEC3' || posAcc.componentType !== 5126) continue;
      const posBv = bufferViews[posAcc.bufferView];
      if (!posBv) continue;
      const vCount = Number(posAcc.count) || 0;
      if (!(vCount >= 3)) continue;

      let idxAcc = null;
      let idxBv = null;
      let tCount = 0;
      if (prim.indices != null) {
        idxAcc = accessors[prim.indices];
        idxBv = idxAcc ? bufferViews[idxAcc.bufferView] : null;
        if (!idxAcc || !idxBv || !COMP_BYTE[idxAcc.componentType]) continue;
        tCount = Math.floor((Number(idxAcc.count) || 0) / 3);
      } else {
        tCount = Math.floor(vCount / 3);
      }
      if (!(tCount > 0)) continue;

      totalVerts += vCount;
      totalTris += tCount;
      prims.push({ posAcc, posBv, idxAcc, idxBv, tCount, vCount });
    }
  }
  return { prims, totalTris, totalVerts, objNames };
}

/** 采样三角形到扁平 Float32Array (Z-up: x, -z, y) 供 stl-thumb 光栅化 */
function sampleTriangles(fd, binOffset, binLength, prims, totalTris, maxTris = MAX_RASTER_TRIS) {
  const reader = makeReader(fd, binOffset, binLength);
  const step = totalTris > maxTris ? Math.ceil(totalTris / maxTris) : 1;
  const approxKeep = Math.ceil(totalTris / step) + prims.length;
  const tris = new Float32Array(approxKeep * 9);
  const va = [0, 0, 0], vb = [0, 0, 0], vc = [0, 0, 0];
  let out = 0;
  let minx = Infinity, miny = Infinity, minz = Infinity;
  let maxx = -Infinity, maxy = -Infinity, maxz = -Infinity;

  const pushPt = (p) => {
    // glTF Y-up -> Z-up (x, -z, y)
    const x = p[0], y = -p[2], z = p[1];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return false;
    tris[out++] = x; tris[out++] = y; tris[out++] = z;
    if (x < minx) minx = x; if (x > maxx) maxx = x;
    if (y < miny) miny = y; if (y > maxy) maxy = y;
    if (z < minz) minz = z; if (z > maxz) maxz = z;
    return true;
  };

  for (const pr of prims) {
    const posBase = (Number(pr.posBv.byteOffset) || 0) + (Number(pr.posAcc.byteOffset) || 0);
    const posStride = Number(pr.posBv.byteStride) || (TYPE_COMPS.VEC3 * 4);
    const idxBase = pr.idxBv ? ((Number(pr.idxBv.byteOffset) || 0) + (Number(pr.idxAcc.byteOffset) || 0)) : 0;
    const idxComp = pr.idxAcc ? pr.idxAcc.componentType : 0;
    const idxSize = idxComp ? COMP_BYTE[idxComp] : 0;
    const idxStride = pr.idxBv ? (Number(pr.idxBv.byteStride) || idxSize) : 0;

    for (let t = 0; t < pr.tCount; t += step) {
      if (out + 9 > tris.length) break;
      let i0, i1, i2;
      if (pr.idxAcc) {
        const b = idxBase + t * 3 * idxStride;
        i0 = readUIntAt(reader, b, idxComp);
        i1 = readUIntAt(reader, b + idxStride, idxComp);
        i2 = readUIntAt(reader, b + idxStride * 2, idxComp);
      } else {
        i0 = t * 3; i1 = i0 + 1; i2 = i0 + 2;
      }
      if (i0 >= pr.vCount || i1 >= pr.vCount || i2 >= pr.vCount) continue;
      if (!reader.readVec3LE(posBase + i0 * posStride, va)
        || !reader.readVec3LE(posBase + i1 * posStride, vb)
        || !reader.readVec3LE(posBase + i2 * posStride, vc)) continue;
      const mark = out;
      if (!pushPt(va) || !pushPt(vb) || !pushPt(vc)) out = mark;
    }
  }

  const triSlice = out === tris.length ? tris : tris.subarray(0, out);
  const bbox = Number.isFinite(minx) ? {
    min: [minx, miny, minz],
    max: [maxx, maxy, maxz],
    size: [maxx - minx, maxy - miny, maxz - minz],
  } : null;
  return { tris: triSlice, bbox, keptTris: Math.floor(out / 9) };
}

function bboxFromAccessors(prims) {
  let minx = Infinity, miny = Infinity, minz = Infinity;
  let maxx = -Infinity, maxy = -Infinity, maxz = -Infinity;
  for (const pr of prims) {
    const mn = pr.posAcc.min, mx = pr.posAcc.max;
    if (!Array.isArray(mn) || !Array.isArray(mx) || mn.length < 3 || mx.length < 3) return null;
    // glTF Y-up -> Z-up size: [dx, dz, dy]
    if (mn[0] < minx) minx = mn[0]; if (mx[0] > maxx) maxx = mx[0];
    if (-mx[2] < miny) miny = -mx[2]; if (-mn[2] > maxy) maxy = -mn[2];
    if (mn[1] < minz) minz = mn[1]; if (mx[1] > maxz) maxz = mx[1];
  }
  if (!Number.isFinite(minx)) return null;
  return [
    Math.round((maxx - minx) * 100) / 100,
    Math.round((maxy - miny) * 100) / 100,
    Math.round((maxz - minz) * 100) / 100,
  ];
}

async function parseGlb(filePath, { withThumbnail = true, withMeta = true } = {}) {
  const meta = emptyGlbMeta();
  let fd = null;
  try {
    const st = fs.statSync(filePath);
    if (st.size < 20) return { ok: false, error: 'GLB 文件过小或已损坏', meta, thumbnail: null };
    if (st.size > MAX_FILE_SIZE) return { ok: false, error: 'GLB 文件超出大小上限', meta, thumbnail: null };

    fd = fs.openSync(filePath, 'r');
    const hdr = Buffer.alloc(20);
    if (fs.readSync(fd, hdr, 0, 20, 0) !== 20) {
      return { ok: false, error: '无法读取 GLB 文件头', meta, thumbnail: null };
    }
    const magic = hdr.readUInt32LE(0);
    const version = hdr.readUInt32LE(4);
    const jsonLen = hdr.readUInt32LE(12);
    const jsonType = hdr.readUInt32LE(16);
    if (magic !== GLB_MAGIC) return { ok: false, error: '不是有效的 GLB 文件（magic 不匹配）', meta, thumbnail: null };
    if (version !== 2) return { ok: false, error: `暂仅支持 glTF 2.0 GLB（当前 v${version}）`, meta, thumbnail: null };
    if (jsonType !== CHUNK_JSON || jsonLen <= 0 || jsonLen > MAX_JSON_BYTES || 20 + jsonLen > st.size) {
      return { ok: false, error: 'GLB JSON 结构异常', meta, thumbnail: null };
    }

    const jsonBuf = Buffer.alloc(jsonLen);
    if (fs.readSync(fd, jsonBuf, 0, jsonLen, 20) !== jsonLen) {
      return { ok: false, error: '读取 GLB JSON 数据失败', meta, thumbnail: null };
    }
    const gltf = JSON.parse(jsonBuf.toString('utf8'));
    const { prims, totalTris, totalVerts, objNames } = collectPrimitives(gltf);
    if (!prims.length || !totalTris) {
      return { ok: false, error: 'GLB 文件不含三角网格', meta, thumbnail: null };
    }

    let binOffset = 0, binLength = 0;
    const binHdrPos = 20 + jsonLen;
    if (binHdrPos + 8 <= st.size) {
      const bh = Buffer.alloc(8);
      if (fs.readSync(fd, bh, 0, 8, binHdrPos) === 8) {
        const bLen = bh.readUInt32LE(0);
        const bType = bh.readUInt32LE(4);
        if (bType === CHUNK_BIN && bLen > 0) {
          binOffset = binHdrPos + 8;
          binLength = Math.min(bLen, st.size - binOffset);
        }
      }
    }

    if (withMeta) {
      meta.glbVersion = version;
      meta.objectCount = (Array.isArray(gltf.meshes) ? gltf.meshes.length : 0);
      meta.buildItemCount = (Array.isArray(gltf.nodes) ? gltf.nodes.length : 0);
      meta.triangleCount = totalTris;
      meta.vertexCount = totalVerts;
      meta.bboxMm = bboxFromAccessors(prims);
      meta.objNames = objNames.slice(0, 32);
      meta.materialCount = Array.isArray(gltf.materials) ? gltf.materials.length : 0;
      meta.textureCount = Array.isArray(gltf.textures) ? gltf.textures.length : 0;
    }

    let thumbnail = null;
    if (withThumbnail && binLength > 0) {
      const sampled = sampleTriangles(fd, binOffset, binLength, prims, totalTris, MAX_RASTER_TRIS);
      if (sampled.keptTris > 0 && sampled.bbox) {
        const bounds = [
          sampled.bbox.min[0], sampled.bbox.min[1], sampled.bbox.min[2],
          sampled.bbox.max[0], sampled.bbox.max[1], sampled.bbox.max[2],
        ];
        const png = renderStlThumbnail(sampled.tris, sampled.keptTris, bounds);
        if (png && png.length > 0) {
          thumbnail = { data: png, entry: 'glb-render.png', mime: 'image/png' };
          meta.hasThumbnail = true;
          meta.thumbnailEntry = 'glb-render.png';
        }
        if (!meta.bboxMm && sampled.bbox && Array.isArray(sampled.bbox.size)) {
          meta.bboxMm = sampled.bbox.size.map((v) => Math.round(v * 100) / 100);
        }
      }
    }

    return { ok: true, error: null, meta, thumbnail };
  } catch (e) {
    return { ok: false, error: (e && e.message) ? e.message : String(e), meta, thumbnail: null };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) { /* 忽略 */ }
    }
  }
}

module.exports = { parseGlb, emptyGlbMeta, GLB_MAGIC };
