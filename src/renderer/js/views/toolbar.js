'use strict';
import { t as tr } from '../i18n.js';

/** 工具栏：搜索(防抖)、排序、筛选 chips、视图切换、尺寸滑块、全选、标题与结果数。 */
import { state, setState } from '../state.js';
import { api, emitRefresh, emitToast } from '../api.js';
import { escapeHtml, icon, debounce, clamp, qs, qsa } from '../utils.js';
import { receiptsCount } from './receipts.js';
import { customDialog } from '../components/modal.js';
import { openDetail } from './detail.js';
import { buildModelGroups } from '../components/model-groups.js';

const SMART_LABELS = {
  all: tr('全部模型'), favorites: tr('收藏'), recentOpened: tr('最近打开'),
  sliced: tr('切片模型'),
  unprinted: tr('未打印'), uncategorized: tr('未分类'), untagged: tr('未打标签'),
  recent: tr('最近 7 天'), printed: tr('打印回执'), rated: tr('已评分'),
  duplicates: tr('重复文件'), variants: tr('同款变体'), broken: tr('损坏文件'), missing: tr('失效文件'),
};
const STATUS_LABELS = {
  unprinted: tr('未打印'), queued: tr('待打印'), printing: tr('打印中'), printed: tr('已完成'), failed: tr('失败'),
};

let mounted = false;
let mountAbort = null;

function viewName() {
  if (state.contentMode === 'normal' && state.query && state.query.smart === 'all' && state.query.format === 'stl') {
    return tr('STL 模型');
  }
  if (state.contentMode === 'normal' && state.query && state.query.smart === 'all' && state.query.format === 'glb') {
    return tr('GLB 模型');
  }
  if (state.contentMode === 'normal' && state.query && state.query.smart === 'all' && state.query.format === 'step') {
    return tr('STP 模型');
  }
  return SMART_LABELS[state.query.smart] || tr('全部模型');
}
function hasFilters() {
  const q = state.query;
  return !!(q.keyword || q.categoryId || (q.tagIds && q.tagIds.length) ||
    (q.printStatuses && q.printStatuses.length) || q.favoritesOnly || q.ratingMin > 0 ||
    q.folderId || q.drive || (q.statuses && q.statuses.length) ||
    q.printedFrom || q.createdFrom || (q.colorHues && q.colorHues.length) ||
    (q.filamentTypes && q.filamentTypes.length) || q.minColors > 0 || q.colorsCount > 0 ||
    q.sizeMin || q.sizeMax || q.author || q.format);
}

/**
 * 「生效条件数」：不含搜索关键词（关键词有自己的输入框和 chip）。
 * 标签按个数计，打印状态按个数计——用户看到 3 就知道自己叠了 3 个约束。
 */
const PANEL_STATUSES = ['unprinted', 'queued', 'printing', 'printed', 'failed'];
function activeConditionCount() {
  const q = state.query || {};
  let n = 0;
  if (q.categoryId) n++;
  if (q.tagIds && q.tagIds.length) n += q.tagIds.length;
  if (q.printStatuses && q.printStatuses.length) n += q.printStatuses.length;
  if (q.favoritesOnly) n++;
  if (q.ratingMin > 0) n++;
  if (q.folderId) n++;
  if (q.drive) n++;
  if (q.statuses && q.statuses.length) n += q.statuses.length;
  if (q.sizeMin) n++;
  if (q.sizeMax) n++;
  if (q.format) n++;
  if (q.author) n++;
  if (q.colorHues && q.colorHues.length) n++;
  if (q.filamentTypes && q.filamentTypes.length) n++;
  if (q.minColors > 0) n++;
  if (q.colorsCount > 0) n++;
  if (q.printedFrom) n++;
  if (q.createdFrom) n++;
  return n;
}

function filterPanelHtml() {
  const q = state.query || {};
  const cats = Array.isArray(state.categories) ? state.categories : [];
  const catOpts = ['<option value="">' + tr('全部分类') + '</option>']
    .concat(cats.map((c) => '<option value="' + escapeHtml(c.id) + '"' +
      (q.categoryId === c.id ? ' selected' : '') + '>' + escapeHtml(c.name) + '</option>'))
    .join('');
  const chips = PANEL_STATUSES.map((s) => {
    const on = Array.isArray(q.printStatuses) && q.printStatuses.includes(s);
    return '<button type="button" class="chip filter-chip' + (on ? ' is-on' : '') +
      '" data-print-status="' + s + '" aria-pressed="' + (on ? 'true' : 'false') + '">' +
      escapeHtml(STATUS_LABELS[s] || s) + '</button>';
  }).join('');
  const mb = (v) => (v ? String(Math.round(v / 1048576)) : '');
  return '' +
    '<div class="filter-row">' +
      '<label class="filter-label" for="filter-category">' + tr('分类') + '</label>' +
      '<select id="filter-category" class="select" data-f-category>' + catOpts + '</select>' +
    '</div>' +
    '<div class="filter-row">' +
      '<span class="filter-label">' + tr('打印状态') + '</span>' +
      '<div class="filter-statuses">' + chips + '</div>' +
    '</div>' +
    '<div class="filter-grid">' +
      '<div class="filter-row">' +
        '<label class="filter-label" for="filter-rating">' + tr('评分') + '</label>' +
        '<select id="filter-rating" class="select" data-f-rating>' +
          '<option value="0"' + (!(q.ratingMin > 0) ? ' selected' : '') + '>' + tr('不限') + '</option>' +
          [3, 4, 5].map((n) => '<option value="' + n + '"' + (q.ratingMin === n ? ' selected' : '') + '>' +
            tr('至少 {n} 星', { n }) + '</option>').join('') +
        '</select>' +
      '</div>' +
      '<div class="filter-row">' +
        '<span class="filter-label">' + tr('文件大小（MB）') + '</span>' +
        '<div class="filter-range">' +
          '<input class="input" type="number" min="0" step="1" inputmode="numeric" data-f-size-min ' +
            'placeholder="' + tr('最小') + '" value="' + escapeHtml(mb(q.sizeMin)) + '">' +
          '<span class="filter-range-dash">–</span>' +
          '<input class="input" type="number" min="0" step="1" inputmode="numeric" data-f-size-max ' +
            'placeholder="' + tr('最大') + '" value="' + escapeHtml(mb(q.sizeMax)) + '">' +
        '</div>' +
      '</div>' +
    '</div>' +
    '<div class="filter-row">' +
      '<label class="filter-label" for="filter-format">' + tr('文件格式') + '</label>' +
      '<select id="filter-format" class="select" data-f-format>' +
        '<option value=""' + (!q.format ? ' selected' : '') + '>' + tr('全部格式') + '</option>' +
        '<option value="3mf"' + (q.format === '3mf' ? ' selected' : '') + '>3MF</option>' +
        '<option value="stl"' + (q.format === 'stl' ? ' selected' : '') + '>STL</option>' +
        '<option value="glb"' + (q.format === 'glb' ? ' selected' : '') + '>GLB</option>' +
        '<option value="step"' + (q.format === 'step' ? ' selected' : '') + '>STP / STEP</option>' +
      '</select>' +
    '</div>' +
    '<div class="filter-row">' +
      '<label class="filter-label" for="filter-author">' + tr('作者') + '</label>' +
      '<input id="filter-author" class="input" type="search" data-f-author placeholder="' +
        tr('按作者名筛选') + '" value="' + escapeHtml(q.author || '') + '">' +
    '</div>' +
    '<label class="filter-check"><input type="checkbox" data-f-fav' + (q.favoritesOnly ? ' checked' : '') + '>' +
      '<span>' + tr('仅显示收藏') + '</span></label>' +
    '<div class="filter-foot">' +
      '<button type="button" class="btn btn-ghost btn-sm" data-f-clear>' + tr('清除筛选') + '</button>' +
      '<button type="button" class="btn btn-primary btn-sm" data-f-done>' + tr('完成') + '</button>' +
    '</div>';
}

let filterPanelOpen = false;
function setFilterPanel(open, restoreFocus) {
  const panel = qs('#filter-panel');
  const btn = qs('#btn-filter-toggle');
  if (!panel || !btn) return;
  if (open === filterPanelOpen) return;
  filterPanelOpen = !!open;
  if (open) {
    panel.innerHTML = filterPanelHtml();
    panel.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    const first = panel.querySelector('select, input, button');
    if (first) first.focus({ preventScroll: true });
  } else {
    panel.hidden = true;
    btn.setAttribute('aria-expanded', 'false');
    if (restoreFocus) btn.focus({ preventScroll: true });
  }
}
function filterChipsHtml() {
  const q = state.query;
  const chips = [];
  const add = (key, label) => chips.push(
    '<button class="chip" data-filter="' + escapeHtml(key) + '">' +
    escapeHtml(label) + icon('i-close', 'ico chip-x') + '</button>'
  );
  if (q.keyword) add('keyword', tr('搜索：') + q.keyword);
  if (q.categoryId) {
    const c = (state.categories || []).find((x) => x.id === q.categoryId);
    add('categoryId', tr('分类：') + (c ? c.name : q.categoryId));
  }
  if (q.tagIds && q.tagIds.length) {
    for (const id of q.tagIds) {
      const t = (state.tags || []).find((x) => x.id === id);
      add('tag:' + id, tr('标签：') + (t ? t.name : id));
    }
  }
  if (q.printStatuses && q.printStatuses.length) {
    for (const s of q.printStatuses) add('status:' + s, tr('状态：') + (STATUS_LABELS[s] || s));
  }
  if (q.favoritesOnly) add('favoritesOnly', tr('仅收藏'));
  if (q.ratingMin > 0) add('ratingMin', tr('评分 ≥ ') + q.ratingMin);
  if (q.folderId) {
    const f = (state.folders || []).find((x) => x && x.id === q.folderId);
    const p = f && f.path ? String(f.path).replace(/[\\/]+$/, '') : '';
    const parts = p ? p.split(/[\\/]/).filter(Boolean) : [];
    const label = parts.length ? parts[parts.length - 1] : (p || tr('指定目录'));
    add('folderId', tr('目录：') + label);
  }
  if (q.drive) add('drive', tr('盘符：') + String(q.drive).toUpperCase());
  if (q.statuses && q.statuses.length) {
    for (const s of q.statuses) add('fileStatus:' + s, tr('文件：') + s);
  }
  // F · 自然语言搜索解析出的条件
  if (q.printedFrom) add('printedFrom', tr('打印时间：最近'));
  if (q.createdFrom) add('createdFrom', tr('入库：最近'));
  if (q.colorHues && q.colorHues.length) add('colorHues', tr('颜色筛选'));
  if (q.filamentTypes && q.filamentTypes.length) add('filamentTypes', tr('材质：') + q.filamentTypes.join('/'));
  if (q.minColors > 0) add('minColors', tr('至少 ') + q.minColors + tr(' 色'));
  if (q.colorsCount > 0) add('colorsCount', tr('正好 ') + q.colorsCount + tr(' 色'));
  if (q.sizeMin) add('sizeMin', tr('大于 ') + Math.round(q.sizeMin / 1048576) + ' MB');
  if (q.sizeMax) add('sizeMax', tr('小于 ') + Math.round(q.sizeMax / 1048576) + ' MB');
  if (q.format) add('format', tr('格式：') + String(q.format).toUpperCase());
  if (q.author) add('author', tr('作者：') + q.author);
  return chips.join('');
}

export function syncToolbar() {
  const title = qs('#view-title');
  if (title) title.textContent = viewName();
  const sub = qs('#view-subtitle');
  if (sub) {
    // 回执视图里 state.total 是「智能视图匹配到的模型数」，写成「个模型」会让人以为
    // 回执页在显示模型。这里按当前视图换成对应单位。
    const isReceipts = state.contentMode === 'receipts';
    const isSliced = state.contentMode === 'sliced';
    const special = (state.contentMode === 'duplicates' || state.contentMode === 'variants')
      ? state.specialMeta : null;
    const n = isReceipts ? receiptsCount() : (isSliced ? state.slicedTotal : state.total);
    if (special) {
      sub.textContent = tr('共 ') + special.groups + tr(' 组 · ') + special.files + tr(' 个文件')
        + (hasFilters() ? tr(' · 已筛选') : '');
    } else if (state.contentMode === 'normal' && state.groupByModel) {
      const grouped = buildModelGroups(state.items || [], state.activeGroupMember || {});
      sub.textContent = tr('共 ') + grouped.totalGroups + tr(' 个模型 · ') + grouped.totalFiles + tr(' 个文件')
        + (hasFilters() ? tr(' · 已筛选') : '');
    } else {
      const unit = isReceipts ? tr(' 条回执') : (isSliced ? tr(' 个切片') : tr(' 个模型'));
      sub.textContent = tr('共 ') + n + unit + (hasFilters() ? tr(' · 已筛选') : '');
    }
  }

  const isSlicedMode = state.contentMode === 'sliced';
  const isReceiptsMode = state.contentMode === 'receipts';
  const quickLabel = qs('#btn-quick-add span');
  if (quickLabel) quickLabel.textContent = isSlicedMode ? tr('添加切片目录') : tr('添加目录');
  const scanBtn = qs('#btn-scan');
  if (scanBtn) scanBtn.title = isSlicedMode ? tr('重新扫描切片文件 (F5)') : tr('重新扫描 (F5)');
  const searchInput = qs('#search-input');
  if (searchInput) {
    searchInput.placeholder = isSlicedMode
      ? tr('搜索切片名称、打印机、耗材…')
      : tr('搜索名称、备注、标签、作者…');
  }
  const filterWrap = qs('.filter-wrap');
  if (filterWrap) filterWrap.hidden = isReceiptsMode;
  const sortSelect = qs('#sort-select');
  if (sortSelect && sortSelect.parentElement) sortSelect.parentElement.hidden = isReceiptsMode;
  const sortDirBtn = qs('#btn-sort-dir');
  if (sortDirBtn) sortDirBtn.hidden = isReceiptsMode;
  const viewSwitch = qs('#view-switch');
  if (viewSwitch) viewSwitch.hidden = state.contentMode !== 'normal';
  const sizeWrap = qs('.size-slider-wrap');
  if (sizeWrap) sizeWrap.hidden = isReceiptsMode;
  qsa('#sort-select [data-sliced-sort]').forEach((o) => { o.hidden = !isSlicedMode; });
  qsa('#sort-select [data-model-sort]').forEach((o) => { o.hidden = isSlicedMode; });
  const selAllBtn = qs('#btn-select-all');
  if (selAllBtn) selAllBtn.hidden = isSlicedMode || isReceiptsMode;

  const chips = qs('#filter-chips');
  if (chips) chips.innerHTML = isReceiptsMode ? '' : filterChipsHtml();
  const clearBtn = qs('#btn-clear-filters');
  if (clearBtn) clearBtn.hidden = isReceiptsMode || !hasFilters();

  // 高级筛选：徽标数字 = 除关键词外的生效条件数。面板开着时若条件被别处改动
  //（侧栏分类、chip 删除），且用户焦点不在面板里，就重渲染面板让控件跟上。
  const countEl = qs('#filter-count');
  if (countEl) {
    const n = activeConditionCount();
    countEl.textContent = String(n);
    countEl.hidden = n === 0;
  }
  if (filterPanelOpen) {
    const panel = qs('#filter-panel');
    if (panel && !panel.contains(document.activeElement)) panel.innerHTML = filterPanelHtml();
  }

  const sort = qs('#sort-select');
  if (sort && sort.value !== state.query.sortBy) sort.value = state.query.sortBy;
  const dirBtn = qs('#btn-sort-dir');
  if (dirBtn) {
    dirBtn.title = state.query.sortDir === 'asc' ? tr('当前升序，点击降序') : tr('当前降序，点击升序');
    dirBtn.classList.toggle('is-asc', state.query.sortDir === 'asc');
  }
  const curGroupMode = state.groupByModel ? 'model' : 'file';
  qsa('#view-switch [data-group-mode]').forEach((b) => b.classList.toggle('active', b.dataset.groupMode === curGroupMode));
  const slider = qs('#size-slider');
  if (slider && slider.value !== String(state.cardSize)) slider.value = String(state.cardSize);

  const input = qs('#search-input');
  if (input && document.activeElement !== input) {
    const kw = state.query.keyword || '';
    if (input.value !== kw) input.value = kw;
  }
  const searchClear = qs('#search-clear');
  if (searchClear) searchClear.hidden = !state.query.keyword;
}

const NL_KEYS = ['printedFrom', 'printedTo', 'createdFrom', 'createdTo', 'colorHues', 'filamentTypes',
  'minColors', 'colorsCount', 'sizeMin', 'sizeMax', 'author'];

let nlToken = 0;
async function applyKeyword() {
  const input = qs('#search-input');
  const kw = input ? input.value.trim() : '';
  const prevSigs = NL_KEYS.map((k) => state.query[k]).join('|') + '#' + state.query.keyword;
  if (kw === state.query.keyword && !kw) return;
  // 切片模块没有模型字段，别把「红色 / 已打印」这类自然语言条件带进去。
  if (state.contentMode === 'sliced') {
    if (kw === state.query.keyword) return;
    setState({ query: { ...state.query, keyword: kw } }, 'query');
    syncToolbar();
    emitRefresh('keyword');
    return;
  }
  const cfg = (state.settings && state.settings.search) || {};
  const useNL = cfg.naturalLanguage !== false;

  let parsed = null;
  const token = ++nlToken;
  if (useNL && kw) {
    try { parsed = await api.nlParse(kw); } catch (_) { parsed = null; }
  }
  if (token !== nlToken) return;                   // 输入太快，只认最后一次

  const base = { ...state.query };
  for (const k of NL_KEYS) delete base[k];
  if (parsed && parsed.used) {
    Object.assign(base, parsed.query);
    base.keyword = parsed.leftover || '';
  } else {
    base.keyword = kw;
  }
  const nextSig = NL_KEYS.map((k) => base[k]).join('|') + '#' + base.keyword;
  if (nextSig === prevSigs) return;
  setState({ query: base }, 'query');
  if (input && input.value !== base.keyword) input.value = base.keyword;
  syncToolbar();
  emitRefresh('keyword');
}
function clearFilters() {
  // 切片视图只有搜索词属于它自己；清除时不要顺手把 smart 切回「全部模型」。
  if (state.contentMode === 'sliced') {
    setState({ query: { ...state.query, keyword: '' } }, 'query');
    const input = qs('#search-input');
    if (input) input.value = '';
    syncToolbar();
    emitRefresh('clear');
    return;
  }
  setState({
    query: {
      ...state.query, keyword: '', categoryId: null, tagIds: [], printStatuses: [],
      favoritesOnly: false, ratingMin: 0, folderId: null, drive: null, statuses: [], smart: 'all',
      printedFrom: undefined, printedTo: undefined, createdFrom: undefined, createdTo: undefined,
      colorHues: [], filamentTypes: [], minColors: 0, colorsCount: 0,
      sizeMin: undefined, sizeMax: undefined, author: undefined, format: undefined,
    },
  }, 'query');
  const input = qs('#search-input');
  if (input) input.value = '';
  syncToolbar();
  emitRefresh('clear');
}

async function showImgSearch() {
  let filePath;
  try { filePath = await api.imgPickFile(); } catch (_) { return; }
  if (!filePath) return;
  emitToast('info', tr('正在比对缩略图…'));
  let r;
  try { r = await api.imgFindSimilar({ filePath, limit: 24 }); } catch (_) { return; }
  const items = (Array.isArray(r && r.items) ? r.items : []);
  if (!items.length) { emitToast('info', tr('没有找到相似的模型（缩略图差异较大）')); return; }
  const cards = items.map((x) =>
    '<button type="button" class="img-sim-card" data-img-sim="' + escapeHtml(x.id) + '">' +
      '<img src="shelf://thumbs/' + encodeURIComponent(x.thumbnail || '') + '" alt="">' +
      '<span class="img-sim-name">' + escapeHtml(x.title || x.fileName) + '</span>' +
      '<span class="img-sim-score">' + Math.round((x.score || 0) * 100) + '% ' + tr('相似') + '</span>' +
    '</button>').join('');
  customDialog({
    title: tr('以图搜图'),
    body: '<div class="img-sim-grid">' + cards + '</div><p class="hint">' +
      tr('按缩略图整体相似度排序，只适合找「同一张图/同一模型」；颜色不同、角度差异大时可能找不到。') + '</p>',
    onMount: (modal, close) => {
      modal.querySelectorAll('[data-img-sim]').forEach((b) => {
        b.addEventListener('click', () => {
          close(null);
          Promise.resolve(openDetail(b.dataset.imgSim)).catch(() => {});
        });
      });
    },
  });
}

export function mountToolbar() {
  if (mounted) return;
  mounted = true;
  mountAbort = new AbortController();
  const mo = { signal: mountAbort.signal };

  // G · 以图搜图入口：不改 index.html（DOM 契约只读），在搜索框旁插一个按钮
  const searchBox = qs('#global-search');
  if (searchBox && !qs('#btn-img-search') && searchBox.parentNode) {
    const b = document.createElement('button');
    b.id = 'btn-img-search';
    b.type = 'button';
    b.className = 'icon-btn';
    b.title = tr('以图搜图：选一张图片，找缩略图相似的模型');
    b.setAttribute('aria-label', b.title);
    b.innerHTML = icon('i-image');
    b.addEventListener('click', () => { showImgSearch().catch(() => {}); }, mo);
    searchBox.parentNode.insertBefore(b, searchBox);
  }

  const input = qs('#search-input');
  if (input) {
    const debounced = debounce(applyKeyword, 180);
    input.addEventListener('input', () => {
      const c = qs('#search-clear');
      if (c) c.hidden = !input.value;
      debounced();
    }, mo);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); applyKeyword(); }
    }, mo);
  }
  const sc = qs('#search-clear');
  if (sc) sc.addEventListener('click', () => {
    if (input) { input.value = ''; input.focus(); }
    applyKeyword();
  }, mo);

  const sort = qs('#sort-select');
  if (sort) sort.addEventListener('change', () => {
    setState({ query: { ...state.query, sortBy: sort.value } }, 'query');
    api.settingsUpdate({ ui: { sortBy: sort.value } }).catch(() => {});
    emitRefresh('sort');
  }, mo);

  const dirBtn = qs('#btn-sort-dir');
  if (dirBtn) dirBtn.addEventListener('click', () => {
    const dir = state.query.sortDir === 'asc' ? 'desc' : 'asc';
    setState({ query: { ...state.query, sortDir: dir } }, 'query');
    api.settingsUpdate({ ui: { sortDir: dir } }).catch(() => {});
    syncToolbar();
    emitRefresh('sort');
  }, mo);

  qsa('#view-switch [data-group-mode]').forEach((b) => b.addEventListener('click', () => {
    const next = b.dataset.groupMode === 'model';
    if (!!state.groupByModel === next) return;
    setState({ groupByModel: next }, 'groupmode');
    if (state.settings && state.settings.ui) state.settings.ui.groupByModel = next;
    api.settingsUpdate({ ui: { groupByModel: next } }).catch(() => {});
    syncToolbar();
    emitRefresh('groupmode');
  }, mo));

  const slider = qs('#size-slider');
  if (slider) {
    slider.addEventListener('input', () => {
      const size = clamp(slider.value, 140, 340);
      setState({ cardSize: size }, 'cardSize');
      document.documentElement.style.setProperty('--card-w', size + 'px');
    }, mo);
    slider.addEventListener('change', () => {
      const size = clamp(slider.value, 140, 340);
      if (state.settings && state.settings.ui) state.settings.ui.cardSize = size;
      api.settingsUpdate({ ui: { cardSize: size } }).catch(() => {});
    }, mo);
  }

  const chips = qs('#filter-chips');
  if (chips) chips.addEventListener('click', (e) => {
    const b = e.target && e.target.closest ? e.target.closest('[data-filter]') : null;
    if (!b) return;
    const key = b.dataset.filter || '';
    const q = { ...state.query };
    if (key === 'keyword') q.keyword = '';
    else if (key === 'categoryId') q.categoryId = null;
    else if (key.indexOf('tag:') === 0) q.tagIds = (q.tagIds || []).filter((x) => x !== key.slice(4));
    else if (key.indexOf('status:') === 0) q.printStatuses = (q.printStatuses || []).filter((x) => x !== key.slice(7));
    else if (key === 'favoritesOnly') q.favoritesOnly = false;
    else if (key === 'ratingMin') q.ratingMin = 0;
    else if (key === 'folderId') q.folderId = null;
    else if (key === 'drive') q.drive = null;
    else if (key.indexOf('fileStatus:') === 0) q.statuses = (q.statuses || []).filter((x) => x !== key.slice(11));
    else if (key === 'printedFrom') { q.printedFrom = undefined; q.printedTo = undefined; }
    else if (key === 'createdFrom') { q.createdFrom = undefined; q.createdTo = undefined; }
    else if (key === 'colorHues') q.colorHues = [];
    else if (key === 'filamentTypes') q.filamentTypes = [];
    else if (key === 'minColors') q.minColors = 0;
    else if (key === 'colorsCount') q.colorsCount = 0;
    else if (key === 'sizeMin') q.sizeMin = undefined;
    else if (key === 'sizeMax') q.sizeMax = undefined;
    else if (key === 'format') q.format = undefined;
    else if (key === 'author') q.author = undefined;
    setState({ query: q }, 'query');
    if (key === 'keyword' && input) input.value = '';
    syncToolbar();
    emitRefresh('filter');
  }, mo);

  const clearBtn = qs('#btn-clear-filters');
  if (clearBtn) clearBtn.addEventListener('click', () => window.dispatchEvent(new CustomEvent('shelf:clearfilters')), mo);
  window.addEventListener('shelf:clearfilters', clearFilters, mo);

  // ---------- 高级筛选面板 ----------
  const panel = qs('#filter-panel');
  const toggle = qs('#btn-filter-toggle');
  if (toggle) toggle.addEventListener('click', (e) => {
    e.stopPropagation();
    setFilterPanel(!filterPanelOpen);
  }, mo);
  if (panel) {
    const applyPatch = (patch, reason) => {
      setState({ query: { ...state.query, ...patch } }, 'query');
      syncToolbar();
      emitRefresh(reason || 'filter');
    };
    panel.addEventListener('click', (e) => {
      // 面板内部的点击不参与「点外部关闭」判断：清除筛选会同步重渲染面板，
      // 事件冒泡到 document 时 target 可能已经脱离 DOM，被误判成点了外面。
      e.stopPropagation();
      const t = e.target && e.target.closest ? e.target : null;
      if (!t) return;
      const st = t.closest('[data-print-status]');
      if (st) {
        const s = st.dataset.printStatus;
        const cur = Array.isArray(state.query.printStatuses) ? state.query.printStatuses.slice() : [];
        const i = cur.indexOf(s);
        if (i >= 0) cur.splice(i, 1); else cur.push(s);
        applyPatch({ printStatuses: cur });
        st.classList.toggle('is-on', i < 0);
        st.setAttribute('aria-pressed', i < 0 ? 'true' : 'false');
        return;
      }
      if (t.closest('[data-f-done]')) { setFilterPanel(false, true); return; }
      if (t.closest('[data-f-clear]')) {
        clearFilters();
        if (filterPanelOpen) { const p = qs('#filter-panel'); if (p) p.innerHTML = filterPanelHtml(); }
      }
    }, mo);
    panel.addEventListener('change', (e) => {
      const el = e.target;
      if (!el) return;
      if (el.matches('[data-f-category]')) applyPatch({ categoryId: el.value || null });
      else if (el.matches('[data-f-format]')) applyPatch({ format: el.value || undefined });
      else if (el.matches('[data-f-rating]')) applyPatch({ ratingMin: Number(el.value) || 0 });
      else if (el.matches('[data-f-fav]')) applyPatch({ favoritesOnly: !!el.checked });
    }, mo);
    const applyText = debounce(() => {
      const p = qs('#filter-panel');
      if (!p) return;
      const minEl = p.querySelector('[data-f-size-min]');
      const maxEl = p.querySelector('[data-f-size-max]');
      const authorEl = p.querySelector('[data-f-author]');
      const toBytes = (v) => {
        const n = Number(String(v || '').trim());
        return Number.isFinite(n) && n > 0 ? n * 1048576 : undefined;
      };
      applyPatch({
        sizeMin: minEl ? toBytes(minEl.value) : state.query.sizeMin,
        sizeMax: maxEl ? toBytes(maxEl.value) : state.query.sizeMax,
        author: authorEl ? (authorEl.value.trim() || undefined) : state.query.author,
      });
    }, 400);
    panel.addEventListener('input', (e) => {
      const el = e.target;
      if (!el) return;
      if (el.matches('[data-f-size-min],[data-f-size-max],[data-f-author]')) applyText();
    }, mo);
    // 面板内 Esc：真实按键先在 panel 冒泡到这里（document capture 已挡过一次，双保险）。
    panel.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setFilterPanel(false, true);
      }
    }, mo);
  }
  // 点面板外 / Esc 收起；Esc 后焦点回到触发按钮（计划书 5 · 对话框焦点返回）。
  // Esc 用 capture：app.js 的全局 Esc 分层处理在 bubble 阶段，且部分分支会
  // stopImmediatePropagation；筛选面板是最近打开的一层，必须最先拿到这个按键。
  document.addEventListener('click', (e) => {
    if (!filterPanelOpen) return;
    // 已经脱离文档的节点（面板刚因筛选变化重渲染）不能当作「点了外面」。
    if (!e.target || !e.target.isConnected) return;
    const p = qs('#filter-panel');
    const b = qs('#btn-filter-toggle');
    if (p && b && !p.contains(e.target) && !b.contains(e.target)) setFilterPanel(false);
  }, mo);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && filterPanelOpen) {
      e.preventDefault();
      e.stopImmediatePropagation();
      setFilterPanel(false, true);
    }
  }, { capture: true, signal: mountAbort.signal });

  const selAll = qs('#btn-select-all');
  if (selAll) selAll.addEventListener('click', () => window.dispatchEvent(new CustomEvent('shelf:selectall')), mo);

  // 回执是异步拉回来的：首次进入视图时工具栏先按缓存（0 条）渲染，
  // 数据到位后回执视图会广播一次，这里补刷副标题的「共 N 条回执」。
  window.addEventListener('shelf:receipts-rendered', () => {
    if (state.contentMode === 'receipts') syncToolbar();
  }, mo);
}

/** 与 mountToolbar 对称：解绑搜索/筛选/视图切换等委托 */
export function unmountToolbar() {
  if (!mounted) return;
  mounted = false;
  if (mountAbort) { mountAbort.abort(); mountAbort = null; }
}
