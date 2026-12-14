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
import { flyIn, observeScrollFly, cancelFlyIn, pulse } from '../components/motion.js';
import { flyEnabled } from '../components/size-mosaic.js';
import {
  showQuickPrint, hideQuickPrintSoon, cancelQuickPrintHide,
  quickPrintContains, closeQuickPrint,
} from '../components/quickprint.js';
import { openDeviceHub } from './device-hub.js';
import { resolveBambuSendOpts } from '../components/bambusend.js';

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
let sessionSkipSendConfirm = false;
let sendingJob = false;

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
        '<button type="button" class="q-print" data-sliced-act="send-print" title="' + escapeHtml(tr('发送到打印机开始打印（悬停选择打印机）')) + '">' + icon('i-printer') + '</button>' +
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
 * 渲染切片视图。
 * @param {{enterFromOtherView?:boolean}} opts 44 · 从别的视图切进「切片模型」时播飞入动画
 *        （和模型库另外三个入口保持一致；46 起只看飞入开关，不再要求拼贴主开关打开）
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
  if (opts.enterFromOtherView && flyEnabled(state)) {
    const fly = flyIn(Array.from(content.querySelectorAll('.card')), { container: content });
    if (typeof window !== 'undefined' && window.__printshelfRender) {
      window.__printshelfRender.lastFly = { count: fly.count, total: fly.total };
    }
  }
  if (flyEnabled(state) && state.view === 'grid') {
    observeScrollFly(Array.from(content.querySelectorAll('.card')), content);
  } else {
    cancelFlyIn();
  }
}

function cardId(el) {
  const card = el && el.closest ? el.closest('.sliced-card') : null;
  return card ? card.dataset.id : null;
}

function findSliced(id) {
  return (state.slicedItems || []).find((x) => String(x.id) === String(id)) || null;
}

/** 选盘 + 轻确认 + 发送到指定打印机开始打印 */
async function sendToPrinterFlow({ rec, printer, status, compat, cardEl }) {
  if (sendingJob) {
    emitToast('info', tr('上一个打印任务正在上传，请稍候…'));
    return;
  }
  if (!rec || !printer) return;
  const online = !!(status && status.online);
  const busy = online && (status.state === 'printing' || status.state === 'preparing' || status.state === 'busy');
  const printerName = printer.name || printer.model || printer.ip || tr('打印机');

  let fullRec = rec;
  let plateIndex = 1;
  if (Number(rec.plateCount) > 1) {
    try { fullRec = (await api.slicedGet(rec.id)) || rec; } catch (_) {}
    const plates = Array.isArray(fullRec.plates) && fullRec.plates.length
      ? fullRec.plates
      : Array.from({ length: Number(rec.plateCount) || 1 }, (_, i) => ({ index: i + 1 }));
    const picked = await customDialog({
      title: tr('选择要打印的盘 · ') + printerName,
      width: 520,
      body:
        '<p class="qprint-dlg-sub">' + escapeHtml(rec.title || rec.fileName || '') + '</p>' +
        '<div class="qprint-plates">' +
          plates.map((p, idx) => {
            const pNo = Number(p.index) || (idx + 1);
            const meta = [
              Number(p.weightG) > 0 ? Number(p.weightG).toFixed(1) + ' g' : '',
              fmtDuration(p.predictionSec),
            ].filter(Boolean).join(' · ');
            return '<button type="button" class="qprint-plate-btn" data-pick-plate="' + pNo + '">' +
              '<strong>' + escapeHtml(tr('第 ') + pNo + tr(' 盘')) + '</strong>' +
              '<span>' + escapeHtml(meta || (p.gcodeEntry || '')) + '</span>' +
            '</button>';
          }).join('') +
        '</div>',
      foot: '<button type="button" class="btn btn-ghost" data-plate-cancel>' + escapeHtml(tr('取消')) + '</button>',
      onMount(modal, close) {
        modal.querySelectorAll('[data-pick-plate]').forEach((b) => {
          b.addEventListener('click', () => close(Number(b.dataset.pickPlate) || 1));
        });
        const cancel = modal.querySelector('[data-plate-cancel]');
        if (cancel) cancel.addEventListener('click', () => close(null));
      },
    });
    if (!picked) return;
    plateIndex = picked;
  }

  const needWarn = !online || busy || (compat && compat.level === 'mismatch');
  const warns = [];
  if (!online) warns.push(tr('该打印机当前显示离线，上传可能会失败。'));
  if (busy) warns.push(tr('该打印机当前正在打印中，强行发送可能干扰现有任务。'));
  if (compat && compat.level === 'mismatch' && compat.reason) warns.push(compat.reason);

  let bambuOpts = null;
  if (printer.kind === 'bambu') {
    bambuOpts = await resolveBambuSendOpts({
      fileName: rec.title || rec.fileName || '',
      printer,
      snapshot: status,
      plateIndex,
      warns,
    });
    if (!bambuOpts) return;
  } else if (needWarn || !sessionSkipSendConfirm) {
    const confirmed = await customDialog({
      title: tr('发送到打印机开始打印（BETA）'),
      width: 460,
      body:
        '<div class="qprint-confirm">' +
          '<div class="qprint-confirm-row"><span>' + escapeHtml(tr('切片文件')) + '</span><strong>' + escapeHtml(rec.title || rec.fileName || '') + '</strong></div>' +
          '<div class="qprint-confirm-row"><span>' + escapeHtml(tr('目标设备')) + '</span><strong>' + escapeHtml(printerName) + '</strong></div>' +
          (Number(rec.plateCount) > 1
            ? '<div class="qprint-confirm-row"><span>' + escapeHtml(tr('打印盘号')) + '</span><strong>' + escapeHtml(tr('第 ') + plateIndex + tr(' 盘')) + '</strong></div>'
            : '') +
          (warns.length
            ? '<div class="qprint-confirm-warn">' + warns.map((w) => '<div>' + escapeHtml(w) + '</div>').join('') + '</div>'
            : '<p class="qprint-confirm-tip">' + escapeHtml(tr('上传完成后打印机将立即开始加热并打印，请先确认热床已清空。')) + '</p>') +
          (!needWarn
            ? '<label class="qprint-skip"><input type="checkbox" id="qp-skip-confirm"><span>' + escapeHtml(tr('本次会话直接发送，不再提示')) + '</span></label>'
            : '') +
        '</div>',
      foot:
        '<button type="button" class="btn btn-ghost" data-qp-act="cancel">' + escapeHtml(tr('取消')) + '</button>' +
        '<button type="button" class="btn btn-primary" data-qp-act="send">' + icon('i-printer') + '<span>' + escapeHtml(tr('立即发送并打印')) + '</span></button>',
      onMount(modal, close) {
        modal.querySelector('[data-qp-act="cancel"]').addEventListener('click', () => close(false));
        modal.querySelector('[data-qp-act="send"]').addEventListener('click', () => {
          const cb = modal.querySelector('#qp-skip-confirm');
          if (cb && cb.checked) sessionSkipSendConfirm = true;
          close(true);
        });
      },
    });
    if (!confirmed) return;
  }

  sendingJob = true;
  emitToast('info', tr('正在上传并发送到 ') + printerName + (bambuOpts && bambuOpts.presetName ? ('（' + bambuOpts.presetName + '）') : '') + tr('…'));
  try {
    await api.slicedSendToPrinter({
      slicedId: rec.id,
      printerId: printer.id,
      plateIndex,
      start: true,
      ...(bambuOpts ? {
        useAms: bambuOpts.useAms,
        amsMapping: bambuOpts.amsMapping,
        bedLeveling: bambuOpts.bedLeveling,
        flowCalibration: bambuOpts.flowCalibration,
        timelapse: bambuOpts.timelapse,
      } : {}),
    });
    emitToast('success', tr('已发送到 ') + printerName + tr(' 并开始打印'));
    if (cardEl && cardEl.isConnected) pulse(cardEl, 'ok');
  } catch (e) {
    emitToast('error', (e && e.message) || tr('发送打印任务失败'));
    if (cardEl && cardEl.isConnected) pulse(cardEl, 'error');
  } finally {
    sendingJob = false;
  }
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
    '<button type="button" class="btn btn-ghost" data-sliced-detail-act="open">' + escapeHtml(tr('打开切片文件')) + '</button>' +
    '<button type="button" class="btn btn-primary" data-sliced-detail-act="send-print">' + icon('i-printer') + '<span>' + escapeHtml(tr('发送到打印机')) + '</span></button>';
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
          if (act === 'send-print') {
            showQuickPrint(btn, rec, {
              onPick: (picked) => {
                close(null);
                sendToPrinterFlow({ ...picked, cardEl: null });
              },
              onOpenDevices: () => {
                close(null);
                openDeviceHub();
              },
            });
            return;
          }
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
      if (action === 'send-print') {
        const rec = findSliced(id);
        const cardEl = act.closest('.sliced-card');
        if (rec) {
          showQuickPrint(act, rec, {
            onPick: (picked) => sendToPrinterFlow({ ...picked, cardEl }),
            onOpenDevices: () => openDeviceHub(),
          });
        }
      } else if (action === 'open') await api.slicedOpen(id);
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

function onProgress(e) {
  const p = (e && e.detail) || {};
  const box = qs('#scan-progress');
  const label = qs('#scan-label');
  const bar = qs('#scan-bar');
  const percent = qs('#scan-percent');
  if (!box) return;
  clearTimeout(progressTimer);
  if (state.contentMode !== 'sliced') {
    if (!p.running && !state.scanning) box.hidden = true;
    return;
  }
  if (p.running || p.phase === 'done') {
    box.hidden = false;
    const pct = p.phase === 'done' ? 100 : Math.max(0, Math.min(100, Number(p.percent) || 0));
    if (label) label.textContent = p.message || (p.phase === 'done' ? tr('扫描完成') : tr('正在扫描切片…'));
    if (bar) bar.style.width = pct + '%';
    if (percent) percent.textContent = Math.round(pct) + '%';
  }
  if (!p.running) {
    progressTimer = setTimeout(() => {
      // 切走视图时也要能收起，避免切回「全部模型」后进度条一直挂在顶部
      if (box && !state.scanning) box.hidden = true;
    }, 700);
  }
}

function onMouseOver(e) {
  if (state.contentMode !== 'sliced') return;
  const btn = e.target && e.target.closest ? e.target.closest('[data-sliced-act="send-print"]') : null;
  if (!btn) return;
  const cardEl = btn.closest('.sliced-card');
  const rec = cardEl ? findSliced(cardEl.dataset.id) : null;
  if (!rec) return;
  cancelQuickPrintHide();
  showQuickPrint(btn, rec, {
    onPick: (picked) => sendToPrinterFlow({ ...picked, cardEl }),
    onOpenDevices: () => openDeviceHub(),
  });
}

function onMouseOut(e) {
  if (state.contentMode !== 'sliced') return;
  const btn = e.target && e.target.closest ? e.target.closest('[data-sliced-act="send-print"]') : null;
  if (!btn) return;
  const to = e.relatedTarget;
  if (to && (quickPrintContains(to) || btn.contains(to))) return;
  hideQuickPrintSoon();
}

export function mountSliced() {
  if (mounted) return;
  const content = qs('#content');
  if (!content) return;
  mounted = true;
  mountAbort = new AbortController();
  const { signal } = mountAbort;
  content.addEventListener('click', onClick, { signal });
  content.addEventListener('mouseover', onMouseOver, { signal });
  content.addEventListener('mouseout', onMouseOut, { signal });
  content.addEventListener('keydown', onKeyDown, { signal });
  window.addEventListener('shelf:slicedprogress', onProgress, { signal });
  window.addEventListener('shelf:slicedchanged', () => {
    if (state.contentMode === 'sliced') renderSliced();
  }, { signal });
}

export function unmountSliced() {
  mounted = false;
  closeQuickPrint();
  if (mountAbort) {
    mountAbort.abort();
    mountAbort = null;
  }
  clearTimeout(progressTimer);
  progressTimer = null;
  const box = qs('#scan-progress');
  if (box && state.contentMode === 'sliced') box.hidden = true;
}
