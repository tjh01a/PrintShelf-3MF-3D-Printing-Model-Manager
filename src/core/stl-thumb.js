'use strict';
/**
 * PrintShelf · 纯 Node STL 3D 软件光栅化缩略图生成器（零外部依赖，禁止 require('electron')）。
 *
 * 输入：扁平三角面顶点 Float32Array（每面 9 个 float：ax,ay,az, bx,by,bz, cx,cy,cz）+ 包围盒。
 * 输出：标准 PNG Buffer（320×240，柔和棚拍渐变底 + 3/4 等轴视角 + Z-Buffer 三点光照）。
 * 性能：超过 MAX_RASTER_TRIS 自动按步进抽样，单张耗时约 15–50ms，可安全运行在 scan-worker 线程。
 */
const zlib = require('zlib');

const DEFAULT_W = 320;
const DEFAULT_H = 240;
const MAX_RASTER_TRIS = 120000;

// ---- PNG CRC32 ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([lenBuf, body, crcBuf]);
}

/** 把 RGBA Uint8Array 编码为标准 RGB/RGBA PNG Buffer */
function encodePng(rgba, w, h) {
  const stride = w * 4;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    const dst = y * (stride + 1);
    raw[dst] = 0; // filter: None
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), dst + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function clampByte(v) {
  return v <= 0 ? 0 : (v >= 255 ? 255 : (v + 0.5) | 0);
}

/**
 * 渲染 STL 网格为透明底 PNG Buffer。
 * @param {Float32Array} tris 每面 9 个 float（ax,ay,az,bx,by,bz,cx,cy,cz）
 * @param {number} triCount 三角面数
 * @param {[number,number,number,number,number,number]} bounds [minx,miny,minz,maxx,maxy,maxz]
 * @param {{width?:number,height?:number}} [opts]
 * @returns {Buffer|null}
 */
function renderStlThumbnail(tris, triCount, bounds, opts = {}) {
  if (!tris || !(triCount > 0) || !bounds || bounds.length < 6) return null;
  const w = Math.max(64, Math.min(640, Number(opts.width) || DEFAULT_W));
  const h = Math.max(64, Math.min(640, Number(opts.height) || DEFAULT_H));

  const [minx, miny, minz, maxx, maxy, maxz] = bounds;
  const cx = (minx + maxx) * 0.5;
  const cy = (miny + maxy) * 0.5;
  const cz = (minz + maxz) * 0.5;

  // 等轴 3/4 视角（Z 向上，先绕 Z 转 38°，再抬高仰角 26°）
  const az = 38 * Math.PI / 180;
  const el = 26 * Math.PI / 180;
  const caz = Math.cos(az), saz = Math.sin(az);
  const cel = Math.cos(el), sel = Math.sin(el);

  // 用包围盒 8 个角点精确计算投影后的屏幕范围，保证任何长宽比都不裁边
  let pMinX = Infinity, pMaxX = -Infinity, pMinY = Infinity, pMaxY = -Infinity;
  for (let ix = 0; ix < 2; ix++) {
    const x = (ix ? maxx : minx) - cx;
    for (let iy = 0; iy < 2; iy++) {
      const y = (iy ? maxy : miny) - cy;
      for (let iz = 0; iz < 2; iz++) {
        const z = (iz ? maxz : minz) - cz;
        const rx = x * caz - y * saz;
        const ry = x * saz + y * caz;
        const py = z * cel - ry * sel;
        if (rx < pMinX) pMinX = rx;
        if (rx > pMaxX) pMaxX = rx;
        if (py < pMinY) pMinY = py;
        if (py > pMaxY) pMaxY = py;
      }
    }
  }
  const spanX = Math.max(1e-6, pMaxX - pMinX);
  const spanY = Math.max(1e-6, pMaxY - pMinY);
  const scale = Math.min((w * 0.76) / spanX, (h * 0.76) / spanY);
  const pMidX = (pMinX + pMaxX) * 0.5;
  const pMidY = (pMinY + pMaxY) * 0.5;
  const offX = w * 0.5 - pMidX * scale;
  const offY = h * 0.5 + pMidY * scale;

  const rgba = new Uint8Array(w * h * 4);
  // 透明底（alpha=0）：模型直接浮在卡片原生底色上，浅色/深色主题与宽/竖拼贴卡都无接缝

  const zbuf = new Float32Array(w * h);
  zbuf.fill(-1e30);

  // 相机空间三点光源（已归一化）
  const l1x = 0.48, l1y = 0.62, l1z = 0.62;  // 主光：右上前
  const l2x = -0.64, l2y = 0.25, l2z = 0.72; // 冷补光：左前
  const l3x = 0.15, l3y = -0.58, l3z = 0.80; // 底部轻反光

  const step = triCount > MAX_RASTER_TRIS ? Math.ceil(triCount / MAX_RASTER_TRIS) : 1;
  const triColors = opts.triColors && opts.triColors.length >= triCount * 3 ? opts.triColors : null;
  let keptTris = 0;
  let subPixelTris = 0;

  for (let f = 0; f < triCount; f += step) {
    const o = f * 9;
    const x0 = tris[o] - cx,     y0 = tris[o + 1] - cy, z0 = tris[o + 2] - cz;
    const x1 = tris[o + 3] - cx, y1 = tris[o + 4] - cy, z1 = tris[o + 5] - cz;
    const x2 = tris[o + 6] - cx, y2 = tris[o + 7] - cy, z2 = tris[o + 8] - cz;

    // 旋转到视图空间（x 右，y 上，z 指向观察者）
    const r0x = x0 * caz - y0 * saz, r0y = x0 * saz + y0 * caz;
    const vx0 = r0x, vy0 = z0 * cel - r0y * sel, vz0 = z0 * sel + r0y * cel;

    const r1x = x1 * caz - y1 * saz, r1y = x1 * saz + y1 * caz;
    const vx1 = r1x, vy1 = z1 * cel - r1y * sel, vz1 = z1 * sel + r1y * cel;

    const r2x = x2 * caz - y2 * saz, r2y = x2 * saz + y2 * caz;
    const vx2 = r2x, vy2 = z2 * cel - r2y * sel, vz2 = z2 * sel + r2y * cel;

    // 视图空间法线
    const e1x = vx1 - vx0, e1y = vy1 - vy0, e1z = vz1 - vz0;
    const e2x = vx2 - vx0, e2y = vy2 - vy0, e2z = vz2 - vz0;
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const nlen = Math.hypot(nx, ny, nz);
    if (!(nlen > 1e-12)) continue;
    nx /= nlen; ny /= nlen; nz /= nlen;
    // 双面容错：STL 偶有翻转法线，统一朝向相机以免黑面
    if (nz < 0) { nx = -nx; ny = -ny; nz = -nz; }

    // 素瓷灰蓝质感光照（干净、立体、有微高光）
    const d1 = Math.max(0, nx * l1x + ny * l1y + nz * l1z);
    const d2 = Math.max(0, nx * l2x + ny * l2y + nz * l2z);
    const d3 = Math.max(0, nx * l3x + ny * l3y + nz * l3z);
    // Blinn-Phong 柔和镜面高光（半角向量 H = normalize(L1 + (0,0,1))）
    const hx = l1x, hy = l1y, hz = l1z + 1;
    const hlen = Math.hypot(hx, hy, hz) || 1;
    const spec = Math.pow(Math.max(0, (nx * hx + ny * hy + nz * hz) / hlen), 24) * 0.24;
    // 边缘轮廓微亮（Fresnel）
    const rim = Math.pow(1 - Math.min(1, nz), 2.4) * 0.14;

    const amb = 0.24;
    let sr, sg, sb;
    if (triColors) {
      const co = f * 3;
      const cr = triColors[co];
      const cg = triColors[co + 1];
      const cb = triColors[co + 2];
      // 带原生配色的 3MF：保持色彩还原并叠加立体三点光照与柔和反光
      const lit = amb + d1 * 0.64 + d2 * 0.22 + d3 * 0.08;
      const hi = spec * 175 + rim * 40;
      sr = clampByte(cr * lit + hi);
      sg = clampByte(cg * lit + hi);
      sb = clampByte(cb * lit + hi);
    } else {
      sr = clampByte((amb * 0.94 + d1 * 0.62 + d2 * 0.22 + d3 * 0.08 + spec + rim * 0.9) * 198 + 26);
      sg = clampByte((amb * 0.97 + d1 * 0.63 + d2 * 0.25 + d3 * 0.09 + spec + rim * 0.95) * 208 + 28);
      sb = clampByte((amb * 1.04 + d1 * 0.65 + d2 * 0.30 + d3 * 0.10 + spec + rim) * 226 + 30);
    }

    // 投影到屏幕坐标
    const sx0 = vx0 * scale + offX, sy0 = offY - vy0 * scale;
    const sx1 = vx1 * scale + offX, sy1 = offY - vy1 * scale;
    const sx2 = vx2 * scale + offX, sy2 = offY - vy2 * scale;

    const area = (sx1 - sx0) * (sy2 - sy0) - (sx2 - sx0) * (sy1 - sy0);
    const absArea = Math.abs(area);
    keptTris++;

    // 高模/亚像素三角面：不再直接丢弃（否则 100w+ 面手办会碎成点云），
    // 改为在质心处按 Z-Buffer 写入带法线光照的实心像素簇，保持雕塑轮廓饱满。
    if (absArea < 1.2) {
      subPixelTris++;
      const cpx = Math.round((sx0 + sx1 + sx2) / 3);
      const cpy = Math.round((sy0 + sy1 + sy2) / 3);
      const czv = (vz0 + vz1 + vz2) / 3;
      if (cpx >= 0 && cpx < w && cpy >= 0 && cpy < h) {
        for (let dy = -1; dy <= 1; dy++) {
          const py = cpy + dy;
          if (py < 0 || py >= h) continue;
          const rowOff = py * w;
          for (let dx = -1; dx <= 1; dx++) {
            if (dx !== 0 && dy !== 0 && absArea < 0.3) continue; // 极小面用十字 5 像素避免过胖
            const px = cpx + dx;
            if (px < 0 || px >= w) continue;
            const idx = rowOff + px;
            if (czv > zbuf[idx]) {
              zbuf[idx] = czv;
              const pOff = idx * 4;
              rgba[pOff] = sr;
              rgba[pOff + 1] = sg;
              rgba[pOff + 2] = sb;
              rgba[pOff + 3] = 255;
            }
          }
        }
      }
      continue;
    }
    const invArea = 1 / area;

    const minPx = Math.max(0, Math.floor(Math.min(sx0, sx1, sx2)));
    const maxPx = Math.min(w - 1, Math.ceil(Math.max(sx0, sx1, sx2)));
    const minPy = Math.max(0, Math.floor(Math.min(sy0, sy1, sy2)));
    const maxPy = Math.min(h - 1, Math.ceil(Math.max(sy0, sy1, sy2)));
    if (minPx > maxPx || minPy > maxPy) continue;

    for (let py = minPy; py <= maxPy; py++) {
      const cyP = py + 0.5;
      const rowOff = py * w;
      for (let px = minPx; px <= maxPx; px++) {
        const cxP = px + 0.5;
        const w0 = ((sx1 - cxP) * (sy2 - cyP) - (sx2 - cxP) * (sy1 - cyP)) * invArea;
        if (w0 < -1e-4) continue;
        const w1 = ((sx2 - cxP) * (sy0 - cyP) - (sx0 - cxP) * (sy2 - cyP)) * invArea;
        if (w1 < -1e-4) continue;
        const w2 = 1 - w0 - w1;
        if (w2 < -1e-4) continue;

        const z = w0 * vz0 + w1 * vz1 + w2 * vz2;
        const idx = rowOff + px;
        if (z > zbuf[idx]) {
          zbuf[idx] = z;
          const pOff = idx * 4;
          rgba[pOff] = sr;
          rgba[pOff + 1] = sg;
          rgba[pOff + 2] = sb;
          rgba[pOff + 3] = 255;
        }
      }
    }
  }

  // 针对高模点云状抽样结果做两轮轻量邻域补洞（仅填内部微小针孔，不糊外轮廓）
  if (keptTris > 0 && subPixelTris > keptTris * 0.2) {
    const tmpRgba = new Uint8Array(rgba.length);
    for (let pass = 0; pass < 2; pass++) {
      tmpRgba.set(rgba);
      const minNeighbors = pass === 0 ? 2 : 3;
      for (let y = 1; y < h - 1; y++) {
        const row = y * w;
        for (let x = 1; x < w - 1; x++) {
          const idx = row + x;
          const pOff = idx * 4;
          if (rgba[pOff + 3] !== 0) continue;
          let cnt = 0, rr = 0, gg = 0, bb = 0;
          const nOffs = [(idx - 1) * 4, (idx + 1) * 4, (idx - w) * 4, (idx + w) * 4];
          for (let k = 0; k < 4; k++) {
            const no = nOffs[k];
            if (rgba[no + 3] === 255) {
              cnt++; rr += rgba[no]; gg += rgba[no + 1]; bb += rgba[no + 2];
            }
          }
          if (cnt >= minNeighbors) {
            tmpRgba[pOff] = Math.round(rr / cnt);
            tmpRgba[pOff + 1] = Math.round(gg / cnt);
            tmpRgba[pOff + 2] = Math.round(bb / cnt);
            tmpRgba[pOff + 3] = 255;
          }
        }
      }
      rgba.set(tmpRgba);
    }
  }

  return encodePng(rgba, w, h);
}

module.exports = {
  renderStlThumbnail,
  encodePng,
  DEFAULT_W,
  DEFAULT_H,
};
