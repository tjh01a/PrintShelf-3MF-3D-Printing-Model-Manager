'use strict';
/**
 * PrintShelf · 原生 STEP / STP（ISO-10303-21 CAD B-Rep）只读解析（纯 Node，禁止 require('electron')）。
 *
 * 与 model3mf.parse3mf / modelstl.parseStl / modelglb.parseGlb 保持严格同构的输出契约：
 *   - 绝不向外抛异常，失败一律收敛为 { ok:false, error, meta, thumbnail:null }
 *   - 按需懒加载 occt-import-js（OpenCASCADE WASM）：库里无 .stp/.step 时零内存开销
 *   - 快速预检 ISO-10303-21 头并提取导出 CAD 软件 / 作者 / 零件名
 *   - 使用预览级三角化（bounding_box_ratio）计算包围盒（bboxMm）、零件数与三角面数，
 *     并保留 CAD 零件/面原生配色送入 renderStlThumbnail 生成 320×240 PNG 缩略图
 */
const fs = require('fs');
const { MAX_FILE_SIZE } = require('./constants');
const { renderStlThumbnail } = require('./stl-thumb');

const MAX_STEP_BYTES = Math.min(MAX_FILE_SIZE, 128 * 1024 * 1024); // 128MB，避免 32 位 WASM 内存溢出
const MAX_RASTER_TRIS = 120000;
const HEADER_PEEK_BYTES = 16 * 1024;
const DEFAULT_CAD_RGB = [176, 190, 206]; // 无着色零件时的默认素瓷蓝灰

let occtPromise = null;

function getOcct() {
  if (!occtPromise) {
    occtPromise = Promise.resolve().then(() => {
      const initOcct = require('occt-import-js');
      return initOcct();
    }).catch((e) => {
      occtPromise = null;
      throw e;
    });
  }
  return occtPromise;
}

function emptyStepMeta() {
  return {
    format: 'step',
    stepSchema: null,
    cadSoftware: null,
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
    vertexCount: 0,
    bboxMm: null,
    volumeMm3: null,
  };
}

function cleanStepStr(s, maxLen = 120) {
  if (!s) return null;
  const t = String(s)
    .replace(/''/g, "'")
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t || t === '$' || t === '*' || /^unknown$/i.test(t) || /^none$/i.test(t)) return null;
  return t.slice(0, maxLen);
}

/** 从 STEP HEADER 段解析 FILE_NAME / FILE_SCHEMA 的轻量元信息 */
function parseStepHeaderText(headText) {
  const out = { title: null, designer: null, cadSoftware: null, stepSchema: null };
  if (!headText) return out;

  const schemaM = /FILE_SCHEMA\s*\(\s*\(\s*'([^']+)'/i.exec(headText);
  if (schemaM) out.stepSchema = cleanStepStr(schemaM[1], 60);

  // FILE_NAME(name, time_stamp, (author), (organization), preprocessor_version, originating_system, authorization)
  const fnM = /FILE_NAME\s*\(([\s\S]*?)\)\s*;/i.exec(headText);
  if (fnM) {
    const body = fnM[1];
    // 提取顶层单引号字段与括弧列表
    const tokens = [];
    let i = 0;
    while (i < body.length) {
      while (i < body.length && /[\s,]/.test(body[i])) i++;
      if (i >= body.length) break;
      if (body[i] === "'") {
        let j = i + 1;
        let val = '';
        while (j < body.length) {
          if (body[j] === "'") {
            if (body[j + 1] === "'") { val += "'"; j += 2; continue; }
            j++;
            break;
          }
          val += body[j++];
        }
        tokens.push(val);
        i = j;
      } else if (body[i] === '(') {
        let depth = 1;
        let j = i + 1;
        let inStr = false;
        while (j < body.length && depth > 0) {
          const ch = body[j];
          if (ch === "'") {
            if (inStr && body[j + 1] === "'") { j += 2; continue; }
            inStr = !inStr;
          } else if (!inStr) {
            if (ch === '(') depth++;
            else if (ch === ')') depth--;
          }
          j++;
        }
        const inner = body.slice(i + 1, j - 1);
        const firstStr = /'((?:''|[^'])*)'/.exec(inner);
        tokens.push(firstStr ? firstStr[1] : '');
        i = j;
      } else {
        let j = i;
        while (j < body.length && body[j] !== ',') j++;
        tokens.push(body.slice(i, j).trim());
        i = j;
      }
    }
    // tokens: [0]=name, [1]=time, [2]=author, [3]=org, [4]=preprocessor, [5]=originating_system
    if (tokens[0]) {
      const rawName = cleanStepStr(tokens[0], 120);
      // 去掉纯路径前缀（有些 CAD 会把 C:\...\foo.stp 写进 FILE_NAME）
      if (rawName) {
        const base = rawName.replace(/^.*[\\/]/, '').replace(/\.(stp|step)$/i, '').trim();
        if (base) out.title = base;
      }
    }
    if (tokens[2]) out.designer = cleanStepStr(tokens[2], 80);
    const origin = cleanStepStr(tokens[5], 100) || cleanStepStr(tokens[4], 100);
    if (origin) out.cadSoftware = origin;
  }
  return out;
}

function toRgbBytes(colorArr) {
  if (!Array.isArray(colorArr) || colorArr.length < 3) return null;
  const r0 = Number(colorArr[0]);
  const g0 = Number(colorArr[1]);
  const b0 = Number(colorArr[2]);
  if (!Number.isFinite(r0) || !Number.isFinite(g0) || !Number.isFinite(b0)) return null;
  const scale = (r0 <= 1 && g0 <= 1 && b0 <= 1) ? 255 : 1;
  return [
    Math.max(0, Math.min(255, Math.round(r0 * scale))),
    Math.max(0, Math.min(255, Math.round(g0 * scale))),
    Math.max(0, Math.min(255, Math.round(b0 * scale))),
  ];
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

/**
 * 解析 STEP / STP 文件并可选生成 3D PNG 缩略图。
 * @param {string} filePath
 * @param {{withThumbnail?:boolean, withMeta?:boolean, thumbWidth?:number, thumbHeight?:number}} [opts]
 */
async function parseStep(filePath, opts = {}) {
  const withThumbnail = opts.withThumbnail !== false;
  const meta = emptyStepMeta();

  if (!filePath || typeof filePath !== 'string') {
    return { ok: false, error: '无效的 STEP 文件路径', meta, thumbnail: null };
  }

  let st;
  try {
    st = fs.statSync(filePath);
  } catch (e) {
    return { ok: false, error: '无法访问 STEP 文件：' + (e && e.message ? e.message : String(e)), meta, thumbnail: null };
  }
  if (!st.isFile()) {
    return { ok: false, error: '目标不是普通文件', meta, thumbnail: null };
  }
  if (st.size < 32) {
    return { ok: false, error: 'STEP 文件为空或内容不完整', meta, thumbnail: null };
  }
  if (st.size > MAX_STEP_BYTES) {
    return { ok: false, error: 'STEP 文件超过 128MB 解析上限', meta, thumbnail: null };
  }

  // 先快速读文件头校验 ISO-10303-21，拦截伪造/损坏文件，避免启动 WASM
  let headText = '';
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const peekLen = Math.min(st.size, HEADER_PEEK_BYTES);
    const peekBuf = Buffer.allocUnsafe(peekLen);
    const n = fs.readSync(fd, peekBuf, 0, peekLen, 0);
    headText = peekBuf.subarray(0, n).toString('utf8');
  } catch (e) {
    return { ok: false, error: '读取 STEP 文件头失败：' + (e && e.message ? e.message : String(e)), meta, thumbnail: null };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
  }

  if (!/ISO-10303-21/i.test(headText)) {
    return { ok: false, error: '不是有效的 STEP / STP 文件（缺少 ISO-10303-21 文件头）', meta, thumbnail: null };
  }

  const hdr = parseStepHeaderText(headText);
  if (hdr.title) meta.title = hdr.title;
  if (hdr.designer) meta.designer = hdr.designer;
  if (hdr.cadSoftware) {
    meta.cadSoftware = hdr.cadSoftware;
    meta.slicerVersion = hdr.cadSoftware;
  }
  if (hdr.stepSchema) meta.stepSchema = hdr.stepSchema;

  let fileBuf;
  try {
    fileBuf = fs.readFileSync(filePath);
  } catch (e) {
    return { ok: false, error: '读取 STEP 文件失败：' + (e && e.message ? e.message : String(e)), meta, thumbnail: null };
  }

  let res;
  try {
    const occt = await getOcct();
    res = occt.ReadStepFile(new Uint8Array(fileBuf.buffer, fileBuf.byteOffset, fileBuf.byteLength), {
      linearUnit: 'millimeter',
      linearDeflectionType: 'bounding_box_ratio',
      linearDeflection: 0.004,
      angularDeflection: 0.6,
    });
  } catch (e) {
    return { ok: false, error: 'STEP 几何解析异常：' + (e && e.message ? e.message : String(e)), meta, thumbnail: null };
  }

  if (!res || !res.success || !Array.isArray(res.meshes) || !res.meshes.length) {
    return { ok: false, error: 'STEP 文件不包含可渲染的实体或曲面网格', meta, thumbnail: null };
  }

  // 第一遍：统计总三角面数、顶点数、零件名与精确包围盒
  let totalTris = 0;
  let totalVerts = 0;
  let minx = Infinity, miny = Infinity, minz = Infinity;
  let maxx = -Infinity, maxy = -Infinity, maxz = -Infinity;
  let hasAnyColor = false;
  const objNameSet = new Set();

  for (const mesh of res.meshes) {
    if (!mesh || !mesh.attributes || !mesh.attributes.position || !mesh.attributes.position.array) continue;
    const pos = mesh.attributes.position.array;
    const idx = mesh.index && mesh.index.array ? mesh.index.array : null;
    const vCount = Math.floor(pos.length / 3);
    if (vCount <= 0) continue;
    const tCount = idx ? Math.floor(idx.length / 3) : Math.floor(vCount / 3);
    if (tCount <= 0) continue;

    totalVerts += vCount;
    totalTris += tCount;

    const nm = cleanStepStr(mesh.name, 80);
    if (nm && objNameSet.size < 64) objNameSet.add(nm);

    if (toRgbBytes(mesh.color)) hasAnyColor = true;
    else if (Array.isArray(mesh.brep_faces) && mesh.brep_faces.some((bf) => bf && toRgbBytes(bf.color))) {
      hasAnyColor = true;
    }

    for (let i = 0; i < vCount * 3; i += 3) {
      const x = pos[i], y = pos[i + 1], z = pos[i + 2];
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      if (x < minx) minx = x; if (x > maxx) maxx = x;
      if (y < miny) miny = y; if (y > maxy) maxy = y;
      if (z < minz) minz = z; if (z > maxz) maxz = z;
    }
  }

  if (!(totalTris > 0) || !Number.isFinite(minx)) {
    return { ok: false, error: 'STEP 网格不包含有效三角面坐标', meta, thumbnail: null };
  }

  meta.objectCount = res.meshes.length;
  meta.buildItemCount = res.meshes.length;
  meta.triangleCount = totalTris;
  meta.vertexCount = totalVerts;
  meta.objNames = Array.from(objNameSet);
  meta.bboxMm = [round1(maxx - minx), round1(maxy - miny), round1(maxz - minz)];

  let thumbnail = null;
  if (withThumbnail) {
    const step = totalTris > MAX_RASTER_TRIS ? Math.ceil(totalTris / MAX_RASTER_TRIS) : 1;
    const cap = Math.ceil(totalTris / step) + 8;
    const tris = new Float32Array(cap * 9);
    const triColors = hasAnyColor ? new Uint8Array(cap * 3) : null;
    let out = 0;
    let kept = 0;
    let globalTriIdx = 0;

    for (const mesh of res.meshes) {
      if (!mesh || !mesh.attributes || !mesh.attributes.position || !mesh.attributes.position.array) continue;
      const pos = mesh.attributes.position.array;
      const idx = mesh.index && mesh.index.array ? mesh.index.array : null;
      const vCount = Math.floor(pos.length / 3);
      const tCount = idx ? Math.floor(idx.length / 3) : Math.floor(vCount / 3);
      if (tCount <= 0) continue;

      const meshRgb = toRgbBytes(mesh.color) || DEFAULT_CAD_RGB;
      const faces = (hasAnyColor && Array.isArray(mesh.brep_faces) && mesh.brep_faces.length) ? mesh.brep_faces : null;
      let faceCursor = 0;

      for (let t = 0; t < tCount; t++) {
        const gIdx = globalTriIdx++;
        if (step > 1 && (gIdx % step !== 0)) continue;
        if (kept >= cap) break;

        let i0, i1, i2;
        if (idx) {
          i0 = idx[t * 3] * 3;
          i1 = idx[t * 3 + 1] * 3;
          i2 = idx[t * 3 + 2] * 3;
        } else {
          i0 = (t * 3) * 3;
          i1 = (t * 3 + 1) * 3;
          i2 = (t * 3 + 2) * 3;
        }
        if (i0 + 2 >= pos.length || i1 + 2 >= pos.length || i2 + 2 >= pos.length) continue;

        const ax = pos[i0], ay = pos[i0 + 1], az = pos[i0 + 2];
        const bx = pos[i1], by = pos[i1 + 1], bz = pos[i1 + 2];
        const cx = pos[i2], cy = pos[i2 + 1], cz = pos[i2 + 2];
        if (!Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(az)
          || !Number.isFinite(bx) || !Number.isFinite(by) || !Number.isFinite(bz)
          || !Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(cz)) {
          continue;
        }

        if (triColors) {
          let rgb = meshRgb;
          if (faces) {
            while (faceCursor < faces.length && faces[faceCursor] && faces[faceCursor].last < t) {
              faceCursor++;
            }
            const bf = faces[faceCursor];
            if (bf && bf.first <= t && t <= bf.last) {
              const fRgb = toRgbBytes(bf.color);
              if (fRgb) rgb = fRgb;
            }
          }
          const co = kept * 3;
          triColors[co] = rgb[0];
          triColors[co + 1] = rgb[1];
          triColors[co + 2] = rgb[2];
        }

        tris[out++] = ax; tris[out++] = ay; tris[out++] = az;
        tris[out++] = bx; tris[out++] = by; tris[out++] = bz;
        tris[out++] = cx; tris[out++] = cy; tris[out++] = cz;
        kept++;
      }
    }

    if (kept > 0) {
      try {
        const png = renderStlThumbnail(tris, kept, [minx, miny, minz, maxx, maxy, maxz], {
          width: opts.thumbWidth || 320,
          height: opts.thumbHeight || 240,
          triColors,
        });
        if (png && png.length) {
          thumbnail = { entry: 'step-render.png', mime: 'image/png', data: png };
          meta.hasThumbnail = true;
          meta.thumbnailEntry = 'step-render.png';
        }
      } catch (_) {
        thumbnail = null;
      }
    }
  }

  return { ok: true, meta, thumbnail };
}

module.exports = {
  parseStep,
  parseStepHeaderText,
  emptyStepMeta,
  MAX_STEP_BYTES,
};
