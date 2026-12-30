'use strict';
/**
 * PrintShelf 打印工坊 · 高清无糊 3D 卡牌拖拽与交互引擎（v2.1）。
 *
 * 与 PrintShelf 整体磨砂克制风格统一：
 *   1. 彻底消除 3D 拖拽模糊：移除 preserve-3d 上的 filter: drop-shadow 与双层 perspective，
 *      改用单面原生 box-shadow + 整数像素平移 + scale(1) 高清光栅；
 *   2. 极简磨砂悬浮胶囊（无半屏大虚线框）：顶/底柔和氛围微光 + PrintShelf 同款磨砂胶囊，
 *      拖近时胶囊 Q 弹磁吸微涨；
 *   3. 长按离桌 → 节奏优雅的 360° 翻牌一圈 → 沉稳 Q 弹高阻尼跟手拖拽；
 *   4. 拖到顶部松手 → 前摇微压 + 弧线飞入顶部上传胶囊吸收脉冲 → 打开上传/同步弹窗；
 *   5. 拖到底部松手 → Electron capturePage 抓下 2× 真实卡片像素 → 灭霸打响指「灰飞烟灭」
 *      真像素有机分形侵蚀与粒子飘散销毁（无二次确认）。
 */
import { api } from '../api.js';
import { renderWorkshopCardBackSvg } from './workshop-card-back.js';
import { playRealCardShatter, cancelActiveCardDissolve } from './workshop-shatter-fx.js';

const HOLD_DELAY_MS = 200;
const PRESNAP_DELAY_MS = 115; // 晚于普通点击耗时（~60-100ms），零误触发 IPC，同时覆盖多数起手
const DRAG_MOVE_SLOP = 8;
const SPIN_DURATION_MS = 860;

function motionMode() {
  const m = document.documentElement.dataset.motionEffective;
  if (m === 'off' || m === 'reduced') return m;
  return 'full';
}

function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

/**
 * C² 连续五次丝滑 360° 翻牌曲线（起止速度与加速度均为 0）：
 * 慢速起步 → 从容优雅展露卡背 → 无顿挫丝滑回正。
 */
function easeCardFlip360(t) {
  const p = clamp(t, 0, 1);
  return p * p * p * (p * (p * 6 - 15) + 10);
}

/**
 * 为创意工坊视图挂载高清 3D 卡牌物理拖拽引擎。
 */
export function attachWorkshopCardDrag(rootEl, opts = {}) {
  const {
    getCardById,
    canDrag,
    getDropConfig,
    onUploadDrop,
    onDeleteDrop,
    onDragEnd,
  } = opts;

  let suppressClickUntil = 0;
  let holdTimer = null;
  let holdState = null;
  let drag = null;
  const detachedHosts = new Set();

  function clearHold() {
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
    if (holdState && holdState.snapTimer) { clearTimeout(holdState.snapTimer); holdState.snapTimer = null; }
    if (holdState && holdState.cardEl) {
      holdState.cardEl.classList.remove('is-hold-charging');
    }
    holdState = null;
  }

  /** 判断卡片当前是否完整落在可见滚动视口内，适合静默预拍 2× 真纹理贴图 */
  function isRectFullyVisible(rect) {
    if (!rect || rect.width < 20 || rect.height < 20) return false;
    const body = rootEl.querySelector('#ws-body');
    const b = body ? body.getBoundingClientRect() : { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
    return rect.left >= Math.max(0, b.left) - 1
      && rect.top >= Math.max(0, b.top) - 1
      && rect.right <= Math.min(window.innerWidth, b.right) + 1
      && rect.bottom <= Math.min(window.innerHeight, b.bottom) + 1;
  }

  function cleanupStage() {
    if (!drag) return;
    if (drag.rafId) cancelAnimationFrame(drag.rafId);
    if (drag.cardEl) drag.cardEl.classList.remove('is-drag-ghost');
    if (drag.stageEl) drag.stageEl.remove();
    document.body.classList.remove('drag-holding-card', 'ws-card-dragging');
    drag = null;
    if (typeof onDragEnd === 'function') {
      try { onDragEnd(); } catch (_) { /* ignore */ }
    }
  }

  function startDrag(cardEl, card, pointerId, pointerX, pointerY, rect, preSnapshotPromise = null) {
    const cfg = typeof getDropConfig === 'function' ? (getDropConfig(card) || {}) : {};
    if (!cfg.allowUpload && !cfg.allowDelete) return;

    suppressClickUntil = Date.now() + 500;
    document.body.classList.add('drag-holding-card', 'ws-card-dragging');
    cardEl.classList.remove('is-hold-charging');
    cardEl.classList.add('is-drag-ghost');

    const stage = document.createElement('div');
    stage.className = 'ws-drag-stage';

    // 顶部极简磨砂上传胶囊 + 柔和边缘氛围微光（绝不铺大虚线框）
    let uploadZone = null;
    if (cfg.allowUpload) {
      uploadZone = document.createElement('div');
      uploadZone.className = 'ws-edge-dock is-upload';
      uploadZone.innerHTML =
        '<div class="ws-edge-glow"></div>' +
        '<div class="ws-dock-pill">' +
          '<span class="ws-dock-dot"></span>' +
          '<span class="ws-dock-label">上传预设</span>' +
        '</div>';
      stage.appendChild(uploadZone);
    }

    // 底部极简磨砂销毁胶囊 + 柔和边缘绯红微光
    let deleteZone = null;
    if (cfg.allowDelete) {
      deleteZone = document.createElement('div');
      deleteZone.className = 'ws-edge-dock is-delete';
      deleteZone.innerHTML =
        '<div class="ws-edge-glow"></div>' +
        '<div class="ws-dock-pill">' +
          '<span class="ws-dock-dot"></span>' +
          '<span class="ws-dock-label"></span>' +
        '</div>';
      const delLbl = deleteZone.querySelector('.ws-dock-label');
      if (delLbl) delLbl.textContent = cfg.deleteLabel || '删除预设';
      stage.appendChild(deleteZone);
    }

    // 高清 3D 卡牌容器（单层 perspective，无 drop-shadow 滤镜，像素级锐利）
    const rig = document.createElement('div');
    rig.className = 'ws-3d-rig';
    rig.style.width = Math.round(rect.width) + 'px';
    rig.style.height = Math.round(rect.height) + 'px';

    const card3d = document.createElement('div');
    card3d.className = 'ws-3d-card';

    const frontFace = document.createElement('div');
    frontFace.className = 'ws-3d-face is-front';
    const cloned = cardEl.cloneNode(true);
    cloned.classList.remove('is-drag-ghost', 'is-hold-charging');
    cloned.querySelectorAll('.ws-quick').forEach((n) => n.remove());
    cloned.style.height = '100%';
    frontFace.appendChild(cloned);
    const sheenFront = document.createElement('div');
    sheenFront.className = 'ws-holo-sheen';
    frontFace.appendChild(sheenFront);

    const backFace = document.createElement('div');
    backFace.className = 'ws-3d-face is-back';
    backFace.innerHTML = renderWorkshopCardBackSvg(card);
    const sheenBack = document.createElement('div');
    sheenBack.className = 'ws-holo-sheen';
    backFace.appendChild(sheenBack);

    card3d.appendChild(frontFace);
    card3d.appendChild(backFace);
    rig.appendChild(card3d);
    stage.appendChild(rig);
    document.body.appendChild(stage);

    requestAnimationFrame(() => stage.classList.add('is-active'));

    const mode = motionMode();
    const flatMode = mode !== 'full';
    const offsetX = pointerX - rect.left;
    const offsetY = pointerY - rect.top;

    drag = {
      cardEl,
      card,
      cfg,
      pointerId,
      stageEl: stage,
      uploadZone,
      deleteZone,
      rigEl: rig,
      card3dEl: card3d,
      sheenFront,
      sheenBack,
      originRect: rect,
      offsetX,
      offsetY,
      x: rect.left,
      y: rect.top,
      lastPointerX: pointerX,
      lastPointerY: pointerY,
      lastMoveTime: performance.now(),
      vx: 0,
      vy: 0,
      tiltX: 0,
      tiltY: 0,
      tiltZ: 0,
      vTiltX: 0,
      vTiltY: 0,
      vTiltZ: 0,
      spinStart: null,
      spinEndTime: null,
      spinDone: flatMode,
      spinAngle: flatMode ? 360 : 0,
      zone: 'none',
      finishing: false,
      lastFrame: null,
      rafId: 0,
      snapshotPromise: preSnapshotPromise,
    };

    const tick = (now) => {
      if (!drag || drag.finishing) return;
      if (drag.spinStart === null) { drag.spinStart = now; drag.lastFrame = now; }
      const dt = Math.min(0.032, Math.max(0.004, (now - drag.lastFrame) / 1000));
      drag.lastFrame = now;

      // 整数像素位移 + 保持 1:1 缩放（零光栅放大糊边）
      const rx = Math.round(drag.x);
      const ry = Math.round(drag.y);
      drag.rigEl.style.transform = `translate3d(${rx}px, ${ry}px, 0)`;

      // reduced / off 模式跳过 360° 旋转、3D 倾角与镜面高光，只保留平直跟手位移
      if (flatMode) {
        drag.card3dEl.style.transform = 'none';
        drag.sheenFront.style.opacity = '0';
        drag.sheenBack.style.opacity = '0';
        drag.vx *= Math.pow(0.08, dt);
        drag.vy *= Math.pow(0.08, dt);
        drag.rafId = requestAnimationFrame(tick);
        return;
      }

      // 1) 慢速丝滑 360° 翻牌一圈
      if (!drag.spinDone) {
        const p = clamp((now - drag.spinStart) / SPIN_DURATION_MS, 0, 1);
        drag.spinAngle = easeCardFlip360(p) * 360;
        if (p >= 1) {
          drag.spinDone = true;
          drag.spinEndTime = now;
          drag.spinAngle = 360;
        }
      }

      // 2) 缓慢丝滑高阻尼 Q 弹弹簧倾角（零突兀跳变，慢呼吸感微摆）
      let swayY = 0;
      if (drag.spinDone) {
        const sinceEnd = Math.max(0, now - (drag.spinEndTime || now));
        const swayRamp = clamp(sinceEnd / 600, 0, 1);
        swayY = Math.sin(sinceEnd * 0.0013) * 3.4 * swayRamp;
      }
      const zonePitch = drag.zone === 'upload' ? 7 : (drag.zone === 'delete' ? -5.5 : 0);

      const targetTiltY = clamp(drag.vx * 0.0085, -14, 14) + swayY;
      const targetTiltX = clamp(-drag.vy * 0.0065, -10, 10) + zonePitch;
      const targetTiltZ = clamp(drag.vx * 0.0038, -6.5, 6.5);

      // 丝滑低抖动高阻尼弹簧（K=135, D=21，阻尼比 ~0.90）
      const K = 135;
      const D = 21;
      drag.vTiltX += ((targetTiltX - drag.tiltX) * K - drag.vTiltX * D) * dt;
      drag.vTiltY += ((targetTiltY - drag.tiltY) * K - drag.vTiltY * D) * dt;
      drag.vTiltZ += ((targetTiltZ - drag.tiltZ) * K - drag.vTiltZ * D) * dt;

      drag.tiltX += drag.vTiltX * dt;
      drag.tiltY += drag.vTiltY * dt;
      drag.tiltZ += drag.vTiltZ * dt;

      drag.vx *= Math.pow(0.08, dt);
      drag.vy *= Math.pow(0.08, dt);

      const isFlatQuiet = drag.spinDone
        && Math.abs(drag.tiltX) < 0.06 && Math.abs(drag.tiltY) < 0.06 && Math.abs(drag.tiltZ) < 0.06;
      if (isFlatQuiet) {
        drag.card3dEl.style.transform = 'none';
      } else {
        const totalRotY = drag.spinDone ? drag.tiltY : (drag.spinAngle + drag.tiltY);
        drag.card3dEl.style.transform =
          `rotateX(${drag.tiltX.toFixed(2)}deg) rotateY(${totalRotY.toFixed(2)}deg) rotateZ(${drag.tiltZ.toFixed(2)}deg)`;
      }

      // 仅使用合成层 transform + opacity 驱动镜面高光扫过（零每帧 gradient 重排重绘）
      const rotRef = drag.spinDone ? drag.tiltY : drag.spinAngle;
      const sheenShift = clamp(Math.sin((rotRef * Math.PI) / 180) * 44 + drag.tiltX * 1.4, -46, 46);
      const sheenAlpha = !drag.spinDone ? 0.85 : clamp(0.16 + (Math.abs(drag.tiltY) + Math.abs(drag.tiltX)) * 0.032, 0.16, 0.68);
      const tf = `translate3d(${sheenShift.toFixed(1)}%, 0, 0)`;
      const op = sheenAlpha.toFixed(2);
      drag.sheenFront.style.transform = tf;
      drag.sheenFront.style.opacity = op;
      drag.sheenBack.style.transform = tf;
      drag.sheenBack.style.opacity = op;

      drag.rafId = requestAnimationFrame(tick);
    };

    drag.rafId = requestAnimationFrame(tick);
  }

  function updateZoneFromPointer(clientY) {
    if (!drag) return;
    const vh = window.innerHeight || 900;
    // 上传触发区严格收紧在顶部栏范围（约 0~76px），与顶部微光条一致，避免卡牌稍往上挪就误触发上传
    const titlebar = document.querySelector('#titlebar, .topbar, #topbar');
    const tbBottom = titlebar ? Math.round(titlebar.getBoundingClientRect().bottom) : 52;
    const topCut = Math.max(60, Math.min(84, tbBottom + 18));
    const botCut = vh - Math.max(110, vh * 0.16);
    let next = 'none';
    if (drag.cfg.allowUpload && clientY <= topCut) next = 'upload';
    else if (drag.cfg.allowDelete && clientY >= botCut) next = 'delete';

    if (drag.zone !== next) {
      drag.zone = next;
      drag.uploadZone?.classList.toggle('is-hot', next === 'upload');
      drag.deleteZone?.classList.toggle('is-hot', next === 'delete');
      drag.card3dEl?.classList.toggle('is-hot-upload', next === 'upload');
      drag.card3dEl?.classList.toggle('is-hot-delete', next === 'delete');
    }
  }

  function finishSnapBack() {
    if (!drag) return;
    drag.finishing = true;
    if (drag.rafId) cancelAnimationFrame(drag.rafId);
    const d = drag;
    const mode = motionMode();
    if (mode === 'off') {
      cleanupStage();
      return;
    }
    const connected = !!(d.cardEl && d.cardEl.isConnected);
    const target = connected ? d.cardEl.getBoundingClientRect() : null;
    const validTarget = !!(target && target.width > 0 && target.height > 0);
    d.stageEl.classList.remove('is-active');
    if (validTarget) {
      d.rigEl.style.transition = mode === 'reduced'
        ? 'transform 160ms ease-out, opacity 160ms ease-out'
        : 'transform 280ms cubic-bezier(0.22, 1.24, 0.36, 1)';
      d.card3dEl.style.transition = mode === 'reduced'
        ? 'none'
        : 'transform 260ms cubic-bezier(0.22, 1.2, 0.36, 1)';
      d.rigEl.style.transform = `translate3d(${Math.round(target.left)}px, ${Math.round(target.top)}px, 0)`;
      d.card3dEl.style.transform = 'rotateX(0deg) rotateY(0deg) rotateZ(0deg)';
    } else {
      // 原卡已卸载或不可见，原地柔和淡出而非飞向 (0,0)
      d.rigEl.style.transition = 'opacity 180ms ease-out';
      d.rigEl.style.opacity = '0';
    }
    setTimeout(() => { if (drag === d) cleanupStage(); }, mode === 'reduced' || !validTarget ? 190 : 290);
  }

  function finishLaunchUpload() {
    if (!drag) return;
    drag.finishing = true;
    if (drag.rafId) cancelAnimationFrame(drag.rafId);
    const d = drag;
    const card = d.card;
    const cfg = d.cfg;
    const mode = motionMode();

    if (mode === 'off') {
      cleanupStage();
      if (typeof onUploadDrop === 'function') onUploadDrop(card, cfg);
      return;
    }
    if (mode === 'reduced') {
      d.stageEl.classList.remove('is-active');
      d.rigEl.style.transition = 'opacity 160ms ease-out';
      d.rigEl.style.opacity = '0';
      setTimeout(() => {
        if (drag !== d) return;
        cleanupStage();
        if (typeof onUploadDrop === 'function') onUploadDrop(card, cfg);
      }, 170);
      return;
    }

    const pill = d.uploadZone ? d.uploadZone.querySelector('.ws-dock-pill') : null;
    const pillRect = pill ? pill.getBoundingClientRect() : { left: window.innerWidth / 2 - 80, top: 24, width: 160, height: 40 };
    const destX = Math.round(pillRect.left + pillRect.width / 2 - d.originRect.width / 2);
    const destY = Math.round(pillRect.top + pillRect.height / 2 - d.originRect.height / 2 - 22);

    // 拍 1：极简前摇轻蓄力（75ms）
    d.rigEl.style.transition = 'transform 75ms cubic-bezier(0.23, 1, 0.32, 1)';
    d.card3dEl.style.transition = 'transform 75ms cubic-bezier(0.23, 1, 0.32, 1)';
    d.rigEl.style.transform = `translate3d(${Math.round(d.x)}px, ${Math.round(d.y + 12)}px, 0)`;
    d.card3dEl.style.transform = 'rotateX(-8deg) rotateY(0deg) scale(1.03)';

    setTimeout(() => {
      if (drag !== d) return;
      // 拍 2：丝滑弧线飞入顶部上传胶囊并融进光晕（330ms，零廉价圆点）
      d.rigEl.style.transition = 'transform 330ms cubic-bezier(0.19, 1, 0.22, 1), opacity 270ms ease-out';
      d.card3dEl.style.transition = 'transform 330ms cubic-bezier(0.19, 1, 0.22, 1)';
      d.rigEl.style.transform = `translate3d(${destX}px, ${destY}px, 0)`;
      d.rigEl.style.opacity = '0';
      d.card3dEl.style.transform = 'rotateX(28deg) rotateY(160deg) rotateZ(-8deg) scale(0.34)';
      if (pill) pill.classList.add('is-absorbing');
      setTimeout(() => {
        if (drag !== d) return;
        d.stageEl.classList.remove('is-active');
        setTimeout(() => {
          if (drag !== d) return;
          cleanupStage();
          if (typeof onUploadDrop === 'function') onUploadDrop(card, cfg);
        }, 90);
      }, 270);
    }, 75);
  }

  function finishShatterDelete() {
    if (!drag) return;
    drag.finishing = true;
    if (drag.rafId) cancelAnimationFrame(drag.rafId);
    const d = drag;
    const card = d.card;
    const cfg = d.cfg;
    const mode = motionMode();
    const cw = Math.round(d.originRect.width);
    const ch = Math.round(d.originRect.height);
    let originX = Math.round(d.x);
    let originY = Math.round(d.y);

    // 关键：把卡片 rigEl 剥离到一个纯展示、零拦截（pointer-events:none）的独立宿主页，
    // 立刻解锁 drag 并移除舞台遮罩，让用户 0ms 后就能继续拖拽下一张卡片！
    const detachedHost = document.createElement('div');
    detachedHost.className = 'ws-drag-detached';
    detachedHost.appendChild(d.rigEl);
    document.body.appendChild(detachedHost);
    detachedHosts.add(detachedHost);

    // 立刻释放拖拽锁并通知网格移除卡片（平滑 FLIP 补位），不再等待 1.2s 消散播完
    if (d.cardEl) d.cardEl.classList.remove('is-drag-ghost');
    if (d.stageEl) d.stageEl.remove();
    document.body.classList.remove('drag-holding-card', 'ws-card-dragging');
    drag = null;
    suppressClickUntil = Date.now() + 180;
    if (typeof onDeleteDrop === 'function') {
      try { onDeleteDrop(card, cfg); } catch (_) { /* ignore */ }
    }
    if (typeof onDragEnd === 'function') {
      try { onDragEnd(); } catch (_) { /* ignore */ }
    }

    // 后台并发执行快照接管 + 灭霸灰飞烟灭，完全不阻塞用户下一次操作
    (async () => {
      try {
        let snapshotUrl = null;
        if (mode === 'full' && d.snapshotPromise) {
          try { snapshotUrl = await d.snapshotPromise; } catch (_) { snapshotUrl = null; }
        }

        // 兜底：若极速鼠标拖起尚未完成预拍，则在 detachedHost 上快速归正截 2× 真实像素（全程 pointer-events:none 不挡交互）
        if (mode === 'full' && !snapshotUrl && api && typeof api.captureRect === 'function') {
          originX = clamp(originX, 8, Math.max(8, window.innerWidth - cw - 8));
          originY = clamp(originY, 8, Math.max(8, window.innerHeight - ch - 8));
          d.rigEl.style.transition = 'none';
          d.card3dEl.style.transition = 'none';
          d.rigEl.style.transform = `translate3d(${originX}px, ${originY}px, 0)`;
          d.card3dEl.style.transform = 'none';
          d.sheenFront.style.opacity = '0';
          void d.rigEl.offsetWidth;
          await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 24)));
          if (!detachedHost.isConnected) return;
          try {
            snapshotUrl = await api.captureRect({ x: originX, y: originY, width: cw, height: ch });
          } catch (_) { snapshotUrl = null; }
          if (!detachedHost.isConnected) return;
        }

        await playRealCardShatter({
          rect: { left: originX, top: originY, width: cw, height: ch },
          snapshotUrl,
          rigEl: d.rigEl,
          motion: mode,
        });
      } finally {
        detachedHosts.delete(detachedHost);
        detachedHost.remove();
      }
    })();
  }

  function onPointerDown(e) {
    if (e.button !== 0) return;
    if (drag) return;
    if (typeof canDrag === 'function' && !canDrag()) return;
    const t = e.target;
    if (!t || !t.closest) return;
    if (t.closest('button, input, select, textarea, a, .ws-quick, .ws-card-check')) return;
    const cardEl = t.closest('.ws-card[data-ws-card]');
    if (!cardEl) return;
    const id = cardEl.dataset.wsCard;
    const card = typeof getCardById === 'function' ? getCardById(id) : null;
    if (!card) return;
    const cfg = typeof getDropConfig === 'function' ? (getDropConfig(card) || {}) : {};
    if (!cfg.allowUpload && !cfg.allowDelete) return;

    clearHold();
    const rect = cardEl.getBoundingClientRect();
    const hsObj = {
      cardEl,
      card,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      curX: e.clientX,
      curY: e.clientY,
      rect,
      snapTimer: null,
      snapshotPromise: null,
    };
    holdState = hsObj;
    cardEl.classList.add('is-hold-charging');

    // 仅在长按持续 155ms（超过常规点击时长）时静默预拍 2× 真实贴图，普通点击零 IPC 开销
    if (motionMode() === 'full' && api && typeof api.captureRect === 'function' && isRectFullyVisible(rect)) {
      hsObj.snapTimer = setTimeout(() => {
        hsObj.snapTimer = null;
        if (holdState !== hsObj) return;
        const r = cardEl.getBoundingClientRect();
        if (!isRectFullyVisible(r)) return;
        hsObj.snapshotPromise = api.captureRect({
          x: Math.round(r.left),
          y: Math.round(r.top),
          width: Math.round(r.width),
          height: Math.round(r.height),
        }).catch(() => null);
      }, PRESNAP_DELAY_MS);
    }

    holdTimer = setTimeout(() => {
      holdTimer = null;
      if (!holdState) return;
      const hs = holdState;
      if (hs.snapTimer) { clearTimeout(hs.snapTimer); hs.snapTimer = null; }
      holdState = null;
      startDrag(hs.cardEl, hs.card, hs.pointerId, hs.curX, hs.curY, hs.rect, hs.snapshotPromise);
    }, HOLD_DELAY_MS);
  }

  function onPointerMove(e) {
    if (holdState && e.pointerId === holdState.pointerId) {
      holdState.curX = e.clientX;
      holdState.curY = e.clientY;
      const dist = Math.hypot(e.clientX - holdState.startX, e.clientY - holdState.startY);
      if (dist > DRAG_MOVE_SLOP) {
        const hs = holdState;
        const snapP = hs.snapshotPromise;
        clearHold();
        startDrag(hs.cardEl, hs.card, hs.pointerId, e.clientX, e.clientY, hs.rect, snapP);
      }
      return;
    }
    if (!drag || drag.finishing || e.pointerId !== drag.pointerId) return;
    const now = performance.now();
    const dt = Math.max(0.008, (now - drag.lastMoveTime) / 1000);
    drag.lastMoveTime = now;
    const dx = e.clientX - drag.lastPointerX;
    const dy = e.clientY - drag.lastPointerY;
    drag.vx = drag.vx * 0.65 + (dx / dt) * 0.35;
    drag.vy = drag.vy * 0.65 + (dy / dt) * 0.35;
    drag.lastPointerX = e.clientX;
    drag.lastPointerY = e.clientY;
    drag.x = e.clientX - drag.offsetX;
    drag.y = e.clientY - drag.offsetY;
    updateZoneFromPointer(e.clientY);
  }

  function onPointerUp(e) {
    if (holdState && e.pointerId === holdState.pointerId) {
      clearHold();
      return;
    }
    if (!drag || drag.finishing || e.pointerId !== drag.pointerId) return;
    suppressClickUntil = Date.now() + 400;
    const vh = window.innerHeight || 900;
    const fastFlingUp = drag.cfg.allowUpload && drag.vy < -880 && e.clientY < vh * 0.55;
    const fastFlingDown = drag.cfg.allowDelete && drag.vy > 760 && e.clientY > vh * 0.45;

    if (drag.zone === 'upload' || fastFlingUp) {
      finishLaunchUpload();
    } else if (drag.zone === 'delete' || fastFlingDown) {
      finishShatterDelete();
    } else {
      finishSnapBack();
    }
  }

  function onKeyDown(e) {
    if (e.key !== 'Escape') return;
    if (holdState) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      clearHold();
      return;
    }
    if (drag) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (!drag.finishing) finishSnapBack();
    }
  }

  function onContextMenuBlock(e) {
    if (drag || holdState) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  function onWindowInterrupt() {
    if (holdState) clearHold();
    if (drag && !drag.finishing) finishSnapBack();
  }

  function onVisibilityChange() {
    if (document.hidden) onWindowInterrupt();
  }

  function onScrollCancelHold() {
    if (holdState) clearHold();
  }

  function onDragStartBlock(e) {
    if (e.target && e.target.closest && e.target.closest('.ws-card')) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  rootEl.addEventListener('pointerdown', onPointerDown);
  rootEl.addEventListener('dragstart', onDragStartBlock, true);
  rootEl.addEventListener('scroll', onScrollCancelHold, true);
  window.addEventListener('pointermove', onPointerMove, { passive: true });
  window.addEventListener('pointerup', onPointerUp);
  window.addEventListener('pointercancel', onPointerUp);
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('contextmenu', onContextMenuBlock, true);
  window.addEventListener('blur', onWindowInterrupt);
  document.addEventListener('visibilitychange', onVisibilityChange);

  return {
    shouldSuppressClick() { return Date.now() < suppressClickUntil; },
    isDragging() { return !!drag; },
    cancel() {
      clearHold();
      cancelActiveCardDissolve();
      for (const h of detachedHosts) h.remove();
      detachedHosts.clear();
      cleanupStage();
    },
    destroy() {
      clearHold();
      cancelActiveCardDissolve();
      for (const h of detachedHosts) h.remove();
      detachedHosts.clear();
      cleanupStage();
      rootEl.removeEventListener('pointerdown', onPointerDown);
      rootEl.removeEventListener('dragstart', onDragStartBlock, true);
      rootEl.removeEventListener('scroll', onScrollCancelHold, true);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('contextmenu', onContextMenuBlock, true);
      window.removeEventListener('blur', onWindowInterrupt);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    },
  };
}
