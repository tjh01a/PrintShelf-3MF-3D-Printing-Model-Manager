'use strict';
import { t as tr } from '../i18n.js';

/** 网格 / 列表渲染：卡片结构严格照 DOM CONTRACT，事件委托 + 多选 + 懒加载。 */
import { state, setState, subscribe } from '../state.js';
import { api, emitRefresh, emitToast } from '../api.js';
import { escapeHtml, icon, fmtBytes, fmtRelative, qs, qsa } from '../utils.js';
import { openDetail, closeDetail } from './detail.js';
import { openLightbox } from './lightbox.js';
import { openMenu } from '../components/menu.js';
import { syncBulkbar } from '../components/bulkbar.js';
import { confirmDialog, promptDialog, customDialog } from '../components/modal.js';
import { openWorkshop } from './workshop.js';
import { chooseCategory } from '../components/assign.js';
import { openModelsWithChoice, convertOnly } from '../components/openwith.js';
import { enterEditMode, exitEditMode, isEditMode, syncEditBar } from '../components/editmode.js';
import { showQuickOpen, hideSoon, cancelHide, quickOpenContains, close as closeQuickOpen } from '../components/quickopen.js';
import { effectiveLevel, recordPlatePop, motionEnabled, enterView, microSpring, flyIn, flyInBatch, observeScrollFly, cancelFlyIn, attachSmoothScroll, detachSmoothScroll, animateCardsRemove } from '../components/motion.js';
import { computeMosaic, mosaicEnabled, flyEnabled, mosaicMetricOf } from '../components/size-mosaic.js';
import { buildModelGroups, suggestVersionLabel, modelBaseName } from '../components/model-groups.js';

// constants.js 为 CommonJS，渲染层不可 import，按冻结值内联
const PRINT_STATUS = {
  unprinted: { label: tr('未打印') }, queued: { label: tr('待打印') },
  printing: { label: tr('打印中') }, printed: { label: tr('已完成') }, failed: { label: tr('失败') },
};
const STATUS_CYCLE = ['unprinted', 'queued', 'printing', 'printed'];
// 色板最多 6 个圆点，再多显示 +N；卡片最窄 140px，多了会和左下角徽标挤在一起
const MAX_SWATCHES = 6;
// 库文件可被导入的 JSON 覆盖，进 style="background:" 之前必须再校验一次
const SAFE_HEX = /^#[0-9a-fA-F]{6}$/;

let lastClickedId = null;
let mounted = false;
/**
 * 上一次渲染的指纹。收藏 / 打印状态 / 评分这类小改动以前会触发 245 张卡片全量
 * innerHTML 重建（约 1.2 万个节点 + 全部缩略图重新请求解码），点一下星星就卡一下，
 * 而且滚动位置会掉回顶部。现在只对指纹变化的卡片做 replaceChild。
 */
let lastRender = { cls: '', items: [], sig: [] };
/** 网格卡片当前是否挂在 #content 里（特殊视图接管时会被摘下来） */
let gridAttached = false;
/**
 * 切到回执 / 重复 / 变体等特殊视图前，把网格卡片原样摘进这个 fragment。
 * 回来时如果条数没变就直接挂回去：同一批 DOM 节点、同一批已经加载并解码好的
 * <img>，不再付一次 1000 张卡片的全量解析与图片解码。
 */
let detachedCache = null; // { frag, items, sig, scrollTop }
/**
 * 离开模型库时的滚动位置。摘下来的卡片缓存可能因为「条数变了」被丢弃，
 * 这时也要把位置还回去，否则从切片 / 回执切回来会跳回顶部。
 */
let returnScrollTop = 0;
/**
 * 大库分批渲染：首屏只画 PAGE_SIZE 张，滚到接近底部再追加一批。
 * renderedCount 只增不减（换筛选后按新条数封顶），这样刷新不会把已经画出来的卡片
 * 收回去、滚动位置也不会跳；但任何时候都至少保证一整页 —— 否则「筛成 20 条再切回
 * 全部」会只剩 20 张卡，而且内容太短滚不动、追加永远触发不了，看起来像模型丢了。
 */
const PAGE_SIZE = 120;
let renderedCount = 0;
/** 缩略图懒加载：只给快进入视口的卡片设 src，避免一次性把整墙图片都交给解码器 */
let thumbIO = null;
/**
 * 42 · 卡片大小拼贴（Beta）：本次渲染用的分档表 Map<id,{tier,shape,col,row}>。
 * 关闭时恒为 null —— cardHtml 不写 data-tier / data-shape，CSS 一条都不命中。
 * 按 visibleItems() 的数组引用缓存：同一批数据不重算，换筛选 / 换库才重算；
 * appendMore 追加的卡片必须查同一张表，否则滚动时前面的卡会变档。
 */
let activeMosaic = null;
let mosaicCache = { source: null, metric: 'size', map: null };
function refreshMosaic() {
  if (!mosaicEnabled(state)) {
    activeMosaic = null;
    mosaicCache = { source: null, metric: 'size', map: null };
    return null;
  }
  const all = visibleItems();
  const metric = mosaicMetricOf(state);
  if (mosaicCache.source !== all || mosaicCache.metric !== metric || !mosaicCache.map) {
    mosaicCache = { source: all, metric, map: computeMosaic(all, { metric }) };
  }
  activeMosaic = mosaicCache.map;
  return activeMosaic;
}

/** 47 · 根据 #content 实际可用宽度与 --card-w 同步列数档位，避免窄屏/大滑块下 xl(span 3) 横向溢出 */
function syncMosaicCols(content) {
  const root = document.documentElement;
  if (!mosaicEnabled(state) || !content) {
    delete root.dataset.mosaicCols;
    return;
  }
  const w = content.clientWidth || 0;
  if (!(w > 0)) return;
  const cw = Math.max(120, Number(state.cardSize) || 220);
  const cols = Math.max(1, Math.floor((w - 48 + 16) / (cw + 16)));
  root.dataset.mosaicCols = cols <= 2 ? 'narrow' : (cols === 3 ? 'medium' : 'wide');
}
/**
 * 普通视图里「内容完全相同」的重复模型只显示一张卡（折叠），避免 P55_Logo 这类
 * 一次导入产生 4 张外观一样的卡把列表淹没。
 * 折叠只作用在当前查询返回的 items 上：组内的代表取第一张（遵循当前排序），
 * 其余成员隐藏但仍留在 state.items 里 —— 重复文件特殊视图、详情里的「切换文件」
 * 都靠完整列表工作。state.items / selection / stats 一律不改。
 * 首页不提供「展开副本」入口（用户要求）：要查看同组其他文件，点开卡片在详情里切。
 */
let visibleCache = { source: null, groupByModel: false, activeMap: null, items: [], grouped: null };
function visibleItems() {
  const src = state.items || [];
  const groupedOn = !!(state.groupByModel && state.contentMode === 'normal');
  const activeMap = groupedOn ? (state.activeGroupMember || {}) : null;
  if (visibleCache.source !== src || visibleCache.groupByModel !== groupedOn || visibleCache.activeMap !== activeMap) {
    if (groupedOn) {
      const grouped = buildModelGroups(src, activeMap);
      visibleCache = { source: src, groupByModel: true, activeMap, items: grouped.items, grouped };
    } else {
      const seen = new Set();
      const out = [];
      for (const m of src) {
        if (!m) continue;
        const g = m.duplicateGroup;
        if (g && typeof g === 'string') {
          if (seen.has(g)) continue;
          seen.add(g);
        }
        out.push(m);
      }
      visibleCache = { source: src, groupByModel: false, activeMap: null, items: out, grouped: null };
    }
  }
  return visibleCache.items;
}
function modelGroupOf(m) {
  if (!m || !state.groupByModel || state.contentMode !== 'normal') return null;
  visibleItems();
  const g = visibleCache.grouped && visibleCache.grouped.groupByRepId.get(m.id);
  return (g && g.count > 1) ? g : null;
}
function modelGroupByKey(key) {
  if (!key) return null;
  visibleItems();
  return (visibleCache.grouped && visibleCache.grouped.groupByKey.get(key)) || null;
}
/** 同 duplicateGroup 的可见成员数缓存（按 state.items 引用建 Map，避免每卡 O(N) 扫描） */
let dupCountCache = { source: null, map: new Map() };
function dupGroupSize(m) {
  if (!m || !m.duplicateGroup) return 0;
  const src = state.items || [];
  if (dupCountCache.source !== src) {
    const map = new Map();
    for (const x of src) {
      if (x && x.duplicateGroup) map.set(x.duplicateGroup, (map.get(x.duplicateGroup) || 0) + 1);
    }
    dupCountCache = { source: src, map };
  }
  return dupCountCache.map.get(m.duplicateGroup) || 0;
}

/** 分类 ID → 分类对象 O(1) 查表缓存 */
let catMapCache = { source: null, map: new Map() };
function catById(id) {
  if (!id) return null;
  const list = state.categories || [];
  if (catMapCache.source !== list) {
    const map = new Map();
    for (const c of list) if (c && c.id) map.set(c.id, c);
    catMapCache = { source: list, map };
  }
  return catMapCache.map.get(id) || null;
}
function nextStatus(cur) {
  const i = STATUS_CYCLE.indexOf(cur);
  return i < 0 ? 'unprinted' : STATUS_CYCLE[(i + 1) % STATUS_CYCLE.length];
}
function findItem(id) {
  return (state.items || []).find((m) => m && m.id === id) || null;
}
/**
 * 缩略图右下角的耗材色板：不用点进详情就知道这个模型用了几色、分别是什么颜色。
 * 数据来自 meta.filamentColors（core/model3mf.js 按零件 extruder 映射槽位色得到），
 * colorSource='project' 表示没找到零件映射、展示的是切片配置里的全部 AMS 槽位色。
 */
function plateCountOf(meta) {
  const n = Number(meta && meta.plateCount);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

/** 色板颜色：优先用零件映射色；旧记录没有颜色数组时，用逐色面数里的颜色兜底。 */
function colorList(meta) {
  const raw = Array.isArray(meta.filamentColors) ? meta.filamentColors : [];
  const colors = raw.filter((c) => typeof c === 'string' && SAFE_HEX.test(c));
  if (colors.length) return Array.from(new Set(colors));
  const faces = Array.isArray(meta.filamentFaceCounts) ? meta.filamentFaceCounts : [];
  return Array.from(new Set(faces
    .map((f) => (f && typeof f.color === 'string' ? f.color : ''))
    .filter((c) => SAFE_HEX.test(c))));
}

function colorShareData(meta) {
  const colors = colorList(meta).map((c) => c.toLowerCase());
  const plateCount = plateCountOf(meta);
  const types = Array.isArray(meta.filamentTypes) ? meta.filamentTypes : [];
  const typeFor = (color, type) => {
    if (type) return String(type);
    const i = colors.indexOf(color);
    return i >= 0 && types[i] ? String(types[i]) : '';
  };
  const values = new Map();
  const add = (color, type, amount) => {
    if (!SAFE_HEX.test(color) || !(amount > 0)) return;
    const cur = values.get(color) || { color, type: typeFor(color, type), amount: 0 };
    cur.amount += amount;
    if (!cur.type) cur.type = typeFor(color, type);
    values.set(color, cur);
  };

  let basis = 'none';
  const usages = Array.isArray(meta.filamentUsages) ? meta.filamentUsages : [];
  for (const u of usages) {
    const color = typeof (u && u.color) === 'string' ? u.color.toLowerCase() : '';
    const g = Number(u && u.usedG);
    if (color && Number.isFinite(g) && g > 0) add(color, u.type, g);
  }
  if (values.size) basis = 'usage';

  if (!values.size) {
    const faces = Array.isArray(meta.filamentFaceCounts) ? meta.filamentFaceCounts : [];
    for (const f of faces) {
      const color = typeof (f && f.color) === 'string' ? f.color.toLowerCase() : '';
      const n = Number(f && f.faces);
      if (color && Number.isFinite(n) && n > 0) add(color, f.type, n);
    }
    if (values.size) basis = 'faces';
  }

  if (!values.size) {
    return {
      basisLabel: tr('暂无数据'),
      note: tr('这个 3MF 没有逐色克数，也没有可用的对象面数；切片后重新导入可显示真实占比。'),
      plateCount,
      rows: colors.map((c, i) => ({
        color: c, type: types[i] || '', pct: '—', amount: '',
      })),
    };
  }

  // 按色板顺序排列，保证浮层和圆点一一对应；色板里没有的用量颜色补在后面。
  const ordered = [];
  const rest = new Map(values);
  for (const c of colors) {
    const v = rest.get(c);
    if (!v) continue;
    ordered.push(v);
    rest.delete(c);
  }
  for (const v of rest.values()) ordered.push(v);
  const total = ordered.reduce((s, v) => s + v.amount, 0);
  if (!(total > 0)) {
    return {
      basisLabel: tr('暂无数据'),
      note: tr('这个 3MF 没有可用的逐色用量数据。'),
      plateCount,
      rows: colors.map((c, i) => ({ color: c, type: types[i] || '', pct: '—', amount: '' })),
    };
  }

  const pcts = ordered.map((v) => Math.round((v.amount / total) * 1000) / 10);
  const diff = Math.round((100 - pcts.reduce((s, n) => s + n, 0)) * 10) / 10;
  if (pcts.length) pcts[pcts.length - 1] = Math.max(0, Math.round((pcts[pcts.length - 1] + diff) * 10) / 10);
  const fmtPct = (n) => {
    if (n > 0 && n < 0.1) return '<0.1%';
    return n.toFixed(1).replace(/\.0$/, '') + '%';
  };
  return {
    basisLabel: basis === 'usage' ? tr('按耗材用量') : tr('按三角面估算'),
    note: basis === 'usage'
      ? tr('按切片逐色克数计算。')
      : tr('未切片，按对象三角面数估算，仅用于比较各色大致比例。'),
    plateCount,
    rows: ordered.map((v, i) => ({
      color: v.color,
      type: v.type || '',
      pct: fmtPct(pcts[i]),
      amount: basis === 'usage'
        ? (Math.round(v.amount * 10) / 10).toFixed(1) + ' g'
        : Math.round(v.amount).toLocaleString('zh-CN') + tr(' 面'),
    })),
  };
}

function colorsHtml(meta) {
  const colors = colorList(meta);
  if (!colors.length) return '';
  const types = Array.isArray(meta.filamentTypes) ? meta.filamentTypes : [];
  const shown = colors.slice(0, MAX_SWATCHES);
  const more = colors.length - shown.length;
  const plateCount = plateCountOf(meta);
  const desc = (meta.colorSource === 'project'
    ? tr('切片配置中的耗材颜色（未找到零件挤出机映射）')
    : tr('零件用到的耗材颜色')) + '：' +
    colors.map((c, i) => (types[i] ? types[i] + ' ' : '') + c).join('、') +
    (more ? tr('，共 ') + colors.length + tr(' 色') : '') +
    (plateCount > 1 ? tr('；分盘数 ') + plateCount : '') + tr('；悬停查看各色占比');
  const label = escapeHtml(desc);
  // 浮层数据不再内嵌成 data-color-tip：180 张卡就是 40 多 KB 的 JSON，
  // 而且每张卡渲染时都要先算一遍占比。改成悬停时按卡片 id 现算（showColorTip）。
  let html = '<div class="card-colors" role="group" tabindex="0" aria-label="' + label + '">';
  for (let i = 0; i < shown.length; i++) {
    const type = types[i] || '';
    const tip = escapeHtml((type ? type + ' · ' : '') + shown[i]);
    html += '<span class="card-color" style="background:' + shown[i] +
      '" title="' + tip + '"></span>';
  }
  if (more) html += '<span class="card-color-more">+' + more + '</span>';
  return html + '</div>';
}

// 全局色板浮层：卡片和 .card-media 都有 overflow:hidden，浮层必须挂到 body 才不会被裁掉。
let colorTipEl = null;
let colorTipOwner = null;

function ensureColorTip() {
  if (colorTipEl && document.body.contains(colorTipEl)) return colorTipEl;
  colorTipEl = document.createElement('div');
  colorTipEl.className = 'color-tip';
  colorTipEl.setAttribute('role', 'tooltip');
  document.body.appendChild(colorTipEl);
  return colorTipEl;
}

function hideColorTip() {
  colorTipOwner = null;
  if (colorTipEl) colorTipEl.classList.remove('is-on');
}

function showColorTip(el) {
  if (!el || !el.classList || !el.classList.contains('card-colors')) return;
  if (colorTipOwner === el && colorTipEl && colorTipEl.classList.contains('is-on')) return;
  // 数据现算：优先按卡片 id 找模型；找不到（特殊视图里的卡片）再退回旧的内嵌 payload。
  let data = null;
  const card = el.closest ? el.closest('.card') : null;
  const m = card ? findItem(card.dataset.id) : null;
  if (m) {
    data = colorShareData(m.meta || {});
  } else if (el.dataset && el.dataset.colorTip) {
    try { data = JSON.parse(el.dataset.colorTip); } catch (_) { return; }
  }
  if (!data || !Array.isArray(data.rows) || !data.rows.length) return;

  const tip = ensureColorTip();
  const rows = data.rows.map((r) => {
    const color = SAFE_HEX.test(String(r.color || '')) ? String(r.color) : '#999999';
    return '<div class="color-tip-row">' +
      '<i class="color-tip-dot" style="background:' + color + '"></i>' +
      '<div class="color-tip-main"><span class="color-tip-type">' + escapeHtml(r.type || tr('耗材')) + '</span>' +
        '<span class="color-tip-hex">' + escapeHtml(color.toUpperCase()) + '</span></div>' +
      '<b class="color-tip-pct">' + escapeHtml(r.pct || '—') + '</b>' +
      (r.amount ? '<small class="color-tip-amount">' + escapeHtml(r.amount) + '</small>' : '') +
      '</div>';
  }).join('');
  const plates = Number(data.plateCount) || 0;
  const plateText = plates === 1 ? tr('单盘') : (plates > 1 ? plates + ' ' + tr('盘') : '');
  const plateLine = plates > 0
    ? '<div class="color-tip-plates"><span>' + escapeHtml(tr('需打印盘数')) + '</span><b>' +
      escapeHtml(plateText) + '</b></div>'
    : '';
  tip.innerHTML = tr('<div class="color-tip-head"><span>耗材颜色占比</span>') +
    '<span class="color-tip-basis">' + escapeHtml(data.basisLabel || '') + '</span></div>' +
    rows + plateLine + (data.note ? '<div class="color-tip-note">' + escapeHtml(data.note) + '</div>' : '');
  tip.classList.add('is-on');
  colorTipOwner = el;

  const r = el.getBoundingClientRect();
  const tw = tip.offsetWidth;
  const th = tip.offsetHeight;
  let left = r.left;
  left = Math.max(8, Math.min(left, window.innerWidth - tw - 8));
  let top = r.top - th - 8;
  if (top < 8) top = r.bottom + 8;
  if (top + th > window.innerHeight - 8) top = Math.max(8, window.innerHeight - th - 8);
  tip.style.left = left + 'px';
  tip.style.top = top + 'px';
}

function hidePlateTipImmediate() { hidePlateTip(true); }

function bindColorTip() {
  window.addEventListener('scroll', hideColorTip, true);
  window.addEventListener('resize', hideColorTip);
  window.addEventListener('scroll', hidePlateTipImmediate, true);
  window.addEventListener('resize', hidePlateTipImmediate);
}

// ---------- 多盘 3MF 缩略图悬停浮层（挂 body，避免被卡片 overflow:hidden 裁切） ----------
const PLATE_HOVER_DELAY_MS = 220;
const PLATE_OPEN_SPRING = 'cubic-bezier(0.34, 1.56, 0.64, 1)';
const PLATE_CLOSE_EASE = 'cubic-bezier(0.4, 0, 0.85, 0.25)';
let plateTipEl = null;
let plateTipOwner = null;
let plateTipTimer = null;
let plateTipHideTimer = null;
let plateTipToken = 0;
let plateTipAnims = [];
const plateTipCache = new Map();

function cancelPlateAnims() {
  if (plateTipHideTimer) { clearTimeout(plateTipHideTimer); plateTipHideTimer = null; }
  for (const a of plateTipAnims) {
    try { a.cancel(); } catch (_) { /* 忽略 */ }
  }
  plateTipAnims = [];
}

/** 读取节点当前真实屏幕变换与透明度，支持半途打断零跳帧续接 */
function snapshotPlateStates(tip) {
  const map = new Map();
  const nodes = tip.querySelectorAll('.plate-tip-item, .plate-tip-more');
  for (const el of nodes) {
    const cs = getComputedStyle(el);
    map.set(el, {
      transform: (cs.transform && cs.transform !== 'none') ? cs.transform : 'translate(0px, 0px) scale(1) rotate(0deg)',
      opacity: Number.isFinite(Number(cs.opacity)) ? Number(cs.opacity) : 1,
    });
  }
  return map;
}

function ensurePlateTip() {
  if (plateTipEl && document.body.contains(plateTipEl)) return plateTipEl;
  plateTipEl = document.createElement('div');
  plateTipEl.className = 'plate-tip';
  plateTipEl.setAttribute('role', 'tooltip');
  document.body.appendChild(plateTipEl);
  return plateTipEl;
}

function hidePlateTip(immediate = false) {
  if (plateTipTimer) { clearTimeout(plateTipTimer); plateTipTimer = null; }
  const token = ++plateTipToken;
  const tip = plateTipEl;
  const wasOpen = !!(tip && tip.classList.contains('is-on'));
  plateTipOwner = null;
  if (!tip) { cancelPlateAnims(); return; }

  const mode = effectiveLevel();
  if (immediate || !wasOpen || mode === 'off') {
    cancelPlateAnims();
    tip.classList.remove('is-on', 'is-closing');
    return;
  }

  // 先采样当前真实屏幕态（弹出一半移走鼠标也不跳帧），再取消在途动画
  const snap = snapshotPlateStates(tip);
  cancelPlateAnims();
  tip.classList.remove('is-on');
  tip.classList.add('is-closing');

  if (mode === 'reduced') {
    const curOp = Number(getComputedStyle(tip).opacity);
    const a = tip.animate(
      [{ opacity: Number.isFinite(curOp) ? curOp : 1 }, { opacity: 0 }],
      { duration: 100, easing: 'ease-out', fill: 'forwards' }
    );
    plateTipAnims.push(a);
    plateTipHideTimer = setTimeout(() => {
      if (token !== plateTipToken) return;
      tip.classList.remove('is-closing');
      cancelPlateAnims();
    }, 115);
    return;
  }

  // 收起：全部迷你卡与徽标同步磁吸回缩略图中心（170ms，无反向排队）
  const items = Array.from(tip.querySelectorAll('.plate-tip-item'));
  const badge = tip.querySelector('.plate-tip-more');
  const closeDur = 170;

  for (const el of items) {
    const s = snap.get(el) || { transform: 'translate(0px, 0px) scale(1) rotate(0deg)', opacity: 1 };
    const dx = Number(el.dataset.dx) || 0;
    const dy = Number(el.dataset.dy) || 0;
    const rot = Number(el.dataset.rot) || 0;
    plateTipAnims.push(el.animate(
      [
        { opacity: s.opacity, transform: s.transform },
        {
          opacity: 0,
          transform: `translate(${Math.round(dx * 0.85)}px, ${Math.round(dy * 0.85)}px) scale(.70) rotate(${(rot * 0.65).toFixed(1)}deg)`,
        },
      ],
      { duration: closeDur, easing: PLATE_CLOSE_EASE, fill: 'forwards' }
    ));
  }

  if (badge) {
    const s = snap.get(badge) || { opacity: 1 };
    plateTipAnims.push(badge.animate(
      [{ opacity: s.opacity }, { opacity: 0 }],
      { duration: 110, easing: 'ease-out', fill: 'forwards' }
    ));
  }

  plateTipHideTimer = setTimeout(() => {
    if (token !== plateTipToken) return;
    tip.classList.remove('is-closing');
    cancelPlateAnims();
  }, closeDur + 16);
}

function positionPlateTip(tip, anchor) {
  const r = anchor.getBoundingClientRect();
  const ax = r.left + r.width / 2;
  const ay = r.top + r.height / 2;
  const tw = tip.offsetWidth;
  const th = tip.offsetHeight;
  let left = ax - tw / 2;
  // 向上微偏 6px，把视觉重心留在缩略图区域，尽量少压底部标题
  let top = ay - th / 2 - 6;
  left = Math.max(12, Math.min(left, window.innerWidth - tw - 12));
  top = Math.max(12, Math.min(top, window.innerHeight - th - 12));
  tip.style.left = Math.round(left) + 'px';
  tip.style.top = Math.round(top) + 'px';

  // 计算每张盘图从「缩略图中心」分裂弹向各自槽位的向量、距离与象限倾角
  const items = tip.querySelectorAll('.plate-tip-item');
  const maxAbsX = Math.max(1, ...Array.from(items).map((el) => {
    const ir = el.getBoundingClientRect();
    return Math.abs(ax - (ir.left + ir.width / 2));
  }));
  items.forEach((el) => {
    const ir = el.getBoundingClientRect();
    const ix = ir.left + ir.width / 2;
    const iy = ir.top + ir.height / 2;
    const dx = Math.round(ax - ix);
    const dy = Math.round(ay - iy);
    const dist = Math.hypot(dx, dy);
    // 左卡微左倾、右卡微右倾，居中列近乎端正（更像扑克扇面展开）
    const relX = (ix - ax) / maxAbsX;
    const tilt = Math.abs(relX) < 0.12 ? 0 : Math.round(relX * 9);
    el.dataset.dx = String(dx);
    el.dataset.dy = String(dy);
    el.dataset.dist = String(Math.round(dist));
    el.dataset.rot = String(tilt);
    el.style.setProperty('--dx', dx + 'px');
    el.style.setProperty('--dy', dy + 'px');
    el.style.setProperty('--rot', tilt + 'deg');
  });
}

function playPlateOpenAnim(tip, resumeSnap = null) {
  cancelPlateAnims();
  tip.classList.remove('is-closing');
  tip.classList.add('is-on');
  recordPlatePop();
  const mode = effectiveLevel();
  const items = Array.from(tip.querySelectorAll('.plate-tip-item'));
  const badge = tip.querySelector('.plate-tip-more');

  if (mode === 'off') return;
  if (mode === 'reduced') {
    const curOp = resumeSnap ? Number(getComputedStyle(tip).opacity) : 0;
    plateTipAnims.push(tip.animate(
      [{ opacity: Number.isFinite(curOp) ? curOp : 0 }, { opacity: 1 }],
      { duration: 130, easing: 'ease-out', fill: 'both' }
    ));
    return;
  }

  // 弹入：单段抽牌弹簧曲线（360ms）+ 前半程快速显影 + 递减错峰（总错峰 ≤95ms）
  const ordered = items.slice().sort((a, b) => (Number(a.dataset.dist) || 0) - (Number(b.dataset.dist) || 0));
  ordered.forEach((el, idx) => {
    const dx = Number(el.dataset.dx) || 0;
    const dy = Number(el.dataset.dy) || 0;
    const rot = Number(el.dataset.rot) || 0;
    const prev = resumeSnap && resumeSnap.get(el);
    const delay = prev ? 0 : Math.round(95 * (1 - Math.pow(0.72, idx)));
    const startTransform = prev
      ? prev.transform
      : `translate(${dx}px, ${dy}px) scale(.68) rotate(${rot}deg)`;
    const startOpacity = prev ? prev.opacity : 0;

    plateTipAnims.push(el.animate(
      [
        { transform: startTransform },
        { transform: 'translate(0px, 0px) scale(1) rotate(0deg)' },
      ],
      { duration: prev ? 280 : 360, delay, easing: PLATE_OPEN_SPRING, fill: 'both' }
    ));
    plateTipAnims.push(el.animate(
      [
        { opacity: startOpacity },
        { opacity: 1 },
      ],
      { duration: prev ? 100 : 140, delay, easing: 'ease-out', fill: 'both' }
    ));
  });

  if (badge) {
    const prevB = resumeSnap && resumeSnap.get(badge);
    plateTipAnims.push(badge.animate(
      [{ opacity: prevB ? prevB.opacity : 0 }, { opacity: 1 }],
      { duration: 180, delay: prevB ? 0 : 70, easing: 'ease-out', fill: 'both' }
    ));
  }
}

function renderPlateTipContent(tip, data) {
  const plates = (data && Array.isArray(data.plates)) ? data.plates : [];
  if (!plates.length) return false;
  const total = Math.max(plates.length, Number(data.total) || 0);
  const more = total > plates.length ? total - plates.length : 0;
  const cols = plates.length <= 2 ? plates.length : (plates.length <= 4 ? 2 : (plates.length <= 9 ? 3 : 4));
  const grid = plates.map((p, i) =>
    '<div class="plate-tip-item" style="--pi:' + i + '">' +
      '<div class="plate-tip-img-wrap">' +
        '<img src="' + escapeHtml(p.dataUrl) + '" alt="" decoding="async">' +
      '</div>' +
      '<span class="plate-tip-label">P' + escapeHtml(String(p.index)) + '</span>' +
    '</div>'
  ).join('');
  // 卡片本身已显示总盘数，仅超出 12 盘上限时展示轻量 +N 提示，避免遮挡模型标题
  const badge = more > 0
    ? '<div class="plate-tip-more"><span>+' + escapeHtml(String(more) + ' ' + tr('盘')) + '</span></div>'
    : '';
  tip.innerHTML = '<div class="plate-tip-grid" style="--plate-cols:' + cols + '">' + grid + '</div>' + badge;
  return true;
}

function schedulePlateTip(media) {
  if (!media || state.view === 'list' || isEditMode()) { hidePlateTip(true); return; }
  const card = media.closest ? media.closest('.card') : null;
  if (!card || !card.dataset.id) { hidePlateTip(); return; }
  if (plateTipOwner === media && plateTipEl && plateTipEl.classList.contains('is-on')) return;
  const m = findItem(card.dataset.id);
  if (!m || /\.(stl|glb|stp|step)$/i.test(String(m.fileName || m.path || ''))) { hidePlateTip(); return; }
  // 单盘与多盘 3MF 均允许悬停预览分盘图；若文件无内置 plate_*.png 则静默不弹

  // 若正在收起同一张卡片，采样当前真实中间态并无缝弹回
  const sameClosing = !!(plateTipEl && plateTipEl.classList.contains('is-closing') && plateTipEl.dataset.modelId === String(m.id));
  if (sameClosing) {
    const resumeSnap = snapshotPlateStates(plateTipEl);
    plateTipToken++;
    plateTipOwner = media;
    playPlateOpenAnim(plateTipEl, resumeSnap);
    return;
  }

  hidePlateTip(true);
  plateTipOwner = media;
  const token = ++plateTipToken;
  const cacheKey = String(m.id) + '|' + String(m.mtimeMs || 0);

  plateTipTimer = setTimeout(async () => {
    plateTipTimer = null;
    if (token !== plateTipToken || plateTipOwner !== media || !media.isConnected) return;
    if (state.view === 'list' || isEditMode()) return;

    let data = plateTipCache.get(cacheKey);
    if (!data) {
      if (typeof api.modelPlateThumbs !== 'function') return;
      try {
        data = await api.modelPlateThumbs(m.id);
      } catch (_) {
        return;
      }
      if (data && data.ok) {
        plateTipCache.set(cacheKey, data);
        if (plateTipCache.size > 40) {
          const oldest = plateTipCache.keys().next().value;
          plateTipCache.delete(oldest);
        }
      }
    }
    if (token !== plateTipToken || plateTipOwner !== media || !media.isConnected) return;
    if (!data || !data.ok || !Array.isArray(data.plates) || !data.plates.length) return;

    const tip = ensurePlateTip();
    tip.classList.remove('is-on', 'is-closing');
    tip.dataset.modelId = String(m.id);
    if (!renderPlateTipContent(tip, data)) return;
    positionPlateTip(tip, media);
    playPlateOpenAnim(tip, null);
  }, PLATE_HOVER_DELAY_MS);
}

/**
 * 卡片价格徽标（docs/14）：从内存成本缓存读派生值，不逐卡发 IPC。
 * 缓存由 app.js 的批量 modelsCosts() 填充；算不出（无重量 / 无单价 / 未分配）
 * 就显示 ¥??，与用户"算不出则 ¥??"的要求一致（docs/14）。整数金额去掉 .00 省宽度。
 * 注意：未知档位不要去掉——docs/14 与 tools/probe-card-price.js 都把它当成契约；
 * 视觉上嫌脏只调样式（见 components.css 的 .card-price.is-unknown）。
 */
function priceHtml(m) {
  const c = (state.costs || {})[m.id];
  const total = c && Number(c.total);
  const known = !!c && Number.isFinite(total) && total > 0;
  if (!known) return '';
  const text = '¥' + (Number.isInteger(total) ? String(total) : total.toFixed(2));
  const costSource = c && c.source;
  const how = costSource === 'default' ? tr('按默认耗材单价 × 模型重量估算')
    : (c && c.complete ? tr('按已分配耗材与用量计算的估算成本') : tr('按切片重量与耗材单价估算的成本'));
  const title = how + '：' + text + tr('（点进详情看明细）');
  return '<span class="card-price" data-price="' + String(total) + '" title="' + escapeHtml(title) + '">' + text + '</span>';
}

/**
 * 悬停动作条（切片打开 / 来源 / 定位 / 删除 / 更多）。
 * 网格模式下这张卡平时根本看不到它：原来每张卡都常驻 5 个按钮，
 * 180 张卡就是 900 个隐藏节点白占布局与样式计算。现在网格里不写进 HTML，
 * 鼠标移上去（或键盘聚焦）时由 ensureQuickBar() 现插一次；列表模式按钮常显，仍随卡片一起输出。
 */
function quickHtml(m) {
  const srcUrl = (typeof m.sourceUrl === 'string' && /^https?:\/\//i.test(m.sourceUrl.trim()))
    ? m.sourceUrl.trim() : '';
  // 有来源才给地球按钮加绿底 class；没来源保持原有灰色，视觉上就能区分是否可跳转
  const sourceClass = srcUrl ? ' class="has-source"' : '';
  const sourceUrlAttr = srcUrl ? ' data-url="' + escapeHtml(srcUrl) + '"' : '';
  return '<div class="card-quick">' +
      '<span class="q-open-wrap">' +
        tr('<button data-act="open" class="q-open" title="用切片软件打开（悬停可选拓竹 / Orca）">') + icon('i-printer') + '</button>' +
      '</span>' +
      '<button data-act="source"' + sourceClass + sourceUrlAttr +
        ' title="' + (srcUrl ? tr('在浏览器打开来源网页') : tr('没有来源链接')) + '">' + icon('i-globe') + '</button>' +
      tr('<button data-act="reveal" title="在资源管理器中显示">') + icon('i-folder-open') + '</button>' +
      tr('<button data-act="trash" class="q-del" title="删除（移入系统回收站）">') + icon('i-trash') + '</button>' +
      tr('<button data-act="more" title="更多操作">') + icon('i-more') + '</button>' +
    '</div>';
}

/** 给一张卡片补上动作条（幂等）。找不到模型就什么都不做，交给下一次渲染。 */
function ensureQuickBar(card) {
  if (!card || card.querySelector('.card-quick')) return;
  const media = card.querySelector('.card-media');
  const m = findItem(card.dataset.id);
  if (!media || !m) return;
  media.insertAdjacentHTML('beforeend', quickHtml(m));
}

/** 列表模式按钮常显：切视图时把所有卡片补齐（网格里是按需插的）。 */
function ensureAllQuickBars(scope) {
  const root = scope || qs('#content');
  if (!root) return;
  for (const card of qsa('.card', root)) ensureQuickBar(card);
}

/**
 * 42 · 拼贴模式下大卡（l / xl）才显示的一行补充信息；小档位由 CSS 隐藏。
 * 用到的字段（颜色数、分盘数、重量）都已经在 cardSig 里，不会漏刷。
 * 关闭拼贴时这个函数根本不会被调用 —— DOM 与改动前完全一致。
 */
function extraHtml(m, meta) {
  const bits = [];
  const colors = colorList(meta);
  if (colors.length) bits.push(colors.length + tr(' 色'));
  const plates = plateCountOf(meta);
  if (plates > 0) bits.push(plates + ' ' + tr('盘'));
  const c = (state.costs || {})[m.id];
  const w = c && Number(c.weightG);
  if (Number.isFinite(w) && w > 0) bits.push((w >= 100 ? Math.round(w) : w.toFixed(1)) + ' g');
  if (!bits.length) return '';
  return '<div class="card-extra">' +
    bits.map((b) => '<span class="card-extra-item">' + escapeHtml(b) + '</span>').join('') +
    '</div>';
}

function cardHtml(m) {
  const id = escapeHtml(m.id);
  const title = escapeHtml(m.title || m.fileName || tr('未命名'));
  const src = escapeHtml(m.thumbnail ? 'shelf://thumbs/' + m.thumbnail : 'assets/placeholder.svg');
  const st = PRINT_STATUS[m.printStatus] ? m.printStatus : 'unprinted';
  const meta = m.meta || {};
  // 卡片只保留大小 + 时间；盘数是作者在 3MF 里切好的打印盘数，多盘时才补一个短标记。
  // 盘数单独成一个 span：列表模式下元信息会被省略号截断，混在一段文字里「N 盘」就被吃掉了。
  const metaBits = [fmtBytes(m.size), fmtRelative(m.createdAt)];
  const plateCount = plateCountOf(meta);
  const plateText = plateCount > 1 ? plateCount + ' ' + tr('盘') : '';
  const cat = catById(m.categoryId);
  // 卡片底色和分类圆点共用同一个安全色值：圆点必须跟侧栏分类色一致，
  // 不能再用 .chip 默认的主色（否则「摆件装饰」会一直显示紫色）。
  const catColor = (cat && typeof cat.color === 'string' && SAFE_HEX.test(cat.color)) ? cat.color : '';
  const chip = cat
    ? '<span class="chip"' + (catColor ? ' style="--chip-color:' + catColor + '"' : '') + '>' +
      escapeHtml(cat.name) + '</span>'
    : '';
  const catStyle = catColor ? ' style="--cat-color:' + catColor + '"' : '';
  // 42 · 拼贴档位：关闭时 ms 为 null，一个属性都不写
  const ms = activeMosaic ? activeMosaic.get(m.id) : null;
  const sizeAttrs = ms ? ' data-tier="' + ms.tier + '" data-shape="' + ms.shape + '"' : '';

  const badges = [];
  const isStl = m.format === 'stl' || m.ext === 'stl' || /\.stl$/i.test(String(m.fileName || m.path || ''));
  const isGlb = m.format === 'glb' || m.ext === 'glb' || /\.glb$/i.test(String(m.fileName || m.path || ''));
  const isStep = m.format === 'step' || m.ext === 'stp' || m.ext === 'step' || /\.(stp|step)$/i.test(String(m.fileName || m.path || ''));
  const mGroup = modelGroupOf(m);
  let stackPillHtml = '';
  if (mGroup) {
    const miniThumbs = mGroup.members.slice(0, 3).map((ver) => {
      const tsrc = ver.thumbnail ? ('shelf://thumbs/' + encodeURIComponent(ver.thumbnail)) : 'assets/placeholder.svg';
      return '<img class="stack-mini-av" src="' + escapeHtml(tsrc) + '" alt="">';
    }).join('');
    stackPillHtml = '<button type="button" class="badge badge-stack card-stack-pill" data-act="stack-pick" data-group-key="' +
      escapeHtml(mGroup.key) + '" title="' + escapeHtml(tr('点击下拉切换该模型的其他版本')) + '">' +
      '<span class="stack-mini-avs">' + miniThumbs + '</span>' +
      '<span>' + mGroup.count + ' ' + tr('个版本') + '</span>' +
      icon('i-chevron-down') + '</button>';
  }
  if (isStl) badges.push('<span class="badge badge-stl" title="' + escapeHtml(tr('STL 三角网格模型')) + '">STL</span>');
  if (isGlb) badges.push('<span class="badge badge-stl badge-glb" title="' + escapeHtml(tr('GLB 三维模型（仅支持用拓竹打开）')) + '">GLB</span>');
  if (isStep) badges.push('<span class="badge badge-stl badge-step" title="' + escapeHtml(tr('STEP / STP CAD 三维模型')) + '">STP</span>');
  // 失效记录不会出现在普通视图（见 library.query），所以这里不再画「失效」徽标
  if (m.status === 'error') badges.push(tr('<span class="badge badge-warn">解析失败</span>'));
  if (m.duplicateGroup && !mGroup) {
    const dn = dupGroupSize(m);
    badges.push(tr('<span class="badge badge-dup" title="内容完全相同，点开详情可在文件间切换">') +
      tr('重复') + (dn > 1 ? ' ×' + dn : '') + '</span>');
  }

  // 勾选态不写进 HTML：由 syncSelectionDom() 统一刷，这样勾一张卡不会让所有卡片重建
  return '<article class="card' + (catColor ? ' has-cat' : '') + (mGroup ? ' is-stacked' : '') + '"' + catStyle + sizeAttrs + ' data-id="' + id + '" tabindex="0" draggable="true" role="group" aria-label="' + title + '">' +
    '<div class="card-media" data-merge-hint="' + escapeHtml(tr('松手合并为同一模型')) + '">' +
      // src 由 IntersectionObserver 在卡片快进入视口时再补（data-src），
      // 1000 张卡片不会同时进解码队列；loading="lazy" 保留给走查探针做结构断言。
      '<img class="card-img" data-src="' + src + '" loading="lazy" decoding="async" alt="">' +
      '<label class="card-check" title="' + tr('选择这个模型') + '"><input type="checkbox" class="card-cb" aria-label="' + tr('选择 ') + title + '"></label>' +
      stackPillHtml +
      tr('<button class="card-fav' + (m.favorite ? ' is-fav' : '') + '" data-act="fav" title="收藏" aria-pressed="') +
        (m.favorite ? 'true' : 'false') + '">' + icon('i-star') + '</button>' +
      (badges.length ? '<div class="card-badges">' + badges.join('') + '</div>' : '') +
      // 悬停时从卡片底部滑出：切片打开、来源网页、定位、删除、更多。网格模式按需插入，列表模式常显。
      (state.view === 'list' ? quickHtml(m) : '') +
    '</div>' +
    '<div class="card-info">' +
      '<div class="card-head-row">' +
        '<div class="card-title" title="' + title + '">' + title + '</div>' +
        colorsHtml(meta) +
      '</div>' +
      '<div class="card-meta"><span class="card-meta-text">' + escapeHtml(metaBits.join(' · ')) + '</span>' +
        (plateText ? '<span class="card-meta-plates">' + escapeHtml(plateText) + '</span>' : '') +
        priceHtml(m) + '</div>' +
      (chip ? '<div class="card-sub">' + chip + '</div>' : '') +
      (ms ? extraHtml(m, meta) : '') +
    '</div>' +
  '</article>';
}

/** 卡片 DOM 指纹：只列 cardHtml 真正会读到的字段（含分类名，改名也要重画 chip） */
function cardSig(m) {
  const cat = catById(m.categoryId);
  const meta = m.meta || {};
  // 42 · 拼贴档位也要进指纹：换筛选导致分布变化时这张卡的形状可能变，必须重画
  const ms = activeMosaic ? activeMosaic.get(m.id) : null;
  // 色板字段必须进指纹：旧库回填是异步写库后再刷新的，漏掉就不会重画卡片。
  const colors = Array.isArray(meta.filamentColors) ? meta.filamentColors.join(',') : '';
  const colorTypes = Array.isArray(meta.filamentTypes) ? meta.filamentTypes.join(',') : '';
  // 悬停占比也会读这两个字段；只补了克数/面数但色板没变时，卡片也必须重画。
  const colorShares = [
    ...(Array.isArray(meta.filamentUsages) ? meta.filamentUsages : [])
      .map((u) => (u && u.color ? u.color + ':' + (u.usedG || 0) : '')),
    ...(Array.isArray(meta.filamentFaceCounts) ? meta.filamentFaceCounts : [])
      .map((f) => (f && f.color ? f.color + ':' + (f.faces || 0) : '')),
  ].join(',');
  const mGroup = modelGroupOf(m);
  const mGroupThumbs = mGroup
    ? mGroup.members.slice(0, 3).map((ver) => (ver && ver.thumbnail) || '').join(',')
    : '';
  return [m.id, m.title || m.fileName || '', m.format || m.ext || '', m.thumbnail || '', m.size,
    m.printStatus, m.status, m.duplicateGroup || '', m.categoryId || '',
    mGroup ? (mGroup.key + ':' + mGroup.count + ':' + mGroupThumbs) : '', m.versionLabel || '',
    // 分类色也要进指纹：卡片底色读的是 --cat-color，改颜色但不改名字时必须重画这张卡
    cat ? cat.name : '', cat ? (cat.color || '') : '',
    // 来源链接也要进指纹：填了/改了 URL，卡片上的浏览器按钮才会更新 data-url
    m.sourceUrl || '',
    m.favorite ? 1 : 0, m.createdAt, dupGroupSize(m),
    colors, colorTypes, colorShares, meta.colorSource || '', Number(meta.plateCount) || 0,
    // 价格是派生值但会显示：priceHtml 读到的每个字段都要进指纹——
    // 手填重量只改 weightG、切换来源只改 source，漏掉这两项卡片文本就不会更新（docs/14）
    (state.costs && state.costs[m.id] && state.costs[m.id].total) || 0,
    (state.costs && state.costs[m.id] && state.costs[m.id].weightG) || 0,
    (state.costs && state.costs[m.id] && state.costs[m.id].source) || '',
    (state.costs && state.costs[m.id] && state.costs[m.id].complete) ? 1 : 0,
    ms ? ms.tier + ms.shape : ''].join('\u0001');
}

/** 把 state.selection 反映到 DOM（不整体重渲染） */
function syncSelectionDom() {
  const content = qs('#content');
  if (!content) return;
  for (const c of qsa('.card', content)) {
    const on = state.selection.has(c.dataset.id);
    c.classList.toggle('selected', on);
    const cb = c.querySelector('.card-cb');
    if (cb) cb.checked = on;
  }
}

/** 网格/列表的容器类名；特殊视图的 content-special 由 applyViewClass 另外拼 */
function gridCls() {
  return state.view === 'list' ? 'content-list' : 'content-grid';
}

/**
 * 切到「重复文件 / 回执 / 变体」时 #content 会被 renderSpecialView / renderReceipts
 * 整块替换。这里不销毁卡片，而是先把它们原样摘进 fragment，回来时按条数判断能否
 * 直接挂回去 —— DOM、滚动位置、已经解码好的缩略图都保留。
 */
export function invalidateGridCache() {
  const content = qs('#content');
  if (!content || !gridAttached) return;
  const cards = qsa('.card', content);
  if (!cards.length) {
    gridAttached = false;
    returnScrollTop = 0;
    lastRender = { cls: '', items: [], sig: [] };
    return;
  }
  const scrollTop = content.scrollTop;
  const frag = document.createDocumentFragment();
  for (const c of cards) frag.appendChild(c);
  detachedCache = { frag, items: lastRender.items, sig: lastRender.sig, scrollTop, mosaic: !!activeMosaic };
  returnScrollTop = scrollTop;
  lastRender = { cls: '', items: [], sig: [] };
  gridAttached = false;
}

function hydrateThumbImg(img) {
  if (!img) return;
  const src = img.getAttribute('data-src');
  if (src) {
    img.removeAttribute('data-src');
    try { img.loading = 'eager'; } catch (_) {}
    img.src = src;
  }
}

/**
 * 缩略图 IntersectionObserver：root 用 #content 这个滚动容器，提前 600px 纵向 + 400px 横向预取
 * （横向留足余量，避免飞入动画把左右两列卡片推到视口外时被 IO 漏掉）。
 * 设完 src 立刻 unobserve，已经在视口里的卡片不会反复触发。
 */
function ensureThumbIO() {
  if (thumbIO || typeof IntersectionObserver === 'undefined') return thumbIO;
  const root = qs('#content');
  thumbIO = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      const img = en.target;
      thumbIO.unobserve(img);
      hydrateThumbImg(img);
    }
  }, { root: root || null, rootMargin: '600px 400px', threshold: 0.01 });
  return thumbIO;
}

/** 给 scope 里所有还没设 src 的卡片挂上观察；视口附近的卡片立刻同步赋 src，避免飞入动画首帧白卡 */
function observeThumbs(scope) {
  const root = scope || qs('#content');
  if (!root) return;
  const imgs = qsa('.card-img[data-src]', root);
  if (!imgs.length) return;
  const io = ensureThumbIO();
  if (!io) {
    for (const img of imgs) hydrateThumbImg(img);
    return;
  }
  const container = qs('#content');
  const box = container && typeof container.getBoundingClientRect === 'function'
    ? container.getBoundingClientRect()
    : null;
  const hasBox = !!(box && box.height > 0);
  for (const img of imgs) {
    if (hasBox && typeof img.getBoundingClientRect === 'function') {
      const r = img.getBoundingClientRect();
      if (r.bottom >= box.top - 600 && r.top <= box.bottom + 600) {
        hydrateThumbImg(img);
        continue;
      }
    }
    io.observe(img);
  }
}

/** 网格/列表切换只需要换 className；卡片 DOM 完全共用 */
export function applyViewClass() {
  const content = qs('#content');
  if (!content) return;
  // 回执 / 重复文件等特殊视图也走轻量刷新（切网格-列表、设置改动后的刷新），
  // 这里必须把 content-special 一起带上，否则特殊视图样式会被悄悄抹掉。
  // 27 · 切片模型是网格/列表视图，不是 content-special（那个是竖向特殊布局）。
  const special = state.contentMode === 'sliced'
    ? ' sliced-grid'
    : (state.contentMode && state.contentMode !== 'normal' ? ' content-special' : '');
  const cls = gridCls() + special;
  if (content.className !== cls) content.className = cls;
  lastRender.cls = cls;
  // 网格里动作条是按需插的，切到列表（按钮常显）时把还没插的补齐
  if (state.view === 'list') ensureAllQuickBars(content);
  // 网格/列表切换会改变媒体框比例：缩略图的 cover/contain 要重判
  refitThumbs(content);
  syncMosaicCols(content);
}

// 轻量诊断计数：走查探针据此量化「全量重建 vs 增量替换」，常态开销只有一次 performance.now()
if (typeof window !== 'undefined') {
  window.__printshelfRender = { full: 0, patch: 0, reuse: 0, lastMs: 0, lastMode: '', replaced: 0 };
  // 走查钩子：只渲染占位，不写库；自动化探针据此验证加载态。
  window.__printshelfShowSkeleton = (n) => showSkeleton(n);
  // 走查用：卡片上的眼睛按钮已改成「打开来源网页」，--ui=lightbox 场景改从这里开大图。
  // 产品逻辑不依赖它，键盘 Space 与右键菜单「大图预览」才是正式入口。
  window.__printshelfPreviewFirst = () => {
    const ids = visibleItems().map((x) => x.id);
    if (ids.length) openLightbox(ids, 0);
  };
  // 仅自动化性能测试：直接喂内存 items 并重建网格，不写库、不发 IPC。
  // 页面关掉就恢复；正式交互仍走 doRefresh → renderGrid。
  window.__printshelfSetItems = (items) => {
    state.items = Array.isArray(items) ? items : [];
    state.total = state.items.length;
    renderGrid();
    const d = window.__printshelfRender || {};
    return { cards: qsa('.card', qs('#content')).length, ms: d.lastMs, mode: d.lastMode };
  };
}

/** 首屏/空库慢查询骨架：只画占位，不碰 state，也不发 IPC。 */
export function showSkeleton(count) {
  const content = qs('#content');
  if (!content) return;
  cancelFlyIn();
  const n = Math.max(1, Math.min(12, Number(count) || 6));
  const card = '<div class="skeleton-card" aria-hidden="true">' +
    '<div class="skeleton skeleton-media"></div>' +
    '<div class="skeleton skeleton-line"></div>' +
    '<div class="skeleton skeleton-line short"></div>' +
  '</div>';
  content.className = 'content-grid skeleton-grid';
  content.innerHTML = new Array(n).fill(card).join('');
  // 骨架不是真实卡片：让下一次 renderGrid 走全量替换，避免拿真实 items 去 patch 占位节点。
  lastRender = { cls: '', items: [], sig: [] };
  detachedCache = null;
  gridAttached = false;
}

/** 滚到接近底部时追加下一批卡片（只追加，不重排已有 DOM）。 */
function appendMore() {
  const content = qs('#content');
  if (!content) return;
  if (!content.classList.contains('content-grid') && !content.classList.contains('content-list')) return;
  // 切片视图也用 content-grid 这个类名，但它画的是切片卡片：这里必须再挡一层，
  // 否则在切片视图里滚动 / resize 会把模型卡片追加进去，还会把 renderedCount 抬上去，
  // 回到模型库时「摘下来的那批卡片」条数对不上，DOM 复用失效。
  if (state.contentMode && state.contentMode !== 'normal') return;
  // 42 · 追加批次必须查同一张分档表（renderGrid 已经算好），否则滚动时前面的卡会变档。
  // 只有「开关状态和当前表不一致」时才重算（例如离开期间把拼贴关掉了）。
  if (mosaicEnabled(state) !== !!activeMosaic) refreshMosaic();
  const all = visibleItems();
  if (renderedCount >= all.length) return;
  const next = all.slice(renderedCount, renderedCount + PAGE_SIZE);
  if (!next.length) return;
  const holder = document.createElement('div');
  holder.innerHTML = next.map(cardHtml).join('');
  const frag = document.createDocumentFragment();
  while (holder.firstChild) frag.appendChild(holder.firstChild);
  // 追加前先把这批卡片抓出来：appendChild 之后 fragment 就空了
  const added = qsa('.card', frag);
  content.appendChild(frag);
  renderedCount += next.length;
  lastRender = {
    cls: lastRender.cls,
    items: lastRender.items.concat(next),
    sig: lastRender.sig.concat(next.map(cardSig)),
  };
  gridAttached = true;
  observeThumbs(content);
  syncSelectionDom();
  refitThumbs(added);
  // 42/46/47 · 滚动追加的批次也飞入：落在当前视口里的立刻播，落在视口下方的由 flyInBatch
  // 转交给 observeScrollFly，等用户真正滚到那一行时再丝滑飞入。
  if (added.length && flyEnabled(state)) {
    flyInBatch(added, { container: content });
  }
  const diag = typeof window !== 'undefined' ? window.__printshelfRender : null;
  if (diag) diag.appended = (diag.appended || 0) + next.length;
}

function onScroll() {
  const content = qs('#content');
  if (!content) return;
  // 提前 900px 触发，滚起来感觉不到「加载中」的停顿
  if (content.scrollTop + content.clientHeight < content.scrollHeight - 900) return;
  appendMore();
}

/**
 * 内容区比一屏短（或刚好一屏）时没有滚动事件，onScroll 永远不会触发。
 * 这里主动补批，直到出现可滚动余量或全部画完，避免「看起来只有几十个模型」。
 */
function fillToScrollable() {
  const content = qs('#content');
  if (!content) return;
  // 还没布局（#content 是 display:none，例如空状态还占着位）时 scrollHeight/clientHeight 都是 0，
  // 条件恒成立，会一口气把整库都画出来。这里直接不补：等真正能滚了（滚动 / resize）再补。
  if (content.clientHeight === 0) return;
  const total = visibleItems().length;
  let guard = 0;
  while (renderedCount < total && content.scrollHeight <= content.clientHeight + 900 && guard++ < 24) {
    const before = renderedCount;
    appendMore();
    if (renderedCount === before) break;
  }
}
function onResizeFill() {
  fillToScrollable();
  // 窗口缩放会改变卡片/媒体框比例：缩略图的 cover/contain 要重判
  refitThumbs();
  syncMosaicCols(qs('#content'));
}

/**
 * 恢复滚动位置。容器此刻可能还没有布局（空状态还占着位时 #content 是 display:none），
 * 这时 scrollTop 赋值会被浏览器直接丢掉，表现为「从别的视图切回来就跳回顶部」。
 * 失败时补两次：微任务（等 doRefresh 尾部把空状态收掉）与下一帧；先成功的那次会把令牌清掉，
 * 避免后一次把用户刚滚的位置又拽回去。
 */
let scrollRestoreToken = null;
function restoreScrollTop(content, top) {
  if (!content || !(top > 0)) { if (content) content.scrollTop = 0; return; }
  content.scrollTop = top;
  if (Math.abs(content.scrollTop - top) <= 1) return;
  const token = {};
  scrollRestoreToken = token;
  const again = () => {
    if (scrollRestoreToken !== token || !content.isConnected) return;
    scrollRestoreToken = null;
    content.scrollTop = top;
  };
  queueMicrotask(again);
  requestAnimationFrame(again);
}

/**
 * @param {{enterFromOtherView?:boolean}} opts
 *   enterFromOtherView：由 app.js 传入，表示这次是「从别的界面切回模型库」。
 *   只有在拼贴打开 + 飞入子开关打开 + 这次真的重建/挂回了卡片时才播飞入动画。
 */
export function renderGrid(opts = {}) {
  const content = qs('#content');
  if (!content) return;
  closeStackPopover();
  hideColorTip();
  hidePlateTip(true);
  // 上一次飞入还没播完就换视图：立刻收掉，避免两套动画叠加
  cancelFlyIn();
  // 42 · 拼贴分档必须在生成卡片之前定好：cardHtml / cardSig 都要读 activeMosaic
  refreshMosaic();
  const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
  const cls = gridCls();
  document.documentElement.style.setProperty('--card-w', state.cardSize + 'px');
  syncMosaicCols(content);

  // 大库分批渲染：只画前 renderedCount 张，滚到底再由 appendMore() 追加。
  // 2000 个模型一次性 innerHTML 会产生十几万个节点，首屏明显卡；
  // 分批后首屏只画 120 张，其余按滚动增量追加（缩略图本来就懒加载）。
  const all = visibleItems();
  // 下限一整页、上限当前条数：既不会把已经画出来的卡片收回去，也不会只剩零星几张。
  renderedCount = Math.max(Math.min(all.length, PAGE_SIZE), Math.min(renderedCount, all.length));
  const items = all.slice(0, renderedCount);
  const sig = items.map(cardSig);
  let reused = false;

  // 从特殊视图回来：条数没变就先把上次摘下来的卡片原样挂回去（同一批 DOM 与图片），
  // 数据是否变化交给下面的指纹 diff 判断 —— 没变化时 diff 为空，一张卡都不用重画。
  if (detachedCache) {
    // 拼贴开关在离开期间被改过：摘下来的那批卡片带着旧档位，不能直接挂回去
    if (detachedCache.sig.length === sig.length && !!detachedCache.mosaic === !!activeMosaic) {
      const top = detachedCache.scrollTop;
      content.className = cls;
      content.replaceChildren(detachedCache.frag);
      lastRender = { cls, items: detachedCache.items, sig: detachedCache.sig };
      detachedCache = null;
      reused = true;
      restoreScrollTop(content, top);
    } else {
      detachedCache = null;
    }
  }

  const prev = lastRender;
  const cards = qsa('.card', content);
  content.className = cls;
  // 支持「等长原地补丁」以及「删除补位后仅末尾补入新卡」两种零闪烁路径，避免整墙重建闪屏
  const tailAppend = items.length > prev.sig.length && prev.sig.length === cards.length && prev.sig.length > 0 &&
    (items.length - prev.sig.length) <= 24;
  const canPatch = (prev.sig.length === items.length && cards.length === items.length && items.length > 0) || tailAppend;
  const diff = [];
  if (canPatch) {
    const commonLen = Math.min(prev.sig.length, items.length);
    for (let i = 0; i < commonLen; i++) {
      if (prev.sig[i] !== sig[i] || cards[i].dataset.id !== items[i].id) diff.push(i);
    }
  }
  // 变了大半（重新排序 / 换筛选）时，逐张替换反而比一次 innerHTML 更贵
  const patch = canPatch && diff.length <= items.length / 2;
  const savedScroll = content.scrollTop;

  if (patch) {
    // S5：只对「少量单卡变化」做一次 160ms 淡入；批量换排序/换筛选完全不加动画。
    // 用 WAAPI 而非 class，动画结束自动消失，不会在被复用的 DOM 上留下残留类名。
    const animateIn = diff.length > 0 && diff.length <= 12 && motionEnabled('fade');
    for (const i of diff) {
      const holder = document.createElement('div');
      holder.innerHTML = cardHtml(items[i]);
      const next = holder.firstElementChild;
      if (next) {
        content.replaceChild(next, cards[i]);
        observeThumbs(next);
        if (animateIn) enterView(next, { duration: 160, distance: 6 });
      }
    }
    if (tailAppend) {
      const holder = document.createElement('div');
      holder.innerHTML = items.slice(prev.sig.length).map(cardHtml).join('');
      const frag = document.createDocumentFragment();
      while (holder.firstChild) frag.appendChild(holder.firstChild);
      content.appendChild(frag);
    }
  } else {
    content.className = cls;
    const holder = document.createElement('div');
    holder.innerHTML = items.map(cardHtml).join('');
    const frag = document.createDocumentFragment();
    while (holder.firstChild) frag.appendChild(holder.firstChild);
    content.replaceChildren(frag);
    restoreScrollTop(content, savedScroll);
  }
  lastRender = { cls, items, sig };
  gridAttached = items.length > 0 && qsa('.card', content).length > 0;
  // 列表模式按钮常显：从网格缓存复用回来时补齐尚未插入的动作条
  if (state.view === 'list') ensureAllQuickBars(content);
  // 新插入的卡片补挂懒加载观察；复用回来的卡片只有未加载的那些还带 data-src
  observeThumbs(content);
  syncSelectionDom();
  // 44 · 已经加载出来的缩略图：按「图片比例 vs 媒体框比例」重判 cover / contain
  refitThumbs(content);
  // 内容比一屏还短时滚不出滚动事件，追加永远触发不了 —— 直接补到「可滚动」为止。
  fillToScrollable();
  // 42 · 从别的界面切回模型库：缓存被丢弃（条数变了）时在这里把滚动位置补还回去；
  // 复用成功的那条路已经在上面还过了，不重复。
  if (opts.enterFromOtherView) {
    if (!reused && returnScrollTop > 0) restoreScrollTop(content, returnScrollTop);
    returnScrollTop = 0;
  }
  // 42/44/46 · 进入视图飞入：切到「模型库」组的四个入口之一（全部模型 / 收藏 / 最近打开 / 切片模型）
  // + 飞入开关开着就播（46 起不再要求拼贴主开关打开）。
  // 44 · 这里不再要求「整批重建」：收藏 / 最近打开 之间互切走的是指纹 diff（patch），
  // 但用户看到的仍然是「换了一个界面」，必须播。
  // 注意：从别的视图回来时走的是「把摘下来的卡片原样挂回去」这条路，它在指纹 diff 之后
  // 会被算成 patch（diff 为空），所以 reused 也必须放行。
  if (opts.enterFromOtherView && flyEnabled(state)) {
    const fly = flyIn(qsa('.card', content), { container: content });
    if (typeof window !== 'undefined' && window.__printshelfRender) {
      window.__printshelfRender.lastFly = { count: fly.count, total: fly.total };
    }
  }
  // 47/48 · 双向方向感知滚动飞入严格绑定「卡片飞入动画」开关：
  // 打开时所有卡片纳入观察器（上下滚出再滚回都会按方向飞入）；关闭时立刻解绑，仅保留丝滑惯性滚轮与弹性落位。
  if (flyEnabled(state) && state.view === 'grid') {
    observeScrollFly(qsa('.card', content), content);
  } else {
    cancelFlyIn();
  }
  const diag = typeof window !== 'undefined' ? window.__printshelfRender : null;
  if (diag) {
    diag.lastMs = Math.round(((typeof performance !== 'undefined' ? performance.now() : t0) - t0) * 100) / 100;
    const mode = patch ? (reused && diff.length === 0 ? 'reuse' : 'patch') : 'full';
    diag.lastMode = mode;
    diag.replaced = patch ? diff.length : items.length;
    if (mode === 'reuse') diag.reuse = (diag.reuse || 0) + 1;
    else if (mode === 'patch') diag.patch++;
    else diag.full++;
  }
}

function applySelection() {
  syncSelectionDom();
  syncBulkbar();
  setState({ selection: state.selection }, 'selection');
  syncEditBar();
}
function selectOnly(id) {
  state.selection.clear();
  state.selection.add(id);
  lastClickedId = id;
  applySelection();
}
function toggleSelect(id) {
  if (state.selection.has(id)) state.selection.delete(id);
  else state.selection.add(id);
  lastClickedId = id;
  applySelection();
}
function rangeSelect(a, b) {
  const items = visibleItems();
  const ia = items.findIndex((m) => m && m.id === a);
  const ib = items.findIndex((m) => m && m.id === b);
  if (ia < 0 || ib < 0) { toggleSelect(b); return; }
  const lo = Math.min(ia, ib), hi = Math.max(ia, ib);
  for (let i = lo; i <= hi; i++) state.selection.add(items[i].id);
  applySelection();
}

function openModels(ids, which) {
  if (!ids.length) return;
  const one = ids.length === 1 ? findItem(ids[0]) : null;
  // GLB 文件仅支持拓竹打开
  const hasGlb = ids.some((x) => isGlbItem(findItem(x)));
  const hasStep = ids.some((x) => isStepItem(findItem(x)));
  const finalWhich = hasGlb ? 'bambu' : which;
  // which 为空时按设置走（可能是每次询问）
  openModelsWithChoice(ids, { which: finalWhich, name: one ? (one.title || one.fileName || '') : '' })
    .then(() => emitRefresh('opened'))
    .catch(() => {});
}
async function removeModels(ids) {
  if (!ids.length) return;
  let ok = false;
  try {
    ok = await confirmDialog({
      title: tr('移出索引'),
      message: tr('确定把选中的 ') + ids.length + tr(' 个模型移出索引吗？磁盘文件不会被删除。'),
      detail: tr('以下模型将从库中移除：'),
      items: ids.map((id) => { const m = findItem(id); return m ? (m.path || m.fileName || id) : id; }),
      danger: true, confirmText: tr('移出索引'),
    });
  } catch (_) { return; }
  if (!ok) return;
  api.remove(ids).then(() => emitRefresh('remove')).catch(() => {});
}

/**
 * 乐观移出被删卡片：立刻播放「卡片飞走 + 邻卡 Q 弹撞击补位」动画，
 * 并同步更新 lastRender / state.items，后续 lib:changed 到达时走零闪烁补丁路径。
 */
export function optimisticRemoveCards(ids) {
  const idSet = new Set(Array.isArray(ids) ? ids : []);
  if (!idSet.size) return;
  const content = qs('#content');
  if (content && gridAttached && state.contentMode === 'normal') {
    const els = qsa('.card', content).filter((el) => idSet.has(el.dataset.id));
    if (els.length) {
      animateCardsRemove(els, content);
      const keepItems = [];
      const keepSig = [];
      for (let i = 0; i < lastRender.items.length; i++) {
        if (!idSet.has(lastRender.items[i].id)) {
          keepItems.push(lastRender.items[i]);
          keepSig.push(lastRender.sig[i]);
        }
      }
      lastRender = { cls: lastRender.cls, items: keepItems, sig: keepSig };
      renderedCount = Math.max(0, renderedCount - els.length);
    }
  }
  if (Array.isArray(state.items) && state.items.length) {
    state.items = state.items.filter((m) => !idSet.has(m.id));
  }
}

/** 直接移入系统回收站（免确认弹窗）：卡片飞走 + 邻卡 Q 弹撞击补位，失败时刷新还原。 */
async function trashModels(ids) {
  if (!ids.length) return;
  optimisticRemoveCards(ids);
  for (const id of ids) state.selection.delete(id);
  syncBulkbar();
  let res = null;
  try { res = await api.trash(ids); }
  catch (e) {
    emitToast('error', (e && e.message) || tr('删除失败'));
    emitRefresh('trash');
    return;
  }
  const done = (res && res.ok) || [];
  const failed = (res && res.failed) || [];
  if (failed.length) {
    emitToast(failed.length === ids.length ? 'error' : 'warn',
      failed.length + tr(' 个文件删除失败：') + ((failed[0] && failed[0].error) || tr('未知原因')));
  }
  emitRefresh('trash');
}

async function renameModel(ids) {
  if (ids.length !== 1) { emitToast('info', tr('请选中单个模型后重命名')); return; }
  const m = findItem(ids[0]) || {};
  const old = m.title || m.fileName || '';
  let name;
  try {
    name = await promptDialog({ title: tr('重命名模型'), label: tr('名称'), value: old, confirmText: tr('保存') });
  } catch (_) { return; }
  if (name == null || !name.trim()) return;
  try {
    await api.rename(ids[0], name.trim());
    emitRefresh('rename');
  } catch (e) {
    emitToast('error', (e && e.message) || tr('重命名失败'));
  }
}

function isGlbItem(m) {
  return !!(m && (m.format === 'glb' || m.ext === 'glb' || /\.glb$/i.test(String(m.fileName || m.path || ''))));
}
function isStlItem(m) {
  return !!(m && (m.format === 'stl' || m.ext === 'stl' || /\.stl$/i.test(String(m.fileName || m.path || ''))));
}
function isStepItem(m) {
  return !!(m && (m.format === 'step' || m.ext === 'stp' || m.ext === 'step' || /\.(stp|step)$/i.test(String(m.fileName || m.path || ''))));
}

async function extractPresetCardFromModel(m) {
  if (!m || !m.path) return;
  try {
    const info = await api.workshopInspect3mf(m.path);
    const pr = info && info.processPreset;
    if (!pr) { emitToast('warn', tr('未在该 3MF 中找到工艺预设')); return; }
    const created = await api.workshopCreate({
      kind: 'preset',
      name: pr.name || m.title || m.fileName || tr('自定义打印参数'),
      basePreset: pr.basePreset || '0.20mm Standard',
      printerModel: pr.printerModel || '',
      nozzleDiameter: pr.nozzleDiameter || '0.4',
      filamentType: pr.filamentType || 'PLA',
      diffParams: pr.diffParams || [],
      rawDiffMap: pr.rawDiffMap || {},
      image: info.image || null,
      cardStyle: {
        layout: 'classic',
        accent: '#3b82f6',
        badge: '',
        badgePos: 'tr',
        pinnedKeys: (pr.pinnedKeys || []).slice(0, 4),
      },
    });
    const nDiff = (created && Array.isArray(created.diffParams)) ? created.diffParams.length : 0;
    emitToast('success', tr('已提取参数卡「') + (created.name || '') + tr('」（') + nDiff + tr(' 项修改参数），已存入打印工坊'), {
      actionLabel: tr('去打印工坊查看'),
      action: () => openWorkshop(),
      duration: 6000,
    });
  } catch (_) { /* api 层已统一提示错误 */ }
}

async function createFilamentCardFromSlot(slot, coverImage) {
  const created = await api.workshopCreate({
    kind: 'filament',
    name: slot.name || ((slot.brand ? slot.brand + ' ' : '') + (slot.filamentType || 'PLA')),
    brand: slot.brand || '其他 / 自定义',
    filamentType: slot.filamentType || 'PLA',
    color: SAFE_HEX.test(String(slot.color || '')) ? slot.color : '#64748b',
    pricePerKg: Number(slot.pricePerKg) > 0 ? Number(slot.pricePerKg) : 0,
    nozzleTemp: slot.nozzleTemp || '',
    bedTemp: slot.bedTemp || '',
    flowRatio: slot.flowRatio || '',
    maxVolumetricSpeed: slot.maxVolumetricSpeed || '',
    retraction: slot.retraction || '',
    printerModel: slot.printerModel || '',
    slicerPresetName: slot.slicerPresetName || slot.name || '',
    slicerPresetInherits: slot.slicerPresetInherits || '',
    slicerFilamentId: slot.slicerFilamentId || '',
    rawFilamentProfile: (slot.rawFilamentProfile && typeof slot.rawFilamentProfile === 'object') ? slot.rawFilamentProfile : {},
    image: coverImage || null,
    cardStyle: {
      layout: 'classic',
      accent: '#ec4899',
      badge: '',
      badgePos: 'tr',
      pinnedKeys: [],
    },
  });
  emitToast('success', tr('已提取耗材卡「') + (created.name || '') + tr('」，已存入打印工坊'), {
    actionLabel: tr('去打印工坊查看'),
    action: () => openWorkshop(),
    duration: 6000,
  });
  return created;
}

async function extractFilamentCardFromModel(m) {
  if (!m || !m.path) return;
  try {
    const info = await api.workshopInspect3mf(m.path);
    const list = Array.isArray(info && info.filaments) ? info.filaments : [];
    if (!list.length) {
      emitToast('warn', tr('未在该 3MF 中找到耗材配置'));
      return;
    }
    if (list.length === 1) {
      await createFilamentCardFromSlot(list[0], info.image || null);
      return;
    }
    // 多耗材 3MF（1/2/3/4... 槽位）：弹窗让玩家选择要转为耗材卡的槽位
    const rowsHtml = list.map((f, idx) => {
      const col = SAFE_HEX.test(String(f.color || '')) ? f.color : '#64748b';
      const specs = [
        f.filamentType || 'PLA',
        f.nozzleTemp ? (tr('喷嘴 ') + f.nozzleTemp + '℃') : '',
        f.bedTemp ? (tr('热床 ') + f.bedTemp + '℃') : '',
        f.flowRatio ? (tr('流量 ') + f.flowRatio) : '',
      ].filter(Boolean).join(' · ');
      return '<button type="button" class="ws-fil-pick-row" data-pick-fil="' + idx + '">' +
        '<span class="ws-fil-pick-slot">#' + (f.slot || (idx + 1)) + '</span>' +
        '<span class="ws-fil-pick-dot" style="background:' + escapeHtml(col) + '"></span>' +
        '<span class="ws-fil-pick-info">' +
          '<span class="ws-fil-pick-name">' + escapeHtml(f.name || f.filamentType || 'PLA') + '</span>' +
          '<span class="ws-fil-pick-sub">' + escapeHtml(specs) + '</span>' +
        '</span>' +
        '<span class="ws-fil-pick-cta">' + tr('提取') + '</span>' +
      '</button>';
    }).join('');

    const pickedIdx = await customDialog({
      title: tr('选择要提取为耗材卡的耗材（共 ') + list.length + tr(' 种）'),
      width: 520,
      body: '<p class="muted" style="margin:0 0 6px">' + tr('该 3MF 包含多个耗材槽位，点击下方任意一种即可提取为耗材卡存入打印工坊：') + '</p>' +
        '<div class="ws-fil-pick-list">' + rowsHtml + '</div>',
      foot: '<button type="button" class="btn btn-ghost btn-sm" data-modal-cancel>' + tr('取消') + '</button>',
      onMount(modal, close) {
        modal.addEventListener('click', (ev) => {
          const btn = ev.target && ev.target.closest ? ev.target.closest('[data-pick-fil]') : null;
          if (btn) { close(Number(btn.dataset.pickFil)); return; }
          if (ev.target && ev.target.closest && ev.target.closest('[data-modal-cancel]')) close(null);
        });
      },
    });
    if (pickedIdx == null || !list[pickedIdx]) return;
    await createFilamentCardFromSlot(list[pickedIdx], info.image || null);
  } catch (_) { /* api 层已统一提示错误 */ }
}

// ---------- 按模型归组：版本下拉弹层 + 手动合并/拆分 ----------
let stackPopEl = null;
export function isStackPopoverOpen() {
  return !!(stackPopEl && stackPopEl.isConnected);
}
export function closeStackPopover() {
  if (stackPopEl) {
    stackPopEl.remove();
    stackPopEl = null;
  }
}
document.addEventListener('pointerdown', (e) => {
  if (!stackPopEl) return;
  if (stackPopEl.contains(e.target)) return;
  if (e.target && e.target.closest && e.target.closest('[data-act="stack-pick"]')) return;
  closeStackPopover();
});
window.addEventListener('resize', closeStackPopover, { passive: true });
window.addEventListener('scroll', (e) => {
  if (stackPopEl && !(e.target && stackPopEl.contains(e.target))) closeStackPopover();
}, true);

async function mergeIntoModelGroup(ids) {
  if (!Array.isArray(ids) || ids.length < 2) return;
  // 若选中的卡片里本身就包含已归组卡片，展开该组全部成员一起合并，避免旧组里未展示的兄弟版本成为孤儿
  visibleItems();
  const grouped = visibleCache.grouped;
  const expanded = new Set();
  for (const id of ids) {
    expanded.add(id);
    const g = grouped && grouped.groupByItemId.get(id);
    if (g && g.members) {
      for (const mem of g.members) if (mem && mem.id) expanded.add(mem.id);
    }
  }
  const allIds = Array.from(expanded);
  if (allIds.length < 2) return;
  const first = findItem(allIds[0]);
  const defName = (first && (first.modelGroupName || first.title || first.fileName)) || tr('模型组');
  let name;
  try {
    name = await promptDialog({
      title: tr('合并为同一模型的版本'),
      label: tr('模型组名称'),
      value: String(defName).replace(/\.(3mf|stl|glb|stp|step)$/i, ''),
      confirmText: tr('合并'),
    });
  } catch (_) { return; }
  if (name == null) return;
  const gid = 'mg_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
  const gName = name.trim() || String(defName);
  try {
    await api.bulk(allIds, { modelGroupId: gid, modelGroupName: gName });
    if (!state.groupByModel) {
      setState({ groupByModel: true }, 'groupmode');
      if (state.settings && state.settings.ui) state.settings.ui.groupByModel = true;
      api.settingsUpdate({ ui: { groupByModel: true } }).catch(() => {});
    }
    emitToast('success', tr('已将 ') + allIds.length + tr(' 个文件合并为「') + gName + tr('」的不同版本'));
    emitRefresh('model-group');
  } catch (e) {
    emitToast('error', (e && e.message) || tr('合并分组失败'));
  }
}

async function detachFromModelGroup(ids) {
  if (!Array.isArray(ids) || !ids.length) return;
  try {
    await api.bulk(ids, { modelGroupId: '__solo__', modelGroupName: null });
    emitToast('success', ids.length > 1 ? tr('已拆散该模型分组') : tr('已移出当前模型分组'));
    emitRefresh('model-group');
  } catch (e) {
    emitToast('error', (e && e.message) || tr('移出分组失败'));
  }
}

async function restoreAutoGroup(ids) {
  if (!Array.isArray(ids) || !ids.length) return;
  try {
    await api.bulk(ids, { modelGroupId: null, modelGroupName: null });
    emitToast('success', tr('已恢复自动按模型归组'));
    emitRefresh('model-group');
  } catch (e) {
    emitToast('error', (e && e.message) || tr('操作失败'));
  }
}

async function editVersionLabel(id) {
  const m = findItem(id);
  if (!m) return;
  let label;
  try {
    label = await promptDialog({
      title: tr('设置版本短签'),
      label: tr('例如：加销钉版 / 0.12 高精 / 无支撑'),
      value: m.versionLabel || '',
      confirmText: tr('保存'),
    });
  } catch (_) { return; }
  if (label == null) return;
  try {
    await api.update(id, { versionLabel: label.trim() || null });
    emitToast('success', tr('版本短签已更新'));
    emitRefresh('model-group');
  } catch (e) {
    emitToast('error', (e && e.message) || tr('保存失败'));
  }
}

function openStackPopover(groupKey, anchorEl) {
  const sameKey = stackPopEl && stackPopEl.dataset.groupKey === groupKey;
  closeStackPopover();
  if (sameKey) return;
  const g = modelGroupByKey(groupKey);
  if (!g || g.count < 2) return;

  const pop = document.createElement('div');
  pop.className = 'stack-pop';
  pop.dataset.groupKey = g.key;
  const rowsHtml = g.members.map((ver) => {
    const cur = ver.id === g.repId;
    const thumb = ver.thumbnail ? ('shelf://thumbs/' + encodeURIComponent(ver.thumbnail)) : 'assets/placeholder.svg';
    const vLabel = suggestVersionLabel(ver, g.name);
    const fullName = ver.title || ver.fileName || tr('未命名');
    const sub = [fmtBytes(ver.size), fmtRelative(ver.createdAt)].join(' · ');
    const note = (ver.note || '').trim().replace(/\s+/g, ' ');
    return '<div class="stack-pop-row' + (cur ? ' is-current' : '') + '">' +
      '<button type="button" class="stack-pop-pick" data-stack-pick="' + escapeHtml(ver.id) + '" title="' + escapeHtml(fullName) + '">' +
        '<img class="stack-pop-thumb" src="' + escapeHtml(thumb) + '" alt="">' +
        '<span class="stack-pop-meta">' +
          '<span class="stack-pop-title">' + escapeHtml(vLabel) + (cur ? '<span class="stack-pop-cur">' + tr('当前') + '</span>' : '') + '</span>' +
          '<span class="stack-pop-sub">' + escapeHtml(sub) + (note ? ' · ' + escapeHtml(note) : '') + '</span>' +
        '</span>' +
      '</button>' +
      '<button type="button" class="stack-pop-act" data-stack-open="' + escapeHtml(ver.id) + '" title="' + escapeHtml(tr('用切片软件打开此版本')) + '">' + icon('i-printer') + '</button>' +
    '</div>';
  }).join('');

  pop.innerHTML =
    '<div class="stack-pop-head">' +
      '<span class="stack-pop-name" title="' + escapeHtml(g.name) + '">' + escapeHtml(g.name) + '</span>' +
      '<span class="stack-pop-cnt">' + g.count + ' ' + tr('个版本') + '</span>' +
    '</div>' +
    '<div class="stack-pop-list">' + rowsHtml + '</div>' +
    '<div class="stack-pop-foot">' +
      '<button type="button" class="stack-pop-fbtn" data-stack-tag="' + escapeHtml(g.repId) + '">' + tr('标版本名') + '</button>' +
      '<button type="button" class="stack-pop-fbtn" data-stack-detach="' + escapeHtml(g.repId) + '">' + tr('移出此版') + '</button>' +
      '<button type="button" class="stack-pop-fbtn" data-stack-split="1">' + tr('拆散整组') + '</button>' +
    '</div>';

  document.body.appendChild(pop);
  stackPopEl = pop;

  // 智能定位：贴紧角标下方，底部空间不够时向上翻转
  const rect = anchorEl ? anchorEl.getBoundingClientRect() : { left: 100, bottom: 100, top: 80 };
  const pw = pop.offsetWidth || 300;
  const ph = pop.offsetHeight || 240;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let left = Math.min(Math.max(10, rect.left), Math.max(10, vw - pw - 10));
  let top = rect.bottom + 6;
  if (top + ph > vh - 10 && rect.top - ph - 6 >= 10) top = rect.top - ph - 6;
  pop.style.left = left + 'px';
  pop.style.top = top + 'px';

  pop.addEventListener('click', (ev) => {
    const t = ev.target && ev.target.closest ? ev.target.closest('[data-stack-pick],[data-stack-open],[data-stack-tag],[data-stack-detach],[data-stack-split]') : null;
    if (!t) return;
    ev.stopPropagation();
    if (t.dataset.stackPick) {
      const nextId = t.dataset.stackPick;
      const prevWasActive = state.activeId && g.members.some((x) => x.id === state.activeId);
      setState({
        activeGroupMember: { ...(state.activeGroupMember || {}), [g.key]: nextId },
      }, 'groupmode');
      closeStackPopover();
      emitRefresh('groupmode');
      if (prevWasActive) Promise.resolve(openDetail(nextId)).catch(() => {});
      return;
    }
    if (t.dataset.stackOpen) {
      const targetId = t.dataset.stackOpen;
      closeStackPopover();
      openModels([targetId], isGlbItem(findItem(targetId)) ? 'bambu' : undefined);
      return;
    }
    if (t.dataset.stackTag) {
      const targetId = t.dataset.stackTag;
      closeStackPopover();
      editVersionLabel(targetId);
      return;
    }
    if (t.dataset.stackDetach) {
      const targetId = t.dataset.stackDetach;
      closeStackPopover();
      detachFromModelGroup([targetId]);
      return;
    }
    if (t.dataset.stackSplit) {
      const allMemberIds = g.members.map((x) => x.id);
      closeStackPopover();
      detachFromModelGroup(allMemberIds);
    }
  });
}

function menuItemsFor(ids) {
  const one = ids.length === 1 ? findItem(ids[0]) : null;
  const oneGroup = one ? modelGroupOf(one) : null;
  const allIds = visibleItems().map((m) => m.id);
  const hasGlb = ids.some((x) => isGlbItem(findItem(x)));
  const hasStep = ids.some((x) => isStepItem(findItem(x)));
  const vis = (state.settings && state.settings.u1 && state.settings.u1.openWithVisible) || {};
  const slicerItems = hasGlb
    ? [{ key: 'bambu', label: tr('用拓竹打开'), icon: 'i-box', action: () => openModels(ids, 'bambu') }]
    : [
      { key: 'bambu', label: tr('用拓竹打开'), icon: 'i-box', action: () => openModels(ids, 'bambu') },
      { key: 'orca-official-direct', label: tr('用官方 Orca 打开（原文件）'), icon: 'i-printer', action: () => openModels(ids, 'orca-official-direct') },
      { key: 'creality-clean', label: tr('转换后用创想三维打开'), icon: 'i-printer', action: () => openModels(ids, 'creality-clean') },
      { key: 'snapmaker', label: tr('用 Orca 打开（快造 U1，先转换）'), icon: 'i-cube', action: () => openModels(ids, 'snapmaker') },
      { key: 'orca-official', label: tr('转换后用官方 Orca 打开'), icon: 'i-printer', action: () => openModels(ids, 'orca-official') },
    ].filter((it) => vis[it.key] !== false);
  const groupItems = [];
  if (ids.length >= 2) {
    groupItems.push({ label: tr('合并为同一模型的版本'), icon: 'i-model-stack', action: () => mergeIntoModelGroup(ids) });
  } else if (oneGroup) {
    groupItems.push({ label: tr('设置版本短签…'), icon: 'i-tag', action: () => editVersionLabel(one.id) });
    groupItems.push({ label: tr('移出此模型分组'), icon: 'i-minus', action: () => detachFromModelGroup([one.id]) });
    groupItems.push({ label: tr('拆散整组（') + oneGroup.count + tr(' 个版本）'), icon: 'i-shuffle', action: () => detachFromModelGroup(oneGroup.members.map((x) => x.id)) });
  } else if (one && one.modelGroupId === '__solo__') {
    groupItems.push({ label: tr('恢复自动按模型归组'), icon: 'i-refresh', action: () => restoreAutoGroup([one.id]) });
  }
  const canExtract3mf = !!(one && !isGlbItem(one) && !isStlItem(one) && !isStepItem(one) && one.path);
  const workshopExtractItems = canExtract3mf
    ? [
      { label: tr('提取为参数卡'), icon: 'i-card-preset', tone: 'blue', action: () => extractPresetCardFromModel(one) },
      { label: tr('提取为耗材卡'), icon: 'i-card-filament', tone: 'rose', action: () => extractFilamentCardFromModel(one) },
      { divider: true },
    ]
    : [];
  return [
    ...workshopExtractItems,
    { label: tr('用切片软件打开'), icon: 'i-printer', action: () => openModels(ids, hasGlb ? 'bambu' : undefined) },
    ...slicerItems,
    ...(!hasGlb && !hasStep && vis.snapmaker !== false ? [{ label: tr('仅转换为快造格式…'), icon: 'i-shuffle', action: () => convertOnly(ids) }] : []),
    { label: tr('大图预览'), icon: 'i-eye', action: () => openLightbox(allIds, Math.max(0, allIds.indexOf(ids[0]))) },
    { divider: true },
    { label: tr('添加到分类…'), icon: 'i-folder', action: () => chooseCategory(ids) },
    ...groupItems,
    ...(one ? [{ label: tr('重命名'), icon: 'i-edit', action: () => renameModel(ids) }] : []),
    { label: one && one.favorite ? tr('取消收藏') : tr('收藏'), icon: 'i-star',
      action: () => api.bulk(ids, { favorite: one ? !one.favorite : true }).then(() => emitRefresh('fav')).catch(() => {}) },
    { label: tr('设为已完成'), icon: 'i-check',
      action: () => api.setPrintStatus(ids, 'printed').then(() => emitRefresh('status')).catch(() => {}) },
    { divider: true },
    { label: tr('在资源管理器中显示'), icon: 'i-folder-open', action: () => ids.forEach((id) => api.reveal(id).catch(() => {})) },
    { label: tr('复制路径'), icon: 'i-copy', action: () => ids.forEach((id) => api.copyPath(id).catch(() => {})) },
    { divider: true },
    { label: tr('移出索引'), icon: 'i-minus', danger: true, action: () => removeModels(ids) },
    { label: tr('删除（移入回收站）'), icon: 'i-trash', danger: true, action: () => trashModels(ids) },
  ];
}
function handleAct(act, el, card, e) {
  const id = card.dataset.id;
  const m = findItem(id) || {};
  switch (act) {
    case 'fav':
      if (el) microSpring(el, 'star');
      api.update(id, { favorite: !m.favorite }).then(() => emitRefresh('fav')).catch(() => {});
      break;
    case 'status':
      if (el) microSpring(el, 'pop');
      api.setPrintStatus([id], nextStatus(m.printStatus)).then(() => emitRefresh('status')).catch(() => {});
      break;
    case 'open': {
      // 只通过悬停气泡菜单选择切片软件打开 3MF，不弹中间的「用哪个切片软件打开」大弹窗
      const ids = (state.selection.has(id) && state.selection.size > 1) ? Array.from(state.selection) : [id];
      const bambuOnly = ids.some((x) => isGlbItem(findItem(x)));
      if (el) showQuickOpen(el, ids, (pick) => { openModels(ids, pick); }, { bambuOnly });
      break;
    }
    case 'open-bambu': openModels([id], 'bambu'); break;
    case 'open-snapmaker': openModels([id], 'snapmaker'); break;
    case 'source': {
      const url = (el && el.getAttribute && el.getAttribute('data-url')) || '';
      if (!url) break;                      // 没有来源链接：按用户要求，点了没反应
      // 交给主进程按站点设置选 cn / global，并在目标站缺模型时回退。
      api.openSource(id).then((r) => {
        if (r && r.fallback) {
          emitToast('info', tr(r.fallback === 'cn' ? 'makerworld.fallbackCn' : 'makerworld.fallbackGlobal'));
        }
      }).catch(() => {});
      break;
    }
    case 'reveal': api.reveal(id).catch(() => {}); break;
    case 'trash': {
      // 若该卡在多选内，删除整组；否则只删这一张
      const ids = (state.selection.has(id) && state.selection.size > 1) ? Array.from(state.selection) : [id];
      trashModels(ids);
      break;
    }
    case 'more': openMenu(e.clientX, e.clientY, menuItemsFor(state.selection.has(id) ? Array.from(state.selection) : [id])); break;
    default: break;
  }
}

function onClick(e) {
  hidePlateTip(true);
  // 27 · 切片视图复用 #content 和 .card，但卡片 id 来自 sliced.json；
  // 不能让模型网格的委托把它当成模型去选中/开详情。
  if (state.contentMode === 'sliced') return;
  // 长按刚进入编辑模式时，紧接着的这次 click 不应该再切换一次选中
  if (suppressClick) { suppressClick = false; return; }
  const actEl = e.target && e.target.closest ? e.target.closest('[data-act]') : null;
  if (actEl) {
    const card = actEl.closest('.card');
    if (card) {
      e.preventDefault();
      const act = actEl.dataset.act;
      // more / stack-pick 会打开浮层菜单，必须阻止冒泡到 document
      if (act === 'more' || act === 'stack-pick') e.stopPropagation();
      if (act === 'stack-pick') {
        openStackPopover(actEl.dataset.groupKey, actEl);
        return;
      }
      handleAct(act, actEl, card, e);
    }
    return;
  }
  if (e.target && e.target.closest && e.target.closest('.card-check, .card-cb')) return; // 交给 change
  const card = e.target && e.target.closest ? e.target.closest('.card') : null;
  if (!card) return;
  const id = card.dataset.id;
  // 卡片管理模式（长按唤醒）：点哪张就勾选/取消哪张，绝不弹出右侧详情栏
  if (isEditMode()) { toggleSelect(id); return; }
  if (e.ctrlKey || e.metaKey) { closeDetail(); enterEditMode(id); return; }
  // 普通单击：弹出/收起右侧详情栏，并触发卡片「抽牌」Q 弹高亮特效；不显示左上角勾选框与底部批量条
  // 若点当前已展开卡来取消，主动 blur 避免残留焦点把底部工具栏卡住不收回
  const willClose = !!(state.activeId && String(state.activeId) === String(id));
  Promise.resolve(openDetail(id)).catch(() => {});
  if (willClose && typeof card.blur === 'function') card.blur();
}
function onDblClick() {
  // 已取消双击卡片直接打开切片软件，打开 3MF 统一使用卡片悬停气泡选择切片软件
}
function onContextMenu(e) {
  if (state.contentMode === 'sliced') return;
  const card = e.target && e.target.closest ? e.target.closest('.card') : null;
  if (!card) return;
  e.preventDefault();
  const id = card.dataset.id;
  openMenu(e.clientX, e.clientY, menuItemsFor(state.selection.has(id) ? Array.from(state.selection) : [id]));
}
/** 卡片键盘契约：Enter 看详情，Space 勾选；避免焦点落在卡片后按 Space 误开灯箱。 */
function onKeyDown(e) {
  if (state.contentMode === 'sliced') return;
  const card = e.target && e.target.closest ? e.target.closest('.card') : null;
  if (!card) return;
  if (e.target.closest('button, input, textarea, select, a, label')) return;
  const id = card.dataset.id;
  if (e.key === 'Enter') {
    e.preventDefault();
    Promise.resolve(openDetail(id)).catch(() => {});
  } else if (e.key === ' ' || e.key === 'Spacebar') {
    e.preventDefault();
    e.stopPropagation();
    toggleSelect(id);
  }
}
function onChange(e) {
  if (!e.target || !e.target.classList || !e.target.classList.contains('card-cb')) return;
  const card = e.target.closest('.card');
  if (!card) return;
  const id = card.dataset.id;
  if (e.target.checked) state.selection.add(id); else state.selection.delete(id);
  lastClickedId = id;
  applySelection();
}
// CSP 禁止 inline onerror，改用捕获阶段事件委托回退占位图
function onImgError(e) {
  const t = e.target;
  if (t && t.tagName === 'IMG' && t.classList && t.classList.contains('card-img')) {
    if (t.dataset.fallback !== '1') {
      t.dataset.fallback = '1';
      t.src = 'assets/placeholder.svg';
    }
  }
}

/**
 * 缩略图按「图片自身比例 vs 媒体框比例」自适应：
 *   - 两者接近 → data-fit="cover"，图片铺满整个框（默认行为，CSS 里就是 cover）；
 *   - 差太多（细长 / 超宽的模型渲染图）→ data-fit="contain"，完整显示，不把模型切掉。
 * 列表模式的缩略图是 48px 小方块，另有 CSS 规则管，这里直接不处理。
 * 卡片尺寸滑杆 / 拼贴开关 / 窗口缩放都会改媒体框比例，所以这些地方要重算一遍。
 */
function applyImgFit(img) {
  if (!img || !img.classList || !img.classList.contains('card-img')) return;
  if (state.view === 'list') { if (img.dataset.fit) delete img.dataset.fit; return; }
  const box = img.parentElement;
  if (!box) return;
  // 占位图（没有缩略图）固定完整显示，别把图标放大裁掉
  if (img.dataset.fallback === '1') { img.dataset.fit = 'contain'; return; }
  const nw = img.naturalWidth;
  const nh = img.naturalHeight;
  if (!nw || !nh) return;                       // 还没加载出来：保持默认 cover
  const bw = box.clientWidth;
  const bh = box.clientHeight;
  if (!bw || !bh) return;                       // 还没布局（display:none）：等下一次
  const ratio = (nw / nh) / (bw / bh);
  // 0.55–1.8 之间一律铺满（最多裁掉约四成）；只有细长条 / 超宽条才完整显示
  const fit = (ratio > 0.55 && ratio < 1.8) ? 'cover' : 'contain';
  if (img.dataset.fit !== fit) img.dataset.fit = fit;
}
function refitThumbs(scope) {
  const root = scope || qs('#content');
  if (!root) return;
  if (typeof root.querySelectorAll === 'function') {
    for (const img of root.querySelectorAll('.card-img')) applyImgFit(img);
    return;
  }
  // 传进来的是一批卡片（appendMore 的追加批次）
  for (const card of root) {
    if (!card || typeof card.querySelectorAll !== 'function') continue;
    for (const img of card.querySelectorAll('.card-img')) applyImgFit(img);
  }
}
function onImgLoad(e) { applyImgFit(e.target); }

// ---------- 长按进入卡片管理模式 ----------
const LONG_PRESS_MS = 420;
const MOVE_TOLERANCE = 8;      // 手指/鼠标抖动容忍，超过就算拖动而不是长按
let pressTimer = null;
let pressStart = null;
let suppressClick = false;

function cancelPress() {
  if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; }
  pressStart = null;
}
function onPointerDown(e) {
  hidePlateTip(true);
  if (state.contentMode === 'sliced') return;
  if (e.button !== 0) return;                 // 只认左键
  suppressClick = false;
  const card = e.target && e.target.closest ? e.target.closest('.card') : null;
  if (!card) return;
  // 按钮 / 复选框 / 星级上的长按不做任何事，否则会干扰正常点按
  if (e.target.closest('button, input, label, a')) return;
  pressStart = { x: e.clientX, y: e.clientY, id: card.dataset.id, moved: false };
  if (pressTimer) clearTimeout(pressTimer);
  pressTimer = setTimeout(() => {
    pressTimer = null;
    if (!pressStart || pressStart.moved) return;
    suppressClick = true;                     // 松手后紧跟的 click 会被吞掉
    if (isEditMode()) {
      exitEditMode();                         // 再次长按任意卡片：退出卡片管理模式
    } else {
      closeDetail();                          // 长按唤醒管理模式时收起右侧详情栏，不弹出侧边栏
      enterEditMode(pressStart.id);
    }
  }, LONG_PRESS_MS);
}
function onPointerMove(e) {
  if (!pressStart || pressStart.moved) return;
  if (Math.abs(e.clientX - pressStart.x) > MOVE_TOLERANCE ||
      Math.abs(e.clientY - pressStart.y) > MOVE_TOLERANCE) {
    pressStart.moved = true;                  // 判定为拖动，取消长按
    if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; }
  }
}
function onPointerUp() { cancelPress(); }

// ---------- 切片软件打开：悬停弹出「拓竹 / Orca 快造 / Orca 官方」 ----------
function onMouseOver(e) {
  const content = qs('#content');
  if (content && content.dataset.flying === '1') return;
  // 网格里动作条是按需插的：鼠标一进卡片就先补上，悬停动画照常播放
  const hoverCard = e.target && e.target.closest ? e.target.closest('.card') : null;
  if (hoverCard) ensureQuickBar(hoverCard);
  const colorEl = e.target && e.target.closest ? e.target.closest('.card-colors') : null;
  if (colorEl) { hidePlateTip(); showColorTip(colorEl); return; }
  const btn = e.target && e.target.closest ? e.target.closest('.card-quick [data-act="open"]') : null;
  if (btn) {
    hidePlateTip();
    const card = btn.closest('.card');
    if (!card) return;
    const id = card.dataset.id;
    // 多选时"打开"作用于整组，和直接点按钮的行为保持一致
    const ids = (state.selection.has(id) && state.selection.size > 1) ? Array.from(state.selection) : [id];
    const bambuOnly = ids.some((x) => isGlbItem(findItem(x)));
    showQuickOpen(btn, ids, (pick) => { openModels(ids, pick); }, { bambuOnly });
    return;
  }
  const inQuick = e.target && e.target.closest ? e.target.closest('.card-quick, .card-fav, .card-check') : null;
  if (inQuick) { hidePlateTip(); return; }
  const media = e.target && e.target.closest ? e.target.closest('.card-media') : null;
  if (media) { schedulePlateTip(media); }
}
function onMouseOut(e) {
  const colorEl = e.target && e.target.closest ? e.target.closest('.card-colors') : null;
  if (colorEl) {
    const to = e.relatedTarget;
    if (to && colorEl.contains(to)) return;
    hideColorTip();
  }
  const media = e.target && e.target.closest ? e.target.closest('.card-media') : null;
  if (media) {
    const to = e.relatedTarget;
    if (!to || !media.contains(to)) hidePlateTip();
  }
  const btn = e.target && e.target.closest ? e.target.closest('.card-quick [data-act="open"]') : null;
  if (!btn) return;
  const to = e.relatedTarget;
  if (to && (quickOpenContains(to) || btn.contains(to))) return;  // 鼠标移进了浮层，别关
  hideSoon();
}

// ---------- 拖拽归类（拖到左侧分类 / 标签即完成归类） ----------
const DRAG_TYPE = 'application/x-shelf-ids';
let dragTimer = null;

function buildGhost(ids) {
  const first = findItem(ids[0]) || {};
  const thumb = first.thumbnail ? 'shelf://thumbs/' + first.thumbnail : 'assets/placeholder.svg';
  const label = ids.length > 1
    ? (ids.length + tr(' 个模型'))
    : (first.title || first.fileName || tr('1 个模型'));
  const el = document.createElement('div');
  el.className = 'drag-ghost';
  el.innerHTML = '<img src="' + escapeHtml(thumb) + '" alt="">' +
    '<span class="drag-ghost-count">' + escapeHtml(label) + '</span>';
  document.body.appendChild(el);
  return el;
}
let draggingCardIds = null;
let mergeTargetCard = null;
function clearMergeTarget() {
  if (mergeTargetCard) {
    mergeTargetCard.classList.remove('is-merge-target');
    mergeTargetCard = null;
  }
}
function clearDragMarks() {
  if (dragTimer) { clearTimeout(dragTimer); dragTimer = null; }
  draggingCardIds = null;
  clearMergeTarget();
  for (const el of qsa('.card.is-dragging')) el.classList.remove('is-dragging');
  const ghost = qs('.drag-ghost');
  if (ghost) ghost.remove();
  // 库内拖动标记必须和 dragend 一起清掉，否则下一次从资源管理器拖文件进来会被误判成内部拖动
  document.body.classList.remove('drag-holding-card');
}
function onDragStart(e) {
  hidePlateTip(true);
  closeStackPopover();
  if (state.contentMode === 'sliced') { e.preventDefault(); return; }
  const card = e.target && e.target.closest ? e.target.closest('.card') : null;
  if (!card) return;
  // 从按钮 / 复选框 / 星级上按下时不要触发拖拽，否则点选会变成拖动
  if (e.target.closest('button, input, label, a')) { e.preventDefault(); return; }
  closeQuickOpen();
  cancelPress();
  const id = card.dataset.id;
  const ids = (state.selection.has(id) && state.selection.size > 1) ? Array.from(state.selection) : [id];
  draggingCardIds = ids;
  const dt = e.dataTransfer;
  if (!dt) return;
  try {
    dt.effectAllowed = 'copyMove';
    dt.setData(DRAG_TYPE, JSON.stringify(ids));
    dt.setData('text/plain', JSON.stringify(ids));
    const ghost = buildGhost(ids);
    dt.setDragImage(ghost, 20, 20);
  } catch (_) { /* 自定义拖影失败时退化为默认行为 */ }
  // 关键：卡片里带 <img>，Chromium 会把图片塞进 dataTransfer 的 Files 里，
  // 于是 window 上的 dragenter 会误判成"从外面拖文件进来"，弹出「松开即可添加」。
  // 用一个 body 标记明确告诉 app.js：这次是库内拖动，别接管。
  document.body.classList.add('drag-holding-card');
  card.classList.add('is-dragging');
  // 兜底清理：某些情况下 dragend 不会触发（拖出窗口后松开）。
  // 12 秒是安全网，不是正常路径 —— 正常拖拽再慢也就几秒，之前的 4 秒会在
  // 用户慢慢找分类时把标记清掉，导入遮罩就会中途弹出来盖住侧栏。
  dragTimer = setTimeout(clearDragMarks, 12000);
}
function onDragOver(e) {
  if (!state.groupByModel || state.contentMode !== 'normal') return;
  if (!draggingCardIds || !draggingCardIds.length) return;
  const target = e.target && e.target.closest ? e.target.closest('.card') : null;
  if (!target || draggingCardIds.includes(target.dataset.id)) {
    clearMergeTarget();
    return;
  }
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
  if (mergeTargetCard !== target) {
    clearMergeTarget();
    mergeTargetCard = target;
    target.classList.add('is-merge-target');
  }
}
function onDragLeave(e) {
  if (!mergeTargetCard) return;
  if (!e.relatedTarget || !mergeTargetCard.contains(e.relatedTarget)) {
    clearMergeTarget();
  }
}
async function mergeDraggedCardsOnto(sourceIds, targetId) {
  const targetItem = findItem(targetId);
  if (!targetItem) return;
  visibleItems();
  const grouped = visibleCache.grouped;
  const idSet = new Set();
  const collectGroupMembers = (id) => {
    idSet.add(id);
    const g = grouped && grouped.groupByItemId.get(id);
    if (g && g.members) {
      for (const mem of g.members) if (mem && mem.id) idSet.add(mem.id);
    }
  };
  collectGroupMembers(targetId);
  for (const sid of sourceIds) collectGroupMembers(sid);
  const allIds = Array.from(idSet);
  if (allIds.length < 2) return;

  const existingGid = (targetItem.modelGroupId && targetItem.modelGroupId !== '__solo__')
    ? targetItem.modelGroupId : null;
  const gid = existingGid || ('mg_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6));
  const gName = targetItem.modelGroupName
    || modelBaseName(targetItem.title || targetItem.fileName)
    || targetItem.title || targetItem.fileName || tr('模型合集');
  try {
    await api.bulk(allIds, { modelGroupId: gid, modelGroupName: gName });
    setState({
      activeGroupMember: { ...(state.activeGroupMember || {}), ['manual:' + gid]: targetId },
    }, 'groupmode');
    emitToast('success', tr('已合并为「') + gName + tr('」（共 ') + allIds.length + tr(' 个版本）'));
    emitRefresh('model-group');
  } catch (err) {
    emitToast('error', (err && err.message) || tr('合并分组失败'));
  }
}
function onDrop(e) {
  if (!state.groupByModel || state.contentMode !== 'normal') return;
  if (!draggingCardIds || !draggingCardIds.length) return;
  const target = e.target && e.target.closest ? e.target.closest('.card') : null;
  const srcIds = draggingCardIds.slice();
  clearDragMarks();
  if (!target || srcIds.includes(target.dataset.id)) return;
  e.preventDefault();
  e.stopPropagation();
  mergeDraggedCardsOnto(srcIds, target.dataset.id).catch(() => {});
}
function onDragEnd() {
  clearDragMarks();
}

function syncDrawnCard() {
  const content = qs('#content');
  if (!content || state.contentMode !== 'normal') return;
  const activeId = (!isEditMode() && state.activeId) ? String(state.activeId) : '';
  for (const el of qsa('.card.is-drawn', content)) {
    if (el.dataset.id !== activeId) el.classList.remove('is-drawn');
  }
  if (activeId) {
    const target = content.querySelector('.card[data-id="' + CSS.escape(activeId) + '"]');
    if (target && !target.classList.contains('is-drawn')) target.classList.add('is-drawn');
  }
}

// 编辑模式里"完成"按钮的入口由 editbar 提供；这里只负责长按选中的第一张同步高亮
function onEditPick() { applySelection(); syncDrawnCard(); }
// 全选 / 清空选择：由 toolbar、app.js 通过 window 事件触发
function onSelectAll() {
  // 回执视图用同一个选择集存回执 id，不能由网格来填模型 id
  if (state.contentMode !== 'normal') return;
  closeDetail();
  if (!isEditMode()) enterEditMode();
  state.selection.clear();
  for (const m of visibleItems()) state.selection.add(m.id);
  applySelection();
  syncDrawnCard();
}
function onSelectionClear() {
  if (state.contentMode !== 'normal' || !state.selection.size) return;
  state.selection.clear();
  applySelection();
}

export function mountGrid() {
  if (mounted) return;
  const content = qs('#content');
  if (!content) return;
  mounted = true;
  bindColorTip();
  content.addEventListener('click', onClick);
  content.addEventListener('dblclick', onDblClick);
  content.addEventListener('contextmenu', onContextMenu);
  content.addEventListener('keydown', onKeyDown);
  content.addEventListener('change', onChange);
  content.addEventListener('error', onImgError, true);
  content.addEventListener('load', onImgLoad, true);
  content.addEventListener('dragstart', onDragStart);
  content.addEventListener('dragover', onDragOver);
  content.addEventListener('dragleave', onDragLeave);
  content.addEventListener('drop', onDrop);
  content.addEventListener('dragend', onDragEnd);
  // 长按进编辑模式
  content.addEventListener('pointerdown', onPointerDown);
  content.addEventListener('pointermove', onPointerMove);
  content.addEventListener('pointerup', onPointerUp);
  content.addEventListener('pointercancel', onPointerUp);
  content.addEventListener('pointerleave', onPointerUp);
  // 大库分批：滚到接近底部时追加下一批卡片
  content.addEventListener('scroll', onScroll, { passive: true });
  // 48 · 丝滑物理惯性滚轮 + 柔和弹性落位（默认打开，独立于飞入开关）
  attachSmoothScroll(content);
  // 窗口变大后一屏能装更多卡片：同样补到「可滚动」为止
  window.addEventListener('resize', onResizeFill);
  // 「用切片软件打开」悬停菜单
  content.addEventListener('mouseover', onMouseOver);
  content.addEventListener('mouseout', onMouseOut);
  // 键盘走查也要能拿到动作条：聚焦卡片时补上
  content.addEventListener('focusin', (e) => {
    const card = e.target && e.target.closest ? e.target.closest('.card') : null;
    if (card) ensureQuickBar(card);
  });
  window.addEventListener('shelf:editpick', onEditPick);
  window.addEventListener('shelf:selectall', onSelectAll);
  window.addEventListener('shelf:selectionclear', onSelectionClear);
  // 监听当前展开详情的模型 ID，同步卡片「抽牌」Q 弹高亮态
  subscribe(() => { syncDrawnCard(); });
}

/**
 * 与 mountGrid 对称：解绑 #content 上的全部委托、window 事件、颜色浮层与
 * IntersectionObserver，清掉长按/拖拽计时器和 DOM 缓存。窗口关闭时由 app.js 调用。
 */
export function unmountGrid() {
  if (!mounted) return;
  mounted = false;
  const content = qs('#content');
  if (content) {
    content.removeEventListener('click', onClick);
    content.removeEventListener('dblclick', onDblClick);
    content.removeEventListener('contextmenu', onContextMenu);
    content.removeEventListener('keydown', onKeyDown);
    content.removeEventListener('change', onChange);
    content.removeEventListener('error', onImgError, true);
    content.removeEventListener('load', onImgLoad, true);
    content.removeEventListener('dragstart', onDragStart);
    content.removeEventListener('dragover', onDragOver);
    content.removeEventListener('dragleave', onDragLeave);
    content.removeEventListener('drop', onDrop);
    content.removeEventListener('dragend', onDragEnd);
    content.removeEventListener('pointerdown', onPointerDown);
    content.removeEventListener('pointermove', onPointerMove);
    content.removeEventListener('pointerup', onPointerUp);
    content.removeEventListener('pointercancel', onPointerUp);
    content.removeEventListener('pointerleave', onPointerUp);
    content.removeEventListener('scroll', onScroll);
    content.removeEventListener('mouseover', onMouseOver);
    content.removeEventListener('mouseout', onMouseOut);
  }
  window.removeEventListener('scroll', hideColorTip, true);
  window.removeEventListener('resize', hideColorTip);
  window.removeEventListener('scroll', hidePlateTipImmediate, true);
  window.removeEventListener('resize', hidePlateTipImmediate);
  window.removeEventListener('resize', onResizeFill);
  window.removeEventListener('shelf:editpick', onEditPick);
  window.removeEventListener('shelf:selectall', onSelectAll);
  window.removeEventListener('shelf:selectionclear', onSelectionClear);
  if (thumbIO) { thumbIO.disconnect(); thumbIO = null; }
  detachSmoothScroll();
  cancelFlyIn();
  cancelPress();
  if (dragTimer) { clearTimeout(dragTimer); dragTimer = null; }
  clearDragMarks();
  closeStackPopover();
  closeQuickOpen();
  hideColorTip();
  hidePlateTip(true);
  if (colorTipEl && colorTipEl.parentElement) colorTipEl.parentElement.removeChild(colorTipEl);
  colorTipEl = null;
  colorTipOwner = null;
  if (plateTipEl && plateTipEl.parentElement) plateTipEl.parentElement.removeChild(plateTipEl);
  plateTipEl = null;
  plateTipOwner = null;
  plateTipCache.clear();
  detachedCache = null;
  returnScrollTop = 0;
  lastRender = { cls: '', items: [], sig: [] };
  visibleCache = { source: null, items: [] };
  activeMosaic = null;
  mosaicCache = { source: null, map: null };
  gridAttached = false;
}
