'use strict';
/**
 * PrintShelf 创意工坊 · 灭霸打响指「灰飞烟灭」真像素销毁引擎。
 *
 * 参数按用户在调参实验室最终定稿 1:1 写入：
 *   - 中心向外有机分形波纹侵蚀（originDir: center, noiseAmp: 0.48, noiseScale: 6.5, edgeBand: 0.04）
 *   - 100% 真实像素原色采样（ashMix: 0），从 Electron capturePage 2× 真实卡片画面逐像素剥离
 *   - 向上微风加速飘散（windAngle: -85°, windForce: 145, windAccel: 180, turbulence: 34, gravity: 60）
 *   - 高密度细碎灰烬 + 12% 轻烟团混合（density: 4, shape: mixed, particleSize: 1, particleLife: 0.75）
 */

export const THANOS_FX_PARAMS = Object.freeze({
  fx: 'thanos',
  originDir: 'center',
  speed: 0.9,
  sweepMs: 900,
  noiseAmp: 0.48,
  noiseScale: 6.5,
  edgeBand: 0.04,
  windAngle: -85,
  windForce: 145,
  windAccel: 180,
  turbulence: 34,
  gravity: 60,
  spread: 1,
  density: 4,
  particleSize: 1,
  particleLife: 0.75,
  ashMix: 0,
  wispRatio: 12,
  shape: 'mixed',
  shadowFade: 1,
});

function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

/* ==================== 2D 确定性价值噪声 + fBm 分形边缘 ==================== */
const PERM = new Uint8Array(512);
(() => {
  const p = new Uint8Array(256);
  for (let i = 0; i < 256; i++) p[i] = i;
  let seed = 4242;
  for (let i = 255; i > 0; i--) {
    seed = (seed * 16807) % 2147483647;
    const j = seed % (i + 1);
    const t = p[i]; p[i] = p[j]; p[j] = t;
  }
  for (let i = 0; i < 512; i++) PERM[i] = p[i & 255];
})();

function fade(t) { return t * t * t * (t * (t * 6 - 15) + 10); }
function lerp(a, b, t) { return a + (b - a) * t; }
function hash2(ix, iy) { return PERM[(PERM[ix & 255] + (iy & 255)) & 255] / 255; }

function vnoise(x, y) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = fade(x - ix);
  const fy = fade(y - iy);
  return lerp(
    lerp(hash2(ix, iy), hash2(ix + 1, iy), fx),
    lerp(hash2(ix, iy + 1), hash2(ix + 1, iy + 1), fx),
    fy
  );
}

function fbm(x, y) {
  return vnoise(x, y) * 0.56
    + vnoise(x * 2.1, y * 2.1) * 0.29
    + vnoise(x * 4.3, y * 4.3) * 0.15;
}

function dirGrad(nx, ny, dir) {
  if (dir === 'br-tl') return (1 - nx) * 0.48 + (1 - ny) * 0.52;
  if (dir === 'tr-bl') return (1 - nx) * 0.52 + ny * 0.48;
  if (dir === 'b-t') return 1 - ny;
  if (dir === 't-b') return ny;
  if (dir === 'l-r') return nx;
  return Math.min(1, Math.hypot(nx - 0.5, ny - 0.5) * 1.45);
}

function loadImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = dataUrl;
  });
}

function traceRoundRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

const MAX_ACTIVE_PARTICLES = 4500;
const MAX_CONCURRENT_DISSOLVES = 6;
const activeCancels = new Set();

/** 立即中止并清理所有进行中的卡片消散动效（切页 / 关闭工坊时调用） */
export function cancelActiveCardDissolve() {
  if (!activeCancels.size) return;
  const fns = Array.from(activeCancels);
  activeCancels.clear();
  for (const fn of fns) {
    try { fn(); } catch (_) { /* ignore */ }
  }
}

/**
 * 播放灭霸打响指「灰飞烟灭」真像素销毁动效（支持多张并发播放 + 分桶增量侵蚀 + 2× HiDPI 锐利合成 + 预渲染阴影）。
 * 保持导出名 playRealCardShatter 兼容既有调用方，同时导出 playThanosCardDissolve。
 * @param {{ rect: DOMRect, snapshotUrl: string|null, rigEl: HTMLElement|null, motion: 'full'|'reduced'|'off', params?: Object }} opts
 */
export async function playThanosCardDissolve({ rect, snapshotUrl, rigEl, motion = 'full', params = null }) {
  // 并发超过上限时收尾最早的一例，保证连续快速删卡始终 60fps
  while (activeCancels.size >= MAX_CONCURRENT_DISSOLVES) {
    const oldest = activeCancels.values().next().value;
    if (!oldest) break;
    activeCancels.delete(oldest);
    try { oldest(); } catch (_) { /* ignore */ }
  }
  if (motion === 'off' || !rect || rect.width < 10 || rect.height < 10) {
    if (rigEl) rigEl.style.opacity = '0';
    return;
  }
  const reducedFallback = async () => {
    if (rigEl) {
      rigEl.style.transition = 'transform 220ms cubic-bezier(.2,.7,.3,1), opacity 200ms ease-out';
      rigEl.style.opacity = '0';
      rigEl.style.transform += ' scale(0.92)';
    }
    await new Promise((r) => setTimeout(r, 230));
  };
  if (motion === 'reduced' || !snapshotUrl) {
    await reducedFallback();
    return;
  }

  let img;
  try {
    img = await loadImage(snapshotUrl);
  } catch (_) {
    await reducedFallback();
    return;
  }

  const P = params ? Object.assign({}, THANOS_FX_PARAMS, params) : THANOS_FX_PARAMS;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(16, Math.round(rect.width));
  const h = Math.max(16, Math.round(rect.height));
  const ox = Math.round(rect.left);
  const oy = Math.round(rect.top);
  const isDark = document.documentElement.dataset.theme === 'dark';

  // 1) 保留 2× HiDPI 锐利圆角卡面，避免高分屏起手模糊
  const hiW = Math.round(w * dpr);
  const hiH = Math.round(h * dpr);
  const hiCanvas = document.createElement('canvas');
  hiCanvas.width = hiW;
  hiCanvas.height = hiH;
  const hctx = hiCanvas.getContext('2d');
  if (!hctx) { await reducedFallback(); return; }
  hctx.scale(dpr, dpr);
  traceRoundRect(hctx, 0, 0, w, h, 14);
  hctx.clip();
  hctx.drawImage(img, 0, 0, w, h);

  // 2) 1× 逻辑网格用于颜色采样与分形遮罩（仅更新活跃波纹带内 ~4% 像素）
  const maskCanvas = document.createElement('canvas');
  maskCanvas.width = w;
  maskCanvas.height = h;
  const mctx = maskCanvas.getContext('2d', { willReadFrequently: true });
  if (!mctx) { await reducedFallback(); return; }
  traceRoundRect(mctx, 0, 0, w, h, 14);
  mctx.clip();
  mctx.drawImage(img, 0, 0, w, h);

  let orig;
  try {
    orig = new Uint8ClampedArray(mctx.getImageData(0, 0, w, h).data);
  } catch (_) {
    await reducedFallback();
    return;
  }

  // 遮罩专用 ImageData：初始与圆角原图 alpha 一致，仅在活跃边缘带衰减
  const maskData = mctx.createImageData(w, h);
  const md = maskData.data;
  const totalPx = w * h;
  for (let i = 0; i < totalPx; i++) {
    const p4 = i * 4;
    md[p4] = 255;
    md[p4 + 1] = 255;
    md[p4 + 2] = 255;
    md[p4 + 3] = orig[p4 + 3];
  }
  mctx.putImageData(maskData, 0, 0);

  // 2× 离屏合成缓冲（hiCanvas ∩ maskCanvas）
  const compCanvas = document.createElement('canvas');
  compCanvas.width = hiW;
  compCanvas.height = hiH;
  const cctx = compCanvas.getContext('2d');

  // 3) 预渲染静态卡片阴影（消除每帧 shadowBlur=22 的高开销高斯模糊）
  const shadowPad = 36;
  const shadowCanvas = document.createElement('canvas');
  shadowCanvas.width = Math.round((w + shadowPad * 2) * dpr);
  shadowCanvas.height = Math.round((h + shadowPad * 2) * dpr);
  const shctx = shadowCanvas.getContext('2d');
  if (shctx) {
    shctx.scale(dpr, dpr);
    shctx.shadowColor = isDark ? 'rgba(0,0,0,0.42)' : 'rgba(15,23,42,0.15)';
    shctx.shadowBlur = 22;
    shctx.shadowOffsetY = 10;
    shctx.fillStyle = isDark ? '#0f172a' : '#ffffff';
    traceRoundRect(shctx, shadowPad, shadowPad, w, h, 14);
    shctx.fill();
    // 掏空卡片内部只留外侧阴影，避免卡片透出底色
    shctx.globalCompositeOperation = 'destination-out';
    shctx.shadowColor = 'transparent';
    shctx.shadowBlur = 0;
    shctx.shadowOffsetY = 0;
    traceRoundRect(shctx, shadowPad, shadowPad, w, h, 14);
    shctx.fill();
  }

  // 4) 预计算每像素分形阈值，并按 256 桶归类（每帧只扫活跃波纹带 3%~5% 像素）
  const NUM_BUCKETS = 256;
  const BUCKET_SCALE = 220; // thresh ∈ [0, ~1.12] -> [0, 246]
  const thresh = new Float32Array(totalPx);
  const bucketCounts = new Int32Array(NUM_BUCKETS);
  const seedX = Math.random() * 12;
  const seedY = Math.random() * 12;
  const amp = P.noiseAmp;
  const gradW = 1 - amp;
  const freq = P.noiseScale;
  let opaqueTotal = 0;
  for (let y = 0; y < h; y++) {
    const ny = y / h;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      if (orig[i * 4 + 3] === 0) continue;
      const nx = x / w;
      const g = dirGrad(nx, ny, P.originDir);
      const n = fbm(nx * freq + seedX, ny * freq * 1.2 + seedY);
      const tv = g * gradW + n * amp;
      thresh[i] = tv;
      const b = clamp((tv * BUCKET_SCALE) | 0, 0, NUM_BUCKETS - 1);
      bucketCounts[b]++;
      opaqueTotal++;
    }
  }
  const bucketStart = new Int32Array(NUM_BUCKETS + 1);
  for (let b = 0; b < NUM_BUCKETS; b++) bucketStart[b + 1] = bucketStart[b] + bucketCounts[b];
  const bucketPix = new Int32Array(opaqueTotal);
  const bucketCursor = bucketStart.slice(0, NUM_BUCKETS);
  for (let i = 0; i < totalPx; i++) {
    if (orig[i * 4 + 3] === 0) continue;
    const b = clamp((thresh[i] * BUCKET_SCALE) | 0, 0, NUM_BUCKETS - 1);
    bucketPix[bucketCursor[b]++] = i;
  }

  const canvas = document.createElement('canvas');
  canvas.className = 'ws-fx-canvas';
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  canvas.width = Math.round(vw * dpr);
  canvas.height = Math.round(vh * dpr);
  const ctx = canvas.getContext('2d');
  if (!ctx) { await reducedFallback(); return; }
  ctx.scale(dpr, dpr);
  document.body.appendChild(canvas);

  // 像素级无痕接管 DOM 卡牌显示
  if (rigEl) rigEl.style.opacity = '0';

  const spawned = new Uint8Array(totalPx);
  const grains = [];
  const concurrentN = Math.max(1, activeCancels.size + 1);
  const instanceParticleCap = Math.max(1600, Math.round(MAX_ACTIVE_PARTICLES / Math.sqrt(concurrentN)));
  const baseStride = [5, 4, 3, 2, 1][clamp((P.density | 0) - 1, 0, 4)];
  const baseProb = baseStride === 1 ? 0.36 : 0.88;
  // 按卡片像素总量与并发实例数自适应节流生成概率：单张细腻、多张连删同样 60fps
  const estTotal = (opaqueTotal / (baseStride * baseStride)) * baseProb;
  const targetTotal = Math.round(6200 / Math.sqrt(concurrentN));
  const spawnProb = estTotal > targetTotal ? baseProb * (targetTotal / estTotal) : baseProb;

  const rad = (P.windAngle * Math.PI) / 180;
  const wx = Math.cos(rad);
  const wy = Math.sin(rad);
  const edgeBand = P.edgeBand;
  const ashFrac = P.ashMix / 100;
  const wispProb = P.wispRatio / 100;
  const SWEEP_MS = P.sweepMs / P.speed;
  const MAX_MS = (P.sweepMs + 1400 * P.particleLife) / P.speed;
  const waveEnd = 1.05 + edgeBand;

  // 首帧 rAF 才初始化 t0，杜绝 Chromium vsync 时间戳早于 performance.now() 导致 elapsed < 0
  let t0 = null;
  let prev = null;
  let clearedBucket = 0;
  let rafId = 0;
  let finished = false;

  return new Promise((resolve) => {
    const finish = () => {
      if (finished) return;
      finished = true;
      if (rafId) cancelAnimationFrame(rafId);
      canvas.remove();
      activeCancels.delete(finish);
      resolve();
    };
    activeCancels.add(finish);

    const step = (now) => {
      if (finished) return;
      if (t0 === null) { t0 = now; prev = now; }
      const elapsed = Math.max(0, now - t0);
      const dt = Math.min(0.036, Math.max(0.004, (now - prev) / 1000)) * P.speed;
      prev = now;

      const wave = Math.min(1.28, (elapsed / SWEEP_MS) * waveEnd);
      let maskDirty = false;

      if (wave <= waveEnd + 0.06 && clearedBucket < NUM_BUCKETS) {
        const hiBucket = clamp(Math.ceil(wave * BUCKET_SCALE), 0, NUM_BUCKETS - 1);
        const fullyDoneBucket = clamp(Math.floor((wave - edgeBand) * BUCKET_SCALE) - 1, 0, NUM_BUCKETS);

        for (let b = clearedBucket; b <= hiBucket; b++) {
          const s = bucketStart[b];
          const e = bucketStart[b + 1];
          for (let k = s; k < e; k++) {
            const i = bucketPix[k];
            const diff = wave - thresh[i];
            if (diff <= 0) continue;
            const p4 = i * 4;
            const a0 = orig[p4 + 3];

            if (diff < edgeBand) {
              const frac = diff / edgeBand;
              const nextA = Math.round(a0 * (1 - frac * 0.6));
              if (md[p4 + 3] !== nextA) {
                md[p4 + 3] = nextA;
                maskDirty = true;
              }
            } else {
              if (md[p4 + 3] !== 0) {
                md[p4 + 3] = 0;
                maskDirty = true;
              }
              if (!spawned[i]) {
                spawned[i] = 1;
                const y = (i / w) | 0;
                const x = i - y * w;
                if (grains.length < instanceParticleCap
                  && (x % baseStride === 0) && (y % baseStride === 0)
                  && Math.random() < spawnProb) {
                  let r = orig[p4];
                  let g = orig[p4 + 1];
                  let bl = orig[p4 + 2];
                  const nearWhite = r > 228 && g > 228 && bl > 228;
                  if (nearWhite) {
                    const baseV = isDark
                      ? (185 + Math.random() * 45)
                      : (168 - ashFrac * 68 + Math.random() * 34);
                    r = Math.round(baseV);
                    g = Math.round(baseV + 4);
                    bl = Math.round(baseV + 10);
                  } else if (ashFrac > 0) {
                    const ashVal = isDark ? 172 : (135 - ashFrac * 35);
                    r = Math.round(r * (1 - ashFrac) + ashVal * ashFrac);
                    g = Math.round(g * (1 - ashFrac) + ashVal * ashFrac);
                    bl = Math.round(bl * (1 - ashFrac) + (ashVal + 6) * ashFrac);
                  }

                  const angOff = (Math.random() - 0.5) * P.spread * 2;
                  const ca = Math.cos(angOff);
                  const sa = Math.sin(angOff);
                  const dx = wx * ca - wy * sa;
                  const dy = wx * sa + wy * ca;
                  const spd = P.windForce * (0.45 + Math.random() * 0.9);
                  const isWisp = Math.random() < wispProb;
                  const shapeKind = isWisp ? 'wisp' : (
                    P.shape === 'mixed' ? (Math.random() < 0.55 ? 'grain' : 'dot') : P.shape
                  );

                  grains.push({
                    x: ox + x + (Math.random() - 0.5) * 1.4,
                    y: oy + y + (Math.random() - 0.5) * 1.4,
                    vx: dx * spd,
                    vy: dy * spd,
                    size: (0.85 + Math.random() * 1.25) * P.particleSize,
                    rot: Math.random() * Math.PI,
                    vrot: (Math.random() - 0.5) * 6,
                    phase: Math.random() * Math.PI * 2,
                    life: 0,
                    maxLife: (0.45 + Math.random() * 0.55) * P.particleLife,
                    rgb: `rgb(${r},${g},${bl})`,
                    shapeKind,
                  });
                }
              }
            }
          }
        }
        if (fullyDoneBucket > clearedBucket) clearedBucket = fullyDoneBucket;
      }

      ctx.clearRect(0, 0, vw, vh);

      const cardVisible = wave < waveEnd;
      if (cardVisible) {
        const cardFade = Math.max(0, 1 - (wave * P.shadowFade) / waveEnd);
        if (cardFade > 0.01) {
          ctx.globalAlpha = cardFade;
          ctx.drawImage(shadowCanvas, ox - shadowPad, oy - shadowPad, w + shadowPad * 2, h + shadowPad * 2);
          ctx.globalAlpha = 1;
        }
        if (maskDirty) mctx.putImageData(maskData, 0, 0);
        if (cctx) {
          cctx.globalCompositeOperation = 'copy';
          cctx.drawImage(hiCanvas, 0, 0);
          cctx.globalCompositeOperation = 'destination-in';
          cctx.drawImage(maskCanvas, 0, 0, hiW, hiH);
          ctx.drawImage(compCanvas, ox, oy, w, h);
        } else {
          ctx.drawImage(maskCanvas, ox, oy, w, h);
        }
      }

      const turb = P.turbulence;
      const ax = wx * P.windAccel;
      const ay = wy * P.windAccel + P.gravity;
      const tFlow = elapsed * 0.0022;

      // 原地 swap-pop 压缩已消亡粒子，避免数组无限膨胀与无效遍历
      let i = 0;
      while (i < grains.length) {
        const g = grains[i];
        g.life += dt;
        if (g.life >= g.maxLife) {
          grains[i] = grains[grains.length - 1];
          grains.pop();
          continue;
        }
        i++;
        const p = clamp(g.life / g.maxLife, 0, 1);
        const cx = turb > 0 ? Math.cos(g.y * 0.026 + g.phase + tFlow) * turb : 0;
        const cy = turb > 0 ? Math.sin(g.x * 0.024 + g.phase + tFlow) * turb * 0.78 : 0;
        g.vx += ax * dt;
        g.vy += ay * dt;
        g.x += (g.vx + cx) * dt;
        g.y += (g.vy + cy) * dt;

        const isWisp = g.shapeKind === 'wisp';
        const alpha = (1 - p) * (1 - p) * (isWisp ? 0.34 : 0.92);
        const sz = Math.max(0.28, g.size * (isWisp ? (1.3 + p * 2.4) : (1 - p * 0.52)));
        ctx.globalAlpha = alpha;
        ctx.fillStyle = g.rgb;

        if (isWisp) {
          ctx.beginPath();
          ctx.arc(g.x, g.y, sz, 0, Math.PI * 2);
          ctx.fill();
        } else if (g.shapeKind === 'dot') {
          if (sz <= 1.35) {
            ctx.fillRect(g.x - sz, g.y - sz, sz * 2, sz * 2);
          } else {
            ctx.beginPath();
            ctx.arc(g.x, g.y, sz, 0, Math.PI * 2);
            ctx.fill();
          }
        } else if (g.shapeKind === 'streak') {
          const ang = Math.atan2(g.vy + cy, g.vx + cx);
          const len = Math.max(sz * 1.6, Math.min(18, Math.hypot(g.vx, g.vy) * 0.055) * P.particleSize);
          ctx.save();
          ctx.translate(g.x, g.y);
          ctx.rotate(ang);
          ctx.fillRect(-len * 0.5, -sz * 0.4, len, sz * 0.8);
          ctx.restore();
        } else {
          // 细小颗粒直接 fillRect（亚像素级旋转肉眼无差，省去每颗 save/translate/rotate/restore）
          if (sz <= 1.8) {
            ctx.fillRect(g.x - sz * 0.68, g.y - sz * 0.46, sz * 1.36, sz * 0.92);
          } else {
            g.rot += g.vrot * dt;
            ctx.save();
            ctx.translate(g.x, g.y);
            ctx.rotate(g.rot);
            ctx.fillRect(-sz * 0.68, -sz * 0.46, sz * 1.36, sz * 0.92);
            ctx.restore();
          }
        }
      }
      ctx.globalAlpha = 1;

      if (elapsed < MAX_MS && (cardVisible || grains.length > 0)) {
        rafId = requestAnimationFrame(step);
      } else {
        finish();
      }
    };
    rafId = requestAnimationFrame(step);
  });
}

export const playRealCardShatter = playThanosCardDissolve;
