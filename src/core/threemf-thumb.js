'use strict';
/**
 * PrintShelf · 无内嵌图 3MF 网格流式解析与 3D 缩略图兜底渲染（纯 Node，禁止 require('electron')）。
 *
 * 解决 PinCraft 3D / 第三方工具导出的 3MF 不带 Metadata/plate_1.png 时卡片只显示占位方块的问题：
 *   - 直接从 ZIP 本地头偏移流式解压（zlib.createInflateRaw），174MB+ 超大 3dmodel.model 也能低内存秒级解析；
 *   - 支持单文件 3D/3dmodel.model 与 Bambu 多文件 3D/Objects/*.model，兼容 <build>/<components> 矩阵变换；
 *   - 自动提取 <basematerials> / <m:colorgroup> 逐面配色与项目耗材色，复用 stl-thumb.js 输出 320×240 PNG；
 *   - 采用自适应步进 + 半衰抽样池，确保大文件多零件（含独立销钉）全部均匀入镜，绝不 OOM。
 */
const fs = require('fs');
const zlib = require('zlib');
const { renderStlThumbnail } = require('./stl-thumb');

const MAX_STREAM_BYTES = 512 * 1024 * 1024; // 单文件流式解压硬上限 512MB（防 zip bomb）
const MAX_COLLECT_TRIS = 130000;            // 抽样池上限（~4.7MB 坐标 + 0.4MB 颜色）
const TARGET_SAMPLE_TRIS = 100000;          // 估算初始步进目标面数
const SMALL_MAIN_MODEL_LIMIT = 4 * 1024 * 1024;

function normPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/{2,}/g, '/').toLowerCase();
}

function parseHexRgb(hex) {
  if (!hex || typeof hex !== 'string') return null;
  const s = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(s)) return null;
  return [
    parseInt(s.slice(0, 2), 16),
    parseInt(s.slice(2, 4), 16),
    parseInt(s.slice(4, 6), 16),
  ];
}

/** 从标签片段快速取属性值（避免在大文件上跑复杂全局正则） */
function fastAttr(tag, name) {
  const nLen = name.length;
  let pos = 0;
  while (pos < tag.length) {
    const idx = tag.indexOf(name, pos);
    if (idx < 0) return null;
    const prev = idx > 0 ? tag.charCodeAt(idx - 1) : 32;
    // 前一个字符必须是空白（或命名空间冒号 ':' 允许 p:path / m:color）
    if (prev !== 32 && prev !== 9 && prev !== 10 && prev !== 13 && prev !== 58) {
      pos = idx + nLen;
      continue;
    }
    let j = idx + nLen;
    while (j < tag.length && (tag.charCodeAt(j) === 32 || tag.charCodeAt(j) === 9)) j++;
    if (tag.charCodeAt(j) !== 61) { pos = idx + nLen; continue; } // '='
    j++;
    while (j < tag.length && (tag.charCodeAt(j) === 32 || tag.charCodeAt(j) === 9)) j++;
    const q = tag.charCodeAt(j);
    if (q !== 34 && q !== 39) { pos = idx + nLen; continue; } // '"' or "'"
    const end = tag.indexOf(String.fromCharCode(q), j + 1);
    if (end < 0) return null;
    return tag.slice(j + 1, end);
  }
  return null;
}

/** 解析 3MF 12 元矩阵（行主序 4×3 仿射：m00 m01 m02 m10 m11 m12 m20 m21 m22 m30 m31 m32） */
function parseTransform(str) {
  if (!str) return null;
  const parts = str.trim().split(/\s+/);
  if (parts.length !== 12) return null;
  const m = new Float64Array(12);
  for (let i = 0; i < 12; i++) {
    const v = Number(parts[i]);
    if (!Number.isFinite(v)) return null;
    m[i] = v;
  }
  return m;
}

/** 复合两个 3MF 仿射矩阵：先应用 a 再应用 b */
function mulTransform(a, b) {
  if (!a) return b;
  if (!b) return a;
  const o = new Float64Array(12);
  // 3MF 点变换：x' = x*m0 + y*m3 + z*m6 + m9
  for (let r = 0; r < 3; r++) {
    const a0 = a[r * 3], a1 = a[r * 3 + 1], a2 = a[r * 3 + 2];
    o[r * 3]     = a0 * b[0] + a1 * b[3] + a2 * b[6];
    o[r * 3 + 1] = a0 * b[1] + a1 * b[4] + a2 * b[7];
    o[r * 3 + 2] = a0 * b[2] + a1 * b[5] + a2 * b[8];
  }
  o[9]  = a[9] * b[0] + a[10] * b[3] + a[11] * b[6] + b[9];
  o[10] = a[9] * b[1] + a[10] * b[4] + a[11] * b[7] + b[10];
  o[11] = a[9] * b[2] + a[10] * b[5] + a[11] * b[8] + b[11];
  return o;
}

/**
 * 打开 ZIP 条目的只读流：优先用本地头偏移直接流式解压（避免把 174MB 一次性读入内存）。
 * 遇到 ZIP64 或特殊流式描述符无法直读时，安全退回 entry.getData()（限 256MB）。
 */
function openEntryStream(filePath, entry) {
  const header = entry && entry.header;
  if (filePath && header && typeof header.offset === 'number' && header.offset >= 0
    && (header.method === 0 || header.method === 8)
    && header.compressedSize > 0 && header.compressedSize < 0xffffffff) {
    let fd = null;
    try {
      fd = fs.openSync(filePath, 'r');
      const lh = Buffer.alloc(30);
      const n = fs.readSync(fd, lh, 0, 30, header.offset);
      if (n === 30 && lh.readUInt32LE(0) === 0x04034b50) {
        const fnLen = lh.readUInt16LE(26);
        const exLen = lh.readUInt16LE(28);
        const dataStart = header.offset + 30 + fnLen + exLen;
        const dataEnd = dataStart + header.compressedSize - 1;
        fs.closeSync(fd);
        fd = null;
        const raw = fs.createReadStream(filePath, { start: dataStart, end: dataEnd, highWaterMark: 128 * 1024 });
        if (header.method === 8) {
          const inf = zlib.createInflateRaw({ chunkSize: 128 * 1024 });
          raw.on('error', (err) => inf.destroy(err));
          raw.pipe(inf);
          return inf;
        }
        return raw;
      }
    } catch (_) {
      // 回退到 adm-zip 缓冲
    } finally {
      if (fd != null) { try { fs.closeSync(fd); } catch (_) { /* ignore */ } }
    }
  }
  const size = Number(header && header.size) || 0;
  if (size > 256 * 1024 * 1024) return null;
  const buf = entry.getData();
  const { Readable } = require('stream');
  return Readable.from([buf]);
}

/**
 * 解析小体积主 3dmodel.model 中的 <components> / <build> 变换映射，
 * 让多文件 3MF（3D/Objects/*.model）按真实装盘位置组合。
 */
function parseTransformMapFromXml(xml, mainKey) {
  const objComp = new Map(); // objId -> [{ refPath, refId, matrix }]
  const objRe = /<object\b([^>]*)>([\s\S]*?)<\/object>/gi;
  let om;
  while ((om = objRe.exec(xml)) !== null) {
    const id = fastAttr(om[1], 'id');
    if (!id) continue;
    const body = om[2];
    if (!body.includes('<component')) continue;
    const comps = [];
    const cRe = /<component\b([^>]*)\/?>/gi;
    let cm;
    while ((cm = cRe.exec(body)) !== null) {
      const refId = fastAttr(cm[1], 'objectid');
      if (!refId) continue;
      const pAttr = fastAttr(cm[1], 'path');
      const refPath = pAttr ? normPath(pAttr) : mainKey;
      const mat = parseTransform(fastAttr(cm[1], 'transform'));
      comps.push({ refPath, refId, matrix: mat });
    }
    if (comps.length) objComp.set(id, comps);
  }

  // key: `${normPath}#${objectId}` -> Float64Array[] (可能被多次引用，取全部变换)
  const transformsByObj = new Map();
  const addTx = (p, id, mat) => {
    const k = p + '#' + id;
    let arr = transformsByObj.get(k);
    if (!arr) { arr = []; transformsByObj.set(k, arr); }
    if (arr.length < 16) arr.push(mat);
  };

  const buildM = /<build\b[^>]*>([\s\S]*?)<\/build>/i.exec(xml);
  if (buildM) {
    const iRe = /<item\b([^>]*)\/?>/gi;
    let im;
    while ((im = iRe.exec(buildM[1])) !== null) {
      const id = fastAttr(im[1], 'objectid');
      if (!id) continue;
      const itemMat = parseTransform(fastAttr(im[1], 'transform'));
      const comps = objComp.get(id);
      if (comps && comps.length) {
        for (const c of comps) {
          addTx(c.refPath, c.refId, mulTransform(c.matrix, itemMat));
        }
      } else {
        addTx(mainKey, id, itemMat);
      }
    }
  }
  return transformsByObj;
}

/** 固定上限抽样三角形容器（满容自动 2:1 压缩并步进加倍，保证全局零件均匀覆盖） */
class TriangleReservoir {
  constructor(initialStride = 1) {
    this.stride = Math.max(1, initialStride | 0);
    this.seen = 0;
    this.count = 0;
    this.cap = 16384;
    this.tris = new Float32Array(this.cap * 9);
    this.colors = new Uint8Array(this.cap * 3);
    this.hasAnyColor = false;
    this.minx = Infinity; this.miny = Infinity; this.minz = Infinity;
    this.maxx = -Infinity; this.maxy = -Infinity; this.maxz = -Infinity;
  }

  _grow() {
    const nextCap = Math.min(MAX_COLLECT_TRIS, this.cap * 2);
    const nt = new Float32Array(nextCap * 9);
    nt.set(this.tris.subarray(0, this.count * 9));
    this.tris = nt;
    const nc = new Uint8Array(nextCap * 3);
    nc.set(this.colors.subarray(0, this.count * 3));
    this.colors = nc;
    this.cap = nextCap;
  }

  _compactHalf() {
    let w = 0;
    for (let r = 0; r < this.count; r += 2) {
      if (w !== r) {
        const ro = r * 9, wo = w * 9;
        for (let k = 0; k < 9; k++) this.tris[wo + k] = this.tris[ro + k];
        const rco = r * 3, wco = w * 3;
        this.colors[wco] = this.colors[rco];
        this.colors[wco + 1] = this.colors[rco + 1];
        this.colors[wco + 2] = this.colors[rco + 2];
      }
      w++;
    }
    this.count = w;
    this.stride *= 2;
  }

  push(ax, ay, az, bx, by, bz, cx, cy, cz, rgb) {
    // 包围盒始终记录真实顶点范围，即使该面被步进跳过也不裁切模型边界
    if (ax < this.minx) this.minx = ax; if (ax > this.maxx) this.maxx = ax;
    if (ay < this.miny) this.miny = ay; if (ay > this.maxy) this.maxy = ay;
    if (az < this.minz) this.minz = az; if (az > this.maxz) this.maxz = az;
    if (bx < this.minx) this.minx = bx; if (bx > this.maxx) this.maxx = bx;
    if (by < this.miny) this.miny = by; if (by > this.maxy) this.maxy = by;
    if (bz < this.minz) this.minz = bz; if (bz > this.maxz) this.maxz = bz;
    if (cx < this.minx) this.minx = cx; if (cx > this.maxx) this.maxx = cx;
    if (cy < this.miny) this.miny = cy; if (cy > this.maxy) this.maxy = cy;
    if (cz < this.minz) this.minz = cz; if (cz > this.maxz) this.maxz = cz;

    const idx = this.seen++;
    if (this.stride > 1 && (idx % this.stride) !== 0) return;

    if (this.count >= this.cap) {
      if (this.cap < MAX_COLLECT_TRIS) this._grow();
      else this._compactHalf();
    }
    const o = this.count * 9;
    this.tris[o] = ax; this.tris[o + 1] = ay; this.tris[o + 2] = az;
    this.tris[o + 3] = bx; this.tris[o + 4] = by; this.tris[o + 5] = bz;
    this.tris[o + 6] = cx; this.tris[o + 7] = cy; this.tris[o + 8] = cz;

    const co = this.count * 3;
    if (rgb) {
      this.colors[co] = rgb[0];
      this.colors[co + 1] = rgb[1];
      this.colors[co + 2] = rgb[2];
      this.hasAnyColor = true;
    } else {
      // 未着色零件（例如独立销钉）用干净浅灰，与主彩件搭配协调
      this.colors[co] = 196;
      this.colors[co + 1] = 202;
      this.colors[co + 2] = 212;
    }
    this.count++;
  }
}

/**
 * 流式扫描单个 .model XML 条目，提取材质色表、顶点与三角面写入 reservoir。
 * 逐块扫描标签，内存占用与文件总大小无关（174MB 模型峰值 < 20MB）。
 */
function streamModelEntry(filePath, entry, entryKey, reservoir, sharedMats, transformsByObj, extruderColors, objExtruderMap, budget) {
  return new Promise((resolve) => {
    const stream = openEntryStream(filePath, entry);
    if (!stream) { resolve(); return; }

    let leftover = '';
    let curMatId = null;
    let curObjId = null;
    let curObjPid = null;
    let curObjDefaultRgb = null;
    let curTransforms = [null];

    // 当前 <mesh> 的顶点池（动态扩容 Float32Array，</mesh> 立即释放）
    let verts = new Float32Array(4096 * 3);
    let vCount = 0;

    const ensureVertCap = () => {
      if (vCount * 3 + 3 <= verts.length) return;
      const next = new Float32Array(verts.length * 2);
      next.set(verts);
      verts = next;
    };

    const resolveMatColor = (pid, pindex) => {
      if (!pid || pindex == null) return null;
      const list = sharedMats.get(pid);
      if (!list || !list.length) return null;
      const i = parseInt(pindex, 10);
      return (i >= 0 && i < list.length) ? list[i] : null;
    };

    const processTag = (tag) => {
      if (tag.length < 3) return;
      const c1 = tag.charCodeAt(1);
      // 闭合标签 </...>
      if (c1 === 47) {
        if (tag.startsWith('</basematerials') || tag.startsWith('</m:colorgroup') || tag.startsWith('</colorgroup')) {
          curMatId = null;
        } else if (tag.startsWith('</mesh')) {
          // 释放已解析完的顶点缓冲
          verts = new Float32Array(1024 * 3);
          vCount = 0;
        } else if (tag.startsWith('</object')) {
          curObjId = null;
          curObjPid = null;
          curObjDefaultRgb = null;
          curTransforms = [null];
        }
        return;
      }

      // 最热路径放最前面：<vertex .../> 与 <triangle .../>
      if (c1 === 118 && tag.startsWith('<vertex')) { // 'v'
        const x = Number(fastAttr(tag, 'x'));
        const y = Number(fastAttr(tag, 'y'));
        const z = Number(fastAttr(tag, 'z'));
        if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
          ensureVertCap();
          const vo = vCount * 3;
          verts[vo] = x; verts[vo + 1] = y; verts[vo + 2] = z;
          vCount++;
        }
        return;
      }

      if (c1 === 116 && tag.startsWith('<triangle')) { // 't'
        const v1 = parseInt(fastAttr(tag, 'v1'), 10);
        const v2 = parseInt(fastAttr(tag, 'v2'), 10);
        const v3 = parseInt(fastAttr(tag, 'v3'), 10);
        if (!(v1 >= 0 && v1 < vCount && v2 >= 0 && v2 < vCount && v3 >= 0 && v3 < vCount)) return;

        const pid = fastAttr(tag, 'pid') || curObjPid;
        const p1 = fastAttr(tag, 'p1');
        let rgb = resolveMatColor(pid, p1) || curObjDefaultRgb;
        if (!rgb && extruderColors.length) {
          const pc = fastAttr(tag, 'paint_color');
          if (pc && pc.length) {
            // Bambu paint_color 首十六进制位可粗略指示涂色槽位（4=1号, 8=2号, C=3号等）
            const firstNib = parseInt(pc[0], 16);
            if (firstNib >= 4) {
              const slot = Math.min(extruderColors.length - 1, Math.max(0, (firstNib >> 2) - 1));
              rgb = extruderColors[slot] || null;
            }
          }
        }

        const i1 = v1 * 3, i2 = v2 * 3, i3 = v3 * 3;
        const x1 = verts[i1], y1 = verts[i1 + 1], z1 = verts[i1 + 2];
        const x2 = verts[i2], y2 = verts[i2 + 1], z2 = verts[i2 + 2];
        const x3 = verts[i3], y3 = verts[i3 + 1], z3 = verts[i3 + 2];

        for (let ti = 0; ti < curTransforms.length; ti++) {
          const m = curTransforms[ti];
          if (!m) {
            reservoir.push(x1, y1, z1, x2, y2, z2, x3, y3, z3, rgb);
          } else {
            reservoir.push(
              x1 * m[0] + y1 * m[3] + z1 * m[6] + m[9],
              x1 * m[1] + y1 * m[4] + z1 * m[7] + m[10],
              x1 * m[2] + y1 * m[5] + z1 * m[8] + m[11],
              x2 * m[0] + y2 * m[3] + z2 * m[6] + m[9],
              x2 * m[1] + y2 * m[4] + z2 * m[7] + m[10],
              x2 * m[2] + y2 * m[5] + z2 * m[8] + m[11],
              x3 * m[0] + y3 * m[3] + z3 * m[6] + m[9],
              x3 * m[1] + y3 * m[4] + z3 * m[7] + m[10],
              x3 * m[2] + y3 * m[5] + z3 * m[8] + m[11],
              rgb
            );
          }
        }
        return;
      }

      if (tag.startsWith('<basematerials') || tag.startsWith('<m:colorgroup') || tag.startsWith('<colorgroup')) {
        curMatId = fastAttr(tag, 'id');
        if (curMatId && !sharedMats.has(curMatId)) sharedMats.set(curMatId, []);
        return;
      }

      if (curMatId && (tag.startsWith('<base ') || tag.startsWith('<base\t') || tag.startsWith('<m:color') || tag.startsWith('<color'))) {
        const hex = fastAttr(tag, 'displaycolor') || fastAttr(tag, 'color');
        const list = sharedMats.get(curMatId);
        if (list) list.push(parseHexRgb(hex));
        return;
      }

      if (tag.startsWith('<object')) {
        curObjId = fastAttr(tag, 'id');
        curObjPid = fastAttr(tag, 'pid');
        const pindex = fastAttr(tag, 'pindex');
        curObjDefaultRgb = resolveMatColor(curObjPid, pindex);
        if (!curObjDefaultRgb && curObjId && objExtruderMap.has(curObjId) && extruderColors.length) {
          const ex = objExtruderMap.get(curObjId);
          curObjDefaultRgb = extruderColors[ex - 1] || null;
        }
        const txList = curObjId ? transformsByObj.get(entryKey + '#' + curObjId) : null;
        curTransforms = (txList && txList.length) ? txList : [null];
        vCount = 0;
      }
    };

    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      resolve();
    };

    stream.on('data', (chunk) => {
      if (finished) return;
      budget.bytes += chunk.length;
      if (budget.bytes > MAX_STREAM_BYTES) {
        try { stream.destroy(); } catch (_) { /* ignore */ }
        done();
        return;
      }
      const str = leftover + chunk.toString('utf8');
      let pos = 0;
      while (pos < str.length) {
        const lt = str.indexOf('<', pos);
        if (lt < 0) { leftover = ''; return; }
        const gt = str.indexOf('>', lt + 1);
        if (gt < 0) {
          // 标签跨 chunk 边界，留到下一块拼接
          leftover = str.slice(lt);
          return;
        }
        processTag(str.slice(lt, gt + 1));
        pos = gt + 1;
      }
      leftover = '';
    });

    stream.on('end', done);
    stream.on('error', done);
    stream.on('close', done);
  });
}

/** 从 Metadata/project_settings.config 与 model_settings.config 提取对象挤出机配色 */
function extractExtruderPalette(entries) {
  const extruderColors = [];
  const objExtruderMap = new Map();
  try {
    const proj = entries.find((e) => e && !e.isDirectory && normPath(e.entryName) === 'metadata/project_settings.config');
    if (proj && (Number(proj.header && proj.header.size) || 0) <= 4 * 1024 * 1024) {
      const j = JSON.parse(proj.getData().toString('utf8'));
      const arr = j && (j.filament_colour || j.filament_color);
      if (Array.isArray(arr)) {
        for (const c of arr) extruderColors.push(parseHexRgb(c));
      }
    }
  } catch (_) { /* 降级 */ }

  try {
    const ms = entries.find((e) => e && !e.isDirectory && normPath(e.entryName) === 'metadata/model_settings.config');
    if (ms && (Number(ms.header && ms.header.size) || 0) <= 4 * 1024 * 1024) {
      const txt = ms.getData().toString('utf8');
      const obRe = /<object\b([^>]*)>([\s\S]*?)<\/object>/gi;
      let m;
      while ((m = obRe.exec(txt)) !== null) {
        const id = fastAttr(m[1], 'id');
        if (!id) continue;
        const ex = /key\s*=\s*["']extruder["']\s+value\s*=\s*["'](\d+)["']/i.exec(m[2])
          || /value\s*=\s*["'](\d+)["']\s+key\s*=\s*["']extruder["']/i.exec(m[2]);
        if (ex) {
          const slot = parseInt(ex[1], 10);
          if (slot >= 1) objExtruderMap.set(id, slot);
        }
      }
    }
  } catch (_) { /* 降级 */ }

  return { extruderColors, objExtruderMap };
}

/**
 * 为无内嵌缩略图的 3MF 生成 320×240 PNG 缩略图。
 * 绝不向外抛异常；无法解析或无几何时返回 null。
 */
async function render3mfThumbnail(filePath, entries, opts = {}) {
  try {
    if (!Array.isArray(entries) || !entries.length) return null;
    const modelEntries = entries.filter((e) => {
      if (!e || e.isDirectory) return false;
      const k = normPath(e.entryName);
      return k.endsWith('.model') || k.endsWith('.3dmodel');
    });
    if (!modelEntries.length) return null;

    // 优先先扫 3D/3dmodel.model，再扫 3D/Objects/*.model
    modelEntries.sort((a, b) => {
      const ka = normPath(a.entryName);
      const kb = normPath(b.entryName);
      if (ka === '3d/3dmodel.model') return -1;
      if (kb === '3d/3dmodel.model') return 1;
      return ka.localeCompare(kb);
    });

    // 估算总未压缩字节数，提前确定均匀抽样步进（避免大文件前半段塞满抽样池）
    let totalModelBytes = 0;
    for (const e of modelEntries) {
      totalModelBytes += Math.max(0, Number(e.header && e.header.size) || 0);
    }
    const estTris = Math.floor(totalModelBytes / 75);
    const initialStride = estTris > TARGET_SAMPLE_TRIS ? Math.max(1, Math.floor(estTris / TARGET_SAMPLE_TRIS)) : 1;

    // 若主 3dmodel.model 体积较小（多文件 Bambu 3MF），先解析 <build>/<components> 矩阵变换
    let transformsByObj = new Map();
    const mainEntry = modelEntries.find((e) => normPath(e.entryName) === '3d/3dmodel.model');
    if (mainEntry) {
      const mainSize = Number(mainEntry.header && mainEntry.header.size) || 0;
      if (mainSize > 0 && mainSize <= SMALL_MAIN_MODEL_LIMIT) {
        try {
          const mainXml = mainEntry.getData().toString('utf8');
          transformsByObj = parseTransformMapFromXml(mainXml, '3d/3dmodel.model');
        } catch (_) { /* 忽略变换，按原坐标渲染 */ }
      }
    }

    const { extruderColors, objExtruderMap } = extractExtruderPalette(entries);
    const reservoir = new TriangleReservoir(initialStride);
    const sharedMats = new Map();
    const budget = { bytes: 0 };

    for (const entry of modelEntries) {
      if (budget.bytes >= MAX_STREAM_BYTES) break;
      await streamModelEntry(
        filePath, entry, normPath(entry.entryName),
        reservoir, sharedMats, transformsByObj,
        extruderColors, objExtruderMap, budget
      );
    }

    // 封闭三维体至少需要 4 个三角面（四面体），过滤极简占位/退化单面网格
    if (!(reservoir.count >= 4) || !Number.isFinite(reservoir.minx)) return null;

    const bounds = [
      reservoir.minx, reservoir.miny, reservoir.minz,
      reservoir.maxx, reservoir.maxy, reservoir.maxz,
    ];
    const png = renderStlThumbnail(
      reservoir.tris.subarray(0, reservoir.count * 9),
      reservoir.count,
      bounds,
      {
        width: opts.width || 320,
        height: opts.height || 240,
        triColors: reservoir.hasAnyColor ? reservoir.colors.subarray(0, reservoir.count * 3) : null,
      }
    );
    if (!png || !png.length) return null;
    return {
      entry: '__rendered_3d__',
      data: png,
      mime: 'image/png',
    };
  } catch (_) {
    return null;
  }
}

module.exports = {
  render3mfThumbnail,
};
