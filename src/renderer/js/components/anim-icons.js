'use strict';
/**
 * 控件图标本体 Q 弹微动效（Animated Vector Icons）
 *
 * 原理：
 *   - SVG <use> 处于封闭 Shadow DOM，无法对子图形单独做动画；
 *   - 本模块为高频核心图标输出「带语义子部件 class 的内联 24×24 矢量 <svg>」，
 *     所有动效都在 SVG 内部矢量坐标系里完成，既实现子部件独立 Q 弹运动，
 *     又避免外层 16px 整图 GPU 缩放导致的发糊与文字 ClearType 丢失。
 *   - 触发采用双轨制：
 *       1) 展开/点亮型（收藏、切片箱、同款变体、耗材盒、设置齿轮）：父控件 :hover 驱动弹性 transition，移开平滑复原；
 *       2) 撞击/摆动型（全部模型四方块相撞、时钟指针摆动、打印吐件、重复错位、扳手拧动、对勾重绘、刷新、骰子）：
 *          通过全局 pointerover 委托在父控件进入时打 data-play="1"，播完一整套关键帧后 animationend 自动清除，
 *          快速划过也不会中途硬断，移开自然回归默认静态。
 */

const BASE_ATTRS = 'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';

/**
 * 拆层内联 SVG 图标定义表。
 * mode:
 *   'once'  = pointerenter 触发一次完整 Q 弹关键帧（data-play="1"）
 *   'hover' = 父控件 :hover 持续展开/点亮，移开平滑复原
 */
const ANIM_ICONS = {
  // 全部模型：四个独立小正方形，向中心 Q 弹撞击再回弹
  'i-grid': {
    mode: 'once',
    body:
      '<rect class="ai-grid-tl" width="7" height="7" x="3" y="3" rx="1.2"/>' +
      '<rect class="ai-grid-tr" width="7" height="7" x="14" y="3" rx="1.2"/>' +
      '<rect class="ai-grid-bl" width="7" height="7" x="3" y="14" rx="1.2"/>' +
      '<rect class="ai-grid-br" width="7" height="7" x="14" y="14" rx="1.2"/>',
  },

  // 收藏：五角星 Q 弹膨胀点亮暖金填充 + 3 颗微星芒闪耀
  'i-star': {
    mode: 'hover',
    body:
      '<circle class="ai-star-s1" cx="4" cy="4.5" r="1" fill="currentColor" stroke="none"/>' +
      '<circle class="ai-star-s2" cx="20" cy="4.5" r="1" fill="currentColor" stroke="none"/>' +
      '<circle class="ai-star-s3" cx="20.5" cy="18.5" r="0.9" fill="currentColor" stroke="none"/>' +
      '<path class="ai-star-body" d="M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.122 2.122 0 0 0 1.597-1.16z"/>',
  },

  // 最近打开：表盘不动，独立分针快扫回弹 + 时针 Q 弹摆动
  'i-clock': {
    mode: 'once',
    body:
      '<circle class="ai-clock-face" cx="12" cy="12" r="9.5"/>' +
      '<line class="ai-clock-hour" x1="12" y1="12" x2="15.5" y2="14"/>' +
      '<line class="ai-clock-min" x1="12" y1="12" x2="12" y2="6.5"/>',
  },

  // 切片模型：切片盒顶盖 Q 弹掀开 + 内部切片层浮起探头
  'i-slice': {
    mode: 'hover',
    body:
      '<path class="ai-slice-bot" d="M3 16.5 12 21l9-4.5"/>' +
      '<path class="ai-slice-mid" d="M3 12 12 16.5 21 12"/>' +
      '<g class="ai-slice-lid">' +
        '<path d="M12 3 3 7.5 12 12l9-4.5-9-4.5Z"/>' +
        '<path d="m8.2 9.4 7.6-3.8" opacity=".65"/>' +
      '</g>',
  },

  // 设备中心：打印机本体 + 顶部打印件/出纸微吐 Q 弹
  'i-printer': {
    mode: 'once',
    body:
      '<path class="ai-printer-top" d="M6 9V3a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v6"/>' +
      '<path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/>' +
      '<rect class="ai-printer-sheet" x="6" y="14" width="12" height="8" rx="1"/>',
  },

  // 重复文件：前后两张卡片像洗牌一样轻错开再回弹
  'i-copy': {
    mode: 'once',
    body:
      '<path class="ai-copy-back" d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>' +
      '<rect class="ai-copy-front" width="14" height="14" x="8" y="8" rx="2" ry="2"/>',
  },

  // 同款变体：三层菱形手风琴式上下舒展拉开，移开合拢
  'i-layers': {
    mode: 'hover',
    body:
      '<path class="ai-layers-bot" d="M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 17"/>' +
      '<path class="ai-layers-mid" d="M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 12"/>' +
      '<path class="ai-layers-top" d="M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83z"/>',
  },

  // 损坏文件：扳手以握柄轻快拧动两下
  'i-wrench': {
    mode: 'once',
    body:
      '<path class="ai-wrench-body" d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.106-3.105c.32-.322.863-.22.983.218a6 6 0 0 1-8.259 7.057l-7.91 7.91a1 1 0 0 1-2.999-3l7.91-7.91a6 6 0 0 1 7.057-8.259c.438.12.54.662.219.984z"/>',
  },

  // 打印回执：对勾丝滑一笔重绘并微弹
  'i-check': {
    mode: 'once',
    body:
      '<path class="ai-check-mark" d="M20 6 9 17l-5-5"/>',
  },

  // 耗材管理：纸箱顶盖向两侧/上方轻掀打开
  'i-box': {
    mode: 'hover',
    body:
      '<path class="ai-box-body" d="M3.3 7.5v8.5a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V7.5"/>' +
      '<path class="ai-box-mid" d="M12 22V12"/>' +
      '<g class="ai-box-lid">' +
        '<path d="M21 7.5 12 12 3 7.5l9-4.5 9 4.5Z"/>' +
        '<path d="m7.5 5.2 9 4.5" opacity=".75"/>' +
      '</g>',
  },

  // 顶栏刷新：鼠标悬停持续循环顺时针转动，移开平滑停住
  'i-refresh': {
    mode: 'hover',
    body:
      '<g class="ai-refresh-spin">' +
        '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/>' +
        '<path d="M21 3v5h-5"/>' +
        '<path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/>' +
        '<path d="M8 16H3v5"/>' +
      '</g>',
  },

  // 顶栏设置：齿轮悬停持续优雅转动
  'i-settings': {
    mode: 'hover',
    body:
      '<g class="ai-gear-spin">' +
        '<path d="M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915"/>' +
        '<circle cx="12" cy="12" r="3"/>' +
      '</g>',
  },

  // 顶栏轮盘：两个骰子分别独立摇动（悬停循环 Q 弹摇晃）
  'i-dice': {
    mode: 'hover',
    body:
      '<g class="ai-dice-back">' +
        '<path d="m17.92 14 3.5-3.5a2.24 2.24 0 0 0 0-3l-5-4.92a2.24 2.24 0 0 0-3 0L10 6"/>' +
        '<path d="M15 6h.01"/><path d="M18 9h.01"/>' +
      '</g>' +
      '<g class="ai-dice-front">' +
        '<rect width="12" height="12" x="2" y="10" rx="2" ry="2"/>' +
        '<path d="M6 18h.01"/><path d="M10 14h.01"/>' +
      '</g>',
  },

  // 顶栏主题：月亮 ↔ 太阳双层矢量形变切换（悬停月亮变太阳 / 深色下太阳变月亮）
  'i-theme-dual': {
    mode: 'hover',
    body:
      '<g class="ai-theme-moon">' +
        '<path d="M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401"/>' +
      '</g>' +
      '<g class="ai-theme-sun">' +
        '<circle cx="12" cy="12" r="4"/>' +
        '<path d="M12 2v2"/><path d="M12 20v2"/>' +
        '<path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/>' +
        '<path d="M2 12h2"/><path d="M20 12h2"/>' +
        '<path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>' +
      '</g>',
  },

  // 卡片动作 · 来源网页地球：悬停经线 3D 自转
  'i-globe': {
    mode: 'hover',
    body:
      '<circle cx="12" cy="12" r="9.5"/>' +
      '<line x1="2.5" y1="12" x2="21.5" y2="12"/>' +
      '<ellipse class="ai-globe-m1" cx="12" cy="12" rx="4.2" ry="9.5"/>' +
      '<ellipse class="ai-globe-m2" cx="12" cy="12" rx="8.0" ry="9.5"/>',
  },

  // 卡片动作 · 打开文件夹：悬停前盖 Q 弹掀开
  'i-folder-open': {
    mode: 'hover',
    body:
      '<path class="ai-folder-back" d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>' +
      '<path class="ai-folder-flap" d="M2.2 10.2h19.6l-1.5 8.1a2 2 0 0 1-1.96 1.7H5.66a2 2 0 0 1-1.96-1.7l-1.5-8.1Z"/>',
  },

  // 卡片动作 · 删除垃圾桶：悬停桶盖 Q 弹掀开
  'i-trash': {
    mode: 'hover',
    body:
      '<g class="ai-trash-lid">' +
        '<path d="M3 6h18"/>' +
        '<path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>' +
      '</g>' +
      '<g class="ai-trash-body">' +
        '<path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/>' +
        '<path d="M10 11v6"/><path d="M14 11v6"/>' +
      '</g>',
  },
};

export function hasAnimIcon(id) {
  return Object.prototype.hasOwnProperty.call(ANIM_ICONS, id);
}

/** 构造拆层内联动效 SVG；在经典自绘图标（legacy）模式下不启用，由调用方回落 sprite */
export function renderAnimIcon(id, cls = 'ico') {
  const def = ANIM_ICONS[id];
  if (!def) return null;
  const slug = id.replace(/^i-/, '');
  return '<svg class="' + cls + ' ico-anim ico-anim-' + slug + '" data-anim-icon="' + slug +
    '" data-anim-mode="' + def.mode + '" ' + BASE_ATTRS + '>' + def.body + '</svg>';
}

/**
 * 将静态 HTML 顶栏中的指定按钮图标升级为拆层动效 SVG（跳过动态换图标的 #btn-theme）。
 * 切到 legacy 风格时保留 sprite，避免覆盖经典自绘图标。
 */
export function hydrateStaticAnimIcons() {
  if (typeof document === 'undefined') return;
  if (document.documentElement.dataset.iconset === 'legacy') return;
  const targets = [
    ['#btn-scan', 'i-refresh'],
    ['#btn-filaments', 'i-box'],
    ['#btn-roulette', 'i-dice'],
    ['#btn-theme', 'i-theme-dual'],
    ['#btn-settings', 'i-settings'],
  ];
  for (const [sel, id] of targets) {
    const btn = document.querySelector(sel);
    if (!btn) continue;
    const oldSvg = btn.querySelector('svg.ico');
    if (!oldSvg || oldSvg.classList.contains('ico-anim')) continue;
    const html = renderAnimIcon(id, 'ico');
    if (!html) continue;
    const tmp = document.createElement('span');
    tmp.innerHTML = html;
    const nextSvg = tmp.firstElementChild;
    if (nextSvg) oldSvg.replaceWith(nextSvg);
  }
  // 语言按钮：「中」悬停 Q 弹翻转为「EN」（英文界面则「EN」翻转为「中」）
  const langBtn = document.querySelector('#btn-language');
  const langLbl = document.querySelector('#lang-label');
  if (langBtn && langLbl && !langBtn.querySelector('.ai-lang-alt')) {
    langBtn.classList.add('ai-lang-btn');
    const alt = document.createElement('span');
    alt.className = 'ai-lang-alt';
    alt.setAttribute('aria-hidden', 'true');
    const isEn = /^en/i.test(document.documentElement.lang || '');
    alt.textContent = isEn ? '中' : 'EN';
    langBtn.appendChild(alt);
  }
}

let mounted = false;

/**
 * 全局轻量事件委托：
 * 当鼠标移入包含「一次性撞击/摆动型」动效图标（data-anim-mode="once"）的控件时，
 * 触发一次完整 Q 弹关键帧并在结束时自动复位，快速划过也不会中途硬断。
 */
export function mountAnimIcons() {
  if (mounted || typeof document === 'undefined') return;
  mounted = true;
  hydrateStaticAnimIcons();

  const TRIGGER_SEL = 'button, .nav-item, .settings-nav-item, .stat, .site-link, .fbtn, .dh-btn, .dh-mini-btn, .dh-icon-btn, .icon-btn';
  let lastTrigger = null;

  document.addEventListener('pointerover', (e) => {
    if (document.documentElement.dataset.motionEffective !== 'full') return;
    if (document.documentElement.dataset.iconset === 'legacy') return;
    const ctrl = e.target && e.target.closest ? e.target.closest(TRIGGER_SEL) : null;
    if (!ctrl || ctrl === lastTrigger) return;
    lastTrigger = ctrl;
    const svg = ctrl.querySelector('svg.ico-anim[data-anim-mode="once"]');
    if (!svg || svg.dataset.play === '1') return;
    svg.dataset.play = '1';
    const clear = () => {
      delete svg.dataset.play;
      svg.removeEventListener('animationend', onEnd);
    };
    const onEnd = () => {
      // 等同图标内最长一段子动画播完再清（用短防抖防止先结束的子部件提前清掉）
      clearTimeout(svg._aiTimer);
      svg._aiTimer = setTimeout(clear, 60);
    };
    svg.addEventListener('animationend', onEnd);
    clearTimeout(svg._aiFallback);
    svg._aiFallback = setTimeout(clear, 900);
  }, { passive: true });

  document.addEventListener('pointerout', (e) => {
    if (!lastTrigger) return;
    const rel = e.relatedTarget;
    if (!rel || !lastTrigger.contains(rel)) lastTrigger = null;
  }, { passive: true });
}
