'use strict';
import { t as tr } from '../i18n.js';

/**
 * 设备（打印机管理）：把快造 U1 和拓竹放在同一张卡片上。
 *
 * 数据不是从切片软件里抓的，是直连机器：
 *   快造 → Moonraker HTTP 轮询
 *   拓竹 → 局域网 MQTT 推送
 * 所以两台机器能显示在同一屏，而且不需要先打开切片软件。
 */
import { api, emitToast } from '../api.js';
import { escapeHtml, icon } from '../utils.js';
import { confirmDialog, promptDialog } from '../components/modal.js';
import { openBambuAccount } from '../components/bambuaccount.js';
import { openMonitorChart } from '../components/monitorchart.js';

const esc = (v) => escapeHtml(v == null ? '' : String(v));

let mounted = false;
let open = false;
let busy = false;
const st = {
  list: [],
  snap: [],
  discovered: null,
  loading: false,
  error: '',
};

// ------------------------------------------------------------------ 工具

function fmtMin(min) {
  const n = Number(min) || 0;
  if (n <= 0) return '—';
  const h = Math.floor(n / 60);
  const m = n % 60;
  return h ? h + 'h ' + m + 'm' : m + 'm';
}

const KIND_META = {
  snapmaker: { label: tr('快造'), icon: 'i-cube', cls: 'k-snap' },
  bambu: { label: tr('拓竹'), icon: 'i-box', cls: 'k-bambu' },
};

const STATE_CLS = {
  printing: 's-printing', paused: 's-paused', idle: 's-idle',
  finished: 's-done', preparing: 's-busy', error: 's-err', offline: 's-off',
};

/** 设备卡片 / 确认弹窗里统一的人话名字 */
function printerLabel(p) {
  if (!p) return tr('未知设备');
  const name = String(p.name || p.model || tr('打印机')).trim();
  const ip = String(p.ip || '').trim();
  const id = String(p.id || '').trim();
  return name + (ip ? '（' + ip + '）' : (id ? '（' + id + '）' : ''));
}

/** 快照里明确离线的设备才算「失效」，连接中不算，避免网络抖一下就误删配置 */
function isOfflinePrinter(p) {
  if (!p || !p.id) return false;
  return p.online === false || p.state === 'offline' || p.stateText === '离线';
}

/** 卡片来自 snapshot，配置来自 list；两边都查，不能只认 list（旧版就是这里点了没反应） */
function findPrinter(id) {
  const key = String(id || '');
  if (!key) return null;
  return (st.snap || []).find((x) => x && String(x.id) === key) ||
    (st.list || []).find((x) => x && String(x.id) === key) || null;
}

/**
 * 四工具头温度。U1 是 extruder + extruder1..3，只显示当前喷嘴的话，
 * 另外三个头有没有升温、有没有超温完全看不见（用户明确要求每个头都显示）。
 */
function headsHtml(p) {
  const heads = p && p.temps && p.temps.heads;
  if (!Array.isArray(heads) || heads.length < 2) return '';
  return '<div class="dev-tools">' + heads.map((h) => {
    const mat = (p.materials || []).find((m) => m.slot === (h.index + 1));
    const color = mat && mat.color ? mat.color : '';
    const hot = Number(h.target) > 0;
    return '<div class="dev-tool' + (h.active ? ' is-active' : '') + (hot ? ' is-hot' : '') + '"' +
      ' title="T' + (h.index + 1) + tr(' 当前 ') + h.cur + tr('° / 目标 ') + h.target + '°' +
        (h.active ? tr('（当前使用）') : '') + '">' +
      '<i class="dev-tool-dot"' + (color ? ' style="background:' + esc(color) + '"' : '') + '></i>' +
      '<span class="dev-tool-name">T' + (h.index + 1) + '</span>' +
      '<span class="dev-tool-val">' + Math.round(h.cur) + '<i>/' + Math.round(h.target) + '°</i></span>' +
    '</div>';
  }).join('') + '</div>';
}

function tempCell(label, t) {
  if (!t) return '';
  const cur = Math.round(t.cur || 0);
  const tgt = Math.round(t.target || 0);
  const hot = tgt > 0;
  return '<div class="dev-temp' + (hot ? ' is-hot' : '') + '">' +
    '<span class="dev-temp-label">' + esc(label) + '</span>' +
    '<span class="dev-temp-val">' + cur + '<i>/' + tgt + '°</i></span>' +
    '</div>';
}

function materialsHtml(mats) {
  if (!mats || !mats.length) return tr('<div class="dev-mats-empty">没有耗材信息</div>');
  return '<div class="dev-mats">' + mats.map((m) =>
    '<div class="dev-mat' + (m.active ? ' is-active' : '') + '" title="' + esc(m.type + ' ' + (m.vendor || '')) + '">' +
      '<i class="dev-mat-swatch" style="background:' + esc(m.color || '#9AA3AF') + '"></i>' +
      '<span class="dev-mat-slot">' + (m.slot || '') + '</span>' +
      '<span class="dev-mat-type">' + esc(m.type || '—') + '</span>' +
    '</div>').join('') + '</div>';
}

function progressHtml(p) {
  const s = p.state;
  if (!p.job) {
    return '<div class="dev-job dev-job-empty">' +
      (p.online ? tr('空闲中，没有正在打印的任务') : (p.error ? esc(p.error) : tr('还没连上'))) + '</div>';
  }
  const j = p.job;
  const pct = Math.max(0, Math.min(100, j.percent || 0));
  const layerTxt = j.layers ? tr('层 ') + j.layer + '/' + j.layers : '';
  return '<div class="dev-job">' +
    '<div class="dev-job-name" title="' + esc(j.name) + '">' + esc(j.name) + '</div>' +
    '<div class="dev-bar"><i class="' + STATE_CLS[s] + '" style="width:' + pct + '%"></i></div>' +
    '<div class="dev-job-meta">' +
      '<span class="dev-pct">' + Math.round(pct) + '%</span>' +
      (layerTxt ? '<span>' + layerTxt + '</span>' : '') +
      (j.remainingMin ? tr('<span>剩余 ') + fmtMin(j.remainingMin) + '</span>' : '') +
      (j.elapsedMin && s === 'printing' ? tr('<span>已用 ') + fmtMin(j.elapsedMin) + '</span>' : '') +
    '</div>' +
  '</div>';
}

// ---- 机内摄像头（拓竹 A1/P1 系列 / 快造 U1）----
const camFrames = new Map();   // id -> data:image/jpeg;base64
const camTimers = new Map();   // id -> timeout
const camMeta = new Map();     // id -> { staleSec, source, static }
const camErrors = new Map();   // id -> string（取帧失败原因，直接显示在卡片上）
const camLoading = new Map();  // id -> true（正在连摄像头，画面区显示等待动画）

// promptForm 自建的 .ow-backdrop 不在 modal.js 的栈里，单独记一层：
// app.js 的 Esc 逐层关闭要先取消它，否则会关掉底下的设备面板却留下表单。
const promptFormStack = [];
export function isPromptFormOpen() { return promptFormStack.length > 0; }
export function cancelPromptForm() {
  const top = promptFormStack[promptFormStack.length - 1];
  if (top) top.cancel();
}

/** 把「多久以前」说成人话：45 秒前 / 3 分钟前 / 2 小时前 */
function agoText(sec) {
  const n = Math.max(0, Math.round(Number(sec) || 0));
  if (n < 90) return n + tr(' 秒前');
  if (n < 3600) return Math.round(n / 60) + tr(' 分钟前');
  if (n < 86400) return Math.round(n / 3600) + tr(' 小时前');
  return Math.round(n / 86400) + tr(' 天前');
}

function camBlock(p) {
  const url = camFrames.get(p.id);
  const err = camErrors.get(p.id);
  const meta = camMeta.get(p.id) || {};
  // 拓竹首帧要 3~12 秒，没有等待动画用户会以为软件卡死
  if (camLoading.get(p.id) && !url && !err) {
    return '<div class="dev-cam is-loading">' +
      icon('i-refresh', 'ico') +
      tr('<span>正在连接摄像头…</span>') +
      tr('<span class="dev-cam-hint">拓竹首帧通常要几秒，请稍候</span>') +
      '</div>';
  }
  if (!url) {
    return '<div class="dev-cam is-empty">' +
      '<div class="dev-cam-empty">' +
        esc(err || tr('点「摄像头」查看机内画面')) +
        (err ? tr('<span class="dev-cam-hint">也可以在「编辑」里填一个摄像头地址（快照或 MJPEG）</span>') : '') +
      '</div></div>';
  }
  const stale = Number(meta.staleSec) > 120;
  const source = meta.static
    ? tr('<span class="dev-cam-src">静态快照</span>')
    : (meta.source === 'u1-live'
      ? tr('<span class="dev-cam-src is-live">实时抓拍</span>')
      : (meta.source ? tr('<span class="dev-cam-src">实时画面</span>') : ''));
  return '<div class="dev-cam">' +
    '<img src="' + url + tr('" alt="机内摄像头画面">') +
    source +
    (stale
      ? tr('<span class="dev-cam-badge is-stale" title="打印机上的画面没有再刷新，摄像头服务可能没启动">画面停在 ') + esc(agoText(meta.staleSec)) + '</span>'
      : '') +
    (stale && meta.static
      ? tr('<div class="dev-cam-note">主动抓拍没成功，这是打印机上的旧快照。可在「编辑」里填一个摄像头地址（快照 / MJPEG）直接取画面。</div>')
      : (meta.notice && meta.static
        ? '<div class="dev-cam-note">' + esc(meta.notice) + tr('，暂时显示打印机上的快照。</div>')
        : '')) +
  '</div>';
}

function cardHtml(p) {
  // 快照里的 kind 在缓存条目上不一定有，再用型号兜一层
  const isBambu = p.kind === 'bambu' || /bambu/i.test(String(p.model || ''));
  const meta = KIND_META[p.kind] || KIND_META.bambu;
  const scls = STATE_CLS[p.state] || 's-idle';
  const canPause = p.state === 'printing';
  const canResume = p.state === 'paused';
  const canStop = p.state === 'printing' || p.state === 'paused' || p.state === 'preparing';
  return '<article class="dev-card ' + meta.cls + '" data-id="' + esc(p.id) + '">' +
    '<header class="dev-head">' +
      '<span class="dev-kind" title="' + esc(meta.label) + '">' + icon(meta.icon) + '</span>' +
      '<div class="dev-title">' +
        '<div class="dev-name">' + esc(p.name) + '</div>' +
        '<div class="dev-sub">' + esc(p.model || meta.label) + ' · ' +
          (p.via === 'cloud' ? tr('云端通道') : (p.ip ? esc(p.ip) : tr('局域网'))) + '</div>' +
      '</div>' +
      '<span class="dev-state ' + scls + '">' + esc(p.stateText || '—') + '</span>' +
    '</header>' +
    progressHtml(p) +
    '<div class="dev-temps">' +
      headsHtml(p) +
      (headsHtml(p) ? '' : tempCell(tr('喷嘴'), p.temps && p.temps.nozzle)) +
      tempCell(tr('热床'), p.temps && p.temps.bed) +
      (p.temps && p.temps.chamber ? tempCell(tr('腔体'), p.temps.chamber) : '') +
      (p.fan != null ? tr('<div class="dev-temp"><span class="dev-temp-label">风扇</span><span class="dev-temp-val">') + Math.round(p.fan) + '<i>%</i></span></div>' : '') +
    '</div>' +
    materialsHtml(p.materials) +
    '<div class="dev-actions">' +
      (canPause ? '<button class="btn btn-ghost btn-sm" data-act="dev-cmd" data-cmd="pause" ' +
        tr('title="暂停「') + esc(p.name) + tr('」正在进行的打印任务，打印件和进度都会保留，之后可以继续">暂停打印</button>') : '') +
      (canResume ? '<button class="btn btn-primary btn-sm" data-act="dev-cmd" data-cmd="resume" ' +
        tr('title="让「') + esc(p.name) + tr('」从暂停位置继续打印">继续打印</button>') : '') +
      (canStop ? '<button class="btn btn-ghost btn-sm danger" data-act="dev-cmd" data-cmd="stop" ' +
        tr('title="取消「') + esc(p.name) + tr('」当前的打印任务，打印件会作废且不可恢复。不影响摄像头预览">取消打印</button>') : '') +
      '<button class="btn btn-ghost btn-sm" data-act="dev-cam" ' +
        'title="' + (camTimers.has(p.id) ? tr('关闭本机摄像头画面（不会影响打印机）') : tr('在本机查看打印机摄像头画面（不影响打印任务）')) + '">' +
        (camTimers.has(p.id) ? tr('关闭预览') : tr('查看摄像头')) + '</button>' +
      tr('<button class="btn btn-ghost btn-sm" data-act="dev-chart" title="查看这台打印机的温度曲线">温度曲线</button>') +
      tr('<button class="btn btn-ghost btn-sm" data-act="dev-test" title="测试与这台打印机的连接，不改动打印任务">测试连接</button>') +
      tr('<button class="btn btn-ghost btn-sm" data-act="dev-edit" title="修改这台打印机的名称、地址与摄像头设置">编辑设备</button>') +
      '<button class="btn btn-ghost btn-sm danger" data-act="dev-remove" ' +
        tr('title="只从 PrintShelf 里移除这台设备，不会影响打印机本身或正在进行的打印">移除设备</button>') +
    '</div>' +
    camBlock(p) +
    (p.error && p.online ? '<p class="dev-err">' + esc(p.error) + '</p>' : '') +
  '</article>';
}

function emptyHtml() {
  return '<div class="dev-empty">' +
    '<div class="dev-empty-ic">' + icon('i-printer') + '</div>' +
    tr('<h3>还没有添加打印机</h3>') +
    tr('<p>本工具可以直连局域网里的打印机看状态，不用先打开切片软件。<br>') +
      tr('快造 U1 走 Moonraker（7125 端口），拓竹走局域网 MQTT（8883）。</p>') +
    tr('<div class="btn-row"><button class="btn btn-primary" data-act="dev-tidy">一键整理设备</button>') +
    tr('<button class="btn btn-ghost" data-act="dev-scan">扫描局域网</button>') +
    tr('<button class="btn btn-ghost" data-act="dev-add">手动添加</button></div>') +
    '</div>';
}

function discoveredHtml() {
  const list = st.discovered;
  if (!list) return '';
  const newCount = discoveredNew().length;
  if (!list.length) {
    return tr('<div class="dev-panel-block"><p class="hint">这个网段没有扫到打印机。确认打印机已开机、和电脑在同一个局域网。</p>') +
      tr('<div class="btn-row"><button class="btn btn-ghost btn-sm" data-act="dev-scan">再扫一次</button></div></div>');
  }
  return tr('<div class="dev-panel-block"><h4>扫到 ') + list.length + tr(' 台</h4>') +
    list.map((d) => '<div class="dev-found">' +
      '<span class="dev-found-kind">' + esc((KIND_META[d.kind] || {}).label || d.kind) + '</span>' +
      '<span class="dev-found-ip">' + esc(d.ip) + '</span>' +
      '<span class="dev-found-name">' + esc(d.name || '') + '</span>' +
      (d.added
        ? tr('<span class="dev-found-tag">已在列表</span>')
        : '<button class="btn btn-primary btn-sm" data-act="dev-add-found" data-ip="' + esc(d.ip) + tr('">添加</button>')) +
    '</div>').join('') +
    '<div class="btn-row">' +
    (newCount ? tr('<button class="btn btn-primary btn-sm" data-act="dev-scan-add">添加全部新设备（') + newCount + '）</button>' : '') +
    tr('<button class="btn btn-ghost btn-sm" data-act="dev-scan">再扫一次</button>') +
    tr('<button class="btn btn-ghost btn-sm" data-act="dev-close-found">收起</button></div></div>');
}

function render() {
  const body = document.getElementById('devices-body');
  if (!body) return;
  const cards = st.snap.map(cardHtml).join('');
  // 只要本机配过拓竹打印机就给「拓竹账号」入口：云端通道 + 自动补访问码都靠它
  const hasBambu = st.snap.some((p) => p && p.kind === 'bambu') ||
    (Array.isArray(st.list) && st.list.some((p) => p && p.kind === 'bambu'));
  body.innerHTML =
    '<div class="dev-toolbar">' +
      '<button class="btn btn-primary btn-sm" data-act="dev-tidy" ' +
        tr('title="扫描局域网添加新打印机，并列出可移除的离线设备；执行前会先给你确认清单">') +
        icon('i-search') + tr('一键整理设备</button>') +
      '<button class="btn btn-ghost btn-sm danger" data-act="dev-remove-offline" ' +
        tr('title="只从本机配置里移除离线设备，不会重置打印机；执行前会列出清单">') +
        icon('i-trash') + tr('移除失效设备</button>') +
      '<button class="btn btn-ghost btn-sm" data-act="dev-scan">' + icon('i-search') + tr('扫描局域网</button>') +
      '<button class="btn btn-ghost btn-sm" data-act="dev-add">' + icon('i-plus') + tr('手动添加</button>') +
      (hasBambu ? '<button class="btn btn-ghost btn-sm" data-act="dev-bambu-account">' + icon('i-cloud') + tr('拓竹账号</button>') : '') +
      '<span class="dev-tip">' + (busy ? tr('正在扫描，请稍候…') : tr('状态每 3 秒刷新一次')) + '</span>' +
    '</div>' +
    (st.error ? '<p class="dev-err">' + esc(st.error) + '</p>' : '') +
    discoveredHtml() +
    (st.loading && !st.snap.length ? tr('<p class="hint">正在连接…</p>') : '') +
    (cards ? '<div class="dev-grid">' + cards + '</div>' : (st.discovered ? '' : emptyHtml()));
}

// ------------------------------------------------------------------ 数据

async function refresh() {
  try {
    const [list, snap] = await Promise.all([api.printersList(), api.printersSnapshot()]);
    st.list = list || [];
    st.snap = snap || [];
    st.error = '';
  } catch (e) {
    st.error = (e && e.message) || tr('读取打印机状态失败');
  }
  render();
  updateBadge();
}

async function scan() {
  if (busy) return;
  busy = true;
  render();
  const body = document.getElementById('devices-body');
  if (body) body.insertAdjacentHTML('afterbegin', tr('<p class="hint" id="dev-scanning">正在扫描局域网（约 3 秒）…</p>'));
  try {
    st.discovered = await api.printersDiscover({});
  } catch (e) {
    st.discovered = [];
    emitToast('warn', (e && e.message) || tr('扫描失败'));
  } finally {
    busy = false;
    const el = document.getElementById('dev-scanning');
    if (el) el.remove();
    render();
  }
}

/** 扫描结果里真正还没在本机配置里的设备；d.added 可能过期，以 st.list 的 IP 为准 */
function discoveredNew() {
  const known = new Set((st.list || [])
    .map((p) => String((p && p.ip) || '').trim()).filter(Boolean));
  return (st.discovered || []).filter((d) => {
    const ip = String((d && d.ip) || '').trim();
    return !!ip && !known.has(ip);
  });
}

async function addOne(d) {
  if (!d || !d.ip) return false;
  await api.printerAdd({
    kind: d.kind, ip: d.ip, name: d.name, serial: d.serial,
    accessCode: d.accessCode, model: d.model, cameraUrl: d.cameraUrl,
  });
  return true;
}

/** 把扫描结果里没配过的机器一次性加进来（执行前有确认清单） */
async function addAllFound() {
  const addList = discoveredNew();
  if (!addList.length) {
    emitToast('info', tr('没有发现新的打印机'));
    return;
  }
  const ok = await confirmDialog({
    title: tr('添加扫描到的打印机'),
    message: tr('把扫到的 ') + addList.length + tr(' 台新打印机加入本机设备列表？'),
    detail: tr('只是保存连接信息，不会改动打印机设置。拓竹机器若缺访问码，添加后请在「编辑设备」里补上。'),
    items: addList.map((d) => printerLabel(d)),
    confirmText: tr('添加这些设备'),
    cancelText: tr('先不添加'),
  });
  if (!ok) return;
  let added = 0;
  const failed = [];
  for (const d of addList) {
    try { if (await addOne(d)) added++; }
    catch (e) { failed.push(printerLabel(d) + '：' + ((e && e.message) || tr('添加失败'))); }
  }
  emitToast(added ? 'success' : 'warn', added
    ? (tr('已添加 ') + added + tr(' 台') + (failed.length ? '，' + failed.length + tr(' 台失败') : ''))
    : tr('没有添加成功'));
  await refresh();
}

/** 扫描并添加：一键扫描后直接走确认清单，不需要一台一台点添加 */
async function scanAndAdd() {
  if (busy) return;
  await scan();
  await addAllFound();
}

/** 移除失效设备：按快照判断，不从 st.list 取，离线机器也一样能移除 */
async function removeOffline() {
  const targets = (st.snap || []).filter(isOfflinePrinter);
  if (!targets.length) {
    emitToast('info', tr('当前没有需要移除的离线设备'));
    return;
  }
  const ok = await confirmDialog({
    title: tr('移除失效设备（只删本机配置）'),
    message: tr('移除 ') + targets.length + tr(' 台离线设备？'),
    detail: tr('只是删除本工具保存的连接信息，不会重置打印机、也不会影响它正在进行的打印。')
      + tr('当前离线不一定代表机器坏了（例如 Wi-Fi 掉了），以后可以重新添加回来。'),
    items: targets.map(printerLabel),
    confirmText: tr('移除这些设备'),
    cancelText: tr('不移除，返回'),
    danger: true,
  });
  if (!ok) return;
  let removed = 0;
  const failed = [];
  for (const p of targets) {
    try {
      await api.printerRemove(p.id);
      removed++;
    } catch (e) {
      failed.push(printerLabel(p) + '：' + ((e && e.message) || tr('移除失败')));
    }
  }
  emitToast(removed ? 'success' : 'warn', removed
    ? (tr('已移除 ') + removed + tr(' 台') + (failed.length ? '，' + failed.length + tr(' 台失败') : ''))
    : tr('没有移除成功'));
  await refresh();
}

/**
 * 一键整理：扫描局域网 → 列出可添加的新设备和可移除的离线设备 → 用户确认后一次执行。
 * 扫描时还能连上的 IP 即使旧快照是离线，也不会被列入移除清单，避免误删。
 */
async function tidyDevices() {
  if (busy) return;
  busy = true;
  render();
  const body = document.getElementById('devices-body');
  if (body) body.insertAdjacentHTML('afterbegin', tr('<p class="hint" id="dev-tidying">正在扫描局域网并整理设备（约 3 秒）…</p>'));
  let found = [];
  try {
    found = await api.printersDiscover({}) || [];
    st.discovered = found;
  } catch (e) {
    found = [];
    st.discovered = [];
    emitToast('warn', (e && e.message) || tr('扫描失败，仍可整理已有离线设备'));
  } finally {
    busy = false;
    const el = document.getElementById('dev-tidying');
    if (el) el.remove();
    render();
  }

  const foundIps = new Set(found.map((d) => String((d && d.ip) || '').trim()).filter(Boolean));
  const addList = discoveredNew();
  const removeList = (st.snap || []).filter((p) => isOfflinePrinter(p) && !foundIps.has(String((p && p.ip) || '').trim()));
  if (!addList.length && !removeList.length) {
    emitToast('info', tr('没有需要添加或移除的设备'));
    return;
  }

  const items = []
    .concat(addList.map((d) => tr('添加 · ') + printerLabel(d)))
    .concat(removeList.map((p) => tr('移除 · ') + printerLabel(p)));
  const ok = await confirmDialog({
    title: tr('一键整理设备'),
    message: tr('准备添加 ') + addList.length + tr(' 台、移除 ') + removeList.length + tr(' 台设备'),
    detail: tr('移除只删除本工具保存的连接信息，不会重置打印机，也不会影响正在进行的打印；')
      + tr('清单里没有出现的设备不会被动到。'),
    items,
    confirmText: tr('按这个清单整理'),
    cancelText: tr('先不整理'),
    danger: removeList.length > 0,
  });
  if (!ok) return;

  let added = 0;
  let removed = 0;
  const failed = [];
  for (const d of addList) {
    try { if (await addOne(d)) added++; }
    catch (e) { failed.push(tr('添加 ') + printerLabel(d) + '：' + ((e && e.message) || tr('失败'))); }
  }
  for (const p of removeList) {
    try { await api.printerRemove(p.id); removed++; }
    catch (e) { failed.push(tr('移除 ') + printerLabel(p) + '：' + ((e && e.message) || tr('失败'))); }
  }
  emitToast(failed.length ? 'warn' : 'success',
    tr('整理完成：添加 ') + added + tr(' 台，移除 ') + removed + tr(' 台') +
    (failed.length ? tr('；失败 ') + failed.length + tr(' 项') : ''));
  await refresh();
}

// ------------------------------------------------------------------ 表单

function promptForm({ title, fields, confirmText }) {
  return new Promise((resolve) => {
    const root = document.getElementById('modal-root') || document.body;
    const back = document.createElement('div');
    back.className = 'ow-backdrop ow-in';
    back.innerHTML =
      '<div class="ow-modal dev-form" role="dialog" aria-modal="true">' +
        '<div class="ow-head"><div class="ow-title">' + esc(title) + '</div></div>' +
        fields.map((f) => '<label class="dev-field"><span>' + esc(f.label) + '</span>' +
          '<input class="input" data-k="' + esc(f.key) + '" value="' + esc(f.value || '') + '"' +
          ' placeholder="' + esc(f.ph || '') + '"></label>').join('') +
        '<div class="ow-foot">' +
          tr('<button type="button" class="btn btn-ghost" data-x="1">取消</button>') +
          '<button type="button" class="btn btn-primary" data-ok="1">' + esc(confirmText || tr('确定')) + '</button>' +
        '</div>' +
      '</div>';
    root.appendChild(back);
    const entry = { cancel: null, back };
    const finish = (v) => {
      const i = promptFormStack.indexOf(entry);
      if (i >= 0) promptFormStack.splice(i, 1);
      if (back.parentNode) back.remove();
      resolve(v);
    };
    entry.cancel = () => finish(null);
    promptFormStack.push(entry);
    // 表单自己也要响应 Escape，并截断事件，别让同一按键继续关掉底层面板
    back.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        finish(null);
      }
    });
    back.addEventListener('click', (e) => {
      if (e.target === back || e.target.closest('[data-x]')) return finish(null);
      if (e.target.closest('[data-ok]')) {
        const out = {};
        back.querySelectorAll('[data-k]').forEach((i) => { out[i.dataset.k] = i.value.trim(); });
        return finish(out);
      }
    });
    const first = back.querySelector('input');
    if (first) first.focus();
  });
}

async function addManual() {
  const v = await promptForm({
    title: tr('添加打印机'),
    fields: [
      { key: 'kind', label: tr('类型（snapmaker 或 bambu）'), value: 'snapmaker', ph: 'snapmaker / bambu' },
      { key: 'ip', label: tr('IP 地址'), ph: '192.168.1.100' },
      { key: 'name', label: tr('名称（可留空）'), ph: tr('快造 U1') },
      { key: 'serial', label: tr('序列号（拓竹必填）'), ph: tr('见打印机屏幕/设置') },
      { key: 'accessCode', label: tr('访问码（拓竹必填，屏幕上的 8 位）'), ph: tr('8 位访问码') },
      { key: 'cameraUrl', label: tr('摄像头地址（可选，快照或 MJPEG）'), ph: tr('留空则自动探测') },
    ],
    confirmText: tr('添加'),
  });
  if (!v) return;
  try {
    await api.printerAdd(v);
    emitToast('success', tr('已添加，正在连接…'));
    await refresh();
  } catch (e) { emitToast('error', (e && e.message) || tr('添加失败')); }
}

async function addFound(ip) {
  const d = (st.discovered || []).find((x) => String(x && x.ip) === String(ip));
  if (!d) return;
  try {
    await addOne(d);
    emitToast('success', tr('已添加 ') + (d.name || d.ip));
    await scan();
    await refresh();
  } catch (e) { emitToast('error', (e && e.message) || tr('添加失败')); }
}

async function editPrinter(id) {
  const p = st.list.find((x) => x.id === id);
  if (!p) return;
  const v = await promptForm({
    title: tr('编辑 ') + p.name,
    fields: [
      { key: 'name', label: tr('名称'), value: p.name },
      { key: 'ip', label: tr('IP 地址'), value: p.ip },
      { key: 'serial', label: tr('序列号（拓竹）'), value: p.serial },
      { key: 'accessCode', label: tr('访问码（拓竹）'), value: p.accessCode },
      { key: 'cameraUrl', label: tr('摄像头地址（留空自动走机型）'), value: p.cameraUrl || '', ph: 'http://192.168.1.100:8080/?action=stream' },
    ],
    confirmText: tr('保存'),
  });
  if (!v) return;
  try {
    await api.printerUpdate(id, v);
    emitToast('success', tr('已保存，正在重连…'));
    await refresh();
  } catch (e) { emitToast('error', (e && e.message) || tr('保存失败')); }
}

async function removePrinter(id) {
  if (!id) {
    emitToast('warn', tr('找不到这台设备，请刷新设备列表后再试'));
    return;
  }
  // 卡片是从 snapshot 渲染的，离线/失效设备可能只在 snapshot 里；
  // 旧版只查 st.list，找不到就静默 return，用户看到的就是「点移除没反应」。
  const p = findPrinter(id);
  const ok = await confirmDialog({
    title: tr('移除设备（只删本机配置）'),
    message: tr('把「') + printerLabel(p || { id }) + tr('」从 PrintShelf 的设备列表里移除？'),
    detail: tr('只是删除本工具保存的连接信息，不会重置打印机、也不会影响它正在进行的打印。以后可以重新添加回来。'),
    confirmText: tr('移除设备'),
    cancelText: tr('不移除，返回'),
    danger: true,
  });
  if (!ok) return;
  try {
    await api.printerRemove(id);
    emitToast('success', tr('已移除 ') + printerLabel(p || { id }));
    await refresh();
  } catch (e) { emitToast('error', (e && e.message) || tr('移除失败')); }
}

async function doCommand(id, cmd) {
  const p = st.snap.find((x) => x.id === id);
  const name = (p && p.name) || tr('这台打印机');
  const jobName = (p && p.job && p.job.name) || tr('当前打印任务');
  const label = {
    pause: tr('暂停打印'), resume: tr('继续打印'), stop: tr('取消打印'),
  }[cmd] || cmd;

  // 暂停会中断当前打印，必须先说清楚暂停的是什么
  if (cmd === 'pause') {
    const ok = await confirmDialog({
      title: tr('暂停打印任务'),
      message: tr('要暂停「') + name + tr('」上的打印吗？'),
      detail: tr('当前任务：') + jobName + tr('。暂停后喷头停在当前层，打印件和进度都会保留，可以再点「继续打印」从原处接着打。'),
      confirmText: tr('暂停打印'),
      cancelText: tr('不暂停，返回'),
    });
    if (!ok) return;
  }

  // 取消打印不可恢复，做两道确认：先说清后果，再手动输入确认
  if (cmd === 'stop') {
    const first = await confirmDialog({
      title: tr('取消打印任务（不可恢复）'),
      message: tr('要取消「') + name + tr('」上的打印吗？'),
      detail: tr('当前任务：') + jobName + tr('。取消后这次打印会立即停止，打印件作废、无法接着打。这只是取消打印任务，不会关闭摄像头预览，也不会移除设备。'),
      confirmText: tr('下一步'),
      cancelText: tr('不取消，返回'),
      danger: true,
    });
    if (!first) return;
    const typed = await promptDialog({
      title: tr('再次确认：取消打印'),
      label: tr('请输入「取消打印」四个字确认（区分大小写）：'),
      placeholder: tr('取消打印'),
      confirmText: tr('确认取消打印'),
    });
    if (String(typed || '').trim() !== '取消打印') {
      emitToast('info', tr('已放弃取消打印，任务继续进行'));
      return;
    }
  }

  try {
    await api.printerAction(id, cmd);
    emitToast('success', tr('已发送「') + label + tr('」指令到 ') + name);
    setTimeout(refresh, 700);
  } catch (e) { emitToast('error', (e && e.message) || (label + tr('失败'))); }
}

async function testPrinter(id) {
  emitToast('info', tr('正在测试连接…'));
  try {
    const r = await api.printerTest(id);
    emitToast(r.ok ? 'success' : 'error', r.message || (r.ok ? tr('连接正常') : tr('连接失败')));
  } catch (e) { emitToast('error', (e && e.message) || tr('测试失败')); }
}

// ------------------------------------------------------------------ 事件

function onClick(e) {
  const node = e.target.closest ? e.target.closest('[data-act]') : null;
  if (!node) return;
  const act = node.dataset.act;
  const card = node.closest('.dev-card');
  const id = card ? card.dataset.id : (node.dataset.id || '');
  switch (act) {
    case 'dev-scan': return scan();
    case 'dev-tidy': return tidyDevices();
    case 'dev-scan-add': return scanAndAdd();
    case 'dev-remove-offline': return removeOffline();
    case 'dev-bambu-account': return openBambuAccount();
    case 'dev-add': return addManual();
    case 'dev-add-found': return addFound(node.dataset.ip);
    case 'dev-close-found': st.discovered = null; return render();
    case 'dev-test': return testPrinter(id);
    case 'dev-edit': return editPrinter(id);
    case 'dev-remove': return removePrinter(id);
    case 'dev-cmd': return doCommand(id, node.dataset.cmd);
    default: return;
  }
}

export function mountDevices() {
  if (mounted) return;
  mounted = true;
  const panel = document.getElementById('devices-panel');
  if (panel) panel.addEventListener('click', onClick);
  // 摄像头走独立监听，不动既有的 onClick 分支
  if (panel) panel.addEventListener('click', onCamClick);
  const close = document.getElementById('devices-close');
  if (close) close.addEventListener('click', () => closeDevices());
  // 主进程推来的增量状态：直接替换对应卡片的数据，不整块重拉
  window.addEventListener('printers:update', (e) => {
    const p = e.detail;
    if (!p || !p.id) return;
    const i = st.snap.findIndex((x) => x.id === p.id);
    if (i >= 0) st.snap[i] = p; else st.snap.push(p);
    if (open) render();
    updateBadge();
  });
  window.addEventListener('printers:changed', () => { if (open) refresh(); });
  // 启动时先拉一次，工具栏角标才有数
  refresh().then(updateBadge).catch(() => {});
}

export function openDevices() {
  const panel = document.getElementById('devices-panel');
  if (!panel) return;
  panel.hidden = false;
  open = true;
  render();
  refresh();
}

export function closeDevices() {
  const panel = document.getElementById('devices-panel');
  if (panel) panel.hidden = true;
  open = false;
  stopAllCams();
}

export function isDevicesOpen() {
  const panel = document.getElementById('devices-panel');
  return !!panel && !panel.hidden;
}

/** 工具栏小角标：有几台在打印 */
function updateBadge() {
  const btn = document.getElementById('btn-devices');
  if (!btn) return;
  const printing = st.snap.filter((p) => p.state === 'printing').length;
  const dot = btn.querySelector('.dev-badge');
  if (!dot) return;
  dot.textContent = printing ? String(printing) : '';
  dot.hidden = !printing;
}

// ---------- 机内摄像头 ----------

function onCamClick(e) {
  const node = e.target.closest ? e.target.closest('[data-act]') : null;
  if (!node) return;
  const act = node.dataset.act;
  if (act !== 'dev-cam' && act !== 'dev-chart') return;
  const card = node.closest('.dev-card');
  const id = card ? card.dataset.id : '';
  if (!id) return;
  e.stopPropagation();
  if (act === 'dev-cam') { toggleCam(id); return; }
  const p = st.snap.find((x) => x.id === id);
  openMonitorChart(id, p ? p.name : tr('打印机'));
}

/** 取帧诊断：只留最近 40 条，命名与其它 __printshelf* 诊断字段一致，不留无限增长的调试日志 */
function camLog(entry) {
  const log = (window.__printshelfCam = window.__printshelfCam || []);
  log.push(Object.assign({ t: Date.now() }, entry));
  if (log.length > 40) log.shift();
}

async function grabFrame(id) {
  try {
    const r = await api.cameraFrame(id);
    camLog({
      id, ok: !!(r && r.ok), len: r && r.base64 ? r.base64.length : 0,
      stale: r && r.staleSec, source: r && r.source, notice: r && r.notice,
    });
    if (r && r.ok && r.base64) {
      camFrames.set(id, 'data:image/jpeg;base64,' + r.base64);
      camMeta.set(id, {
        staleSec: r.staleSec || 0,
        source: r.source || '',
        static: !!r.static,
        notice: r.notice || '',
      });
      camErrors.delete(id);
      camLoading.delete(id);
      repaintCam(id);
      return true;
    }
    return false;
  } catch (e) {
    const msg = (e && e.message) || String(e);
    camLog({ id, error: msg });
    camErrors.set(id, msg);
    camLoading.delete(id);
    // 取不到就停掉循环，避免每 1.2 秒反复失败刷日志
    stopCamTimer(id);
    repaintCam(id);
    return false;
  }
}

/** 只停轮询，保留最后一帧 */
function stopCamTimer(id) {
  const t = camTimers.get(id);
  if (t) clearTimeout(t);
  camTimers.delete(id);
}

/** 关画面：停轮询 + 丢掉画面，卡片回到「点摄像头查看」——按钮写着关闭就该真的消失 */
function stopCam(id) {
  stopCamTimer(id);
  camFrames.delete(id);
  camMeta.delete(id);
  camErrors.delete(id);
  camLoading.delete(id);
  repaintCam(id);
}

function repaintCam(id) {
  const card = document.querySelector('.dev-card[data-id="' + id + '"]');
  if (!card) return;
  const box = card.querySelector('.dev-cam');
  const p = st.snap.find((x) => x.id === id) || { id };
  if (box) box.outerHTML = camBlock(p);
  const btn = card.querySelector('[data-act="dev-cam"]');
  // 文案必须和 cardHtml 初次渲染一致：查看摄像头 / 关闭预览
  if (btn) btn.textContent = camTimers.has(id) ? tr('关闭预览') : tr('查看摄像头');
}

async function toggleCam(id) {
  if (camTimers.has(id)) {
    stopCam(id);
    return;
  }
  camTimers.set(id, null);          // 先占位，避免连点开两个循环
  camLoading.set(id, true);         // 立刻给出等待反馈，别让用户以为按钮没反应
  repaintCam(id);
  await camLoop(id);
}

/** 抓一帧要 3~6 秒，用「抓完再排下一次」而不是 setInterval，否则请求会越积越多 */
async function camLoop(id) {
  await grabFrame(id);
  if (!camTimers.has(id)) return;   // 期间被关掉了
  camTimers.set(id, setTimeout(() => camLoop(id), 1200));
}

function stopAllCams() {
  for (const t of camTimers.values()) if (t) clearTimeout(t);
  camTimers.clear();
  // 面板关掉后不留旧画面：下次打开是干净的「点摄像头查看」
  camFrames.clear();
  camMeta.clear();
  camErrors.clear();
  camLoading.clear();
}

export function refreshDeviceBadge() {
  refresh().then(updateBadge).catch(() => {});
}
