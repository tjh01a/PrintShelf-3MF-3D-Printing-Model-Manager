'use strict';
/**
 * 27 · 切片模型视图
 *
 * 复用“全部模型”的卡片结构、网格/列表、搜索/排序与卡片悬停动作，
 * 但数据来自独立的 sliced.json：不读写 library.json，也不发模型查询 IPC。
 */
import { t as tr } from '../i18n.js';
import { state } from '../state.js';
import { api, emitRefresh, emitToast } from '../api.js';
import { escapeHtml, fmtBytes, fmtRelative, icon, qs } from '../utils.js';
import { confirmDialog, customDialog } from '../components/modal.js';
import { flyIn, cancelFlyIn } from '../components/motion.js';

const SAFE_HEX = /^#[0-9a-f]{3,8}$/i;
const MAX_SWATCHES = 7;

/** 切片软件标识：颜色 + 简化的品牌图形，tooltip 里给完整名称和版本。 */
const SLICER_BRANDS = {
  bambu: {
    name: 'Bambu Studio',
    cls: 'slicer-bambu has-logo',
    mark: '<img class="slicer-logo-img" src="assets/slicers/bambu-studio.png" alt="">',
  },
  snapmaker: {
    name: 'Snapmaker Orca',
    cls: 'slicer-snapmaker has-logo',
    mark: '<img class="slicer-logo-img" src="assets/slicers/snapmaker-orca.svg" alt="">',
  },
  orca: {
    name: 'OrcaSlicer',
    cls: 'slicer-orca has-logo',
    mark: '<img class="slicer-logo-img" src="assets/slicers/orcaslicer.png" alt="">',
  },
  prusa: {
    name: 'PrusaSlicer',
    cls: 'slicer-prusa',
    mark: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 21 19H3L12 3z" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 8v7" stroke="currentColor" stroke-width="2"/></svg>',
  },
  creality: {
    name: 'Creality Print',
    cls: 'slicer-creality',
    mark: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 7.2A7 7 0 1 0 18 17" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/><path d="M9 12h8" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>',
  },
  cura: {
    name: 'UltiMaker Cura',
    cls: 'slicer-cura',
    mark: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 7.2A7 7 0 1 0 18 17" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/><path d="M12 18v3" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  },
  anycubic: {
    name: 'Anycubic Slicer',
    cls: 'slicer-anycubic',
    mark: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 21 19H3L12 3z" fill="none" stroke="currentColor" stroke-width="2"/><path d="M8.5 14.5h7" stroke="currentColor" stroke-width="2"/></svg>',
  },
  elegoo: {
    name: 'Elegoo Slicer',
    cls: 'slicer-elegoo',
    mark: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 5h12M6 12h8M6 19h12" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>',
  },
  ideamaker: {
    name: 'ideaMaker',
    cls: 'slicer-idea',
    mark: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h3v14H7zM14 9h3v10h-3z" fill="currentColor"/></svg>',
  },
  simplify3d: {
    name: 'Simplify3D',
    cls: 'slicer-simplify',
    mark: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17 6H9a3 3 0 0 0 0 6h6a3 3 0 0 1 0 6H7" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>',
  },
  slic3r: {
    name: 'Slic3r',
    cls: 'slicer-slic3r',
    mark: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17 6H9a3 3 0 0 0 0 6h6a3 3 0 0 1 0 6H7" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>',
  },
};

function slicerBrand(rec) {
  const key = String((rec && rec.slicer) || '').toLowerCase();
  if (SLICER_BRANDS[key]) return SLICER_BRANDS[key];
  const name = rec && rec.slicerName;
  if (!name) return null;
  return {
    name,
    cls: 'slicer-generic',
    mark: '<span class="slicer-generic-mark" aria-hidden="true">' +
      escapeHtml(String(name).trim().slice(0, 1).toUpperCase() || 'G') + '</span>',
  };
}

function slicerBadgeHtml(rec) {
  const brand = slicerBrand(rec);
  if (!brand) return '';
  const label = brand.name + (rec.slicerVersion ? ' ' + rec.slicerVersion : '');
  return '<span class="slicer-badge ' + brand.cls + '" title="' + escapeHtml(label) +
    '" aria-label="' + escapeHtml(label) + '">' + brand.mark + '</span>';
}

let mounted = false;
let mountAbort = null;
let progressTimer = null;

function fmtDuration(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return '';
  const h = Math.floor(n / 3600);
  const m = Math.round((n % 3600) / 60);
  if (h > 0) return h + 'h ' + String(m).padStart(2, '0') + 'm';
  return Math.max(1, m) + 'm';
}

function colorsHtml(rec) {
  const colors = (Array.isArray(rec.filamentColors) ? rec.filamentColors : [])
    .filter((c) => SAFE_HEX.test(String(c || '')));
  if (!colors.length) return '';
  const types = Array.isArray(rec.filamentTypes) ? rec.filamentTypes : [];
  const shown = colors.slice(0, MAX_SWATCHES);
  const more = colors.length - shown.length;
  let html = '<div class="card-colors sliced-colors" role="group" aria-label="' + escapeHtml(tr('切片耗材颜色')) + '">';
  for (let i = 0; i < shown.length; i++) {
    const tip = (types[i] ? types[i] + ' · ' : '') + shown[i];
    html += '<span class="card-color" style="background:' + escapeHtml(shown[i]) + '" title="' +
      escapeHtml(tip) + '"></span>';
  }
  if (more) html += '<span class="card-color-more">+' + more + '</span>';
  return html + '</div>';
}

function badgesHtml(rec) {
  const out = [];
  if (rec.status === 'missing') out.push('<span class="badge badge-warn">' + escapeHtml(tr('文件丢失')) + '</span>');
  else if (rec.status === 'error') out.push('<span class="badge badge-warn">' + escapeHtml(tr('解析失败')) + '</span>');
  else out.push('<span class="badge badge-ok">' + escapeHtml(tr('已切片')) + '</span>');
  if (Number(rec.plateCount) > 1) {
    out.push('<span class="badge badge-dup">' + Number(rec.plateCount) + ' ' + escapeHtml(tr('盘')) + '</span>');
  }
  return '<div class="card-badges">' + out.join('') + '</div>';
}

function cardHtml(rec) {
  const id = escapeHtml(rec.id);
  const title = escapeHtml(rec.title || rec.fileName || tr('未命名切片'));
  const src = escapeHtml(rec.thumbnail ? 'shelf://sliced/' + rec.thumbnail : 'assets/placeholder.svg');
  const badge = slicerBadgeHtml(rec);
  const metaBits = [fmtBytes(rec.size), fmtRelative(rec.mtimeMs || rec.createdAt)];
  let sub = '';
  if (rec.status === 'error' || rec.status === 'missing') {
    sub = rec.parseError || (rec.status === 'missing' ? tr('源文件已不在原路径，请重新扫描或移除记录') : tr('无法读取切片信息'));
  } else {
    const n = Number(rec.plateCount) || 1;
    let text = n > 1 ? (n + ' ' + tr('盘')) : tr('单盘');
    if (Number(rec.weightG) > 0) text += ' · ' + Number(rec.weightG).toFixed(2) + ' g';
    const dur = fmtDuration(rec.predictionSec);
    if (dur) text += ' · ' + tr('约 ') + dur;
    sub = text;
  }
  return '<article class="card sliced-card' + (badge ? ' has-slicer' : '') + '" data-id="' + id + '" tabindex="0" role="group" aria-label="' + title + '">' +
    '<div class="card-media">' +
      '<img class="card-img" src="' + src + '" loading="lazy" decoding="async" alt="">' +
      badgesHtml(rec) +
      colorsHtml(rec) +
      '<div class="card-quick">' +
        '<button type="button" data-sliced-act="open" title="' + escapeHtml(tr('打开切片文件')) + '">' + icon('i-play') + '</button>' +
        '<button type="button" data-sliced-act="reveal" title="' + escapeHtml(tr('在文件夹中显示')) + '">' + icon('i-folder-open') + '</button>' +
        '<button type="button" data-sliced-act="remove" class="q-del" title="' + escapeHtml(tr('移除索引（不删除源文件）')) + '">' + icon('i-trash') + '</button>' +
      '</div>' +
    '</div>' +
    '<div class="card-info">' +
      '<div class="card-title" title="' + title + '">' + title + '</div>' +
      '<div class="card-meta"><span class="card-meta-text">' + escapeHtml(metaBits.join(' · ')) + '</span></div>' +
      '<div class="card-sub"><span class="sliced-sub-text">' + escapeHtml(sub) + '</span></div>' +
      badge +
    '</div>' +
  '</article>';
}

/**
 * 切片视图的飞入只看设置开关。
 * 注意：不能直接用 size-mosaic.js 的 mosaicEnabled() —— 它要求 contentMode === 'normal'，
 * 而切片视图的 contentMode 就是 'sliced'，会恒为 false。
 */
function flyInEnabled() {
  const ui = (state.settings && state.settings.ui) || {};
  if (ui.sizeMosaic !== true) return false;
  if (ui.sizeMosaicFly === false) return false;
  if (state.view === 'list') return false;
  return true;
}

/**
 * 渲染切片视图。
 * @param {{enterFromOtherView?:boolean}} opts 44 · 从别的视图切进「切片模型」时播飞入动画
 *        （和模型库另外三个入口保持一致；同样受拼贴主开关 + 飞入子开关控制）
 */
export function renderSliced(opts = {}) {
  const content = qs('#content');
  if (!content) return;
  // 上一批动画（进入动画 / 滚动追加）不能跨视图继续播
  cancelFlyIn();
  if (state.contentMode !== 'sliced') return;
  const items = Array.isArray(state.slicedItems) ? state.slicedItems : [];
  content.className = (state.view === 'list' ? 'content-list' : 'content-grid') + ' sliced-grid';
  if (!items.length) {
    content.replaceChildren();
    return;
  }
  const holder = document.createElement('div');
  holder.innerHTML = items.map(cardHtml).join('');
  const frag = document.createDocumentFragment();
  while (holder.firstChild) frag.appendChild(holder.firstChild);
  content.replaceChildren(frag);
  if (opts.enterFromOtherView && flyInEnabled()) {
    const fly = flyIn(Array.from(content.querySelectorAll('.card')), { container: content });
    if (typeof window !== 'undefined' && window.__printshelfRender) {
      window.__printshelfRender.lastFly = { count: fly.count, total: fly.total };
    }
  }
}

function cardId(el) {
  const card = el && el.closest ? el.closest('.sliced-card') : null;
  return card ? card.dataset.id : null;
}

async function removeRecord(id) {
  const rec = (state.slicedItems || []).find((x) => String(x.id) === String(id));
  if (!rec) return;
  let yes = false;
  try {
    yes = await confirmDialog({
      title: tr('移除切片记录'),
      message: tr('确定从 PrintShelf 移除「') + (rec.title || rec.fileName) + tr('」吗？'),
      detail: tr('只会移除 PrintShelf 里的索引和缩略图，不会删除磁盘上的切片文件，也不会影响打印机里的任务。'),
      confirmText: tr('移除记录'),
      danger: true,
    });
  } catch (_) { return; }
  if (!yes) return;
  try {
    await api.slicedRemove([id]);
    emitToast('success', tr('已移除切片记录'));
    emitRefresh('sliced-remove');
  } catch (_) { /* api 层已统一提示 */ }
}

async function showDetail(id) {
  let rec = null;
  try { rec = await api.slicedGet(id); } catch (_) { /* 已提示 */ }
  if (!rec) return;
  const title = rec.title || rec.fileName || tr('切片详情');
  const thumb = rec.thumbnail ? 'shelf://sliced/' + rec.thumbnail : 'assets/placeholder.svg';
  const slicerText = [rec.slicerName, rec.slicerVersion].filter(Boolean).join(' ');
  const colors = (rec.filamentColors || []).filter((c) => SAFE_HEX.test(String(c || '')))
    .slice(0, 12).map((c) => '<span class="card-color" style="background:' + escapeHtml(c) + '"></span>').join('');
  const rows = (rec.plates || []).map((p) => {
    const gname = p.gcodeEntry || (p.gcodePath ? String(p.gcodePath).split(/[\\/]/).pop() : '—');
    return '<tr>' +
      '<td>' + escapeHtml(String(p.index || '')) + '</td>' +
      '<td title="' + escapeHtml(gname) + '">' + escapeHtml(gname) + '</td>' +
      '<td>' + escapeHtml(p.gcodeSize ? fmtBytes(p.gcodeSize) : '—') + '</td>' +
      '<td>' + escapeHtml(Number(p.weightG) > 0 ? Number(p.weightG).toFixed(2) + ' g' : '—') + '</td>' +
      '<td>' + escapeHtml(fmtDuration(p.predictionSec) || '—') + '</td>' +
    '</tr>';
  }).join('');
  const body = '<div class="sliced-detail">' +
    '<div class="sliced-detail-hero">' +
      '<img src="' + escapeHtml(thumb) + '" alt="">' +
      '<div class="sliced-detail-head">' +
        '<h3>' + escapeHtml(title) + '</h3>' +
        '<p title="' + escapeHtml(rec.path || '') + '">' + escapeHtml(rec.path || '') + '</p>' +
        (colors ? '<div class="card-colors sliced-detail-colors" aria-label="' + escapeHtml(tr('切片耗材颜色')) + '">' + colors + '</div>' : '') +
      '</div>' +
    '</div>' +
    '<div class="sliced-detail-grid">' +
      '<div><span>' + escapeHtml(tr('文件大小')) + '</span><b>' + escapeHtml(fmtBytes(rec.size)) + '</b></div>' +
      '<div><span>' + escapeHtml(tr('切片盘数')) + '</span><b>' + escapeHtml(String(rec.plateCount || 0)) + '</b></div>' +
      '<div><span>' + escapeHtml(tr('耗材预估')) + '</span><b>' + escapeHtml(Number(rec.weightG) > 0 ? Number(rec.weightG).toFixed(2) + ' g' : '—') + '</b></div>' +
      '<div><span>' + escapeHtml(tr('预计时间')) + '</span><b>' + escapeHtml(fmtDuration(rec.predictionSec) || '—') + '</b></div>' +
      '<div><span>' + escapeHtml(tr('适用打印机')) + '</span><b>' + escapeHtml(rec.printerModel || rec.printerModelId || '—') + '</b></div>' +
      '<div><span>' + escapeHtml(tr('切片软件')) + '</span><b>' + escapeHtml(slicerText || '—') + '</b></div>' +
    '</div>' +
    (rec.parseError ? '<p class="sliced-detail-warn">' + escapeHtml(rec.parseError) + '</p>' : '') +
    '<div class="sliced-detail-table-wrap"><table class="sliced-detail-table">' +
      '<thead><tr><th>' + escapeHtml(tr('盘')) + '</th><th>' + escapeHtml(tr('G-code 条目')) + '</th><th>' +
        escapeHtml(tr('大小')) + '</th><th>' + escapeHtml(tr('耗材')) + '</th><th>' + escapeHtml(tr('预计时间')) + '</th></tr></thead>' +
      '<tbody>' + (rows || '<tr><td colspan="5">' + escapeHtml(tr('没有盘信息')) + '</td></tr>') + '</tbody>' +
    '</table></div>' +
  '</div>';
  const foot = '<button type="button" class="btn btn-ghost" data-sliced-detail-act="close">' + escapeHtml(tr('关闭')) + '</button>' +
    '<button type="button" class="btn btn-ghost" data-sliced-detail-act="reveal">' + escapeHtml(tr('在文件夹中显示')) + '</button>' +
    '<button type="button" class="btn btn-primary" data-sliced-detail-act="open">' + escapeHtml(tr('打开切片文件')) + '</button>';
  await customDialog({
    title: tr('切片详情'),
    body,
    foot,
    width: 780,
    onMount(modal, close) {
      modal.querySelectorAll('[data-sliced-detail-act]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const act = btn.dataset.slicedDetailAct;
          if (act === 'close') { close(null); return; }
          try {
            if (act === 'reveal') await api.slicedReveal(rec.id);
            else if (act === 'open') await api.slicedOpen(rec.id);
          } catch (_) { /* 已提示 */ }
        });
      });
    },
  });
}

async function onClick(e) {  const act = e.target && e.target.closest ? e.target.closest('[data-sliced-act]') : null;
  if (act) {
    e.preventDefault();
    e.stopPropagation();
    const id = cardId(act);
    if (!id) return;
    const action = act.dataset.slicedAct;
    try {
      if (action === 'open') await api.slicedOpen(id);
      else if (action === 'reveal') await api.slicedReveal(id);
      else if (action === 'remove') await removeRecord(id);
    } catch (_) { /* api 层已统一提示 */ }
    return;
  }
  // 与“全部模型”一致：单击卡片看详情；打开文件走详情弹窗或悬停按钮。
  const card = e.target && e.target.closest ? e.target.closest('.sliced-card') : null;
  if (card) {
    await showDetail(card.dataset.id);
  }
}

function onKeyDown(e) {
  if (state.contentMode !== 'sliced') return;
  const card = e.target && e.target.closest ? e.target.closest('.sliced-card') : null;
  if (!card) return;
  if (e.target.closest('button, a, input, textarea, select')) return;
  if (e.key === 'Enter') {
    e.preventDefault();
    showDetail(card.dataset.id);
  } else if (e.key === 'Delete' || e.key === 'Backspace') {
    e.preventDefault();
    removeRecord(card.dataset.id);
  }
}

function onProgress(e) {  if (state.contentMode !== 'sliced') return;
  const p = (e && e.detail) || {};
  const box = qs('#scan-progress');
  const label = qs('#scan-label');
  const bar = qs('#scan-bar');
  const percent = qs('#scan-percent');
  if (!box) return;
  clearTimeout(progressTimer);
  if (p.running || p.phase === 'done') {
    box.hidden = false;
    if (label) label.textContent = p.message || tr('正在扫描切片…');
    if (bar) bar.style.width = Math.max(0, Math.min(100, Number(p.percent) || 0)) + '%';
    if (percent) percent.textContent = (Number(p.percent) || 0) + '%';
  }
  if (!p.running) {
    progressTimer = setTimeout(() => {
      if (box && state.contentMode === 'sliced') box.hidden = true;
    }, 700);
  }
}

export function mountSliced() {
  if (mounted) return;
  const content = qs('#content');
  if (!content) return;
  mounted = true;
  mountAbort = new AbortController();
  const { signal } = mountAbort;
  content.addEventListener('click', onClick, { signal });
  content.addEventListener('keydown', onKeyDown, { signal });
  window.addEventListener('shelf:slicedprogress', onProgress, { signal });
  window.addEventListener('shelf:slicedchanged', () => {
    if (state.contentMode === 'sliced') renderSliced();
  }, { signal });
}

export function unmountSliced() {
  mounted = false;
  if (mountAbort) {
    mountAbort.abort();
    mountAbort = null;
  }
  clearTimeout(progressTimer);
  progressTimer = null;
  const box = qs('#scan-progress');
  if (box && state.contentMode === 'sliced') box.hidden = true;
}
