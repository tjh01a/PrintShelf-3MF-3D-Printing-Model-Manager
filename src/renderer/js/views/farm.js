'use strict';
/**
 * 3D 打印农场工作台（PrintShelf 3D打印农场）
 *
 * 入口：点击左上角 #brand-mode-toggle 在「本地 3MF 模型库」与「3D打印农场」之间一键切换。
 * 模块：
 *   1. 左栏：机群实时监控墙（状态灯、温度、进度、控制、每机待打队列 + 确认清板开打下一盘）
 *   2. 右栏三标签：
 *      - 批量切片工坊：选模型（3MF/STL）+ 份数 + 命名预设 + 独立一盘 / 合并自动拼盘 → 一键无头切片
 *      - 切片成品区：展示切好的 .gcode.3mf，支持多选批量分配给选中的匹配打印机
 *      - 切片预设库：从已切片的 .gcode / .gcode.3mf 提取机器+耗材+工艺参数，自定义命名保存
 */
import { t as tr } from '../i18n.js';
import { api, emitToast } from '../api.js';
import { escapeHtml, icon, fmtBytes, fmtDate } from '../utils.js';
import { confirmDialog, customDialog } from '../components/modal.js';
import { openDevices } from './devices.js';

const esc = (v) => escapeHtml(v == null ? '' : String(v));
const el = (id) => document.getElementById(id);

let appMode = 'library'; // 'library' | 'farm'
let mounted = false;
let activeTab = 'slice'; // 'slice' | 'outputs' | 'presets'

let fleet = [];
let presets = [];
let outputs = [];
let queue = [];
let jobs = [];
let models = [];

let modelKeyword = '';
let modelFormatFilter = 'all'; // 'all' | '3mf' | 'stl'
const pickedModels = new Map();     // modelId -> copies
const pickedOutputs = new Set();    // outputId
const pickedPrinters = new Set();   // printerId
let selectedPresetId = '';
let sliceMode = 'separate';         // 'separate' | 'arrange'

function fmtDuration(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return '--';
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  if (h > 0) return h + 'h ' + m + 'm';
  return Math.max(1, m) + 'm';
}

function stateLabel(st) {
  const m = {
    printing: tr('打印中'),
    idle: tr('空闲待命'),
    paused: tr('已暂停'),
    finished: tr('已完成'),
    offline: tr('离线'),
    error: tr('异常'),
  };
  return m[st] || tr('离线');
}

function brandCls(b) {
  if (b === 'bambu') return 'is-bambu';
  if (b === 'snapmaker') return 'is-snapmaker';
  return 'is-other';
}

function brandText(b) {
  if (b === 'bambu') return '拓竹 Bambu';
  if (b === 'snapmaker') return '快造 Snapmaker';
  if (b === 'orca') return 'OrcaSlicer';
  return tr('通用');
}

function farmThumbSrc(rec) {
  if (!rec || !rec.thumbPath) return '';
  const name = String(rec.thumbPath).split(/[\\/]/).pop();
  return name ? ('shelf://farm/' + encodeURIComponent(name)) : '';
}

function printerBrandOf(p) {
  if (!p) return 'other';
  if (p.brand === 'bambu' || p.type === 'bambu' || /bambu|拓竹/i.test(String(p.name || '') + ' ' + String(p.model || ''))) return 'bambu';
  if (p.brand === 'snapmaker' || p.type === 'snapmaker' || p.type === 'moonraker' || /snapmaker|快造|\bu1\b/i.test(String(p.name || '') + ' ' + String(p.model || ''))) return 'snapmaker';
  return p.brand || 'other';
}

function modelThumbSrc(m) {
  const raw = m && (m.thumbnail || m.thumb || m.thumbRel || m.thumbFile);
  if (!raw) return '';
  if (/^(?:shelf|app|data):/i.test(String(raw))) return String(raw);
  const name = String(raw).split(/[\\/]/).pop();
  return name ? ('shelf://thumbs/' + encodeURIComponent(name)) : '';
}

export function isFarmMode() {
  return appMode === 'farm';
}

function syncBrandToggleDom() {
  const root = document.documentElement;
  const sub = el('brand-subtitle');
  const markUse = document.querySelector('#brand-mode-toggle .brand-mark use');
  const pill = el('brand-mode-pill');
  const btn = el('brand-mode-toggle');
  const ws = el('farm-workspace');
  const isFarm = appMode === 'farm';

  root.dataset.appMode = isFarm ? 'farm' : 'library';
  if (ws) ws.hidden = !isFarm;
  if (sub) sub.textContent = isFarm ? tr('3D打印农场 (Beta)') : tr('本地 3MF 模型库');
  if (markUse) markUse.setAttribute('href', isFarm ? '#i-printer' : '#i-layers');
  if (pill) {
    pill.hidden = !isFarm;
    pill.textContent = tr('返回模型库');
  }
  if (btn) {
    btn.title = isFarm ? tr('点击返回本地 3MF 模型库') : tr('点击切换到 3D 打印农场工作台');
    btn.setAttribute('aria-pressed', isFarm ? 'true' : 'false');
  }
}

export async function setAppMode(mode) {
  const next = mode === 'farm' ? 'farm' : 'library';
  if (appMode === next) return;
  appMode = next;
  syncBrandToggleDom();
  window.dispatchEvent(new CustomEvent('shelf:appmode', { detail: { mode: appMode } }));
  if (next === 'farm') {
    await refreshFarmAll();
  }
}

export function toggleFarmMode() {
  return setAppMode(appMode === 'farm' ? 'library' : 'farm');
}

async function refreshFarmAll() {
  try {
    const [snaps, preList, outList, qList, jobList, mRes] = await Promise.all([
      api.printersSnapshot().catch(() => []),
      api.farmPresets().catch(() => []),
      api.farmOutputs().catch(() => []),
      api.farmQueue().catch(() => []),
      api.farmJobs().catch(() => []),
      api.query({ smart: 'all', includeStl: true, page: 1, pageSize: 300, sortBy: 'mtimeMs', sortDir: 'desc' }).catch(() => ({ items: [] })),
    ]);
    fleet = Array.isArray(snaps) ? snaps : [];
    presets = Array.isArray(preList) ? preList : [];
    outputs = Array.isArray(outList) ? outList : [];
    queue = Array.isArray(qList) ? qList : [];
    jobs = Array.isArray(jobList) ? jobList : [];
    models = Array.isArray(mRes && mRes.items) ? mRes.items : [];
    if (!selectedPresetId && presets.length) selectedPresetId = presets[0].id;
    if (selectedPresetId && !presets.some((p) => p.id === selectedPresetId)) {
      selectedPresetId = presets[0] ? presets[0].id : '';
    }
    renderFarm();
  } catch (e) {
    emitToast('error', (e && e.message) || tr('加载打印农场数据失败'));
  }
}

function renderTopbar() {
  const online = fleet.filter((p) => p.state !== 'offline').length;
  const printing = fleet.filter((p) => p.state === 'printing').length;
  const idle = fleet.filter((p) => p.state === 'idle').length;
  const queued = queue.filter((q) => q.status === 'queued').length;

  return '<div class="farm-topbar">' +
    '<div class="farm-kpis">' +
      '<span class="farm-beta-badge">BETA · ' + esc(tr('测试功能')) + '</span>' +
      '<div class="farm-kpi"><span class="farm-kpi-dot is-cyan"></span><div><div class="farm-kpi-val">' + online + ' / ' + fleet.length + '</div><div class="farm-kpi-lbl">' + esc(tr('在线机群')) + '</div></div></div>' +
      '<div class="farm-kpi"><span class="farm-kpi-dot is-green"></span><div><div class="farm-kpi-val">' + printing + '</div><div class="farm-kpi-lbl">' + esc(tr('正在打印')) + '</div></div></div>' +
      '<div class="farm-kpi"><span class="farm-kpi-dot is-cyan"></span><div><div class="farm-kpi-val">' + idle + '</div><div class="farm-kpi-lbl">' + esc(tr('空闲待命')) + '</div></div></div>' +
      '<div class="farm-kpi"><span class="farm-kpi-dot is-amber"></span><div><div class="farm-kpi-val">' + queued + '</div><div class="farm-kpi-lbl">' + esc(tr('待打队列')) + '</div></div></div>' +
      '<div class="farm-kpi"><span class="farm-kpi-dot is-slate"></span><div><div class="farm-kpi-val">' + outputs.length + '</div><div class="farm-kpi-lbl">' + esc(tr('切片成品')) + '</div></div></div>' +
    '</div>' +
    '<div class="farm-top-actions">' +
      '<button type="button" class="fbtn" data-farm-act="refresh">' + icon('i-refresh') + '<span>' + esc(tr('刷新状态')) + '</span></button>' +
      '<button type="button" class="fbtn" data-farm-act="open-devices">' + icon('i-printer') + '<span>' + esc(tr('管理打印机')) + '</span></button>' +
      '<button type="button" class="fbtn" data-farm-act="back-library">' + icon('i-layers') + '<span>' + esc(tr('返回模型库')) + '</span></button>' +
    '</div>' +
  '</div>';
}

function renderFleetCard(p) {
  const st = p.state || 'offline';
  const brand = printerBrandOf(p);
  const picked = pickedPrinters.has(p.id);
  const jobObj = (p.job && typeof p.job === 'object') ? p.job : null;
  const pct = Math.max(0, Math.min(100, Math.round(Number(jobObj ? jobObj.percent : p.progress) || 0)));
  const jobTitle = (jobObj && jobObj.name) || p.jobName || '';
  const remSec = jobObj && jobObj.remainingMin > 0 ? jobObj.remainingMin * 60 : (p.remainingSec || 0);
  const nozCur = p.temps && p.temps.nozzle ? p.temps.nozzle.cur : p.nozzleTemp;
  const nozTgt = p.temps && p.temps.nozzle ? p.temps.nozzle.target : null;
  const bedCur = p.temps && p.temps.bed ? p.temps.bed.cur : p.bedTemp;
  const bedTgt = p.temps && p.temps.bed ? p.temps.bed.target : null;
  const noz = Number.isFinite(Number(nozCur)) && (st !== 'offline' || Number(nozCur) > 0)
    ? Math.round(Number(nozCur)) + '°' + (Number(nozTgt) > 0 ? '/' + Math.round(Number(nozTgt)) + '°' : '')
    : '--';
  const bed = Number.isFinite(Number(bedCur)) && (st !== 'offline' || Number(bedCur) > 0)
    ? Math.round(Number(bedCur)) + '°' + (Number(bedTgt) > 0 ? '/' + Math.round(Number(bedTgt)) + '°' : '')
    : '--';
  const pQueue = queue.filter((q) => q.printerId === p.id && q.status === 'queued');

  const queueHtml = pQueue.length
    ? '<div class="fleet-queue">' +
        '<div class="fleet-queue-head">' +
          '<span>' + esc(tr('待打队列')) + ' (' + pQueue.length + ')</span>' +
          '<button type="button" class="fbtn fbtn-amber fbtn-sm" data-farm-act="queue-next" data-printer="' + esc(p.id) + '">' +
            icon('i-play') + '<span>' + esc(tr('确认清板 · 开打下一盘')) + '</span>' +
          '</button>' +
        '</div>' +
        pQueue.slice(0, 4).map((q, idx) =>
          '<div class="fleet-queue-item">' +
            '<span>#' + (idx + 1) + ' ' + esc(q.title) + '</span>' +
            '<button type="button" class="fbtn fbtn-sm" data-farm-act="queue-remove" data-qid="' + esc(q.id) + '" title="' + esc(tr('移出队列')) + '">×</button>' +
          '</div>'
        ).join('') +
      '</div>'
    : '';

  const controls = st === 'printing'
    ? '<button type="button" class="fbtn fbtn-sm" data-farm-act="printer-cmd" data-printer="' + esc(p.id) + '" data-cmd="pause">' + icon('i-pause') + '<span>' + esc(tr('暂停')) + '</span></button>' +
      '<button type="button" class="fbtn fbtn-danger fbtn-sm" data-farm-act="printer-cmd" data-printer="' + esc(p.id) + '" data-cmd="stop">' + icon('i-close') + '<span>' + esc(tr('停止')) + '</span></button>'
    : (st === 'paused'
      ? '<button type="button" class="fbtn fbtn-primary fbtn-sm" data-farm-act="printer-cmd" data-printer="' + esc(p.id) + '" data-cmd="resume">' + icon('i-play') + '<span>' + esc(tr('继续')) + '</span></button>' +
        '<button type="button" class="fbtn fbtn-danger fbtn-sm" data-farm-act="printer-cmd" data-printer="' + esc(p.id) + '" data-cmd="stop">' + icon('i-close') + '<span>' + esc(tr('停止')) + '</span></button>'
      : '');

  return '<div class="fleet-card is-' + esc(st) + (picked ? ' is-selected' : '') + '">' +
    '<div class="fleet-head">' +
      '<label class="fleet-pick">' +
        '<input type="checkbox" data-farm-pick-printer="' + esc(p.id) + '"' + (picked ? ' checked' : '') + '>' +
        '<span class="fleet-name">' + esc(p.name || p.id) + '</span>' +
        '<span class="fleet-brand ' + brandCls(brand) + '">' + esc(brandText(brand)) + '</span>' +
      '</label>' +
      '<span class="fleet-state-badge is-' + esc(st) + '">' + esc(stateLabel(st)) + (st === 'printing' ? ' ' + pct + '%' : '') + '</span>' +
    '</div>' +
    '<div class="fleet-metrics">' +
      '<span>' + esc(tr('喷嘴')) + ' ' + esc(noz) + '</span>' +
      '<span>' + esc(tr('热床')) + ' ' + esc(bed) + '</span>' +
      (remSec ? '<span>' + esc(tr('剩余')) + ' ' + esc(fmtDuration(remSec)) + '</span>' : '') +
    '</div>' +
    (jobTitle ? '<div class="fleet-job" title="' + esc(jobTitle) + '">' + esc(jobTitle) + '</div>' : '') +
    (st === 'printing' || st === 'paused'
      ? '<div class="fleet-progress"><i style="width:' + pct + '%"></i></div>' : '') +
    (controls ? '<div class="fleet-actions">' + controls + '</div>' : '') +
    queueHtml +
  '</div>';
}

function renderFleetPane() {
  const body = fleet.length
    ? '<div class="farm-fleet-list">' + fleet.map(renderFleetCard).join('') + '</div>'
    : '<div class="farm-empty">' +
        '<strong>' + esc(tr('尚未添加打印机')) + '</strong>' +
        '<p>' + esc(tr('支持拓竹（Bambu）与快造（Snapmaker）局域网直连或云端同步。')) + '</p>' +
        '<button type="button" class="fbtn fbtn-primary" style="margin-top:10px" data-farm-act="open-devices">' + icon('i-plus') + '<span>' + esc(tr('去添加打印机')) + '</span></button>' +
      '</div>';

  return '<section class="farm-pane">' +
    '<div class="farm-pane-head">' +
      '<div class="farm-pane-title">' + icon('i-printer') + '<span>' + esc(tr('机群实时监控')) + '</span></div>' +
      '<span style="font-size:11.5px;color:var(--farm-muted)">' + esc(tr('已勾选派单目标：')) + pickedPrinters.size + '</span>' +
    '</div>' +
    '<div class="farm-pane-body">' + body + '</div>' +
  '</section>';
}

function filteredModels() {
  const kw = modelKeyword.trim().toLowerCase();
  return models.filter((m) => {
    const fmt = (m.format || ((m.fileName || '').toLowerCase().endsWith('.stl') ? 'stl' : '3mf'));
    if (modelFormatFilter !== 'all' && fmt !== modelFormatFilter) return false;
    if (kw && !(String(m.name || '').toLowerCase().includes(kw) || String(m.fileName || '').toLowerCase().includes(kw))) return false;
    return true;
  });
}

function renderSliceTab() {
  const list = filteredModels();
  const modelHtml = list.length
    ? '<div class="farm-model-list">' + list.slice(0, 120).map((m) => {
        const picked = pickedModels.has(m.id);
        const copies = pickedModels.get(m.id) || 1;
        const fmt = (m.format || ((m.fileName || '').toLowerCase().endsWith('.stl') ? 'stl' : '3mf')).toUpperCase();
        const thumb = modelThumbSrc(m);
        return '<div class="farm-model-item' + (picked ? ' is-picked' : '') + '" data-farm-toggle-model="' + esc(m.id) + '">' +
          (thumb ? '<img class="farm-model-thumb" src="' + esc(thumb) + '" alt="">' : '<div class="farm-model-thumb"></div>') +
          '<div class="farm-model-meta">' +
            '<div class="farm-model-name" title="' + esc(m.name || m.fileName) + '">' + esc(m.name || m.fileName) + '</div>' +
            '<div class="farm-model-sub">' + esc(fmt) + ' · ' + esc(fmtBytes(m.size || 0)) + '</div>' +
          '</div>' +
          (picked
            ? '<div class="farm-copy-ctrl" data-farm-stop="1">' +
                '<button type="button" data-farm-copy="-1" data-mid="' + esc(m.id) + '">−</button>' +
                '<span>×' + copies + '</span>' +
                '<button type="button" data-farm-copy="1" data-mid="' + esc(m.id) + '">+</button>' +
              '</div>'
            : '') +
        '</div>';
      }).join('') + '</div>'
    : '<div class="farm-empty"><strong>' + esc(tr('没有可选模型')) + '</strong>' + esc(tr('请先在模型库添加模型目录，或调整搜索条件。')) + '</div>';

  const presetOpts = presets.length
    ? presets.map((p) =>
        '<option value="' + esc(p.id) + '"' + (p.id === selectedPresetId ? ' selected' : '') + '>' +
          esc(p.name) + ' [' + esc(brandText(p.brand)) + (p.filamentType ? ' · ' + esc(p.filamentType) : '') + ']' +
        '</option>'
      ).join('')
    : '<option value="">' + esc(tr('（暂无预设，请先从 G-code 提取）')) + '</option>';

  const activeJob = jobs.find((j) => j.status === 'running') || jobs[0] || null;
  const jobHtml = activeJob
    ? '<div class="farm-job-panel">' +
        '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px">' +
          '<strong style="font-size:12.5px;color:var(--farm-text-strong)">' +
            esc(activeJob.status === 'running' ? tr('正在无头批量切片…') : tr('最近切片批次')) +
            ' (' + activeJob.done + '/' + activeJob.total + (activeJob.failed ? ' · ' + tr('失败 ') + activeJob.failed : '') + ')' +
          '</strong>' +
          (activeJob.status === 'running'
            ? '<button type="button" class="fbtn fbtn-danger fbtn-sm" data-farm-act="cancel-job" data-job="' + esc(activeJob.id) + '">' + esc(tr('取消批次')) + '</button>'
            : '') +
        '</div>' +
        activeJob.items.map((it) =>
          '<div class="farm-job-item">' +
            '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(it.title) + (it.error ? ' — ' + esc(it.error) : '') + '</span>' +
            '<span class="farm-job-status is-' + esc(it.status) + '">' + esc(
              it.status === 'slicing' ? tr('切片中') :
              it.status === 'done' ? tr('完成') :
              it.status === 'failed' ? tr('失败') :
              it.status === 'cancelled' ? tr('已取消') : tr('排队')
            ) + '</span>' +
          '</div>'
        ).join('') +
      '</div>'
    : '';

  const canRun = pickedModels.size > 0 && !!selectedPresetId && !(activeJob && activeJob.status === 'running');

  return '<div class="farm-slice-layout">' +
    '<div class="farm-toolbar-row">' +
      '<input type="search" class="farm-input" style="flex:1;min-width:160px" id="farm-model-search" placeholder="' + esc(tr('搜索待切模型（支持 3MF / STL）…')) + '" value="' + esc(modelKeyword) + '">' +
      '<select class="farm-select" id="farm-model-fmt">' +
        '<option value="all"' + (modelFormatFilter === 'all' ? ' selected' : '') + '>' + esc(tr('全部格式')) + '</option>' +
        '<option value="3mf"' + (modelFormatFilter === '3mf' ? ' selected' : '') + '>3MF</option>' +
        '<option value="stl"' + (modelFormatFilter === 'stl' ? ' selected' : '') + '>STL</option>' +
      '</select>' +
      '<button type="button" class="fbtn fbtn-sm" data-farm-act="clear-models">' + esc(tr('清空已选')) + ' (' + pickedModels.size + ')</button>' +
    '</div>' +
    modelHtml +
    '<div class="farm-slice-box">' +
      '<div class="farm-toolbar-row">' +
        '<span style="font-size:12px;color:var(--farm-muted);white-space:nowrap">' + esc(tr('切片预设')) + '</span>' +
        '<select class="farm-select" style="flex:1;min-width:200px" id="farm-preset-select">' + presetOpts + '</select>' +
        '<button type="button" class="fbtn fbtn-sm" data-farm-act="import-preset">' + icon('i-plus') + '<span>' + esc(tr('从 G-code 提取预设')) + '</span></button>' +
      '</div>' +
      '<div class="farm-mode-radios">' +
        '<label class="farm-radio' + (sliceMode === 'separate' ? ' is-checked' : '') + '">' +
          '<input type="radio" name="farm-slice-mode" value="separate"' + (sliceMode === 'separate' ? ' checked' : '') + '>' +
          '<span>' + esc(tr('每模型独立一盘（按份数 ×N）')) + '</span>' +
        '</label>' +
        '<label class="farm-radio' + (sliceMode === 'arrange' ? ' is-checked' : '') + '">' +
          '<input type="radio" name="farm-slice-mode" value="arrange"' + (sliceMode === 'arrange' ? ' checked' : '') + '>' +
          '<span>' + esc(tr('合并自动拼盘（一盘多模型）')) + '</span>' +
        '</label>' +
      '</div>' +
      '<div class="farm-toolbar-row" style="justify-content:space-between">' +
        '<span style="font-size:11.5px;color:var(--farm-muted)">' + esc(tr('按预设品牌自动调用拓竹 / 快造无头切片，切完自动存入「切片成品区」。')) + '</span>' +
        '<button type="button" class="fbtn fbtn-primary" data-farm-act="start-slice"' + (canRun ? '' : ' disabled') + '>' +
          icon('i-play') + '<span>' + esc(tr('一键无头批量切片')) + (pickedModels.size ? ' (' + pickedModels.size + ')' : '') + '</span>' +
        '</button>' +
      '</div>' +
    '</div>' +
    jobHtml +
  '</div>';
}

function renderOutputsTab() {
  const canDispatch = pickedOutputs.size > 0 && pickedPrinters.size > 0;
  const head = '<div class="farm-toolbar-row" style="justify-content:space-between">' +
    '<div class="farm-toolbar-row">' +
      '<button type="button" class="fbtn fbtn-sm" data-farm-act="select-all-outputs">' + esc(tr('全选成品')) + '</button>' +
      '<button type="button" class="fbtn fbtn-sm" data-farm-act="clear-outputs">' + esc(tr('取消选择')) + '</button>' +
      '<span style="font-size:12px;color:var(--farm-muted)">' + esc(tr('已选成品：')) + pickedOutputs.size + ' · ' + esc(tr('左侧已选打印机：')) + pickedPrinters.size + '</span>' +
    '</div>' +
    '<button type="button" class="fbtn fbtn-primary" data-farm-act="dispatch-batch"' + (canDispatch ? '' : ' disabled') + '>' +
      icon('i-printer') + '<span>' + esc(tr('批量分配并打印')) + '</span>' +
    '</button>' +
  '</div>';

  if (!outputs.length) {
    return head + '<div class="farm-empty" style="margin-top:14px">' +
      '<strong>' + esc(tr('切片成品区为空')) + '</strong>' +
      esc(tr('先在「批量切片工坊」切好模型，成品会自动保存在这里，随时批量派单给打印机。')) +
    '</div>';
  }

  const cards = outputs.map((o) => {
    const picked = pickedOutputs.has(o.id);
    const thumb = farmThumbSrc(o);
    return '<div class="farm-output-card' + (picked ? ' is-picked' : '') + '">' +
      '<div class="farm-output-media" data-farm-toggle-output="' + esc(o.id) + '">' +
        '<input type="checkbox" class="farm-output-check" data-farm-toggle-output="' + esc(o.id) + '"' + (picked ? ' checked' : '') + '>' +
        (thumb
          ? '<img src="' + esc(thumb) + '" alt="">'
          : '<span style="color:var(--farm-dim);font-size:12px">.gcode.3mf</span>') +
      '</div>' +
      '<div class="farm-output-body">' +
        '<div class="farm-output-title" title="' + esc(o.title) + '">' + esc(o.title) + '</div>' +
        '<div class="farm-output-meta">' +
          '<span class="fleet-brand ' + brandCls(o.brand) + '">' + esc(brandText(o.brand)) + '</span>' +
          '<span>' + esc(o.presetName || '') + '</span>' +
        '</div>' +
        '<div class="farm-output-meta">' +
          (o.weightGrams ? '<span>' + Math.round(o.weightGrams) + 'g</span>' : '') +
          (o.timeSec ? '<span>' + esc(fmtDuration(o.timeSec)) + '</span>' : '') +
          '<span>' + esc(fmtDate(o.createdAt)) + '</span>' +
          (o.dispatchedCount ? '<span style="color:#34d399">' + esc(tr('已派')) + ' ' + o.dispatchedCount + '</span>' : '') +
        '</div>' +
        '<div class="farm-output-actions">' +
          '<button type="button" class="fbtn fbtn-sm" style="flex:1" data-farm-act="dispatch-one" data-oid="' + esc(o.id) + '">' + icon('i-play') + '<span>' + esc(tr('发给选中机')) + '</span></button>' +
          '<button type="button" class="fbtn fbtn-sm" data-farm-act="reveal-output" data-oid="' + esc(o.id) + '" title="' + esc(tr('打开所在文件夹')) + '">' + icon('i-folder-open') + '</button>' +
          '<button type="button" class="fbtn fbtn-danger fbtn-sm" data-farm-act="remove-output" data-oid="' + esc(o.id) + '" title="' + esc(tr('删除成品')) + '">' + icon('i-trash') + '</button>' +
        '</div>' +
      '</div>' +
    '</div>';
  }).join('');

  return head + '<div class="farm-outputs-grid">' + cards + '</div>';
}

function renderPresetsTab() {
  const head = '<div class="farm-toolbar-row" style="justify-content:space-between">' +
    '<span style="font-size:12px;color:var(--farm-muted)">' + esc(tr('提供一个已切片的 .gcode 或 .gcode.3mf 文件，自动提取机器、耗材和工艺参数并自定义命名。')) + '</span>' +
    '<button type="button" class="fbtn fbtn-primary" data-farm-act="import-preset">' + icon('i-plus') + '<span>' + esc(tr('从已切片文件提取预设')) + '</span></button>' +
  '</div>';

  if (!presets.length) {
    return head + '<div class="farm-empty" style="margin-top:14px">' +
      '<strong>' + esc(tr('还没有切片预设')) + '</strong>' +
      esc(tr('点击右上角按钮，选一个你平时用拓竹或快造切好的 .gcode / .gcode.3mf 文件，即可一键提取成可复用的命名预设。')) +
    '</div>';
  }

  const cards = presets.map((p) =>
    '<div class="farm-preset-card">' +
      '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px">' +
        '<strong style="font-size:13.5px;color:var(--farm-text-strong);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(p.name) + '</strong>' +
        '<span class="fleet-brand ' + brandCls(p.brand) + '">' + esc(brandText(p.brand)) + '</span>' +
      '</div>' +
      '<div class="farm-preset-tags">' +
        (p.printerModel ? '<span class="farm-tag">' + esc(p.printerModel) + '</span>' : '') +
        (p.filamentType ? '<span class="farm-tag">' + esc(p.filamentType) + '</span>' : '') +
        (p.layerHeight ? '<span class="farm-tag">' + esc(p.layerHeight) + 'mm</span>' : '') +
        (p.nozzleTemp ? '<span class="farm-tag">' + esc(tr('喷嘴 ')) + esc(p.nozzleTemp) + '°</span>' : '') +
        (p.bedTemp ? '<span class="farm-tag">' + esc(tr('热床 ')) + esc(p.bedTemp) + '°</span>' : '') +
        (p.infillDensity ? '<span class="farm-tag">' + esc(tr('填充 ')) + esc(p.infillDensity) + '</span>' : '') +
      '</div>' +
      (p.note ? '<div style="font-size:11.5px;color:var(--farm-muted)">' + esc(p.note) + '</div>' : '') +
      '<div style="font-size:11px;color:var(--farm-dim)">' + esc(tr('来源：')) + esc(p.sourceFileName || '') + ' · ' + esc(p.paramCount || 0) + ' ' + esc(tr('项参数')) + '</div>' +
      '<div style="display:flex;align-items:center;gap:6px;margin-top:2px">' +
        '<button type="button" class="fbtn fbtn-sm" data-farm-act="use-preset" data-pid="' + esc(p.id) + '">' + esc(tr('用它切片')) + '</button>' +
        '<button type="button" class="fbtn fbtn-sm" data-farm-act="rename-preset" data-pid="' + esc(p.id) + '">' + esc(tr('重命名')) + '</button>' +
        '<button type="button" class="fbtn fbtn-danger fbtn-sm" data-farm-act="remove-preset" data-pid="' + esc(p.id) + '">' + esc(tr('删除')) + '</button>' +
      '</div>' +
    '</div>'
  ).join('');

  return head + '<div class="farm-presets-list">' + cards + '</div>';
}

function renderDeckPane() {
  const body = activeTab === 'outputs'
    ? renderOutputsTab()
    : (activeTab === 'presets' ? renderPresetsTab() : renderSliceTab());

  return '<section class="farm-pane">' +
    '<div class="farm-pane-head">' +
      '<div class="farm-tabs">' +
        '<button type="button" class="farm-tab' + (activeTab === 'slice' ? ' is-active' : '') + '" data-farm-tab="slice">' +
          '<span>' + esc(tr('批量切片工坊')) + '</span>' +
        '</button>' +
        '<button type="button" class="farm-tab' + (activeTab === 'outputs' ? ' is-active' : '') + '" data-farm-tab="outputs">' +
          '<span>' + esc(tr('切片成品区')) + '</span><span class="farm-tab-badge">' + outputs.length + '</span>' +
        '</button>' +
        '<button type="button" class="farm-tab' + (activeTab === 'presets' ? ' is-active' : '') + '" data-farm-tab="presets">' +
          '<span>' + esc(tr('切片预设库')) + '</span><span class="farm-tab-badge">' + presets.length + '</span>' +
        '</button>' +
      '</div>' +
    '</div>' +
    '<div class="farm-pane-body">' + body + '</div>' +
  '</section>';
}

function renderFarm() {
  const ws = el('farm-workspace');
  if (!ws || appMode !== 'farm') return;
  ws.innerHTML = '<div id="farm-topbar-slot">' + renderTopbar() + '</div>' +
    '<div class="farm-grid">' +
      '<div id="farm-fleet-slot" style="display:contents">' + renderFleetPane() + '</div>' +
      '<div id="farm-deck-slot" style="display:contents">' + renderDeckPane() + '</div>' +
    '</div>';
}

/** 高频打印机遥测推送时只更新顶栏 KPI 与左栏机群，绝不打断右栏搜索输入与滚动条 */
function renderFleetOnly() {
  const ws = el('farm-workspace');
  if (!ws || appMode !== 'farm') return;
  const topSlot = el('farm-topbar-slot');
  const fleetSlot = el('farm-fleet-slot');
  if (!topSlot || !fleetSlot) { renderFarm(); return; }
  const prevScroll = (fleetSlot.querySelector('.farm-pane-body') || {}).scrollTop || 0;
  topSlot.innerHTML = renderTopbar();
  fleetSlot.innerHTML = renderFleetPane();
  const body = fleetSlot.querySelector('.farm-pane-body');
  if (body && prevScroll > 0) body.scrollTop = prevScroll;
}

async function handleImportPreset() {
  try {
    const filePath = await api.farmPresetPickFile();
    if (!filePath) return;
    const inspected = await api.farmPresetInspect(filePath);
    if (!inspected || !inspected.ok) {
      emitToast('error', (inspected && inspected.error) || tr('无法从该文件提取切片预设'));
      return;
    }
    const d = inspected.draft;
    const html = '<div style="display:flex;flex-direction:column;gap:10px">' +
      '<div style="font-size:12px;color:var(--text-muted)">' +
        esc(tr('已识别：')) + '<strong>' + esc(d.brandName) + '</strong>' +
        (d.printerModel ? ' · ' + esc(d.printerModel) : '') +
        (d.filamentType ? ' · ' + esc(d.filamentType) : '') +
        (d.layerHeight ? ' · ' + esc(d.layerHeight) + 'mm' : '') +
        (d.nozzleTemp ? ' · ' + esc(d.nozzleTemp) + '°/' + esc(d.bedTemp || '--') + '°' : '') +
        '（' + esc(d.paramCount) + ' ' + esc(tr('项参数')) + '）' +
      '</div>' +
      '<label class="field"><span class="field-label">' + esc(tr('预设名称')) + '</span>' +
        '<input id="farm-preset-name-input" class="input" value="' + esc(d.suggestedName) + '" placeholder="' + esc(tr('例如：拓竹A2L-petg-手办预设')) + '"></label>' +
      '<label class="field"><span class="field-label">' + esc(tr('备注（可选）')) + '</span>' +
        '<input id="farm-preset-note-input" class="input" value="" placeholder="' + esc(tr('用途说明，如：精细手办、免支撑快打')) + '"></label>' +
    '</div>';
    const res = await customDialog({
      title: tr('命名并保存切片预设'),
      bodyHtml: html,
      confirmText: tr('保存预设'),
      onConfirm: (box) => {
        const nameEl = box.querySelector('#farm-preset-name-input');
        const noteEl = box.querySelector('#farm-preset-note-input');
        const name = nameEl ? nameEl.value.trim() : '';
        if (!name) {
          emitToast('warning', tr('请填写预设名称'));
          return false;
        }
        return { name, note: noteEl ? noteEl.value.trim() : '' };
      },
    });
    if (!res) return;
    const saved = await api.farmPresetImport({ filePath, name: res.name, note: res.note });
    if (saved && saved.id) selectedPresetId = saved.id;
    emitToast('success', tr('预设已保存：') + res.name);
    await refreshFarmAll();
  } catch (e) {
    emitToast('error', (e && e.message) || tr('提取预设失败'));
  }
}

async function handleRenamePreset(pid) {
  const p = presets.find((x) => x.id === pid);
  if (!p) return;
  const res = await customDialog({
    title: tr('重命名切片预设'),
    bodyHtml: '<div style="display:flex;flex-direction:column;gap:10px">' +
      '<label class="field"><span class="field-label">' + esc(tr('预设名称')) + '</span>' +
        '<input id="farm-preset-name-input" class="input" value="' + esc(p.name) + '"></label>' +
      '<label class="field"><span class="field-label">' + esc(tr('备注（可选）')) + '</span>' +
        '<input id="farm-preset-note-input" class="input" value="' + esc(p.note || '') + '"></label>' +
    '</div>',
    confirmText: tr('保存'),
    onConfirm: (box) => {
      const name = (box.querySelector('#farm-preset-name-input') || {}).value || '';
      const note = (box.querySelector('#farm-preset-note-input') || {}).value || '';
      if (!name.trim()) return false;
      return { name: name.trim(), note: note.trim() };
    },
  });
  if (!res) return;
  await api.farmPresetRename(pid, res.name, res.note);
  emitToast('success', tr('预设已更新'));
  await refreshFarmAll();
}

async function handleDispatch(outputIds) {
  if (!pickedPrinters.size) {
    emitToast('warning', tr('请先在左侧机群中勾选至少一台目标打印机'));
    return;
  }
  try {
    const r = await api.farmDispatchBatch({
      outputIds,
      printerIds: Array.from(pickedPrinters),
    });
    const parts = [];
    if (r.started && r.started.length) parts.push(tr('已开打 ') + r.started.length + tr(' 盘'));
    if (r.queued && r.queued.length) parts.push(tr('已入队 ') + r.queued.length + tr(' 盘'));
    if (r.skipped && r.skipped.length) parts.push(tr('跳过 ') + r.skipped.length + tr(' 盘（') + (r.skipped[0].reason || '') + '）');
    emitToast(r.skipped && r.skipped.length && !r.started.length && !r.queued.length ? 'warning' : 'success', parts.join(' · ') || tr('派单完成'));
    pickedOutputs.clear();
    await refreshFarmAll();
  } catch (e) {
    emitToast('error', (e && e.message) || tr('批量派单失败'));
  }
}

function bindEvents() {
  const brandBtn = el('brand-mode-toggle');
  if (brandBtn) {
    brandBtn.addEventListener('click', () => { toggleFarmMode(); });
  }

  const ws = el('farm-workspace');
  if (ws) {
    ws.addEventListener('click', async (e) => {
      const stop = e.target.closest('[data-farm-stop]');
      const copyBtn = e.target.closest('[data-farm-copy]');
      if (copyBtn) {
        e.stopPropagation();
        const mid = copyBtn.dataset.mid;
        const delta = Number(copyBtn.dataset.farmCopy) || 0;
        const cur = pickedModels.get(mid) || 1;
        pickedModels.set(mid, Math.max(1, Math.min(20, cur + delta)));
        renderFarm();
        return;
      }
      if (stop) return;

      const tabBtn = e.target.closest('[data-farm-tab]');
      if (tabBtn) {
        activeTab = tabBtn.dataset.farmTab;
        renderFarm();
        return;
      }

      const toggleModel = e.target.closest('[data-farm-toggle-model]');
      if (toggleModel) {
        const mid = toggleModel.dataset.farmToggleModel;
        if (pickedModels.has(mid)) pickedModels.delete(mid);
        else pickedModels.set(mid, 1);
        renderFarm();
        return;
      }

      const toggleOut = e.target.closest('[data-farm-toggle-output]');
      if (toggleOut) {
        const oid = toggleOut.dataset.farmToggleOutput;
        if (pickedOutputs.has(oid)) pickedOutputs.delete(oid);
        else pickedOutputs.add(oid);
        renderFarm();
        return;
      }

      const actBtn = e.target.closest('[data-farm-act]');
      if (!actBtn) return;
      const act = actBtn.dataset.farmAct;
      try {
        if (act === 'refresh') {
          await refreshFarmAll();
        } else if (act === 'back-library') {
          await setAppMode('library');
        } else if (act === 'open-devices') {
          openDevices();
        } else if (act === 'clear-models') {
          pickedModels.clear();
          renderFarm();
        } else if (act === 'import-preset') {
          await handleImportPreset();
        } else if (act === 'use-preset') {
          selectedPresetId = actBtn.dataset.pid || '';
          activeTab = 'slice';
          renderFarm();
        } else if (act === 'rename-preset') {
          await handleRenamePreset(actBtn.dataset.pid);
        } else if (act === 'remove-preset') {
          const ok = await confirmDialog({
            title: tr('删除切片预设'),
            message: tr('确定删除这个切片预设吗？'),
            danger: true, confirmText: tr('删除'),
          });
          if (ok) {
            await api.farmPresetRemove(actBtn.dataset.pid);
            await refreshFarmAll();
          }
        } else if (act === 'start-slice') {
          const copies = {};
          for (const [k, v] of pickedModels.entries()) copies[k] = v;
          await api.farmSliceStart({
            modelIds: Array.from(pickedModels.keys()),
            copies,
            presetId: selectedPresetId,
            mode: sliceMode,
          });
          emitToast('info', tr('已启动无头批量切片任务'));
          await refreshFarmAll();
        } else if (act === 'cancel-job') {
          await api.farmSliceCancel(actBtn.dataset.job);
          emitToast('info', tr('已取消批量切片任务'));
          await refreshFarmAll();
        } else if (act === 'select-all-outputs') {
          for (const o of outputs) pickedOutputs.add(o.id);
          renderFarm();
        } else if (act === 'clear-outputs') {
          pickedOutputs.clear();
          renderFarm();
        } else if (act === 'dispatch-batch') {
          await handleDispatch(Array.from(pickedOutputs));
        } else if (act === 'dispatch-one') {
          await handleDispatch([actBtn.dataset.oid]);
        } else if (act === 'reveal-output') {
          await api.farmOutputReveal(actBtn.dataset.oid);
        } else if (act === 'remove-output') {
          const ok = await confirmDialog({
            title: tr('删除切片成品'),
            message: tr('同时删除磁盘上生成的 .gcode.3mf 文件吗？'),
            danger: true, confirmText: tr('删除'),
          });
          if (ok) {
            await api.farmOutputRemove(actBtn.dataset.oid, { deleteFile: true });
            pickedOutputs.delete(actBtn.dataset.oid);
            await refreshFarmAll();
          }
        } else if (act === 'printer-cmd') {
          await api.printerAction(actBtn.dataset.printer, actBtn.dataset.cmd);
          emitToast('success', tr('指令已发送'));
        } else if (act === 'queue-next') {
          await api.farmQueueNext(actBtn.dataset.printer);
          emitToast('success', tr('已发送下一盘到打印机并开始打印'));
          await refreshFarmAll();
        } else if (act === 'queue-remove') {
          await api.farmQueueRemove(actBtn.dataset.qid);
          await refreshFarmAll();
        }
      } catch (err) {
        emitToast('error', (err && err.message) || tr('操作失败'));
      }
    });

    ws.addEventListener('change', (e) => {
      const t = e.target;
      if (!t) return;
      if (t.dataset.farmPickPrinter) {
        const pid = t.dataset.farmPickPrinter;
        if (t.checked) pickedPrinters.add(pid);
        else pickedPrinters.delete(pid);
        renderFarm();
        return;
      }
      if (t.id === 'farm-preset-select') {
        selectedPresetId = t.value;
        renderFarm();
        return;
      }
      if (t.id === 'farm-model-fmt') {
        modelFormatFilter = t.value;
        renderFarm();
        return;
      }
      if (t.name === 'farm-slice-mode') {
        sliceMode = t.value;
        renderFarm();
      }
    });

    ws.addEventListener('input', (e) => {
      if (e.target && e.target.id === 'farm-model-search') {
        modelKeyword = e.target.value || '';
        const listEl = ws.querySelector('.farm-model-list');
        if (listEl) {
          renderFarm();
          const inp = el('farm-model-search');
          if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
        }
      }
    });
  }

  // 实时订阅打印机推送（节流就地合并快照，只刷左栏机群与 KPI，不打断右栏操作）
  let fleetRenderTimer = null;
  const scheduleFleetRender = () => {
    if (fleetRenderTimer || appMode !== 'farm' || document.hidden) return;
    fleetRenderTimer = setTimeout(() => {
      fleetRenderTimer = null;
      if (appMode === 'farm' && !document.hidden) renderFleetOnly();
    }, 150);
  };
  window.addEventListener('printers:update', (e) => {
    const snap = e && e.detail;
    if (!snap || !snap.id) return;
    const idx = fleet.findIndex((x) => x && x.id === snap.id);
    if (idx >= 0) fleet[idx] = snap;
    else fleet.push(snap);
    scheduleFleetRender();
  });
  window.addEventListener('printers:changed', () => {
    if (appMode === 'farm' && !document.hidden) refreshFarmAll();
  });
  window.addEventListener('shelf:farmevent', () => {
    if (appMode === 'farm') refreshFarmAll();
  });
}

export function mountFarm() {
  if (mounted) return;
  mounted = true;
  syncBrandToggleDom();
  bindEvents();
}
