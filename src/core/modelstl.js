'use strict';
/**
 * PrintShelf · 原生 STL（Binary / ASCII）只读解析（纯 Node，禁止 require('electron')）。
 *
 * 与 model3mf.parse3mf 保持严格同构的输出契约：
 *   - 绝不向外抛异常，失败一律收敛为 { ok:false, error, meta, thumbnail:null }
 *   - 严格区分 Binary 与 ASCII：先按 size === 84 + triCount * 50 判定 Binary，
 *     避免 header 以 "solid" 开头的 Binary STL 被误判为 ASCII。
 *   - 同步计算包围盒（bboxMm）、三角面数（triangleCount）与封闭体积（volumeMm3），
 *     并用纯 Node 软件光栅化（stl-thumb.js）生成 320×240 PNG 缩略图。
 */
const fs = require('fs');
const { MAX_FILE_SIZE } = require('./constants');
const { renderStlThumbnail } = require('./stl-thumb');

const MAX_ASCII_BYTES = 128 * 1024 * 1024;
const MAX_PARSE_TRIS = 2000000;

function emptyStlMeta() {
  return {
    format: 'stl',
    stlKind: null,
    stlHeader: null,
    objectCount: 0,
    buildItemCount: 0,
    plateCount: 1,
    filamentCount: 0,
    printerModel: null,
    slicerVersion: null,
    layerHeight: null,
    infill: null,
    unit: 'mm',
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
    bboxMm: null,
    volumeMm3: null,
  };
}

function cleanHeader(buf) {
  if (!buf || buf.length < 80) return null;
  const raw = buf.subarray(0, 80).toString('utf8').replace(/\0[\s\S]*$/, '').replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  return raw ? raw.slice(0, 120) : null;
}

/** 严格判定是否为 Binary STL（避免 "solid" 开头的 Binary 误判） */
function isBinaryStl(buf, size) {
  if (!buf || buf.length < 84 || size < 84) return false;
  const triCount = buf.readUInt32LE(80);
  if (triCount <= 0 || triCount > 50000000) return false;
  return size === 84 + triCount * 50;
}

function parseBinary(buf, { maxTris = MAX_PARSE_TRIS } = {}) {
  const triCount = buf.readUInt32LE(80);
  if (!(triCount > 0)) return { ok: false, error: 'STL 文件不包含任何三角面' };
  const step = triCount > maxTris ? Math.ceil(triCount / maxTris) : 1;
  const kept = Math.ceil(triCount / step);
  const tris = new Float32Array(kept * 9);

  let minx = Infinity, miny = Infinity, minz = Infinity;
  let maxx = -Infinity, maxy = -Infinity, maxz = -Infinity;
  let vol6 = 0;
  let out = 0;
  let validTris = 0;

  for (let i = 0; i < triCount; i += step) {
    const off = 84 + i * 50;
    if (off + 50 > buf.length) return { ok: false, error: 'Binary STL 文件不完整（提前截断）' };
    const ax = buf.readFloatLE(off + 12), ay = buf.readFloatLE(off + 16), az = buf.readFloatLE(off + 20);
    const bx = buf.readFloatLE(off + 24), by = buf.readFloatLE(off + 28), bz = buf.readFloatLE(off + 32);
    const cx = buf.readFloatLE(off + 36), cy = buf.readFloatLE(off + 40), cz = buf.readFloatLE(off + 44);
    if (!Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(az)
      || !Number.isFinite(bx) || !Number.isFinite(by) || !Number.isFinite(bz)
      || !Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(cz)) {
      continue;
    }
    tris[out++] = ax; tris[out++] = ay; tris[out++] = az;
    tris[out++] = bx; tris[out++] = by; tris[out++] = bz;
    tris[out++] = cx; tris[out++] = cy; tris[out++] = cz;
    validTris++;

    if (ax < minx) minx = ax; if (ax > maxx) maxx = ax;
    if (ay < miny) miny = ay; if (ay > maxy) maxy = ay;
    if (az < minz) minz = az; if (az > maxz) maxz = az;
    if (bx < minx) minx = bx; if (bx > maxx) maxx = bx;
    if (by < miny) miny = by; if (by > maxy) maxy = by;
    if (bz < minz) minz = bz; if (bz > maxz) maxz = bz;
    if (cx < minx) minx = cx; if (cx > maxx) maxx = cx;
    if (cy < miny) miny = cy; if (cy > maxy) maxy = cy;
    if (cz < minz) minz = cz; if (cz > maxz) maxz = cz;

    if (step === 1) {
      vol6 += ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
    }
  }
  if (!validTris) return { ok: false, error: 'Binary STL 不包含有效顶点坐标' };
  return {
    ok: true,
    kind: 'binary',
    header: cleanHeader(buf),
    triCount,
    tris: out === tris.length ? tris : tris.subarray(0, out),
    keptCount: validTris,
    bounds: [minx, miny, minz, maxx, maxy, maxz],
    volumeMm3: step === 1 ? Math.abs(vol6 / 6) : null,
  };
}

function parseAscii(buf, { maxTris = MAX_PARSE_TRIS } = {}) {
  if (buf.length > MAX_ASCII_BYTES) {
    return { ok: false, error: 'ASCII STL 文件超过 128MB 解析上限' };
  }
  const head = buf.subarray(0, Math.min(512, buf.length)).toString('utf8');
  if (!/^\s*solid\b/i.test(head) || !/\bfacet\b|\bvertex\b/i.test(buf.subarray(0, Math.min(4096, buf.length)).toString('utf8'))) {
    return { ok: false, error: '文件内容不是有效的 STL 模型' };
  }
  const text = buf.toString('utf8');
  const firstLine = (text.slice(0, Math.min(200, text.indexOf('\n') > 0 ? text.indexOf('\n') : 200))).trim();
  const header = firstLine.replace(/^solid\s*/i, '').trim() || null;

  const re = /^\s*vertex\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)/gm;
  const coords = [];
  let minx = Infinity, miny = Infinity, minz = Infinity;
  let maxx = -Infinity, maxy = -Infinity, maxz = -Infinity;
  let m;
  let vertCount = 0;
  const maxVerts = maxTris * 3;
  while ((m = re.exec(text)) !== null) {
    const x = Number(m[1]), y = Number(m[2]), z = Number(m[3]);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    vertCount++;
    if (vertCount <= maxVerts) coords.push(x, y, z);
    if (x < minx) minx = x; if (x > maxx) maxx = x;
    if (y < miny) miny = y; if (y > maxy) maxy = y;
    if (z < minz) minz = z; if (z > maxz) maxz = z;
  }
  const triCount = Math.floor(vertCount / 3);
  if (triCount <= 0) return { ok: false, error: 'ASCII STL 不包含有效三角面' };
  const keptCount = Math.floor(coords.length / 9);
  const tris = new Float32Array(keptCount * 9);
  for (let i = 0; i < keptCount * 9; i++) tris[i] = coords[i];

  let vol6 = 0;
  if (keptCount === triCount) {
    for (let f = 0; f < keptCount; f++) {
      const o = f * 9;
      const ax = tris[o], ay = tris[o + 1], az = tris[o + 2];
      const bx = tris[o + 3], by = tris[o + 4], bz = tris[o + 5];
      const cx = tris[o + 6], cy = tris[o + 7], cz = tris[o + 8];
      vol6 += ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
    }
  }
  return {
    ok: true,
    kind: 'ascii',
    header,
    triCount,
    tris,
    keptCount,
    bounds: [minx, miny, minz, maxx, maxy, maxz],
    volumeMm3: keptCount === triCount ? Math.abs(vol6 / 6) : null,
  };
}

/**
 * 读取并解析 STL 文件，返回与 model3mf.parse3mf 同构的结果对象。
 * 绝不抛异常。
 */
async function parseStl(filePath, { withThumbnail = true, withMeta = true } = {}) {
  const meta = emptyStlMeta();
  try {
    if (!filePath || typeof filePath !== 'string') {
      return { ok: false, error: 'STL 文件路径为空', meta, thumbnail: null };
    }
    let st;
    try { st = fs.statSync(filePath); } catch (_) {
      return { ok: false, error: '找不到 STL 文件：' + filePath, meta, thumbnail: null };
    }
    if (!st.isFile() || st.size <= 0) {
      return { ok: false, error: 'STL 文件为空或不是普通文件', meta, thumbnail: null };
    }
    if (st.size > MAX_FILE_SIZE) {
      return { ok: false, error: 'STL 文件超过 500MB 上限', meta, thumbnail: null };
    }

    const buf = fs.readFileSync(filePath);
    const parsed = isBinaryStl(buf, st.size)
      ? parseBinary(buf)
      : parseAscii(buf);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error || '解析 STL 失败', meta, thumbnail: null };
    }

    if (withMeta !== false) {
      meta.stlKind = parsed.kind;
      meta.stlHeader = parsed.header;
      meta.objectCount = 1;
      meta.buildItemCount = 1;
      meta.triangleCount = parsed.triCount;
      meta.bboxMm = [
        Math.round((parsed.bounds[3] - parsed.bounds[0]) * 100) / 100,
        Math.round((parsed.bounds[4] - parsed.bounds[1]) * 100) / 100,
        Math.round((parsed.bounds[5] - parsed.bounds[2]) * 100) / 100,
      ];
      meta.volumeMm3 = parsed.volumeMm3 != null ? Math.round(parsed.volumeMm3 * 100) / 100 : null;
    }

    let thumbnail = null;
    if (withThumbnail !== false) {
      try {
        const png = renderStlThumbnail(parsed.tris, parsed.keptCount, parsed.bounds);
        if (png && png.length > 0) {
          thumbnail = { data: png, entry: 'stl-render.png', mime: 'image/png' };
          meta.hasThumbnail = true;
          meta.thumbnailEntry = 'stl-render.png';
        }
      } catch (_) { /* 渲染失败静默降级为占位 SVG */ }
    }

    return { ok: true, meta, thumbnail };
  } catch (e) {
    return {
      ok: false,
      error: '解析 STL 失败：' + ((e && e.message) || String(e)),
      meta,
      thumbnail: null,
    };
  }
}

/**
 * 供 shapeprint.js 使用：把 STL 转为索引网格 { V: Float64Array, F: Int32Array, faces }，
 * 使 STL 能与 3MF 跨格式计算几何指纹、识别同款变体。
 */
function loadStlMesh(filePath, { maxFaces = 400000 } = {}) {
  const st = fs.statSync(filePath);
  if (!st.isFile() || st.size <= 0) return null;
  if (st.size > 200 * 1024 * 1024) return { skipped: 'too-large' };
  const buf = fs.readFileSync(filePath);
  const parsed = isBinaryStl(buf, st.size)
    ? parseBinary(buf, { maxTris: maxFaces })
    : parseAscii(buf, { maxTris: maxFaces });
  if (!parsed.ok || !(parsed.keptCount > 0)) return null;

  const faces = parsed.keptCount;
  // 按量化坐标合并重复顶点，保证二面角统计准确
  const vMap = new Map();
  const vs = [];
  const F = new Int32Array(faces * 3);
  const tris = parsed.tris;
  const keyOf = (x, y, z) => Math.round(x * 1e4) + ',' + Math.round(y * 1e4) + ',' + Math.round(z * 1e4);
  for (let f = 0; f < faces; f++) {
    const o = f * 9;
    for (let k = 0; k < 3; k++) {
      const x = tris[o + k * 3], y = tris[o + k * 3 + 1], z = tris[o + k * 3 + 2];
      const key = keyOf(x, y, z);
      let idx = vMap.get(key);
      if (idx === undefined) {
        idx = vs.length / 3;
        vMap.set(key, idx);
        vs.push(x, y, z);
      }
      F[f * 3 + k] = idx;
    }
  }
  return { V: Float64Array.from(vs), F, faces };
}

module.exports = {
  parseStl,
  loadStlMesh,
  isBinaryStl,
  emptyStlMeta,
};
