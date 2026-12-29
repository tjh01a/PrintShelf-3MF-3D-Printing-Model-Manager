'use strict';
/**
 * 动效统一入口 —— 所有新增动效都必须从这里过一遍。
 *
 * 设计契约（见 docs/11-界面美化与动效实施计划书.md §3）：
 *   1. 只动 transform / opacity；单次 ≤220ms；一次只表达一件事。
 *      唯一例外：42 · 拼贴飞入（flyIn）620–700ms，且只在 full 档 + 用户显式打开
 *      「卡片大小拼贴」开关时播放；reduced 降级为纯淡入，off 完全不调用 animate()。
 *   2. 三档：full / reduced / off。系统「减少动态效果」会把档位降到最弱的
 *      reduced（去掉位移 / 转场 / 循环，只留纯 opacity 淡入），但不会把用户在
 *      应用里显式选的「完整」直接变成「无动效」；用户显式选 off 仍一票否决。
 *   3. off 档完全不调用 startViewTransition、不调用 element.animate()，
 *      CSS 侧也用 html[data-motion-effective="off"] 把新增 animation 全部短路。
 *   4. View Transitions 回调内禁止 await / IPC / 磁盘读取；卡片过多时直接跳过快照，
 *      避免几百张卡片参与截图掉帧。
 *   5. 不注册任何全局 MutationObserver / ResizeObserver。
 *
 * 诊断：window.__printshelfMotion（探针 probe-motion.js 读取）。
 */
import { state } from '../state.js';
import { startScanVortex as runScanVortex, isScanVortexActive, cancelScanVortex } from './scan-vortex.js';

const LEVELS = new Set(['full', 'reduced', 'off']);
const MAX_VT_CARDS = 150;
// 仅诊断用：probe-motion.js 通过 __printshelfMotionApi.withLevel() 临时强制档位，
// 不写 settings.json、不改用户偏好，fn 结束自动恢复。
let forcedLevel = null;
// 探针用：临时强制「跟随系统」开关，不写 settings.json
let forcedFollow = null;
const FALLBACK_EASE = 'cubic-bezier(.2, .7, .3, 1)';
// 与 base.css 的 --ease-ui 共用同一条曲线，避免 CSS 过渡与 WAAPI 动画节奏分家。
const EASE = (() => {
  try {
    const v = getComputedStyle(document.documentElement).getPropertyValue('--ease-ui').trim();
    return v || FALLBACK_EASE;
  } catch (_) { return FALLBACK_EASE; }
})();

const diag = (typeof window !== 'undefined')
  ? (window.__printshelfMotion = {
    level: 'full', effective: 'full', vt: 0, vtFallback: 0,
    enter: 0, pulse: 0, fly: 0, flyCards: 0, flyScroll: 0, flyScrollCards: 0,
    spring: 0, glide: 0, platePop: 0, lastReason: '',
  })
  : {
    level: 'full', effective: 'full', vt: 0, vtFallback: 0,
    enter: 0, pulse: 0, fly: 0, flyCards: 0, flyScroll: 0, flyScrollCards: 0,
    spring: 0, glide: 0, platePop: 0, lastReason: '',
  };

/** 记录一次多盘缩略图卡牌分裂弹入（供 probe-motion.js 诊断） */
export function recordPlatePop() { diag.platePop++; }

/** 用户设置的档位；未设置 / 非法值一律按 full */
export function motionLevel() {
  const ui = (state.settings && state.settings.ui) || {};
  return LEVELS.has(ui.motionLevel) ? ui.motionLevel : 'full';
}

/** 系统无障碍偏好；浏览器不会自动关掉 View Transitions，必须自己读 */
export function prefersReducedMotion() {
  try {
    return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  } catch (_) { return false; }
}

/**
 * 实际生效档位。
 * 系统「减少动态效果」优先降到 reduced：既尊重无障碍偏好，又不会让界面完全失去
 * 反馈（reduced 档只保留纯 opacity 淡入，没有位移 / 转场 / 循环动画）。
 * 用户显式选择 off 时一律 off，优先级最高。
 * 本机实测该媒体查询会命中 reduce，若直接压成 off，应用内「完整」选项就等于摆设。
 */
/** 用户是否显式要求「跟随系统减少动态」；默认否，应用内档位优先 */
export function followSystemMotion() {
  if (forcedFollow !== null) return forcedFollow;
  const ui = (state.settings && state.settings.ui) || {};
  return ui.motionFollowSystem === true;
}

export function effectiveLevel() {
  if (forcedLevel) return forcedLevel;
  const level = motionLevel();
  if (level === 'off') return 'off';
  // 2026-11-19 改：系统「减少动态效果」只是建议，不再硬覆盖应用内选择。
  // 只有用户明确打开「跟随系统」时才降档，否则按应用内档位走。
  if (followSystemMotion() && prefersReducedMotion()) return 'reduced';
  return level;
}

/**
 * 某类动效是否允许。reduced 档只保留纯 opacity 淡入（kind='fade'）。
 * grid.js 的单卡反馈、app.js 的内容淡入都用它做入口短路。
 */
export function motionEnabled(kind = 'move') {
  const l = effectiveLevel();
  if (l === 'off') return false;
  if (l === 'reduced') return kind === 'fade';
  return true;
}

/** 把档位写到 <html>，CSS 靠这两个属性短路；bootstrap 与设置变更后都要调一次 */
export function applyMotionPrefs() {
  const root = document.documentElement;
  diag.level = motionLevel();
  diag.effective = effectiveLevel();
  root.dataset.motion = diag.level;
  root.dataset.motionEffective = diag.effective;
  return diag.effective;
}

/** 系统偏好变化时重新同步（只注册一个 matchMedia 监听，不是全局观察器） */
export function watchMotionPrefs() {
  try {
    if (!window.matchMedia) return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = () => applyMotionPrefs();
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onChange);
    else if (typeof mq.addListener === 'function') mq.addListener(onChange);
  } catch (_) { /* 老版本 Electron 不支持监听时，bootstrap 时的读值仍生效 */ }
}

/**
 * 内容区/单卡的一次性淡入。用 WAAPI 而不是加 class：
 * 动画结束自动消失，不会在增量渲染复用的 DOM 节点上留下残留 class。
 */
export function enterView(el, opts = {}) {
  if (!el || typeof el.animate !== 'function') return null;
  const l = effectiveLevel();
  if (l === 'off' || !motionEnabled('fade')) return null;
  const reduced = l === 'reduced';
  const frames = reduced
    ? [{ opacity: 0 }, { opacity: 1 }]
    : [
      { opacity: 0, transform: 'translateY(' + (opts.distance || 6) + 'px)' },
      { opacity: 1, transform: 'translateY(0px)' },
    ];
  const duration = Math.min(220, Number(opts.duration) || (reduced ? 140 : 180));
  diag.enter++;
  return el.animate(frames, { duration, easing: EASE, fill: 'none' });
}

/** 状态反馈脉冲：成功轻微 scale，失败短促横向抖动；reduced 档只做透明度 */
export function pulse(el, kind = 'ok') {
  if (!el || typeof el.animate !== 'function') return null;
  const l = effectiveLevel();
  if (l === 'off') return null;
  let frames;
  let duration = 160;
  if (l === 'reduced') {
    frames = [{ opacity: 1 }, { opacity: 0.55 }, { opacity: 1 }];
    duration = 140;
  } else if (kind === 'error') {
    frames = [
      { transform: 'translateX(0px)', opacity: 1 },
      { transform: 'translateX(-4px)', opacity: 0.85 },
      { transform: 'translateX(3px)', opacity: 0.92 },
      { transform: 'translateX(0px)', opacity: 1 },
    ];
    duration = 200;
  } else {
    frames = [
      { transform: 'scale(1)', opacity: 1 },
      { transform: 'scale(1.06)', opacity: 0.9 },
      { transform: 'scale(1)', opacity: 1 },
    ];
  }
  diag.pulse++;
  return el.animate(frames, { duration, easing: EASE, fill: 'none' });
}

/**
 * Motion 2.0 · 触感微弹簧（收藏星标 / 状态徽标 / 计数变化）。
 * full 档使用 2%–14% 克制微过冲；reduced 档纯透明度微闪；off 档零 animate()。
 */
export function microSpring(el, kind = 'pop') {
  if (!el || typeof el.animate !== 'function') return null;
  const l = effectiveLevel();
  if (l === 'off') return null;
  if (l === 'reduced') {
    diag.spring++;
    return el.animate([{ opacity: 1 }, { opacity: 0.62 }, { opacity: 1 }],
      { duration: 140, easing: EASE, fill: 'none' });
  }
  const frames = kind === 'star'
    ? [
      { transform: 'scale(.82) rotate(-8deg)' },
      { transform: 'scale(1.18) rotate(5deg)', offset: 0.55 },
      { transform: 'scale(1) rotate(0deg)' },
    ]
    : [
      { transform: 'scale(.92)' },
      { transform: 'scale(1.08)', offset: 0.52 },
      { transform: 'scale(1)' },
    ];
  diag.spring++;
  return el.animate(frames, { duration: 210, easing: 'cubic-bezier(.22, 1.12, .36, 1)', fill: 'none' });
}

let glideAnim = null;

/**
 * Motion 2.0 · 侧栏激活项滑动指示条（纯 transform，零 Observer）。
 * 滑动期间隐藏静态 .nav-item.active::before，并把 .nav-glide-bar 对齐到完全一致的
 * 坐标与 3×18px 尺寸，结束后无缝交回 ::before，绝不会出现两条紫条重影。
 */
export function glideNavIndicator(sidebarEl, prevRect, nextEl) {
  if (!sidebarEl || !nextEl || !prevRect || typeof nextEl.getBoundingClientRect !== 'function') return null;
  const l = effectiveLevel();
  if (l !== 'full') return null;
  const nr = nextEl.getBoundingClientRect();
  if (!(nr.height > 0) || !(prevRect.height > 0)) return null;
  const dy = (prevRect.top + prevRect.height / 2) - (nr.top + nr.height / 2);
  if (Math.abs(dy) < 2 || Math.abs(dy) > 900) return null;

  if (glideAnim) {
    try { glideAnim.cancel(); } catch (_) {}
    glideAnim = null;
  }

  let bar = sidebarEl.querySelector('.nav-glide-bar');
  if (!bar) {
    bar = document.createElement('span');
    bar.className = 'nav-glide-bar';
    bar.setAttribute('aria-hidden', 'true');
    sidebarEl.appendChild(bar);
  }
  const sr = sidebarEl.getBoundingClientRect();
  const h = 18;
  const top = nr.top - sr.top + sidebarEl.scrollTop + (nr.height - h) / 2;
  const left = nr.left - sr.left;
  bar.style.left = Math.round(left) + 'px';
  bar.style.top = Math.round(top) + 'px';
  bar.style.height = h + 'px';
  bar.style.opacity = '1';
  sidebarEl.dataset.gliding = '1';
  diag.glide++;
  const anim = bar.animate([
    { transform: 'translateY(' + dy.toFixed(1) + 'px)' },
    { transform: 'translateY(0px)' },
  ], { duration: 190, easing: 'cubic-bezier(.2, .9, .2, 1)', fill: 'none' });
  glideAnim = anim;
  const done = () => {
    if (glideAnim !== anim) return;
    glideAnim = null;
    if (bar.isConnected) bar.style.opacity = '0';
    delete sidebarEl.dataset.gliding;
  };
  anim.finished.then(done, done);
  return anim;
}

/**
 * 视图切换转场。update 必须是**同步**的 DOM 更新函数，回调内不得 await。
 *
 * 降级路径（都直接 update，不产生任何动画）：
 *   - off 档 / 系统 reduce
 *   - 浏览器不支持 startViewTransition
 *   - 当前卡片数超过 maxCards（避免整页快照掉帧）
 *   - reduced 档（只补一次内容淡入，由调用方传 enterEl）
 *   - startViewTransition 抛错（例如上一次转场还没结束）
 *   - opts.skipVT：调用方自己要做飞入动画（42），两套动画不能叠加
 */
export function withViewTransition(update, opts = {}) {
  diag.lastReason = opts.reason || '';
  applyMotionPrefs();
  const l = diag.effective;
  const fallback = (why) => {
    diag.vtFallback++;
    diag.lastReason = why;
    update();
    if (opts.enterEl && motionEnabled('fade')) enterView(opts.enterEl);
    return null;
  };
  if (l === 'off') return fallback('off');
  if (opts.skipVT) return fallback('skip-vt');
  if (typeof document.startViewTransition !== 'function') return fallback('unsupported');
  const max = Number.isFinite(opts.maxCards) ? opts.maxCards : MAX_VT_CARDS;
  const cards = document.querySelectorAll('#content .card').length;
  if (cards > max) return fallback('too-many-cards');
  if (l === 'reduced') return fallback('reduced');

  let scheduled = false;
  let transition;
  try {
    transition = document.startViewTransition(() => { scheduled = true; update(); });
  } catch (_) {
    // 抛错时回调没有执行过，这里补一次，保证 DOM 一定被更新
    if (scheduled) return null;
    return fallback('throw');
  }
  diag.vt++;
  const before = document.activeElement;
  Promise.resolve(transition.updateCallbackDone).then(() => {
    // 转场把焦点元素换掉时，落回主搜索框而不是让焦点掉到 body
    if (before && before.isConnected === false) {
      const target = document.getElementById('search-input');
      if (target) target.focus({ preventScroll: true });
    }
  }).catch(() => {});
  // 快速连续切换时 finished 可能 reject，吞掉以免 unhandled rejection
  Promise.resolve(transition.finished).catch(() => {});
  return transition;
}

/** 供探针读取，不参与业务逻辑 */
export function motionDiag() {
  return { ...diag, supportsVT: typeof document.startViewTransition === 'function' };
}

// ---------- 42 · 拼贴飞入（唯一允许 >220ms 的动效，且只在 full 档） ----------
/** 正在进行的「进入视图」飞入；同一时间只允许一组，避免连点侧栏时动画叠加 */
let flyHandle = null;
/** 滚动追加/滚动入视批次的飞入句柄：可以有多组（连续滚就会连续播），换视图时一起收掉 */
const appendHandles = new Set();
/** 47/48 · 双向方向感知滚动飞入观察器（严格限定在 #content 容器内，随「卡片飞入动画」开关启停） */
let scrollFlyIO = null;
let scrollFlyContainer = null;
let scrollFlyObserved = new WeakSet();
let scrollFlyArmed = new WeakSet();
let scrollFlyAnimating = new WeakSet();
let scrollFlyGen = 0;
let scrollFlyTimer = null;

function stopScrollFly() {
  scrollFlyGen++;
  if (scrollFlyTimer) { clearTimeout(scrollFlyTimer); scrollFlyTimer = null; }
  if (scrollFlyIO) {
    try { scrollFlyIO.disconnect(); } catch (_) { /* 忽略 */ }
    scrollFlyIO = null;
  }
  scrollFlyContainer = null;
  scrollFlyObserved = new WeakSet();
  scrollFlyArmed = new WeakSet();
  scrollFlyAnimating = new WeakSet();
}

/** 只收「进入视图」那一组：追加批次和它互不干扰。 */
function cancelEnterFlyIn() {
  if (!flyHandle) return;
  const h = flyHandle;
  flyHandle = null;
  try { h.cancel(); } catch (_) { /* 清理失败不影响后续渲染 */ }
}

/** 立刻取消全部飞入（换视图 / 骨架屏 / 卸载）。没有进行中的动画时什么都不做。 */
export function cancelFlyIn() {
  cancelEnterFlyIn();
  stopScrollFly();
  if (!appendHandles.size) return;
  for (const h of Array.from(appendHandles)) {
    try { h.cancel(); } catch (_) { /* 同上 */ }
  }
  appendHandles.clear();
}

/**
 * 批量读布局并挑出要播动画的卡片。
 * 只挑「最终位置落在容器可视区（外扩 margin）内」的卡片，最多 max 张；其余直接就位。
 * 布局一次性读完，之后只写动画，不做读写交替。
 */
function pickCards(list, container, margin, max) {
  let box;
  if (container && typeof container.getBoundingClientRect === 'function') {
    const r = container.getBoundingClientRect();
    box = {
      left: r.left - margin, top: r.top - margin, right: r.right + margin, bottom: r.bottom + margin,
      cx: r.left + r.width / 2, cy: r.top + r.height / 2, w: r.width, h: r.height,
    };
  } else {
    box = {
      left: -margin, top: -margin, right: window.innerWidth + margin, bottom: window.innerHeight + margin,
      cx: window.innerWidth / 2, cy: window.innerHeight / 2, w: window.innerWidth, h: window.innerHeight,
    };
  }
  const measured = [];
  for (const el of list) {
    const r = el.getBoundingClientRect();
    if (!(r.width > 0) || !(r.height > 0)) continue;
    if (r.bottom < box.top || r.top > box.bottom || r.right < box.left || r.left > box.right) continue;
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    measured.push({ el, cx, cy, dist: Math.hypot(cx - box.cx, cy - box.cy), area: r.width * r.height });
  }
  // 离中心近的先到，边缘后到
  measured.sort((a, b) => a.dist - b.dist);
  return { box, picked: measured.slice(0, max) };
}

/**
 * 按「四面八方」的方向给挑好的卡片建动画。
 * 方向 = 卡片最终位置相对容器中心的方向；正好在中心的按序号给角度，保证不是全从上面掉下来。
 * reduced 档只做淡入（≤220ms）；off 档不会走到这里。
 */
function buildAnims(picked, box, level, tune) {
  const anims = [];
  const far = Math.max(box.w, box.h) * tune.far;
  const stepDelay = picked.length > 1 ? Math.min(tune.stepMax, tune.spread / (picked.length - 1)) : 0;
  picked.forEach((m, i) => {
    if (level === 'reduced') {
      anims.push(m.el.animate([{ opacity: 0 }, { opacity: 1 }],
        { duration: 180, delay: Math.round(i * stepDelay), easing: EASE, fill: 'backwards' }));
      return;
    }
    let dx = m.cx - box.cx;
    let dy = m.cy - box.cy;
    const len = Math.hypot(dx, dy);
    if (len < 8) {
      const ang = (i / Math.max(1, picked.length)) * Math.PI * 2;
      dx = Math.cos(ang);
      dy = Math.sin(ang);
    } else {
      dx /= len;
      dy /= len;
    }
    const rot = ((i % 2 === 0) ? 1 : -1) * 6;
    const big = m.area > 120000;
    anims.push(m.el.animate([
      { transform: 'translate(' + (dx * far).toFixed(1) + 'px,' + (dy * far).toFixed(1) + 'px) scale(.6) rotate(' + rot + 'deg)', opacity: 0 },
      { transform: 'translate(0px,0px) scale(1) rotate(0deg)', opacity: 1 },
    ], {
      duration: big ? tune.durBig : tune.dur,
      delay: Math.round(i * stepDelay),
      easing: EASE,
      // backwards：delay 期间停在起点（opacity 0），结束后不保留任何 transform，
      // 否则会盖掉 .card:hover 的上浮
      fill: 'backwards',
    }));
  });
  return anims;
}

/** 进入视图：起点在屏幕外（容器长边 0.9 倍），620–700ms，错峰合计 ≤240ms */
const ENTER_TUNE = { far: 0.9, dur: 620, durBig: 700, stepMax: 18, spread: 240 };
/** 滚动追加：距离短、时长短、错峰更长，看起来像卡片一条条流进来 */
const APPEND_TUNE = { far: 0.45, dur: 420, durBig: 480, stepMax: 26, spread: 460 };

/**
 * 卡片从「四面八方」飞进最终位置（进入视图时用）。
 *
 * 方向 = 卡片最终位置相对容器中心的方向；距离 = 容器长边的 0.9 倍（起点在屏幕外）。
 * 只播「最终位置落在容器可视区（外扩 200px）内」的卡片，最多 maxCards 张；其余直接就位。
 *
 * 档位：full = 完整飞入；reduced = 纯淡入（≤220ms）；off = 一个 element.animate() 都不调用。
 *
 * 调用时容器可能还没有布局：从空视图切回来时 #content 仍是 display:none
 * （空状态要等 renderGrid 之后才收掉），这时直接量会得到一堆 0×0 的矩形，一张卡都播不出来。
 * 所以先判断有没有布局；没有就整块藏起来，等布局出来的那一帧再量，量不到就原样还回去。
 *
 * 动画期间把滚动容器锁成 overflow:hidden（CSS 侧 #content[data-flying="1"]），
 * 并用 padding-right 补回滚动条宽度；用户一滚就立刻收掉。
 *
 * @param {HTMLElement[]} cards 已经插入 DOM 的卡片
 * @param {{container?:HTMLElement, maxCards?:number}} opts
 * @returns {{count:number,total:number,cancel:Function}} count 在真正开播时才写入
 */
/**
 * 飞入开播前预热所有参与飞入的卡片缩略图：
 * 1. 把还带 data-src 的图片立刻赋上 src，并将 loading 改为 eager，避免左右列飞在视口外被懒加载延后；
 * 2. 若图片尚未解码完成，短暂等待全部解码完毕（上限 maxWaitMs，默认 140ms）再统一开飞，
 *    确保所有卡片同步带图飞入、不出现「一半有图一半空白」的割裂感。
 */
function preloadFlyImages(els, maxWaitMs = 140) {
  const pending = [];
  for (const el of els) {
    if (!el || typeof el.querySelectorAll !== 'function') continue;
    const imgs = el.querySelectorAll('img.card-img, img');
    for (const img of imgs) {
      const ds = img.getAttribute && img.getAttribute('data-src');
      if (ds) {
        img.removeAttribute('data-src');
        try { img.loading = 'eager'; } catch (_) {}
        img.src = ds;
      } else if (img.getAttribute && img.getAttribute('src')) {
        try { if (img.loading === 'lazy') img.loading = 'eager'; } catch (_) {}
      }
      if (maxWaitMs <= 0) continue;
      if (!img.getAttribute || !img.getAttribute('src')) continue;
      if (img.complete && img.naturalWidth > 0) continue;
      pending.push(new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          img.removeEventListener('load', onLoad);
          img.removeEventListener('error', done);
          resolve();
        };
        const onLoad = () => {
          if (typeof img.decode === 'function') {
            img.decode().then(done, done);
          } else {
            done();
          }
        };
        img.addEventListener('load', onLoad, { once: true });
        img.addEventListener('error', done, { once: true });
        if (img.complete) onLoad();
      }));
    }
  }
  if (!pending.length || maxWaitMs <= 0) return null;
  return Promise.race([
    Promise.all(pending),
    new Promise((resolve) => setTimeout(resolve, maxWaitMs)),
  ]);
}

export function flyIn(cards, opts = {}) {
  cancelEnterFlyIn();
  const container = opts.container || null;
  const level = effectiveLevel();
  const list = Array.isArray(cards) ? cards.filter((c) => c && typeof c.animate === 'function') : [];
  const max = Number.isFinite(opts.maxCards) ? opts.maxCards : 60;
  const margin = 200;

  let cancelled = false;
  let started = false;
  let attempts = 0;
  let anims = [];
  let pickedEls = [];
  let restorePadding = null;
  let hiddenByUs = false;
  let onUserScroll = null;

  const handle = {
    count: 0,
    total: list.length,
    cancel() {
      cancelled = true;
      for (const a of anims) { try { a.cancel(); } catch (_) { /* 已结束 */ } }
      cleanup();
    },
  };

  function cleanup() {
    for (const el of pickedEls) scrollFlyAnimating.delete(el);
    pickedEls = [];
    if (container) {
      delete container.dataset.flying;
      if (hiddenByUs) { container.style.visibility = ''; hiddenByUs = false; }
      if (restorePadding !== null) { container.style.paddingRight = restorePadding; restorePadding = null; }
    }
    if (onUserScroll) {
      window.removeEventListener('wheel', onUserScroll, true);
      if (container) container.removeEventListener('scroll', onUserScroll);
      onUserScroll = null;
    }
    if (flyHandle === handle) flyHandle = null;
  }

  if (!list.length || level === 'off') return handle;
  flyHandle = handle;

  /** 容器此刻有没有布局（display:none 时宽高都是 0）。 */
  function layoutReady() {
    if (!container || typeof container.getBoundingClientRect !== 'function') return true;
    const r = container.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }
  function retry() {
    if (cancelled || started) return;
    if (attempts++ >= 4) { cleanup(); return; }
    // rAF 在窗口被遮挡时不触发，所以再挂一个定时器兜底；tryStart 自带幂等保护
    requestAnimationFrame(tryStart);
    setTimeout(tryStart, 60);
  }
  function tryStart() {
    if (cancelled || started) return;
    if (!layoutReady()) { retry(); return; }
    start();
  }

  if (!layoutReady()) {
    // 藏起来：布局出来的那一帧卡片不能先原样闪一下
    container.style.visibility = 'hidden';
    hiddenByUs = true;
    retry();
    return handle;
  }
  start();
  return handle;

  function start() {
    started = true;
    // 锁滚动容器 + 补回滚动条宽度。这一步必须放在读卡片布局之前。
    if (container) {
      const before = container.clientWidth;
      container.dataset.flying = '1';
      const after = container.clientWidth;
      if (after > before) {
        const pad = parseFloat(getComputedStyle(container).paddingRight) || 0;
        restorePadding = container.style.paddingRight;
        container.style.paddingRight = (pad + (after - before)) + 'px';
      }
    }

    const { box, picked } = pickCards(list, container, margin, max);
    if (!picked.length) { cleanup(); return; }
    // 登记进 scrollFlyAnimating：防止紧随其后的 observeScrollFly 读到「飞在半空、仍在视口外」的坐标而二次触发抽搐
    pickedEls = picked.map((m) => m.el);
    for (const el of pickedEls) {
      scrollFlyArmed.delete(el);
      scrollFlyAnimating.add(el);
    }
    handle.count = picked.length;
    diag.fly++;
    diag.flyCards = picked.length;
    const d = typeof window !== 'undefined' ? window.__printshelfRender : null;
    if (d) {
      d.flyCards = picked.length;
      if (d.lastFly) d.lastFly.count = picked.length;
    }

    const launchAnims = () => {
      if (cancelled || flyHandle !== handle) return;
      anims = buildAnims(picked, box, level, ENTER_TUNE);
      // 动画已经就位（起点 opacity 0），可以放开了：没被选中的卡片此刻就该原样可见
      if (hiddenByUs && container) { container.style.visibility = ''; hiddenByUs = false; }

      onUserScroll = () => {
        // 用户一滚就收：动画期间容器是 overflow:hidden，本来也滚不动
        if (flyHandle === handle) { flyHandle = null; handle.cancel(); }
      };
      if (container) {
        window.addEventListener('wheel', onUserScroll, { capture: true, passive: true });
        container.addEventListener('scroll', onUserScroll, { passive: true });
      }
      Promise.allSettled(anims.map((a) => a.finished)).then(() => {
        if (flyHandle === handle) cleanup();
      });
    };

    // 同步预热所有飞入卡片的缩略图：若都已缓存则 0ms 立即开飞；若有未解码图片则短暂隐藏并等解码完成（上限 140ms）后统一开飞
    const waitImgs = preloadFlyImages(pickedEls, 140);
    if (!waitImgs) {
      launchAnims();
    } else {
      if (container && !hiddenByUs) {
        container.style.visibility = 'hidden';
        hiddenByUs = true;
      }
      waitImgs.then(launchAnims);
    }
  }
}

/**
 * 滚动追加批次的飞入（「源源不断」那一下）。
 *
 * 和进入视图的 flyIn 的区别：
 *   - 不锁滚动容器、不改 padding：用户正在滚，锁住就滚不动了；
 *   - 不监听滚动取消：滚动正是触发它的事件；
 *   - 距离更短、时长更短、错峰更长：看起来像卡片一条条流进来；
 *   - 可视区外扩 margin 更大：追加的批次落在视口下方，要把即将进来的那批提前播上。
 * 句柄登记在 appendHandles 里，换视图时由 cancelFlyIn() 一起收掉。
 *
 * @param {HTMLElement[]} cards 这一批刚追加进 DOM 的卡片
 * @param {{container?:HTMLElement, maxCards?:number, margin?:number}} opts
 * @returns {{count:number,total:number,cancel:Function}}
 */
export function flyInBatch(cards, opts = {}) {
  const container = opts.container || null;
  const level = effectiveLevel();
  const list = Array.isArray(cards) ? cards.filter((c) => c && typeof c.animate === 'function') : [];
  const max = Number.isFinite(opts.maxCards) ? opts.maxCards : 60;
  // 只立刻播「已经落在当前视口内（少量外扩）」的新增卡片；其余落在视口下方的交给
  // observeScrollFly，等用户真正往下滚到那一行时再飞入，避免在屏幕外提前播完。
  const margin = Number.isFinite(opts.margin) ? opts.margin : 80;
  let anims = [];
  const handle = {
    count: 0,
    total: list.length,
    cancel() {
      for (const a of anims) { try { a.cancel(); } catch (_) { /* 已结束 */ } }
      appendHandles.delete(handle);
    },
  };
  if (!list.length || level === 'off') return handle;
  if (container && typeof container.getBoundingClientRect === 'function') {
    const r = container.getBoundingClientRect();
    if (!(r.width > 0) || !(r.height > 0)) return handle;   // 还没布局：等下一次追加
  }

  const { box, picked } = pickCards(list, container, margin, max);
  const pickedSet = new Set();
  if (picked.length) {
    preloadFlyImages(picked.map((m) => m.el), 0);
    for (const m of picked) {
      pickedSet.add(m.el);
      scrollFlyArmed.delete(m.el);
      scrollFlyAnimating.add(m.el);
    }
    anims = buildAnims(picked, box, level, APPEND_TUNE);
    handle.count = picked.length;
    handle.cancel = () => {
      for (const a of anims) { try { a.cancel(); } catch (_) { /* 已结束 */ } }
      for (const el of pickedSet) scrollFlyAnimating.delete(el);
      appendHandles.delete(handle);
    };
    appendHandles.add(handle);
    Promise.allSettled(anims.map((a) => a.finished)).then(() => {
      for (const el of pickedSet) scrollFlyAnimating.delete(el);
      appendHandles.delete(handle);
    });

    diag.flyAppend = (diag.flyAppend || 0) + 1;
    diag.flyAppendCards = picked.length;
    const d = typeof window !== 'undefined' ? window.__printshelfRender : null;
    if (d) {
      d.flyAppend = (d.flyAppend || 0) + 1;
      d.flyAppendCards = picked.length;
    }
  }
  const rest = list.filter((el) => !pickedSet.has(el));
  if (rest.length && container) {
    observeScrollFly(rest, container);
  }
  return handle;
}

/** 48 · 双向滚动入视（向下/向上滚动时，离开视口再重新进入的卡片按滚动方向丝滑落位，无过冲抖动） */
const SCROLL_SPRING_EASE = 'cubic-bezier(.16, 1, .3, 1)';
const SCROLL_TUNE = { dxMax: 32, dyBase: 38, dyBig: 48, dur: 340, durBig: 390, stepMax: 18, spread: 160 };

function animateScrollCards(entries, container) {
  const level = effectiveLevel();
  if (level === 'off' || !entries.length) return null;
  const cr = container && typeof container.getBoundingClientRect === 'function'
    ? container.getBoundingClientRect()
    : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
  const cx = cr.left + cr.width / 2;
  const halfW = Math.max(120, cr.width / 2);

  // 判断本批主方向：向上滚入（dir < 0）按从下往上的行序错峰，向下滚入（dir > 0）按从上往下错峰
  const avgDir = entries.reduce((acc, m) => acc + (m.dir || 1), 0) < 0 ? -1 : 1;
  const ordered = entries.slice().sort((a, b) => {
    const rowDiff = Math.abs(a.top - b.top);
    if (rowDiff > 24) return avgDir < 0 ? (b.top - a.top) : (a.top - b.top);
    return a.left - b.left;
  }).slice(0, 32);

  // 一次涌入太多（快速甩滚）时自动收窄位移与错峰，保持 60fps 灵动不眼花
  const fastScale = ordered.length > 10 ? 0.62 : 1;
  const stepDelay = ordered.length > 1
    ? Math.min(SCROLL_TUNE.stepMax, (SCROLL_TUNE.spread * fastScale) / (ordered.length - 1))
    : 0;
  const anims = [];
  ordered.forEach((m, i) => {
    if (!m.el || !m.el.isConnected || typeof m.el.animate !== 'function') return;
    if (level === 'reduced') {
      anims.push(m.el.animate([{ opacity: 0 }, { opacity: 1 }],
        { duration: 150, delay: Math.round(i * 10), easing: EASE, fill: 'backwards' }));
      return;
    }
    const dir = m.dir < 0 ? -1 : 1;
    const relX = Math.max(-1, Math.min(1, ((m.left + m.width / 2) - cx) / halfW));
    const dx = relX * SCROLL_TUNE.dxMax * fastScale;
    const big = m.area > 120000;
    const dy = dir * (big ? SCROLL_TUNE.dyBig : SCROLL_TUNE.dyBase) * fastScale;
    const rot = dir * (relX === 0 ? ((i % 2 === 0) ? 1 : -1) : Math.sign(relX)) * 2.4 * fastScale;
    scrollFlyAnimating.add(m.el);
    const a = m.el.animate([
      {
        transform: 'translate3d(' + dx.toFixed(1) + 'px,' + dy.toFixed(1) + 'px,0) scale(.92) rotate(' + rot.toFixed(1) + 'deg)',
        opacity: 0,
      },
      { transform: 'translate3d(0px,0px,0) scale(1) rotate(0deg)', opacity: 1 },
    ], {
      duration: Math.round((big ? SCROLL_TUNE.durBig : SCROLL_TUNE.dur) * (fastScale < 1 ? 0.86 : 1)),
      delay: Math.round(i * stepDelay),
      easing: SCROLL_SPRING_EASE,
      fill: 'backwards',
    });
    a.finished.catch(() => {}).finally(() => { scrollFlyAnimating.delete(m.el); });
    anims.push(a);
  });
  if (!anims.length) return null;
  const handle = {
    count: anims.length,
    cancel() {
      for (const a of anims) { try { a.cancel(); } catch (_) { /* 已结束 */ } }
      appendHandles.delete(handle);
    },
  };
  appendHandles.add(handle);
  Promise.allSettled(anims.map((a) => a.finished)).then(() => { appendHandles.delete(handle); });
  diag.flyScroll = (diag.flyScroll || 0) + 1;
  diag.flyScrollCards = (diag.flyScrollCards || 0) + anims.length;
  const d = typeof window !== 'undefined' ? window.__printshelfRender : null;
  if (d) {
    d.flyScroll = (d.flyScroll || 0) + 1;
    d.flyScrollCards = (d.flyScrollCards || 0) + anims.length;
  }
  return handle;
}

function ensureScrollFlyIO(container) {
  if (scrollFlyIO && scrollFlyContainer === container) return scrollFlyIO;
  if (scrollFlyIO) {
    try { scrollFlyIO.disconnect(); } catch (_) { /* 忽略 */ }
    scrollFlyIO = null;
  }
  scrollFlyContainer = container;
  if (typeof IntersectionObserver === 'undefined') return null;
  scrollFlyIO = new IntersectionObserver((entries) => {
    if (effectiveLevel() === 'off') { stopScrollFly(); return; }
    const cr = container && typeof container.getBoundingClientRect === 'function'
      ? container.getBoundingClientRect()
      : { top: 0, bottom: window.innerHeight, height: window.innerHeight };
    const midY = cr.top + cr.height / 2;
    const incoming = [];
    for (const en of entries) {
      const el = en.target;
      if (!el || !el.isConnected) continue;
      if (!en.isIntersecting) {
        // 动画播放期间起帧位移会把卡片短暂推出视口边界，绝不能此时重新武装（否则飞完会二次触发抖动）
        if (!scrollFlyAnimating.has(el)) {
          scrollFlyArmed.add(el);
        }
        continue;
      }
      if (!scrollFlyArmed.has(el) || scrollFlyAnimating.has(el)) continue;
      scrollFlyArmed.delete(el);
      const r = en.boundingClientRect || el.getBoundingClientRect();
      if (!(r.width > 0) || !(r.height > 0)) continue;
      const centerY = r.top + r.height / 2;
      const dir = centerY < midY ? -1 : 1;
      incoming.push({ el, left: r.left, top: r.top, width: r.width, area: r.width * r.height, dir });
    }
    if (incoming.length) animateScrollCards(incoming, container);
  }, { root: container || null, rootMargin: '0px 0px 24px 0px', threshold: 0.02 });
  return scrollFlyIO;
}

/**
 * 47/48 · 双向方向感知滚动飞入（严格绑定「卡片飞入动画」开关）：
 *   - 已经在首屏可见的卡片不原地重闪，但仍纳入观察器：滚出视口再滚回来时会从上方飞入；
 *   - 落在视口外的卡片立即武装，滚入视口时按进入方向（下进上浮 / 上进下滑）弹性飞入；
 *   - 关掉「卡片飞入动画」或「界面动效=关闭」时不建观察器、不播双向飞入。
 */
export function observeScrollFly(cards, container, opts = {}) {
  const level = effectiveLevel();
  const list = Array.isArray(cards) ? cards.filter((c) => c && c.isConnected && !scrollFlyObserved.has(c)) : [];
  if (!list.length || !container || level === 'off' || typeof IntersectionObserver === 'undefined') {
    return { observed: 0, immediate: 0 };
  }
  const gen = scrollFlyGen;
  const run = (attempt) => {
    if (gen !== scrollFlyGen || effectiveLevel() === 'off' || !container.isConnected) return { observed: 0, immediate: 0 };
    const cr = container.getBoundingClientRect();
    if (!(cr.width > 0) || !(cr.height > 0)) {
      if (attempt < 4) {
        requestAnimationFrame(() => run(attempt + 1));
        scrollFlyTimer = setTimeout(() => run(attempt + 1), 70);
      }
      return { observed: 0, immediate: 0 };
    }
    const io = ensureScrollFlyIO(container);
    if (!io) return { observed: 0, immediate: 0 };

    const immediate = [];
    let armedCount = 0;
    for (const el of list) {
      if (!el.isConnected || scrollFlyObserved.has(el)) continue;
      scrollFlyObserved.add(el);
      // 正在播进场/追加飞入的卡片不要量它半空中的位置、更不要武装，只挂观察器供后续真正滚出后再用
      if (scrollFlyAnimating.has(el)) {
        io.observe(el);
        continue;
      }
      const r = el.getBoundingClientRect();
      if (!(r.width > 0) || !(r.height > 0)) continue;
      const inView = r.bottom > cr.top + 4 && r.top < cr.bottom - 8;
      if (!inView) {
        scrollFlyArmed.add(el);
        armedCount++;
      } else if (opts.immediateVisible) {
        immediate.push({ el, left: r.left, top: r.top, width: r.width, area: r.width * r.height, dir: 1 });
      }
      io.observe(el);
    }
    if (immediate.length) animateScrollCards(immediate, container);
    return { observed: armedCount, immediate: immediate.length };
  };
  return run(0);
}

/**
 * 48 · 丝滑物理惯性滚轮（默认打开，独立于「卡片飞入动画」开关）：
 *   - 针对 Windows 鼠标滚轮离散步进（一格瞬移 100px），用帧率无关指数阻尼实现丝滑滑行与柔和刹停；
 *   - 仅在 wheel 事件触发时更新 maxY，rAF 循环内不做任何全树样式写入或布局强读，保持满帧丝滑；
 *   - 高精度触控板（小步幅像素滚动）、Ctrl 缩放、拖动滚动条与键盘翻页原样放行，绝不抢控制权；
 *   - 界面动效设为「精简 / 关闭」时自动降级，零开销。
 */
const smoothStates = new Map();

export function detachSmoothScroll(container) {
  if (container) {
    const s = smoothStates.get(container);
    if (!s) return;
    smoothStates.delete(container);
    if (s.raf) cancelAnimationFrame(s.raf);
    try {
      s.el.removeEventListener('wheel', s.onWheel);
      s.el.removeEventListener('scroll', s.onScroll);
      s.el.removeEventListener('pointerdown', s.onInterrupt);
    } catch (_) { /* 忽略 */ }
    return;
  }
  for (const el of Array.from(smoothStates.keys())) detachSmoothScroll(el);
}

export function attachSmoothScroll(container) {
  if (!container || typeof window === 'undefined' || typeof requestAnimationFrame !== 'function') return;
  if (smoothStates.has(container)) return;
  // 定期清理已脱离文档的弹窗/面板滚动容器，防止长驻会话 DOM 引用泄漏
  if (smoothStates.size > 16) {
    for (const el of Array.from(smoothStates.keys())) {
      if (!el || !el.isConnected) detachSmoothScroll(el);
    }
  }

  let targetY = container.scrollTop;
  let currentY = container.scrollTop;
  let cachedMaxY = 0;
  let raf = 0;
  let lastTs = 0;
  let driving = false;
  const entry = { el: container, onWheel: null, onScroll: null, onInterrupt: null, raf: 0 };

  const stopWheelDrive = () => {
    driving = false;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    entry.raf = 0;
    currentY = container.scrollTop;
    targetY = currentY;
  };

  const step = (ts) => {
    raf = 0;
    entry.raf = 0;
    if (!container.isConnected) {
      detachSmoothScroll(container);
      return;
    }
    if (effectiveLevel() !== 'full') {
      stopWheelDrive();
      return;
    }
    const dt = lastTs ? Math.min(0.05, Math.max(0.004, (ts - lastTs) / 1000)) : 0.016;
    lastTs = ts;

    const diff = targetY - currentY;
    if (Math.abs(diff) < 0.5) {
      currentY = targetY;
      container.scrollTop = targetY;
      driving = false;
      return;
    }
    const factor = 1 - Math.exp(-dt * 14);
    currentY += diff * factor;
    container.scrollTop = currentY;
    raf = requestAnimationFrame(step);
    entry.raf = raf;
  };

  const onWheel = (e) => {
    if (effectiveLevel() !== 'full') return;
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    if (!e.deltaY) return;
    if (e.target && e.target !== container && e.target.closest && e.target.closest('.qpop, .context-menu, .modal')) return;
    cachedMaxY = Math.max(0, container.scrollHeight - container.clientHeight);
    if (cachedMaxY <= 2) return;

    let dy = e.deltaY;
    if (e.deltaMode === 1) dy *= 34;
    else if (e.deltaMode === 2) dy *= container.clientHeight * 0.85;
    if (e.deltaMode === 0 && Math.abs(dy) < 42) return;

    e.preventDefault();
    if (!driving) {
      currentY = container.scrollTop;
      targetY = currentY;
      lastTs = 0;
      driving = true;
    }
    targetY = Math.max(0, Math.min(cachedMaxY, targetY + dy * 1.05));
    if (!raf) {
      raf = requestAnimationFrame(step);
      entry.raf = raf;
    }
  };

  const onScroll = () => {
    if (!driving) {
      currentY = container.scrollTop;
      targetY = currentY;
    }
  };

  const onInterrupt = () => {
    stopWheelDrive();
  };

  entry.onWheel = onWheel;
  entry.onScroll = onScroll;
  entry.onInterrupt = onInterrupt;
  container.addEventListener('wheel', onWheel, { passive: false });
  container.addEventListener('scroll', onScroll, { passive: true });
  container.addEventListener('pointerdown', onInterrupt, { passive: true });
  smoothStates.set(container, entry);
  return entry;
}

/**
 * 51 · 全局自适应阻尼滚轮委托：
 *   为设备中心（.dh-stage / .dh-device-list）、打印工作台、设置、耗材、左侧边栏及所有弹窗
 *   自动提供与主页面一致的丝滑惯性阻尼滚动，零逐文件样板代码、不重复接管已显式绑定的容器。
 */
let globalSmoothBound = false;

function findScrollableAncestor(target) {
  let el = target && target.nodeType === 1 ? target : (target && target.parentElement);
  while (el && el !== document.body && el !== document.documentElement) {
    if (smoothStates.has(el)) return el;
    if (el.scrollHeight > el.clientHeight + 2) {
      const ov = getComputedStyle(el).overflowY;
      if (ov === 'auto' || ov === 'scroll') return el;
    }
    el = el.parentElement;
  }
  return null;
}

export function enableGlobalSmoothScroll() {
  if (globalSmoothBound || typeof document === 'undefined') return;
  globalSmoothBound = true;
  document.addEventListener('wheel', (e) => {
    if (e.defaultPrevented || effectiveLevel() !== 'full') return;
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY) || !e.deltaY) return;
    if (e.target && e.target.closest && e.target.closest('.qpop, .context-menu')) return;
    const scroller = findScrollableAncestor(e.target);
    if (!scroller) return;
    let entry = smoothStates.get(scroller);
    if (!entry) {
      entry = attachSmoothScroll(scroller);
      if (entry && entry.onWheel) entry.onWheel(e);
    }
  }, { passive: false });
}

/**
 * 49 · 删除卡片「飞走 + 右侧邻卡 Q 弹撞击补位」（FLIP 物理动画）：
 *   1. 对被删卡片创建 fixed 飞行替身，蓄力轻弹后向右上方甩飞旋转淡出；
 *   2. 同步把原节点移出 DOM，读取剩余可见兄弟卡片的新坐标；
 *   3. 用 FLIP 算出每张邻卡位移差，按波浪顺序撞击过来补位，到位时带轻微碰撞挤压与 Q 弹回弹；
 *   4. 零整墙重建、零闪烁；off 档只做同步移除不播动画。
 */
export function animateCardsRemove(removeEls, container) {
  const targets = Array.isArray(removeEls) ? removeEls.filter((el) => el && el.isConnected) : [];
  if (!targets.length || !container || !container.isConnected) return { removed: 0, moved: 0 };

  const level = effectiveLevel();
  const targetSet = new Set(targets);
  const cr = container.getBoundingClientRect();

  // 1) First：记录被删卡片和视口附近保留兄弟卡片的原始位置
  const removeRects = new Map();
  for (const el of targets) removeRects.set(el, el.getBoundingClientRect());

  const allCards = Array.from(container.querySelectorAll('.card'));
  const beforeRects = new Map();
  if (level !== 'off') {
    for (const el of allCards) {
      if (targetSet.has(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.bottom >= cr.top - 280 && r.top <= cr.bottom + 280 && r.width > 0 && r.height > 0) {
        beforeRects.set(el, r);
      }
    }
  }

  // 2) 为被删卡片生成脱离文档流的飞行替身并播「飞走」动画
  if (level !== 'off') {
    targets.forEach((el, idx) => {
      const r = removeRects.get(el);
      if (!r || !(r.width > 0) || !(r.height > 0)) return;
      const ghost = el.cloneNode(true);
      ghost.removeAttribute('id');
      ghost.style.position = 'fixed';
      ghost.style.left = r.left + 'px';
      ghost.style.top = r.top + 'px';
      ghost.style.width = r.width + 'px';
      ghost.style.height = r.height + 'px';
      ghost.style.margin = '0';
      ghost.style.zIndex = '60';
      ghost.style.pointerEvents = 'none';
      ghost.style.boxSizing = 'border-box';
      document.body.appendChild(ghost);
      const cleanupGhost = () => { try { ghost.remove(); } catch (_) { /* 忽略 */ } };
      if (typeof ghost.animate !== 'function') { cleanupGhost(); return; }
      const anim = level === 'reduced'
        ? ghost.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 240, easing: EASE, fill: 'forwards' })
        : ghost.animate([
            { transform: 'translate3d(0, 0, 0) scale(1) rotate(0deg)', opacity: 1, offset: 0 },
            { transform: 'translate3d(-8px, -14px, 0) scale(1.05) rotate(-4deg)', opacity: 1, offset: 0.24 },
            { transform: 'translate3d(150px, -110px, 0) scale(0.42) rotate(18deg)', opacity: 0, offset: 1 },
          ], {
            duration: 560,
            delay: Math.min(idx * 36, 180),
            easing: 'cubic-bezier(.22, .61, .36, 1)',
            fill: 'forwards',
          });
      anim.finished.catch(() => {}).finally(cleanupGhost);
    });
  }

  // 3) 立即将原卡片移出 DOM，触发网格自然收口
  for (const el of targets) {
    scrollFlyArmed.delete(el);
    scrollFlyAnimating.delete(el);
    el.remove();
  }

  // 4) Invert & Play：右侧/下方邻卡按波浪顺序撞击过来 Q 弹补位
  if (level === 'off' || !beforeRects.size) return { removed: targets.length, moved: 0 };
  const movers = [];
  for (const [el, prev] of beforeRects.entries()) {
    if (!el.isConnected || typeof el.animate !== 'function') continue;
    const next = el.getBoundingClientRect();
    const dx = prev.left - next.left;
    const dy = prev.top - next.top;
    if (Math.abs(dx) > 1.5 || Math.abs(dy) > 1.5) {
      movers.push({ el, dx, dy, top: next.top, left: next.left });
    }
  }
  if (!movers.length) return { removed: targets.length, moved: 0 };

  // 按视觉从上到下、从左到右排序，形成右侧紧邻卡片先撞过来、后面的依次跟撞的多米诺 Q 弹感
  movers.sort((a, b) => (Math.abs(a.top - b.top) > 20 ? a.top - b.top : a.left - b.left));
  const stepDelay = movers.length > 1 ? Math.min(36, 260 / (movers.length - 1)) : 0;

  movers.forEach((m, i) => {
    scrollFlyArmed.delete(m.el);
    scrollFlyAnimating.add(m.el);
    // 稍等 70ms 让被删卡片先起飞，再依次撞击补位，节奏更舒展 Q 弹
    const delay = 70 + Math.round(i * stepDelay);
    let anim;
    if (level === 'reduced') {
      anim = m.el.animate([
        { transform: 'translate3d(' + m.dx.toFixed(1) + 'px,' + m.dy.toFixed(1) + 'px,0)' },
        { transform: 'translate3d(0,0,0)' },
      ], { duration: 300, delay, easing: EASE, fill: 'backwards' });
    } else {
      const sameRow = Math.abs(m.dy) < 12;
      const bumpX = m.dx > 0 ? -10 : (m.dx < 0 ? 10 : 0);
      const bumpY = sameRow ? 0 : -6;
      anim = m.el.animate([
        { transform: 'translate3d(' + m.dx.toFixed(1) + 'px,' + m.dy.toFixed(1) + 'px,0) scale3d(1,1,1)', offset: 0 },
        { transform: 'translate3d(' + bumpX + 'px,' + bumpY + 'px,0) scale3d(0.945,1.04,1)', offset: 0.6 },
        { transform: 'translate3d(' + (-bumpX * 0.4).toFixed(1) + 'px,' + (-bumpY * 0.35).toFixed(1) + 'px,0) scale3d(1.022,0.982,1)', offset: 0.82 },
        { transform: 'translate3d(0,0,0) scale3d(1,1,1)', offset: 1 },
      ], {
        duration: 680,
        delay,
        easing: 'cubic-bezier(.22, 1, .36, 1)',
        fill: 'backwards',
      });
    }
    anim.finished.catch(() => {}).finally(() => { scrollFlyAnimating.delete(m.el); });
  });
  return { removed: targets.length, moved: movers.length };
}

/** 50 · 扫描卡片漩涡动效（独立模块 scan-vortex.js，由 motion.js 统一透传档位与取消钩子） */
export { isScanVortexActive, cancelScanVortex };
export function startScanVortex(container, opts = {}) {
  return runScanVortex(container, { ...opts, level: effectiveLevel(), cancelFlyIn });
}

/** 仅探针：在 fn 执行期间强制某个档位，结束自动恢复。不触碰 settings.json。 */
function withFollowSystem(v, fn) {
  const prev = forcedFollow;
  forcedFollow = (v === true) ? true : (v === false ? false : null);
  try { return fn(); } finally { forcedFollow = prev; }
}

function withLevel(level, fn) {
  const prev = forcedLevel;
  forcedLevel = LEVELS.has(level) ? level : null;
  try { return fn(); } finally { forcedLevel = prev; }
}

if (typeof window !== 'undefined') {
  window.__printshelfMotionApi = {
    level: motionLevel,
    effective: effectiveLevel,
    enabled: motionEnabled,
    prefersReduced: prefersReducedMotion,
    withLevel,
    withFollowSystem,
    followSystem: followSystemMotion,
    withViewTransition,
    enterView,
    pulse,
    microSpring,
    glideNavIndicator,
    flyIn,
    flyInBatch,
    observeScrollFly,
    cancelFlyIn,
    attachSmoothScroll,
    detachSmoothScroll,
    enableGlobalSmoothScroll,
    animateCardsRemove,
    startScanVortex,
    isScanVortexActive,
    cancelScanVortex,
    applyMotionPrefs,
    motionDiag,
  };
}
