'use strict';
/**
 * 42 · 卡片大小拼贴（Beta）：按 3MF 文件大小把模型库网格的卡片分成四档。
 *
 * 纯函数、无 DOM 依赖、无随机数：
 *   - 同样的 items 集合（顺序无关）永远得到同样的档位；
 *   - 同一张卡在两次渲染之间不会无故变档（除非它的大小或集合分布真的变了）。
 *
 * 渲染层（grid.js）直接 import；tests/size-mosaic-tests.js 因为 package.json 是
 * commonjs，用「剥掉 export 关键字 + new Function」的方式在 Node 里加载它。
 *
 * 档位对应的跨列 × 跨行在 components.css 里也有一份（html[data-mosaic="on"]），
 * 改这里必须同步改 CSS。
 */

/** 档位从大到小，降档时按这个顺序走 */
export const TIERS = ['xl', 'l', 'm', 's'];

/** 各档的网格跨度（列 × 行）。m 档再分宽块 / 竖条两种形状 */
export const SPANS = {
  s: { col: 1, row: 2 },
  'm-wide': { col: 2, row: 2 },
  'm-tall': { col: 1, row: 3 },
  l: { col: 2, row: 3 },
  xl: { col: 3, row: 4 },
};

/** 少于这么多张就不拼贴（拼贴没意义，还容易把首屏排得很难看） */
export const MIN_ITEMS = 8;
/** 最大 / 最小文件大小之比小于它就视为「全库差不多大」，不拼贴 */
export const MIN_SPREAD = 1.5;
/** 巨块最多几张，避免一张卡吃掉整屏 */
export const XL_MAX = 6;
/** 大块最多占可见条数的比例 */
export const L_MAX_RATIO = 0.3;

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** 稳定哈希：只用于「m 档是宽块还是竖条」，必须与顺序无关、与渲染次数无关 */
export function hashId(id) {
  const s = String(id == null ? '' : id);
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function quantile(sorted, q) {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function metricValue(m, metric) {
  if (!m) return 0;
  if (metric === 'plates') {
    const p = num(m.meta && m.meta.plateCount);
    return p > 0 ? p : 1;
  }
  return num(m.size);
}

/**
 * 当前集合的分布：对数尺度上的 P50 / P80 / P95 分位点。
 * 不用固定阈值 —— 固定阈值在「全库 1–3MB」或「全库 1MB–2GB」两种真实场景下都会退化成清一色。
 */
export function distributionOf(items, opts = {}) {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  const metric = opts && opts.metric === 'plates' ? 'plates' : 'size';
  if (metric === 'plates') {
    let min = Infinity;
    let max = 0;
    let known = 0;
    const vals = [];
    for (const m of list) {
      const p = metricValue(m, 'plates');
      if (!p) continue;
      known++;
      if (p < min) min = p;
      if (p > max) max = p;
      vals.push(p);
    }
    if (list.length >= MIN_ITEMS && known >= 2 && max >= 2 && max > min) {
      return {
        metric: 'plates',
        total: list.length,
        known,
        min,
        max,
        p50: 2,
        p80: 3,
        p95: 5,
        fallback: false,
      };
    }
    // 全库都是单盘时优雅回退到按文件大小分档，避免拼贴突然全部变一样
  }
  const logs = [];
  let min = Infinity;
  let max = 0;
  let known = 0;
  for (const m of list) {
    const s = num(m && m.size);
    if (!s) continue;
    known++;
    if (s < min) min = s;
    if (s > max) max = s;
    logs.push(Math.log10(s));
  }
  logs.sort((a, b) => a - b);
  const fallback = list.length < MIN_ITEMS || known < 2 || !(max / min >= MIN_SPREAD);
  return {
    metric: 'size',
    total: list.length,
    known,
    min: known ? min : 0,
    max,
    p50: quantile(logs, 0.5),
    p80: quantile(logs, 0.8),
    p95: quantile(logs, 0.95),
    fallback,
  };
}

/** 单条判定：size 未知 / 分布不可用时一律归最小档 */
export function tierOf(size, dist) {
  const s = num(size);
  if (!dist || dist.fallback || !s) return 's';
  if (dist.metric === 'plates') {
    if (s >= dist.p95) return 'xl';
    if (s >= dist.p80) return 'l';
    if (s >= dist.p50) return 'm';
    return 's';
  }
  const L = Math.log10(s);
  if (L >= dist.p95) return 'xl';
  if (L >= dist.p80) return 'l';
  if (L >= dist.p50) return 'm';
  return 's';
}

function entryOf(tier, id) {
  let shape = 'square';
  if (tier === 'm') shape = (hashId(id) % 2 === 0) ? 'wide' : 'tall';
  else if (tier === 'xl') shape = 'wide';
  const key = tier === 'm' ? ('m-' + shape) : tier;
  const span = SPANS[key] || SPANS.s;
  return { tier, shape, col: span.col, row: span.row };
}

/**
 * @param {Array<{id:string,size:number,meta?:{plateCount?:number}}>} items 当前可见 items（已按用户排序）
 * @param {{metric?:string}} opts  metric：'size'（默认）| 'plates'（按分盘数，全单盘自动回退 size）
 * @returns {Map<string,{tier:string,shape:string,col:number,row:number}>}
 */
export function computeMosaic(items, opts = {}) {
  const list = Array.isArray(items) ? items.filter((m) => m && m.id != null) : [];
  const out = new Map();
  const dist = distributionOf(list, opts);
  if (dist.fallback) {
    for (const m of list) out.set(m.id, entryOf('s', m.id));
    return out;
  }

  const usePlates = dist.metric === 'plates';
  const rows = list.map((m) => {
    const val = usePlates ? metricValue(m, 'plates') : num(m.size);
    return { id: m.id, val, size: num(m.size), tier: tierOf(val, dist) };
  });

  // 配额：xl ≤ XL_MAX、l ≤ 30%。超额的按「从大到小」降一档。
  // 同值用文件大小与 id 兜底排序，保证结果与输入顺序无关、可复现。
  const order = rows.slice().sort((a, b) => (b.val - a.val) || (b.size - a.size) ||
    (String(a.id) < String(b.id) ? -1 : (String(a.id) > String(b.id) ? 1 : 0)));
  const lMax = Math.max(1, Math.floor(list.length * L_MAX_RATIO));
  let xl = 0;
  let l = 0;
  for (const r of order) {
    let t = r.tier;
    if (t === 'xl') {
      if (xl >= XL_MAX) t = 'l';
      else xl++;
    }
    if (t === 'l') {
      if (l >= lMax) t = 'm';
      else l++;
    }
    r.tier = t;
  }

  for (const r of rows) out.set(r.id, entryOf(r.tier, r.id));
  return out;
}

/** 白名单判定：只有「开关打开 + 网格 + 模型库」才启用拼贴 */
export function mosaicEnabled(state) {
  if (!state) return false;
  const ui = (state.settings && state.settings.ui) || {};
  if (ui.sizeMosaic !== true) return false;
  if (state.view === 'list') return false;
  if (state.contentMode && state.contentMode !== 'normal') return false;
  return true;
}

/** 飞入动画子开关（主开关关闭时永远 false）——仅供拼贴内部判断，界面已改用 flyEnabled */
export function mosaicFlyEnabled(state) {
  if (!mosaicEnabled(state)) return false;
  const ui = (state.settings && state.settings.ui) || {};
  return ui.sizeMosaicFly !== false;
}

/**
 * 46 · 飞入动画开关，**独立于拼贴主开关**：
 * 只要子开关（ui.sizeMosaicFly）没被关掉就生效——进入模型库四个入口时播，
 * 滚动追加的每一批卡片也播。拼贴主开关只管「卡片大小排布」，不再卡动画。
 * 「界面动效 = 关闭」时由 motion.js 的档位兜底（一个动画都不建）。
 */
export function flyEnabled(state) {
  if (!state) return false;
  const ui = (state.settings && state.settings.ui) || {};
  return ui.sizeMosaicFly !== false;
}

export function mosaicMetricOf(state) {
  const ui = (state && state.settings && state.settings.ui) || {};
  return ui.sizeMosaicMetric === 'plates' ? 'plates' : 'size';
}

/** 卡片单元的行高：跟着「卡片尺寸」滑杆走，列宽仍由 --card-w 决定 */
export function mosaicRowHeight(cardSize) {
  const w = num(cardSize) || 220;
  return Math.max(60, Math.min(200, Math.round(w * 0.5)));
}
