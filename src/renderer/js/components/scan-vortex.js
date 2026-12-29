'use strict';

/**
 * Scan Vortex v3 · 独立扫描卡片漩涡动效模块
 *
 * 解决全部三个逐帧问题：
 *   1. 全视口 100% 捕获（不硬截断 24 张）：宽屏 44–60 张卡片第一帧一张不丢，
 *      全部平滑聚拢；超过 24 张时按 360° 均匀抽样留主环，其余平滑吸入漩涡中心省算力；
 *   2. 360° 绝对对称均匀甩飞：全部原视口卡片共用同一套顺时针统一极角跨度，
 *      绝不误判旧卡为新卡、绝不扎堆穿心；外围 0–45ms 先爆开 → 中圈 120–185ms 跟飞 →
 *      中心核心先收隐留出对称空心，260–340ms 最后果冻弹射补位；
 *   3. 最后一帧零闪烁：仅用单向隐藏类名控制透明态，恢复时自动回归每个子元素在原样式表中的
 *      原生透明度（未收藏五角星永不亮起、复选框精准回到 0.45、缩略图底角与投影还原为原样）。
 */

let activeVortex = null;

export function isScanVortexActive() {
  return !!(activeVortex && activeVortex.active && !activeVortex.cancelled);
}

export function cancelScanVortex() {
  if (activeVortex) {
    try { activeVortex.cancel(); } catch (_) { /* 忽略 */ }
    activeVortex = null;
  }
}

/**
 * 启动扫描卡片漩涡动效。
 * @param {HTMLElement} container 滚动网格容器（#content）
 * @param {{level?:string, cancelFlyIn?:Function, gatherMs?:number, minTotalMs?:number}} opts
 */
export function startScanVortex(container, opts = {}) {
  cancelScanVortex();
  const level = opts.level || 'full';
  const noop = {
    active: false,
    cancelled: false,
    finishing: false,
    releasing: false,
    waitMinOrbit: () => Promise.resolve(),
    release: () => Promise.resolve({ released: 0 }),
    cancel: () => {},
  };
  if (!container || !container.isConnected || level === 'off') return noop;

  const cr0 = container.getBoundingClientRect();
  if (!(cr0.width > 120) || !(cr0.height > 120)) return noop;

  // 100% 捕获当前视口内所有可见卡片，绝不硬截断丢卡
  const visible = [];
  const allCards = container.querySelectorAll('.card');
  for (let i = 0; i < allCards.length; i++) {
    const el = allCards[i];
    const r = el.getBoundingClientRect();
    if (r.top > cr0.bottom + 60) break;
    if (r.width > 0 && r.height > 0 && r.bottom >= cr0.top - 40) {
      visible.push({ el, r, id: el.dataset.id || '' });
    }
  }
  if (!visible.length) return noop;

  const nowFn = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const t0 = nowFn();

  // reduced 档：不旋转，柔和降透明呼吸，结束后平滑恢复
  if (level === 'reduced') {
    const MIN_REDUCED_MS = 260;
    const waitResolvers = new Set();
    container.dataset.scanVortex = 'reduced';
    const handle = {
      active: true,
      cancelled: false,
      finishing: false,
      releasing: false,
      waitMinOrbit() {
        const remain = Math.max(0, MIN_REDUCED_MS - (nowFn() - t0));
        if (remain <= 0 || handle.cancelled) return Promise.resolve();
        return new Promise((resolve) => {
          const tid = setTimeout(() => { waitResolvers.delete(done); resolve(); }, remain);
          const done = () => { clearTimeout(tid); resolve(); };
          waitResolvers.add(done);
        });
      },
      release() {
        if (handle.cancelled || !handle.active) return Promise.resolve({ released: 0 });
        handle.active = false;
        delete container.dataset.scanVortex;
        if (activeVortex === handle) activeVortex = null;
        for (const fn of waitResolvers) fn();
        waitResolvers.clear();
        return Promise.resolve({ released: 1 });
      },
      cancel() {
        handle.cancelled = true;
        handle.active = false;
        delete container.dataset.scanVortex;
        if (activeVortex === handle) activeVortex = null;
        for (const fn of waitResolvers) fn();
        waitResolvers.clear();
      },
    };
    activeVortex = handle;
    return handle;
  }

  if (typeof opts.cancelFlyIn === 'function') opts.cancelFlyIn();

  const GATHER_MS = Number.isFinite(opts.gatherMs) ? opts.gatherMs : 950;
  const MIN_TOTAL_MS = Number.isFinite(opts.minTotalMs) ? opts.minTotalMs : 1250;
  const ORBIT_SPEED = 3.8; // rad/s，顺时针高速旋转
  const MAX_RING = 24;

  let stageLeft = cr0.left;
  let stageTop = cr0.top;
  let stageW = cr0.width;
  let stageH = cr0.height;
  let stageCx = stageW / 2;
  let stageCy = stageH / 2;

  const avgW = visible.reduce((s, m) => s + m.r.width, 0) / visible.length;
  const orbitScale = Math.max(0.42, Math.min(0.56, 112 / Math.max(120, avgW)));
  let ringRx = Math.max(94, Math.min(stageW * 0.21, 205));
  let ringRy = Math.max(82, Math.min(stageH * 0.23, 170));

  const stage = document.createElement('div');
  stage.className = 'scan-vortex-stage';
  // 网格模式下打标，确保替身卡片复用 .content-grid .card-info / .card-meta 等布局规则，结束瞬间零跳位
  if (container.classList.contains('content-grid')) stage.classList.add('is-grid');
  stage.setAttribute('aria-hidden', 'true');
  stage.style.left = stageLeft + 'px';
  stage.style.top = stageTop + 'px';
  stage.style.width = stageW + 'px';
  stage.style.height = stageH + 'px';

  const halo = document.createElement('div');
  halo.className = 'scan-vortex-halo';
  stage.appendChild(halo);

  /**
   * 构造零差异替身：
   *   - 把卡片真实计算后的底色、边框、圆角与左分类色条放进 .sv-shell-bg；
   *   - 绝不修改内部子元素的行内 opacity，全部交由 CSS 单向隐藏规则管理，
   *     恢复时 100% 回归原样式表默认值，杜绝图8→图9五角星闪亮等差异。
   */
  const prepareGhost = (srcEl, w, h) => {
    const cs = typeof getComputedStyle === 'function' ? getComputedStyle(srcEl) : null;
    const ghost = srcEl.cloneNode(true);
    ghost.removeAttribute('id');
    const qbar = ghost.querySelector('.card-quick');
    if (qbar) qbar.remove();
    const img = ghost.querySelector('img[data-src]');
    if (img) {
      const ds = img.getAttribute('data-src');
      if (ds) { img.src = ds; img.removeAttribute('data-src'); }
    }
    const shellBg = document.createElement('div');
    shellBg.className = 'sv-shell-bg';
    if (cs) {
      shellBg.style.background = cs.backgroundColor || 'var(--card-bg, var(--bg-elev))';
      shellBg.style.border = cs.border || '1px solid var(--border)';
      shellBg.style.borderRadius = cs.borderRadius || '12px';
      if (cs.boxShadow && cs.boxShadow !== 'none') shellBg.style.boxShadow = cs.boxShadow;
    }
    const catColor = srcEl.style && srcEl.style.getPropertyValue('--cat-color');
    if (catColor && catColor.trim() && document.documentElement.dataset.cardCatStyle === 'stripe') {
      shellBg.style.borderLeft = '3px solid ' + catColor.trim();
    }
    ghost.insertBefore(shellBg, ghost.firstChild);
    ghost.classList.add('scan-vortex-ghost');
    ghost.style.width = w + 'px';
    ghost.style.height = h + 'px';
    return ghost;
  };

  // 记录扫描前视口内全部卡片 ID，释放时绝不把旧卡误判为新卡
  const preScanIds = new Set();
  const ordered = visible.map((m) => {
    if (m.id) preScanIds.add(m.id);
    const startX = m.r.left - stageLeft;
    const startY = m.r.top - stageTop;
    const naturalAng = Math.atan2(startY + m.r.height / 2 - stageCy, startX + m.r.width / 2 - stageCx);
    return { ...m, startX, startY, naturalAng };
  }).sort((a, b) => a.naturalAng - b.naturalAng);

  // 宽屏超过 24 张时：按 360° 均匀抽样 24 张留在外层主旋转环，其余在聚拢末段平滑吸入漩涡中心
  const totalCount = ordered.length;
  const ringIndices = new Set();
  if (totalCount <= MAX_RING) {
    for (let i = 0; i < totalCount; i++) ringIndices.add(i);
  } else {
    for (let k = 0; k < MAX_RING; k++) {
      ringIndices.add(Math.floor((k * totalCount) / MAX_RING));
    }
  }

  let ringRank = 0;
  const ringTotal = ringIndices.size;
  const items = ordered.map((m, idx) => {
    const inRing = ringIndices.has(idx);
    const rank = inRing ? ringRank++ : idx;
    const ghost = prepareGhost(m.el, m.r.width, m.r.height);
    // 固定层级绝不逐帧互换，根除相交处黑色条纹闪烁
    ghost.style.zIndex = String(inRing ? (20 + rank) : 8);
    ghost.style.transform = 'translate3d(' + m.startX.toFixed(1) + 'px,' + m.startY.toFixed(1) + 'px,0) scale3d(1,1,1)';
    stage.appendChild(ghost);
    // 直接使用卡片自然方位角作为初始槽角（外环微调均匀间隔），保证 360° 与最终位置同序不交叉
    const slotAngle = m.naturalAng;
    const radiusFactor = inRing ? (ringTotal > 10 ? (rank % 2 === 0 ? 1.06 : 0.92) : 1.0) : 0.72;
    return {
      id: m.id,
      ghost,
      inRing,
      tuckedHidden: false,
      w: m.r.width,
      h: m.r.height,
      startX: m.startX,
      startY: m.startY,
      slotAngle,
      radiusFactor,
      rank,
      curX: m.startX,
      curY: m.startY,
      curScale: 1,
      curRot: 0,
      curTheta: slotAngle,
    };
  });

  document.body.appendChild(stage);
  container.dataset.scanVortex = '1';

  let raf = 0;
  let lastTs = 0;
  let orbitAngle = 0;
  let phase = 'orbit'; // 'orbit' | 'fling' | 'restore'
  let flingT0 = 0;
  let restoreT0 = 0;
  let flingItems = [];
  let releaseResolve = null;
  const waitResolvers = new Set();

  const onResize = () => {
    if (!container.isConnected || phase !== 'orbit') return;
    const r = container.getBoundingClientRect();
    if (!(r.width > 120) || !(r.height > 120)) return;
    stageLeft = r.left;
    stageTop = r.top;
    stageW = r.width;
    stageH = r.height;
    stageCx = stageW / 2;
    stageCy = stageH / 2;
    ringRx = Math.max(94, Math.min(stageW * 0.21, 205));
    ringRy = Math.max(82, Math.min(stageH * 0.23, 170));
    stage.style.left = stageLeft + 'px';
    stage.style.top = stageTop + 'px';
    stage.style.width = stageW + 'px';
    stage.style.height = stageH + 'px';
  };
  window.addEventListener('resize', onResize, { passive: true });

  let teardownRaf = 0;
  const cleanupStage = () => {
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    if (teardownRaf) { cancelAnimationFrame(teardownRaf); teardownRaf = 0; }
    window.removeEventListener('resize', onResize);
    try { stage.remove(); } catch (_) { /* 忽略 */ }
    delete container.dataset.scanVortex;
    for (const fn of waitResolvers) fn();
    waitResolvers.clear();
    if (releaseResolve) {
      const done = releaseResolve;
      releaseResolve = null;
      done({ released: flingItems.length });
    }
  };

  /**
   * 错帧无痕交接：先把隐藏的真实网格揭开（此时 100% 不透明且与真卡逐像素重合的替身仍盖在上方），
   * 等下一帧 Chromium 把真网格合成就位后再撤掉替身舞台，彻底消除最后那一帧集中销毁图层造成的卡顿。
   */
  const revealThenCleanup = () => {
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    window.removeEventListener('resize', onResize);
    delete container.dataset.scanVortex;
    teardownRaf = requestAnimationFrame(() => {
      teardownRaf = 0;
      try { stage.remove(); } catch (_) { /* 忽略 */ }
      for (const fn of waitResolvers) fn();
      waitResolvers.clear();
      if (releaseResolve) {
        const done = releaseResolve;
        releaseResolve = null;
        done({ released: flingItems.length });
      }
    });
  };

  const tick = (now) => {
    raf = 0;
    if (!handle.active || handle.cancelled) return;
    const dt = lastTs ? Math.min(0.05, Math.max(0.004, (now - lastTs) / 1000)) : 0.016;
    lastTs = now;

    if (phase === 'orbit') {
      const elapsed = Math.max(0, now - t0);
      const u = Math.min(1, elapsed / GATHER_MS);
      const speedRamp = 0.45 + 0.55 * u;
      orbitAngle += dt * ORBIT_SPEED * speedRamp;

      const p = u < 1 ? (1 - Math.pow(1 - u, 3)) : 1;
      const tSec = elapsed / 1000;
      const gatherStretch = u < 1 ? Math.sin(u * Math.PI) * 0.08 : 0;

      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        // 已吸入中心隐藏的内层抽样卡：旋转期间跳过样式写入，保持 60fps
        if (!it.inRing && it.tuckedHidden) continue;

        const theta = it.slotAngle + orbitAngle;
        const breathe = it.inRing ? (1 + 0.032 * Math.sin(tSec * 4.4 + it.rank * 0.65)) : 1;
        const orbX = stageCx + Math.cos(theta) * ringRx * it.radiusFactor * breathe - it.w / 2;
        const orbY = stageCy + Math.sin(theta) * ringRy * it.radiusFactor * breathe - it.h / 2;
        const orbRot = Math.sin(theta) * 9.5;

        const x = it.startX + (orbX - it.startX) * p;
        const y = it.startY + (orbY - it.startY) * p;
        const targetS = it.inRing ? orbitScale : orbitScale * 0.68;
        const s = 1 + (targetS - 1) * p;
        const rot = orbRot * p;

        if (!it.inRing) {
          // 非主环卡片在聚拢后半段平滑淡隐吸入圆环内侧（第一帧完全可见，绝不凭空消失）
          if (u >= 0.99) {
            it.tuckedHidden = true;
            it.ghost.style.opacity = '0';
          } else if (u > 0.45) {
            it.ghost.style.opacity = Math.max(0, 1 - (u - 0.45) / 0.55).toFixed(3);
          }
        }

        const wobble = (it.inRing ? p * 0.022 * Math.sin(tSec * 5.8 + it.rank * 1.15) : 0);
        const sx = s * (1 + gatherStretch + wobble);
        const sy = s * (1 - gatherStretch * 0.78 - wobble);

        it.curX = x;
        it.curY = y;
        it.curScale = s;
        it.curRot = rot;
        it.curTheta = theta;
        it.ghost.style.transform =
          'translate3d(' + x.toFixed(1) + 'px,' + y.toFixed(1) + 'px,0) ' +
          'scale3d(' + sx.toFixed(3) + ',' + sy.toFixed(3) + ',1) ' +
          'rotate(' + rot.toFixed(1) + 'deg)';
      }

      raf = requestAnimationFrame(tick);
      return;
    }

    if (phase === 'restore') {
      // 所有缩略图动效已 100% 停稳，静止状态下由 GPU 合成层把卡片名字、白底与角标从透明平滑淡回非透明（230ms）
      if (now - restoreT0 >= 450) {
        handle.active = false;
        if (activeVortex === handle) activeVortex = null;
        revealThenCleanup();
        return;
      }
      raf = requestAnimationFrame(tick);
      return;
    }

    // phase === 'fling'：360° 均匀对称顺时针离心甩飞 → 外围先铺开、中央空心 → 中心最后果冻补位（全程纯缩略图运动，零文字重绘）
    const flingElapsed = Math.max(0, now - flingT0);
    let allDone = true;

    for (let i = 0; i < flingItems.length; i++) {
      const it = flingItems[i];
      if (it.done) continue;
      if (it.disappearing) {
        const du = Math.min(1, flingElapsed / 180);
        if (du < 1) allDone = false;
        else it.done = true;
        const s = it.fromScale * (1 - 0.7 * du);
        it.ghost.style.opacity = (1 - du).toFixed(3);
        it.ghost.style.transform =
          'translate3d(' + it.fromX.toFixed(1) + 'px,' + it.fromY.toFixed(1) + 'px,0) ' +
          'scale3d(' + s.toFixed(3) + ',' + s.toFixed(3) + ',1) ' +
          'rotate(' + it.fromRot.toFixed(1) + 'deg)';
        continue;
      }

      const local = flingElapsed - it.delay;
      if (local <= 0) {
        allDone = false;
        if (it.wave === 3) {
          // 第 3 波（中心核心区）：外围与中圈甩飞期间先迅速缩隐进中心点，留出 360° 对称清晰空心
          if (!it.hiddenInCore) {
            const cu = Math.min(1, flingElapsed / 150);
            const cf = 1 - Math.pow(1 - cu, 2);
            const curR = it.r0 * (1 - cf);
            const ang = it.theta0 + (flingElapsed / 1000) * ORBIT_SPEED;
            const x = stageCx + Math.cos(ang) * curR - it.w / 2;
            const y = stageCy + Math.sin(ang) * curR - it.h / 2;
            const s = it.fromScale * (1 - 0.68 * cf);
            it.curFromX = x;
            it.curFromY = y;
            it.curFromScale = s;
            it.ghost.style.opacity = (it.startOp * (1 - cf)).toFixed(3);
            it.ghost.style.transform =
              'translate3d(' + x.toFixed(1) + 'px,' + y.toFixed(1) + 'px,0) ' +
              'scale3d(' + s.toFixed(3) + ',' + s.toFixed(3) + ',1) ' +
              'rotate(' + (it.rotDir * -12 * cf).toFixed(1) + 'deg)';
            if (cu >= 1) it.hiddenInCore = true;
          }
        } else if (it.inRing) {
          // 主环第 1/2 波错峰前：保持同步顺时针旋转待发
          it.theta0 += dt * ORBIT_SPEED * 1.15;
          const x = stageCx + Math.cos(it.theta0) * it.r0 - it.w / 2;
          const y = stageCy + Math.sin(it.theta0) * it.r0 - it.h / 2;
          it.ghost.style.transform =
            'translate3d(' + x.toFixed(1) + 'px,' + y.toFixed(1) + 'px,0) ' +
            'scale3d(' + it.fromScale.toFixed(3) + ',' + it.fromScale.toFixed(3) + ',1) ' +
            'rotate(' + (Math.sin(it.theta0) * 10).toFixed(1) + 'deg)';
        }
        continue;
      }

      const u = Math.min(1, local / it.dur);
      if (u < 1) {
        allDone = false;
      } else {
        // 缩略图动效已精确落位定格：先只定格纯缩略图坐标，名字与白底等全部卡片停稳后再统一淡入
        it.done = true;
        if (!it.opDone) { it.ghost.style.opacity = ''; it.opDone = true; }
        it.ghost.style.transform = 'translate3d(' + it.toX.toFixed(1) + 'px,' + it.toY.toFixed(1) + 'px,0)';
        continue;
      }

      // 离环首帧：对主环卡按最新旋转角微调与全局一致的顺时针跨度，保证终点 100% 精准且无跳帧
      if (!it.launched) {
        it.launched = true;
        if (it.wave !== 3 && !it.isNew) {
          const baseSweep = it.sharedSweep;
          const diff = Math.atan2(
            Math.sin((it.theta1 - it.theta0) - baseSweep),
            Math.cos((it.theta1 - it.theta0) - baseSweep)
          );
          it.dTheta = baseSweep + diff;
        }
      }

      // 1) 飞行段（0 → 0.52）：柔和滑顺离心飞向槽位
      const fu = Math.min(1, u / 0.52);
      const f = 1 - Math.pow(1 - fu, 2.6);
      let x;
      let y;
      let sBase;

      if (it.wave === 3 || it.isNew) {
        // 中心空心补位 & 真正新扫出的 3MF：用平滑 S 曲线从圆心柔顺浮现并果冻弹射入槽，消除初帧突跳
        const fCenter = fu * fu * (3 - 2 * fu);
        const sx0 = it.isNew ? it.fromX : it.curFromX;
        const sy0 = it.isNew ? it.fromY : it.curFromY;
        const sc0 = it.isNew ? it.fromScale : it.curFromScale;
        x = sx0 + (it.toX - sx0) * fCenter;
        y = sy0 + (it.toY - sy0) * fCenter;
        sBase = sc0 + (1 - sc0) * fCenter;
        if (!it.opDone) {
          const op = Math.min(1, fu * 1.9);
          it.ghost.style.opacity = op.toFixed(3);
          if (op >= 1) { it.ghost.style.opacity = ''; it.opDone = true; }
        }
      } else {
        // 第 1/2 波（外围与中圈全 360° 卡片）：统一顺时针极坐标离心螺旋甩飞
        const bulge = Math.sin(fu * Math.PI) * (20 + it.distRatio * 28);
        const curR = it.r0 + (it.r1 - it.r0) * f + bulge;
        const curAng = it.theta0 + it.dTheta * f;
        x = stageCx + Math.cos(curAng) * curR - it.w / 2;
        y = stageCy + Math.sin(curAng) * curR - it.h / 2;
        sBase = it.fromScale + (1 - it.fromScale) * f;
        if (!it.opDone) {
          // 宽屏内层吸入卡在离环瞬间顺滑浮现并同步甩出
          const op = Math.min(1, fu * 2.4);
          it.ghost.style.opacity = op.toFixed(3);
          if (op >= 1) { it.ghost.style.opacity = ''; it.opDone = true; }
        }
      }

      // 2) 舒缓 Q 弹落位（0.48 → 1.0）：只做 1 次轻柔过冲 + 1 次柔和回弹，末帧速度归零，丝滑连贯不跳帧
      const v = u > 0.48 ? (u - 0.48) / 0.52 : 0;
      const vEnv = v > 0 && v < 1 ? (1 - v) * (1 - v) : 0;
      if (vEnv > 0) {
        const overAmp = (it.wave === 3 || it.isNew) ? 9 : (7 + it.distRatio * 5);
        const bounce = Math.sin(v * Math.PI * 1.5) * vEnv * overAmp;
        x += it.ux * bounce;
        y += it.uy * bounce;
      }

      // 3) 柔和果冻挤压拉伸（Squash & Stretch）：小幅度舒缓起伏（≤7%），告别最后两帧大幅抽动
      const flyStretch = Math.sin(fu * Math.PI) * (it.wave === 3 ? 0.08 : (0.075 + it.distRatio * 0.025));
      const impactJelly = vEnv > 0
        ? -Math.sin(v * Math.PI * 1.5) * vEnv * (it.wave === 3 ? 0.075 : 0.062)
        : 0;
      const deform = flyStretch + impactJelly;
      const sx = sBase * (it.horiz ? (1 + deform) : (1 - deform * 0.85));
      const sy = sBase * (it.horiz ? (1 - deform * 0.85) : (1 + deform));

      // 4) 离心倾角 + 舒缓落位归正
      const whipRot = Math.sin(fu * Math.PI) * it.rotDir * (it.wave === 3 ? 4.5 : (7 + it.distRatio * 5));
      const rotWobble = vEnv > 0
        ? Math.sin(v * Math.PI * 1.5) * vEnv * it.rotDir * 2.0
        : 0;
      const rot = it.fromRot * (1 - f) + whipRot + rotWobble;

      it.ghost.style.transform =
        'translate3d(' + x.toFixed(1) + 'px,' + y.toFixed(1) + 'px,0) ' +
        'scale3d(' + sx.toFixed(3) + ',' + sy.toFixed(3) + ',1) ' +
        'rotate(' + rot.toFixed(1) + 'deg)';
    }

    if (allDone) {
      // 全部缩略图 Q 弹落位动效已播放完毕：进入静止淡显阶段，把模型名字、白底与角标从透明平滑恢复为非透明
      phase = 'restore';
      restoreT0 = now;
      stage.classList.remove('is-transparent');
      raf = requestAnimationFrame(tick);
      return;
    }

    raf = requestAnimationFrame(tick);
  };

  const handle = {
    active: true,
    cancelled: false,
    finishing: false,
    releasing: false,
    waitMinOrbit() {
      const remain = Math.max(0, MIN_TOTAL_MS - (nowFn() - t0));
      if (remain <= 0 || handle.cancelled) return Promise.resolve();
      return new Promise((resolve) => {
        const tid = setTimeout(() => { waitResolvers.delete(done); resolve(); }, remain);
        const done = () => { clearTimeout(tid); resolve(); };
        waitResolvers.add(done);
      });
    },
    release() {
      if (handle.cancelled || !handle.active) return Promise.resolve({ released: 0 });
      if (phase !== 'orbit') return Promise.resolve({ released: flingItems.length });

      stage.classList.remove('is-orbiting');

      const nextCr = container.isConnected ? container.getBoundingClientRect() : cr0;
      const dxStage = stageLeft - nextCr.left;
      const dyStage = stageTop - nextCr.top;
      stageLeft = nextCr.left;
      stageTop = nextCr.top;
      stageW = nextCr.width;
      stageH = nextCr.height;
      stageCx = stageW / 2;
      stageCy = stageH / 2;
      stage.style.left = stageLeft + 'px';
      stage.style.top = stageTop + 'px';
      stage.style.width = stageW + 'px';
      stage.style.height = stageH + 'px';

      const ghostById = new Map();
      for (const it of items) {
        it.curX += dxStage;
        it.curY += dyStage;
        if (it.id) ghostById.set(it.id, it);
      }

      const targets = [];
      if (container.isConnected) {
        const cards = container.querySelectorAll('.card');
        for (let i = 0; i < cards.length; i++) {
          const el = cards[i];
          const r = el.getBoundingClientRect();
          if (r.top > nextCr.bottom + 80) break;
          if (r.width > 0 && r.height > 0 && r.bottom >= nextCr.top - 60) {
            const toX = r.left - stageLeft;
            const toY = r.top - stageTop;
            const dcx = (toX + r.width / 2) - stageCx;
            const dcy = (toY + r.height / 2) - stageCy;
            const dist = Math.hypot(dcx, dcy);
            targets.push({ el, r, id: el.dataset.id || '', toX, toY, dcx, dcy, dist });
          }
        }
      }

      if (!targets.length) {
        handle.active = false;
        if (activeVortex === handle) activeVortex = null;
        cleanupStage();
        return Promise.resolve({ released: 0 });
      }

      // 计算统一的顺时针解旋角：所有卡片共用同一角跨度，360° 完全对称不扎堆
      const TWO_PI = Math.PI * 2;
      let sharedSweep = (TWO_PI - (orbitAngle % TWO_PI)) % TWO_PI;
      if (sharedSweep < 0.42) sharedSweep += 0.42;
      else if (sharedSweep > Math.PI * 1.15) sharedSweep = sharedSweep - TWO_PI; // 超过 207° 走更利落弧线

      const avgRingR = (ringRx + ringRy) * 0.5;
      const maxDist = Math.max(1, targets.reduce((mx, m) => Math.max(mx, m.dist), 0));
      const usedIds = new Set();
      const built = [];

      targets.forEach((m, idx) => {
        const prev = m.id ? ghostById.get(m.id) : null;
        // 只有真正新扫入的 3MF（不在扫描前全视口集合中）才是新卡
        const isNew = !prev && !(m.id && preScanIds.has(m.id));
        const distRatio = Math.max(0, Math.min(1, m.dist / maxDist));

        // 360° 径向三波分层：
        //   Wave 1（外围四角与四边，distRatio >= 0.68）：0–45ms 最先均匀甩向四周
        //   Wave 2（中圈，0.38 <= distRatio < 0.68）：120–185ms 紧随展开
        //   Wave 3（中心核心，distRatio < 0.38）：先收隐留出对称空心，260–340ms 最后果冻补位
        const wave = isNew ? 1 : (distRatio >= 0.68 ? 1 : (distRatio >= 0.38 ? 2 : 3));
        let delay;
        if (isNew) {
          delay = Math.min(idx * 22, 66);
        } else if (wave === 1) {
          delay = Math.round(((1 - distRatio) / 0.32) * 35);
        } else if (wave === 2) {
          delay = 95 + Math.round(((0.68 - distRatio) / 0.30) * 55);
        } else {
          delay = 210 + Math.round(((0.38 - distRatio) / 0.38) * 65);
        }

        const r1 = m.dist;
        const theta1 = Math.atan2(m.dcy, m.dcx);

        let ghost;
        let inRing = false;
        let fromX;
        let fromY;
        let fromScale;
        let fromRot;
        let r0;
        let theta0;
        let startOp = 1;

        if (prev) {
          usedIds.add(m.id);
          ghost = prev.ghost;
          inRing = prev.inRing;
          ghost.style.width = m.r.width + 'px';
          ghost.style.height = m.r.height + 'px';
          if (prev.inRing) {
            fromX = prev.curX;
            fromY = prev.curY;
            fromScale = prev.curScale;
            fromRot = prev.curRot;
            const ox = (fromX + prev.w / 2) - stageCx;
            const oy = (fromY + prev.h / 2) - stageCy;
            r0 = Math.max(44, Math.hypot(ox, oy));
            theta0 = Math.atan2(oy, ox);
          } else {
            // 宽屏内层吸入卡：从与主环同步的对称起飞角平滑浮现并一起甩出
            r0 = avgRingR * 0.88;
            theta0 = theta1 - sharedSweep;
            fromX = stageCx + Math.cos(theta0) * r0 - m.r.width / 2;
            fromY = stageCy + Math.sin(theta0) * r0 - m.r.height / 2;
            fromScale = orbitScale * 0.78;
            fromRot = Math.sin(theta0) * 9;
            startOp = 0;
            ghost.style.opacity = '0';
            ghost.style.zIndex = String(15 + (idx % 12));
          }
        } else {
          // 真正新扫描到的 3MF 卡片：从空心正中央果冻弹射飞入前排
          ghost = prepareGhost(m.el, m.r.width, m.r.height);
          ghost.style.opacity = '0';
          ghost.style.zIndex = String(50 + idx);
          fromX = stageCx - m.r.width / 2;
          fromY = stageCy - m.r.height / 2;
          fromScale = 0.22;
          fromRot = idx % 2 === 0 ? -15 : 15;
          r0 = 0;
          theta0 = theta1;
          startOp = 0;
          ghost.style.transform =
            'translate3d(' + fromX.toFixed(1) + 'px,' + fromY.toFixed(1) + 'px,0) ' +
            'scale3d(' + fromScale + ',' + fromScale + ',1) rotate(' + fromRot + 'deg)';
          stage.appendChild(ghost);
        }

        let ux = m.dcx;
        let uy = m.dcy;
        const ulen = Math.hypot(ux, uy);
        if (ulen > 4) { ux /= ulen; uy /= ulen; }
        else { ux = 0; uy = -1; }

        built.push({
          ghost,
          inRing,
          w: m.r.width,
          h: m.r.height,
          isNew,
          wave,
          disappearing: false,
          launched: false,
          restored: false,
          hiddenInCore: !inRing && wave === 3,
          opDone: inRing && wave !== 3 && !isNew,
          startOp,
          fromX,
          fromY,
          curFromX: stageCx - m.r.width / 2,
          curFromY: stageCy - m.r.height / 2,
          curFromScale: 0.24,
          toX: m.toX,
          toY: m.toY,
          fromScale,
          fromRot,
          r0,
          r1,
          theta0,
          theta1,
          sharedSweep,
          dTheta: sharedSweep,
          distRatio,
          ux,
          uy,
          horiz: Math.abs(ux) > Math.abs(uy),
          rotDir: ux >= 0 ? 1 : -1,
          delay,
          dur: wave === 3 ? 740 : 780,
          done: false,
        });
      });

      // 不再在视口内的旧替身：柔和淡出
      for (const it of items) {
        if (!it.id || !usedIds.has(it.id)) {
          built.push({
            ghost: it.ghost,
            disappearing: true,
            fromX: it.curX,
            fromY: it.curY,
            fromScale: it.curScale,
            fromRot: it.curRot,
          });
        }
      }

      flingItems = built;
      flingT0 = nowFn();
      phase = 'fling';
      if (!raf) raf = requestAnimationFrame(tick);

      return new Promise((resolve) => {
        releaseResolve = resolve;
      });
    },
    cancel() {
      if (handle.cancelled) return;
      handle.cancelled = true;
      handle.active = false;
      if (activeVortex === handle) activeVortex = null;
      cleanupStage();
    },
  };

  activeVortex = handle;
  requestAnimationFrame(() => {
    if (handle.active && !handle.cancelled) {
      stage.classList.add('is-orbiting', 'is-transparent');
    }
  });
  raf = requestAnimationFrame(tick);
  return handle;
}


