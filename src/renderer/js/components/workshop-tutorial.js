'use strict';
/**
 * PrintShelf 打印工坊 · 首次进入交互式新手教程（3 步纯虚拟演练，可随时跳过）。
 *
 * 教学内容：
 *   Step 1：提取模型为参数卡（右键/点击模拟 3MF 模型卡 → 点击蓝色「提取为参数卡」→ 实时生成参数卡）
 *   Step 2：提取模型为耗材卡（右键/点击模拟多色 3MF 模型卡 → 点击玫红「提取为耗材卡」→ 选耗材槽 → 生成耗材卡）
 *   Step 3：上传参数卡（虚拟交互演练：按住模拟参数卡向上拖进顶部「上传预设」区 → 3D 翻牌露卡背 → 飞入吸收完成）
 *
 * 全程 100% 虚拟，不修改本地模型库/工坊数据，不请求任何云端接口。
 */
import { escapeHtml, icon } from '../utils.js';
import { t as tr } from '../i18n.js';
import { renderWorkshopCardBackSvg } from './workshop-card-back.js';

const esc = (v) => escapeHtml(v == null ? '' : String(v));

const DEMO_SLOTS = [
  { slot: 1, name: '哑光红 PLA', type: 'PLA', color: '#e11d48', nozzle: 215, bed: 60, flow: '0.98', price: 42 },
  { slot: 2, name: '天空蓝 PETG', type: 'PETG', color: '#0284c7', nozzle: 235, bed: 70, flow: '0.95', price: 49 },
  { slot: 3, name: '象牙白 PLA+', type: 'PLA+', color: '#e2e8f0', nozzle: 210, bed: 55, flow: '0.98', price: 38 },
];

function demoModelThumbSvg(accent, variant = 'single') {
  const c2 = variant === 'multi' ? '#0284c7' : '#818cf8';
  const c3 = variant === 'multi' ? '#f59e0b' : '#c084fc';
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 164">',
    '<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">',
    '<stop offset="0%" stop-color="' + accent + '" stop-opacity=".16"/>',
    '<stop offset="100%" stop-color="' + c2 + '" stop-opacity=".06"/>',
    '</linearGradient></defs>',
    '<rect width="240" height="164" fill="url(#bg)"/>',
    '<ellipse cx="120" cy="134" rx="54" ry="11" fill="#0f172a" fill-opacity=".12"/>',
    '<polygon points="120,28 168,54 120,80 72,54" fill="' + accent + '" fill-opacity=".88"/>',
    '<polygon points="72,54 120,80 120,128 72,102" fill="' + c2 + '" fill-opacity=".82"/>',
    '<polygon points="168,54 120,80 120,128 168,102" fill="' + c3 + '" fill-opacity=".78"/>',
    '<polygon points="120,28 168,54 168,102 120,128 72,102 72,54" fill="none" stroke="#fff" stroke-opacity=".6" stroke-width="2" stroke-linejoin="round"/>',
    '</svg>',
  ].join('');
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

let activeCtrl = null;

export function isWorkshopTutorialOpen() {
  return !!activeCtrl;
}

export function closeWorkshopTutorial() {
  if (activeCtrl) activeCtrl.close('external');
}

/**
 * 打开打印工坊 3 步交互式新手教程。
 * @param {{ onFinish?: (reason: 'done'|'skip'|'external') => void }} [opts]
 */
export function openWorkshopTutorial(opts = {}) {
  if (activeCtrl) return activeCtrl;
  const onFinish = typeof opts.onFinish === 'function' ? opts.onFinish : null;

  const st = {
    step: 0,               // 0: 提取参数卡 | 1: 提取耗材卡 | 2: 拖拽上传参数卡
    s1MenuOpen: false,
    s1Done: false,
    s2MenuOpen: false,
    s2Picking: false,
    s2Slot: DEMO_SLOTS[1],
    s2Done: false,
    s3Done: false,
    s3Animating: false,
  };

  let closed = false;
  let dragState = null;
  let demoTimer = null;

  const backdrop = document.createElement('div');
  backdrop.className = 'ws-tut-bg';
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');
  backdrop.setAttribute('aria-label', tr('打印工坊新手引导'));
  document.body.appendChild(backdrop);

  function cleanupDrag() {
    if (demoTimer) { clearTimeout(demoTimer); demoTimer = null; }
    if (!dragState) return;
    if (dragState.raf) cancelAnimationFrame(dragState.raf);
    window.removeEventListener('pointermove', onDragMove);
    window.removeEventListener('pointerup', onDragEnd);
    window.removeEventListener('pointercancel', onDragEnd);
    dragState = null;
  }

  function close(reason = 'skip') {
    if (closed) return;
    closed = true;
    cleanupDrag();
    window.removeEventListener('keydown', onKeyDown, true);
    backdrop.remove();
    activeCtrl = null;
    if (onFinish) {
      try { onFinish(reason); } catch (_) { /* ignore */ }
    }
  }

  function onKeyDown(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      close('skip');
    }
  }
  window.addEventListener('keydown', onKeyDown, true);

  function stepDone(idx) {
    if (idx === 0) return st.s1Done;
    if (idx === 1) return st.s2Done;
    return st.s3Done;
  }

  function renderStep1() {
    const thumb = demoModelThumbSvg('#4f46e5', 'single');
    return '' +
      '<div class="ws-tut-lead">' +
        '<h3>' + esc(tr('第 1 步 · 从模型库一键提取「参数卡」')) + '</h3>' +
        '<p>' + esc(tr('平时在主模型库看到打印效果超棒的 3MF？只需右键卡片，即可自动抽取出它改动过的工艺参数。现在动手试一下：')) + '</p>' +
      '</div>' +
      '<div class="ws-tut-split">' +
        '<div class="ws-tut-panel">' +
          '<div class="ws-tut-panel-tag">' + esc(tr('模型库卡片（右键或直接点击）')) + '</div>' +
          '<div class="ws-tut-demo-wrap">' +
            '<div class="ws-tut-model-card' + (!st.s1MenuOpen && !st.s1Done ? ' is-pulse' : '') + '" data-tut-act="s1-open-menu" role="button" tabindex="0">' +
              '<div class="ws-tut-model-media"><img src="' + esc(thumb) + '" alt=""></div>' +
              '<div class="ws-tut-model-body">' +
                '<div class="ws-tut-model-name">手办_精细支撑.3mf</div>' +
                '<div class="ws-tut-model-sub"><span class="ws-tut-cat-pill" style="--c:#ec4899">摆件装饰</span></div>' +
              '</div>' +
              (!st.s1MenuOpen && !st.s1Done ? '<div class="ws-tut-hint-chip">' + esc(tr('点我 / 右键打开菜单')) + '</div>' : '') +
            '</div>' +
            (st.s1MenuOpen ? (
              '<div class="ws-tut-ctx-menu">' +
                '<button type="button" class="ws-tut-ctx-btn tone-blue is-target" data-tut-act="s1-extract">' +
                  icon('i-card-preset') + '<span>' + esc(tr('提取为参数卡')) + '</span>' +
                  '<em class="ws-tut-tap">' + esc(tr('点这里')) + '</em>' +
                '</button>' +
                '<button type="button" class="ws-tut-ctx-btn tone-rose is-muted" disabled>' +
                  icon('i-card-filament') + '<span>' + esc(tr('提取为耗材卡')) + '</span>' +
                '</button>' +
                '<div class="ws-tut-ctx-div"></div>' +
                '<button type="button" class="ws-tut-ctx-btn is-muted" disabled>' +
                  icon('i-printer') + '<span>' + esc(tr('用切片软件打开')) + '</span>' +
                '</button>' +
              '</div>'
            ) : '') +
          '</div>' +
        '</div>' +
        '<div class="ws-tut-arrow' + (st.s1Done ? ' is-done' : '') + '">→</div>' +
        '<div class="ws-tut-panel">' +
          '<div class="ws-tut-panel-tag">' + esc(tr('打印工坊 · 生成结果')) + '</div>' +
          (st.s1Done
            ? '<div class="ws-tut-result-card is-preset">' +
                '<span class="ws-tut-kind-pill is-preset">' + esc(tr('参数卡')) + '</span>' +
                '<div class="ws-tut-result-media"><img src="' + esc(thumb) + '" alt=""></div>' +
                '<div class="ws-tut-result-body">' +
                  '<div class="ws-tut-result-title">0.16mm 精细手办 @BBL A1</div>' +
                  '<div class="ws-tut-result-sub">' + esc(tr('基于 0.20mm Standard · 仅展示改动 3 项')) + '</div>' +
                  '<div class="ws-tut-chips">' +
                    '<span>层高 0.16mm</span><span>螺旋体填充</span><span>树状支撑</span>' +
                  '</div>' +
                '</div>' +
                '<div class="ws-tut-ok-badge">' + icon('i-check') + ' ' + esc(tr('提取成功！')) + '</div>' +
              '</div>'
            : '<div class="ws-tut-empty-slot">' +
                icon('i-card-preset') +
                '<div>' + esc(tr('点击左侧蓝色「提取为参数卡」')) + '</div>' +
                '<small>' + esc(tr('只保留相对默认 0.20mm 的修改项，清爽不杂乱')) + '</small>' +
              '</div>') +
        '</div>' +
      '</div>';
  }

  function renderStep2() {
    const thumb = demoModelThumbSvg('#ec4899', 'multi');
    const slot = st.s2Slot || DEMO_SLOTS[1];
    return '' +
      '<div class="ws-tut-lead">' +
        '<h3>' + esc(tr('第 2 步 · 从多色模型提取「耗材卡」')) + '</h3>' +
        '<p>' + esc(tr('想把某个 3MF 里调好的耗材温度、流量比例存下来复用？右键点玫红色「提取为耗材卡」，多色模型可直接选择目标耗材槽：')) + '</p>' +
      '</div>' +
      '<div class="ws-tut-split">' +
        '<div class="ws-tut-panel">' +
          '<div class="ws-tut-panel-tag">' + esc(tr('多色模型卡片（右键或直接点击）')) + '</div>' +
          '<div class="ws-tut-demo-wrap">' +
            '<div class="ws-tut-model-card' + (!st.s2MenuOpen && !st.s2Picking && !st.s2Done ? ' is-pulse' : '') + '" data-tut-act="s2-open-menu" role="button" tabindex="0">' +
              '<div class="ws-tut-model-media"><img src="' + esc(thumb) + '" alt=""></div>' +
              '<div class="ws-tut-model-body">' +
                '<div class="ws-tut-model-name">多色机械龙.3mf</div>' +
                '<div class="ws-tut-model-sub">' +
                  '<span class="ws-tut-cat-pill" style="--c:#0ea5e9">多色打印</span>' +
                  '<span class="ws-tut-dots">' +
                    DEMO_SLOTS.map((s) => '<i style="background:' + esc(s.color) + '"></i>').join('') +
                  '</span>' +
                '</div>' +
              '</div>' +
              (!st.s2MenuOpen && !st.s2Picking && !st.s2Done ? '<div class="ws-tut-hint-chip">' + esc(tr('点我 / 右键打开菜单')) + '</div>' : '') +
            '</div>' +
            (st.s2MenuOpen ? (
              '<div class="ws-tut-ctx-menu">' +
                '<button type="button" class="ws-tut-ctx-btn tone-blue is-muted" disabled>' +
                  icon('i-card-preset') + '<span>' + esc(tr('提取为参数卡')) + '</span>' +
                '</button>' +
                '<button type="button" class="ws-tut-ctx-btn tone-rose is-target" data-tut-act="s2-pick">' +
                  icon('i-card-filament') + '<span>' + esc(tr('提取为耗材卡')) + '</span>' +
                  '<em class="ws-tut-tap">' + esc(tr('点这里')) + '</em>' +
                '</button>' +
                '<div class="ws-tut-ctx-div"></div>' +
                '<button type="button" class="ws-tut-ctx-btn is-muted" disabled>' +
                  icon('i-printer') + '<span>' + esc(tr('用切片软件打开')) + '</span>' +
                '</button>' +
              '</div>'
            ) : '') +
            (st.s2Picking ? (
              '<div class="ws-tut-slot-pop">' +
                '<div class="ws-tut-slot-title">' + esc(tr('检测到 3 个耗材槽，选一个提取：')) + '</div>' +
                DEMO_SLOTS.map((s, idx) =>
                  '<button type="button" class="ws-tut-slot-btn" data-tut-slot="' + idx + '">' +
                    '<span class="ws-tut-slot-dot" style="background:' + esc(s.color) + '"></span>' +
                    '<span class="ws-tut-slot-info"><b>' + esc(s.name) + '</b><small>' + s.nozzle + '℃ / 热床 ' + s.bed + '℃ · 流量 ' + s.flow + '</small></span>' +
                    '<span class="ws-tut-slot-go">' + esc(tr('提取')) + '</span>' +
                  '</button>'
                ).join('') +
              '</div>'
            ) : '') +
          '</div>' +
        '</div>' +
        '<div class="ws-tut-arrow' + (st.s2Done ? ' is-done' : '') + '">→</div>' +
        '<div class="ws-tut-panel">' +
          '<div class="ws-tut-panel-tag">' + esc(tr('打印工坊 · 生成结果')) + '</div>' +
          (st.s2Done
            ? '<div class="ws-tut-result-card is-filament">' +
                '<span class="ws-tut-kind-pill is-filament">' + esc(tr('耗材卡')) + '</span>' +
                '<div class="ws-tut-result-media"><img src="' + esc(thumb) + '" alt=""></div>' +
                '<div class="ws-tut-result-body">' +
                  '<div class="ws-tut-result-title">' + esc(slot.name) + '</div>' +
                  '<div class="ws-tut-result-sub">' +
                    '<i class="ws-tut-inline-dot" style="background:' + esc(slot.color) + '"></i>' +
                    esc(slot.type) + ' · ¥' + slot.price + '/kg' +
                  '</div>' +
                  '<div class="ws-tut-chips is-rose">' +
                    '<span>喷嘴 ' + slot.nozzle + '℃</span><span>热床 ' + slot.bed + '℃</span><span>流量 ' + slot.flow + '</span>' +
                  '</div>' +
                '</div>' +
                '<div class="ws-tut-ok-badge">' + icon('i-check') + ' ' + esc(tr('已存入示例工坊！')) + '</div>' +
              '</div>'
            : '<div class="ws-tut-empty-slot is-rose">' +
                icon('i-card-filament') +
                '<div>' + esc(tr('点击左侧玫红「提取为耗材卡」')) + '</div>' +
                '<small>' + esc(tr('单色模型会直接提取；多色模型可任选一个耗材槽')) + '</small>' +
              '</div>') +
        '</div>' +
      '</div>';
  }

  function renderStep3() {
    const thumb = demoModelThumbSvg('#4f46e5', 'single');
    const backSvg = renderWorkshopCardBackSvg('Bambu Lab A1');
    return '' +
      '<div class="ws-tut-lead">' +
        '<h3>' + esc(tr('第 3 步 · 拖拽卡片上传到云端广场（虚拟演练）')) + '</h3>' +
        '<p>' + esc(tr('在「我的工坊」长按卡片拖出后会自动 3D 翻牌露卡背：拖到顶部「上传预设」即可发布分享，拖到底部则会触发灭霸消散删除本地卡片。试着把下面的虚拟参数卡拖到顶部！')) + '</p>' +
      '</div>' +
      '<div class="ws-tut-arena" id="ws-tut-arena">' +
        '<div class="ws-tut-upload-zone' + (st.s3Done ? ' is-done' : '') + '" id="ws-tut-upload-zone">' +
          '<div class="ws-tut-upload-pill" id="ws-tut-upload-pill">' +
            '<span class="ws-tut-pill-dot"></span>' +
            '<span>' + esc(st.s3Done ? tr('虚拟上传演练完成！') : tr('拖到这里松手 · 上传预设（虚拟演练）')) + '</span>' +
          '</div>' +
        '</div>' +
        (st.s3Done
          ? '<div class="ws-tut-celebrate">' +
              '<div class="ws-tut-celebrate-ico">' + icon('i-check') + '</div>' +
              '<h4>' + esc(tr('太棒了！你已掌握全部核心操作')) + '</h4>' +
              '<p>' + esc(tr('本次仅为虚拟演练，未改动你的本地库也未上传到云端。以后设置好「工匠ID」就能把好用的参数卡 / 耗材卡分享给社区啦！')) + '</p>' +
              '<button type="button" class="ws-btn ws-btn-sm" data-tut-act="s3-replay">' + esc(tr('再拖一次')) + '</button>' +
            '</div>'
          : '<div class="ws-tut-drag-hint" id="ws-tut-drag-hint">' +
              '<span>↑ ' + esc(tr('按住下方卡片向上拖入顶部蓝色区域')) + '</span>' +
              '<button type="button" class="ws-tut-link-btn" data-tut-act="s3-auto">' + esc(tr('自动演示一遍')) + '</button>' +
            '</div>' +
            '<div class="ws-tut-drag-rig" id="ws-tut-drag-rig">' +
              '<div class="ws-tut-drag-3d" id="ws-tut-drag-3d">' +
                '<div class="ws-tut-face ws-tut-face-front">' +
                  '<span class="ws-tut-kind-pill is-preset">' + esc(tr('参数卡')) + '</span>' +
                  '<div class="ws-tut-result-media"><img src="' + esc(thumb) + '" alt="" draggable="false"></div>' +
                  '<div class="ws-tut-result-body">' +
                    '<div class="ws-tut-result-title">0.16mm 精细手办 @BBL A1</div>' +
                    '<div class="ws-tut-chips"><span>层高 0.16mm</span><span>螺旋体填充</span><span>树状支撑</span></div>' +
                  '</div>' +
                '</div>' +
                '<div class="ws-tut-face ws-tut-face-back">' + backSvg + '</div>' +
              '</div>' +
            '</div>') +
      '</div>';
  }

  function render() {
    cleanupDrag();
    const steps = [
      { idx: 0, label: tr('1. 提取参数卡') },
      { idx: 1, label: tr('2. 提取耗材卡') },
      { idx: 2, label: tr('3. 拖拽上传') },
    ];
    const isLast = st.step === 2;
    const curDone = stepDone(st.step);

    backdrop.innerHTML =
      '<div class="ws-tut-card">' +
        '<div class="ws-tut-head">' +
          '<div class="ws-tut-brand">' +
            '<span class="ws-tut-spark">' + icon('i-sparkle') + '</span>' +
            '<div><h2>' + esc(tr('欢迎来到打印工坊')) + '</h2><small>' + esc(tr('30 秒上手 · 动手体验 3 个核心玩法')) + '</small></div>' +
          '</div>' +
          '<div class="ws-tut-steps">' +
            steps.map((s) =>
              '<button type="button" class="ws-tut-step-dot' + (st.step === s.idx ? ' is-cur' : '') + (stepDone(s.idx) ? ' is-ok' : '') + '" data-tut-goto="' + s.idx + '">' +
                (stepDone(s.idx) ? '✓ ' : '') + esc(s.label) +
              '</button>'
            ).join('') +
          '</div>' +
          '<button type="button" class="ws-btn ws-btn-sm" data-tut-act="skip">' + esc(tr('跳过教程')) + '</button>' +
        '</div>' +
        '<div class="ws-tut-body">' +
          (st.step === 0 ? renderStep1() : (st.step === 1 ? renderStep2() : renderStep3())) +
        '</div>' +
        '<div class="ws-tut-foot">' +
          '<div class="ws-tut-foot-l">' +
            (st.step > 0 ? '<button type="button" class="ws-btn ws-btn-sm" data-tut-act="prev">← ' + esc(tr('上一步')) + '</button>' : '') +
            '<span class="ws-tut-safe-tip">' + esc(tr('纯虚拟演练 · 不会改动本地模型库或上传到云端')) + '</span>' +
          '</div>' +
          '<div class="ws-tut-foot-r">' +
            '<button type="button" class="ws-btn" data-tut-act="skip">' + esc(tr('跳过教程')) + '</button>' +
            (isLast
              ? '<button type="button" class="ws-btn ws-btn-primary' + (curDone ? ' is-ready' : '') + '" data-tut-act="finish">' + esc(tr('开始使用打印工坊')) + '</button>'
              : '<button type="button" class="ws-btn ws-btn-primary' + (curDone ? ' is-ready' : '') + '" data-tut-act="next">' + esc(curDone ? tr('下一步 →') : tr('先看下一步')) + '</button>') +
          '</div>' +
        '</div>' +
      '</div>';

    if (st.step === 2 && !st.s3Done) {
      bindStep3Drag();
    }
  }

  function triggerStep3UploadSuccess(rig, card3d, pill) {
    if (st.s3Animating || st.s3Done) return;
    st.s3Animating = true;
    const arena = backdrop.querySelector('#ws-tut-arena');
    const ar = arena ? arena.getBoundingClientRect() : { top: 0, left: 0, width: 600 };
    const pr = pill ? pill.getBoundingClientRect() : { left: ar.left + ar.width / 2, top: ar.top + 28, width: 0, height: 0 };
    const rr = rig ? rig.getBoundingClientRect() : { left: ar.left + ar.width / 2, top: ar.top + 180, width: 210, height: 220 };
    const dx = (pr.left + pr.width / 2) - (rr.left + rr.width / 2);
    const dy = (pr.top + pr.height / 2) - (rr.top + rr.height / 2);
    if (rig) {
      rig.style.transition = 'transform 380ms cubic-bezier(0.22, 1, 0.36, 1), opacity 320ms ease-in';
      rig.style.transform = `translate3d(${(dragState ? dragState.tx : 0) + dx}px, ${(dragState ? dragState.ty : 0) + dy}px, 0) scale(0.28)`;
      rig.style.opacity = '0';
    }
    if (card3d) {
      card3d.style.transition = 'transform 380ms cubic-bezier(0.22, 1, 0.36, 1)';
      card3d.style.transform = 'rotateX(24deg) rotateY(190deg)';
    }
    if (pill) pill.classList.add('is-burst');
    demoTimer = setTimeout(() => {
      st.s3Animating = false;
      st.s3Done = true;
      render();
    }, 420);
  }

  function onDragMove(e) {
    if (!dragState || e.pointerId !== dragState.pointerId) return;
    const dx = e.clientX - dragState.startX;
    const dy = e.clientY - dragState.startY;
    dragState.tx = dx;
    dragState.ty = dy;
    const vx = e.clientX - dragState.lastX;
    dragState.lastX = e.clientX;
    dragState.tiltY = Math.max(-18, Math.min(18, vx * 1.1));

    const { rig, zone } = dragState;
    if (rig) {
      rig.style.transform = `translate3d(${Math.round(dx)}px, ${Math.round(dy)}px, 0) scale(1.03)`;
    }
    const zr = zone ? zone.getBoundingClientRect() : null;
    const hot = !!(zr && e.clientY <= zr.bottom + 14);
    dragState.isHot = hot;
    if (zone) zone.classList.toggle('is-hot', hot);
  }

  function onDragEnd(e) {
    if (!dragState || e.pointerId !== dragState.pointerId) return;
    const d = dragState;
    window.removeEventListener('pointermove', onDragMove);
    window.removeEventListener('pointerup', onDragEnd);
    window.removeEventListener('pointercancel', onDragEnd);
    if (d.raf) cancelAnimationFrame(d.raf);
    if (d.rig) d.rig.classList.remove('is-dragging');

    if (d.isHot) {
      triggerStep3UploadSuccess(d.rig, d.card3d, d.pill);
      dragState = null;
      return;
    }
    // 未进入顶部上传区：柔和回弹归位
    if (d.zone) d.zone.classList.remove('is-hot');
    if (d.rig) {
      d.rig.style.transition = 'transform 260ms cubic-bezier(0.22, 1.24, 0.36, 1)';
      d.rig.style.transform = 'translate3d(0, 0, 0) scale(1)';
    }
    if (d.card3d) {
      d.card3d.style.transition = 'transform 260ms ease-out';
      d.card3d.style.transform = 'rotateX(0deg) rotateY(0deg)';
    }
    dragState = null;
  }

  function bindStep3Drag() {
    const rig = backdrop.querySelector('#ws-tut-drag-rig');
    const card3d = backdrop.querySelector('#ws-tut-drag-3d');
    const zone = backdrop.querySelector('#ws-tut-upload-zone');
    const pill = backdrop.querySelector('#ws-tut-upload-pill');
    if (!rig || !card3d) return;

    rig.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || st.s3Animating || st.s3Done) return;
      e.preventDefault();
      cleanupDrag();
      const reduced = document.documentElement.dataset.motionEffective === 'off'
        || document.documentElement.dataset.motionEffective === 'reduced';
      rig.style.transition = 'none';
      card3d.style.transition = 'none';
      rig.classList.add('is-dragging');

      const startedAt = performance.now();
      dragState = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        tx: 0,
        ty: 0,
        tiltY: 0,
        isHot: false,
        rig,
        card3d,
        zone,
        pill,
        raf: 0,
      };
      const tick = (now) => {
        if (!dragState) return;
        const p = Math.min(1, (now - startedAt) / 860);
        const eased = p * p * p * (p * (p * 6 - 15) + 10);
        const spin = reduced ? 0 : eased * 360;
        const tilt = reduced ? 0 : dragState.tiltY;
        dragState.tiltY *= 0.86;
        const pitch = dragState.isHot ? 8 : 0;
        card3d.style.transform = reduced
          ? 'none'
          : `rotateX(${pitch}deg) rotateY(${(spin + tilt).toFixed(1)}deg)`;
        dragState.raf = requestAnimationFrame(tick);
      };
      dragState.raf = requestAnimationFrame(tick);
      window.addEventListener('pointermove', onDragMove);
      window.addEventListener('pointerup', onDragEnd);
      window.addEventListener('pointercancel', onDragEnd);
    });
  }

  function runAutoDemoStep3() {
    if (st.s3Animating || st.s3Done) return;
    const rig = backdrop.querySelector('#ws-tut-drag-rig');
    const card3d = backdrop.querySelector('#ws-tut-drag-3d');
    const zone = backdrop.querySelector('#ws-tut-upload-zone');
    const pill = backdrop.querySelector('#ws-tut-upload-pill');
    if (!rig || !card3d) return;
    st.s3Animating = true;
    const reduced = document.documentElement.dataset.motionEffective === 'off'
      || document.documentElement.dataset.motionEffective === 'reduced';
    rig.style.transition = 'transform 620ms cubic-bezier(0.22, 1, 0.36, 1)';
    rig.style.transform = 'translate3d(0, -110px, 0) scale(1.03)';
    if (!reduced) {
      card3d.style.transition = 'transform 760ms cubic-bezier(0.42, 0, 0.2, 1)';
      card3d.style.transform = 'rotateX(6deg) rotateY(360deg)';
    }
    demoTimer = setTimeout(() => {
      if (zone) zone.classList.add('is-hot');
      demoTimer = setTimeout(() => {
        st.s3Animating = false;
        dragState = { tx: 0, ty: -110 };
        triggerStep3UploadSuccess(rig, card3d, pill);
        dragState = null;
      }, 360);
    }, 520);
  }

  backdrop.addEventListener('contextmenu', (e) => {
    const t = e.target && e.target.closest ? e.target.closest('[data-tut-act]') : null;
    if (!t) return;
    const act = t.dataset.tutAct;
    if (act === 's1-open-menu') {
      e.preventDefault();
      st.s1MenuOpen = true;
      render();
    } else if (act === 's2-open-menu') {
      e.preventDefault();
      st.s2Picking = false;
      st.s2MenuOpen = true;
      render();
    }
  });

  backdrop.addEventListener('click', (e) => {
    const gotoBtn = e.target && e.target.closest ? e.target.closest('[data-tut-goto]') : null;
    if (gotoBtn) {
      const idx = Number(gotoBtn.dataset.tutGoto);
      if (idx >= 0 && idx <= 2) { st.step = idx; render(); }
      return;
    }
    const slotBtn = e.target && e.target.closest ? e.target.closest('[data-tut-slot]') : null;
    if (slotBtn) {
      const idx = Number(slotBtn.dataset.tutSlot);
      if (DEMO_SLOTS[idx]) {
        st.s2Slot = DEMO_SLOTS[idx];
        st.s2Picking = false;
        st.s2MenuOpen = false;
        st.s2Done = true;
        render();
      }
      return;
    }
    const btn = e.target && e.target.closest ? e.target.closest('[data-tut-act]') : null;
    if (!btn) return;
    const act = btn.dataset.tutAct;
    if (act === 'skip') { close('skip'); return; }
    if (act === 'finish') { close('done'); return; }
    if (act === 'prev') { if (st.step > 0) { st.step--; render(); } return; }
    if (act === 'next') { if (st.step < 2) { st.step++; render(); } return; }
    if (act === 's1-open-menu') { st.s1MenuOpen = true; render(); return; }
    if (act === 's1-extract') { st.s1MenuOpen = false; st.s1Done = true; render(); return; }
    if (act === 's2-open-menu') { st.s2Picking = false; st.s2MenuOpen = true; render(); return; }
    if (act === 's2-pick') { st.s2MenuOpen = false; st.s2Picking = true; render(); return; }
    if (act === 's3-auto') { runAutoDemoStep3(); return; }
    if (act === 's3-replay') { st.s3Done = false; st.s3Animating = false; render(); return; }
  });

  render();
  activeCtrl = { close };
  return activeCtrl;
}
