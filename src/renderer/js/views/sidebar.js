'use strict';
import { t as tr } from '../i18n.js';

/** 侧栏：智能视图 / 分类 / 标签 / 我的视图。底部统计块已按用户要求移除。 */
import { state, setState } from '../state.js';
import { api, emitRefresh, emitToast } from '../api.js';
import { escapeHtml, icon, qs } from '../utils.js';
import { promptDialog, selectDialog, confirmDialog, nameColorDialog } from '../components/modal.js';
import { openMenu } from '../components/menu.js';
import { setCategory, addTag as addTagTo, createCategoryWith, createTagWith, pickModelsForCategory } from '../components/assign.js';
import { flyToTarget } from '../components/dropfx.js';
import { openFilaments } from './filaments.js';
import { openDeviceHub } from './device-hub.js';
import { openWorkshop } from './workshop.js';
import { glideNavIndicator } from '../components/motion.js';

// constants.js 为 CommonJS，渲染层不可 import，按冻结值内联
const SMART_VIEWS = [
  { key: 'all',           label: tr('全部模型'),   icon: 'i-grid',      group: 'library' },
  { key: 'favorites',     label: tr('收藏'),       icon: 'i-star',      group: 'library' },
  { key: 'recentOpened',  label: tr('最近打开'),   icon: 'i-clock',     group: 'library' },
  // 27 · 切片模型：独立集合（sliced.json），不是 LibraryService 的 smart 视图。
  // 这里只借侧栏入口和数量，绝不能让 library.query()/smartCounts() 去查它。
  { key: 'sliced',        label: tr('切片模型'),   icon: 'i-slice',     group: 'library' },
  // 精简侧栏：未打印 / 未分类 / 未打标签 / 最近 7 天 / 已评分 五个入口已移除（2026-11-16）。
  // 底层 query 语义仍在（constants.SMART_VIEWS 与 library.query 未动），只是不再占侧栏位置。
  // docs/14：「已完成打印」本质是打印回执 / 成本账本，从 smart 组迁入 cost 组并改名。
  { key: 'printed',       label: tr('打印回执'), icon: 'i-check', group: 'cost' },
  { key: 'duplicates',    label: tr('重复文件'),   icon: 'i-copy',      group: 'quality' },
  { key: 'variants',      label: tr('同款变体'),   icon: 'i-layers',    group: 'quality' },
  { key: 'broken',        label: tr('损坏文件'),   icon: 'i-wrench',    group: 'quality' },
];
/** 非 smart 的模块入口：点击直接触发动作，不改 state.query */
const ACTION_VIEWS = [
  { key: 'devices', label: tr('设备中心'), icon: 'i-printer', group: 'devices', act: 'open-device-hub',
    title: tr('局域网发现、连接打印机与打印监控') },
  { key: 'workshop', label: tr('打印工坊'), icon: 'i-sparkle', group: 'devices', act: 'open-workshop',
    title: tr('耗材卡、3MF 修改参数卡与标准测试件（本地与云端广场）') },
  { key: 'filaments', label: tr('耗材管理'), icon: 'i-box', group: 'cost', act: 'open-filaments',
    title: tr('管理耗材库存（真正拥有的）与耗材库（选购参考）') },
];
const GROUPS = [
  { key: 'devices', label: tr('设备') },
  { key: 'library', label: tr('模型库') },
  { key: 'quality', label: tr('质量检查') },
  { key: 'cost',    label: tr('耗材与成本') },
];
const CATEGORY_COLORS = ['#4f46e5', '#0ea5e9', '#10b981', '#f59e0b', '#ec4899', '#8b5cf6', '#ef4444', '#14b8a6'];
const DEFAULT_TAG_COLORS = ['#4f46e5', '#0ea5e9', '#10b981', '#f59e0b', '#ec4899', '#8b5cf6', '#ef4444', '#64748b'];

// 侧栏是「互斥导航」，不是筛选面板：
// 切换全部模型 / 收藏 / 最近打开 / 切片 / 分类 / 标签时，必须把上一项留下的筛选清干净，
// 否则会出现「全部模型显示 0 个」「全部模型和分类同时高亮」这种状态串味。
const BROWSE_FILTER_KEYS = [
  'keyword', 'categoryId', 'tagIds', 'tagMode', 'printStatuses', 'favoritesOnly', 'ratingMin',
  'folderId', 'drive', 'statuses', 'printedFrom', 'printedTo', 'createdFrom', 'createdTo',
  'colorHues', 'filamentTypes', 'minColors', 'colorsCount', 'sizeMin', 'sizeMax', 'author', 'format',
];
function withoutBrowseFilters(q, keep = []) {
  const next = { ...(q || {}) };
  for (const key of BROWSE_FILTER_KEYS) {
    if (!keep.includes(key)) delete next[key];
  }
  // keyword 是输入框的绑定值，必须是字符串；删成 undefined 会让搜索框显示字面量 "undefined"。
  next.keyword = keep.includes('keyword') ? String(next.keyword || '') : '';
  return next;
}


let mounted = false;
let mountAbort = null;

function sidebarHiddenMap() {
  const ui = (state.settings && state.settings.ui) || {};
  return (ui.sidebarHidden && typeof ui.sidebarHidden === 'object') ? ui.sidebarHidden : {};
}

function renderLibrary() {
  const nav = qs('#nav-library');
  if (!nav) return;
  const counts = state.smartCounts || {};
  const q = state.query || {};
  const hiddenMap = sidebarHiddenMap();
  const inSubApp = !!(state.deviceHubOpen || state.workshopOpen);
  // 分类 / 标签 / 目录 / 盘符 / 独立子应用是侧栏的另一种主选择，选中时不再把「全部模型」也点亮。
  const hasNavFilter = inSubApp || !!(q.categoryId || (q.tagIds && q.tagIds.length) || q.folderId || q.drive);
  let html = '';
  for (const g of GROUPS) {
    if (hiddenMap[g.key]) continue;
    const smarts = SMART_VIEWS.filter((x) => x.group === g.key && (x.key === 'all' || !hiddenMap[x.key]));
    const actions = ACTION_VIEWS.filter((x) => x.group === g.key && !hiddenMap[x.key]);
    if (!smarts.length && !actions.length) continue;   // 空组不渲染（自动补位）
    html += '<div class="nav-sub" data-group="' + g.key + '"><div class="nav-sub-label">' + g.label + '</div>';
    for (const v of smarts) {
      const active = q.smart === v.key && !hasNavFilter ? ' active' : '';
      const n = v.key === 'all'
        ? (counts.all != null ? counts.all : (state.stats && state.stats.total))
        : (v.key === 'sliced'
          ? (state.slicedStats && state.slicedStats.total)
          : (v.key === 'printed'
            ? (state.receiptsCount != null ? state.receiptsCount : counts.printed)
            : counts[v.key]));
      const badge = (n != null && Number(n) > 0) ? '<span class="nav-count">' + Number(n) + '</span>' : '';
      html += '<button class="nav-item' + active + '" data-smart="' + escapeHtml(v.key) + '" title="' + escapeHtml(v.label) + '">' +
        icon(v.icon) + '<span class="nav-label">' + escapeHtml(v.label) + '</span>' + badge + '</button>';
    }
    for (const v of actions) {
      const on = (v.act === 'open-device-hub' && state.deviceHubOpen)
        || (v.act === 'open-workshop' && state.workshopOpen) ? ' active' : '';
      html += '<button class="nav-item' + on + '" data-act="' + escapeHtml(v.act) + '" title="' + escapeHtml(v.title || v.label) + '">' +
        icon(v.icon) + '<span class="nav-label">' + escapeHtml(v.label) + '</span></button>';
    }
    html += '</div>';
  }
  nav.innerHTML = html;
}
function renderCategories() {
  const nav = qs('#nav-categories');
  if (!nav) return;
  const byCat = (state.stats && state.stats.byCategory) || (state.facets && state.facets.byCategory) || {};
  const inSubApp = !!(state.deviceHubOpen || state.workshopOpen);
  // 一次性动效标记：投放成功后让对应分类弹一下（重渲染会丢掉 class，所以借 state 传递）
  const flash = state.flashCategory;
  if (flash) state.flashCategory = null;
  let html = '';
  for (const c of (state.categories || [])) {
    const on = !inSubApp && state.query.categoryId === c.id ? ' active' : '';
    const pop = flash === c.id ? ' just-dropped' : '';
    html += '<button class="nav-item cat-item' + on + pop + '" data-cat="' + escapeHtml(c.id) +
      '" data-context="category" title="' + escapeHtml(c.name) + tr('（可把模型拖到这里）">') +
      '<span class="dot" style="--dot:' + escapeHtml(c.color || '#4f46e5') + '"></span>' +
      '<span class="nav-label">' + escapeHtml(c.name) + '</span>' +
      '<span class="nav-count">' + (byCat[c.id] || 0) + '</span></button>';
  }
  // Steam 式末行：既能点着新建，也是最大的拖放目标
  html += '<button type="button" class="nav-add" data-act="category-new" data-drop="category" ' +
    tr('title="新建分类；也可以把模型直接拖到这一行">') + icon('i-plus') + tr('<span>新建分类</span></button>');
  nav.innerHTML = html;
}
function renderTags() {
  const nav = qs('#nav-tags');
  if (!nav) return;
  const inSubApp = !!(state.deviceHubOpen || state.workshopOpen);
  const sel = inSubApp ? [] : (state.query.tagIds || []);
  let html = '';
  for (const t of (state.tags || [])) {
    const on = sel.includes(t.id) ? ' active' : '';
    html += '<button class="chip tag-chip' + on + '" data-tag="' + escapeHtml(t.id) +
      '" data-context="tag" style="--tag:' + escapeHtml(t.color || '#4f46e5') + '">' +
      escapeHtml(t.name) + '</button>';
  }
  nav.innerHTML = html || tr('<div class="nav-empty">暂无标签</div>');
}
function driveOfPath(p) {
  const m = /^([A-Za-z]:)/.exec(String(p || '').trim());
  return m ? m[1].toUpperCase() : '';
}

function shortFolderLabel(p) {
  const clean = String(p || '').replace(/[\\/]+$/, '');
  if (!clean) return '—';
  if (/^[A-Za-z]:$/.test(clean)) return clean.toUpperCase() + '\\';
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : clean;
}

function renderFolders() {
  const nav = qs('#nav-folders');
  if (!nav) return;
  const folders = Array.isArray(state.folders) ? state.folders.filter((f) => f && f.path) : [];
  if (!folders.length) {
    nav.innerHTML = '<div class="nav-empty">' + escapeHtml(tr('暂无目录，点 + 添加')) + '</div>';
    return;
  }
  const byFolder = (state.stats && state.stats.byFolder) || {};
  const byDrive = (state.stats && state.stats.byDrive) || {};
  const q = state.query || {};
  const groups = new Map();
  for (const f of folders) {
    const drv = driveOfPath(f.path) || tr('其他');
    if (!groups.has(drv)) groups.set(drv, []);
    groups.get(drv).push(f);
  }
  const multiDrive = groups.size > 1;
  const inSubApp = !!(state.deviceHubOpen || state.workshopOpen);
  let html = '';
  for (const [drv, list] of groups.entries()) {
    const drvCount = (byDrive[drv] != null)
      ? byDrive[drv]
      : list.reduce((sum, f) => sum + (byFolder[f.id] || 0), 0);
    const hasDriveHeader = multiDrive && /^[A-Z]:$/.test(drv);
    if (hasDriveHeader) {
      const drvOn = !inSubApp && q.drive && String(q.drive).toUpperCase() === drv ? ' active' : '';
      html += '<button class="nav-item nav-drive-head' + drvOn + '" data-drive="' + escapeHtml(drv) +
        '" title="' + escapeHtml(tr('查看 {d} 盘下全部模型', { d: drv })) + '">' +
        icon('i-folder') +
        '<span class="nav-label">' + escapeHtml(tr('{d} 盘', { d: drv })) + '</span>' +
        '<span class="nav-count">' + drvCount + '</span></button>';
    }
    for (const f of list) {
      const on = !inSubApp && q.folderId === f.id ? ' active' : '';
      const label = shortFolderLabel(f.path);
      const count = byFolder[f.id] || 0;
      html += '<button class="nav-item' + (hasDriveHeader ? ' nav-folder-sub' : '') + on +
        '" data-folder="' + escapeHtml(f.id) + '" data-context="folder" title="' + escapeHtml(f.path) + '">' +
        icon('i-folder-open') +
        '<span class="nav-label">' + escapeHtml(label) + '</span>' +
        '<span class="nav-count">' + count + '</span></button>';
    }
  }
  nav.innerHTML = html;
}
let lastNavSig = '';
/** 侧栏每次刷新都会重建 4 段导航 HTML；数据没变就跳过，纯 UI 刷新尤其受益 */
export function renderSidebar() {
  const q = state.query || {};
  const s = state.stats || {};
  const hiddenMap = sidebarHiddenMap();
  const sig = JSON.stringify([
    state.total, state.smartCounts, state.slicedStats && state.slicedStats.total,
    state.receiptsCount,
    hiddenMap,
    (state.categories || []).map((c) => [c.id, c.name, c.color]),
    (state.tags || []).map((t) => [t.id, t.name, t.color]),
    (state.folders || []).map((f) => [f.id, f.path, f.enabled]),
    s.byCategory || {},
    s.byFolder || {},
    s.byDrive || {},
    q.smart, q.categoryId, q.tagIds, q.folderId, q.drive, !!state.deviceHubOpen, !!state.workshopOpen,
  ]);
  const lib = qs('#nav-library');
  // flashCategory 是一次性动效标记：它强制重渲染，但不写进签名，避免下次平白多刷一轮
  if (sig === lastNavSig && !state.flashCategory && lib && lib.children.length) return;
  const sidebarEl = qs('#sidebar');
  const prevActive = sidebarEl ? sidebarEl.querySelector('.nav-item.active') : null;
  const prevRect = prevActive ? prevActive.getBoundingClientRect() : null;
  lastNavSig = sig;
  renderLibrary();
  renderCategories();
  renderTags();
  renderFolders();
  // 按设置隐藏侧栏独立区块（分类 / 标签 / 目录），文档流自动补位无留白
  if (sidebarEl) {
    for (const secEl of sidebarEl.querySelectorAll('[data-sidebar-sec]')) {
      const k = secEl.getAttribute('data-sidebar-sec');
      secEl.hidden = !!(k && hiddenMap[k]);
    }
  }
  if (sidebarEl && prevRect) {
    const nextActive = sidebarEl.querySelector('.nav-item.active');
    if (nextActive) glideNavIndicator(sidebarEl, prevRect, nextActive);
  }
}

function onClick(e) {
  const t = e.target;
  if (!t || !t.closest) return;
  // docs/14：耗材与成本组里的模块入口（非 smart），直接触发动作
  const act = t.closest('[data-act="open-filaments"]');
  if (act) { openFilaments(); return; }
  const dev = t.closest('[data-act="open-device-hub"]');
  if (dev) { openDeviceHub(); return; }
  const wsBtn = t.closest('[data-act="open-workshop"]');
  if (wsBtn) { openWorkshop(); return; }
  const smart = t.closest('[data-smart]');
  if (smart) {
    const key = smart.dataset.smart;
    // 侧栏导航互斥：进入任何主视图都清掉上一项留下的搜索/分类/标签/状态等条件。
    // 不清理会在「切片 → 全部模型」时把 sliced 留下的 sizeMax=0、printedFrom=null
    // 带进模型查询，表现为全部模型突然变成 0 个。
    const next = withoutBrowseFilters({ ...state.query, smart: key });
    setState({ query: next }, 'query');
    renderSidebar();
    emitRefresh('smart');
    return;
  }
  const cat = t.closest('[data-cat]');
  if (cat) {
    const id = cat.dataset.cat;
    // 点分类 = 退出其它主视图；保留搜索词，但清掉其它筛选，避免分类和「全部模型」同时高亮。
    const next = withoutBrowseFilters({ ...state.query, smart: 'all' }, ['keyword', 'categoryId']);
    next.categoryId = state.query.categoryId === id ? null : id;
    setState({ query: next }, 'query');
    renderSidebar();
    emitRefresh('category');
    return;
  }
  const tag = t.closest('[data-tag]');
  if (tag) {
    const id = tag.dataset.tag;
    const ids = state.query.tagIds || [];
    const next = withoutBrowseFilters({ ...state.query, smart: 'all' }, ['keyword', 'tagIds']);
    next.tagIds = ids.includes(id) ? ids.filter((x) => x !== id) : ids.concat(id);
    setState({ query: next }, 'query');
    renderSidebar();
    emitRefresh('tag');
    return;
  }
  const drvEl = t.closest('[data-drive]');
  if (drvEl) {
    const drv = drvEl.dataset.drive;
    const next = withoutBrowseFilters({ ...state.query, smart: 'all' }, ['keyword', 'drive']);
    next.drive = (state.query.drive && String(state.query.drive).toUpperCase() === drv.toUpperCase()) ? null : drv;
    setState({ query: next }, 'query');
    renderSidebar();
    emitRefresh('folder');
    return;
  }
  const fld = t.closest('[data-folder]');
  if (fld) {
    const id = fld.dataset.folder;
    const next = withoutBrowseFilters({ ...state.query, smart: 'all' }, ['keyword', 'folderId']);
    next.folderId = state.query.folderId === id ? null : id;
    setState({ query: next }, 'query');
    renderSidebar();
    emitRefresh('folder');
    return;
  }
  if (t.closest('#btn-category-add') || t.closest('[data-act="category-new"]')) { addCategory(); return; }
  if (t.closest('#btn-tag-add')) { addTag(); return; }
  if (t.closest('#btn-folder-add')) { addFolderFromSidebar(); return; }
}

function onContextMenu(e) {
  const t = e.target;
  if (!t || !t.closest) return;
  const cat = t.closest('[data-cat][data-context="category"]');
  if (cat) {
    e.preventDefault();
    const id = cat.dataset.cat;
    const c = (state.categories || []).find((x) => x.id === id) || { name: '' };
    openMenu(e.clientX, e.clientY, [
      { label: tr('手动添加模型…'), icon: 'i-plus', action: () => pickModelsForCategory(id) },
      { label: tr('重命名'), icon: 'i-edit', action: () => renameCategory(id, c.name) },
      { label: tr('修改颜色'), icon: 'i-sliders', action: () => recolorCategory(id) },
      { divider: true },
      { label: tr('删除分类'), icon: 'i-trash', danger: true, action: () => deleteCategory(id, c.name) },
    ]);
    return;
  }
  const tag = t.closest('[data-tag][data-context="tag"]');
  if (tag) {
    e.preventDefault();
    const id = tag.dataset.tag;
    const g = (state.tags || []).find((x) => x.id === id) || { name: '' };
    openMenu(e.clientX, e.clientY, [
      { label: tr('重命名'), icon: 'i-edit', action: () => renameTag(id, g.name) },
      { label: tr('修改颜色'), icon: 'i-sliders', action: () => recolorTag(id) },
      { divider: true },
      { label: tr('删除标签'), icon: 'i-trash', danger: true, action: () => deleteTag(id, g.name) },
    ]);
    return;
  }
  const fld = t.closest('[data-folder][data-context="folder"]');
  if (fld) {
    e.preventDefault();
    const id = fld.dataset.folder;
    const f = (state.folders || []).find((x) => x.id === id);
    if (!f) return;
    openMenu(e.clientX, e.clientY, [
      { label: tr('重新扫描此目录'), icon: 'i-refresh', action: () => rescanFolder(id) },
      { divider: true },
      { label: tr('移除目录'), icon: 'i-trash', danger: true, action: () => removeFolderFromSidebar(id, f.path) },
    ]);
    return;
  }
}

export function mountSidebar() {
  if (mounted) return;
  const root = qs('#sidebar');
  if (!root) return;
  mounted = true;
  mountAbort = new AbortController();
  const { signal } = mountAbort;
  root.addEventListener('click', onClick, { signal });
  root.addEventListener('contextmenu', onContextMenu, { signal });
  // 拖拽归类：Steam 库把游戏拖进收藏库的同一套交互
  root.addEventListener('dragover', onDragOver, { signal });
  root.addEventListener('dragleave', onDragLeave, { signal });
  root.addEventListener('drop', onDrop, { signal });
}

/** 与 mountSidebar 对称：解绑侧栏委托并清拖拽高亮 */
export function unmountSidebar() {
  if (!mounted) return;
  mounted = false;
  if (mountAbort) { mountAbort.abort(); mountAbort = null; }
  clearDropZone();
}

// ---------- 拖拽归类：投放目标 = 分类项 / 标签 / 分类·标签标题行的「+」 ----------
// 侧栏「未分类」入口移除后，拖到侧栏取消归类不再可用；
// 需要移回未分类时走右键「添加到分类…」里取消勾选（assign.js 仍支持）。
const DRAG_TYPE = 'application/x-shelf-ids';
let dropZone = null;

function isModelDrag(e) {
  const t = e.dataTransfer && e.dataTransfer.types;
  return !!t && Array.prototype.indexOf.call(t, DRAG_TYPE) >= 0;
}
function resolveZone(node) {
  if (!node || !node.closest) return null;
  return node.closest('[data-cat], [data-tag], [data-drop]');
}
function clearDropZone() {
  if (dropZone) {
    dropZone.classList.remove('drop-target');
    dropZone = null;
  }
}
function readDragIds(e) {
  try {
    const raw = e.dataTransfer.getData(DRAG_TYPE) || e.dataTransfer.getData('text/plain') || '[]';
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter(Boolean) : [];
  } catch (_) { return []; }
}
function onDragOver(e) {
  if (!isModelDrag(e)) return;
  const zone = resolveZone(e.target);
  if (!zone) { clearDropZone(); return; }
  e.preventDefault();
  e.stopPropagation();
  // 必须是 effectAllowed 允许的值。拖动开始时设的是 'copyMove'（只含 copy/move），
  // 这里以前写 'link' —— 不在允许列表里，Chromium 会把本次拖放操作判为 none，
  // 于是高亮正常、drop 却永远不触发（表现为「拖过去松手没反应」）。
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
  if (zone !== dropZone) {
    clearDropZone();
    dropZone = zone;
    zone.classList.add('drop-target');
  }
}
function onDragLeave(e) {
  if (!isModelDrag(e)) return;
  const zone = resolveZone(e.target);
  if (!zone || zone !== dropZone) return;
  if (e.relatedTarget && zone.contains(e.relatedTarget)) return;
  clearDropZone();
}
async function onDrop(e) {
  if (!isModelDrag(e)) return;
  const zone = resolveZone(e.target);
  if (!zone) return;
  e.preventDefault();
  e.stopPropagation();
  clearDropZone();
  const ids = readDragIds(e);
  if (!ids.length) return;
  // 动效起点：拖拽的那张卡片（视图切换后可能已不在，飞入动画就自动跳过）
  let srcCard = null;
  try { srcCard = document.querySelector('.card[data-id="' + (window.CSS && CSS.escape ? CSS.escape(ids[0]) : ids[0]) + '"]'); }
  catch (_) { srcCard = null; }
  try {
    const newKind = zone.dataset.drop;
    if (newKind === 'category') { await createCategoryWith(ids); return; }
    if (newKind === 'tag') { await createTagWith(ids); return; }
    if (zone.dataset.tag) { flyToTarget(srcCard, zone); await addTagTo(ids, zone.dataset.tag); return; }
    const catId = zone.dataset.cat;
    if (catId) {
      flyToTarget(srcCard, zone);        // 缩略图先飞进分类
      state.flashCategory = catId;       // 侧栏重建时让该分类弹一下（一次性标记）
      const r = await setCategory(ids, catId);
      if (!r.ok) state.flashCategory = null;
      return;
    }
  } catch (err) {
    emitToast('error', (err && err.message) || tr('归类失败'));
  }
}

// 写操作后重新拉取分类/标签/视图列表并刷新计数
async function reloadNav(reason = 'nav') {
  try {
    const [cats, tags, views] = await Promise.all([
      api.categories().catch(() => state.categories),
      api.tags().catch(() => state.tags),
      api.views().catch(() => state.views),
    ]);
    setState({ categories: cats || [], tags: tags || [], views: views || [] }, 'nav');
  } catch (_) { /* api 层已统一提示 */ }
  renderSidebar();
  emitRefresh(reason);
}
async function pickColor(title, message) {
  try {
    const r = await selectDialog({
      title, message,
      options: CATEGORY_COLORS.map((c) => ({ value: c, label: c, color: c })),
      mode: 'single', confirmText: tr('确定'),
    });
    if (r == null) return null;
    if (typeof r === 'string') return r;
    return r.value || r.color || null;
  } catch (_) { return null; }
}

async function addCategory() {
  let r = null;
  try {
    r = await nameColorDialog({
      title: tr('新建分类'),
      label: tr('分类名称'),
      placeholder: tr('例如：功能件'),
      colors: CATEGORY_COLORS,
      confirmText: tr('创建'),
    });
  } catch (_) { return; }
  if (!r || !r.value) return;
  const name = r.value;
  api.categoryCreate({ name, color: r.color })
    .then(() => { emitToast('success', tr('已创建分类「') + name + '」'); reloadNav('categories'); })
    .catch(() => {});
}
async function addTag() {
  let r = null;
  try {
    r = await nameColorDialog({
      title: tr('新建标签'),
      label: tr('标签名称'),
      placeholder: tr('例如：高精度'),
      colors: DEFAULT_TAG_COLORS,
      confirmText: tr('创建'),
    });
  } catch (_) { return; }
  if (!r || !r.value) return;
  const name = r.value;
  api.tagCreate({ name, color: r.color })
    .then(() => { emitToast('success', tr('已创建标签「') + name + '」'); reloadNav('tags'); })
    .catch(() => {});
}
async function saveView() {
  let name;
  try { name = await promptDialog({ title: tr('保存视图'), label: tr('视图名称'), placeholder: tr('例如：待打印功能件'), confirmText: tr('保存') }); }
  catch (_) { return; }
  if (!name || !name.trim()) return;
  api.viewSave({ name: name.trim(), query: { ...state.query } })
    .then(() => { emitToast('success', tr('已保存视图')); reloadNav('views'); })
    .catch(() => {});
}

async function renameCategory(id, oldName) {
  let name;
  try { name = await promptDialog({ title: tr('重命名分类'), label: tr('分类名称'), value: oldName, confirmText: tr('保存') }); }
  catch (_) { return; }
  if (name == null || !name.trim()) return;
  api.categoryUpdate(id, { name: name.trim() }).then(() => reloadNav('categories')).catch(() => {});
}
async function recolorCategory(id) {
  const c = await pickColor(tr('修改颜色'), tr('选择新的标识色'));
  if (!c) return;
  api.categoryUpdate(id, { color: c }).then(() => reloadNav('categories')).catch(() => {});
}
async function deleteCategory(id, name) {
  let ok = false;
  try {
    ok = await confirmDialog({
      title: tr('删除分类'), message: tr('确定删除分类「') + name + tr('」吗？'),
      detail: tr('该分类下的模型将改为「未分类」，模型文件不会删除。'),
      items: [name], danger: true, confirmText: tr('删除'),
    });
  } catch (_) { return; }
  if (!ok) return;
  api.categoryDelete(id).then(() => { emitToast('success', tr('已删除分类')); reloadNav('categories'); }).catch(() => {});
}
async function renameTag(id, oldName) {
  let name;
  try { name = await promptDialog({ title: tr('重命名标签'), label: tr('标签名称'), value: oldName, confirmText: tr('保存') }); }
  catch (_) { return; }
  if (name == null || !name.trim()) return;
  api.tagUpdate(id, { name: name.trim() }).then(() => reloadNav('tags')).catch(() => {});
}
async function recolorTag(id) {
  const c = await pickColor(tr('修改颜色'), tr('选择新的标识色'));
  if (!c) return;
  api.tagUpdate(id, { color: c }).then(() => reloadNav('tags')).catch(() => {});
}
async function deleteTag(id, name) {
  let ok = false;
  try {
    ok = await confirmDialog({
      title: tr('删除标签'), message: tr('确定删除标签「') + name + tr('」吗？'),
      detail: tr('该标签会从所有模型上移除，模型文件不会删除。'),
      items: [name], danger: true, confirmText: tr('删除'),
    });
  } catch (_) { return; }
  if (!ok) return;
  api.tagDelete(id).then(() => { emitToast('success', tr('已删除标签')); reloadNav('tags'); }).catch(() => {});
}
async function addFolderFromSidebar() {
  try {
    const dir = await api.pickFolder();
    if (!dir) return;
    await api.folderAdd(dir);
    emitToast('success', tr('已添加目录：') + dir);
    const list = await api.folders().catch(() => state.folders);
    setState({ folders: Array.isArray(list) ? list : [] }, 'folders');
    renderSidebar();
    emitRefresh('folders');
  } catch (e) {
    emitToast('error', (e && e.message) || tr('添加目录失败'));
  }
}

async function rescanFolder(id) {
  try {
    await api.scanStart({ folderIds: [id], force: false });
    emitToast('info', tr('已开始扫描该目录'));
  } catch (e) {
    emitToast('error', (e && e.message) || tr('扫描失败'));
  }
}

async function removeFolderFromSidebar(id, p) {
  const yes = await confirmDialog({
    title: tr('移除监控目录'),
    message: tr('确定移除目录「') + shortFolderLabel(p) + tr('」吗？'),
    detail: tr('不会删除磁盘上的任何模型文件，仅停止索引和监控该目录。'),
    danger: true,
    confirmText: tr('移除'),
  });
  if (!yes) return;
  try {
    await api.folderRemove(id);
    const list = await api.folders().catch(() => []);
    const nextFolders = Array.isArray(list) ? list : [];
    const patch = { folders: nextFolders };
    const nextQ = state.query ? { ...state.query } : null;
    let qChanged = false;
    if (nextQ && nextQ.folderId === id) {
      nextQ.folderId = null;
      qChanged = true;
    }
    if (nextQ && nextQ.drive) {
      const drvUpper = String(nextQ.drive).toUpperCase();
      const stillHasDrive = nextFolders.some((f) => f && driveOfPath(f.path) === drvUpper);
      if (!stillHasDrive) {
        nextQ.drive = null;
        qChanged = true;
      }
    }
    if (qChanged) patch.query = nextQ;
    setState(patch, 'folders');
    renderSidebar();
    emitToast('success', tr('已移除目录'));
    emitRefresh('folders');
  } catch (e) {
    emitToast('error', (e && e.message) || tr('移除失败'));
  }
}

async function deleteView(id, name) {
  let ok = false;
  try {
    ok = await confirmDialog({
      title: tr('删除视图'), message: tr('确定删除视图「') + name + tr('」吗？'),
      items: [name], danger: true, confirmText: tr('删除'),
    });
  } catch (_) { return; }
  if (!ok) return;
  api.viewDelete(id).then(() => { emitToast('success', tr('已删除视图')); reloadNav('views'); }).catch(() => {});
}
