'use strict';
import { t as tr } from '../i18n.js';

/**
 * 切片卡片上「发送到打印机」按钮的悬停二层菜单。
 *
 * 与 components/quickopen.js 共用同一套 body 挂接 + 实时定位 + 自动上翻架构，
 * 避免被 .card-media { overflow: hidden } 裁切。
 */
import { api } from '../api.js';
import { escapeHtml, icon } from '../utils.js';
import { openBambuSendDialog, getActiveBambuPreset, formatBambuPresetSummary } from './bambusend.js';

let pop = null;
let hideTimer = null;
let anchorEl = null;
let currentRec = null;
let currentPick = null;
let currentOpenDevices = null;
let cache = { at: 0, printers: [], snapshots: new Map() };
let loadSeq = 0;

const WIDTH = 296;
const CACHE_TTL = 2500;

function checkCompat(rec, printer) {
  const slicer = String((rec && rec.slicer) || '').toLowerCase();
  const model = String((rec && (rec.printerModel || rec.printerModelId)) || '').toLowerCase();
  const kind = String((printer && (printer.kind || printer.brand)) || '').toLowerCase();
  if (!kind) return { compatible: true, level: 'unknown', reason: '' };
  if (slicer === 'bambu' || /bambu|x1c|p1s|p1p|a1\b|h2d/i.test(model)) {
    if (kind === 'bambu') return { compatible: true, level: 'match', reason: '' };
    return { compatible: false, level: 'mismatch', reason: tr('切片来自拓竹，机型可能不匹配') };
  }
  if (slicer === 'snapmaker' || /snapmaker|u1\b|j1\b/i.test(model)) {
    if (kind === 'snapmaker' || kind === 'moonraker') return { compatible: true, level: 'match', reason: '' };
    return { compatible: false, level: 'mismatch', reason: tr('切片来自快造，机型可能不匹配') };
  }
  return { compatible: true, level: 'unknown', reason: '' };
}

function stateDotClass(st) {
  if (!st || !st.online) return 'is-off';
  if (st.state === 'idle' || st.state === 'finished') return 'is-idle';
  if (st.state === 'printing' || st.state === 'preparing' || st.state === 'busy') return 'is-busy';
  if (st.state === 'paused' || st.state === 'error') return 'is-warn';
  return 'is-off';
}

function stateSummary(p, st) {
  if (!st || !st.online) return tr('离线');
  const bits = [];
  if (st.state === 'printing' && st.job && Number.isFinite(Number(st.job.percent))) {
    bits.push(tr('打印中 ') + Math.round(Number(st.job.percent)) + '%');
  } else {
    bits.push(st.stateText || (st.state === 'idle' ? tr('空闲') : st.state));
  }
  const n = st.temps && st.temps.nozzle && Number.isFinite(Number(st.temps.nozzle.cur))
    ? Math.round(Number(st.temps.nozzle.cur)) : null;
  const b = st.temps && st.temps.bed && Number.isFinite(Number(st.temps.bed.cur))
    ? Math.round(Number(st.temps.bed.cur)) : null;
  if (n != null && b != null) bits.push(n + '° / ' + b + '°');
  else if (p.model) bits.push(p.model);
  return bits.join(' · ');
}

function sortRank(item) {
  const online = !!(item.st && item.st.online);
  const idle = online && (item.st.state === 'idle' || item.st.state === 'finished');
  const match = item.compat.level === 'match';
  const mismatch = item.compat.level === 'mismatch';
  if (idle && !mismatch) return match ? 0 : 1;
  if (online && !mismatch) return 2;
  if (idle && mismatch) return 3;
  if (online && mismatch) return 4;
  return match ? 5 : (mismatch ? 7 : 6);
}

async function fetchPrinters(force = false) {
  const now = Date.now();
  if (!force && cache.at && now - cache.at < CACHE_TTL) return cache;
  let printers = [];
  let snaps = [];
  try {
    const [pList, sList] = await Promise.all([
      api.printersList().catch(() => []),
      api.printersSnapshot().catch(() => []),
    ]);
    printers = Array.isArray(pList) ? pList : [];
    snaps = Array.isArray(sList) ? sList : [];
  } catch (_) { /* 保持空列表 */ }
  const map = new Map();
  for (const s of snaps) if (s && s.id) map.set(s.id, s);
  cache = { at: Date.now(), printers, snapshots: map };
  return cache;
}

function build() {
  const el = document.createElement('div');
  el.className = 'qpop qprint-pop';
  el.setAttribute('role', 'menu');
  document.body.appendChild(el);

  el.addEventListener('mouseenter', cancelQuickPrintHide);
  el.addEventListener('mouseleave', () => hideQuickPrintSoon());
  el.addEventListener('click', (e) => {
    const addBtn = e.target && e.target.closest ? e.target.closest('[data-qp-devices]') : null;
    if (addBtn) {
      e.preventDefault();
      e.stopPropagation();
      const fn = currentOpenDevices;
      closeQuickPrint();
      if (typeof fn === 'function') fn();
      return;
    }
    const presetBtn = e.target && e.target.closest ? e.target.closest('[data-qp-bambu-preset]') : null;
    if (presetBtn) {
      e.preventDefault();
      e.stopPropagation();
      closeQuickPrint();
      void openBambuSendDialog({ manageOnly: true });
      return;
    }
    const btn = e.target && e.target.closest ? e.target.closest('[data-printer-id]') : null;
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    const pid = btn.dataset.printerId;
    const printer = cache.printers.find((p) => String(p.id) === String(pid));
    const st = cache.snapshots.get(pid) || null;
    const compat = checkCompat(currentRec, printer);
    const fn = currentPick;
    const rec = currentRec;
    closeQuickPrint();
    if (typeof fn === 'function' && printer && rec) fn({ printer, status: st, compat, rec });
  });
  return el;
}

function renderList(rec, data) {
  if (!pop) return;
  const plates = Number(rec && rec.plateCount) || 1;
  const subParts = [];
  if (rec && rec.slicerName) subParts.push(rec.slicerName);
  subParts.push(plates > 1 ? (plates + ' ' + tr('盘')) : tr('单盘'));
  if (rec && Number(rec.weightG) > 0) subParts.push(Number(rec.weightG).toFixed(1) + ' g');

  const head = '<div class="qprint-head">' +
    '<strong>' + escapeHtml(tr('一键发送到打印机')) + ' <span class="dh-beta" title="发送打印功能仍在开发完善中">BETA</span></strong>' +
    '<small>' + escapeHtml(subParts.join(' · ')) + '</small>' +
  '</div>';

  const printers = Array.isArray(data && data.printers) ? data.printers : [];
  if (!printers.length) {
    pop.innerHTML = head +
      '<div class="qprint-empty">' +
        '<p>' + escapeHtml(tr('还没有添加局域网打印机')) + '</p>' +
        '<button type="button" class="btn btn-primary btn-sm" data-qp-devices>' +
          icon('i-printer') + '<span>' + escapeHtml(tr('前往设备中心')) + '</span>' +
        '</button>' +
      '</div>';
    return;
  }

  const rows = printers.map((p) => {
    const st = data.snapshots.get(p.id) || null;
    const compat = checkCompat(rec, p);
    return { p, st, compat };
  })
    // 机型差异的直接隐藏：拓竹切片只显示拓竹打印机，快造切片只显示快造打印机
    .filter((item) => item.compat.level !== 'mismatch')
    .sort((a, b) => sortRank(a) - sortRank(b));

  if (!rows.length) {
    pop.innerHTML = head +
      '<div class="qprint-empty">' +
        '<p>' + escapeHtml(tr('没有与该切片匹配的打印机')) + '</p>' +
        '<button type="button" class="btn btn-primary btn-sm" data-qp-devices>' +
          icon('i-printer') + '<span>' + escapeHtml(tr('前往设备中心')) + '</span>' +
        '</button>' +
      '</div>';
    return;
  }

  const itemsHtml = rows.map(({ p, st, compat }) => {
    const dot = stateDotClass(st);
    const online = !!(st && st.online);
    const busy = online && (st.state === 'printing' || st.state === 'preparing' || st.state === 'busy');
    const matchTag = (compat.level === 'match' && online)
      ? '<span class="qprint-tag is-match">' + escapeHtml(tr('匹配')) + '</span>'
      : '';
    const cls = 'qpop-item qprint-item' + (!online ? ' is-offline' : '') + (busy ? ' is-busy' : '');
    return '<button type="button" class="' + cls + '" role="menuitem" data-printer-id="' + escapeHtml(p.id) + '">' +
      '<span class="qprint-led"><i class="qp-dot ' + dot + '"></i></span>' +
      '<span class="qpop-body">' +
        '<strong class="qprint-name">' + escapeHtml(tr('发送到 ') + (p.name || p.model || p.ip || tr('打印机'))) + matchTag + '</strong>' +
        '<small>' + escapeHtml(stateSummary(p, st)) + '</small>' +
      '</span>' +
    '</button>';
  }).join('');

  const hasBambu = rows.some((r) => r.p && r.p.kind === 'bambu');
  const presetFoot = hasBambu
    ? '<div style="padding:6px 8px 4px;border-top:1px solid var(--border);display:flex;align-items:center;justify-content:space-between;gap:6px">' +
        '<small style="font-size:10.5px;color:var(--text-mute);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + escapeHtml('拓竹预设：' + formatBambuPresetSummary(getActiveBambuPreset())) + '</small>' +
        '<button type="button" class="dh-chip-btn" data-qp-bambu-preset>配置预设</button>' +
      '</div>'
    : '';
  pop.innerHTML = head + '<div class="qprint-list">' + itemsHtml + '</div>' + presetFoot;
}

function place() {
  if (!pop || !anchorEl || !anchorEl.isConnected) return;
  const r = anchorEl.getBoundingClientRect();
  const margin = 8;
  let left = r.left + r.width / 2 - WIDTH / 2;
  left = Math.max(margin, Math.min(left, window.innerWidth - WIDTH - margin));
  const below = window.innerHeight - r.bottom;
  const flip = below < 240 && r.top > 240;
  pop.dataset.dir = flip ? 'up' : 'down';
  pop.style.left = Math.round(left) + 'px';
  if (flip) {
    pop.style.top = 'auto';
    pop.style.bottom = Math.round(window.innerHeight - r.top + 8) + 'px';
  } else {
    pop.style.bottom = 'auto';
    pop.style.top = Math.round(r.bottom + 8) + 'px';
  }
}

export function showQuickPrint(anchor, rec, { onPick, onOpenDevices } = {}) {
  cancelQuickPrintHide();
  const sameAnchor = pop && pop.classList.contains('qpop-in') && anchorEl === anchor && currentRec && rec && currentRec.id === rec.id;
  anchorEl = anchor;
  currentRec = rec;
  currentPick = onPick || null;
  currentOpenDevices = onOpenDevices || null;
  if (!pop || !pop.isConnected) pop = build();
  if (sameAnchor) { place(); return; }

  // 先用缓存立刻画出（零延迟），再后台静默刷新一次最新状态
  renderList(rec, cache);
  pop.classList.add('qpop-in');
  place();
  setTimeout(() => { if (anchorEl === anchor) place(); }, 220);

  const seq = ++loadSeq;
  fetchPrinters(false).then((data) => {
    if (seq !== loadSeq || !pop || !pop.classList.contains('qpop-in') || anchorEl !== anchor) return;
    renderList(rec, data);
    place();
  }).catch(() => {});
}

export function hideQuickPrintSoon(delay = 180) {
  cancelQuickPrintHide();
  hideTimer = setTimeout(closeQuickPrint, delay);
}

export function cancelQuickPrintHide() {
  if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
}

export function closeQuickPrint() {
  cancelQuickPrintHide();
  loadSeq++;
  anchorEl = null;
  currentRec = null;
  currentPick = null;
  if (pop) {
    pop.classList.remove('qpop-in');
    const el = pop;
    setTimeout(() => { if (pop === el && !el.classList.contains('qpop-in')) el.remove(); }, 200);
  }
}

export function isQuickPrintOpen() {
  return !!(pop && pop.isConnected && pop.classList.contains('qpop-in'));
}

export function quickPrintContains(node) {
  return !!(pop && node && pop.contains(node));
}

export function invalidateQuickPrintCache() {
  cache.at = 0;
}

export function mountQuickPrint() {
  const onMove = () => { if (isQuickPrintOpen()) closeQuickPrint(); };
  window.addEventListener('scroll', onMove, true);
  window.addEventListener('resize', onMove);
  window.addEventListener('printers:update', invalidateQuickPrintCache);
  document.addEventListener('click', (e) => {
    if (!isQuickPrintOpen()) return;
    if (pop && pop.contains(e.target)) return;
    if (anchorEl && anchorEl.contains(e.target)) return;
    closeQuickPrint();
  }, true);
}
