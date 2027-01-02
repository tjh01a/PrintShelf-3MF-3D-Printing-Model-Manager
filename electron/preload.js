'use strict';
/**
 * 安全桥：contextIsolation 开启，渲染层只能拿到这里白名单内的方法与事件。
 * 方法名必须与 src/renderer/js/api.js 的 METHODS 表、electron/ipc/index.js 的 handlers 完全一致。
 */
const { contextBridge, ipcRenderer } = require('electron');

const METHODS = [
  'bootstrap', 'getInfo', 'openDataDir',
  'query', 'nlParse', 'weeklyReport', 'achievementsList', 'passportGet', 'passportUpdate', 'passportCsv', 'imgHashStatus', 'imgHashRun', 'imgHashStop', 'imgFindSimilar', 'imgPickFile', 'get', 'stats', 'smartCounts', 'update', 'bulk', 'rename', 'renameFile',
  'remove', 'trash', 'relink', 'findRelinkCandidates', 'markOpened', 'setPrintStatus',
  'roulette', 'undo',
  'categories', 'categoryCreate', 'categoryUpdate', 'categoryDelete',
  'tags', 'tagCreate', 'tagUpdate', 'tagDelete', 'tagAssign',
  'views', 'viewSave', 'viewDelete',
  'scanStart', 'scanCancel', 'scanStatus',
  'folders', 'folderAdd', 'folderUpdate', 'folderRemove', 'watchRefresh',
  'slicedList', 'slicedStats', 'slicedFolders', 'slicedFolderAdd', 'slicedFolderRemove',
  'slicedScan', 'slicedScanStatus', 'slicedGet', 'slicedRemove', 'slicedReveal', 'slicedOpen', 'slicedSendToPrinter',
  'farmPresets', 'farmPresetPickFile', 'farmPresetInspect', 'farmPresetImport', 'farmPresetRename', 'farmPresetRemove',
  'farmSliceStart', 'farmSliceCancel', 'farmJobs', 'farmOutputs', 'farmOutputRemove', 'farmOutputReveal',
  'farmDispatchBatch', 'farmQueue', 'farmQueueNext', 'farmQueueRemove',
  'drivesList',
  'thumbRegenerate', 'thumbStats', 'thumbPrune',
  'slicers', 'slicerDetect', 'slicerAdd', 'slicerUpdate', 'slicerRemove',
  'slicerSetDefault', 'slicerValidate', 'slicerOpen',
  'u1Status', 'u1Convert', 'u1Cancel', 'u1ClearCache', 'u1PresetsInvalidate',
  'u1OpenCache', 'openWith',
  'u1PresetHealth', 'u1PresetSnapshot', 'u1PresetRestore', 'u1OpenPresetBackups',
  'fileAssocReport', 'fileAssocOpenSettings', 'fileAssocRepair',
  'printersList', 'printersSnapshot', 'printerAdd', 'printerUpdate', 'printerRemove', 'printersReorder',
  'printerTest', 'printerAction', 'printerSetTemp', 'printerSetSpeed', 'printerSetFan', 'printerSetLight',
  'printerMotion', 'printerEmergencyStop', 'printerFiles', 'printerStartFile', 'printerKlipperAction', 'printerProbeScreen',
  'printerSendJob', 'printerPickFile', 'printersDiscover', 'cameraFrame', 'cameraSnapshotSave',
  'ffmpegStatus', 'ffmpegDownload', 'go2rtcStatus', 'go2rtcDownload', 'go2rtcStream',
  'monitorHistory', 'monitorChart', 'monitorLatest', 'monitorStatus', 'monitorClear', 'notifyTest',
  'filamentsList', 'filamentCreate', 'filamentUpdate', 'filamentRemove', 'filamentSetDefault',
  'filamentPickImage', 'filamentSetImage', 'filamentReadImage', 'filamentSetImageData', 'filamentsOpenDir',
  'workshopList', 'workshopCreate', 'workshopUpdate', 'workshopRemove',
  'workshopPickImage', 'workshopSaveImageData', 'workshopPick3mf', 'workshopInspect3mf',
  'workshopImportBenchmark', 'workshopOpenBenchmark', 'workshopImportToFilaments',
  'workshopExportPresetJson', 'workshopApplyPresetTo3mf', 'workshopApplyFilamentTo3mf', 'workshopListSlicerFilaments', 'workshopExportPackage', 'workshopImportPackage',
  'workshopSetProfile', 'workshopCloudConfig', 'workshopCloudTest',
  'workshopCloudList', 'workshopCloudListMine', 'workshopCloudDeleteOwn', 'workshopCloudPublish', 'workshopCloudDownload', 'workshopCloudImportById',
  'workshopCloudVote', 'workshopCloudLike', 'workshopCloudReport',
  'workshopCloudAdminVerify', 'workshopCloudAdminManage', 'captureRect',
  'stockOverview', 'stockStatus', 'stockLog', 'stockAdjust', 'stockUndo',
  'stockLowList', 'stockShoppingList', 'stockShoppingCsv',
  'modelCost', 'modelPlateThumbs', 'modelsCosts', 'modelSetFilaments',
  'receiptsList', 'receiptsWithModels', 'receiptsClear', 'receiptsDelete', 'receiptsUpdate', 'receiptsLinkModel',
  'receiptsAutoLink',
  'bambuCloudStatus', 'bambuCloudLogin', 'bambuCloudLoginCode', 'bambuCloudLogout', 'bambuCloudSync',
  'reveal', 'copyPath', 'openExternal', 'openSource',
  'brokenList', 'brokenRetry', 'brokenRepair', 'brokenQuarantine', 'brokenRestore', 'brokenForget',
  'shapeStatus', 'shapeRun', 'shapeStop',
  'dupMergePreview', 'dupMergeApply', 'dupAliases', 'aliasDetach',
  'classifyRun', 'classifySkipUnmatched', 'classifyUndo', 'classifyPreset',
  'settings', 'settingsUpdate',
  'updateCheck', 'updateDownload', 'updateInstall', 'updatePickLocal', 'updateUseLocalInstaller',
  'createDesktopShortcut',
  'pickFolder', 'pickExe', 'pickJson', 'saveJson',
  'backups', 'backup', 'restore', 'exportData', 'importData',
  'win',
];

const EVENTS = [
  'scan:progress', 'scan:done', 'lib:changed', 'watcher:changed',
  'app:toast', 'app:error', 'app:ready', 'boot:stage',
  'sliced:progress', 'sliced:changed', 'farm:event',
  'u1:progress', 'u1:log', 'u1:cancelled',
  'printers:update', 'printers:changed', 'printers:notify',
  'receipts:changed', 'filaments:changed', 'workshop:changed', 'workshop:deeplink', 'stock:changed', 'img:progress', 'img:changed',
  'update:progress', 'ffmpeg:progress', 'go2rtc:progress',
];

// 启动阶段信号早于渲染层模块加载是常态，缓存整段历史，订阅时按顺序补发，
// 这样用户能看到完整进度（starting → store → … → backend），而不只是最后一帧。
const EVENT_HISTORY = new Map();
ipcRenderer.on('boot:stage', (_event, payload) => {
  const list = EVENT_HISTORY.get('boot:stage') || [];
  list.push(payload);
  if (list.length > 12) list.shift();
  EVENT_HISTORY.set('boot:stage', list);
});

// 冷启动 printshelf:// 深链可能在渲染层尚未完成订阅前就由主进程发出；
// 若当前没有业务监听器，则暂存到一次性队列，首次订阅时补发并清空，避免漏单或重复触发。
const PENDING_DEEPLINKS = [];
ipcRenderer.on('workshop:deeplink', (_event, payload) => {
  if (ipcRenderer.listenerCount('workshop:deeplink') <= 1) {
    PENDING_DEEPLINKS.push(payload);
    if (PENDING_DEEPLINKS.length > 5) PENDING_DEEPLINKS.shift();
  }
});

const shelf = {};
for (const name of METHODS) {
  shelf[name] = (...args) => ipcRenderer.invoke('shelf:' + name, ...args);
}

// ---------------------------------------------------------------------------
// 性能探针（仅 PRINTSHELF_PERF=1 时启用；正常启动一次布尔判断即返回，零额外开销）
//
// 为什么必须在这里做：contextBridge 暴露的对象是冻结的，渲染层没法给 shelf 打桩
// （见 src/renderer/js/api.js 的注释）。要拿到「每次 IPC 的耗时与返回体积」只能在桥这侧量。
// 暴露 window.__perf.snapshot() / reset() / loop()/ping()，只用结构化克隆能传的数据。
// ---------------------------------------------------------------------------
const PERF_MODE = (() => {
  try {
    if (typeof process !== 'undefined' && process.env && process.env.PRINTSHELF_PERF === '1') return true;
  } catch (_) { /* 沙箱里可能没有 process.env */ }
  try {
    return /(?:^|[?&])perf=1(?:&|$)/.test(String((typeof location !== 'undefined' && location.search) || ''));
  } catch (_) { return false; }
})();

const perfStat = {
  calls: 0, bytes: 0, errors: 0,
  events: 0, eventBytes: 0,
  byMethod: Object.create(null),
  slow: [],
  startedAt: Date.now(),
};

function perfByteLength(v) {
  try {
    const s = JSON.stringify(v);
    if (s == null) return 0;
    return typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(s).length : s.length;
  } catch (_) { return 0; }
}

function perfTrack(method, ms, bytes, err) {
  perfStat.calls++;
  perfStat.bytes += bytes;
  if (err) perfStat.errors++;
  let row = perfStat.byMethod[method];
  if (!row) row = perfStat.byMethod[method] = { calls: 0, bytes: 0, ms: 0, maxMs: 0 };
  row.calls++;
  row.bytes += bytes;
  row.ms += ms;
  if (ms > row.maxMs) row.maxMs = ms;
  if (perfStat.slow.length < 400) perfStat.slow.push({ method, ms, bytes });
}

if (PERF_MODE) {
  for (const name of METHODS) {
    const raw = shelf[name];
    shelf[name] = async (...args) => {
      const t0 = Date.now();
      try {
        const res = await raw(...args);
        perfTrack(name, Date.now() - t0, perfByteLength(res), false);
        return res;
      } catch (e) {
        perfTrack(name, Date.now() - t0, 0, true);
        throw e;
      }
    };
  }
}

shelf.on = (channel, cb) => {
  if (!EVENTS.includes(channel) || typeof cb !== 'function') return () => {};
  const listener = (_event, payload) => {
    if (PERF_MODE) {
      perfStat.events++;
      perfStat.eventBytes += perfByteLength(payload);
    }
    try { cb(payload); } catch (e) { console.error('[PrintShelf] 事件处理异常', channel, e); }
  };
  ipcRenderer.on(channel, listener);
  // 只对启动阶段这类「一次性、早发」的信号补发，避免普通事件重复投递
  if (EVENT_HISTORY.has(channel)) {
    const history = EVENT_HISTORY.get(channel).slice();
    setTimeout(() => { for (const payload of history) listener(null, payload); }, 0);
  }
  if (channel === 'workshop:deeplink' && PENDING_DEEPLINKS.length) {
    const pending = PENDING_DEEPLINKS.splice(0);
    setTimeout(() => { for (const payload of pending) listener(null, payload); }, 0);
  }
  return () => ipcRenderer.removeListener(channel, listener);
};

// 后端就绪 / 失败信号。窗口先于 services.init 创建，preload 在 document-start 就监听，
// 消息比渲染层模块加载更早也不会丢；main.js 在 did-finish-load 还会补发一次。
//
// 约定（供渲染层 api.js 同步）：
//   · 成功：whenReady() resolve(true)
//   · 失败：whenReady() reject(Error)，err.name === 'PrintShelfStartupError'，
//           err.message 为已本地化的中文原因；失败态被缓存，后续调用同样立即 reject。
// 渲染层不要用 || true / catch(()=>true) 把失败吞掉，否则 bootstrap 会打到未注册的 IPC。
let readyState = 'pending'; // pending | ready | failed
let readyError = null;
const readyWaiters = [];

function resolveReady() {
  readyState = 'ready';
  readyError = null;
  for (const w of readyWaiters.splice(0)) w.resolve(true);
}

function rejectReady(payload) {
  readyState = 'failed';
  const message = (payload && payload.message) || '程序启动失败，请重新启动 PrintShelf';
  const err = new Error(message);
  err.name = 'PrintShelfStartupError';
  readyError = err;
  for (const w of readyWaiters.splice(0)) w.reject(err);
}

ipcRenderer.on('app:ready', (_event, payload) => {
  if (payload && payload.ok === false) rejectReady(payload);
  else resolveReady(); // 兼容旧主进程只发空 payload 的情况
});

shelf.whenReady = () => {
  if (readyState === 'ready') return Promise.resolve(true);
  if (readyState === 'failed') return Promise.reject(readyError);
  return new Promise((resolve, reject) => readyWaiters.push({ resolve, reject }));
};

contextBridge.exposeInMainWorld('shelf', shelf);

// 只在测量模式下把计数器暴露给页面（正常启动不存在这个全局，避免被业务代码误用）
if (PERF_MODE) {
  const snapshot = () => {
    const byMethod = {};
    for (const k of Object.keys(perfStat.byMethod)) {
      const r = perfStat.byMethod[k];
      byMethod[k] = {
        calls: r.calls, bytes: r.bytes,
        avgMs: Math.round((r.ms / Math.max(1, r.calls)) * 100) / 100,
        maxMs: r.maxMs,
      };
    }
    const slow = perfStat.slow.slice().sort((a, b) => b.ms - a.ms).slice(0, 8);
    return {
      on: true,
      calls: perfStat.calls, bytes: perfStat.bytes, errors: perfStat.errors,
      events: perfStat.events, eventBytes: perfStat.eventBytes,
      elapsedMs: Date.now() - perfStat.startedAt,
      byMethod, slow,
    };
  };
  const reset = () => {
    perfStat.calls = 0; perfStat.bytes = 0; perfStat.errors = 0;
    perfStat.events = 0; perfStat.eventBytes = 0;
    perfStat.byMethod = Object.create(null);
    perfStat.slow.length = 0;
    perfStat.startedAt = Date.now();
    return true;
  };
  contextBridge.exposeInMainWorld('__perf', {
    snapshot,
    reset,
    // 每帧轮询用的廉价计数器（只读一个数字，不构造快照）
    calls: () => perfStat.calls,
    // 主进程事件循环采样（main.js 里 PRINTSHELF_PERF=1 才注册的 perf:loop）
    loop: () => ipcRenderer.invoke('perf:loop'),
    loopReset: () => ipcRenderer.invoke('perf:loopReset'),
    // 主进程往返：返回 p50/p95/max，衡量主进程排队 + 事件循环推迟（近似 event-loop delay）
    ping: async (times = 30, gapMs = 40) => {
      const out = [];
      for (let i = 0; i < times; i++) {
        const t0 = Date.now();
        const r = await ipcRenderer.invoke('perf:ping', t0);
        const t1 = Date.now();
        // r.now 是主进程处理该消息时的时刻：r.now - t0 含 IPC 排队 + 主进程事件循环延迟
        out.push({ rtt: t1 - t0, queue: Math.max(0, (r && r.now ? r.now : t0) - t0) });
        if (gapMs) await new Promise((res) => setTimeout(res, gapMs));
      }
      const pct = (arr, p) => {
        if (!arr.length) return 0;
        const s = arr.slice().sort((a, b) => a - b);
        return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
      };
      const q = out.map((x) => x.queue);
      const rtt = out.map((x) => x.rtt);
      return {
        n: out.length,
        queue: { p50: pct(q, 50), p95: pct(q, 95), max: Math.max.apply(null, q) },
        rtt: { p50: pct(rtt, 50), p95: pct(rtt, 95), max: Math.max.apply(null, rtt) },
      };
    },
  });
}
