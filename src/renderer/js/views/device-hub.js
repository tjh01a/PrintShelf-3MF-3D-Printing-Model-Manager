/**
 * 设备中心：局域网扫描、设备列表、单机监控台。
 *
 * 与旧「连接打印机」弹窗并存：旧入口不动，这一页是新的独立侧栏入口。
 * 数据来源：
 *   printersList()      → 已保存的设备配置（含品牌、端口、适配器、凭据）
 *   printersSnapshot()  → 主进程归一化后的实时状态
 *   printersDiscover()  → mDNS + SSDP + HTTP 指纹 + 端口/子网扫描的合并结果
 */

import { api, emitToast } from '../api.js';
import { escapeHtml, icon } from '../utils.js';
import { setState } from '../state.js';
import { confirmDialog } from '../components/modal.js';
import { openBambuAccount } from '../components/bambuaccount.js';
import { openBambuSendDialog, resolveBambuSendOpts } from '../components/bambusend.js';
import { openMenu } from '../components/menu.js';
import { effectiveLevel } from '../components/motion.js';
import { t as tr, localizeTree, onChange as onLangChange } from '../i18n.js';

const DH_I18N_SKIP = '.dh-card-name, .dh-detail-title, .dh-file-name, .dh-macro-name, .dh-obj-name';
let langUnsub = null;

const BETA_TIP = '未经过实机验证，协议基于公开资料/社区实现';

const BRANDS = [
  { id: 'anycubic', label: '纵维立方 Anycubic', beta: true, defaultPort: 18910, protocols: [
    { id: 'anycubic', adapter: 'anycubic', label: '原生局域网（18910 / MQTT 9883）', port: 18910 },
    { id: 'octoprint', adapter: 'octoprint', label: 'OctoPrint 兼容（端口 71，Kobra 2 系列）', port: 71 },
  ] },
  { id: 'creality', label: '创想三维 Creality', beta: true, defaultPort: 7125, protocols: [
    { id: 'moonraker', adapter: 'moonraker', label: 'Moonraker（K1/K2 社区固件，端口 7125）', port: 7125 },
    { id: 'moonraker-4408', adapter: 'moonraker', label: 'Moonraker 备用端口 4408', port: 4408 },
  ] },
  { id: 'bambu', label: '拓竹 Bambu Lab', beta: false, defaultPort: 8883, protocols: [
    { id: 'bambu', adapter: 'bambu', label: '局域网 MQTT over TLS（8883）', port: 8883 },
  ] },
  { id: 'snapmaker', label: '快造 Snapmaker', beta: false, defaultPort: 7125, protocols: [
    { id: 'moonraker', adapter: 'moonraker', label: 'Moonraker（U1 / J1，端口 7125）', port: 7125 },
  ] },
  { id: 'flashforge', label: '闪铸 FlashForge', beta: true, defaultPort: 8898, protocols: [
    { id: 'flashforge', adapter: 'flashforge', label: 'HTTP API（端口 8898，需序列号 + Check Code）', port: 8898 },
  ] },
  { id: 'moonraker', label: 'Klipper / Moonraker', beta: true, defaultPort: 7125, protocols: [
    { id: 'moonraker', adapter: 'moonraker', label: 'Moonraker REST（7125 / 4408 / 4409）', port: 7125 },
  ] },
  { id: 'octoprint', label: 'OctoPrint / 兼容设备', beta: true, defaultPort: 80, protocols: [
    { id: 'octoprint', adapter: 'octoprint', label: 'OctoPrint REST（80 / 71）', port: 80 },
  ] },
];

let hub = null;
let devices = [];
let snapshots = new Map();
let selectedId = null;
let filterMode = 'all';
let scanResults = null;
let scanning = false;
let scanNote = '';
let modal = null;
let brandModal = null;
let pollTimer = null;
let camTimer = null;
let camEpoch = 0;
let camForId = '';
let prevTitle = '';
let prevSub = '';
let camBusy = false;
let camOwner = '';
let camLooping = false;
let camLast = null;
const ffmpegState = { downloading: false, phase: '', percent: 0, message: '' };
const go2rtcState = { downloading: false, phase: '', percent: 0, message: '' };
let camModeText = '';
let activeVideoPc = null;
let activeVideoEl = null;
let activeVideoStreamInfo = null;
let activeVideoEpoch = 0;
let activeVideoForId = '';
let activeVideoTag = 'WebRTC';
let activeVideoRetryTimer = null;
const camFailedStreams = new Map(); // `${id}|${url}` -> 失败冷却截止时间戳(ms)
const CAM_STREAM_FAIL_TTL_MS = 60000;
const NON_IMAGE_STREAM_RE = /(?:\/webrtc(?:[/?#]|$)|\/whep(?:[/?#]|$)|\/whip(?:[/?#]|$)|\.m3u8(?:[?#]|$)|\/hls(?:[/?#]|$)|\/embed(?:[/?#]|$)|iframe|^rtsps?:|\.flv(?:[?#]|$)|\/screen\/)/i;
let camStats = { starts: 0, frames: 0, shown: 0, lastMs: 0 };
let camPaused = false;
let camRotate = 0;
let camMirror = false;
let camFullscreen = false;
let screenFullscreen = false;
let screenReloadNonce = 0;
let libModal = null;
const onboardFiles = new Map();
const chartCache = new Map();
const screenProbeCache = new Map();
const sliderTimers = new Map();
const localSpeed = new Map();
const localFan = new Map();
const localLight = new Map();
// 用户正在拖速度滑块时不要被 3 秒轮询把数值抢回去（否则手感像卡住）
let speedDragging = false;
const unlockedPrinters = new Set();
let lockAnimId = '';

let renamingId = '';

function isPrinterUnlocked(id) {
  return !!id && unlockedPrinters.has(id);
}

function lightIconSvg(on) {
  return `<svg class="dh-light-svg" viewBox="0 0 24 24" fill="${on ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M9 18h6"/>
    <path d="M10 22h4"/>
    <path d="M12 2a7 7 0 0 0-4 12.7c.6.5 1 1.2 1 2V17h6v-.3c0-.8.4-1.5 1-2A7 7 0 0 0 12 2z"/>
  </svg>`;
}

function lockIconSvg() {
  return `<svg class="dh-lock-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path class="dh-lock-shackle" d="M7 11V7a5 5 0 0 1 10 0v4"/>
    <rect x="4" y="11" width="16" height="10" rx="2.5"/>
    <circle cx="12" cy="16" r="1.2" fill="currentColor" stroke="none"/>
  </svg>`;
}

function statusOf(id) {
  return snapshots.get(id) || null;
}

function brandOf(kind) {
  return BRANDS.find((b) => b.id === kind) || { id: kind, label: kind || '未知设备', beta: true };
}

/** 拓竹 spd_lvl 是档位枚举，映射成真实百分比；spd_mag 才是机器自己给的百分比 */
const BAMBU_SPEED_PCT = { 1: 50, 2: 100, 3: 124, 4: 166 };
const BAMBU_LVL_BY_PCT = { 50: '静音', 100: '标准', 124: '运动', 166: '狂暴' };

/**
 * 统一速度百分比口径。
 * 后端已经尽量给 speedPct；旧报文/旧配置只有枚举 speed 时在这里兜住，
 * 否则拓竹「运动档」会被当成 3% 画出来（本次修复的核心 bug）。
 */
function resolveSpeedPct(p, st) {
  if (st && st.speedPct != null && Number(st.speedPct) > 0) return Math.round(Number(st.speedPct));
  if (p && p.kind === 'bambu' && st && st.speed != null) {
    const mapped = BAMBU_SPEED_PCT[Number(st.speed)];
    if (mapped) return mapped;
  }
  if (st && st.speed != null && Number(st.speed) >= 50) return Math.round(Number(st.speed));
  return localSpeed.get(p && p.id) || 100;
}

/** 拓竹只有 4 个离散档位，标签要说人话：运动 124%，而不是光秃秃的数字 */
function bambuSpeedLabel(pct) {
  const name = BAMBU_LVL_BY_PCT[Math.round(Number(pct))];
  return name ? `${name} ${Math.round(Number(pct))}%` : `${Math.round(Number(pct) || 0)}%`;
}
/** 预设按钮旁边那枚「当前值」胶囊：加个前缀，避免和已经高亮的同名按钮看起来重复 */
function bambuSpeedNowText(pct) {
  return '当前 ' + bambuSpeedLabel(pct);
}

function isBeta(p, st) {
  if (st && typeof st.beta === 'boolean') return st.beta;
  return brandOf(p.kind).beta;
}

function betaBadge(p, st) {
  if (!isBeta(p, st)) return '';
  return `<span class="dh-beta" title="${BETA_TIP}">BETA</span>`;
}

function fmtPct(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return Math.max(0, Math.min(100, n)).toFixed(n >= 100 ? 0 : 1) + '%';
}

function fmtTemp(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : '—';
}

function fmtRemain(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 60) return Math.round(n) + ' 秒';
  const m = Math.floor(n / 60);
  if (m < 60) return m + ' 分钟';
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return h + ' 小时' + (mm ? ' ' + mm + ' 分' : '');
}

function stateText(st) {
  if (!st) return '离线';
  if (st.online === false) return '离线';
  const map = {
    idle: '空闲', printing: '打印中', paused: '已暂停', preparing: '准备中', busy: '忙碌',
    finished: '已完成', error: '出错', offline: '离线', connecting: '连接中',
  };
  return st.stateText || map[st.state] || st.state || '未知';
}

function stateClass(st) {
  if (!st || st.online === false) return 'offline';
  if (st.state === 'printing' || st.state === 'preparing') return 'printing';
  if (st.state === 'paused') return 'paused';
  if (st.state === 'error') return 'error';
  if (st.state === 'finished') return 'finished';
  return 'idle';
}

function jobOf(st) {
  return (st && st.job) || null;
}

function progressOf(st) {
  const j = jobOf(st);
  if (!j) return null;
  const n = Number(j.progress != null ? j.progress : j.percent);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : null;
}

/** 各适配器历史字段不完全一致：优先秒，退到分钟。 */
function remainSecOf(st) {
  const j = jobOf(st);
  if (!j) return 0;
  if (Number.isFinite(Number(j.remainSec)) && Number(j.remainSec) > 0) return Number(j.remainSec);
  if (Number.isFinite(Number(j.remainingMin)) && Number(j.remainingMin) > 0) return Number(j.remainingMin) * 60;
  return 0;
}

/** 格式化最新状态副标题，避免打印中长期卡在「等待状态更新」 */
function jobSubText(st, j, online) {
  if (!online) return (st && st.error) || '检查电源、网络和访问码';
  if (j && j.message) return j.message;
  if (st && st.error) return st.error;
  const state = (st && st.state) || 'idle';
  if (state === 'printing' || state === 'preparing' || state === 'paused' || state === 'busy') {
    const parts = [];
    if (j && Number(j.layers) > 0 && Number(j.layer) >= 0) {
      parts.push('第 ' + Math.round(Number(j.layer)) + ' / ' + Math.round(Number(j.layers)) + ' 层');
    }
    if (j && Number(j.elapsedMin) > 0) {
      parts.push('已打印 ' + fmtRemain(Number(j.elapsedMin) * 60));
    }
    if (parts.length) return parts.join(' · ');
    const ts = st && st.updatedAt ? new Date(st.updatedAt) : null;
    if (ts && !Number.isNaN(ts.getTime())) {
      const hh = String(ts.getHours()).padStart(2, '0');
      const mm = String(ts.getMinutes()).padStart(2, '0');
      const ss = String(ts.getSeconds()).padStart(2, '0');
      return '实时同步中 · 更新于 ' + hh + ':' + mm + ':' + ss;
    }
    return '实时同步中';
  }
  if (state === 'finished') return '打印已完成，请确认取件并清理热床';
  return '已就绪，可随时发送切片任务';
}

function capsOf(st, p) {
  const c = (st && st.capabilities) || {};
  const isMoon = !!(p && (p.kind === 'snapmaker' || p.kind === 'creality' || p.kind === 'moonraker' || p.adapter === 'moonraker'));
  const isBambu = !!(p && p.kind === 'bambu');
  return {
    pauseResume: c.pause !== false && c.resume !== false,
    stop: c.stop !== false,
    setTemp: c.temp !== false && c.setTemp !== false,
    sendJob: c.sendJob !== false,
    camera: c.camera !== false,
    setSpeed: c.setSpeed === true || isMoon || isBambu,
    setFan: c.setFan === true || isMoon || isBambu,
    setLight: c.setLight === true || isMoon || isBambu,
    motion: c.motion === true || isMoon,
    zOffset: c.zOffset === true || isMoon,
    emergencyStop: c.emergencyStop === true || isMoon || isBambu,
    onboardFiles: c.onboardFiles === true || isMoon,
    klipperExtras: c.klipperExtras === true || isMoon,
  };
}

function selectedDevice() {
  return devices.find((p) => p.id === selectedId) || null;
}

/** 快照里明确离线的才算「失效」，连接中不算，避免 Wi-Fi 抖一下就误删配置 */
function isOffline(p) {
  if (!p || !p.id) return false;
  const s = statusOf(p.id);
  if (!s) return false;
  return s.online === false || s.state === 'offline' || s.stateText === '离线';
}

function deviceLabel(p) {
  if (!p) return '未知设备';
  const name = String(p.name || p.model || '打印机').trim();
  const ip = String(p.ip || '').trim();
  return name + (ip ? '（' + ip + '）' : (p.id ? '（' + p.id + '）' : ''));
}

function offlineDevices() {
  return devices.filter(isOffline);
}

// ------------------------------------------------------------------ 数据

async function refreshAll() {
  try {
    const [list, snap] = await Promise.all([api.printersList(), api.printersSnapshot()]);
    devices = (list || []).filter((p) => p && p.enabled !== false);
    snapshots = new Map((Array.isArray(snap) ? snap : []).map((s) => [s.id, s]));
    if (!selectedId && devices.length) selectedId = devices[0].id;
    if (selectedId && !devices.some((p) => p.id === selectedId)) selectedId = devices[0] ? devices[0].id : null;
    paint();
  } catch (e) {
    if (hub) {
      hub.innerHTML = `<div class="dh-empty-stage"><h3>读不到设备列表</h3><p>${escapeHtml(e.message || e)}</p></div>`;
    }
  }
}

function isHubVisible() {
  return !!(hub && !hub.hidden && !document.hidden && document.documentElement.dataset.appMode !== 'farm');
}

async function pollStatuses() {
  if (!isHubVisible()) return;
  try {
    const beforeSt = selectedId ? statusOf(selectedId) : null;
    const before = beforeSt ? beforeSt.online : null;
    const beforeState = beforeSt ? beforeSt.state : null;
    const snap = await api.printersSnapshot();
    snapshots = new Map((Array.isArray(snap) ? snap : []).map((s) => [s.id, s]));
    paintCards();
    paintLive();
    // 首次连上 / 掉线 / 状态切换（打印→暂停）时按钮可用状态会变，整块重画一次；其余只更新数字
    const now = statusOf(selectedId) || {};
    if (selectedId && !modal && (before !== now.online || beforeState !== now.state)) paint();
  } catch (_) { /* 轮询失败下一轮再试 */ }
}

function mergeSnapshot(s) {
  if (!s || !s.id) return;
  const before = statusOf(s.id);
  snapshots.set(s.id, s);
  if (!isHubVisible()) return;
  paintCards();
  paintLive();
  // 在线/离线或状态切换需要重画按钮、目标温度占位与“局域网直连/离线”标签；
  // 其余增量只更新数字，避免每 3 秒打断正在输入的温度框。
  if (selectedId === s.id && !modal && (!before || before.online !== s.online || before.state !== s.state)) paint();
}

function isPrintingState(st) {
  return !!(st && st.online !== false && (st.state === 'printing' || st.state === 'preparing' || st.state === 'busy'));
}

function filteredDevices() {
  if (filterMode === 'all') return devices;
  return devices.filter((p) => {
    const st = statusOf(p.id);
    const online = !!(st && st.online !== false);
    if (filterMode === 'printing') return isPrintingState(st);
    if (filterMode === 'online') return online;
    if (filterMode === 'offline') return !online;
    return true;
  });
}

function cardTempText(st, online) {
  if (!online || !st || !st.temps) return '—';
  const nzObj = st.temps.nozzle;
  const nz = nzObj ? fmtTemp(nzObj.cur) : '—';
  const nzTag = (nzObj && nzObj.index != null) ? ('T' + nzObj.index) : '喷头';
  const bd = st.temps.bed ? fmtTemp(st.temps.bed.cur) : '—';
  return `${nzTag} ${nz}° · 热床 ${bd}°`;
}

// ------------------------------------------------------------------ 渲染

function paint() {
  if (!hub || hub.hidden) return;
  // 拖拽排序期间整块重画会把浮起的卡片和设备列表一起销毁，5 秒轮询也会打断手势
  if (isReordering) return;
  const online = devices.filter((p) => {
    const s = statusOf(p.id);
    return s && s.online !== false;
  }).length;
  const printing = devices.filter((p) => {
    const s = statusOf(p.id);
    return s && s.online !== false && (s.state === 'printing' || s.state === 'preparing');
  }).length;
  const offlineCount = devices.filter(isOffline).length;
  const hasBambu = devices.some((p) => p.kind === 'bambu') ||
    (Array.isArray(scanResults) && scanResults.some((d) => d && d.kind === 'bambu'));
  // 整块重画前先把当前画面收进缓存：新 DOM 里先贴回去，避免每次状态刷新都白一下。
  const stageBox = hub.querySelector('#dh-camera');
  const stageImg = stageBox && stageBox.querySelector('img.dh-cam-img');
  if (stageImg && stageImg.src) {
    camLast = {
      id: camForId || selectedId,
      src: stageImg.src,
      tag: stageBox.querySelector('.dh-camera-tag')?.textContent || 'CAM',
    };
  }

  hub.innerHTML = `
    <div class="dh-head">
      <div class="dh-head-title">
        <h1>设备中心</h1>
        <span class="dh-head-hint" title="同一个网段里自动找打印机：Bonjour/mDNS、SSDP、HTTP 指纹、端口与子网兜底扫描；未经过实机验证的品牌已标 BETA。">局域网自动发现 · 支持拓竹 / 快造 / Klipper / OctoPrint</span>
      </div>
      <div class="dh-head-actions">
        <div class="dh-kpis">
          <div class="dh-kpi"><b id="dh-kpi-online">${online}</b><span>在线设备</span></div>
          <div class="dh-kpi"><b id="dh-kpi-printing">${printing}</b><span>正在打印</span></div>
        </div>
        <button class="btn btn-primary dh-scan-btn ${scanning ? 'dh-spin' : ''}" data-act="scan" ${scanning ? 'disabled' : ''}>
          ${icon('refresh')}<span>${scanning ? '正在扫描…' : '扫描局域网'}</span>
        </button>
        <button class="btn btn-ghost" data-act="tidy" ${scanning ? 'disabled' : ''}
          title="扫描局域网，一次列出可添加的新设备和已离线的旧设备，确认后一起处理">
          ${icon('sparkle')}<span>一键整理</span>
        </button>
        <button class="btn btn-ghost" data-act="manual">${icon('plus')}<span>手动添加</span></button>
        ${hasBambu ? `<button class="btn btn-ghost" data-act="bambu-account" title="登录拓竹账号后，可自动同步序列号和访问码，不用手抄">
          ${icon('cloud')}<span>拓竹账号</span></button>` : ''}
      </div>
    </div>
    <div class="dh-body">
      <div class="dh-left">
        <div class="dh-left-head">
          <span>已保存设备 · ${devices.length}</span>
          <div class="dh-left-tools">
            ${offlineCount ? `<button class="dh-mini-btn danger" data-act="prune" title="只删除本机保存的连接信息，不会影响打印机">
              ${icon('trash')}移除离线 ${offlineCount}</button>` : ''}
            <button class="dh-mini-btn" data-act="refresh">${icon('refresh')}刷新</button>
          </div>
        </div>
        ${devices.length ? `<div class="dh-filter-bar" role="tablist" aria-label="设备状态筛选">
          <button class="dh-filter-pill ${filterMode === 'all' ? 'active' : ''}" data-act="filter" data-filter="all">全部 ${devices.length}</button>
          <button class="dh-filter-pill ${filterMode === 'printing' ? 'active' : ''}" data-act="filter" data-filter="printing">打印中 ${printing}</button>
          <button class="dh-filter-pill ${filterMode === 'online' ? 'active' : ''}" data-act="filter" data-filter="online">在线 ${online}</button>
          <button class="dh-filter-pill ${filterMode === 'offline' ? 'active' : ''}" data-act="filter" data-filter="offline">离线 ${offlineCount}</button>
        </div>` : ''}
        <div class="dh-device-list">${renderCards()}</div>
      </div>
      <div class="dh-stage">${renderStage()}</div>
    </div>
    ${scanResults ? renderDiscover() : ''}
    ${modal ? renderModal() : ''}
    ${brandModal ? renderBrandModal() : ''}
    ${libModal ? renderLibraryModal() : ''}
    ${camFullscreen ? renderCamLightbox() : ''}
    ${screenFullscreen ? renderScreenLightbox() : ''}
  `;
  applyCameraTransform();
  restoreCameraFrame();
  localizeTree(hub, DH_I18N_SKIP);
  const curDev = selectedDevice();
  if (curDev && curDev.kind === 'snapmaker') loadRemoteScreenProbe(curDev.id);
  else loadMiniChart(selectedId);
  // 不要 force：状态轮询每 5 秒会重画，强制重启会一直打断正在取的那一帧。
  startCameraLoop();
}

function renderCards() {
  if (!devices.length) {
    return `<div class="dh-empty-list">
      ${icon('printer')}
      <h3>还没有添加打印机</h3>
      <p>点右上角「扫描局域网」，同一网段的机器会自动出现在下方；也可以手动填 IP。</p>
    </div>`;
  }
  const visible = filteredDevices();
  if (!visible.length) {
    return `<div class="dh-empty-list">
      ${icon('printer')}
      <h3>当前筛选下没有设备</h3>
      <p>可以切换筛选条件，或点下方恢复全部列表。</p>
      <button class="dh-btn ghost" data-act="filter" data-filter="all">查看全部设备</button>
    </div>`;
  }
  return visible.map((p) => {
    const st = statusOf(p.id);
    const online = st && st.online !== false;
    const pct = progressOf(st);
    const j = jobOf(st);
    const cls = stateClass(st);
    return `<button class="dh-card ${p.id === selectedId ? 'active' : ''}" data-act="select" data-id="${escapeHtml(p.id)}" data-brand="${escapeHtml(p.kind || '')}">
      <div class="dh-card-top">
        <span class="dh-dot ${online ? (st.state === 'printing' ? 'printing' : 'online') : (st && st.state === 'error' ? 'error' : '')}"></span>
        <span class="dh-card-name">${escapeHtml(p.name || p.ip)}</span>
        ${betaBadge(p, st)}
      </div>
      <div class="dh-card-meta">
        <span>${escapeHtml((st && st.brandLabel) || brandOf(p.kind).label)}</span>
        <span>·</span>
        <span>${escapeHtml(p.ip)}${p.port ? ':' + p.port : ''}</span>
      </div>
      <div class="dh-card-progress">
        <div class="dh-bar ${pct != null && pct >= 100 ? 'done' : (cls === 'error' ? 'warn' : '')}"><i style="width:${pct == null ? 0 : pct}%"></i></div>
        <div class="dh-card-foot">
          <span>${online ? stateText(st) : '离线'}</span>
          <span>${online && j ? (pct != null ? fmtPct(pct) : '') + (remainSecOf(st) ? ' · 剩 ' + fmtRemain(remainSecOf(st)) : '') : '—'}</span>
        </div>
        <div class="dh-card-temps">
          <span>${cardTempText(st, online)}</span>
        </div>
      </div>
    </button>`;
  }).join('');
}

function renderStage() {
  const p = selectedDevice();
  if (!p) {
    return `<div class="dh-empty-stage">
      ${icon('printer')}
      <h3>选中一台设备看监控</h3>
      <p>左侧设备卡片会显示状态、进度和剩余时间；右侧是喷头/热床温度、控制按钮、发送任务和摄像头画面。</p>
    </div>`;
  }
  const st = statusOf(p.id) || { online: false, state: 'offline' };
  const caps = capsOf(st, p);
  const online = st.online !== false;
  const j = jobOf(st) || {};
  const pct = progressOf(st);
  const temps = st.temps || {};
  const nozzle = temps.nozzle || { cur: 0, target: 0 };
  const bed = temps.bed || { cur: 0, target: 0 };
  const chamber = temps.chamber;
  const model = st.model || p.model || '';
  const hasCam = !!p.cameraUrl || !!(st.camera && (st.camera.streamUrl || st.camera.snapshotUrl)) ||
    p.kind === 'bambu' || p.kind === 'snapmaker';
  const showCamera = hasCam;
  const canPause = online && caps.pauseResume && ['printing', 'preparing', 'busy'].includes(st.state);
  const canResume = online && caps.pauseResume && st.state === 'paused';
  const canStop = online && caps.stop && ['printing', 'paused', 'preparing', 'busy'].includes(st.state);
  const unlocked = isPrinterUnlocked(p.id);
  const canCtrl = online && unlocked;

  const heads = Array.isArray(temps.heads) ? temps.heads : [];
  const isPrintingNow = ['printing', 'preparing', 'busy'].includes(st.state);
  const speedPct = resolveSpeedPct(p, st);
  const fanPct = (st.fan != null && Number.isFinite(Number(st.fan)))
    ? Math.round(Number(st.fan))
    : (localFan.get(p.id) || 0);
  const isLightOn = (typeof st.light === 'boolean') ? st.light : !!localLight.get(p.id);
  const speedPresets = p.kind === 'bambu'
    ? [[50, '静音 50%'], [100, '标准 100%'], [124, '运动 124%'], [166, '狂暴 166%']]
    : [[50, '50%'], [75, '75%'], [100, '100%'], [125, '125%'], [150, '150%']];
  const cachedFiles = onboardFiles.get(p.id) || null;
  const cachedChart = chartCache.get(p.id);

  const isRenaming = renamingId === p.id;
  return `<div class="dh-stage-head">
    <div class="dh-stage-title">
      ${isRenaming
    ? `<div class="dh-rename-row">
        <input class="dh-input dh-rename-input" id="dh-rename-input" value="${escapeHtml(p.name || '')}" placeholder="输入打印机名称" maxlength="60" autocomplete="off">
        <button class="dh-btn primary" data-act="rename-save">保存</button>
        <button class="dh-btn ghost" data-act="rename-cancel">取消</button>
      </div>`
    : `<h2><span class="dh-stage-name-editable" data-act="rename-start" role="button" tabindex="0" title="点击修改打印机名称">${escapeHtml(p.name || p.ip)}</span>${betaBadge(p, st)}</h2>`}
      <div class="dh-sub">${escapeHtml(st.brandLabel || brandOf(p.kind).label)}${model ? ' · ' + escapeHtml(model) : ''} · ${escapeHtml(p.ip)}${p.port ? ':' + p.port : ''}</div>
    </div>
    <div class="dh-stage-actions">
      ${caps.setLight ? `<button class="dh-light-btn ${isLightOn ? 'is-on' : ''}" data-act="light" aria-pressed="${isLightOn ? 'true' : 'false'}" title="${isLightOn ? '关闭机舱灯' : '开启机舱灯'}" ${!online ? 'disabled' : ''}>${lightIconSvg(isLightOn)}</button>` : ''}
      <button class="dh-lock-btn ${unlocked ? 'is-unlocked' : 'is-locked'} ${lockAnimId === p.id ? 'is-pop' : ''}" data-act="toggle-lock" aria-pressed="${unlocked ? 'true' : 'false'}" title="${unlocked ? '已解锁，点击重新锁定以防止误触' : '已锁定防误触（仅看监控），点击解锁后可调节参数'}">
        ${lockIconSvg()}<span>${unlocked ? '已解锁' : '已锁定'}</span>
      </button>
      <button class="dh-icon-btn" data-act="edit" title="编辑设备配置">${icon('sliders')}</button>
      <button class="dh-icon-btn" data-act="test" title="测试连接">${icon('link')}</button>
      <button class="dh-icon-btn" data-act="refresh-one" title="立即刷新状态 (R)">${icon('refresh')}</button>
    </div>
  </div>
  <div class="dh-stage-body">
    <div class="dh-stage-col-main">
      <div class="dh-status-strip">
        <span class="dh-state-chip ${stateClass(st)}" id="dh-state">${icon('printer')}${escapeHtml(online ? stateText(st) : '离线')}</span>
        <div class="dh-job-name">
          <b id="dh-job-name">${escapeHtml(j.name || (online ? '当前没有打印任务' : '设备未连接'))}</b>
          <small id="dh-job-sub">${escapeHtml(jobSubText(st, j, online))}</small>
        </div>
        <span class="dh-live" id="dh-live">${online ? '实时' : '未连接'}</span>
      </div>

      <div class="dh-progress-wrap">
        <div class="dh-progress-top">
          <b id="dh-pct">${pct == null ? '—' : fmtPct(pct)}</b>
          <span>剩余 <i id="dh-remain" style="font-style:normal;color:var(--text-dim)">${remainSecOf(st) ? fmtRemain(remainSecOf(st)) : '—'}</i></span>
        </div>
        <div class="dh-progress-track"><i id="dh-bar" style="width:${pct == null ? 0 : pct}%"></i></div>
      </div>

    <div class="dh-section">
      <div class="dh-section-title"><span>温度</span><em>当前 / 目标</em></div>
      <div class="dh-metrics">
        <div class="dh-metric">
          <div class="dh-metric-top"><span id="dh-nozzle-label">${nozzle.index != null ? ('喷头 T' + nozzle.index) : '喷头'}</span><i id="dh-nozzle-tag">${nozzle.index != null ? ('NOZZLE T' + nozzle.index) : 'NOZZLE'}</i></div>
          <div class="dh-metric-val"><b id="dh-nozzle-cur">${fmtTemp(nozzle.cur)}</b><small>°C</small><i style="font-style:normal;font-size:10px;color:var(--text-mute)">/ <span id="dh-nozzle-target">${fmtTemp(nozzle.target)}</span>°</i></div>
          <div class="dh-metric-track hot"><i id="dh-nozzle-bar" style="width:${Math.min(100, (Number(nozzle.cur) || 0) / 3)}%"></i></div>
        </div>
        <div class="dh-metric">
          <div class="dh-metric-top"><span>热床</span><i>BED</i></div>
          <div class="dh-metric-val"><b id="dh-bed-cur">${fmtTemp(bed.cur)}</b><small>°C</small><i style="font-style:normal;font-size:10px;color:var(--text-mute)">/ <span id="dh-bed-target">${fmtTemp(bed.target)}</span>°</i></div>
          <div class="dh-metric-track hot"><i id="dh-bed-bar" style="width:${Math.min(100, (Number(bed.cur) || 0) / 1.2)}%"></i></div>
        </div>
        <div class="dh-metric">
          <div class="dh-metric-top"><span>${chamber ? '腔体' : '风扇 / 速度'}</span><i>${chamber ? 'CHAMBER' : 'FAN'}</i></div>
          <div class="dh-metric-val">
            ${chamber
    ? `<b id="dh-chamber-cur">${fmtTemp(chamber.cur)}</b><small>°C</small>`
    : `<b id="dh-fan">${st.fan == null ? '—' : Math.round(st.fan)}</b><small>%</small>`}
          </div>
          <div class="dh-metric-track"><i id="${chamber ? 'dh-chamber-bar' : 'dh-fan-bar'}" style="width:${chamber ? Math.min(100, (Number(chamber.cur) || 0) / 0.8) : (Number(st.fan) || 0)}%"></i></div>
        </div>
      </div>
      ${heads.length > 1 ? `<div class="dh-heads-row" id="dh-heads-row">${heads.map((h) =>
        `<div class="dh-head-chip ${h.active ? 'active' : ''}"><span>T${h.index}</span><b>${fmtTemp(h.cur)}° / ${fmtTemp(h.target)}°</b></div>`
      ).join('')}</div>` : ''}
    </div>

    <div class="dh-section">
      <div class="dh-section-title"><span>控制</span><em>${online ? (unlocked ? '局域网直连' : '防误触已锁定 · 点击右上角解锁') : '离线'}</em></div>
      <div class="dh-controls">
        <button class="dh-btn primary" data-act="pause" ${!unlocked || !canPause ? 'disabled' : ''}>${icon('pause')}暂停</button>
        <button class="dh-btn" data-act="resume" ${!unlocked || !canResume ? 'disabled' : ''}>${icon('play')}继续</button>
        <button class="dh-btn danger" data-act="stop" ${!unlocked || !canStop ? 'disabled' : ''}>${icon('square')}停止</button>
        ${caps.setLight ? `<button class="dh-btn ${isLightOn ? 'primary' : ''}" data-act="light" ${!canCtrl ? 'disabled' : ''}>${icon('sun')}照明</button>` : ''}
        <button class="dh-btn ghost" data-act="test">${icon('link')}测试连接</button>
      </div>
    </div>

    <div class="dh-section">
      <div class="dh-section-title"><span>温度设定</span><em>留空表示不改 · 快捷预设</em></div>
      <div class="dh-presets">
        <button class="dh-preset-btn" data-act="temp-preset" data-nozzle="220" data-bed="60" ${!canCtrl || !caps.setTemp ? 'disabled' : ''}>PLA 220/60</button>
        <button class="dh-preset-btn" data-act="temp-preset" data-nozzle="245" data-bed="75" ${!canCtrl || !caps.setTemp ? 'disabled' : ''}>PETG 245/75</button>
        <button class="dh-preset-btn" data-act="temp-preset" data-nozzle="260" data-bed="100" ${!canCtrl || !caps.setTemp ? 'disabled' : ''}>ABS 260/100</button>
        <button class="dh-preset-btn cool" data-act="temp-preset" data-nozzle="0" data-bed="0" ${!canCtrl || !caps.setTemp ? 'disabled' : ''}>降温 0/0</button>
      </div>
      <div class="dh-temp-form">
        ${heads.length > 1 ? `<div class="dh-field" style="min-width:74px"><label>喷头</label><select class="dh-input" id="dh-temp-head" ${!canCtrl || !caps.setTemp ? 'disabled' : ''}>${heads.map((h) => `<option value="${h.index}" ${h.active ? 'selected' : ''}>T${h.index}</option>`).join('')}</select></div>` : ''}
        <div class="dh-field"><label>喷头目标 °C</label><input class="dh-input" id="dh-temp-nozzle" type="number" min="0" max="320" placeholder="当前 ${fmtTemp(nozzle.cur)}" ${!canCtrl || !caps.setTemp ? 'disabled' : ''}><span class="dh-field-err" hidden></span></div>
        <div class="dh-field"><label>热床目标 °C</label><input class="dh-input" id="dh-temp-bed" type="number" min="0" max="120" placeholder="当前 ${fmtTemp(bed.cur)}" ${!canCtrl || !caps.setTemp ? 'disabled' : ''}><span class="dh-field-err" hidden></span></div>
        <button class="dh-btn" data-act="set-temp" ${!canCtrl || !caps.setTemp ? 'disabled' : ''}>${icon('sliders')}应用</button>
      </div>
    </div>

    ${(caps.setSpeed || caps.setFan) ? `<div class="dh-section">
      <div class="dh-section-title"><span>速度与散热</span><em>${p.kind === 'bambu' ? '拓竹只有 4 个固定档位' : '预设或拖动调节'}</em></div>
      ${caps.setSpeed ? `<div class="dh-presets ${p.kind === 'bambu' ? 'is-compact' : ''}" id="dh-speed-presets">${speedPresets.map(([val, lbl]) =>
        `<button class="dh-preset-btn ${speedPct === val ? 'active' : ''}" data-act="speed-preset" data-speed="${val}" ${!canCtrl ? 'disabled' : ''}>${lbl}</button>`
      ).join('')}${p.kind === 'bambu'
        ? `<span class="dh-speed-now" id="dh-val-speed" title="机器回报的当前档位">${bambuSpeedNowText(speedPct)}</span>`
        : ''}</div>
      ${p.kind === 'bambu' ? '' : `<div class="dh-slider-row">
        <label for="dh-slider-speed">打印速度</label>
        <input id="dh-slider-speed" data-slider="speed" type="range" min="50" max="200" step="5" value="${speedPct}" ${!canCtrl ? 'disabled' : ''}>
        <b id="dh-val-speed">${speedPct}%</b>
      </div>`}` : ''}
      ${caps.setFan ? `<div class="dh-slider-row">
        <label for="dh-slider-fan">模型风扇</label>
        <input id="dh-slider-fan" data-slider="fan" type="range" min="0" max="100" step="5" value="${fanPct}" ${!canCtrl ? 'disabled' : ''}>
        <b id="dh-val-fan">${fanPct}%</b>
      </div>` : ''}
    </div>` : ''}

    ${(caps.motion || caps.zOffset) ? `<div class="dh-section">
      <div class="dh-section-title"><span>运动与调平</span><em>${isPrintingNow ? '打印中已锁定回零与轴移动' : '空闲可移动与归零'}</em></div>
      <div class="dh-motion-grid">
        ${caps.motion ? `<button class="dh-chip-btn" data-act="motion" data-m="home" ${!canCtrl || isPrintingNow ? 'disabled' : ''}>全部回零 G28</button>
        <div class="dh-mini-group"><span>X</span>
          <button class="dh-chip-btn" data-act="motion" data-m="jog" data-axis="X" data-delta="-10" ${!canCtrl || isPrintingNow ? 'disabled' : ''}>-10</button>
          <button class="dh-chip-btn" data-act="motion" data-m="jog" data-axis="X" data-delta="-1" ${!canCtrl || isPrintingNow ? 'disabled' : ''}>-1</button>
          <button class="dh-chip-btn" data-act="motion" data-m="jog" data-axis="X" data-delta="1" ${!canCtrl || isPrintingNow ? 'disabled' : ''}>+1</button>
          <button class="dh-chip-btn" data-act="motion" data-m="jog" data-axis="X" data-delta="10" ${!canCtrl || isPrintingNow ? 'disabled' : ''}>+10</button>
        </div>
        <div class="dh-mini-group"><span>Y</span>
          <button class="dh-chip-btn" data-act="motion" data-m="jog" data-axis="Y" data-delta="-10" ${!canCtrl || isPrintingNow ? 'disabled' : ''}>-10</button>
          <button class="dh-chip-btn" data-act="motion" data-m="jog" data-axis="Y" data-delta="10" ${!canCtrl || isPrintingNow ? 'disabled' : ''}>+10</button>
        </div>
        <div class="dh-mini-group"><span>Z</span>
          <button class="dh-chip-btn" data-act="motion" data-m="jog" data-axis="Z" data-delta="-5" ${!canCtrl || isPrintingNow ? 'disabled' : ''}>-5</button>
          <button class="dh-chip-btn" data-act="motion" data-m="jog" data-axis="Z" data-delta="5" ${!canCtrl || isPrintingNow ? 'disabled' : ''}>+5</button>
        </div>` : ''}
        ${caps.zOffset ? `<div class="dh-mini-group"><span>Z微调</span>
          <button class="dh-chip-btn" data-act="motion" data-m="zOffset" data-delta="-0.05" ${!canCtrl ? 'disabled' : ''}>-0.05</button>
          <button class="dh-chip-btn" data-act="motion" data-m="zOffset" data-delta="-0.02" ${!canCtrl ? 'disabled' : ''}>-0.02</button>
          <button class="dh-chip-btn" data-act="motion" data-m="zOffset" data-delta="0.02" ${!canCtrl ? 'disabled' : ''}>+0.02</button>
          <button class="dh-chip-btn" data-act="motion" data-m="zOffset" data-delta="0.05" ${!canCtrl ? 'disabled' : ''}>+0.05</button>
        </div>` : ''}
      </div>
    </div>` : ''}

    <div class="dh-section">
      <div class="dh-section-title"><span>打印任务 <span class="dh-beta" title="发送打印功能仍在持续开发完善中">BETA</span></span><em>支持拖拽或选择 .gcode / .3mf</em></div>
      <div class="dh-controls">
        <button class="dh-btn" style="flex:1" data-act="send" ${!canCtrl || !caps.sendJob ? 'disabled' : ''}>${icon('upload')}本地文件发送</button>
        <button class="dh-btn" style="flex:1" data-act="send-library" ${!canCtrl || !caps.sendJob ? 'disabled' : ''}>${icon('folder')}从模型库发送</button>
        ${p.kind === 'bambu' ? `<button class="dh-btn ghost" data-act="bambu-presets" title="配置拓竹发送预设（槽位 / 调平 / 流量校准 / 延时）">${icon('sliders')}发送预设</button>` : ''}
      </div>
    </div>
    </div>

    <div class="dh-stage-col-side">
      <div class="dh-section">
        <div class="dh-section-title"><span>摄像头</span><em id="dh-cam-mode-label">${escapeHtml(camModeText || (showCamera ? (camPaused ? '已暂停刷新' : (cameraStreamOf(p, st) ? 'MJPEG 实时流' : (p.kind === 'bambu' ? (/(?:\bh2[ds]?\b|\bx1[ce]?\b|\bx2d?\b|\bp2s\b)/i.test((p.model || '') + ' ' + (p.name || '')) ? 'RTSPS 流畅流' : '机内流 · 约 3 秒/帧') : (p.kind === 'snapmaker' ? '实时快照 · 约 1~2 秒/帧' : '可用时自动取帧')))) : '该协议未发现画面'))}</em></div>
        <div class="dh-camera-wrap">
          <div class="dh-cam-toolbar">
            <button class="dh-cam-tool ${camPaused ? 'active' : ''}" data-act="cam-pause" title="${camPaused ? '恢复刷新' : '暂停刷新'}">${icon(camPaused ? 'play' : 'pause')}</button>
            <button class="dh-cam-tool" data-act="cam-rotate" title="旋转 90°">↻</button>
            <button class="dh-cam-tool ${camMirror ? 'active' : ''}" data-act="cam-mirror" title="水平镜像">⇄</button>
            <button class="dh-cam-tool" data-act="cam-snap" title="保存当前快照">${icon('download')}</button>
            <button class="dh-cam-tool" data-act="cam-full" title="全屏查看 (F)">⛶</button>
          </div>
          <div class="dh-camera ${hasCam ? '' : 'is-empty'}" id="dh-camera">
            <span class="dh-camera-tag">CAM</span>
            <div class="dh-camera-empty">${icon('image')}<span>${hasCam ? '正在尝试获取画面…' : '该协议未发现摄像头，可在添加设备时填写 MJPEG / 快照地址'}</span></div>
          </div>
        </div>
      </div>

      ${p.kind === 'snapmaker' ? renderSnapmakerScreenSection(p, online, unlocked) : `<div class="dh-section">
        <div class="dh-section-title"><span>温度与进度趋势</span><em>自动采样记录</em></div>
        <div class="dh-chart-box" id="dh-chart-box">${cachedChart ? cachedChart.html : '<div class="dh-chart-empty">暂无历史采样曲线</div>'}</div>
      </div>`}

      ${caps.onboardFiles ? `<details class="dh-details" ${cachedFiles ? 'open' : ''}>
        <summary>机载文件与重打（${cachedFiles ? cachedFiles.length : '点击加载'}）</summary>
        <div style="margin-top:8px;display:flex;justify-content:flex-end">
          <button class="dh-chip-btn" data-act="load-files" ${!online ? 'disabled' : ''}>读取机载文件列表</button>
        </div>
        ${cachedFiles ? `<div class="dh-files-list">${cachedFiles.length
    ? cachedFiles.map((f) => `<div class="dh-file-row"><span title="${escapeHtml(f.path)}">${escapeHtml(f.path)}</span><button class="dh-chip-btn" data-act="start-onboard" data-file="${escapeHtml(f.path)}" ${!canCtrl || isPrintingNow ? 'disabled' : ''}>开始</button></div>`).join('')
    : '<div class="dh-chart-empty">机载目录为空</div>'}</div>` : ''}
      </details>` : ''}

      ${caps.klipperExtras ? `<details class="dh-details">
        <summary>Klipper 进阶（宏指令 / 跳过对象）</summary>
        <div style="margin-top:8px;display:flex;flex-direction:column;gap:8px">
          <div style="display:flex;gap:6px">
            <input class="dh-input" id="dh-klipper-macro" placeholder="输入宏名称，如 BED_MESH_CALIBRATE" ${!canCtrl ? 'disabled' : ''}>
            <button class="dh-btn" data-act="klipper-macro" ${!canCtrl ? 'disabled' : ''}>执行宏</button>
          </div>
          <div style="display:flex;gap:6px">
            <input class="dh-input" id="dh-klipper-exclude" placeholder="输入要跳过的对象名（EXCLUDE_OBJECT）" ${!canCtrl || !isPrintingNow ? 'disabled' : ''}>
            <button class="dh-btn" data-act="klipper-exclude" ${!canCtrl || !isPrintingNow ? 'disabled' : ''}>跳过</button>
          </div>
        </div>
      </details>` : ''}

      <div class="dh-danger-zone">
        <span>${betaBadge(p, st) ? '<strong class="dh-beta-note">BETA · </strong>' : ''}${isBeta(p, st) ? '本机型未经过实机验证，协议基于公开资料/社区实现。' : '连接参数保存在本机。'}</span>
        <div style="display:flex;gap:6px;flex-shrink:0">
          ${caps.emergencyStop ? `<button class="dh-btn danger" data-act="estop" ${!canCtrl ? 'disabled' : ''}>急停</button>` : ''}
          <button class="dh-btn danger" data-act="remove">${icon('trash')}移除设备</button>
        </div>
      </div>
    </div>
  </div>`;
}

function confidencePct(c) {
  if (typeof c === 'number' && Number.isFinite(c)) return Math.round(c <= 1 ? c * 100 : c);
  return ({ low: 45, medium: 70, high: 92 }[String(c)] || 0);
}

function renderDiscover() {
  const rows = scanResults && scanResults.length
    ? scanResults.map((d) => {
      const saved = d.added || devices.some((p) => p.ip === d.host);
      const canConnect = !!(d.kind && d.kind !== 'unknown') && !(d.extra && (d.extra.legacyTcp || d.extra.privateProtocol));
      return `<div class="dh-discover-row">
        <div class="dh-disc-main">
          <b>${escapeHtml(d.name || d.host)} ${d.beta && d.kind && d.kind !== 'unknown' ? `<span class="dh-beta" title="${BETA_TIP}">BETA</span>` : ''}</b>
          <small>${escapeHtml(d.brandLabel || d.brand || '未知')} · ${escapeHtml(d.host)}${d.port ? ':' + d.port : ''}${d.protocol ? ' · ' + escapeHtml(d.protocol) : ''}${d.model ? ' · ' + escapeHtml(d.model) : ''}</small>
          <div class="dh-disc-src">${(d.sources || []).map((s) => `<span class="dh-src ${s === 'mdns' || s === 'ssdp' ? 'on' : ''}">${escapeHtml(s)}</span>`).join('')}
            ${d.confidence != null ? `<span class="dh-src">置信 ${confidencePct(d.confidence)}%</span>` : ''}
          </div>
          ${d.kind === 'bambu' && !saved
            ? (d.accessCode
              ? `<div class="dh-disc-hint ok">已从 Bambu Studio 配置读到这台机器的访问码${d.serial ? '（序列号 …' + escapeHtml(d.serial.slice(-3)) + '）' : ''}，点「连接」直接连，不用手抄。</div>`
              : `<div class="dh-disc-hint">这台拓竹没读到访问码：打印机屏幕 → 设置 → 网络 → 局域网模式，那里有 8 位访问码，和开机/登录无关。</div>`)
            : ''}
        </div>
        <div class="dh-disc-actions">
          ${saved
    ? '<span class="dh-src on">已添加</span>'
    : (canConnect
      ? `<button class="dh-btn primary" data-act="add-result" data-idx="${scanResults.indexOf(d)}">${icon('plus')}连接</button>`
      : '<span class="dh-src">仅识别</span>')}
        </div>
      </div>`;
    }).join('')
    : `<div class="dh-empty-list"><h3>没有发现设备</h3><p>确认打印机和电脑在同一网段、打印机已开启局域网模式；部分品牌需要先在机器上允许局域网访问。</p></div>`;

  return `<div class="dh-discover">
    <div class="dh-discover-head">
      <div><strong>发现结果 · ${scanResults ? scanResults.length : 0} 台</strong><span>${escapeHtml(scanNote)}</span></div>
      <button class="dh-mini-btn" data-act="close-scan" style="border:0;background:transparent;color:var(--text-mute);cursor:pointer">${icon('close')}收起</button>
    </div>
    <div class="dh-discover-list">${rows}</div>
  </div>`;
}

function brandOptions(current) {
  return BRANDS.map((b) => `<option value="${b.id}" ${b.id === current ? 'selected' : ''}>${escapeHtml(b.label)}${b.beta ? '（BETA）' : ''}</option>`).join('');
}

function protocolOptions(brand, current) {
  const b = BRANDS.find((x) => x.id === brand) || BRANDS[0];
  return b.protocols.map((p) => `<option value="${p.id}" data-port="${p.port}" ${p.id === current ? 'selected' : ''}>${escapeHtml(p.label)}</option>`).join('');
}

function renderModal() {
  if (!modal) return '';
  const isEdit = !!modal.editId;
  const brand = BRANDS.find((b) => b.id === modal.brand) || BRANDS[0];
  const proto = brand.protocols.find((p) => p.id === modal.protocol) || brand.protocols[0];
  const needSerial = modal.brand === 'bambu' || modal.brand === 'flashforge';
  const needCode = modal.brand === 'bambu' || modal.brand === 'flashforge' || modal.brand === 'creality' || modal.brand === 'octoprint';
  const codeLabel = modal.brand === 'bambu' ? '访问码 Access Code' : (modal.brand === 'flashforge' ? 'Check Code' : 'API Key（可选）');
  return `<div class="dh-modal" data-act="modal-backdrop">
    <div class="dh-modal-card" data-stop="1">
      <div class="dh-modal-head">
        <h2>${isEdit ? '编辑设备配置' : '手动添加打印机'}</h2>
        <button class="dh-icon-btn" data-act="modal-close">${icon('close')}</button>
      </div>
      <div class="dh-modal-body">
        <div class="dh-field"><label>品牌</label>
          <select class="dh-input" id="dh-m-brand">${brandOptions(modal.brand)}</select>
        </div>
        ${brand.beta ? `<div class="dh-modal-note"><strong class="dh-beta-note">BETA</strong> · ${BETA_TIP}。连接参数来自公开协议资料，可能因固件版本不同而失败。</div>` : ''}
        <div class="dh-field"><label>连接方式</label>
          <select class="dh-input" id="dh-m-protocol">${protocolOptions(modal.brand, modal.protocol)}</select>
        </div>
        <div class="dh-field"><label>IP 地址</label><input class="dh-input" id="dh-m-ip" value="${escapeHtml(modal.ip)}" placeholder="192.168.1.50" autocomplete="off"></div>
        <div style="display:grid;grid-template-columns:1fr 110px;gap:8px">
          <div class="dh-field"><label>显示名称</label><input class="dh-input" id="dh-m-name" value="${escapeHtml(modal.name)}" placeholder="例如：车间 K1"></div>
          <div class="dh-field"><label>端口</label><input class="dh-input" id="dh-m-port" type="number" value="${escapeHtml(modal.port || proto.port)}"></div>
        </div>
        ${needSerial ? `<div class="dh-field"><label>序列号${modal.brand === 'bambu' ? '（打印机设置 → 设备信息）' : ''}</label><input class="dh-input" id="dh-m-serial" value="${escapeHtml(modal.serial)}" placeholder="${modal.brand === 'bambu' ? '例如 01S00C123456789' : '打印机背面/屏幕上的序列号'}" autocomplete="off"></div>` : ''}
        ${needCode ? `<div class="dh-field"><label>${codeLabel}</label><input class="dh-input" id="dh-m-code" value="${escapeHtml(modal.code)}" placeholder="${modal.brand === 'bambu' ? '局域网模式里的 8 位访问码' : (modal.brand === 'flashforge' ? '屏幕 → 网络设置里的 Check Code' : '留空表示 Moonraker 不启用鉴权')}" autocomplete="off"></div>` : ''}
        <div class="dh-field"><label>摄像头地址（可选）</label><input class="dh-input" id="dh-m-cam" value="${escapeHtml(modal.cam)}" placeholder="http://192.168.1.50/webcam/?action=snapshot" autocomplete="off"></div>
        <div class="dh-modal-error" id="dh-m-error"></div>
        <div class="dh-modal-note">提示：IP 填错不会保存成功；扫描发现通常比手动填更准。拓竹需要先在打印机上开启“仅局域网 + 开发者模式”。</div>
      </div>
      <div class="dh-modal-foot">
        <button class="dh-btn ghost" data-act="modal-close">取消</button>
        <button class="dh-btn primary" data-act="modal-save">${isEdit ? '保存修改' : '添加并连接'}</button>
      </div>
    </div>
  </div>`;
}

// ------------------------------------------------------------------ 实时

/**
 * 轻量品牌改名弹窗：复用 .dh-modal 样式，只改显示名，不碰连接参数。
 * 留空保存 = 恢复目录里的默认品牌名。
 */
function renderBrandModal() {
  const m = brandModal;
  const p = devices.find((d) => d.id === m.id) || m.device;
  if (!p) return '';
  const def = brandOf(p.kind).label;
  return `<div class="dh-modal" data-act="brand-backdrop">
    <div class="dh-modal-card" data-stop="1">
      <div class="dh-modal-head">
        <h2>重命名打印机品牌</h2>
        <button class="dh-icon-btn" data-act="brand-close">${icon('close')}</button>
      </div>
      <div class="dh-modal-body">
        <div class="dh-field"><label>品牌显示名称</label>
          <input class="dh-input" id="dh-brand-input" value="${escapeHtml(p.brandLabel || def)}" placeholder="留空恢复默认：${escapeHtml(def)}" maxlength="24" autocomplete="off">
        </div>
        <div class="dh-modal-note">只改左侧卡片和监控台副标题上显示的品牌名，不影响协议与连接；留空保存即恢复默认「${escapeHtml(def)}」。</div>
      </div>
      <div class="dh-modal-foot">
        <button class="dh-btn ghost" data-act="brand-close">取消</button>
        <button class="dh-btn primary" data-act="brand-save">保存</button>
      </div>
    </div>
  </div>`;
}

function paintCards() {
  if (!hub || hub.hidden) return;
  if (isReordering) return;
  const list = hub.querySelector('.dh-device-list');
  if (!list) return;
  // 就地增量更新：设备列表成员未变时直接改对应卡片里的节点，避免每秒高频重排与闪烁
  const visible = filteredDevices();
  const existing = list.querySelectorAll('.dh-card[data-id]');
  if (existing.length === visible.length && visible.length > 0 &&
      visible.every((p, idx) => existing[idx].getAttribute('data-id') === p.id)) {
    for (let i = 0; i < visible.length; i++) {
      const p = visible[i];
      const card = existing[i];
      const st = statusOf(p.id);
      const online = st && st.online !== false;
      const pct = progressOf(st);
      const j = jobOf(st);
      const cls = stateClass(st);
      card.classList.toggle('active', p.id === selectedId);
      const dot = card.querySelector('.dh-dot');
      if (dot) {
        dot.className = 'dh-dot ' + (online ? (st.state === 'printing' ? 'printing' : 'online') : (st && st.state === 'error' ? 'error' : ''));
      }
      const bar = card.querySelector('.dh-bar');
      if (bar) {
        bar.className = 'dh-bar ' + (pct != null && pct >= 100 ? 'done' : (cls === 'error' ? 'warn' : ''));
        const fill = bar.querySelector('i');
        if (fill) fill.style.width = (pct == null ? 0 : pct) + '%';
      }
      const spans = card.querySelectorAll('.dh-card-foot span');
      if (spans[0]) spans[0].textContent = online ? stateText(st) : '离线';
      if (spans[1]) {
        spans[1].textContent = online && j
          ? ((pct != null ? fmtPct(pct) : '') + (remainSecOf(st) ? ' · 剩 ' + fmtRemain(remainSecOf(st)) : ''))
          : '—';
      }
      const tempSpan = card.querySelector('.dh-card-temps span');
      if (tempSpan) tempSpan.textContent = cardTempText(st, online);
    }
    return;
  }
  list.innerHTML = renderCards();
  localizeTree(list, DH_I18N_SKIP);
}

function paintLive() {
  if (!hub || hub.hidden) return;
  const onlineCount = devices.filter((d) => {
    const s = statusOf(d.id);
    return s && s.online !== false;
  }).length;
  const printingCount = devices.filter((d) => {
    const s = statusOf(d.id);
    return s && s.online !== false && (s.state === 'printing' || s.state === 'preparing');
  }).length;
  const kpiOn = hub.querySelector('#dh-kpi-online');
  const kpiPr = hub.querySelector('#dh-kpi-printing');
  if (kpiOn) kpiOn.textContent = String(onlineCount);
  if (kpiPr) kpiPr.textContent = String(printingCount);

  const p = selectedDevice();
  if (!p) return;
  const st = statusOf(p.id);
  if (!st) return;
  const j = jobOf(st) || {};
  const pct = progressOf(st);
  const online = st.online !== false;
  const set = (id, text) => {
    const e = hub.querySelector('#' + id);
    if (e) e.textContent = text;
  };
  const chip = hub.querySelector('#dh-state');
  if (chip) {
    chip.className = 'dh-state-chip ' + stateClass(st);
    chip.innerHTML = icon('printer') + escapeHtml(online ? stateText(st) : '离线');
  }
  set('dh-job-name', j.name || (online ? '当前没有打印任务' : '设备未连接'));
  set('dh-job-sub', jobSubText(st, j, online));
  set('dh-live', online ? '实时' : '未连接');
  set('dh-pct', pct == null ? '—' : fmtPct(pct));
  set('dh-remain', remainSecOf(st) ? fmtRemain(remainSecOf(st)) : '—');
  const bar = hub.querySelector('#dh-bar');
  if (bar) bar.style.width = (pct == null ? 0 : pct) + '%';
  const t = st.temps || {};
  const nz = t.nozzle || {};
  const bd = t.bed || {};
  set('dh-nozzle-label', nz.index != null ? ('喷头 T' + nz.index) : '喷头');
  set('dh-nozzle-tag', nz.index != null ? ('NOZZLE T' + nz.index) : 'NOZZLE');
  localizeTree(hub, DH_I18N_SKIP);
  set('dh-nozzle-cur', fmtTemp(nz.cur));
  set('dh-nozzle-target', fmtTemp(nz.target));
  set('dh-bed-cur', fmtTemp(bd.cur));
  set('dh-bed-target', fmtTemp(bd.target));
  const nzBar = hub.querySelector('#dh-nozzle-bar');
  if (nzBar) nzBar.style.width = Math.min(100, (Number(nz.cur) || 0) / 3) + '%';
  const bdBar = hub.querySelector('#dh-bed-bar');
  if (bdBar) bdBar.style.width = Math.min(100, (Number(bd.cur) || 0) / 1.2) + '%';

  // 速度档位实时同步：收到新 MQTT/Moonraker 报文后，档位按钮高亮和当前值跟着变。
  // 用户正在拖滑块或键盘调值时先让位，避免手还没松开就被轮询改回去。
  const sliderActive = !!(document.activeElement && document.activeElement.id === 'dh-slider-speed');
  const speedNow = resolveSpeedPct(p, st);
  if (!speedDragging && !sliderActive) {
    const speedLabel = hub.querySelector('#dh-val-speed');
    if (speedLabel) speedLabel.textContent = p.kind === 'bambu' ? bambuSpeedNowText(speedNow) : `${speedNow}%`;
    hub.querySelectorAll('#dh-speed-presets .dh-preset-btn').forEach((b) => {
      b.classList.toggle('active', Number(b.getAttribute('data-speed')) === speedNow);
    });
    const speedSlider = hub.querySelector('#dh-slider-speed');
    if (speedSlider) speedSlider.value = String(speedNow);
  }
  if (st.temps && st.temps.chamber) {
    set('dh-chamber-cur', fmtTemp(st.temps.chamber.cur));
    const chBar = hub.querySelector('#dh-chamber-bar');
    if (chBar) chBar.style.width = Math.min(100, (Number(st.temps.chamber.cur) || 0) / 0.8) + '%';
  } else {
    set('dh-fan', st.fan == null ? '—' : Math.round(st.fan));
    const fanBar = hub.querySelector('#dh-fan-bar');
    if (fanBar) fanBar.style.width = Math.min(100, Math.max(0, Number(st.fan) || 0)) + '%';
  }
  const headsRow = hub.querySelector('#dh-heads-row');
  if (headsRow && Array.isArray(t.heads) && t.heads.length > 1) {
    headsRow.innerHTML = t.heads.map((h) =>
      `<div class="dh-head-chip ${h.active ? 'active' : ''}"><span>T${h.index}</span><b>${fmtTemp(h.cur)}° / ${fmtTemp(h.target)}°</b></div>`
    ).join('');
  }
}

function applyCameraTransform() {
  if (!hub) return;
  hub.style.setProperty('--dh-cam-rot', `${camRotate}deg`);
  hub.style.setProperty('--dh-cam-flip', camMirror ? '-1' : '1');
}

function renderSnapmakerScreenSection(p, online, unlocked) {
  const probe = screenProbeCache.get(p.id);
  if (!online) {
    return `<div class="dh-section">
      <div class="dh-section-title"><span>远程触控屏</span><em>设备离线</em></div>
      <div class="dh-screen-disabled">
        <strong>远程触控屏暂不可用</strong>
        <p>打印机离线，上线后将自动检测是否已刷入第三方扩展固件。</p>
      </div>
    </div>`;
  }
  if (!probe) {
    return `<div class="dh-section">
      <div class="dh-section-title"><span>远程触控屏</span><em>检测固件中…</em></div>
      <div class="dh-screen-disabled">
        <strong>正在检测扩展固件远程屏幕…</strong>
        <p>正在探测 http://${escapeHtml(p.ip)}/screen/</p>
      </div>
    </div>`;
  }
  if (!probe.available) {
    return `<div class="dh-section">
      <div class="dh-section-title"><span>远程触控屏</span><em>需第三方扩展固件</em></div>
      <div class="dh-screen-disabled">
        <strong>远程触控屏（原版固件不可用）</strong>
        <p>检测到当前为原版固件或未启用 Remote Screen，需刷入 Snapmaker U1 第三方扩展固件并在 Firmware Config 中开启 Remote Screen 后使用。</p>
        <div style="display:flex;gap:6px;margin-top:4px">
          <button class="dh-btn" disabled>操控小屏幕（需第三方固件）</button>
          <button class="dh-chip-btn" data-act="screen-recheck">重新检测</button>
        </div>
      </div>
    </div>`;
  }
  const src = `${probe.url}${screenReloadNonce ? ('?_r=' + screenReloadNonce) : ''}`;
  return `<div class="dh-section">
    <div class="dh-section-title"><span>远程触控屏</span><em>${unlocked ? '扩展固件 · 可直接点按操控' : '已锁定防误触 · 解锁后可点按'}</em></div>
    <div class="dh-screen-box">
      <div class="dh-screen-tools">
        <button class="dh-cam-tool" data-act="screen-reload" title="刷新远程屏幕">${icon('refresh')}</button>
        <button class="dh-cam-tool" data-act="screen-full" title="放大操控屏幕">⛶</button>
      </div>
      <iframe class="dh-screen-frame" src="${escapeHtml(src)}" title="Snapmaker U1 远程触控屏"></iframe>
      ${!unlocked ? '<div class="dh-screen-lock-guard"><span>已锁定防误触 · 点击右上角解锁后可操控屏幕</span></div>' : ''}
    </div>
  </div>`;
}

function renderScreenLightbox() {
  const p = selectedDevice();
  const probe = p ? screenProbeCache.get(p.id) : null;
  if (!p || !probe || !probe.available) return '';
  const src = `${probe.url}${screenReloadNonce ? ('?_r=' + screenReloadNonce) : ''}`;
  return `<div class="dh-cam-lightbox" data-act="screen-full-close">
    <div class="dh-cam-lightbox-head" data-stop="1">
      <strong>${escapeHtml(p.name || p.ip)} · 远程触控屏</strong>
      <div style="display:flex;gap:8px;align-items:center">
        <button class="dh-cam-tool" data-act="screen-reload" title="刷新屏幕">${icon('refresh')}</button>
        <button class="dh-btn ghost" data-act="screen-full-close">${icon('close')}关闭 (Esc)</button>
      </div>
    </div>
    <div class="dh-cam-lightbox-body" data-stop="1">
      <iframe class="dh-screen-lightbox-frame" src="${escapeHtml(src)}" title="Snapmaker U1 远程触控屏全屏"></iframe>
    </div>
  </div>`;
}

async function loadRemoteScreenProbe(id, force = false) {
  if (!id || !hub || hub.hidden) return;
  const cached = screenProbeCache.get(id);
  if (!force && cached && (Date.now() - cached.at < 60000)) return;
  try {
    const res = await api.printerProbeScreen(id, force);
    screenProbeCache.set(id, {
      at: Date.now(),
      available: !!(res && res.available),
      url: (res && res.url) || '',
    });
    if (selectedId === id && hub && !hub.hidden) paint();
  } catch (_) {
    screenProbeCache.set(id, { at: Date.now(), available: false, url: '' });
    if (selectedId === id && hub && !hub.hidden) paint();
  }
}

function renderCamLightbox() {
  const p = selectedDevice();
  const src = (camLast && camLast.src) || '';
  const hasLiveVideo = !!(activeVideoEl && activeVideoForId === (p && p.id) && (activeVideoEl.srcObject || activeVideoEl.src));
  return `<div class="dh-cam-lightbox" data-act="cam-full-close">
    <div class="dh-cam-lightbox-head" data-stop="1">
      <strong>${escapeHtml((p && (p.name || p.ip)) || '摄像头实时画面')}</strong>
      <div style="display:flex;gap:8px;align-items:center">
        <button class="dh-cam-tool" data-act="cam-rotate" title="旋转 90°">↻</button>
        <button class="dh-cam-tool ${camMirror ? 'active' : ''}" data-act="cam-mirror" title="水平镜像">⇄</button>
        <button class="dh-cam-tool" data-act="cam-snap" title="保存快照">${icon('download')}</button>
        <button class="dh-btn ghost" data-act="cam-full-close">${icon('close')}关闭 (Esc)</button>
      </div>
    </div>
    <div class="dh-cam-lightbox-body" data-stop="1">
      ${hasLiveVideo
        ? '<video id="dh-lightbox-video" autoplay muted playsinline></video>'
        : (src ? `<img id="dh-lightbox-img" src="${escapeHtml(src)}" alt="全屏摄像头画面">` : '<span style="color:#a0a4b8">暂无可用画面</span>')}
    </div>
  </div>`;
}

function renderLibraryModal() {
  if (!libModal) return '';
  const items = Array.isArray(libModal.files) ? libModal.files : [];
  return `<div class="dh-modal" data-act="lib-backdrop">
    <div class="dh-modal-card" data-stop="1">
      <div class="dh-modal-head">
        <h2>从模型库选择切片文件发送</h2>
        <button class="dh-icon-btn" data-act="lib-close">${icon('close')}</button>
      </div>
      <div class="dh-modal-body">
        ${items.length ? `<div class="dh-lib-list">${items.map((it) => `
          <div class="dh-lib-item">
            <div class="dh-lib-item-info">
              <b>${escapeHtml(it.name || it.fileName || '未命名')}</b>
              <small>${escapeHtml(it.path || '')}</small>
            </div>
            <button class="dh-btn primary" data-act="lib-send" data-path="${escapeHtml(it.path || '')}">发送</button>
          </div>`).join('')}</div>` : '<div class="dh-modal-note">切片库中还没有可直接发送的 .gcode / .gcode.3mf 文件。</div>'}
      </div>
    </div>
  </div>`;
}

function miniChartSvg(m) {
  if (!m || !Array.isArray(m.series)) return '';
  const paths = m.series.filter((s) => s.path).map((s) =>
    `<path d="${s.path}" fill="none" stroke="${s.color}" stroke-width="${s.dashed ? 1.2 : 1.8}" ${s.dashed ? 'stroke-dasharray="4 3"' : ''} stroke-linejoin="round" stroke-linecap="round"/>`
  ).join('');
  if (!paths) return '';
  return `<svg viewBox="0 0 ${m.width} ${m.height}" role="img" aria-label="温度与进度趋势">
    <rect x="${m.plot.x}" y="${m.plot.y}" width="${m.plot.w}" height="${m.plot.h}" fill="none" stroke="rgba(100,116,139,.18)"/>
    ${paths}
  </svg>`;
}

async function loadMiniChart(id) {
  if (!id || !hub || hub.hidden) return;
  const cached = chartCache.get(id);
  if (cached && (Date.now() - cached.at < 15000)) return;
  try {
    const res = await api.monitorChart(id);
    if (!res || !res.model || !Array.isArray(res.model.series) || !res.model.series.some((s) => s.points && s.points.length)) {
      chartCache.set(id, { at: Date.now(), html: '<div class="dh-chart-empty">暂无历史采样曲线</div>' });
    } else {
      const svg = miniChartSvg(res.model);
      chartCache.set(id, {
        at: Date.now(),
        html: svg || '<div class="dh-chart-empty">采样点积累中…</div>',
      });
    }
    if (selectedId === id && hub && !hub.hidden) {
      const box = hub.querySelector('#dh-chart-box');
      if (box) box.innerHTML = chartCache.get(id).html;
    }
  } catch (_) {}
}

/** 识别 MJPEG / 持续流地址：这类地址交给 <img> 自己持续解码，不再逐帧轮询；跳过 WebRTC/HLS/屏幕等非图片流 */
function cameraStreamOf(p, st) {
  const cam = st && st.camera;
  const candidates = [];
  if (cam && cam.kind !== 'frame' && cam.streamUrl) candidates.push(String(cam.streamUrl));
  const raw = String((cam && (cam.streamUrl || cam.snapshotUrl)) || (p && p.cameraUrl) || '');
  if (raw) candidates.push(raw);
  const now = Date.now();
  const pid = (p && p.id) || '';
  for (const cand of candidates) {
    if (!cand || NON_IMAGE_STREAM_RE.test(cand)) continue;
    const isStream = /(?:\.mjpe?g(?:$|[?#])|action=stream|[?&]stream(?:=|&|$)|multipart|x-mixed-replace)/i.test(cand)
      || /\/stream(?:[/?#]|$)/i.test(cand);
    if (!isStream) continue;
    if (pid && (camFailedStreams.get(pid + '|' + cand) || 0) > now) continue;
    return cand;
  }
  return '';
}

function clearCamFailures(id) {
  if (!id) { camFailedStreams.clear(); return; }
  const prefix = id + '|';
  for (const k of Array.from(camFailedStreams.keys())) {
    if (k.startsWith(prefix)) camFailedStreams.delete(k);
  }
}

function setCameraTag(box, text) {
  const tag = box && box.querySelector('.dh-camera-tag');
  if (tag) tag.textContent = text;
}

/** 固定复用同一个 <img>，只换 src；避免每帧重建 DOM 导致闪一下 */
function ensureCameraImg(box, tagText) {
  let img = box.querySelector('img.dh-cam-img');
  if (!img) {
    box.innerHTML = '<span class="dh-camera-tag">' + escapeHtml(tagText) + '</span>' +
      '<img class="dh-cam-img" alt="打印机摄像头">';
    img = box.querySelector('img.dh-cam-img');
  } else {
    setCameraTag(box, tagText);
  }
  return img;
}

/** 重画后把上一帧或运行中的视频节点无感贴回新 DOM，避免画面白一下或重连 WebRTC */
function restoreCameraFrame() {
  if (!hub) return;
  const box = hub.querySelector('#dh-camera');
  if (!box) return;
  if (activeVideoEl && activeVideoForId === selectedId && (activeVideoEl.srcObject || activeVideoEl.src)) {
    box.classList.remove('is-empty');
    box.innerHTML = '<span class="dh-camera-tag">' + escapeHtml(activeVideoTag || 'WebRTC') + '</span>';
    box.appendChild(activeVideoEl);
    activeVideoEl.play().catch(() => {});
    syncLightboxVideo();
    return;
  }
  if (!camLast || camLast.id !== selectedId) return;
  box.classList.remove('is-empty');
  const img = ensureCameraImg(box, camLast.tag || 'CAM');
  if (img.src !== camLast.src) img.src = camLast.src;
}

function cameraEmpty(box, html) {
  if (!box) return;
  box.classList.add('is-empty');
  box.innerHTML = '<span class="dh-camera-tag">CAM</span><div class="dh-camera-empty">' +
    icon('image') + '<span>' + html + '</span></div>';
}

function setCamModeLabel(text) {
  camModeText = text || '';
  const el = hub && hub.querySelector('#dh-cam-mode-label');
  if (el && camModeText) el.textContent = camModeText;
}

function stopActiveVideo() {
  activeVideoEpoch++;
  if (activeVideoRetryTimer) { clearTimeout(activeVideoRetryTimer); activeVideoRetryTimer = null; }
  if (activeVideoPc) {
    try { activeVideoPc.close(); } catch (_) {}
    activeVideoPc = null;
  }
  if (activeVideoEl) {
    try {
      activeVideoEl.pause();
      activeVideoEl.srcObject = null;
      activeVideoEl.removeAttribute('src');
      activeVideoEl.load();
    } catch (_) {}
    activeVideoEl = null;
  }
  activeVideoStreamInfo = null;
  activeVideoForId = '';
  camModeText = '';
}

function ensureCameraVideo(box, tagText) {
  let video = box.querySelector('video.dh-cam-video');
  if (!video) {
    box.innerHTML = '<span class="dh-camera-tag">' + escapeHtml(tagText) + '</span>' +
      '<video class="dh-cam-video" autoplay muted playsinline></video>';
    video = box.querySelector('video.dh-cam-video');
  } else {
    setCameraTag(box, tagText);
  }
  return video;
}

function syncLightboxVideo() {
  if (!camFullscreen || !hub || !activeVideoEl) return;
  const lv = hub.querySelector('#dh-lightbox-video');
  if (!lv) return;
  if (activeVideoEl.srcObject) {
    if (lv.srcObject !== activeVideoEl.srcObject) {
      lv.removeAttribute('src');
      lv.srcObject = activeVideoEl.srcObject;
      lv.play().catch(() => {});
    }
  } else if (activeVideoEl.src && lv.src !== activeVideoEl.src) {
    lv.srcObject = null;
    lv.src = activeVideoEl.src;
    lv.play().catch(() => {});
  }
}

async function negotiateWebRtc(stream, pc, timeoutMs = 4500) {
  pc.addTransceiver('video', { direction: 'recvonly' });
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') return resolve();
    const timer = setTimeout(resolve, 1500);
    const onState = () => {
      if (pc.iceGatheringState === 'complete') {
        clearTimeout(timer);
        pc.removeEventListener('icegatheringstatechange', onState);
        resolve();
      }
    };
    pc.addEventListener('icegatheringstatechange', onState);
  });
  const sdp = (pc.localDescription && pc.localDescription.sdp) || offer.sdp;
  const ctrl = new AbortController();
  const abortTimer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(stream.webrtcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/sdp' },
      body: sdp,
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error('WebRTC HTTP ' + res.status);
    const answerSdp = await res.text();
    await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
  } finally {
    clearTimeout(abortTimer);
  }
}

async function startGo2rtcPlayback(p, box, stream) {
  stopActiveVideo();
  const epoch = activeVideoEpoch;
  activeVideoForId = p.id;
  activeVideoStreamInfo = stream;

  const isCurrent = () => epoch === activeVideoEpoch && selectedId === p.id && hub && !hub.hidden && !camPaused;

  const playMp4 = () => {
    if (!isCurrent()) return;
    if (activeVideoPc) { try { activeVideoPc.close(); } catch (_) {} activeVideoPc = null; }
    box.classList.remove('is-empty');
    activeVideoTag = 'fMP4';
    const video = ensureCameraVideo(box, 'fMP4');
    activeVideoEl = video;
    setCamModeLabel('fMP4 流畅流');
    video.srcObject = null;
    video.src = stream.mp4Url + (stream.mp4Url.includes('?') ? '&' : '?') + '_t=' + Date.now();
    video.onloadeddata = () => {
      if (!isCurrent()) return;
      box.classList.remove('is-empty');
      syncLightboxVideo();
    };
    video.onerror = () => {
      if (!isCurrent()) return;
      stopActiveVideo();
      cameraEmpty(box, 'go2rtc 流畅流连接失败<br>请确认打印机已开启局域网模式 / 开发者模式，且 322 端口未被隔离');
      activeVideoRetryTimer = setTimeout(() => {
        if (hub && !hub.hidden && selectedId === p.id && !camPaused) startCameraLoop(true);
      }, 6000);
    };
    video.play().catch(() => {});
  };

  // 先试 WebRTC（超低延迟），失败或超时 4.5s 自动无缝切到本地 HTTP fMP4 流畅流
  if (typeof RTCPeerConnection === 'function' && stream.webrtcUrl) {
    box.classList.remove('is-empty');
    activeVideoTag = 'WebRTC';
    const video = ensureCameraVideo(box, 'WebRTC');
    activeVideoEl = video;
    setCamModeLabel('WebRTC 流畅流 · 连接中');
    let switched = false;
    const fallback = () => {
      if (switched || !isCurrent()) return;
      switched = true;
      playMp4();
    };
    const pc = new RTCPeerConnection({ iceServers: [] });
    activeVideoPc = pc;
    const waitTimer = setTimeout(fallback, 4500);
    pc.ontrack = (ev) => {
      if (!isCurrent() || switched) return;
      clearTimeout(waitTimer);
      const ms = (ev.streams && ev.streams[0]) || new MediaStream([ev.track]);
      video.srcObject = ms;
      video.play().catch(() => {});
      setCamModeLabel('WebRTC 流畅流');
      box.classList.remove('is-empty');
      syncLightboxVideo();
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') fallback();
    };
    try {
      await negotiateWebRtc(stream, pc, 4000);
    } catch (_) {
      clearTimeout(waitTimer);
      fallback();
    }
    return;
  }
  playMp4();
}

function renderNeedGo2rtc(box, { error = '' } = {}) {
  if (!box) return;
  box.classList.add('is-empty');
  setCamModeLabel('需要流畅播放器');
  if (go2rtcState.downloading) {
    const pct = Math.max(0, Math.min(100, Number(go2rtcState.percent) || 0));
    const label = go2rtcState.phase === 'extracting'
      ? '正在解压并安装 go2rtc…'
      : ('正在下载流畅播放器 (go2rtc)… ' + (pct ? pct + '%' : '连接中'));
    box.innerHTML = '<span class="dh-camera-tag">WebRTC</span>' +
      '<div class="dh-camera-empty" style="gap:10px;max-width:310px">' +
      '<span>' + escapeHtml(label) + '</span>' +
      '<div style="width:100%;height:6px;border-radius:999px;background:rgba(255,255,255,.16);overflow:hidden">' +
      '<div style="width:' + Math.max(6, pct) + '%;height:100%;background:#10b981;transition:width 180ms ease"></div></div>' +
      '<small style="opacity:.7;font-size:11px">仅约 5 MB，下载一次永久复用，不影响安装包体积</small>' +
      '</div>';
    return;
  }
  const errText = go2rtcState.phase === 'error' ? go2rtcState.message : error;
  const errLine = errText
    ? '<small style="color:#f87171;font-size:11px">' + escapeHtml(errText) + '</small>'
    : '';
  box.innerHTML = '<span class="dh-camera-tag">WebRTC</span>' +
    '<div class="dh-camera-empty" style="gap:10px;max-width:330px">' +
    icon('image') +
    '<span>检测到 H2D / X1 / X2D 等机型（RTSPS 322）<br>安装 <b>go2rtc</b> 后即可流畅观看 WebRTC / fMP4 视频</span>' +
    errLine +
    '<button type="button" class="dh-btn primary" data-act="download-go2rtc" style="margin-top:2px">' +
    (go2rtcState.phase === 'error' ? '重试下载 go2rtc' : '下载流畅播放器 (go2rtc · ~5MB)') +
    '</button>' +
    '<small style="opacity:.68;font-size:11px">同时请在打印机上开启「局域网模式」（部分固件需开启开发者模式）</small>' +
    '</div>';
}

async function startGo2rtcDownload() {
  if (go2rtcState.downloading) return;
  go2rtcState.downloading = true;
  go2rtcState.phase = 'downloading';
  go2rtcState.percent = 0;
  go2rtcState.message = '';
  const box = hub && hub.querySelector('#dh-camera');
  if (box) renderNeedGo2rtc(box);
  try {
    await api.go2rtcDownload();
    go2rtcState.downloading = false;
    go2rtcState.phase = 'done';
    go2rtcState.percent = 100;
    emitToast('success', 'go2rtc 流畅播放器安装完成，正在连接视频流…');
    startCameraLoop(true);
  } catch (e) {
    go2rtcState.downloading = false;
    go2rtcState.phase = 'error';
    go2rtcState.message = (e && e.message) || '下载失败，请检查网络或代理后重试';
    const b2 = hub && hub.querySelector('#dh-camera');
    if (b2) renderNeedGo2rtc(b2);
  }
}

function renderNeedFfmpeg(box) {
  if (!box) return;
  box.classList.add('is-empty');
  if (ffmpegState.downloading) {
    const pct = Math.max(0, Math.min(100, Number(ffmpegState.percent) || 0));
    const label = ffmpegState.phase === 'extracting'
      ? '正在解压并安装 ffmpeg…'
      : ('正在下载解码器 (ffmpeg)… ' + (pct ? pct + '%' : '连接中'));
    box.innerHTML = '<span class="dh-camera-tag">RTSPS</span>' +
      '<div class="dh-camera-empty" style="gap:10px;max-width:300px">' +
      '<span>' + escapeHtml(label) + '</span>' +
      '<div style="width:100%;height:6px;border-radius:999px;background:rgba(255,255,255,.16);overflow:hidden">' +
      '<div style="width:' + Math.max(6, pct) + '%;height:100%;background:#3b82f6;transition:width 180ms ease"></div></div>' +
      '<small style="opacity:.7;font-size:11px">仅下载一次，保存在本地数据目录，不影响安装包体积</small>' +
      '</div>';
    return;
  }
  const errLine = ffmpegState.phase === 'error' && ffmpegState.message
    ? '<small style="color:#f87171;font-size:11px">' + escapeHtml(ffmpegState.message) + '</small>'
    : '';
  box.innerHTML = '<span class="dh-camera-tag">RTSPS</span>' +
    '<div class="dh-camera-empty" style="gap:10px;max-width:320px">' +
    icon('image') +
    '<span>检测到 H2D / X1 / X2D 等机型（RTSPS 322）<br>安装可选解码器后即可观看实时画面</span>' +
    errLine +
    '<button type="button" class="dh-btn primary" data-act="download-ffmpeg" style="margin-top:2px">' +
    (ffmpegState.phase === 'error' ? '重试下载 ffmpeg' : '下载解码器 (ffmpeg)') +
    '</button>' +
    '<small style="opacity:.68;font-size:11px">同时请在打印机上开启「局域网模式」（部分固件需开启开发者模式）</small>' +
    '</div>';
}

async function startFfmpegDownload() {
  if (ffmpegState.downloading) return;
  ffmpegState.downloading = true;
  ffmpegState.phase = 'downloading';
  ffmpegState.percent = 0;
  ffmpegState.message = '';
  const box = hub && hub.querySelector('#dh-camera');
  if (box) renderNeedFfmpeg(box);
  try {
    await api.ffmpegDownload();
    ffmpegState.downloading = false;
    ffmpegState.phase = 'done';
    ffmpegState.percent = 100;
    emitToast('success', 'ffmpeg 解码器安装完成，正在连接摄像头…');
    startCameraLoop(true);
  } catch (e) {
    ffmpegState.downloading = false;
    ffmpegState.phase = 'error';
    ffmpegState.message = (e && e.message) || '下载失败，请检查网络后重试';
    const b2 = hub && hub.querySelector('#dh-camera');
    if (b2) renderNeedFfmpeg(b2);
  }
}

/**
 * 取一帧 / 接上流。返回值是下一次请求的延迟（ms）；返回 null 表示不再轮询。
 * 拓竹机内帧流原生约 2.8–3 秒/帧，上一版固定 10 秒才拉一次，白白放大了卡顿；
 * 现在一帧结束就排下一帧，更新频率接近设备上限。
 */
async function loadCamera(pArg) {
  if (!hub || hub.hidden || camPaused) return null;
  const p = pArg || selectedDevice();
  if (!p) return null;
  const box = hub.querySelector('#dh-camera');
  if (!box) return null;
  const st = statusOf(p.id);
  const url = (st && st.camera && (st.camera.streamUrl || st.camera.snapshotUrl)) || p.cameraUrl || '';
  const mayFrame = p.kind === 'bambu' || p.kind === 'snapmaker' || !!p.cameraUrl;
  if (!url && !mayFrame) {
    cameraEmpty(box, '该协议未发现摄像头，可在添加设备时填写 MJPEG / 快照地址');
    return null;
  }
  // 手填 rtsp:// / rtsps:// 地址直接走 go2rtc 流畅播放；其他非图片流给出明确提示
  const camKind = String((st && st.camera && st.camera.kind) || '').toLowerCase();
  if (p.cameraUrl && /^rtsps?:\/\//i.test(p.cameraUrl)) {
    const r = await api.go2rtcStream(p.id);
    if (selectedId !== p.id) return null;
    if (r && r.ok) {
      await startGo2rtcPlayback(p, box, r);
      return null;
    }
    if (r && r.needGo2rtc) {
      renderNeedGo2rtc(box, { error: r.error || '' });
      return null;
    }
    cameraEmpty(box, escapeHtml((r && r.error) || 'RTSP 流连接失败'));
    return 5000;
  }
  const explicitNonImage = !!(p.cameraUrl && (camKind === 'flv' || NON_IMAGE_STREAM_RE.test(p.cameraUrl)));
  if (explicitNonImage) {
    cameraEmpty(box, '当前摄像头地址是 WebRTC/HLS/FLV 等非图片流，浏览器不能直接内嵌<br>请在编辑设备时改为 RTSP / HTTP 快照 / MJPEG 地址');
    return null;
  }
  if (!mayFrame && url && (camKind === 'rtsp' || camKind === 'flv' || NON_IMAGE_STREAM_RE.test(url))) {
    cameraEmpty(box, '这台机器的画面是 WebRTC/RTSP/FLV，浏览器不能直接内嵌<br>请在添加设备时填写 HTTP 快照 / MJPEG 地址');
    return null;
  }

  // 1) MJPEG 流：<img> 会自己一直接收 multipart 帧，不轮询、不重置 DOM
  const streamUrl = cameraStreamOf(p, st);
  if (streamUrl) {
    const img = ensureCameraImg(box, 'LIVE');
    const src = streamUrl + (streamUrl.includes('?') ? '&' : '?') + '_live=' + Date.now();
    img.onload = () => { box.classList.remove('is-empty'); };
    img.onerror = () => {
      if (selectedId !== p.id) return;
      camFailedStreams.set(p.id + '|' + streamUrl, Date.now() + CAM_STREAM_FAIL_TTL_MS);
      if (mayFrame) {
        // 标记该流地址暂不可用，立刻切到主进程快照/兜底通道，不再死循环重试
        setTimeout(() => {
          if (hub && !hub.hidden && selectedId === p.id) startCameraLoop(true);
        }, 100);
        return;
      }
      cameraEmpty(box, '摄像头流连接失败<br>' + escapeHtml(streamUrl));
      setTimeout(() => {
        if (hub && !hub.hidden && selectedId === p.id) startCameraLoop(true);
      }, 5000);
    };
    img.src = src;
    return null;
  }

  // 2) 普通快照：1.5 秒一刷，比原来的 10 秒跟手；失败时若机型支持兜底取帧则继续走 step 3
  if (url && !NON_IMAGE_STREAM_RE.test(url) && /\.(jpg|jpeg|png)(\?|$)/i.test(url)
      && (camFailedStreams.get(p.id + '|' + url) || 0) <= Date.now()) {
    const bust = url + (url.includes('?') ? '&' : '?') + '_t=' + Date.now();
    const img = ensureCameraImg(box, 'CAM');
    const ok = await new Promise((resolve) => {
      img.onload = () => { box.classList.remove('is-empty'); resolve(true); };
      img.onerror = () => resolve(false);
      img.src = bust;
    });
    if (selectedId !== p.id) return null;
    if (ok) return 1500;
    camFailedStreams.set(p.id + '|' + url, Date.now() + CAM_STREAM_FAIL_TTL_MS);
    if (!mayFrame) {
      cameraEmpty(box, '摄像头地址无法访问<br>' + escapeHtml(url));
      return 5000;
    }
  }

  // 3) 机型自带帧流（拓竹 TCP 6000 / 快造主动抓拍 / 主进程 HTTP 兜底）
  if (!mayFrame) {
    cameraEmpty(box, '该协议未发现摄像头，可在添加设备时填写 MJPEG / 快照地址');
    return null;
  }
  if ((go2rtcState.downloading || ffmpegState.downloading) && p.kind === 'bambu') {
    if (go2rtcState.downloading) renderNeedGo2rtc(box);
    else renderNeedFfmpeg(box);
    return null;
  }
  if (camBusy && camOwner === p.id) return 300;
  camBusy = true;
  camOwner = p.id;
  try {
    const startedAt = Date.now();
    const shot = await api.cameraFrame(p.id);
    camStats.lastMs = Date.now() - startedAt;
    if (selectedId !== p.id) return null;
    if (shot && shot.ok && shot.mode === 'go2rtc' && shot.stream) {
      await startGo2rtcPlayback(p, box, shot.stream);
      return null;
    }
    if (shot && shot.ok && shot.base64) {
      stopActiveVideo();
      if (!shot.cached) camStats.frames++;
      const isRtsp = shot.source === 'bambu-rtsp';
      setCamModeLabel(isRtsp ? 'RTSPS 实时帧 · ~3 fps' : (p.kind === 'bambu' ? '机内流 · 约 3 秒/帧' : '实时快照 · 约 1~2 秒/帧'));
      const tag = (isRtsp ? 'RTSPS' : 'CAM') + (shot.staleSec ? ' · ' + Math.round(shot.staleSec) + 's 前' : '');
      const img = ensureCameraImg(box, tag);
      img.onload = () => { box.classList.remove('is-empty'); };
      const src = 'data:image/jpeg;base64,' + shot.base64;
      camLast = { id: p.id, src, tag };
      if (img.src !== src) { img.src = src; camStats.shown++; }
      const lb = camFullscreen ? hub.querySelector('#dh-lightbox-img') : null;
      if (lb && lb.src !== src) lb.src = src;
      // 直播缓存命中时不用急着再问；RTSPS 约 3 fps 刷新，A1/P1 保持 500~800ms。
      if (isRtsp) return shot.cached ? 350 : 300;
      return shot.cached ? 800 : (p.kind === 'snapmaker' ? 1200 : 500);
    }
    stopActiveVideo();
    if (shot && shot.needGo2rtc) {
      renderNeedGo2rtc(box, { error: shot.error || '' });
      return null;
    }
    if (shot && shot.needFfmpeg) {
      renderNeedFfmpeg(box);
      return null;
    }
    const reason = String((shot && shot.error) || '').trim();
    cameraEmpty(box, reason
      ? (escapeHtml(reason) + '<br>可在编辑设备时填写 HTTP 快照 / MJPEG 地址')
      : '已连接，但暂时取不到画面<br>可在添加设备时填写摄像头地址');
    return 5000;
  } catch (e) {
    if (selectedId !== p.id) return null;
    const reason = String((e && e.message) || '').trim();
    cameraEmpty(box, reason
      ? (escapeHtml(reason) + '<br>可填写 MJPEG / 快照地址')
      : '这台设备没有可用的取帧方式<br>可填写 MJPEG / 快照地址');
    return 5000;
  } finally {
    camBusy = false;
    camOwner = '';
  }
}

/** 摄像头轮询调度：上一帧结束才排下一帧；窗口隐藏或切入农场时暂停，避免白占 CPU 与带宽 */
function startCameraLoop(force = false) {
  if (!isHubVisible()) { stopCameraLoop(); return; }
  const p = selectedDevice();
  if (!p) { stopCameraLoop(); return; }
  if (!force && activeVideoEl && activeVideoForId === p.id && hub.contains(activeVideoEl)) return;
  if (!force && camLooping && camForId === p.id) return;
  stopCameraLoop();
  camForId = p.id;
  camLooping = true;
  camStats.starts++;
  const epoch = ++camEpoch;
  const tick = async () => {
    camTimer = null;
    if (epoch !== camEpoch || !isHubVisible()) { camLooping = false; return; }
    let next = null;
    try { next = await loadCamera(p); } catch (_) { next = 5000; }
    if (epoch !== camEpoch || !isHubVisible()) { camLooping = false; return; }
    if (next == null) { camLooping = false; return; }
    camTimer = setTimeout(tick, Math.max(150, Number(next) || 1000));
  };
  tick();
}

function stopCameraLoop() {
  camEpoch++;
  camLooping = false;
  if (camTimer) { clearTimeout(camTimer); camTimer = null; }
  stopActiveVideo();
  camForId = '';
  camBusy = false;
  camOwner = '';
}

// ------------------------------------------------------------------ 扫描

/** 扫描入口统一走这里：走查可用 __printshelfDiscoverOverride 注入结果，避免依赖真实网络。 */
async function discover(opts) {
  const f = typeof window !== 'undefined' ? window.__printshelfDiscoverOverride : null;
  if (typeof f === 'function') return await f(opts);
  return api.printersDiscover(opts || {});
}

async function scan() {
  if (scanning) return;
  scanning = true;
  scanNote = '正在并发探测本网段…';
  paint();
  try {
    const found = await discover({});
    scanResults = Array.isArray(found) ? found : [];
    const auto = scanResults.filter((d) => d.added).length;
    scanNote = `共 ${scanResults.length} 台；${auto} 台已在列表。协议识别来源见卡片标签。`;
    if (scanResults.length === 0) scanNote = '没有响应。检查网段、防火墙，或打印机未开局域网模式。';
    emitToast('success', `扫描完成：发现 ${scanResults.length} 台打印机`);
    await refreshAll();
  } catch (e) {
    scanResults = [];
    scanNote = (e && e.message) || '扫描失败';
    emitToast('error', scanNote);
    paint();
  } finally {
    scanning = false;
    paint();
  }
}

async function addResult(idx) {
  const d = scanResults && scanResults[idx];
  if (!d) return;
  // 缺访问码 / 序列号 / Check Code 的品牌不硬加一个连不上的空配置，直接打开带预填的手动弹窗
  if (d.needs && d.needs.length) {
    const saved = devices.find((p) => !!d.serial && p.kind === d.kind && p.serial === d.serial && p.accessCode);
    // 扫描已经拿到访问码（拓竹从 Bambu Studio 配置读到了）就没有要填的东西，直接连
    const code = d.accessCode || (saved && saved.accessCode) || '';
    if (code && d.serial) {
      try {
        await api.printerAdd({
          kind: d.kind, adapter: d.adapter || '', name: d.name || saved?.name || d.host,
          ip: d.host, port: d.port || 0, model: d.model || '', serial: d.serial,
          accessCode: code, cameraUrl: d.cameraUrl || '',
        });
        emitToast('success', '已添加 ' + (d.name || d.host) + '（访问码取自本机 Bambu Studio 配置）');
        await refreshAll();
        selectedId = devices.find((p) => p.ip === d.host)?.id || selectedId;
        paint();
      } catch (e) {
        emitToast('error', (e && e.message) || '添加失败');
      }
      return;
    }
    openManual({
      brand: d.kind, adapter: d.adapter, ip: d.host, port: d.port,
      name: d.name || (saved && saved.name), serial: d.serial,
      accessCode: code, cameraUrl: d.cameraUrl,
    });
    return;
  }
  try {
    await api.printerAdd({
      kind: d.kind || d.brand,
      adapter: d.adapter || '',
      name: d.name || d.brandLabel || d.host,
      ip: d.host,
      port: d.port || 0,
      model: d.model || '',
      serial: d.serial || '',
      accessCode: d.accessCode || '',
      cameraUrl: d.cameraUrl || '',
    });
    emitToast('success', '已添加 ' + (d.name || d.host));
    await refreshAll();
    selectedId = devices.find((p) => p.ip === d.host)?.id || selectedId;
    paint();
  } catch (e) {
    emitToast('error', (e && e.message) || '添加失败');
  }
}

// ------------------------------------------------------------------ 操作

async function doAction(cmd) {
  if (!selectedId) return;
  // 停止打印不可逆（已打的部分不能自动续打）：必须二次确认后才发命令。
  // 暂停/继续是可逆的轻动作，不打断。
  if (cmd === 'stop') {
    const p = devices.find((d) => d.id === selectedId) || {};
    const ok = await confirmDialog({
      title: '停止这台打印机的当前任务',
      message: '确定要停止「' + (p.name || p.ip || '这台打印机') + '」正在打印的任务吗？',
      detail: '打印机会立即停止，已经打印的部分不会自动续打。这个操作由你确认后才会发送，本工具不会自动停止任何任务。',
      confirmText: '停止打印',
      cancelText: '继续打印',
      danger: true,
    });
    if (!ok) return;
  }
  try {
    const r = await api.printerAction(selectedId, cmd);
    if (r && r.ok === false) throw new Error(r.message || '操作失败');
    emitToast('success', cmd === 'pause' ? '已发送暂停' : (cmd === 'resume' ? '已发送继续' : '已发送停止'));
    setTimeout(() => refreshAll(), 900);
  } catch (e) {
    emitToast('error', (e && e.message) || '操作失败');
  }
}

async function applyTemp() {
  if (!selectedId) return;
  const nz = hub.querySelector('#dh-temp-nozzle')?.value;
  const bd = hub.querySelector('#dh-temp-bed')?.value;
  const headEl = hub.querySelector('#dh-temp-head');
  const payload = {};
  if (String(nz).trim() !== '') payload.nozzle = Number(nz);
  if (String(bd).trim() !== '') payload.bed = Number(bd);
  if (headEl && String(headEl.value).trim() !== '') payload.headIndex = Number(headEl.value);
  if (payload.nozzle === undefined && payload.bed === undefined) {
    emitToast('info', '先填一个目标温度');
    return;
  }
  if ((payload.nozzle !== undefined && (!Number.isFinite(payload.nozzle) || payload.nozzle < 0 || payload.nozzle > 320)) ||
      (payload.bed !== undefined && (!Number.isFinite(payload.bed) || payload.bed < 0 || payload.bed > 120))) {
    emitToast('error', '温度超出范围：喷头 0–320°C，热床 0–120°C');
    return;
  }
  try {
    await api.printerSetTemp(selectedId, payload);
    emitToast('success', '温度指令已发送');
    setTimeout(() => refreshAll(), 900);
  } catch (e) {
    emitToast('error', (e && e.message) || '温度设定失败');
  }
}

async function applyTempPreset(nozzle, bed) {
  if (!selectedId) return;
  if (nozzle === 0 && bed === 0) {
    const ok = await confirmDialog({
      title: '确认一键降温',
      message: '将喷头和热床目标温度都设为 0°C？',
      confirmText: '确认降温',
      cancelText: '取消',
    });
    if (!ok) return;
  }
  try {
    await api.printerSetTemp(selectedId, { nozzle, bed });
    emitToast('success', nozzle === 0 ? '已发送降温指令' : `已应用温度预设 ${nozzle}°C / ${bed}°C`);
    setTimeout(() => refreshAll(), 900);
  } catch (e) {
    emitToast('error', (e && e.message) || '预设应用失败');
  }
}

async function sendFromFile(filePath, targetId = selectedId) {
  if (!targetId || !filePath) return;
  if (!isPrinterUnlocked(targetId)) {
    emitToast('info', '设备已锁定防误触，请先点击右上角锁图标解锁');
    return;
  }
  if (!/\.(gcode|gco|3mf)$/i.test(filePath)) {
    emitToast('error', '只支持发送 .gcode / .gco / .3mf 文件');
    return;
  }
  const p = devices.find((d) => d.id === targetId) || {};
  const st = statusOf(targetId);
  let extraOpts = {};
  if (p.kind === 'bambu') {
    const bambuOpts = await resolveBambuSendOpts({
      fileName: filePath.split(/[\\/]/).pop() || filePath,
      printer: p,
      snapshot: st,
    });
    if (!bambuOpts) return;
    extraOpts = {
      useAms: bambuOpts.useAms,
      amsMapping: bambuOpts.amsMapping,
      bedLeveling: bambuOpts.bedLeveling,
      flowCalibration: bambuOpts.flowCalibration,
      timelapse: bambuOpts.timelapse,
    };
  } else {
    const ok = await confirmDialog({
      title: '发送切片任务并打印（BETA）',
      message: `确定发送到「${p.name || p.ip || '打印机'}」吗？`,
      detail: filePath,
      confirmText: '发送并打印',
      cancelText: '取消',
    });
    if (!ok) return;
  }
  try {
    const r = await api.printerSendJob(targetId, filePath, { start: true, ...extraOpts });
    emitToast('success', '已上传' + (r && r.started ? '并开始打印' : '，请在机器上开始'));
    setTimeout(() => refreshAll(), 1400);
  } catch (e) {
    emitToast('error', (e && e.message) || '发送失败');
  }
}

async function openLibraryModal() {
  try {
    const res = await api.slicedList({ limit: 50 });
    const rows = Array.isArray(res) ? res : ((res && res.items) || []);
    libModal = { files: rows.filter((x) => x && x.path) };
    paint();
  } catch (e) {
    emitToast('error', (e && e.message) || '读取切片库失败');
  }
}

async function toggleLight() {
  if (!selectedId) return;
  const st = statusOf(selectedId);
  const cur = (st && typeof st.light === 'boolean') ? st.light : !!localLight.get(selectedId);
  const next = !cur;
  try {
    await api.printerSetLight(selectedId, next);
    localLight.set(selectedId, next);
    if (st && typeof st === 'object') st.light = next;
    emitToast('success', next ? '已开启照明' : '已关闭照明');
    paint();
  } catch (e) {
    emitToast('error', (e && e.message) || '照明控制失败');
  }
}

async function doMotion(el) {
  if (!selectedId || !el) return;
  const m = el.getAttribute('data-m');
  const axis = el.getAttribute('data-axis');
  const delta = Number(el.getAttribute('data-delta'));
  try {
    await api.printerMotion(selectedId, { action: m, axis, delta, axes: 'XYZ' });
    emitToast('success', m === 'home' ? '已发送回零指令' : (m === 'zOffset' ? `Z-Offset 已微调 ${delta > 0 ? '+' : ''}${delta}mm` : `${axis} 轴移动 ${delta > 0 ? '+' : ''}${delta}mm`));
  } catch (e) {
    emitToast('error', (e && e.message) || '运动控制失败');
  }
}

async function doEmergencyStop() {
  const p = selectedDevice();
  if (!p) return;
  const ok = await confirmDialog({
    title: '固件急停（M112）',
    message: `确定立即对「${p.name || p.ip}」执行急停吗？`,
    detail: '会立即切断电机与加热器电源，打印任务无法恢复，之后通常需要重启固件才能继续使用。',
    confirmText: '立即急停',
    cancelText: '取消',
    danger: true,
  });
  if (!ok) return;
  try {
    await api.printerEmergencyStop(p.id);
    emitToast('warn', '已发送急停指令');
    setTimeout(() => refreshAll(), 900);
  } catch (e) {
    emitToast('error', (e && e.message) || '急停失败');
  }
}

async function loadOnboardFiles() {
  if (!selectedId) return;
  try {
    const list = await api.printerFiles(selectedId, 30);
    onboardFiles.set(selectedId, Array.isArray(list) ? list : []);
    paint();
  } catch (e) {
    emitToast('error', (e && e.message) || '读取机载文件失败');
  }
}

async function startOnboardFile(fileName) {
  if (!selectedId || !fileName) return;
  const ok = await confirmDialog({
    title: '启动机载打印任务',
    message: `确定开始打印机载文件「${fileName}」吗？`,
    confirmText: '开始打印',
    cancelText: '取消',
  });
  if (!ok) return;
  try {
    await api.printerStartFile(selectedId, fileName);
    emitToast('success', '已启动机载任务');
    setTimeout(() => refreshAll(), 1000);
  } catch (e) {
    emitToast('error', (e && e.message) || '启动失败');
  }
}

async function runKlipperMacro() {
  if (!selectedId) return;
  const name = hub.querySelector('#dh-klipper-macro')?.value?.trim();
  if (!name) { emitToast('info', '请先输入宏名称'); return; }
  try {
    await api.printerKlipperAction(selectedId, { type: 'macro', name });
    emitToast('success', `已执行宏 ${name}`);
  } catch (e) {
    emitToast('error', (e && e.message) || '执行宏失败');
  }
}

async function excludeKlipperObject() {
  if (!selectedId) return;
  const name = hub.querySelector('#dh-klipper-exclude')?.value?.trim();
  if (!name) { emitToast('info', '请先输入要跳过的对象名称'); return; }
  const ok = await confirmDialog({
    title: '跳过打印对象',
    message: `确定在当前打印中跳过对象「${name}」吗？`,
    confirmText: '确认跳过',
    cancelText: '取消',
    danger: true,
  });
  if (!ok) return;
  try {
    await api.printerKlipperAction(selectedId, { type: 'excludeObject', name });
    emitToast('success', `已跳过对象 ${name}`);
  } catch (e) {
    emitToast('error', (e && e.message) || '跳过对象失败');
  }
}

async function saveCamSnapshot() {
  const p = selectedDevice();
  let src = '';
  const vid = hub && hub.querySelector('#dh-camera video.dh-cam-video');
  if (vid && vid.videoWidth > 0 && vid.videoHeight > 0) {
    try {
      const c = document.createElement('canvas');
      c.width = vid.videoWidth;
      c.height = vid.videoHeight;
      c.getContext('2d').drawImage(vid, 0, 0, c.width, c.height);
      src = c.toDataURL('image/jpeg', 0.92);
    } catch (_) {}
  }
  if (!src) {
    src = (camLast && camLast.src) || hub.querySelector('#dh-camera img.dh-cam-img')?.src || '';
  }
  if (!src.startsWith('data:image/')) {
    emitToast('info', '当前画面尚未就绪，稍后再试');
    return;
  }
  try {
    const r = await api.cameraSnapshotSave({ dataUrl: src, name: (p && (p.name || p.ip)) || 'printer' });
    if (r && r.ok) emitToast('success', '已保存快照');
  } catch (e) {
    emitToast('error', (e && e.message) || '保存快照失败');
  }
}

async function sendJob() {
  if (!selectedId) return;
  try {
    const file = await api.printerPickFile();
    if (!file) return;
    await sendFromFile(file, selectedId);
  } catch (e) {
    emitToast('error', (e && e.message) || '发送失败');
  }
}

async function testConn() {
  if (!selectedId) return;
  emitToast('info', '正在测试连接…');
  try {
    const r = await api.printerTest(selectedId);
    emitToast(r && r.ok ? 'success' : 'error', (r && r.message) || '测试完成');
    await refreshAll();
  } catch (e) {
    emitToast('error', (e && e.message) || '测试失败');
  }
}

async function removeDevice(pArg) {
  const p = pArg || selectedDevice();
  if (!p) return;
  const ok = await confirmDialog({
    title: '移除设备',
    message: '确定从列表移除「' + (p.name || p.ip) + '」吗？',
    detail: '只删除本机保存的连接信息，不会重置打印机，也不影响它正在进行的打印任务。',
    confirmText: '移除设备',
    cancelText: '取消',
    danger: true,
  });
  if (!ok) return;
  try {
    await api.printerRemove(p.id);
    selectedId = null;
    emitToast('success', '已移除');
    await refreshAll();
  } catch (e) {
    emitToast('error', (e && e.message) || '移除失败');
  }
}

/** 移除离线设备：按快照判定，离线机器也能移除；离线不等于坏，之后可重新添加 */
async function pruneOffline() {
  const targets = offlineDevices();
  if (!targets.length) {
    emitToast('info', '当前没有离线的设备');
    return;
  }
  const ok = await confirmDialog({
    title: '移除离线设备（只删本机配置）',
    message: '移除 ' + targets.length + ' 台当前离线设备？',
    detail: '只删除本工具保存的连接信息，不会重置打印机，也不影响它正在打印的任务。离线可能只是 Wi-Fi 掉线，之后可以随时重新扫描添加。',
    items: targets.map(deviceLabel),
    confirmText: '移除这些设备',
    cancelText: '不移除，返回',
    danger: true,
  });
  if (!ok) return;
  let removed = 0;
  const failed = [];
  for (const p of targets) {
    try { await api.printerRemove(p.id); removed++; } catch (e) { failed.push(deviceLabel(p) + '：' + ((e && e.message) || '移除失败')); }
  }
  if (selectedId && !devices.some((p) => p.id === selectedId)) selectedId = null;
  emitToast(removed ? 'success' : 'warn', removed
    ? ('已移除 ' + removed + ' 台' + (failed.length ? '，' + failed.length + ' 台失败' : ''))
    : (failed[0] || '没有移除成功'));
  await refreshAll();
}

/**
 * 一键整理：扫描局域网 → 列出可添加的新设备和可移除的离线设备 → 确认后一次执行。
 * 扫描时还能连上的 IP 即使旧快照是离线，也不列入移除清单，避免误删。
 */
async function tidyDevices() {
  if (scanning) return;
  scanning = true;
  scanNote = '正在扫描局域网并整理设备…';
  paint();
  let found = [];
  try {
    found = (await discover({})) || [];
    scanResults = Array.isArray(found) ? found : [];
  } catch (e) {
    found = [];
    emitToast('warn', (e && e.message) || '扫描失败，仍可整理已有离线设备');
  } finally {
    scanning = false;
    paint();
  }

  const foundIps = new Set(found.map((d) => String((d && d.host) || '').trim()).filter(Boolean));
  const knownIps = new Set(devices.map((p) => String((p && p.ip) || '').trim()).filter(Boolean));
  // 缺访问码/序列号的品牌（拓竹、闪铸）不进批量添加：硬加一个空配置只会显示离线
  const addList = found.filter((d) => {
    const ip = String((d && d.host) || '').trim();
    if (!ip || knownIps.has(ip)) return false;
    if (!d.kind || d.kind === 'unknown') return false;
    if (d.extra && (d.extra.legacyTcp || d.extra.privateProtocol)) return false;
    return !(d.needs && d.needs.length);
  });
  const needManual = found.filter((d) => {
    const ip = String((d && d.host) || '').trim();
    return ip && !knownIps.has(ip) && d.kind && d.kind !== 'unknown' && d.needs && d.needs.length;
  });
  const removeList = devices.filter((p) => isOffline(p) && !foundIps.has(String((p && p.ip) || '').trim()));

  if (!addList.length && !removeList.length) {
    await refreshAll();
    emitToast('info', needManual.length
      ? ('没有可直接添加的设备；' + needManual.length + ' 台需要手填访问码，请点「连接」')
      : '没有需要添加或移除的设备');
    return;
  }

  const items = []
    .concat(addList.map((d) => '添加 · ' + d.name + '（' + d.host + '）'))
    .concat(removeList.map((p) => '移除 · ' + deviceLabel(p)));
  const ok = await confirmDialog({
    title: '一键整理设备',
    message: '准备添加 ' + addList.length + ' 台、移除 ' + removeList.length + ' 台设备',
    detail: '移除只删除本工具保存的连接信息，不会重置打印机，也不影响正在打印的任务；清单外的设备不会被动到。'
      + (needManual.length ? '另有 ' + needManual.length + ' 台需要访问码，未列入本次批量添加。' : ''),
    items,
    confirmText: '按这个清单整理',
    cancelText: '先不整理',
    danger: removeList.length > 0,
  });
  if (!ok) return;

  let added = 0;
  let removed = 0;
  const failed = [];
  for (const d of addList) {
    try {
      await api.printerAdd({
        kind: d.kind, adapter: d.adapter || '', name: d.name || d.brandLabel || d.host,
        ip: d.host, port: d.port || 0, model: d.model || '',
        serial: d.serial || '', accessCode: d.accessCode || '', cameraUrl: d.cameraUrl || '',
      });
      added++;
    } catch (e) { failed.push('添加 ' + d.host + '：' + ((e && e.message) || '失败')); }
  }
  for (const p of removeList) {
    try { await api.printerRemove(p.id); removed++; } catch (e) { failed.push('移除 ' + deviceLabel(p) + '：' + ((e && e.message) || '失败')); }
  }
  emitToast(failed.length ? 'warn' : 'success',
    '已添加 ' + added + ' 台、移除 ' + removed + ' 台' + (failed.length ? '，' + failed.length + ' 项失败' : ''));
  scanNote = '整理完成：新增 ' + added + ' 台，移除 ' + removed + ' 台。';
  await refreshAll();
}

// ------------------------------------------------------------------ 手动添加

function openManual(prefill) {
  const b = BRANDS[0];
  modal = {
    editId: '',
    brand: (prefill && prefill.brand) || 'anycubic',
    protocol: (prefill && prefill.adapter) || b.protocols[0].id,
    ip: (prefill && prefill.ip) || '',
    name: (prefill && prefill.name) || '',
    port: (prefill && prefill.port) || '',
    serial: (prefill && prefill.serial) || '',
    code: (prefill && prefill.accessCode) || '',
    cam: (prefill && prefill.cameraUrl) || '',
  };
  if (prefill && prefill.brand) {
    const bb = BRANDS.find((x) => x.id === prefill.brand);
    if (bb) {
      const wantAdapter = prefill.adapter || '';
      const wantPort = Number(prefill.port) || 0;
      const proto = bb.protocols.find((p) => (p.adapter || p.id) === wantAdapter && (!wantPort || p.port === wantPort))
        || bb.protocols.find((p) => (p.adapter || p.id) === wantAdapter)
        || bb.protocols[0];
      modal.protocol = proto.id;
      modal.port = prefill.port || proto.port;
    }
  }
  paint();
}

function openEdit(p) {
  if (!p) return;
  openManual({
    brand: p.kind,
    adapter: p.adapter,
    ip: p.ip,
    name: p.name,
    port: p.port,
    serial: p.serial,
    accessCode: p.accessCode,
    cameraUrl: p.cameraUrl,
  });
  if (modal) modal.editId = p.id;
  paint();
}

function readModal() {
  if (!modal) return;
  modal.brand = hub.querySelector('#dh-m-brand')?.value || modal.brand;
  modal.protocol = hub.querySelector('#dh-m-protocol')?.value || modal.protocol;
  modal.ip = hub.querySelector('#dh-m-ip')?.value || '';
  modal.name = hub.querySelector('#dh-m-name')?.value || '';
  modal.port = hub.querySelector('#dh-m-port')?.value || '';
  modal.serial = hub.querySelector('#dh-m-serial')?.value || '';
  modal.code = hub.querySelector('#dh-m-code')?.value || '';
  modal.cam = hub.querySelector('#dh-m-cam')?.value || '';
}

async function saveModal() {
  readModal();
  const err = hub.querySelector('#dh-m-error');
  const b = BRANDS.find((x) => x.id === modal.brand) || BRANDS[0];
  const proto = b.protocols.find((p) => p.id === modal.protocol) || b.protocols[0];
  if (!String(modal.ip || '').trim()) {
    if (err) err.textContent = 'IP 地址不能为空';
    return;
  }
  if (modal.brand === 'bambu' && (!modal.serial || !modal.code)) {
    if (err) err.textContent = '拓竹需要序列号和 8 位访问码';
    return;
  }
  if (modal.brand === 'flashforge' && (!modal.serial || !modal.code)) {
    if (err) err.textContent = '闪铸 HTTP API 需要序列号和 Check Code';
    return;
  }
  try {
    const patch = {
      kind: modal.brand,
      adapter: proto.adapter || proto.id,
      name: modal.name || (b.label + ' ' + modal.ip.split('.').pop()),
      ip: modal.ip.trim(),
      port: Number(modal.port) || proto.port,
      serial: modal.serial.trim(),
      accessCode: modal.code.trim(),
      cameraUrl: modal.cam.trim(),
    };
    if (modal.editId) {
      const editId = modal.editId;
      await api.printerUpdate(editId, patch);
      clearCamFailures(editId);
      modal = null;
      emitToast('success', '已更新设备配置');
      await refreshAll();
      paint();
      startCameraLoop(true);
      return;
    }
    await api.printerAdd({ ...patch, model: '' });
    const host = modal.ip.trim();
    modal = null;
    emitToast('success', '已添加，等待首次状态');
    await refreshAll();
    selectedId = devices.find((p) => p.ip === host)?.id || selectedId;
    paint();
  } catch (e) {
    if (err) err.textContent = (e && e.message) || (modal && modal.editId ? '更新失败' : '添加失败');
  }
}

// ------------------------------------------------------------------ 改名 / 右键菜单

let suppressClickUntil = 0;

/** 选中某台设备并让监控台标题原地变成输入框（右键菜单与点击标题共用） */
function startInlineRename(id) {
  const target = id || selectedId;
  if (!target || !devices.some((p) => p.id === target)) return;
  if (target !== selectedId) {
    selectedId = target;
    camLast = null;
  }
  renamingId = target;
  paint();
  const inp = hub && hub.querySelector('#dh-rename-input');
  if (inp) { inp.focus(); inp.select(); }
}

function openBrandRenameModal(p) {
  if (!p) return;
  brandModal = { id: p.id, device: p };
  paint();
  const inp = hub && hub.querySelector('#dh-brand-input');
  if (inp) { inp.focus(); inp.select(); }
}

/** 保存标题改名。Enter、失去焦点、点「保存」三条路径都走这里 */
async function saveInlineRename() {
  const p = devices.find((d) => d.id === renamingId) || selectedDevice();
  const inp = hub && hub.querySelector('#dh-rename-input');
  const nextName = String((inp && inp.value) || '').trim();
  if (!p) { renamingId = ''; return; }
  if (!nextName) { emitToast('info', '名称不能为空'); return; }
  if (nextName === String(p.name || '').trim()) {
    // 名字没改就只是退出编辑态，别白写一次盘
    renamingId = '';
    paint();
    return;
  }
  renamingId = '';
  try {
    await api.printerUpdate(p.id, { name: nextName });
    emitToast('success', '已重命名为 ' + nextName);
    await refreshAll();
  } catch (err) {
    emitToast('error', (err && err.message) || '重命名失败');
    paint();
  }
}

async function saveBrandRename() {
  const m = brandModal;
  if (!m) return;
  const p = devices.find((d) => d.id === m.id) || m.device;
  if (!p) { brandModal = null; paint(); return; }
  const inp = hub.querySelector('#dh-brand-input');
  const next = String((inp && inp.value) || '').trim();
  brandModal = null;
  try {
    await api.printerUpdate(p.id, { brandLabel: next });
    emitToast('success', next ? ('品牌显示名已改为 ' + next) : '已恢复默认品牌名');
    await refreshAll();
  } catch (err) {
    emitToast('error', (err && err.message) || '品牌名保存失败');
  }
}

/** 左侧卡片右键：重命名名字 / 重命名品牌 / 删除，复用统一右键菜单组件 */
function onContextMenu(e) {
  const card = e.target && e.target.closest ? e.target.closest('.dh-card[data-id]') : null;
  if (!card || !hub || !hub.contains(card)) return;
  const p = devices.find((d) => d.id === card.getAttribute('data-id'));
  if (!p) return;
  e.preventDefault();
  openMenu(e.clientX, e.clientY, [
    { icon: 'sliders', label: '重命名打印机名字', action: () => startInlineRename(p.id) },
    { icon: 'tag', label: '重命名打印机品牌', action: () => openBrandRenameModal(p) },
    { divider: true },
    { icon: 'trash', label: '删除打印机', danger: true, action: () => removeDeviceById(p.id) },
  ]);
}

function removeDeviceById(id) {
  const p = devices.find((d) => d.id === id);
  if (p) void removeDevice(p);
}

// ------------------------------------------------------------------ 拖拽排序（Pointer Events + FLIP）

const DRAG_THRESHOLD = 5;
let isReordering = false;
let dragState = null;

/** 让位/落位时长按动效档位降级，off 档直接瞬移 */
function reorderTransition(kind) {
  const lv = effectiveLevel();
  if (lv === 'off') return 'none';
  if (lv === 'reduced') return 'transform 180ms ease-out';
  // 'full'：撞位用带一点回弹的曲线，落位稍短一些
  return kind === 'drop'
    ? 'transform 260ms cubic-bezier(0.34, 1.48, 0.64, 1)'
    : 'transform 280ms cubic-bezier(0.34, 1.56, 0.64, 1)';
}

function clearCardMotion(el) {
  if (!el) return;
  el.style.transition = '';
  el.style.transform = '';
}

function onCardPointerDown(e) {
  if (e.button !== 0 || !hub) return;
  if (filterMode !== 'all' || devices.length <= 1) return;
  const card = e.target && e.target.closest ? e.target.closest('.dh-card[data-id]') : null;
  if (!card || !hub.contains(card)) return;
  if (card.classList.contains('is-dragging-card')) return;
  const list = card.closest('.dh-device-list');
  if (!list) return;
  dragState = {
    pointerId: e.pointerId,
    card,
    list,
    startX: e.clientX,
    startY: e.clientY,
    started: false,
  };
}

function beginCardDrag(e) {
  const st = dragState;
  if (!st) return;
  const card = st.card;
  const rect = card.getBoundingClientRect();
  const placeholder = document.createElement('div');
  placeholder.className = 'dh-card-placeholder';
  placeholder.style.height = rect.height + 'px';
  // 占位框先顶在卡片原位，被拖卡片脱离文档流浮起来
  card.parentNode.insertBefore(placeholder, card.nextSibling);
  card.classList.add('is-dragging-card');
  card.style.width = rect.width + 'px';
  card.style.height = rect.height + 'px';
  card.style.left = rect.left + 'px';
  card.style.top = rect.top + 'px';
  card.style.transform = 'translate3d(0, 0, 0) scale(1.03) rotate(-1.2deg)';
  st.list.classList.add('is-reordering');
  st.placeholder = placeholder;
  st.rect = rect;
  st.started = true;
  st.orderBefore = filteredDevices().map((p) => p.id);
  isReordering = true;
}

/** 占位框按指针位置挪到目标索引，兄弟卡片用 FLIP 做 Q 弹让位 */
function movePlaceholderTo(centerY) {
  const st = dragState;
  if (!st || !st.placeholder) return;
  const { card, list, placeholder } = st;
  const siblings = Array.from(list.querySelectorAll('.dh-card[data-id]')).filter((el) => el !== card);
  let target = null;
  for (const sib of siblings) {
    const r = sib.getBoundingClientRect();
    if (centerY < r.top + r.height / 2) { target = sib; break; }
  }
  // 已经就位就别重复测量，避免每帧抖一下
  if (target && placeholder.nextElementSibling === target) return;
  if (!target && !placeholder.nextElementSibling) return;

  const before = new Map();
  for (const sib of siblings) before.set(sib, sib.getBoundingClientRect().top);

  if (target) list.insertBefore(placeholder, target);
  else list.appendChild(placeholder);

  const lv = effectiveLevel();
  for (const sib of siblings) {
    const dy = before.get(sib) - sib.getBoundingClientRect().top;
    if (Math.abs(dy) < 0.5) continue;
    if (lv === 'off') continue;
    sib.style.transition = 'none';
    sib.style.transform = `translateY(${dy}px)`;
    // 下一帧再放开：先瞬移回旧位置，再动画到新位置，视觉上就是被挤开
    requestAnimationFrame(() => {
      sib.style.transition = reorderTransition('move');
      sib.style.transform = 'translateY(0)';
    });
  }
}

function onCardPointerMove(e) {
  const st = dragState;
  if (!st || (st.pointerId != null && e.pointerId !== st.pointerId)) return;
  if (!st.started) {
    const dist = Math.hypot(e.clientX - st.startX, e.clientY - st.startY);
    if (dist < DRAG_THRESHOLD) return;
    beginCardDrag(e);
    return;
  }
  const dx = e.clientX - st.startX;
  const dy = e.clientY - st.startY;
  st.card.style.transform = `translate3d(${dx}px, ${dy}px, 0) scale(1.03) rotate(-1.2deg)`;
  movePlaceholderTo(st.rect.top + dy + st.rect.height / 2);
}

function endCardDrag() {
  const st = dragState;
  dragState = null;
  if (!st || !st.started) return;
  // 松手后浏览器还会补一个 click，先挡掉，免得把拖拽当成一次点选
  suppressClickUntil = Date.now() + 400;
  const { card, placeholder, list, rect } = st;
  const dest = placeholder.getBoundingClientRect();
  const dx = dest.left - rect.left;
  const dy = dest.top - rect.top;
  const cleanup = () => {
    // 先把卡片插回占位框的位置，再撤掉 fixed：这样 DOM 顺序与松手位置一致，
    // 否则清掉定位后会瞬间弹回拖动前的旧位置。
    if (placeholder && placeholder.parentNode) {
      placeholder.parentNode.insertBefore(card, placeholder);
      placeholder.parentNode.removeChild(placeholder);
    }
    clearCardMotion(card);
    card.classList.remove('is-dragging-card');
    // 撤掉手工尺寸/坐标，让卡片回到正常文档流（此时它已经站在新位置）
    card.style.width = '';
    card.style.height = '';
    card.style.left = '';
    card.style.top = '';
    list.classList.remove('is-reordering');
    for (const sib of list.querySelectorAll('.dh-card[data-id]')) {
      if (sib !== card) clearCardMotion(sib);
    }
    isReordering = false;
    commitReorder(st);
  };
  if (effectiveLevel() === 'off') { cleanup(); return; }
  card.style.transition = reorderTransition('drop');
  card.style.transform = `translate3d(${dx}px, ${dy}px, 0) scale(1) rotate(0deg)`;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    card.removeEventListener('transitionend', finish);
    cleanup();
  };
  card.addEventListener('transitionend', finish);
  // transitionend 有时不触发（窗口失焦等），兜底计时器保证一定收尾
  setTimeout(finish, 340);
}

/** 松手后按 DOM 新顺序落盘；顺序没变就不写盘 */
function commitReorder(st) {
  const { list } = st;
  const ids = Array.from(list.querySelectorAll('.dh-card[data-id]')).map((el) => el.getAttribute('data-id'));
  const before = st.orderBefore || [];
  const changed = ids.length === before.length && ids.some((id, i) => id !== before[i]);
  if (!changed) return;
  const byId = new Map(devices.map((p) => [p.id, p]));
  devices = ids.map((id) => byId.get(id)).filter(Boolean);
  emitToast('success', '设备顺序已保存');
  api.printersReorder(ids).catch((err) => {
    emitToast('error', (err && err.message) || '顺序保存失败');
  });
}

// ------------------------------------------------------------------ 事件

function onClick(e) {
  const t = e.target.closest('[data-act]');
  if (!t || !hub.contains(t)) return;
  // 拖拽排序松手后会补发一个 click，别让它把设备选中状态改掉
  if (Date.now() < suppressClickUntil) { e.preventDefault(); e.stopPropagation(); return; }
  const act = t.getAttribute('data-act');
  if (act === 'modal-backdrop') {
    if (e.target === t) { modal = null; paint(); }
    return;
  }
  if (act === 'scan') return void scan();
  if (act === 'tidy') return void tidyDevices();
  if (act === 'prune') return void pruneOffline();
  if (act === 'bambu-account') return openBambuAccount();
  if (act === 'manual') return openManual(null);
  if (act === 'toggle-lock') {
    if (!selectedId) return;
    if (unlockedPrinters.has(selectedId)) unlockedPrinters.delete(selectedId);
    else unlockedPrinters.add(selectedId);
    lockAnimId = selectedId;
    paint();
    setTimeout(() => { if (lockAnimId === selectedId) lockAnimId = ''; }, 420);
    return;
  }
  if (act === 'rename-start') {
    startInlineRename(selectedId);
    return;
  }
  if (act === 'rename-cancel') {
    renamingId = '';
    paint();
    return;
  }
  if (act === 'rename-save') { void saveInlineRename(); return; }
  if (act === 'edit') return openEdit(selectedDevice());
  if (act === 'brand-backdrop') {
    if (e.target === t) { brandModal = null; paint(); }
    return;
  }
  if (act === 'brand-close') { brandModal = null; paint(); return; }
  if (act === 'brand-save') return void saveBrandRename();
  if (act === 'filter') {
    filterMode = t.getAttribute('data-filter') || 'all';
    paint();
    return;
  }
  if (act === 'refresh') return void refreshAll();
  if (act === 'refresh-one') { clearCamFailures(selectedId); startCameraLoop(true); return void refreshAll(); }
  if (act === 'select') {
    selectedId = t.getAttribute('data-id');
    camLast = null;
    paint();
    return;
  }
  if (act === 'pause' || act === 'resume' || act === 'stop') return void doAction(act);
  if (act === 'light') return void toggleLight();
  if (act === 'screen-reload') { screenReloadNonce++; paint(); return; }
  if (act === 'screen-recheck') { if (selectedId) { screenProbeCache.delete(selectedId); paint(); void loadRemoteScreenProbe(selectedId, true); } return; }
  if (act === 'screen-full') {
    if (!isPrinterUnlocked(selectedId)) {
      emitToast('info', '设备已锁定防误触，请先点击右上角锁图标解锁');
      return;
    }
    screenFullscreen = true;
    paint();
    return;
  }
  if (act === 'screen-full-close') {
    if (e.target === t || t.tagName === 'BUTTON') { screenFullscreen = false; paint(); }
    return;
  }
  if (act === 'set-temp') return void applyTemp();
  if (act === 'temp-preset') return void applyTempPreset(Number(t.getAttribute('data-nozzle')), Number(t.getAttribute('data-bed')));
  if (act === 'speed-preset') {
    const val = Number(t.getAttribute('data-speed'));
    if (!selectedId || !Number.isFinite(val)) return;
    localSpeed.set(selectedId, val);
    const p = devices.find((d) => d.id === selectedId);
    const slider = hub.querySelector('#dh-slider-speed');
    const lbl = hub.querySelector('#dh-val-speed');
    if (slider) slider.value = String(val);
    if (lbl) lbl.textContent = p && p.kind === 'bambu' ? bambuSpeedLabel(val) : `${val}%`;
    hub.querySelectorAll('#dh-speed-presets .dh-preset-btn').forEach((b) => {
      b.classList.toggle('active', Number(b.getAttribute('data-speed')) === val);
    });
    api.printerSetSpeed(selectedId, val)
      .then(() => emitToast('success', `速度已设为 ${val}%`))
      .catch((err) => emitToast('error', (err && err.message) || '速度设置失败'));
    return;
  }
  if (act === 'motion') return void doMotion(t);
  if (act === 'estop') return void doEmergencyStop();
  if (act === 'send') return void sendJob();
  if (act === 'send-library') return void openLibraryModal();
  if (act === 'bambu-presets') return void openBambuSendDialog({ manageOnly: true, printer: selectedDevice() || {}, snapshot: statusOf(selectedId) });
  if (act === 'lib-backdrop') { if (e.target === t) { libModal = null; paint(); } return; }
  if (act === 'lib-close') { libModal = null; paint(); return; }
  if (act === 'lib-send') {
    const fp = t.getAttribute('data-path');
    libModal = null;
    paint();
    return void sendFromFile(fp);
  }
  if (act === 'cam-pause') {
    camPaused = !camPaused;
    paint();
    if (!camPaused) startCameraLoop(true);
    else stopCameraLoop();
    return;
  }
  if (act === 'cam-rotate') { camRotate = (camRotate + 90) % 360; applyCameraTransform(); return; }
  if (act === 'cam-mirror') { camMirror = !camMirror; applyCameraTransform(); paint(); return; }
  if (act === 'cam-snap') return void saveCamSnapshot();
  if (act === 'download-go2rtc') return void startGo2rtcDownload();
  if (act === 'download-ffmpeg') return void startFfmpegDownload();
  if (act === 'cam-full') { camFullscreen = true; paint(); syncLightboxVideo(); return; }
  if (act === 'cam-full-close') {
    if (e.target === t || t.tagName === 'BUTTON') { camFullscreen = false; paint(); }
    return;
  }
  if (act === 'load-files') return void loadOnboardFiles();
  if (act === 'start-onboard') return void startOnboardFile(t.getAttribute('data-file'));
  if (act === 'klipper-macro') return void runKlipperMacro();
  if (act === 'klipper-exclude') return void excludeKlipperObject();
  if (act === 'test') return void testConn();
  if (act === 'remove') return void removeDevice();
  if (act === 'close-scan') { scanResults = null; paint(); return; }
  if (act === 'add-result') return void addResult(Number(t.getAttribute('data-idx')));
  if (act === 'modal-close') { modal = null; paint(); return; }
  if (act === 'modal-save') return void saveModal();
}

function onChange(e) {
  if (!modal || !hub) return;
  if (e.target.id === 'dh-m-brand') {
    readModal();
    const b = BRANDS.find((x) => x.id === modal.brand) || BRANDS[0];
    modal.protocol = b.protocols[0].id;
    modal.port = b.protocols[0].port;
    paint();
  } else if (e.target.id === 'dh-m-protocol') {
    readModal();
    const b = BRANDS.find((x) => x.id === modal.brand) || BRANDS[0];
    const proto = b.protocols.find((p) => p.id === modal.protocol) || b.protocols[0];
    modal.port = proto.port;
    const port = hub.querySelector('#dh-m-port');
    if (port) port.value = proto.port;
  }
}

function onKey(e) {
  // 标题是「隐形按钮」：键盘回车/空格也能进改名态
  if (e.target && e.target.closest && e.target.closest('.dh-stage-name-editable') &&
      (e.key === 'Enter' || e.key === ' ')) {
    e.preventDefault();
    startInlineRename(selectedId);
    return;
  }
  if (renamingId && e.target && e.target.id === 'dh-rename-input') {
    if (e.key === 'Enter') {
      e.preventDefault();
      const btn = hub && hub.querySelector('[data-act="rename-save"]');
      if (btn) btn.click();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      renamingId = '';
      paint();
      return;
    }
  }
  if (brandModal && e.target && e.target.id === 'dh-brand-input' && e.key === 'Enter') {
    e.preventDefault();
    void saveBrandRename();
    return;
  }
  if (e.key === 'Escape') {
    if (screenFullscreen) { screenFullscreen = false; paint(); return; }
    if (camFullscreen) { camFullscreen = false; paint(); return; }
    if (libModal) { libModal = null; paint(); return; }
    if (brandModal) { brandModal = null; paint(); return; }
    if (modal) { modal = null; paint(); return; }
    if (renamingId) { renamingId = ''; paint(); return; }
    return;
  }
  if (!isHubVisible() || modal || libModal || camFullscreen || brandModal) return;
  const tag = (document.activeElement && document.activeElement.tagName) || '';
  if (['INPUT', 'SELECT', 'TEXTAREA'].includes(tag)) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    const vis = filteredDevices();
    if (!vis.length) return;
    e.preventDefault();
    const curIdx = Math.max(0, vis.findIndex((p) => p.id === selectedId));
    const nextIdx = e.key === 'ArrowDown' ? (curIdx + 1) % vis.length : (curIdx - 1 + vis.length) % vis.length;
    selectedId = vis[nextIdx].id;
    camLast = null;
    paint();
  } else if (e.key === 'r' || e.key === 'R') {
    refreshAll();
  } else if (e.key === 'f' || e.key === 'F') {
    camFullscreen = !camFullscreen;
    paint();
  }
}

/** 输入框失去焦点即保存（点「保存/取消」不重复触发，Esc 已主动退出） */
function onRenameBlur(e) {
  if (!e.target || e.target.id !== 'dh-rename-input') return;
  if (!renamingId) return;
  const to = e.relatedTarget;
  if (to && to.closest && to.closest('.dh-rename-row')) return;
  // 等一拍再判：可能是 paint() 把输入框整体换掉了，别误存
  setTimeout(() => {
    if (!renamingId || !hub) return;
    const inp = hub.querySelector('#dh-rename-input');
    if (!inp || document.activeElement === inp) return;
    void saveInlineRename();
  }, 0);
}

function onSliderInput(e) {  const el = e.target;
  if (!el || !el.getAttribute) return;
  const kind = el.getAttribute('data-slider');
  if (!kind || !selectedId) return;
  const val = Number(el.value);
  if (kind === 'speed') localSpeed.set(selectedId, val);
  else localFan.set(selectedId, val);
  const label = hub.querySelector(kind === 'speed' ? '#dh-val-speed' : '#dh-val-fan');
  if (label) label.textContent = `${val}%`;
  if (kind === 'speed') {
    hub.querySelectorAll('#dh-speed-presets .dh-preset-btn').forEach((b) => {
      b.classList.toggle('active', Number(b.getAttribute('data-speed')) === val);
    });
  }
  const key = `${selectedId}:${kind}`;
  if (sliderTimers.has(key)) clearTimeout(sliderTimers.get(key));
  const idSnapshot = selectedId;
  sliderTimers.set(key, setTimeout(async () => {
    sliderTimers.delete(key);
    try {
      if (kind === 'speed') await api.printerSetSpeed(idSnapshot, val);
      else await api.printerSetFan(idSnapshot, val);
      emitToast('success', kind === 'speed' ? `速度已设为 ${val}%` : `风扇已设为 ${val}%`);
    } catch (err) {
      emitToast('error', (err && err.message) || '参数下发失败');
    }
  }, 300));
}

function onDragOver(e) {
  const target = e.target.closest('.dh-card[data-id], .dh-stage');
  if (!target || !hub.contains(target)) return;
  if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
  e.preventDefault();
  target.classList.add('is-drop-over');
}

function onDragLeave(e) {
  const target = e.target.closest('.dh-card[data-id], .dh-stage');
  if (target) target.classList.remove('is-drop-over');
}

function onDrop(e) {
  const target = e.target.closest('.dh-card[data-id], .dh-stage');
  if (!target || !hub.contains(target)) return;
  target.classList.remove('is-drop-over');
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (!f || !f.path) return;
  e.preventDefault();
  const targetId = target.getAttribute('data-id') || selectedId;
  if (targetId) void sendFromFile(f.path, targetId);
}

/**
 * 温度输入即时校验（36 号计划 3.2 · 设备中心「温度输入即时校验」）。
 * 只是界面层提示：真正的边界仍在 applyTemp、core printers.setTemp 和 IPC 兜底里，
 * 三层都拒绝越界值，这里不发送任何东西。
 */
function onTempInput(e) {
  const el = e.target;
  if (!el || (el.id !== 'dh-temp-nozzle' && el.id !== 'dh-temp-bed')) return;
  const max = el.id === 'dh-temp-nozzle' ? 320 : 120;
  const raw = String(el.value == null ? '' : el.value).trim();
  const n = Number(raw);
  const bad = raw !== '' && (!Number.isFinite(n) || n < 0 || n > max);
  el.classList.toggle('is-invalid', bad);
  el.setAttribute('aria-invalid', bad ? 'true' : 'false');
  const field = el.closest ? el.closest('.dh-field') : null;
  const err = field ? field.querySelector('.dh-field-err') : null;
  if (err) {
    err.hidden = !bad;
    err.textContent = bad ? ('范围 0–' + max + '°C') : '';
  }
}

// ------------------------------------------------------------------ 生命周期

export function mountDeviceHub() {
  if (hub) return hub;
  hub = document.getElementById('device-hub');
  if (!hub) return null;
  hub.addEventListener('click', onClick);
  hub.addEventListener('change', onChange);
  hub.addEventListener('focusout', onRenameBlur);
  hub.addEventListener('input', (e) => { onTempInput(e); onSliderInput(e); });
  hub.addEventListener('dragover', onDragOver);
  hub.addEventListener('dragleave', onDragLeave);
  hub.addEventListener('drop', onDrop);
  // 左侧卡片右键菜单（改名 / 改品牌 / 删除）与 Pointer Events 拖拽排序
  hub.addEventListener('contextmenu', onContextMenu);
  hub.addEventListener('pointerdown', onCardPointerDown);
  hub.addEventListener('pointerdown', (e) => {
    if (e.target && e.target.id === 'dh-slider-speed') speedDragging = true;
  });
  window.addEventListener('pointermove', onCardPointerMove);
  window.addEventListener('pointerup', () => { speedDragging = false; endCardDrag(); });
  window.addEventListener('pointercancel', () => { speedDragging = false; endCardDrag(); });
  document.addEventListener('keydown', onKey);
  window.addEventListener('printers:update', (e) => mergeSnapshot(e && e.detail));
  window.addEventListener('go2rtc:progress', (e) => {
    const p = (e && e.detail) || {};
    if (p.phase === 'downloading' || p.phase === 'extracting') {
      go2rtcState.downloading = true;
      go2rtcState.phase = p.phase;
      go2rtcState.percent = Number(p.percent) || 0;
      go2rtcState.message = '';
      const box = hub && !hub.hidden && hub.querySelector('#dh-camera');
      if (box) renderNeedGo2rtc(box);
    } else if (p.phase === 'done') {
      go2rtcState.downloading = false;
      go2rtcState.phase = 'done';
      go2rtcState.percent = 100;
    } else if (p.phase === 'error') {
      go2rtcState.downloading = false;
      go2rtcState.phase = 'error';
      go2rtcState.message = p.message || '下载失败';
      const box = hub && !hub.hidden && hub.querySelector('#dh-camera');
      if (box) renderNeedGo2rtc(box);
    }
  });
  window.addEventListener('ffmpeg:progress', (e) => {
    const p = (e && e.detail) || {};
    if (p.phase === 'downloading' || p.phase === 'extracting') {
      ffmpegState.downloading = true;
      ffmpegState.phase = p.phase;
      ffmpegState.percent = Number(p.percent) || 0;
      ffmpegState.message = '';
      const box = hub && !hub.hidden && hub.querySelector('#dh-camera');
      if (box) renderNeedFfmpeg(box);
    } else if (p.phase === 'done') {
      ffmpegState.downloading = false;
      ffmpegState.phase = 'done';
      ffmpegState.percent = 100;
    } else if (p.phase === 'error') {
      ffmpegState.downloading = false;
      ffmpegState.phase = 'error';
      ffmpegState.message = p.message || '下载失败';
      const box = hub && !hub.hidden && hub.querySelector('#dh-camera');
      if (box) renderNeedFfmpeg(box);
    }
  });
  window.addEventListener('printers:changed', () => { refreshAll(); });
  // 窗口最小化到托盘或切入 3D 打印农场时暂停摄像头抓拍，回来后自动续播
  const syncVisibility = () => {
    if (!hub || hub.hidden) return;
    if (isHubVisible()) {
      pollStatuses();
      startCameraLoop();
    } else {
      stopCameraLoop();
    }
  };
  document.addEventListener('visibilitychange', syncVisibility);
  window.addEventListener('shelf:appmode', syncVisibility);
  // 只读测试钩子：注入扫描结果 / 快照，供走查验证入口渲染；只改内存，不写 settings。
  window.__printshelfDeviceHubInject = (patch = {}) => {
    if (Array.isArray(patch.scan)) scanResults = patch.scan;
    if (Array.isArray(patch.snap)) {
      for (const s of patch.snap) if (s && s.id) snapshots.set(s.id, s);
    }
    paint();
    return deviceHubDiag();
  };
  return hub;
}

/** 首次打开先铺骨架：设备列表要等 IPC + 快照，直接空着会像卡死 */
function paintSkeleton() {
  if (!hub) return;
  const card = '<div class="dh-skel-card skeleton"></div>';
  hub.innerHTML =
    '<div class="dh-head"><div><h1>设备中心</h1>' +
      '<p>正在读取已保存的设备与连接状态…</p></div></div>' +
    '<div class="dh-body">' +
      '<div class="dh-left"><div class="dh-left-head"><span>已保存设备</span></div>' +
        '<div class="dh-device-list">' + card.repeat(3) + '</div></div>' +
      '<div class="dh-stage">' +
        '<div class="skeleton" style="height:26px;width:38%;margin:4px 0 14px"></div>' +
        '<div class="skeleton" style="height:112px;margin-bottom:14px"></div>' +
        '<div class="skeleton" style="height:220px"></div>' +
      '</div>' +
    '</div>';
  localizeTree(hub, DH_I18N_SKIP);
}

export function openDeviceHub() {
  const el = mountDeviceHub();
  if (!el) return;
  const main = document.getElementById('main');
  if (main && main.classList.contains('workshop-mode')) {
    window.dispatchEvent(new CustomEvent('shelf:leave-workshop'));
  }
  if (!langUnsub) {
    langUnsub = onLangChange(() => {
      if (hub && !hub.hidden) {
        const title = document.getElementById('view-title');
        const sub = document.getElementById('view-subtitle');
        if (title) title.textContent = tr('设备');
        if (sub) sub.textContent = tr('局域网发现与打印监控');
        render();
      }
    });
  }
  el.hidden = false;
  document.getElementById('main')?.classList.add('device-mode');
  setState({ deviceHubOpen: true }, 'nav');
  document.querySelectorAll('#nav-library .nav-item.active').forEach((n) => n.classList.remove('active'));
  document.querySelector('[data-act="open-device-hub"]')?.classList.add('active');
  const title = document.getElementById('view-title');
  const sub = document.getElementById('view-subtitle');
  prevTitle = title ? title.textContent : '';
  prevSub = sub ? sub.textContent : '';
  if (title) title.textContent = tr('设备');
  if (sub) sub.textContent = tr('局域网发现与打印监控');
  if (!devices.length) paintSkeleton();
  refreshAll();
  clearInterval(pollTimer);
  pollTimer = setInterval(() => { pollStatuses(); }, 5000);
}

export function closeDeviceHub() {
  if (hub) hub.hidden = true;
  document.getElementById('main')?.classList.remove('device-mode');
  document.querySelector('[data-act="open-device-hub"]')?.classList.remove('active');
  setState({ deviceHubOpen: false }, 'nav');
  const title = document.getElementById('view-title');
  const sub = document.getElementById('view-subtitle');
  if (title && prevTitle) title.textContent = prevTitle;
  if (sub && prevSub) sub.textContent = prevSub;
  clearInterval(pollTimer);
  stopCameraLoop();
  camLast = null;
  pollTimer = null;
  camTimer = null;
  modal = null;
}

export function isDeviceHubOpen() {
  return !!(hub && !hub.hidden);
}

/** 给走查/自动化留的只读诊断口径。 */
export function deviceHubDiag() {
  return {
    open: isDeviceHubOpen(),
    devices: devices.length,
    online: devices.filter((p) => (statusOf(p.id) || {}).online !== false).length,
    selected: selectedId,
    scanResults: scanResults ? scanResults.length : 0,
    scanning,
    modal: !!modal,
    cam: { ...camStats, looping: camLooping, owner: camForId },
  };
}

